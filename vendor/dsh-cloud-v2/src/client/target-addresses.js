import { sha256 } from '@noble/hashes/sha256';
import { bytesToHex } from '@noble/hashes/utils';
import { requestAddress, EnvClientError } from '../../../../src/shared/env-client/environment-registry.js';

// Keep native ids at the wire edge. Session and Workspace ids in the merged
// desktop view are opaque and stable across reconnects to the same account.
export function clientKey(targetKey, nativeId) {
  if (!targetKey || !nativeId || /[\0\r\n]/.test(nativeId)) throw new EnvClientError('INVALID_ADDRESS', '会话地址无效');
  return bytesToHex(sha256(`${targetKey}\0${nativeId}`));
}

const sessionFields = new Set([
  'sessionId', 'agentId', 'childSessionId', 'parentSessionId', 'sourceSessionId', 'preferredSessionId', 'beforeSessionId',
  'afterSessionId', 'rootSessionId', 'anchorSessionId', 'mainSessionId',
]);
const workspaceFields = new Set(['workspaceId', 'beforeWorkspaceId', 'afterWorkspaceId', 'sourceWorkspaceId']);
const containers = new Set(['request', '_request', 'args', 'address', 'subagent', 'context', 'scope', 'target']);
export const isPeerSessionId = (value) => {
  if (typeof value !== 'string' || !value.startsWith('peer~') || /[\0\r\n]/.test(value)) return false;
  const second = value.indexOf('~', 5);
  return second > 5 && second < value.length - 1;
};
export const isLivePeerRow = (row) => Boolean(
  row && (row.shareSource === 'live-peer' || isPeerSessionId(row.target?.nativeSessionId)
    || isPeerSessionId(row.sessionId) || row.target?.kind === 'peer-device'),
);
export const isRemoteKey = (id) => typeof id === 'string' && (/^[a-f0-9]{64}$/.test(id) || /^(?:cloud|peer):/.test(id) || isPeerSessionId(id));

export function primarySpaceTargetKey(registry, state) {
  for (const client of registry.list?.() ?? []) {
    if (client.targetRef?.kind === 'primary-cloud') return client.targetKey;
  }
  return (state?.targets ?? []).find((t) => t?.kind === 'primary-cloud' && registry.get(t.targetKey))?.targetKey ?? null;
}

function invalidScope() {
  throw new EnvClientError('TARGET_MISMATCH', '会话与所选环境不一致，请重新打开会话');
}

