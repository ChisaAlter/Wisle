'use strict';

const { z } = require('zod');
const {
  TARGET_KINDS,
  COMPUTE_BILLING,
  MODEL_BILLING,
  computeClientSessionKey,
  computeTargetKey,
  createDefaultCapabilities,
  createLocalCapabilities,
} = require('../../../shared/env-contract/target-ref');
const { createCloudError } = require('../../crypto-envelope');
const { deriveTrustTier, classifyBilling } = require('../security/target-policy');
const { awaitPreparation } = require('../preparation');

const CreatePeerSessionSchema = z.object({
  deviceId: z.string().min(1).max(128),
  spaceId: z.string().min(1).max(128).optional(),
  title: z.string().min(1).max(200).optional(),
  workspaceId: z.string().min(1).max(128).optional(),
  cwd: z.string().min(1).max(4096).optional(),
}).strict();

/** @param {Record<string, unknown>} device */
function isDeviceOnline(device) {
  return device?.online === true || device?.status === 'online';
}

/** @param {Record<string, unknown>} device */
function isDeviceCurrent(device) {
  return device?.current === true || device?.isCurrent === true;
}

/** @param {unknown} rawCaps */
function derivePeerCapabilities(rawCaps) {
  const caps = Array.isArray(rawCaps) ? rawCaps : [];
  const hasPortable = caps.includes('cloud-v2:portable-transfer');
  const createSession = caps.includes('session:create');
  return createDefaultCapabilities({
    protocolVersion: hasPortable ? 2 : 1,
    sessionReadMode: hasPortable ? 'readOpen' : 'legacyFollow',
    bots: true,
    stagedRead: hasPortable,
    worktrees: hasPortable,
    handoffCert: hasPortable,
    peerDeviceSwitches: hasPortable,
    deviceTunnelRpc: hasPortable || createSession,
    createSession,
  });
}

/** @param {unknown} a @param {unknown} b */
function isStrictOwnerMatch(a, b) {
  return typeof a === 'string' && typeof b === 'string' && a.trim().length > 0 && a.trim() === b.trim();
}

/** @typedef {import('../auth/multi-origin-store').OriginConnectionRecord} Connection */

/** @param {Connection} conn @param {Record<string, unknown>} device */
function peerEndpoint(conn, device) {
  const deviceId = String(device.deviceId || device.id || '');
  const machineId = typeof device.machineId === 'string' ? device.machineId.trim() : '';
  return {
    connectionId: deviceId,
    kind: TARGET_KINDS.PEER_DEVICE,
    providerId: conn.connectionId,
    endpointId: deviceId,
    nodeId: machineId || deviceId,
    spaceId: String(device.spaceId || conn.spaceId || ''),
    origin: conn.origin,
    userId: conn.userId,
    tenantId: conn.tenantId ?? null,
    computeBilling: COMPUTE_BILLING.UNMETERED_USER,
    modelBilling: MODEL_BILLING.BYOK_UNMETERED,
    displayName: String(device.alias || device.name || deviceId),
    capabilities: derivePeerCapabilities(device.capabilities),
  };
}

/** @param {Connection} conn @param {unknown} rawDevice */
function mapPeerDeviceTarget(conn, rawDevice) {
  if (!rawDevice || typeof rawDevice !== 'object') return null;
  const device = /** @type {Record<string, unknown>} */ (rawDevice);
  if (isDeviceCurrent(device) || !isDeviceOnline(device)) return null;
  if (!isStrictOwnerMatch(device.ownerUserId, conn.userId)) return null;
  if (device.state === 'tombstone' || device.revoked === true) return null;
  const peer = peerEndpoint(conn, device);
  if (!peer.connectionId || !peer.spaceId) return null;
  return {
    ...peer,
    targetKey: computeTargetKey(peer),
    trustTier: deriveTrustTier({ kind: peer.kind, origin: peer.origin, verifiedOwnerPeer: true }),
    online: true,
    authState: 'authenticated',
    runtimeState: 'online',
    linkState: 'online',
    accessGates: { known: true, canControl: true, canDispatch: true },
    authenticated: true,
    available: true,
    state: 'Connected',
    connectionState: 'Connected',
    disabledReason: null,
    transferHoldMilliCredits: 0,
    transport: 'desktop-ipc',
  };
}

/**
 * Build online, non-current, owner-scoped `peer-device` target records from `account.devices`.
 * @param {any} cloudV2
 * @returns {Array<Record<string, unknown>>}
 */
function buildPeerDeviceTargets(cloudV2) {
  const account = cloudV2.accounts?.current?.();
  if (!account || !Array.isArray(account.devices)) return [];
  return account.devices
    .map((/** @type {unknown} */ d) => mapPeerDeviceTarget(account.conn, d))
    .filter(Boolean);
}

