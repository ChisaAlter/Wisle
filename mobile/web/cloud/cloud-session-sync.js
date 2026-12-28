import {
  CloudGatewayClient,
  CloudGatewayError,
  subscribeCloudAuthInvalid,
  subscribeCloudTokenRefresh,
} from './cloud-client.js';
import {
  resolveDevicesUpdatedState,
} from './cloud-frames.js';
import {
  extractOnlineSharedDevices,
  mergeDevicesUpdatedList,
  resolveAccountHubSpaceId,
} from '../host/peer-provenance.js';
import { createDraftStore } from '../chisacode/controller.js';
import {
  loadCloudSession,
  mergeCloudUserSummary,
  saveCloudSession,
  setActiveCloudSpace,
  subscribeWebSessionStorageSync,
} from './cloud-store.js';
import {
  nextOpSeq,
  resetCloudSessionUiCache,
} from './cloud-session-state.js';

/**
 * @typedef {import('./cloud-store.js').CloudSessionState} CloudSessionState
 * @typedef {import('./cloud-session-ops.js').CloudSessionUiForm} CloudSessionUiForm
 */

/** @param {Record<string, any>} frame */
function extractIncomingProfileUser(frame) {
  if (!frame.user || typeof frame.user !== 'object') return null;
  const hasTimestamp =
    typeof frame.updatedAtMs === 'number' &&
    Number.isFinite(frame.updatedAtMs) &&
    frame.user.updatedAtMs === undefined;
  return {
    ...frame.user,
    ...(hasTimestamp ? { updatedAtMs: frame.updatedAtMs } : {}),
  };
}

/**
 * @param {Record<string, any>} frame
 * @param {CloudSessionState | null} stored
 * @param {Record<string, any> | null} cloud
 * @returns {boolean}
 */
function isFrameForActiveUser(frame, stored, cloud) {
  const frameUserId = typeof frame.userId === 'string' ? frame.userId.trim() : '';
  const storedUserId = String(stored?.user?.id || cloud?.user?.id || '').trim();
  return !(frameUserId && storedUserId && frameUserId !== storedUserId);
}

/**
 * @param {{
 *   frame: Record<string, any>,
 *   cloud: Record<string, any> | null,
 *   storage: Storage | null | undefined,
 *   onRefresh?: () => void,
 * }} ctx
 */
function handleProfileUpdatedFrame({ frame, cloud, storage, onRefresh }) {
  const stored = storage ? loadCloudSession(storage) : null;
  if (!isFrameForActiveUser(frame, stored, cloud)) return;
  const incomingUser = extractIncomingProfileUser(frame);
  if (!incomingUser) return;
  let nextUser = mergeCloudUserSummary(stored?.user ?? cloud?.user ?? null, incomingUser);
  if (stored && storage) {
    nextUser = saveCloudSession({ user: nextUser }, storage).user;
  }
  if (cloud) {
    cloud.user = nextUser;
  }
  onRefresh?.();
}

/**
 * @param {{
 *   form: CloudSessionUiForm | null,
 *   onRefresh?: () => void,
 * }} ctx
 */
function handleSubscriptionUpdatedFrame({ form, onRefresh }) {
  if (form) {
    nextOpSeq(form, 'billingSeq');
    form.billing = null;
    form.billingKey = '';
    form.billingError = '';
    form.billingLoading = false;
  }
  onRefresh?.();
}

/**
 * @param {{
 *   frame: Record<string, any>,
 *   cloud: Record<string, any> | null,
 *   onRefresh?: () => void,
 *   onSpaceSync?: (ack: Record<string, any>) => void,
 *   onDevicesChanged?: (change: {
 *     devices: any[],
 *     onlineSharedDevices: import('../host/peer-provenance.js').CloudSharedDevice[],
 *     wentOfflineMachineIds: string[],
 *     cameOnlineMachineIds: string[],
 *   }) => void,
 * }} ctx
 */