export function createTargetAddresses(registry, getState) {
  const workspaces = new Map();
  const evidence = new Map();

  function assertLive(client) {
    if (!client || registry.get(client.targetKey) !== client) {
      throw new EnvClientError('target/offline', '目标连接已断开，请重新连接');
    }
  }

  function bind(client, nativeId) {
    assertLive(client);
    const id = clientKey(client.targetKey, nativeId);
    registry.bindSession(id, client.targetKey, nativeId);
    return id;
  }

  function bindWorkspace(client, nativeId) {
    assertLive(client);
    const id = clientKey(client.targetKey, 'workspace:' + nativeId);
    workspaces.set(id, { nativeId, targetKey: client.targetKey });
    return id;
  }

  function lookup(id, workspace) {
    if (!id) return null;
    const key = workspace ? workspaces.get(id)?.targetKey : registry.resolveSessionTarget(id);
    if (key) return key;
    if (!workspace && isPeerSessionId(id)) {
      const hub = primarySpaceTargetKey(registry, getState());
      if (hub) return hub;
    }
    if (isRemoteKey(id)) throw new EnvClientError('target/offline', '会话所在的环境未连接');
    return 'local';
  }

  function resolveTargetKey(endpoint, payload) {
    const addr = requestAddress(payload);
    const { targets } = getState();
    const localKey = targets.find((t) => t.kind === 'local')?.targetKey;
    const explicit = addr.targetKey === localKey ? 'local' : addr.targetKey;
    const keys = new Set([
      explicit,
      lookup(addr.sessionId),
      lookup(addr.clientSessionKey),
      lookup(addr.parentSessionId),
      lookup(addr.workspaceId, true),
      ...(addr.extraSessionIds ?? []).map((id) => lookup(id)),
      ...(addr.extraWorkspaceIds ?? []).map((id) => lookup(id, true)),
    ].filter(Boolean));
    if (keys.size > 1) invalidScope();
    if (keys.size) return keys.values().next().value;
    if (addr.clientSessionKey) invalidScope();
    return 'local';
  }

  function nativeId(client, key, isWorkspace = false) {
    const owner = isWorkspace ? workspaces.get(key)?.targetKey : registry.resolveSessionTarget(key);
    if (isPeerSessionId(key)) {
      if (owner && owner !== client.targetKey) invalidScope();
      return key;
    }
    if (owner !== client.targetKey) invalidScope();
    const native = isWorkspace ? workspaces.get(key).nativeId : registry.nativeSessionId(key);
    // A delegated transport may already speak the Client's id dialect.
    if (!native && client.targetRef.transport === 'desktop-ipc') invalidScope();
    return native || key;
  }

  // Never descend into messages, tool arguments or arbitrary model-provided JSON.
  function toNative(client, obj, creating = false) {
    if (!obj || typeof obj !== 'object' || Array.isArray(obj)) return obj;
    const result = {};
    for (const [field, value] of Object.entries(obj)) {
      if (field === 'clientSessionKey' || field === 'targetKey') continue;
      if (creating && ['cwd', 'preferredSessionId', 'executionTarget', 'placementEpoch'].includes(field)) continue;
      if (containers.has(field)) result[field] = toNative(client, value, creating);
      else if (sessionFields.has(field) && value) result[field] = nativeId(client, value);
      else if (workspaceFields.has(field) && value) result[field] = nativeId(client, value, true);
      else if (field === 'sessionIds' && Array.isArray(value)) result[field] = value.map((id) => nativeId(client, id));
      else result[field] = value;
    }
    return result;
  }

  function isSelfPeer(id, row) {
    const self = getState().selfMachineId;
    return Boolean(self && ((typeof id === 'string' && id.startsWith(`peer~${self}~`)) ||
      (row?.shareSource === 'live-peer' && row.originMachineId === self)));
  }

  function metadata(client, nativeId, row = {}) {
    if (row.spaceId && row.spaceId !== client.targetRef.spaceId) invalidScope();
    const { targetRef: target, targetKey } = client;
    const peer = row.shareSource === 'live-peer' || nativeId.startsWith('peer~');
    return {
      target: {
        kind: peer ? 'peer-device' : target.kind, targetKey,
        ...(peer ? {
          originMachineId: row.originMachineId || (isPeerSessionId(nativeId) ? nativeId.slice(5, nativeId.indexOf('~', 5)) : undefined),
          ...(row.originDeviceId ? { originDeviceId: row.originDeviceId } : {}),
          online: row.online !== false,
        } : { connectionId: target.connectionId }),
        spaceId: target.spaceId, origin: target.origin,
        displayName: peer ? row.originHostName || '其他设备' : target.displayName,
        generationId: client.generationId, nativeSessionId: nativeId,
      },
      spaceId: target.spaceId, backend: 'cloud',
    };
  }

  function session(client, row) {
    const id = bind(client, row.sessionId);
    return {
      ...row, ...metadata(client, row.sessionId, row),
      sessionId: id, clientSessionKey: id,
      ...(row.parentSessionId ? { parentSessionId: bind(client, row.parentSessionId) } : {}),
      ...(row.workspaceId ? { workspaceId: bindWorkspace(client, row.workspaceId) } : {}),
    };
  }

  function workspace(client, row) {
    return {
      ...row, ...metadata(client, row.workspaceId, row),
      workspaceId: bindWorkspace(client, row.workspaceId),
      sessionIds: (row.sessionIds || []).map((id) => bind(client, id)),
    };
  }

  function header(client, frame, expected) {
    const native = frame.header?.id;
    const key = native && clientKey(client.targetKey, native);
    if (!native || (expected !== key && expected !== native)) invalidScope();
    bind(client, native);
    const id = expected === native && isPeerSessionId(native) ? expected : key;
    const proof = {
      targetKey: client.targetKey, generationId: client.generationId, nativeSessionId: native,
      clientSessionKey: key, cursor: frame.durableCursor ?? frame.cursor,
    };
    evidence.set(id, proof);
    return { ...frame, header: { ...frame.header, id } };
  }

  function project(client, endpoint, value, expected) {
    assertLive(client);
    if (!value || typeof value !== 'object') return value;
    if (['session/follow', 'session/readOpen'].includes(endpoint)) {
      return value.header ? header(client, value, expected) : value;
    }
    if (endpoint === 'session/list' || endpoint === 'session/search') {
      return { ...value, items: value.items.filter(row => !isSelfPeer(row.sessionId, row)).map(row => session(client, row)) };
    }
    if (endpoint === 'workspace/list') {
      return { ...value, items: value.items.filter(row => !isSelfPeer(row.workspaceId, row)).map(row => workspace(client, row)) };
    }
    const out = { ...value };
    for (const [field, id] of Object.entries(value)) {
      if (sessionFields.has(field) && typeof id === 'string') out[field] = bind(client, id);
      if (workspaceFields.has(field) && typeof id === 'string') out[field] = bindWorkspace(client, id);
      if (field === 'workspaceIds') out[field] = id.map((item) => bindWorkspace(client, item));
      if (['sessionIds', 'pinnedSessionIds', 'archivedSessionIds', 'newlyArchivedSessionIds', 'deletedSessionIds'].includes(field)) {
        out[field] = id.map((item) => bind(client, item));
      }
    }
    if (out.workspace?.workspaceId) out.workspace = workspace(client, value.workspace);
    if (out.summary?.sessionId) out.summary = session(client, value.summary);
    if (out.session?.sessionId) out.session = session(client, value.session);
    if (out.baseline?.header) out.baseline = header(client, value.baseline, out.sessionId);
    return out;
  }

  function forget(key) {
    for (const [id, entry] of workspaces) if (entry.targetKey === key) workspaces.delete(id);
    for (const [id, entry] of evidence) if (entry.targetKey === key) evidence.delete(id);
  }

  function proof(id) {
    const entry = evidence.get(id);
    return entry && registry.get(entry.targetKey)?.generationId === entry.generationId ? entry : null;
  }

  function nativeWorkspaceId(key) {
    return workspaces.get(key)?.nativeId ?? null;
  }

  return { bind, bindWorkspace, session, workspace, proof, project, nativeId, nativeWorkspaceId, resolveTargetKey, toNative, forget, assertLive, isSelfPeer };
}
