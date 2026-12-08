import {
  CloudGatewayClient,
  subscribeCloudAuthInvalid,
  subscribeCloudTokenRefresh,
} from './cloud-client.js';
import {
  resolveDevicesUpdatedState,
} from './cloud-frames.js';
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
} from './cloud-session-ops.js';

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
 * }} ctx
 */
function handleDevicesUpdatedFrame({ frame, cloud, onRefresh, onSpaceSync }) {
  if (cloud) {
    const currentBound = typeof cloud.boundDeviceId === 'string' ? cloud.boundDeviceId : '';
    const resolved = resolveDevicesUpdatedState(currentBound, cloud.devicesUpdatedAtMs, frame);
    if (resolved.stale) return;
    cloud.boundDeviceId = resolved.boundDeviceId;
    if (resolved.updatedAtMs !== null) {
      cloud.devicesUpdatedAtMs = resolved.updatedAtMs;
    }
    if (Array.isArray(frame.devices)) {
      cloud.devices = frame.devices;
    }
    onSpaceSync?.({
      ...(cloud.client?.helloAck || {}),
      spaceId: cloud.spaceId,
      role: cloud.role,
      runtimeState: cloud.runtimeState,
      boundDeviceId: resolved.boundDeviceId,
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
 * }} params
 */
export function handleCloudPushFrame({
  frame,
  form = null,
  cloud = null,
  storage = globalThis.localStorage,
  onRefresh,
  onSpaceSync,
}) {
  if (!frame || typeof frame !== 'object') return;
  /** @type {Record<string, () => void>} */
  const handlers = {
    'account.profile_updated': () => handleProfileUpdatedFrame({ frame, cloud, storage, onRefresh }),
    'account.subscription_updated': () => handleSubscriptionUpdatedFrame({ form, onRefresh }),
    'devices.updated': () => handleDevicesUpdatedFrame({ frame, cloud, onRefresh, onSpaceSync }),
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
 * Classify whether an active runtime matches an incoming serverOrigin + userId event.
 * @param {{ client?: any, paired?: any } | null | undefined} rt
 * @param {string} serverOrigin
 * @param {string} incomingUserId
 * @returns {'different_server' | 'different_account' | 'same_account'}
 */
function matchRuntimeAccount(rt, serverOrigin, incomingUserId) {
  if (!rt?.client || !rt?.paired || rt.paired.serverOrigin !== serverOrigin) {
    return 'different_server';
  }
  const rtUid = String(rt.paired.user?.id || rt.client.userId || '').trim();
  const updUid = String(incomingUserId || '').trim();
  if (rtUid && updUid) {
    return rtUid === updUid ? 'same_account' : 'different_account';
  }
  if (!rtUid && !updUid) {
    return 'same_account';
  }
  return 'different_account';
}

/**
 * Bind cross-tab same-origin `storage` sync and in-tab token-refresh / auth-invalid propagation to
 * an active cloud runtime reference (`{ client, paired, onRefresh, onSpaceSync }`).
 *
 * @param {{
 *   form: CloudSessionUiForm,
 *   getActiveRuntime: () => { client?: any, paired?: any, onRefresh?: () => void, onSpaceSync?: (ack: any, client: any) => void } | null,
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
    const match = matchRuntimeAccount(rt, updatedSession.serverOrigin, updUid);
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
    const match = matchRuntimeAccount(rt, invalidInfo.serverOrigin, invalidInfo.userId);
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
      rt?.client?.handleExternalLogout?.('已在官网退出 Wisle 账号，请重新登录');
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
    });
  };
  const sessionUserId = String(session.user?.id || '').trim();
  const client = new CloudGatewayClient({
    serverUrl: session.serverOrigin,
    accessToken: session.accessToken,
    refreshToken: session.refreshToken,
    userId: sessionUserId,
    spaceId: targetSpaceId,
    spaceName,
    serverDisplayName: session.serverDisplayName,
    storage,
    ...(webSocketFactory ? { webSocketFactory } : {}),
    ...(fetchImpl ? { fetchImpl } : {}),
    onTokenRefreshed: (/** @type {{ accessToken?: string, refreshToken?: string, expiresAtMs?: number | null, expiresInSec?: number, user?: any }} */ tokens) => {
      if (storage) {
        const currentStored = loadCloudSession(storage);
        if (
          !currentStored
          || currentStored.serverOrigin !== session.serverOrigin
          || (sessionUserId && currentStored.user?.id && currentStored.user.id !== sessionUserId)
        ) {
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
  return {
    client,
    serverId: `cloud:${latest.serverId || latest.serverOrigin}:${resolvedSpaceId || 'default'}`,
    spaceId: resolvedSpaceId,
    spaceName: resolvedName,
    computerName: resolvedName,
    serverOrigin: latest.serverOrigin,
    serverDisplayName: latest.serverDisplayName || latest.serverOrigin,
    user: latest.user,
    spaces: latest.spaces,
    role: ack?.role || matched?.role || 'member',
    runtimeState: ack?.runtimeState || 'running',
    boundDeviceId: ack?.boundDeviceId || '',
    transportMode: 'cloud',
    getTransportMode: () => 'cloud',
    refreshComputerName: () => resolvedName,
    getAuthError: () => client.getAuthError(),
  };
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
  onRefresh,
}) {
  const session = loadCloudSession(storage);
  if (!session) throw new Error('请先登录 Wisle 云端账号');
  const targetSpaceId = spaceId || session.activeSpaceId || session.spaces[0]?.id || '';
  const spaceObj = session.spaces.find((s) => s.id === targetSpaceId) || session.spaces[0] || null;
  const spaceName = spaceObj?.name || session.serverDisplayName || 'Wisle 云端空间';
  /** @type {{ client: CloudGatewayClient, paired?: Record<string, any>, onRefresh?: () => void }} */
  const runtime = /** @type {any} */ ({});
  const client = createGatewaySessionClient({
    form,
    session,
    targetSpaceId,
    spaceName,
    storage,
    webSocketFactory,
    fetchImpl,
    runtime,
    onSpaceSync,
    onRefresh,
  });
  runtime.client = client;
  const ack = await connectWithAbortSignal(client, signal);
  if (signal?.aborted) {
    await client.close();
    return null;
  }
  const latest = loadCloudSession(storage) || session;
  const resolvedSpaceId = ack?.spaceId || targetSpaceId;
  if (resolvedSpaceId) setActiveCloudSpace(resolvedSpaceId, storage);
  const paired = buildPairedGatewayRecord(latest, client, ack, targetSpaceId, spaceName);
  runtime.paired = paired;
  return { paired, runtime };
}