function handleDevicesUpdatedFrame({ frame, cloud, onRefresh, onSpaceSync, onDevicesChanged }) {
  if (cloud) {
    const currentBound = typeof cloud.boundDeviceId === 'string' ? cloud.boundDeviceId : '';
    const resolved = resolveDevicesUpdatedState(currentBound, cloud.devicesUpdatedAtMs, frame);
    if (resolved.stale) return;
    cloud.boundDeviceId = resolved.boundDeviceId;
    if (resolved.updatedAtMs !== null) {
      cloud.devicesUpdatedAtMs = resolved.updatedAtMs;
    }
    const merged = mergeDevicesUpdatedList(cloud.devices, frame);
    cloud.devices = merged.devices;
    cloud.onlineSharedDevices = merged.onlineSharedDevices;
    onDevicesChanged?.(merged);
    onSpaceSync?.({
      ...(cloud.client?.helloAck || {}),
      spaceId: cloud.spaceId,
      role: cloud.role,
      runtimeState: cloud.runtimeState,
      boundDeviceId: resolved.boundDeviceId,
      devices: merged.devices,
    });
  }
  onRefresh?.();
}

/**
 * Consume server-pushed WS account/billing/device invalidation frames (`account.profile_updated`,
 * `account.subscription_updated`, `devices.updated`), updating persisted user profile and
 * invalidating stale billing/device state.
 *
 * @param {{
 *   frame: Record<string, any>,
 *   form?: CloudSessionUiForm | null,
 *   cloud?: Record<string, any> | null,
 *   storage?: Storage | null,
 *   onRefresh?: () => void,
 *   onSpaceSync?: (ack: Record<string, any>) => void,
 *   onDevicesChanged?: (change: {
 *     devices: any[],
 *     onlineSharedDevices: import('../host/peer-provenance.js').CloudSharedDevice[],
 *     wentOfflineMachineIds: string[],
 *     cameOnlineMachineIds: string[],
 *   }) => void,
 * }} params
 */
export function handleCloudPushFrame({
  frame,
  form = null,
  cloud = null,
  storage = globalThis.localStorage,
  onRefresh,
  onSpaceSync,
  onDevicesChanged,
}) {
  if (!frame || typeof frame !== 'object') return;
  /** @type {Record<string, () => void>} */
  const handlers = {
    'account.profile_updated': () => handleProfileUpdatedFrame({ frame, cloud, storage, onRefresh }),
    'account.subscription_updated': () => handleSubscriptionUpdatedFrame({ form, onRefresh }),
    'devices.updated': () => handleDevicesUpdatedFrame({ frame, cloud, onRefresh, onSpaceSync, onDevicesChanged }),
  };
  handlers[String(frame.type || '')]?.();
}

/**
 * @param {CloudSessionUiForm} form
 * @param {() => { client?: any, paired?: any, onRefresh?: () => void } | null} getActiveRuntime
 * @param {(() => void) | undefined} onDockRefresh
 * @param {CloudSessionState} nextSession
 * @param {{ accountChanged: boolean }} info
 */
function handleSyncedStorageUpdate(form, getActiveRuntime, onDockRefresh, nextSession, info) {
  if (info.accountChanged) resetCloudSessionUiCache(form);
  const rt = getActiveRuntime();
  if (rt?.paired && rt.paired.serverOrigin === nextSession.serverOrigin) {
    if (info.accountChanged) {
      rt.client?.handleExternalLogout?.('Wisle 账号已切换，请重新连接');
    } else {
      rt.client?.updateTokens?.({
        accessToken: nextSession.accessToken,
        refreshToken: nextSession.refreshToken,
      });
      if (nextSession.user) rt.paired.user = nextSession.user;
    }
    rt.onRefresh?.();
  }
  onDockRefresh?.();
}

/**
 * Resolve the immutable userId & epoch attached to an active runtime.
 * @param {{ client?: any, paired?: any, identity?: { serverOrigin?: string, userId?: string, sessionEpoch?: number } }} rt
 * @returns {{ boundOrigin: string, rtUid: string, rtEpoch: number }}
 */
function readRuntimeIdentity(rt) {
  return {
    boundOrigin: rt.identity?.serverOrigin || rt.paired?.serverOrigin || rt.client?.serverUrl || '',
    rtUid: String(rt.identity?.userId || rt.client?.userId || rt.paired?.user?.id || '').trim(),
    rtEpoch: Number(rt.identity?.sessionEpoch ?? rt.client?.sessionEpoch) || 0,
  };
}

