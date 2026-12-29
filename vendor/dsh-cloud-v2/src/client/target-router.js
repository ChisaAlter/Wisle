import { EnvClientError, requestAddress } from '../../../../src/shared/env-client/environment-registry.js';
import { createTargetSidebar } from './target-sidebar.js';
import { offlineSessions } from './offline-sessions.js';
import { clientKey, createTargetAddresses } from './target-addresses.js';
import { wireId } from '../../../../src/shared/env-client/stream-mux.js';

const CREATION = new Set(['session/create', 'session/ensureBlank']);
const baselineEndpoints = ['session/control', 'workspace/follow', '$events'];
export const CATALOG_TIMEOUT_MS = 12_000;

function requireResult(result) {
  if (result?.ok === true) return result.value;
  throw new EnvClientError(result?.error?.code || result?.code || 'target/offline', result?.error?.message || result?.message || '目标环境不可用');
}

// workspace/follow is the Host's authoritative directory API. A short-lived
// subscription reads the baseline after activation. Returning the iterator
// releases only this stream, leaving the long-lived sidebar observer intact.
async function workspaceSnapshot(client, signal) {
  for await (const frame of client.rpc.open('/api', 'workspace/follow', { args: {} }, signal)) {
    if ((frame.type === 'baseline' || frame.type === 'replace') && Array.isArray(frame.value?.items)) {
      return frame.value.items;
    }
    break;
  }
  throw new EnvClientError('WORKSPACE_SESSION_MISSING', '无法读取云端项目目录');
}