/** @param {any} cloudV2 @param {string} deviceId @param {string | undefined} spaceId */
function requireOwnerOnlinePeer(cloudV2, deviceId, spaceId) {
  const account = cloudV2.accounts?.current?.();
  if (!account) throw createCloudError('AUTH_REQUIRED', 'Sign in to access peer devices');
  const devices = Array.isArray(account.devices) ? account.devices : [];
  const device = devices.find((/** @type {Record<string, unknown>} */ d) => (
    (d.deviceId === deviceId || d.id === deviceId) && (!spaceId || !d.spaceId || d.spaceId === spaceId)
  ));
  if (!device || device.state === 'tombstone' || device.revoked === true) {
    throw createCloudError('DEVICE_NOT_FOUND', 'Peer device not found for this account');
  }
  if (!isStrictOwnerMatch(device.ownerUserId, account.conn.userId)) {
    throw createCloudError('DEVICE_TRUST_DENIED', 'Peer device does not belong to current user');
  }
  if (isDeviceCurrent(device)) {
    throw createCloudError('SAME_TRANSFER_TARGET', 'Target device is this current machine');
  }
  if (!isDeviceOnline(device)) {
    throw createCloudError('DEVICE_OFFLINE', 'Peer device is currently offline');
  }
  return { account, device };
}

/**
 * Authoritatively resolve a renderer endpoint selector into a `TransferEndpointInput`.
 * @param {any} cloudV2
 * @param {{ connectionId: string, spaceId?: string, generationId?: number, modelSource?: 'official-proxy' | 'byok' | 'provider-direct' }} selector
 * @returns {import('../transfer/transfer-engine').TransferEndpointInput}
 */
function resolveAuthoritativeEndpoint(cloudV2, selector) {
  if (selector.connectionId === 'local') {
    const billing = classifyBilling({ kind: TARGET_KINDS.LOCAL, modelSource: selector.modelSource || 'byok' });
    return {
      connectionId: 'local',
      kind: TARGET_KINDS.LOCAL,
      providerId: 'local',
      endpointId: 'local',
      nodeId: cloudV2.localNodeId || cloudV2.selfMachineId || 'local',
      spaceId: 'local',
      origin: 'local',
      computeBilling: billing.computeBilling,
      modelBilling: billing.modelBilling,
      displayName: '本机',
      capabilities: createLocalCapabilities(),
    };
  }
  const existingConn = cloudV2.multiOriginStore?.getConnection?.(selector.connectionId);
  if (existingConn) {
    const { conn, target } = cloudV2.accounts.requireSession(selector.connectionId, selector.spaceId, selector.generationId);
    return {
      ...target,
      userId: conn.userId,
      tenantId: conn.tenantId,
      capabilities: cloudV2.getConnectionCapabilities(conn.connectionId),
    };
  }
  const { account, device } = requireOwnerOnlinePeer(cloudV2, selector.connectionId, selector.spaceId);
  const peer = peerEndpoint(account.conn, device);
  if (!peer.capabilities.handoffCert || !peer.capabilities.stagedRead) {
    throw createCloudError('CAPABILITY_UNAVAILABLE', 'Peer device does not advertise cloud-v2:portable-transfer');
  }
  return { ...peer, verifiedOwnerPeer: true };
}

/** @param {string} kind */
function isCloudKind(kind) {
  return kind === TARGET_KINDS.PRIMARY_CLOUD || kind === TARGET_KINDS.OTHER_CLOUD;
}

/** @param {any} cloudV2 @param {any} cloudTarget @param {AbortSignal} signal */
async function negotiateCloudCaps(cloudV2, cloudTarget, signal) {
  const session = cloudV2.accounts.requireSession(cloudTarget.connectionId, cloudTarget.spaceId);
  const ctx = await cloudV2.accounts.requestContext(session);
  signal.throwIfAborted();
  const active = ctx.signal ? AbortSignal.any([ctx.signal, signal]) : signal;
  const negotiation = await awaitPreparation(active, () => session.provider.negotiateCapabilities({ ...ctx, signal: active }));
  signal.throwIfAborted();
  cloudV2.accounts.assertCurrent(session);
  cloudTarget.capabilities = negotiation.capabilities;
  cloudV2.setConnectionCapabilities(cloudTarget.connectionId, negotiation.capabilities);
  return ctx.signal;
}

/** @param {Record<string, any>} input @param {any} srcTarget */
function assertSourceSessionBinding(input, srcTarget) {
  if (input.entityKind !== 'session') return;
  const native = input.sourceNativeSessionId || input.entityId;
  const expected = srcTarget.kind === TARGET_KINDS.LOCAL
    ? native
    : computeClientSessionKey(computeTargetKey(srcTarget), native);
  if (input.entityId !== expected) {
    throw createCloudError('SOURCE_SESSION_MISMATCH', 'Source session does not belong to this target');
  }
}

/** @param {any} a @param {any} b */
function assertDistinctTargets(a, b) {
  if (a.connectionId === b.connectionId && a.spaceId === b.spaceId && a.endpointId === b.endpointId) {
    throw createCloudError('SAME_TRANSFER_TARGET', 'The session is already on this target');
  }
}