/**
 * Classify whether an active runtime matches an incoming serverOrigin + userId + sessionEpoch event.
 * Prefers the immutable `rt.identity` captured at `connectCloudGatewaySession` entry over mutable `paired`.
 * @param {{ client?: any, paired?: any, identity?: { serverOrigin?: string, userId?: string, sessionEpoch?: number } } | null | undefined} rt
 * @param {string} serverOrigin
 * @param {string} incomingUserId
 * @param {number} [incomingEpoch]
 * @returns {'different_server' | 'different_account' | 'same_account'}
 */
function matchRuntimeAccount(rt, serverOrigin, incomingUserId, incomingEpoch = 0) {
  if (!rt?.client) return 'different_server';
  const { boundOrigin, rtUid, rtEpoch } = readRuntimeIdentity(rt);
  if (!boundOrigin || boundOrigin !== serverOrigin) return 'different_server';
  const updUid = String(incomingUserId || '').trim();
  if (rtUid !== updUid && (rtUid || updUid)) return 'different_account';
  const nextEpoch = Number(incomingEpoch) || 0;
  if (rtEpoch !== nextEpoch) return 'different_account';
  return 'same_account';
}

/**
 * Capture immutable account/server/epoch identity bound to one `CloudGatewayClient` instance.
 * @param {CloudSessionState} session
 * @returns {{ serverOrigin: string, userId: string, sessionEpoch: number }}
 */
function captureRuntimeIdentity(session) {
  return {
    serverOrigin: session.serverOrigin,
    userId: String(session.user?.id || '').trim(),
    sessionEpoch: typeof session.sessionEpoch === 'number' && Number.isFinite(session.sessionEpoch)
      ? session.sessionEpoch
      : 0,
  };
}

/**
 * Verify a newly loaded storage snapshot still belongs to the exact captured connection identity.
 * @param {CloudSessionState | null} latest
 * @param {{ serverOrigin: string, userId: string, sessionEpoch: number }} entryIdentity
 * @param {Record<string, any> | null} ack
 * @returns {boolean}
 */
function isSameConnectedAccount(latest, entryIdentity, ack) {
  if (!latest || latest.serverOrigin !== entryIdentity.serverOrigin) return false;
  const latestUid = String(latest.user?.id || '').trim();
  const ackUid = String(ack?.userId || '').trim();
  if (entryIdentity.userId) {
    if (latestUid && latestUid !== entryIdentity.userId) return false;
    if (ackUid && ackUid !== entryIdentity.userId) return false;
    if (!latestUid) return false;
  } else if (latestUid) {
    return false;
  }
  const latestEpoch = typeof latest.sessionEpoch === 'number' && Number.isFinite(latest.sessionEpoch)
    ? latest.sessionEpoch
    : 0;
  if (latestEpoch !== entryIdentity.sessionEpoch) {
    return false;
  }
  return true;
}

/**
 * Bind cross-tab same-origin `storage` sync and in-tab token-refresh / auth-invalid propagation to
 * an active cloud runtime reference (`{ client, paired, identity, onRefresh, onSpaceSync }`).
 *
 * @param {{
 *   form: CloudSessionUiForm,
 *   getActiveRuntime: () => { client?: any, paired?: any, identity?: { serverOrigin?: string, userId?: string, sessionEpoch?: number }, onRefresh?: () => void, onSpaceSync?: (ack: any, client: any) => void } | null,
 *   onDockRefresh?: () => void,
 *   storage?: Storage | null,
 *   windowObj?: any,
 *   location?: { origin?: string } | null,
 * }} params
 * @returns {() => void}
 */