// Each remote has its own subscribed catalog. Merging the already observed
// rows never waits for an offline Host during local startup or navigation.
export function createTargetRouter({ registry, bridge, getState, host = {}, onOffline = () => {}, onCatalog = () => {}, onTargetStateChange = () => {} }) {
  const ids = createTargetAddresses(registry, getState);
  const watches = new Map();
  const offline = offlineSessions({ bridge, ids, changed: onOffline });
  // The Workspace controller delegates follow frames to its list model.
  // Keep remote snapshots and live increments on that same observable.
  const workspaceSink = host.workspaces?.list;
  const pendingCreates = new Map();
  const localReads = new Map();
  const localTarget = () => getState().targets.find((t) => t.kind === 'local');
  function proof(sessionId) {
    return localReads.get(sessionId) ?? ids.proof(sessionId);
  }
  let installed = false;
  let previous;
  let previousUpload;
  let transport;
  let upload;
  let previousRegistry;
  let removeProjection;

  // A list or follow response dispatched before commit can complete after
  // the source was retired. Apply the same watermark on every input path.
  let retired = new Set();
  let retiredLocal = new Set();
  const sidebar = createTargetSidebar({
    registry, watches, list: workspaceSink, hidden: id => retired.has(id) || retiredLocal.has(id),
  });
  function visibleWorkspace(row) {
    const sessionIds = row.sessionIds.filter(id => !retired.has(id));
    if (sessionIds.length === row.sessionIds.length) return row;
    return sessionIds.length ? { ...row, sessionIds } : null;
  }

  function publishWorkspace(watch, row) {
    const visible = visibleWorkspace(row);
    if (!visible) {
      watch.workspaces.delete(row.workspaceId);
      workspaceSink?.removeView?.(row.workspaceId);
    } else {
      watch.workspaces.set(row.workspaceId, visible);
      workspaceSink?.upsertView?.(visible);
    }
  }

  function retirementSet(previous, ids) {
    if (!Array.isArray(ids) || (previous.size === ids.length && ids.every(id => previous.has(id)))) return previous;
    return new Set(ids);
  }

  // The two directories change independently. Publish their filters together
  // so even a local-only move immediately updates the visible pins and archive.
  function reconcileRetired({ movedCloudIds, movedLocalIds }) {
    const cloud = retirementSet(retired, movedCloudIds);
    const local = retirementSet(retiredLocal, movedLocalIds);
    if (cloud === retired && local === retiredLocal) return;
    retired = cloud;
    retiredLocal = local;
    for (const watch of watches.values()) {
      for (const id of watch.sessions.keys()) {
        if (retired.has(id)) watch.sessions.delete(id);
      }
      for (const row of watch.workspaces.values()) {
        if (row.sessionIds.some(id => retired.has(id))) publishWorkspace(watch, row);
      }
    }
    sidebar.publish();
  }

  function mergeList(result) {
    if (!result?.ok || !Array.isArray(result.value?.items)) return result;
    const items = result.value.items.filter(row => !retiredLocal.has(row.sessionId));
    for (const watch of watches.values()) items.push(...watch.sessions.values());
    return { ...result, value: { ...result.value, items } };
  }

  // A ready local list can precede the first live or sleeping directory.
  // Only startup selection waits, never local list reads or user navigation.
  function awaitingSession(id) {
    if (retired.has(id)) return false;
    let pending = false;
    for (const watch of watches.values()) {
      if (watch.sessions.has(id)) return false;
      if (watch.initial) pending = true;
    }
    return pending;
  }

  function settleCatalog(watch) {
    if (!watch.initial) return;
    watch.initial = false;
    onCatalog();
  }

  function sessionLocation(watch, row) {
    return watch.scratchCwd && watch.scratchCwd === row.cwd && !row.scratchCwd ? { ...row, scratchCwd: row.cwd } : row;
  }

  function syncSessions(watch, rows) {
    ids.assertLive(watch.client);
    const received = new Map(rows.filter(row => !retired.has(row.sessionId)).map(row => [row.sessionId, sessionLocation(watch, row)]));
    for (const id of watch.sessions.keys()) {
      if (!received.has(id)) host.sessions?.handleSessionRemoved?.(id);
    }
    watch.sessions = received;
    for (const row of received.values()) host.sessions?.handleSessionAdded?.(row);
    settleCatalog(watch);
  }

  async function refreshTarget(client, requireFresh = false) {
    const watch = watches.get(client.targetKey);
    if (watch?.client !== client) throw new EnvClientError('target/offline', '目标环境不可用');
    const previous = watch.refresh;
    if (!requireFresh && previous && !previous.signal.aborted) return previous.promise;

    // A foreground verification belongs to the connection, not to a passive
    // subscription attempt. Replacing the latter must not cancel a create or
    // transfer. A newer verification can satisfy earlier reads, never the reverse.
    const owner = !requireFresh && watch.observation ? watch.observation.signal : watch.controller.signal;
    const controller = new AbortController();
    const signal = AbortSignal.any([controller.signal, owner]);
    const read = { changes: new Map(), controller, signal };
    watch.refresh = read;
    read.promise = loadRows(client, watch, read).finally(() => {
      if (watch.refresh === read) watch.refresh = null;
    });
    if (previous) {
      previous.successor = read;
      previous.controller.abort();
    }
    return read.promise;
  }

  async function loadRows(client, watch, read) {
    let result;
    try {
      result = await client.rpc.call('/api', 'session/list', { args: { _request: {} } }, read.signal);
    } catch (error) {
      if (read.successor) return read.successor.promise;
      throw error;
    }
    ids.assertLive(client);
    if (read.successor) return read.successor.promise;
    read.signal.throwIfAborted();
    const projected = ids.project(client, 'session/list', requireResult(result));
    const rows = new Map(projected.items.map(row => [row.sessionId, row]));
    for (const [id, row] of read.changes) {
      if (row) rows.set(id, row);
      else rows.delete(id);
    }
    syncSessions(watch, [...rows.values()]);
    return watch.sessions;
  }

  function updateWorkspace(watch, frame) {
    const { client, workspaces } = watch;
    if (frame.type === 'baseline' || frame.type === 'replace') {
      watch.scratchCwd = frame.value.scratchCwd;
      for (const row of watch.sessions.values()) {
        const classified = sessionLocation(watch, row);
        if (classified !== row) updateSession(watch, row.sessionId, classified);
      }
      const rows = frame.value.items.map((item) => ids.workspace(client, item));
      const keys = new Set(rows.map((row) => row.workspaceId));
      for (const key of workspaces.keys()) {
        if (keys.has(key)) continue;
        workspaceSink?.removeView?.(key);
        workspaces.delete(key);
      }
      for (const row of rows) publishWorkspace(watch, row);
      watch.archived = (frame.value.archivedSessionIds ?? []).map((sid) => ids.bind(client, sid));
      watch.pinned = (frame.value.pinnedSessionIds ?? []).map((sid) => ids.bind(client, sid));
    } else if (frame.type === 'upsert') {
      publishWorkspace(watch, ids.workspace(client, frame.workspace));
    } else if (frame.type === 'remove') {
      const key = ids.bindWorkspace(client, frame.workspaceId);
      workspaces.delete(key);
      workspaceSink?.removeView?.(key);
    } else if (frame.type === 'archived' || frame.type === 'pinned') {
      watch[frame.type] = frame[frame.type + 'SessionIds'].map((id) => ids.bind(client, id));
    } else return;
    sidebar.publish();
  }

  function onControl(client, frame) {
    if (frame.type === 'baseline') {
      const projections = {};
      for (const [id, block] of Object.entries(frame.value.projections)) projections[ids.bind(client, id)] = block;
      host.sessions?.handleControlFrame?.({ type: 'baseline', value: { projections } });
    } else if (frame.sessionId) {
      host.sessions?.handleControlFrame?.({ ...frame, sessionId: ids.bind(client, frame.sessionId) });
    }
  }

  function updateSession(watch, id, row) {
    if (row && retired.has(id)) return;
    if (row) row = sessionLocation(watch, row);
    watch.refresh?.changes.set(id, row);
    if (row) {
      watch.sessions.set(id, row);
      host.sessions?.handleSessionAdded?.(row);
    } else {
      watch.sessions.delete(id);
      sidebar.remove(watch, id);
      host.sessions?.handleSessionRemoved?.(id);
    }
  }

  function onEvent(watch, frame) {
    if (frame.type !== 'emit') return;
    const [first, value] = frame.args || [];
    const client = watch.client;
    if (frame.event === 'api-session/added') {
      const row = ids.session(client, first);
      updateSession(watch, row.sessionId, row);
    } else if (typeof first === 'string') {
      const id = ids.bind(client, first);
      if (frame.event === 'api-session/status') host.sessions?.handleSessionStatus?.(id, value);
      if (frame.event === 'api-session/activity') host.sessions?.handleSessionActivity?.(id, value);
      if (frame.event === 'api-session/removed' || frame.event === 'api-session/deleted') {
        updateSession(watch, id, null);
      }
    }
  }

  async function listen(watch, endpoint, signal) {
    const { client } = watch;
    const stream = client.rpc.open('/api', endpoint, { args: {} }, signal);
    for await (const frame of stream) {
      if (signal.aborted) return;
      ids.assertLive(client);
      watch.retries = 0;
      if (endpoint === 'workspace/follow') updateWorkspace(watch, frame);
      else if (endpoint === 'session/control') onControl(client, frame);
      else onEvent(watch, frame);
    }
    if (!signal.aborted) throw new EnvClientError('target/offline', '云端连接已断开');
  }

  // A successful explicit wake takes ownership from a passive probe or
  // offline read immediately. Only one set of live streams owns a target.
  async function observe(watch, confirmed) {
    const { client, controller } = watch;
    if (controller.signal.aborted) return;
    if (confirmed) {
      offline.ready(watch, confirmed);
      if (watch.observation?.live) return;
      watch.observation?.attempt.abort();
    } else if (watch.observation) return;
    if (!host.sessions || !bridge?.ensureReady) return;
    clearTimeout(watch.timer);
    watch.timer = null;
    onTargetStateChange(watch.client, null);
    const attempt = new AbortController();
    const signal = AbortSignal.any([attempt.signal, controller.signal]);
    const observation = { attempt, signal, live: false };
    watch.observation = observation;
    try {
      if (!confirmed) {
        const result = await bridge.ensureReady({
          connectionId: client.targetRef.connectionId, spaceId: client.targetRef.spaceId,
          generationId: client.generationId, wake: false,
        });
        if (signal.aborted) return;
        ids.assertLive(client);
        if (result?.probe?.reasonCode === 'RUNTIME_NOT_RUNNING' && !result.ok) {
          if (bridge.readOffline) await offline.directory(watch, syncSessions, updateWorkspace, signal);
          return;
        }
        if (!result?.ok) throw new EnvClientError('target/offline', '目标环境暂时不可用');
        offline.ready(watch, result.probe?.capabilities || {});
      }
      observation.live = true;
      onTargetStateChange(client, 'Connected');
      await Promise.all([refreshTarget(client), ...baselineEndpoints.map((ep) => listen(watch, ep, signal))]);
    } catch {
      if (signal.aborted) return;
      client.setState('Reconnecting');
      onTargetStateChange(client, 'Reconnecting');
      watch.timer = setTimeout(() => {
        watch.timer = null;
        void observe(watch);
      }, Math.min(30000, 1000 * 2 ** watch.retries++));
    } finally {
      attempt.abort();
      if (watch.observation === observation) {
        watch.observation = null;
        settleCatalog(watch);
      }
    }
  }

  function attach(client) {
    detach(client.targetKey, false);
    const watch = {
      client, sessions: new Map(), workspaces: new Map(), controller: new AbortController(),
      archived: [], pinned: [], retries: 0, observation: null, initial: Boolean(host.sessions && bridge?.ensureReady),
    };
    watches.set(client.targetKey, watch);
    void observe(watch);
  }

  function detach(key, closeTabs = true) {
    const watch = watches.get(key);
    if (!watch) return;
    watches.delete(key);
    host.modelDirectories?.disconnectTarget?.(key);
    watch.controller.abort();
    offline.disconnect(watch);
    clearTimeout(watch.timer);
    watch.timer = null;
    onTargetStateChange(watch.client, null);
    if (closeTabs) host.uiWorkspace?.clearMatchingSessions?.((id) => registry.resolveSessionTarget(id) === key || watch.sessions.has(id));
    for (const id of watch.sessions.keys()) host.sessions?.handleSessionRemoved?.(id);
    for (const id of watch.workspaces.keys()) workspaceSink?.removeView?.(id);
    ids.forget(key);
    sidebar.publish();
  }

  async function ensure(client, wake = true) {
    ids.assertLive(client);
    if (bridge?.ensureReady) {
      const res = await bridge.ensureReady({
        connectionId: client.targetRef.connectionId, spaceId: client.targetRef.spaceId, generationId: client.generationId, wake,
      });
      ids.assertLive(client);
      if (!res?.ok) throw new EnvClientError(res?.probe?.reasonCode || res?.code || 'target/offline', res?.message || '目标环境未就绪');
      const watch = watches.get(client.targetKey);
      if (watch) void observe(watch, res.probe?.capabilities || {});
      else if (res.probe?.capabilities) client.updateCapabilities(res.probe.capabilities);
    }
    return client;
  }

  async function prepareBotDestination(prompt) {
    const { entityId, clientSessionKey: id, nativeSessionId, targetKey } = prompt;
    const local = localTarget();
    const client = local?.targetKey === targetKey ? null : registry.requireClient(targetKey);
    if (client) await ensure(client, false);
    const owner = host.get?.('whalePlacementUi');
    const published = await owner?.publishDestination?.(entityId, id, client?.targetRef ?? local);
    if (client) ids.assertLive(client);
    const matched = client
      ? registry.resolveSessionTarget(id) === targetKey && registry.nativeSessionId(id) === nativeSessionId && registry.isBotSession(id)
      : !registry.resolveSessionTarget(id) && id === nativeSessionId;
    if (!published || !matched) throw new EnvClientError('SESSION_TARGET_MISMATCH', '未能确认队友与目标会话的归属');
  }

  // A sandbox can publish its imported log before its Workspace registry
  // adopts the session. Use the verified destination directory only on that
  // same cloud connection, never the source directory or a local RPC.
  async function adoptCloudWorkspace(client, row, verifiedKey) {
    const watch = watches.get(client.targetKey);
    const path = row.cwd;
    if (!watch || watch.client !== client || row.target.kind === 'peer-device' ||
        !path || clientKey(client.targetKey, 'cwd:' + path) !== verifiedKey) {
      throw new EnvClientError('SESSION_TARGET_MISMATCH', '目标会话与云端项目目录不一致');
    }
    const member = w => w.sessionIds.includes(row.sessionId) &&
      (!row.workspaceId || w.workspaceId === row.workspaceId);
    if ([...watch.workspaces.values()].some(member)) return;

    // Activation can precede the workspace/follow increment. Resolve the
    // native membership before opening the tab, even on a cold connection.
    const signal = AbortSignal.any([watch.controller.signal, AbortSignal.timeout(CATALOG_TIMEOUT_MS)]);
    const items = await workspaceSnapshot(client, signal);
    ids.assertLive(client);
    signal.throwIfAborted();
    if ([...watch.workspaces.values()].some(member)) return;
    const contains = w => Array.isArray(w.sessionIds) && w.sessionIds.includes(row.target.nativeSessionId);
    let workspace = items.find(contains);
    if (!workspace && !row.workspaceId) {
      // Older sandboxes leave a verified import unassigned. The Host
      // canonicalizes its path and adopts existing sessions on registration.
      const result = await client.rpc.call('/api', 'workspace/create', { args: { request: { path } } }, signal);
      ids.assertLive(client);
      signal.throwIfAborted();
      ({ workspace } = requireResult(result));
    }
    if (!workspace?.workspaceId || !workspace.path || !contains(workspace) ||
        (row.workspaceId && row.workspaceId !== ids.bindWorkspace(client, workspace.workspaceId))) {
      throw new EnvClientError('WORKSPACE_SESSION_MISSING', '云端项目尚未收录目标会话');
    }
    updateWorkspace(watch, { type: 'upsert', workspace });
  }

  async function prepareDestination(prompt) {
    if (prompt.entityKind === 'bot') return prepareBotDestination(prompt);
    if (localTarget()?.targetKey === prompt.targetKey) {
      const id = prompt.clientSessionKey;
      if (prompt.nativeSessionId !== id || registry.resolveSessionTarget(id)) {
        throw new EnvClientError('SESSION_TARGET_MISMATCH', '目标会话与本机标识不一致');
      }
      await host.sessions.refresh();
      const row = host.sessions.list.getSnapshot().byId[id];
      if (row?.id !== id || row?.backend === 'cloud') {
        throw new EnvClientError('SESSION_TARGET_MISMATCH', '本机尚未发布目标会话');
      }
      return row;
    }
    const client = registry.get(prompt.targetKey);
    if (!client) throw new EnvClientError('target/offline', '无法连接到目标环境');
    await ensure(client, false);
    const rows = await refreshTarget(client, true);
    const row = rows.get(prompt.clientSessionKey);
    if (!row || row.target.nativeSessionId !== prompt.nativeSessionId) {
      throw new EnvClientError('SESSION_TARGET_MISMATCH', '目标环境中没有对应会话');
    }
    if (prompt.verifiedCloudCwdKey) await adoptCloudWorkspace(client, row, prompt.verifiedCloudCwdKey);
    return row;
  }

  function observeCreation(client, result) {
    const row = result.value?.session ?? result.value?.summary;
    if (!row) return;
    const watch = watches.get(client.targetKey);
    if (watch) updateSession(watch, row.sessionId, row);
  }

  // The desktop's ensureBlank also hydrates its local read baseline. Remote
  // runtimes expose session/create with a caller-supplied native id. Reserve
  // its opaque address before dispatch so every request uses ordinary routing,
  // including parallel local creates and follow-up reads.
  async function createBlank(target) {
    if (target.kind === 'local') {
      const { sessionId } = await host.sessions.ensureBlank({ operationId: wireId(), noDirectory: true });
      if (registry.resolveSessionTarget(sessionId)) {
        throw new EnvClientError('SESSION_TARGET_MISMATCH', '新会话没有绑定到本机');
      }
      return sessionId;
    }
    const client = registry.requireClient(target.targetKey);
    const sessionId = ids.bind(client, wireId());
    pendingCreates.set(sessionId, client);
    try {
      const created = await host.sessions.create({ sessionId });
      ids.assertLive(client);
      if (created !== sessionId || registry.resolveSessionTarget(created) !== client.targetKey) {
        throw new EnvClientError('SESSION_TARGET_MISMATCH', '新会话没有绑定到所选环境');
      }
      // Some hosts return only {sessionId}. The generic placeholder has no
      // target or cwd, so opening it can leave the composer locked. Require a
      // current catalog row when neither the reply nor a live event supplied it.
      const watch = watches.get(client.targetKey);
      if (watch && !watch.sessions.has(created)) {
        const row = (await refreshTarget(client, true)).get(created);
        ids.assertLive(client);
        if (row?.target?.nativeSessionId !== registry.nativeSessionId(sessionId)) {
          throw new EnvClientError('SESSION_TARGET_MISMATCH', '云端尚未发布新会话');
        }
      }
      return created;
    } catch (error) {
      // A catalog event can precede a lost response. Keep a confirmed binding.
      if (registry.get(client.targetKey) === client && !watches.get(client.targetKey)?.sessions.has(sessionId)) {
        registry.unbindSession(sessionId);
      }
      throw error;
    } finally {
      pendingCreates.delete(sessionId);
    }
  }

  function requestFor(client, payload, creating = false) {
    const wire = ids.toNative(client, payload, creating);
    // Only a session learned from this account's teammate API may request
    // owner-scoped access. Ordinary session lists remain unchanged.
    const id = requestAddress(payload).sessionId;
    if (id && !creating && registry.isBotSession?.(id)) {
      const request = wire.args?.request ?? wire.args?._request ?? wire.args ?? wire;
      request.includeManagedOwners = true;
    }
    return wire;
  }

  async function call(next, channel, endpoint, payload, signal) {
    const reserved = endpoint === 'session/create' && requestAddress(payload).sessionId;
    const creation = reserved && pendingCreates.get(reserved);
    if (creation) ids.assertLive(creation);
    const key = ids.resolveTargetKey(endpoint, payload);
    const watch = watches.get(key);
    const receipt = endpoint.startsWith('workspace/') || endpoint === 'session/delete' ? sidebar.capture(watch) : null;
    if (key === 'local') {
      const response = await next.call(channel, endpoint, payload, signal);
      if (endpoint === 'session/list') return mergeList(response);
      return receipt ? receipt(response) : response;
    }
    const client = registry.requireClient(key);
    if (CREATION.has(endpoint)) await ensure(client);
    if (watch?.offline) return offline.call(watch, endpoint, requestAddress(payload).sessionId);
    const request = requestFor(client, payload, CREATION.has(endpoint));
    const result = await client.rpc.call(channel, endpoint, request, signal);
    ids.assertLive(client);
    if (!result?.ok) return result;
    if (creation && result.value?.sessionId !== registry.nativeSessionId(reserved)) {
      throw new EnvClientError('SESSION_TARGET_MISMATCH', '云端返回的新会话与请求不一致');
    }
    const mapped = { ...result, value: ids.project(client, endpoint, result.value) };
    if (CREATION.has(endpoint)) observeCreation(client, mapped);
    if (watch && endpoint === 'session/delete') {
      for (const id of mapped.value?.deletedSessionIds ?? []) updateSession(watch, id, null);
    }
    return receipt ? receipt(mapped) : mapped;
  }

  async function* projectStream(client, endpoint, stream, sessionId) {
    for await (const value of stream) {
      ids.assertLive(client);
      yield ids.project(client, endpoint, value, sessionId);
    }
  }

  async function* observeLocalRead(stream, id) {
    let receipt;
    try {
      for await (const frame of stream) {
        const targetKey = localTarget()?.targetKey;
        if (frame.header && targetKey && id) {
          if (frame.header.id !== id || registry.resolveSessionTarget(id)) {
            throw new EnvClientError('SESSION_TARGET_MISMATCH', '本机会话身份校验失败');
          }
          receipt = { targetKey, clientSessionKey: id, nativeSessionId: frame.header.id };
          localReads.set(id, receipt);
        }
        yield frame;
      }
    } finally {
      if (receipt && localReads.get(id) === receipt) localReads.delete(id);
    }
  }

  function open(next, endpoint, payload, signal, uplink) {
    const key = ids.resolveTargetKey(endpoint, payload);
    if (key === 'local') {
      const stream = next(endpoint, payload, signal, uplink);
      if (endpoint === 'session/readOpen' || endpoint === 'session/follow') {
        return observeLocalRead(stream, requestAddress(payload).sessionId);
      }
      return stream;
    }
    const client = registry.requireClient(key);
    const request = requestFor(client, payload);
    const watch = watches.get(key);
    const stream = watch?.offline ? offline.follow(watch, endpoint, request, signal, uplink)
      : client.rpc.open('/api', endpoint, request, signal, uplink);
    return projectStream(client, endpoint, stream, requestAddress(payload).sessionId);
  }

  function selectUpload(path) {
    const query = new URL(path, 'https://upload.invalid');
    const sid = query.searchParams.get('sessionId');
    const key = ids.resolveTargetKey('upload', { sessionId: sid });
    if (key === 'local') return previousUpload?.select?.(path) ?? previousUpload?.fetch;
    const client = registry.requireClient(key);
    if (watches.get(key)?.offline) throw new EnvClientError('RUNTIME_NOT_RUNNING', '云端已暂停');
    const native = ids.nativeId(client, sid);
    return (_input, init) => {
      ids.assertLive(client);
      query.searchParams.set('sessionId', native);
      return client.fileUpload.fetch(query.pathname + query.search, init);
    };
  }

  function install() {
    if (installed) return;
    installed = true;
    // The local follow can open before this plugin. Merge when each frame
    // reaches the model so it cannot overwrite a newer remote directory.
    removeProjection = host.workspaces?.addFollowProjection?.(sidebar.merge);
    previous = globalThis.__DSH_TRANSPORT__;
    previousUpload = globalThis.__DSH_FILE_UPLOAD__;
    previousRegistry = globalThis.__DSH_ENV_REGISTRY__;
    globalThis.__DSH_ENV_REGISTRY__ = registry;
    // Preserve the native RPC, socket, base URL, worker upload and ownsHost.
    // The dynamic Harness transport offers its physical carrier as next.
    transport = {
      ...previous,
      routes: { call, open },
      getSessionReadMode(sessionId) {
        const key = registry.resolveSessionTarget(sessionId);
        if (key && watches.get(key)?.offline) return 'legacyFollow';
        if (key) return registry.requireClient(key).getSessionReadMode();
        return previous?.getSessionReadMode?.(sessionId) ?? 'readOpen';
      },
    };
    globalThis.__DSH_TRANSPORT__ = transport;
    upload = { select: selectUpload };
    globalThis.__DSH_FILE_UPLOAD__ = upload;
  }

  function uninstall() {
    for (const key of [...watches.keys()]) {
      detach(key, false);
      registry.unregister(key);
    }
    if (!installed) return;
    installed = false;
    removeProjection?.();
    removeProjection = undefined;
    localReads.clear();
    const restore = (key, own, prior) => {
      if (globalThis[key] !== own) return;
      if (prior === undefined) delete globalThis[key];
      else globalThis[key] = prior;
    };
    restore('__DSH_TRANSPORT__', transport, previous);
    restore('__DSH_FILE_UPLOAD__', upload, previousUpload);
    restore('__DSH_ENV_REGISTRY__', registry, previousRegistry);
  }

  return {
    refreshOffline() {
      for (const watch of watches.values()) if (watch.offline) void observe(watch);
    },
    wakeReconnecting() {
      for (const watch of watches.values()) {
        if (!watch.timer) continue;
        clearTimeout(watch.timer);
        watch.timer = null;
        watch.retries = 0;
        void observe(watch);
      }
    },
    install, uninstall, attach, detach, call, open, selectUpload, reconcileRetired,
    proof, prepareDestination, ensure, refreshTarget, createBlank, awaitingSession,
  };
}