/** @param {any} cloudV2 @param {any} srcTarget @param {any} dstTarget @param {AbortSignal} signal */
async function authorizeCloudToCloud(cloudV2, srcTarget, dstTarget, signal) {
  const srcSig = await negotiateCloudCaps(cloudV2, srcTarget, signal);
  const dstSig = await negotiateCloudCaps(cloudV2, dstTarget, signal);
  if (srcTarget.capabilities?.crossCloudSwitches !== true || dstTarget.capabilities?.crossCloudSwitches !== true) {
    throw createCloudError('CAPABILITY_UNAVAILABLE', 'Both cloud servers must advertise crossCloudSwitches');
  }
  return srcSig && dstSig ? AbortSignal.any([srcSig, dstSig]) : (srcSig || dstSig);
}

/**
 * Authorize & negotiate capabilities for `local <-> cloud`, `cloud <-> cloud`,
 * and `local <-> peer-device` transfers.
 * @param {any} cloudV2
 * @param {Record<string, any>} input
 * @param {AbortSignal} signal
 */
async function prepareTransferRequest(cloudV2, input, signal) {
  const srcTarget = resolveAuthoritativeEndpoint(cloudV2, input.srcTarget);
  const dstTarget = resolveAuthoritativeEndpoint(cloudV2, input.dstTarget);
  assertDistinctTargets(srcTarget, dstTarget);
  assertSourceSessionBinding(input, srcTarget);
  const srcCloud = isCloudKind(srcTarget.kind);
  const dstCloud = isCloudKind(dstTarget.kind);
  const srcLocal = srcTarget.kind === TARGET_KINDS.LOCAL;
  const dstLocal = dstTarget.kind === TARGET_KINDS.LOCAL;
  if (srcCloud && dstCloud) {
    return { ...input, srcTarget, dstTarget, accountSignal: await authorizeCloudToCloud(cloudV2, srcTarget, dstTarget, signal) };
  }
  if ((srcLocal && dstTarget.kind === TARGET_KINDS.PEER_DEVICE) || (srcTarget.kind === TARGET_KINDS.PEER_DEVICE && dstLocal)) {
    const peer = dstLocal ? srcTarget : dstTarget;
    const owner = cloudV2.accounts.requireSession(peer.providerId, peer.spaceId);
    const { signal: accountSignal } = await cloudV2.accounts.requestContext(owner);
    return { ...input, srcTarget, dstTarget, accountSignal };
  }
  if ((srcLocal && dstCloud) || (srcCloud && dstLocal)) {
    const cloud = srcLocal ? dstTarget : srcTarget;
    const accountSignal = await negotiateCloudCaps(cloudV2, cloud, signal);
    if (!cloud.capabilities?.executionSwitches) {
      throw createCloudError('CAPABILITY_UNAVAILABLE', 'This server does not support verified session switches');
    }
    return { ...input, srcTarget, dstTarget, accountSignal };
  }
  throw createCloudError('INVALID_TRANSFER_TARGETS', `Unsupported transfer edge ${srcTarget.kind} -> ${dstTarget.kind}`);
}

/**
 * Dispatch `host.session.create` to an online owner `peer-device` over the device tunnel.
 * @param {any} cloudV2
 * @param {z.infer<typeof CreatePeerSessionSchema>} input
 */
async function executeCreatePeerSession(cloudV2, input) {
  const { account, device } = requireOwnerOnlinePeer(cloudV2, input.deviceId, input.spaceId);
  const caps = Array.isArray(device.capabilities) ? device.capabilities : [];
  if (!caps.includes('session:create')) {
    throw createCloudError('CAPABILITY_UNAVAILABLE', 'Peer device does not advertise session:create');
  }
  const provider = cloudV2.accounts.getRefreshingProvider?.(account) ?? account.provider;
  const reqCtx = await cloudV2.accounts.requestContext(account);
  /** @type {Record<string, unknown>} */
  const params = {};
  if (input.title) params.title = input.title;
  if (input.workspaceId) params.workspaceId = input.workspaceId;
  if (input.cwd) params.cwd = input.cwd;
  const deviceId = String(device.deviceId || device.id);
  const spaceId = String(device.spaceId || account.conn.spaceId);
  await cloudV2.modelSync?.syncPeerDeviceIfGranted?.({ deviceId, spaceId }).catch(() => {
    // Non-fatal: session creation proceeds with peer's existing models if sync fails.
  });
  const reply = await provider.dispatchDeviceRpc(reqCtx, deviceId, {
    method: 'host.session.create',
    params,
  });
  return {
    ok: true,
    deviceId,
    spaceId,
    result: reply.result,
  };
}

module.exports = {
  CreatePeerSessionSchema,
  isStrictOwnerMatch,
  requireOwnerOnlinePeer,
  buildPeerDeviceTargets,
  prepareTransferRequest,
  executeCreatePeerSession,
};