export function attachCloudSessionSyncBridge({
  form,
  getActiveRuntime,
  onDockRefresh,
  storage = globalThis.localStorage,
  windowObj = globalThis.window,
  location = globalThis.location,
}) {
  const disposeTokenSub = subscribeCloudTokenRefresh((updatedSession) => {
    const rt = getActiveRuntime();
    const updUid = String(updatedSession.user?.id || '').trim();
    const match = matchRuntimeAccount(rt, updatedSession.serverOrigin, updUid, updatedSession.sessionEpoch);
    if (rt && match === 'different_account') {
      resetCloudSessionUiCache(form);
      rt.client?.handleExternalLogout?.('Wisle 账号已切换，请重新连接');
      rt.onRefresh?.();
    } else if (rt && match === 'same_account') {
      rt.client.updateTokens({
        accessToken: updatedSession.accessToken,
        refreshToken: updatedSession.refreshToken,
        userId: updUid,
      });
      if (updatedSession.user && rt.paired) {
        rt.paired.user = updatedSession.user;
      }
      rt.onRefresh?.();
    }
    onDockRefresh?.();
  });

  const disposeAuthInvalidSub = subscribeCloudAuthInvalid((invalidInfo) => {
    const rt = getActiveRuntime();
    const match = matchRuntimeAccount(rt, invalidInfo.serverOrigin, invalidInfo.userId, invalidInfo.sessionEpoch);
    if (rt && match === 'same_account') {
      resetCloudSessionUiCache(form);
      rt.client?.handleExternalLogout?.('Wisle 登录凭据已失效，请重新登录');
      rt.onRefresh?.();
    }
    onDockRefresh?.();
  });

  const disposeStorageSub = subscribeWebSessionStorageSync({
    onLogout: () => {
      resetCloudSessionUiCache(form);
      const rt = getActiveRuntime();
      rt?.client?.handleExternalLogout?.('已在其他页面退出 Wisle 账号，请重新登录');
      rt?.onRefresh?.();
      onDockRefresh?.();
    },
    onSessionUpdated: (nextSession, info) => {
      handleSyncedStorageUpdate(form, getActiveRuntime, onDockRefresh, nextSession, info);
    },
  }, { storage, windowObj, location });

  return () => {
    disposeTokenSub();
    disposeAuthInvalidSub();
    disposeStorageSub();
  };
}

/**
 * @param {{ expiresAtMs?: number | null, expiresInSec?: number }} tokens
 * @returns {number | undefined}
 */
function resolveRefreshedExpiry(tokens) {
  if (typeof tokens.expiresAtMs === 'number' && Number.isFinite(tokens.expiresAtMs)) {
    return tokens.expiresAtMs;
  }
  if (typeof tokens.expiresInSec === 'number' && Number.isFinite(tokens.expiresInSec)) {
    return Date.now() + tokens.expiresInSec * 1000;
  }
  return undefined;
}

/**
 * @param {{
 *   form: CloudSessionUiForm,
 *   session: CloudSessionState,
 *   targetSpaceId: string,
 *   spaceName: string,
 *   storage: Storage | null | undefined,
 *   webSocketFactory?: (url: string, protocols?: string[]) => WebSocket,
 *   fetchImpl?: typeof fetch,
 *   runtime: { client: CloudGatewayClient, paired?: Record<string, any>, onRefresh?: () => void },
 *   onSpaceSync?: (ack: Record<string, any>, client: CloudGatewayClient) => void,
 *   onDevicesChanged?: (change: any, client: CloudGatewayClient) => void,
 *   onRefresh?: () => void,
 * }} ctx
 * @returns {CloudGatewayClient}
 */
function createGatewaySessionClient({
  form,
  session,
  targetSpaceId,
  spaceName,
  storage,
  webSocketFactory,
  fetchImpl,
  runtime,
  onSpaceSync,
  onDevicesChanged,
  onRefresh,
}) {
  const onPushFrame = (/** @type {Record<string, any>} */ frame) => {
    handleCloudPushFrame({
      frame,
      form,
      cloud: runtime.paired || null,
      storage,
      onRefresh: () => {
        runtime.onRefresh?.();
        onRefresh?.();
      },
      onSpaceSync: (ack) => onSpaceSync?.(ack, runtime.client),
      onDevicesChanged: (change) => onDevicesChanged?.(change, runtime.client),
    });
  };
  const entryIdentity = captureRuntimeIdentity(session);
  const client = new CloudGatewayClient({
    serverUrl: session.serverOrigin,
    accessToken: session.accessToken,
    refreshToken: session.refreshToken,
    userId: entryIdentity.userId,
    sessionEpoch: entryIdentity.sessionEpoch,
    spaceId: targetSpaceId,
    spaceName,
    serverDisplayName: session.serverDisplayName,
    storage,
    ...(webSocketFactory ? { webSocketFactory } : {}),
    ...(fetchImpl ? { fetchImpl } : {}),
    onTokenRefreshed: (/** @type {{ accessToken?: string, refreshToken?: string, expiresAtMs?: number | null, expiresInSec?: number, user?: any }} */ tokens) => {
      if (storage) {
        const currentStored = loadCloudSession(storage);
        if (!isSameConnectedAccount(currentStored, entryIdentity, null)) {
          return;
        }
      }
      const expiresAtMs = resolveRefreshedExpiry(tokens);
      const saved = saveCloudSession({
        accessToken: tokens.accessToken,
        ...(tokens.refreshToken ? { refreshToken: tokens.refreshToken } : {}),
        ...(expiresAtMs !== undefined ? { expiresAtMs } : {}),
        ...(tokens.user !== undefined ? { user: tokens.user } : {}),
      }, storage);
      if (runtime.paired && saved.user) {
        runtime.paired.user = saved.user;
      }
    },
    onSpaceChanged: (/** @type {Record<string, any>} */ ack) => onSpaceSync?.(ack, client),
    onProfileUpdated: onPushFrame,
    onSubscriptionUpdated: onPushFrame,
    onDevicesUpdated: onPushFrame,
  });
  return client;
}

/**
 * @param {CloudGatewayClient} client
 * @param {AbortSignal | undefined} signal
 * @returns {Promise<Record<string, any> | null>}
 */
async function connectWithAbortSignal(client, signal) {
  const closeOnAbort = () => {
    void client.close().catch(() => {
      /* Abort teardown is best-effort while disconnecting. */
    });
  };
  signal?.addEventListener('abort', closeOnAbort, { once: true });
  try {
    return await client.connect();
  } finally {
    signal?.removeEventListener('abort', closeOnAbort);
  }
}

/** @param {CloudSessionState} session @param {Record<string, any> | null} ack */
function cloudAccountIdentity(session, ack) {
  // Use the member at the keyboard, not the execution owner of the shared Space.
  const actorId = session.user?.id || ack?.actorUserId || ack?.userId || '';
  const accountKey = JSON.stringify([session.serverOrigin, session.serverId, actorId || session.sessionEpoch]);
  return { actorId, accountKey, nodeId: session.serverId || session.serverOrigin };
}

/**
 * @param {CloudSessionState} latest
 * @param {CloudGatewayClient} client
 * @param {Record<string, any> | null} ack
 * @param {string} targetSpaceId
 * @param {string} spaceName
 */
function buildPairedGatewayRecord(latest, client, ack, targetSpaceId, spaceName) {
  const resolvedSpaceId = ack?.spaceId || targetSpaceId;
  const matched = latest.spaces.find((s) => s.id === resolvedSpaceId) || latest.spaces[0] || null;
  const resolvedName = matched?.name || spaceName;
  const identity = cloudAccountIdentity(latest, ack);
  const initialDevices = Array.isArray(ack?.devices)
    ? ack.devices.slice()
    : (Array.isArray(client?.devices) ? client.devices.slice() : []);
  return {
    client,
    ...identity,
    serverId: cloudSpaceKey(identity.accountKey, resolvedSpaceId),
    spaceId: resolvedSpaceId,
    accountHubSpaceId: resolveAccountHubSpaceId(latest),
    spaceName: resolvedName,
    computerName: resolvedName,
    serverOrigin: latest.serverOrigin,
    serverMode: latest.serverMode,
    serverDisplayName: latest.serverDisplayName || latest.serverOrigin,
    user: latest.user,
    spaces: latest.spaces,
    role: ack?.role || matched?.role || 'member',
    runtimeState: ack?.runtimeState || '',
    boundDeviceId: ack?.boundDeviceId || '',
    devices: initialDevices,
    onlineSharedDevices: extractOnlineSharedDevices(initialDevices),
    transportMode: 'cloud',
    getTransportMode: () => 'cloud',
    refreshComputerName: () => resolvedName,
    getAuthError: () => client.getAuthError(),
  };
}

/** @param {string} accountKey @param {string} spaceId */
export function cloudSpaceKey(accountKey, spaceId) {
  return `cloud:${accountKey}:${spaceId || 'default'}`;
}

/** @param {Storage} storage @param {Record<string, any>} cloud */
export function createCloudDraftStore(storage, cloud) {
  const space = cloud.spaces.find((/** @type {any} */ item) => item.id === cloud.spaceId);
  // Old team drafts have no author. Only a personal space has a single known writer.
  const ownPersonal = cloud.actorId && space?.kind === 'personal' && space.ownerUserId === cloud.actorId;
  const previousId = ownPersonal ? cloudSpaceKey(cloud.nodeId, cloud.spaceId) : '';
  return createDraftStore(storage, cloud.serverId, previousId);
}

/**
 * Verify post-handshake storage snapshot matches entry identity, closing the stale client otherwise.
 * @param {CloudGatewayClient} client
 * @param {Storage | null | undefined} storage
 * @param {CloudSessionState} fallbackSession
 * @param {{ serverOrigin: string, userId: string, sessionEpoch: number }} entryIdentity
 * @param {Record<string, any> | null} ack
 * @returns {Promise<CloudSessionState>}
 */
async function confirmPostHandshakeSession(client, storage, fallbackSession, entryIdentity, ack) {
  if (!storage) return fallbackSession;
  const latest = loadCloudSession(storage);
  if (!isSameConnectedAccount(latest, entryIdentity, ack)) {
    await client.close();
    throw new CloudGatewayError('云端账号已切换或退出，请重新连接', {
      code: 'CLOUD_SESSION_CHANGED',
      status: 409,
      retryable: false,
    });
  }
  return latest || fallbackSession;
}

/**
 * Create and connect a `CloudGatewayClient`, wire token-refresh user profile
 * preservation and WS push-frame handlers (`account.profile_updated`,
 * `account.subscription_updated`, `devices.updated`), and return the paired record.
 *
 * @param {{
 *   form: CloudSessionUiForm,
 *   spaceId?: string,
 *   signal?: AbortSignal,
 *   storage?: Storage | null,
 *   webSocketFactory?: (url: string, protocols?: string[]) => WebSocket,
 *   fetchImpl?: typeof fetch,
 *   onSpaceSync?: (ack: Record<string, any>, client: CloudGatewayClient) => void,
 *   onDevicesChanged?: (change: any, client: CloudGatewayClient) => void,
 *   onRefresh?: () => void,
 * }} params
 */
export async function connectCloudGatewaySession({
  form,
  spaceId = '',
  signal,
  storage = globalThis.localStorage,
  webSocketFactory,
  fetchImpl,
  onSpaceSync,
  onDevicesChanged,
  onRefresh,
}) {
  const session = loadCloudSession(storage);
  if (!session) throw new Error('请先登录 Wisle 云端账号');
  const entryIdentity = captureRuntimeIdentity(session);
  const targetSpaceId = spaceId || session.activeSpaceId || resolveAccountHubSpaceId(session) || session.spaces[0]?.id || '';
  const spaceObj = session.spaces.find((s) => s.id === targetSpaceId) || session.spaces[0] || null;
  const spaceName = spaceObj?.name || session.serverDisplayName || 'Wisle 云端空间';
  /** @type {{ client: CloudGatewayClient, paired?: Record<string, any>, identity?: { serverOrigin: string, userId: string, sessionEpoch: number }, onRefresh?: () => void }} */
  const runtime = /** @type {any} */ ({ identity: entryIdentity });
  const client = createGatewaySessionClient({
    form, session, targetSpaceId, spaceName, storage, webSocketFactory, fetchImpl, runtime, onSpaceSync, onDevicesChanged, onRefresh,
  });
  runtime.client = client;
  const ack = await connectWithAbortSignal(client, signal);
  if (signal?.aborted) {
    await client.close();
    return null;
  }
  const effectiveSession = await confirmPostHandshakeSession(client, storage, session, entryIdentity, ack);
  const resolvedSpaceId = ack?.spaceId || targetSpaceId;
  if (resolvedSpaceId) setActiveCloudSpace(resolvedSpaceId, storage);
  const paired = buildPairedGatewayRecord(effectiveSession, client, ack, targetSpaceId, spaceName);
  runtime.paired = paired;
  return { paired, runtime };
}
