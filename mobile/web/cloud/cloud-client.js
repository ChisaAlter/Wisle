import {
  buildMobileWsUrl,
  isSameOriginCloudServer,
  loadCloudSession,
  mergeCloudUserSummary,
  normalizeServerUrl,
  saveCloudSession,
} from './cloud-store.js';
import {
  CloudGatewayError,
  authErrorFromClose,
  createCloudId,
  exportCloudSessionBundle,
  fetchAuthProviders,
  fetchBillingSummary,
  fetchCloudDevices,
  fetchServerInfo,
  importCloudSessionBundle,
  isAuthClose,
  loginWithPassword,
  loginWithToken,
  logoutCloudSession,
  normalizeSafeExternalHttpUrl,
  redeemSubscriptionCode,
  refreshCloudToken,
  startExternalAuth,
  updateSpaceSandboxConfig,
} from './cloud-api.js';
import {
  buildWsProtocols,
  dispatchTrackedFrame,
  emitGatewayMuxFrame,
  parseGatewayJson,
  rejectPendingMap,
  resolveGatewayPong,
  resolveGatewayRpcResponse,
  sendGatewayJson,
  sendMuxSubscribeFrame,
} from './cloud-frames.js';

export {
  CloudGatewayError,
  exportCloudSessionBundle,
  fetchAuthProviders,
  fetchBillingSummary,
  fetchCloudDevices,
  fetchServerInfo,
  importCloudSessionBundle,
  loginWithPassword,
  loginWithToken,
  logoutCloudSession,
  normalizeSafeExternalHttpUrl,
  redeemSubscriptionCode,
  refreshCloudToken,
  startExternalAuth,
  updateSpaceSandboxConfig,
};

const PROACTIVE_REFRESH_WINDOW_MS = 60_000;
const SAME_ORIGIN_WEBLOCK_NAME = 'wisle_refresh_token_lock';

/** @type {Map<string, Promise<CloudRefreshOutcome>>} */
const inFlightRefreshes = new Map();
/** @type {Map<string, string>} */
const rotationKeyByRefreshToken = new Map();
/** @type {Set<(session: import('./cloud-store.js').CloudSessionState, raw: any) => void>} */
const tokenRefreshSubscribers = new Set();

/**
 * @typedef {{
 *   ok: boolean,
 *   status: 'refreshed' | 'reused' | 'stale_session' | 'missing_refresh_token' | 'auth_invalid' | 'transient_error',
 *   session?: import('./cloud-store.js').CloudSessionState | null,
 *   tokens?: any,
 *   error?: Error,
 * }} CloudRefreshOutcome
 */

/**
 * Subscribe to token/profile updates committed by single-flight REST/WS refreshes.
 * @param {(session: import('./cloud-store.js').CloudSessionState, raw: any) => void} listener
 * @returns {() => void}
 */
export function subscribeCloudTokenRefresh(listener) {
  if (typeof listener !== 'function') return () => {};
  tokenRefreshSubscribers.add(listener);
  return () => {
    tokenRefreshSubscribers.delete(listener);
  };
}

/**
 * @param {unknown} error
 * @returns {boolean}
 */
export function isCloudTokenExpiredError(error) {
  if (!error || typeof error !== 'object') return false;
  const err = /** @type {{ status?: number, code?: string }} */ (error);
  return err.status === 401;
}

/**
 * @param {import('./cloud-store.js').CloudSessionState | null | undefined} a
 * @param {import('./cloud-store.js').CloudSessionState | null | undefined} b
 * @returns {boolean}
 */
function isSameAccountIdentity(a, b) {
  if (!a || !b) return false;
  if (String(a.serverOrigin || '') !== String(b.serverOrigin || '')) return false;
  const uidA = String(a.user?.id || '').trim();
  const uidB = String(b.user?.id || '').trim();
  if (uidA && uidB) return uidA === uidB;
  return true;
}

/**
 * @param {string} refreshToken
 * @returns {string}
 */
function getOrCreateRotationKey(refreshToken) {
  let key = rotationKeyByRefreshToken.get(refreshToken);
  if (!key) {
    key = createCloudId('rot');
    if (rotationKeyByRefreshToken.size > 32) {
      const oldest = rotationKeyByRefreshToken.keys().next().value;
      if (oldest !== undefined) rotationKeyByRefreshToken.delete(oldest);
    }
    rotationKeyByRefreshToken.set(refreshToken, key);
  }
  return key;
}

/**
 * @template T
 * @param {string} serverOrigin
 * @param {Storage | null | undefined} storage
 * @param {{ origin?: string } | null | undefined} locationLike
 * @param {() => Promise<T>} fn
 * @returns {Promise<T>}
 */
async function withSameOriginRefreshLock(serverOrigin, storage, locationLike, fn) {
  const canUseWebLock = Boolean(
    storage &&
    storage === globalThis.localStorage &&
    isSameOriginCloudServer(serverOrigin, locationLike) &&
    typeof globalThis.navigator?.locks?.request === 'function',
  );
  if (!canUseWebLock) return fn();
  return globalThis.navigator.locks.request(SAME_ORIGIN_WEBLOCK_NAME, async () => fn());
}

/**
 * Single-flight refresh token rotation with `Idempotency-Key`, cross-tab Web Lock coordination
 * (in same-origin mode), stale-session guards, and user profile (`avatarUrl`/`displayName`/`updatedAtMs`)
 * preservation.
 *
 * @param {{
 *   session: import('./cloud-store.js').CloudSessionState,
 *   failedAccessToken?: string,
 *   storage?: Storage | null,
 *   fetchImpl?: typeof fetch,
 *   location?: { origin?: string } | null,
 *   getLiveSession?: () => import('./cloud-store.js').CloudSessionState | null,
 *   onRefreshed?: (session: import('./cloud-store.js').CloudSessionState, raw: any) => void,
 *   onAuthInvalid?: (error: Error) => void,
 * }} opts
 * @returns {Promise<CloudRefreshOutcome>}
 */
export async function refreshCloudSessionSingleFlight(opts) {
  const {
    session,
    failedAccessToken = '',
    storage = globalThis.localStorage,
    fetchImpl = globalThis.fetch,
    location: locationLike = globalThis.location,
    getLiveSession,
    onRefreshed,
    onAuthInvalid,
  } = opts;
  const serverOrigin = normalizeServerUrl(session.serverOrigin);
  const userId = String(session.user?.id || '').trim();
  const staleToken = String(failedAccessToken || session.accessToken || '').trim();
  const flightKey = `${serverOrigin}::${userId}::${staleToken}`;

  const existing = inFlightRefreshes.get(flightKey);
  if (existing) {
    return existing;
  }

  const readCurrentLive = () => {
    if (typeof getLiveSession === 'function') return getLiveSession();
    if (storage) return loadCloudSession(storage, { location: locationLike });
    return session;
  };

  const execute = async () => {
    const live = readCurrentLive();
    if (storage || typeof getLiveSession === 'function') {
      if (!live || !isSameAccountIdentity(live, session)) {
        return /** @type {CloudRefreshOutcome} */ ({ ok: false, status: 'stale_session', session: null });
      }
      if (staleToken && live.accessToken && live.accessToken !== staleToken) {
        return /** @type {CloudRefreshOutcome} */ ({ ok: true, status: 'reused', session: live });
      }
    }

    const baseSession = live || session;
    const currentRefresh = String(baseSession.refreshToken || session.refreshToken || '').trim();
    if (!currentRefresh) {
      return /** @type {CloudRefreshOutcome} */ ({ ok: false, status: 'missing_refresh_token', session: null });
    }

    const idempotencyKey = getOrCreateRotationKey(currentRefresh);
    let refreshed;
    try {
      refreshed = await refreshCloudToken(serverOrigin, currentRefresh, {
        fetchImpl,
        idempotencyKey,
      });
    } catch (error) {
      const err = error instanceof Error ? error : new Error(String(error));
      const status = /** @type {any} */ (err).status;
      if (status === 400 || status === 401) {
        rotationKeyByRefreshToken.delete(currentRefresh);
        onAuthInvalid?.(err);
        return /** @type {CloudRefreshOutcome} */ ({ ok: false, status: 'auth_invalid', error: err });
      }
      return /** @type {CloudRefreshOutcome} */ ({ ok: false, status: 'transient_error', error: err });
    }

    if (!refreshed?.accessToken) {
      return /** @type {CloudRefreshOutcome} */ ({
        ok: false,
        status: 'transient_error',
        error: new CloudGatewayError('刷新令牌未返回有效 accessToken', { code: 'INVALID_RESPONSE', status: 500 }),
      });
    }

    const postLive = readCurrentLive();
    if (storage || typeof getLiveSession === 'function') {
      if (!postLive || !isSameAccountIdentity(postLive, session)) {
        return /** @type {CloudRefreshOutcome} */ ({ ok: false, status: 'stale_session', session: null });
      }
      if (postLive.refreshToken && postLive.refreshToken !== currentRefresh && postLive.accessToken && postLive.accessToken !== staleToken) {
        return /** @type {CloudRefreshOutcome} */ ({ ok: true, status: 'reused', session: postLive });
      }
    }

    const targetBase = postLive || baseSession;
    const nextRefresh = typeof refreshed.refreshToken === 'string' && refreshed.refreshToken.trim()
      ? refreshed.refreshToken.trim()
      : currentRefresh;
    const nextExpiresAtMs = typeof refreshed.expiresAtMs === 'number' && Number.isFinite(refreshed.expiresAtMs)
      ? refreshed.expiresAtMs
      : (typeof refreshed.expiresInSec === 'number' && Number.isFinite(refreshed.expiresInSec)
        ? Date.now() + refreshed.expiresInSec * 1000
        : targetBase.expiresAtMs);
    const nextUser = refreshed.user !== undefined
      ? mergeCloudUserSummary(targetBase.user, refreshed.user)
      : targetBase.user;

    /** @type {import('./cloud-store.js').CloudSessionState} */
    const updatedSession = storage
      ? saveCloudSession({
        serverOrigin: targetBase.serverOrigin,
        serverMode: targetBase.serverMode,
        accessToken: refreshed.accessToken,
        refreshToken: nextRefresh,
        expiresAtMs: nextExpiresAtMs,
        ...(refreshed.user !== undefined ? { user: nextUser } : {}),
      }, storage, { location: locationLike })
      : {
        ...targetBase,
        accessToken: refreshed.accessToken,
        refreshToken: nextRefresh,
        expiresAtMs: nextExpiresAtMs,
        user: nextUser,
        savedAt: Date.now(),
      };

    if (nextRefresh !== currentRefresh) {
      rotationKeyByRefreshToken.delete(currentRefresh);
    }

    onRefreshed?.(updatedSession, refreshed);
    for (const listener of [...tokenRefreshSubscribers]) {
      try {
        listener(updatedSession, refreshed);
      } catch { /* isolate listener failures */ }
    }

    return /** @type {CloudRefreshOutcome} */ ({
      ok: true,
      status: 'refreshed',
      session: updatedSession,
      tokens: refreshed,
    });
  };

  const promise = withSameOriginRefreshLock(serverOrigin, storage, locationLike, execute).finally(() => {
    if (inFlightRefreshes.get(flightKey) === promise) {
      inFlightRefreshes.delete(flightKey);
    }
  });
  inFlightRefreshes.set(flightKey, promise);
  return promise;
}

/**
 * Execute an authenticated Wisle-Cloud REST operation with proactive near-expiry refresh,
 * single-flight 401 `AUTH_TOKEN_EXPIRED` rotation, and one automatic retry.
 *
 * @template T
 * @param {{
 *   session: import('./cloud-store.js').CloudSessionState,
 *   storage?: Storage | null,
 *   fetchImpl?: typeof fetch,
 *   location?: { origin?: string } | null,
 *   getLiveSession?: () => import('./cloud-store.js').CloudSessionState | null,
 *   onRefreshed?: (session: import('./cloud-store.js').CloudSessionState, raw: any) => void,
 *   onAuthInvalid?: (error: Error) => void,
 *   run: (accessToken: string, activeSession: import('./cloud-store.js').CloudSessionState) => Promise<T>,
 * }} opts
 * @returns {Promise<T>}
 */
export async function fetchWithCloudAuth(opts) {
  const {
    session,
    storage = globalThis.localStorage,
    fetchImpl = globalThis.fetch,
    location: locationLike = globalThis.location,
    getLiveSession,
    onRefreshed,
    onAuthInvalid,
    run,
  } = opts;

  const liveCandidate = typeof getLiveSession === 'function'
    ? getLiveSession()
    : (storage ? loadCloudSession(storage, { location: locationLike }) : null);
  let activeSession = liveCandidate && isSameAccountIdentity(liveCandidate, session)
    ? liveCandidate
    : session;

  const expiresAt = activeSession.expiresAtMs;
  if (
    activeSession.refreshToken &&
    typeof expiresAt === 'number' &&
    Number.isFinite(expiresAt) &&
    expiresAt - Date.now() <= PROACTIVE_REFRESH_WINDOW_MS
  ) {
    const proactive = await refreshCloudSessionSingleFlight({
      session: activeSession,
      failedAccessToken: activeSession.accessToken,
      storage,
      fetchImpl,
      location: locationLike,
      getLiveSession,
      onRefreshed,
      onAuthInvalid,
    });
    if (proactive.ok && proactive.session?.accessToken) {
      activeSession = proactive.session;
    }
  }

  try {
    return await run(activeSession.accessToken, activeSession);
  } catch (error) {
    if (!isCloudTokenExpiredError(error)) {
      throw error;
    }
    const latestLive = typeof getLiveSession === 'function'
      ? getLiveSession()
      : (storage ? loadCloudSession(storage, { location: locationLike }) : null);
    const hasRefreshPath = Boolean(
      activeSession.refreshToken ||
      (latestLive && isSameAccountIdentity(latestLive, activeSession) && (
        latestLive.refreshToken ||
        (latestLive.accessToken && latestLive.accessToken !== activeSession.accessToken)
      )),
    );
    if (!hasRefreshPath) {
      throw error;
    }
    const outcome = await refreshCloudSessionSingleFlight({
      session: activeSession,
      failedAccessToken: activeSession.accessToken,
      storage,
      fetchImpl,
      location: locationLike,
      getLiveSession,
      onRefreshed,
      onAuthInvalid,
    });
    if (!outcome.ok || !outcome.session?.accessToken) {
      throw error;
    }
    return run(outcome.session.accessToken, outcome.session);
  }
}

const LONG_HOST_METHODS = new Set([
  'pluginManager.installBundle',
  'pluginManager.removeBundle',
  'pluginManager.waitForInstall',
]);

/**
 * @typedef {{ status: 'disconnected' | 'connecting' | 'connected', reason?: string, attempt?: number }} CloudConnectionState
 * @typedef {{ rpcId?: string, envelope: any }} CloudMuxFrame
 * @typedef {{
 *   resolve: (ack: any) => void,
 *   reject: (err: Error) => void,
 *   isReconnect: boolean,
 *   settled: boolean,
 *   handshakeDone: boolean,
 *   canCarrySubprotocol: boolean,
 *   connectTimer: ReturnType<typeof setTimeout>,
 * }} OpenAttemptContext
 */

/**
 * WebSocket client for Wisle-Cloud `WSS /mobile/v2/ws`.
 * Exposes the same transport contract as ChisaCode `DaemonClient` (`hostRpc`,
 * `gitRpc`, `subscribeHostMux`/`onMux`, `subscribeConnectionStatus`,
 * `getConnectionState`, `ensureConnected`, `checkLiveness`,
 * `subscribeTransportMode`, `getTransportMode`, `close`).
 */
export class CloudGatewayClient {
  /**
   * @param {{
   *   serverUrl: string,
   *   accessToken: string,
   *   refreshToken?: string,
   *   spaceId?: string,
   *   spaceName?: string,
   *   serverDisplayName?: string,
   *   webSocketFactory?: (url: string, protocols?: string[]) => WebSocket,
   *   fetchImpl?: typeof fetch,
   *   storage?: Storage | null,
   *   onTokenRefreshed?: (tokens: { accessToken: string, refreshToken?: string, expiresInSec?: number, expiresAtMs?: number | null, user?: any }) => void,
   *   onAuthError?: (error: Error) => void,
   *   onSpaceChanged?: (ack: Record<string, any>) => void,
   *   onProfileUpdated?: (frame: Record<string, any>) => void,
   *   onSubscriptionUpdated?: (frame: Record<string, any>) => void,
   *   onDevicesUpdated?: (frame: Record<string, any>) => void,
   *   onCloudEvent?: (frame: Record<string, any>) => void,
   *   connectTimeoutMs?: number,
   *   rpcTimeoutMs?: number,
   *   gitTimeoutMs?: number,
   *   heartbeatIntervalMs?: number,
   *   heartbeatTimeoutMs?: number,
   *   reconnectBaseDelayMs?: number,
   *   reconnectMaxDelayMs?: number,
   *   firstFrameAuthDelayMs?: number,
   * }} options
   */
  constructor(options) {
    this.serverUrl = normalizeServerUrl(options.serverUrl);
    this.accessToken = String(options.accessToken || '').trim();
    this.refreshToken = String(options.refreshToken || '').trim();
    this.spaceId = String(options.spaceId || '').trim();
    this.spaceName = String(options.spaceName || '').trim();
    this.serverDisplayName = String(options.serverDisplayName || 'Wisle Cloud').trim();
    this.webSocketFactory = options.webSocketFactory
      || ((url, protocols) => new globalThis.WebSocket(url, protocols));
    this.fetchImpl = options.fetchImpl || globalThis.fetch;
    this.storage = options.storage ?? null;
    this.onTokenRefreshed = options.onTokenRefreshed || null;
    this.onAuthError = options.onAuthError || null;
    this.onSpaceChanged = options.onSpaceChanged || null;
    this.onProfileUpdated = options.onProfileUpdated || null;
    this.onSubscriptionUpdated = options.onSubscriptionUpdated || null;
    this.onDevicesUpdated = options.onDevicesUpdated || null;
    this.onCloudEvent = options.onCloudEvent || null;

    this.connectTimeoutMs = options.connectTimeoutMs ?? 15_000;
    this.rpcTimeoutMs = options.rpcTimeoutMs ?? 30_000;
    this.gitTimeoutMs = options.gitTimeoutMs ?? 120_000;
    this.heartbeatIntervalMs = options.heartbeatIntervalMs ?? 25_000;
    this.heartbeatTimeoutMs = options.heartbeatTimeoutMs ?? 75_000;
    this.reconnectBaseDelayMs = options.reconnectBaseDelayMs ?? 1_000;
    this.reconnectMaxDelayMs = options.reconnectMaxDelayMs ?? 15_000;
    this.firstFrameAuthDelayMs = options.firstFrameAuthDelayMs ?? 80;

    this.closed = false;
    this.reconnectEnabled = true;
    this.reconnectAttempt = 0;
    /** @type {ReturnType<typeof setTimeout> | null} */
    this.reconnectTimer = null;
    /** @type {ReturnType<typeof setInterval> | null} */
    this.heartbeatTimer = null;
    /** @type {ReturnType<typeof setTimeout> | null} */
    this.authFallbackTimer = null;
    /** @type {Promise<any> | null} */
    this.connectPromise = null;
    /** @type {WebSocket | null} */
    this.socket = null;
    /** @type {Record<string, any> | null} */
    this.helloAck = null;
    /** @type {Error | null} */
    this.authError = null;
    this.lastInboundAt = 0;
    this.pingSeq = 0;
    this.refreshAttemptedForAttempt = false;

    /** @type {CloudConnectionState} */
    this.connectionState = { status: 'disconnected', reason: '', attempt: 0 };
    /** @type {Set<(state: CloudConnectionState) => void>} */
    this.statusListeners = new Set();
    /** @type {Set<(mode: string) => void>} */
    this.transportListeners = new Set();
    /** @type {Set<(frame: CloudMuxFrame) => void>} */
    this.muxListeners = new Set();
    /** @type {Map<string, { resolve: (val: any) => void, reject: (err: Error) => void, timer: ReturnType<typeof setTimeout> }>} */
    this.pendingRequests = new Map();
    /** @type {Map<string, { spaceId: string, resolve: (ack: any) => void, reject: (err: Error) => void, timer: ReturnType<typeof setTimeout> }>} */
    this.pendingSpaceSelects = new Map();
    /** @type {Map<number, { resolve: () => void, reject: (err: Error) => void, timer: ReturnType<typeof setTimeout> }>} */
    this.pendingPings = new Map();
  }

  get isConnected() {
    return this.connectionState.status === 'connected' && this.socket?.readyState === 1;
  }

  get isConnecting() {
    return this.connectionState.status === 'connecting';
  }

  getAuthError() {
    return this.authError;
  }

  /** @returns {CloudConnectionState} */
  getConnectionState() {
    return { ...this.connectionState };
  }

  /**
   * @param {(state: CloudConnectionState) => void} listener
   * @returns {() => void}
   */
  subscribeConnectionStatus(listener) {
    if (typeof listener !== 'function') return () => {};
    this.statusListeners.add(listener);
    try {
      listener(this.getConnectionState());
    } catch { /* ignore listener errors */ }
    return () => {
      this.statusListeners.delete(listener);
    };
  }

  getTransportMode() {
    return 'cloud';
  }

  /**
   * @param {(mode: string) => void} listener
   * @returns {() => void}
   */
  subscribeTransportMode(listener) {
    if (typeof listener !== 'function') return () => {};
    this.transportListeners.add(listener);
    try {
      listener('cloud');
    } catch { /* ignore */ }
    return () => {
      this.transportListeners.delete(listener);
    };
  }

  getLastServerInfoMessage() {
    return {
      hostname: this.spaceName || this.serverDisplayName || 'Wisle 云端空间',
      serverMode: 'cloud',
      spaceId: this.spaceId,
    };
  }

  /** @param {boolean} enabled */
  setReconnectEnabled(enabled) {
    this.reconnectEnabled = Boolean(enabled);
    if (!this.reconnectEnabled && this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
  }

  ensureConnected() {
    if (this.closed || this.authError || this.isConnected || this.connectPromise) return;
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    void this.#openConnection({ isReconnect: true }).catch(() => {
      // Errors drive status transitions and reconnect scheduling internally.
    });
  }

  async connect() {
    if (this.closed) {
      throw new CloudGatewayError('云端连接已关闭', { code: 'CLIENT_CLOSED' });
    }
    if (!this.accessToken) {
      throw new CloudGatewayError('缺少 Wisle 登录凭据，请重新登录', { code: 'UNAUTHORIZED', status: 401 });
    }
    if (this.isConnected) return this.helloAck;
    this.authError = null;
    this.refreshAttemptedForAttempt = false;
    return this.#openConnection({ isReconnect: false });
  }

  /** @param {CloudConnectionState} next */
  #setConnectionState(next) {
    const prev = this.connectionState;
    if (
      prev.status === next.status
      && (prev.reason || '') === (next.reason || '')
      && (prev.attempt || 0) === (next.attempt || 0)
    ) {
      return;
    }
    this.connectionState = {
      status: next.status,
      ...(next.reason ? { reason: next.reason } : {}),
      ...(typeof next.attempt === 'number' ? { attempt: next.attempt } : {}),
    };
    const snapshot = this.getConnectionState();
    for (const listener of [...this.statusListeners]) {
      try {
        listener(snapshot);
      } catch { /* ignore listener failure */ }
    }
  }

  #clearConnectionTimers() {
    if (this.heartbeatTimer) {
      clearInterval(this.heartbeatTimer);
      this.heartbeatTimer = null;
    }
    if (this.authFallbackTimer) {
      clearTimeout(this.authFallbackTimer);
      this.authFallbackTimer = null;
    }
  }

  /** @param {Error} error */
  #rejectInflight(error) {
    rejectPendingMap(this.pendingRequests, error);
    rejectPendingMap(this.pendingSpaceSelects, error);
    rejectPendingMap(this.pendingPings, error);
  }

  #startHeartbeat() {
    if (this.heartbeatTimer) clearInterval(this.heartbeatTimer);
    if (!Number.isFinite(this.heartbeatIntervalMs) || this.heartbeatIntervalMs <= 0) return;
    this.heartbeatTimer = setInterval(() => {
      if (!this.isConnected) return;
      const elapsed = Date.now() - this.lastInboundAt;
      if (this.heartbeatTimeoutMs > 0 && elapsed > this.heartbeatTimeoutMs) {
        try { this.socket?.close(4008, 'HEARTBEAT_TIMEOUT'); } catch { /* ignore */ }
        return;
      }
      try {
        sendGatewayJson(this.socket, { type: 'mobile.ping', seq: ++this.pingSeq });
      } catch { /* ignore */ }
    }, this.heartbeatIntervalMs);
  }

  /**
   * Update in-memory credentials after an external refresh or cross-tab rotation.
   * @param {{ accessToken?: string, refreshToken?: string }} tokens
   */
  updateTokens({ accessToken, refreshToken } = {}) {
    if (typeof accessToken === 'string' && accessToken.trim()) {
      this.accessToken = accessToken.trim();
    }
    if (typeof refreshToken === 'string' && refreshToken.trim()) {
      this.refreshToken = refreshToken.trim();
    }
  }

  /**
   * Terminate the active connection after an external same-origin logout so
   * reconnect loops halt and UI banners immediately show signed-out state.
   * @param {string} [message]
   */
  handleExternalLogout(message = '已在其他标签页退出 Wisle 账号') {
    if (this.closed) return;
    const error = new CloudGatewayError(message, {
      code: 'SESSION_LOGGED_OUT',
      status: 401,
      retryable: false,
    });
    this.authError = error;
    this.reconnectEnabled = false;
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    this.#clearConnectionTimers();
    this.#rejectInflight(error);
    const ws = this.socket;
    this.socket = null;
    if (ws) {
      try { ws.close(1000, 'External logout'); } catch { /* ignore */ }
    }
    this.onAuthError?.(error);
    this.#setConnectionState({ status: 'disconnected', reason: error.message });
  }

  async #tryRefreshToken() {
    if (!this.refreshToken || this.refreshAttemptedForAttempt) return false;
    this.refreshAttemptedForAttempt = true;
    try {
      if (this.storage) {
        const stored = loadCloudSession(this.storage);
        if (stored && stored.serverOrigin === this.serverUrl) {
          const outcome = await refreshCloudSessionSingleFlight({
            session: stored,
            failedAccessToken: this.accessToken,
            storage: this.storage,
            fetchImpl: this.fetchImpl,
          });
          if (!outcome.ok || !outcome.session?.accessToken) return false;
          this.accessToken = outcome.session.accessToken;
          if (outcome.session.refreshToken) this.refreshToken = outcome.session.refreshToken;
          this.onTokenRefreshed?.({
            accessToken: outcome.session.accessToken,
            refreshToken: outcome.session.refreshToken,
            expiresAtMs: outcome.session.expiresAtMs,
            ...(outcome.tokens?.expiresInSec !== undefined ? { expiresInSec: outcome.tokens.expiresInSec } : {}),
            ...(outcome.tokens?.user !== undefined ? { user: outcome.tokens.user } : (outcome.session.user ? { user: outcome.session.user } : {})),
          });
          return true;
        }
      }
      const idempotencyKey = getOrCreateRotationKey(this.refreshToken);
      const refreshed = await refreshCloudToken(this.serverUrl, this.refreshToken, {
        fetchImpl: this.fetchImpl,
        idempotencyKey,
      });
      if (!refreshed?.accessToken) return false;
      const oldRefresh = this.refreshToken;
      this.accessToken = refreshed.accessToken;
      if (refreshed.refreshToken) {
        this.refreshToken = refreshed.refreshToken;
        if (refreshed.refreshToken !== oldRefresh) {
          rotationKeyByRefreshToken.delete(oldRefresh);
        }
      }
      this.onTokenRefreshed?.(refreshed);
      return true;
    } catch {
      return false;
    }
  }

  /** @param {string} reason */
  #scheduleReconnect(reason) {
    if (this.closed || !this.reconnectEnabled || this.authError) {
      this.#setConnectionState({ status: 'disconnected', reason });
      return;
    }
    if (this.reconnectTimer) return;
    this.reconnectAttempt += 1;
    const delay = Math.min(
      this.reconnectMaxDelayMs,
      this.reconnectBaseDelayMs * (2 ** Math.max(0, this.reconnectAttempt - 1)),
    );
    this.#setConnectionState({ status: 'connecting', reason, attempt: this.reconnectAttempt });
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      if (this.closed || !this.reconnectEnabled || this.authError) return;
      void this.#openConnection({ isReconnect: true }).catch(() => {
        // Reconnect scheduling continues inside #failAttempt close handler.
      });
    }, delay);
  }

  /** @param {{ isReconnect: boolean }} opts */
  #openConnection({ isReconnect }) {
    if (this.connectPromise) return this.connectPromise;

    this.#setConnectionState({
      status: 'connecting',
      reason: isReconnect ? 'reconnecting' : '',
      attempt: this.reconnectAttempt,
    });

    const promise = new Promise((resolve, reject) => {
      const wsUrl = buildMobileWsUrl(this.serverUrl, this.spaceId);
      const { canCarrySubprotocol, protocols } = buildWsProtocols(this.accessToken);
      /** @type {WebSocket} */
      let ws;
      try {
        ws = this.webSocketFactory(wsUrl, protocols);
      } catch (err) {
        const failure = err instanceof Error ? err : new Error(String(err));
        this.#setConnectionState({ status: 'disconnected', reason: failure.message });
        reject(failure);
        return;
      }

      this.socket = ws;
      /** @type {OpenAttemptContext} */
      const ctx = {
        resolve,
        reject,
        isReconnect,
        settled: false,
        handshakeDone: false,
        canCarrySubprotocol,
        connectTimer: setTimeout(() => this.#onConnectTimeout(ws, ctx), this.connectTimeoutMs),
      };
      this.#attachSocketHandlers(ws, ctx);
    }).finally(() => {
      if (this.connectPromise === promise) {
        this.connectPromise = null;
      }
    });

    this.connectPromise = promise;
    return promise;
  }

  /**
   * @param {WebSocket} ws
   * @param {OpenAttemptContext} ctx
   */
  #onConnectTimeout(ws, ctx) {
    if (ctx.settled) return;
    ctx.settled = true;
    this.#clearConnectionTimers();
    try { ws.close(4000, 'CONNECT_TIMEOUT'); } catch { /* ignore */ }
    const timeoutErr = new CloudGatewayError('连接 Wisle 云端网关超时', {
      code: 'CONNECT_TIMEOUT',
      retryable: true,
    });
    if (ctx.isReconnect) {
      this.#scheduleReconnect(timeoutErr.message);
    } else {
      this.#setConnectionState({ status: 'disconnected', reason: timeoutErr.message });
    }
    ctx.reject(timeoutErr);
  }

  /**
   * @param {WebSocket} ws
   * @param {OpenAttemptContext} ctx
   */
  #attachSocketHandlers(ws, ctx) {
    ws.addEventListener('open', () => this.#handleSocketOpen(ws, ctx));
    ws.addEventListener('message', (event) => this.#handleSocketMessage(ws, event, ctx));
    ws.addEventListener('error', () => {
      // Browser WebSockets emit 'error' right before 'close'; close owns teardown.
    });
    ws.addEventListener('close', (event) => this.#handleSocketClose(ws, event, ctx));
  }

  /**
   * @param {WebSocket} ws
   * @param {OpenAttemptContext} ctx
   */
  #handleSocketOpen(ws, ctx) {
    if (this.closed || this.socket !== ws) {
      try { ws.close(1000, 'Client closed'); } catch { /* ignore */ }
      return;
    }
    this.lastInboundAt = Date.now();
    const sendFirstFrameAuth = () => {
      if (this.closed || this.socket !== ws || ctx.handshakeDone || ws.readyState !== 1) return;
      ws.send(JSON.stringify({
        type: 'mobile.auth',
        token: this.accessToken,
        ...(this.spaceId ? { spaceId: this.spaceId } : {}),
      }));
    };
    if (!ctx.canCarrySubprotocol || this.firstFrameAuthDelayMs === 0) {
      sendFirstFrameAuth();
    } else {
      this.authFallbackTimer = setTimeout(sendFirstFrameAuth, this.firstFrameAuthDelayMs);
    }
  }

  /**
   * @param {Record<string, any>} ack
   * @param {OpenAttemptContext} ctx
   */
  #finishConnect(ack, ctx) {
    if (ctx.settled) return;
    ctx.settled = true;
    ctx.handshakeDone = true;
    clearTimeout(ctx.connectTimer);
    if (this.authFallbackTimer) {
      clearTimeout(this.authFallbackTimer);
      this.authFallbackTimer = null;
    }
    this.reconnectAttempt = 0;
    this.refreshAttemptedForAttempt = false;
    this.lastInboundAt = Date.now();
    this.helloAck = ack;
    if (typeof ack?.spaceId === 'string' && ack.spaceId) {
      this.spaceId = ack.spaceId;
    }
    this.#setConnectionState({ status: 'connected' });
    this.#startHeartbeat();
    if (this.isConnected && this.muxListeners.size > 0) {
      sendMuxSubscribeFrame(this.socket, this.spaceId);
    }
    this.onSpaceChanged?.(ack);
    ctx.resolve(ack);
  }

  /**
   * @param {WebSocket} ws
   * @param {MessageEvent} event
   * @param {OpenAttemptContext} ctx
   */
  #handleSocketMessage(ws, event, ctx) {
    if (this.closed || this.socket !== ws) return;
    this.lastInboundAt = Date.now();
    const frame = parseGatewayJson(event.data);
    if (!frame) return;
    if (frame.type === 'mobile.hello_ack') {
      this.#handleHelloAckFrame(frame, ctx);
    } else if (frame.type === 'mobile.pong') {
      resolveGatewayPong(this.pendingPings, frame);
    } else if (frame.type === 'dshd.host.rpc.response' || frame.type === 'dshd.git.rpc.response') {
      resolveGatewayRpcResponse(this.pendingSpaceSelects, this.pendingRequests, frame, this.helloAck);
    } else if (frame.type === 'dshd.host.mux.frame') {
      emitGatewayMuxFrame(this.muxListeners, frame);
    } else if (frame.type === 'account.profile_updated') {
      try { this.onProfileUpdated?.(frame); } catch { /* isolate consumer errors */ }
      try { this.onCloudEvent?.(frame); } catch { /* isolate consumer errors */ }
    } else if (frame.type === 'account.subscription_updated') {
      try { this.onSubscriptionUpdated?.(frame); } catch { /* isolate consumer errors */ }
      try { this.onCloudEvent?.(frame); } catch { /* isolate consumer errors */ }
    } else if (frame.type === 'devices.updated') {
      if (this.helloAck) {
        if (typeof frame.boundDeviceId === 'string') {
          this.helloAck = { ...this.helloAck, boundDeviceId: frame.boundDeviceId };
        } else if (
          typeof frame.deviceId === 'string' &&
          this.helloAck.boundDeviceId === frame.deviceId &&
          (frame.action === 'revoked' || frame.revoked === true || frame.status === 'revoked')
        ) {
          this.helloAck = { ...this.helloAck, boundDeviceId: '' };
        }
      }
      try { this.onDevicesUpdated?.(frame); } catch { /* isolate consumer errors */ }
      try { this.onCloudEvent?.(frame); } catch { /* isolate consumer errors */ }
    }
  }

  /**
   * @param {Record<string, any>} frame
   * @param {OpenAttemptContext} ctx
   */
  #handleHelloAckFrame(frame, ctx) {
    if (!ctx.handshakeDone) {
      this.#finishConnect(frame, ctx);
      return;
    }
    this.helloAck = frame;
    if (typeof frame.spaceId === 'string' && frame.spaceId) {
      this.spaceId = frame.spaceId;
    }
    for (const [reqId, pending] of this.pendingSpaceSelects.entries()) {
      if (!pending.spaceId || pending.spaceId === frame.spaceId) {
        clearTimeout(pending.timer);
        this.pendingSpaceSelects.delete(reqId);
        pending.resolve(frame);
      }
    }
    this.onSpaceChanged?.(frame);
  }

  /**
   * @param {WebSocket} ws
   * @param {CloseEvent} event
   * @param {OpenAttemptContext} ctx
   */
  #handleSocketClose(ws, event, ctx) {
    const code = event?.code ?? 1006;
    const reason = event?.reason ?? '';
    const authRejected = isAuthClose(code, reason);
    const error = authRejected
      ? authErrorFromClose(code, reason)
      : new CloudGatewayError(
        this.closed ? '连接已关闭' : (reason || `云端连接已断开 (${code})`),
        { code: 'CONNECTION_CLOSED', retryable: !this.closed },
      );
    void this.#failAttempt(ws, error, ctx, { authRejected });
  }

  /**
   * @param {WebSocket} ws
   * @param {Error} error
   * @param {OpenAttemptContext} ctx
   * @param {{ authRejected?: boolean }} [opts]
   */
  async #failAttempt(ws, error, ctx, { authRejected = false } = {}) {
    if (this.socket !== ws) return;
    clearTimeout(ctx.connectTimer);
    this.#clearConnectionTimers();
    this.socket = null;
    this.#rejectInflight(error);

    if (authRejected && await this.#tryRefreshToken()) {
      this.#resumeAfterTokenRefresh(ctx);
      return;
    }
    if (authRejected) {
      this.authError = error;
      this.reconnectEnabled = false;
      this.onAuthError?.(error);
      this.#setConnectionState({ status: 'disconnected', reason: error.message });
      if (!ctx.settled) {
        ctx.settled = true;
        ctx.reject(error);
      }
      return;
    }
    this.#settleOrScheduleReconnect(error, ctx);
  }

  /** @param {OpenAttemptContext} ctx */
  #resumeAfterTokenRefresh(ctx) {
    if (!ctx.settled) {
      ctx.settled = true;
      this.connectPromise = null;
      this.#openConnection({ isReconnect: ctx.isReconnect }).then(ctx.resolve, ctx.reject);
    } else if (this.reconnectEnabled && !this.closed) {
      this.#scheduleReconnect('令牌已刷新，正在重连');
    }
  }

  /**
   * @param {Error} error
   * @param {OpenAttemptContext} ctx
   */
  #settleOrScheduleReconnect(error, ctx) {
    if (!ctx.settled) {
      ctx.settled = true;
      if (ctx.isReconnect && this.reconnectEnabled && !this.closed) {
        this.#scheduleReconnect(error.message);
      } else {
        this.#setConnectionState({ status: 'disconnected', reason: error.message });
      }
      ctx.reject(error);
      return;
    }
    if (this.closed) {
      this.#setConnectionState({ status: 'disconnected', reason: 'closed' });
    } else if (this.reconnectEnabled) {
      this.#scheduleReconnect(error.message);
    } else {
      this.#setConnectionState({ status: 'disconnected', reason: error.message });
    }
  }

  /**
   * @param {string} method
   * @param {unknown} [payload]
   * @param {string} [requestId]
   * @returns {Promise<any>}
   */
  async hostRpc(method, payload = {}, requestId = undefined) {
    if (!this.isConnected) {
      throw new CloudGatewayError('云端连接已断开，草稿已保留', { code: 'CONNECTION_CLOSED', retryable: true });
    }
    const resolvedId = requestId || createCloudId('rpc');
    const timeoutMs = LONG_HOST_METHODS.has(method) ? 720_000 : this.rpcTimeoutMs;
    return dispatchTrackedFrame(
      this.socket,
      this.pendingRequests,
      resolvedId,
      timeoutMs,
      `云端请求超时：${method}`,
      'RPC_TIMEOUT',
      {
        type: 'dshd.host.rpc.request',
        requestId: resolvedId,
        method,
        payload,
        ...(this.spaceId ? { spaceId: this.spaceId } : {}),
      },
    );
  }

  /**
   * @param {string} action
   * @param {string} [cwd]
   * @param {unknown} [payload]
   * @param {string} [requestId]
   * @returns {Promise<any>}
   */
  async gitRpc(action, cwd = '.', payload = {}, requestId = undefined) {
    if (!this.isConnected) {
      throw new CloudGatewayError('云端连接已断开，草稿已保留', { code: 'CONNECTION_CLOSED', retryable: true });
    }
    const resolvedId = requestId || createCloudId('git');
    return dispatchTrackedFrame(
      this.socket,
      this.pendingRequests,
      resolvedId,
      this.gitTimeoutMs,
      `云端 Git 请求超时：${action}`,
      'GIT_TIMEOUT',
      {
        type: 'dshd.git.rpc.request',
        requestId: resolvedId,
        action,
        cwd: cwd || '.',
        payload,
        ...(this.spaceId ? { spaceId: this.spaceId } : {}),
      },
    );
  }

  /**
   * @param {(frame: CloudMuxFrame) => void} onFrame
   * @returns {() => void}
   */
  subscribeHostMux(onFrame) {
    if (typeof onFrame !== 'function') return () => {};
    const wasEmpty = this.muxListeners.size === 0;
    this.muxListeners.add(onFrame);
    if (wasEmpty && this.isConnected) {
      try { sendMuxSubscribeFrame(this.socket, this.spaceId); } catch { /* ignore */ }
    }
    return () => {
      if (!this.muxListeners.delete(onFrame)) return;
      if (this.muxListeners.size === 0 && this.isConnected) {
        try {
          sendGatewayJson(this.socket, {
            type: 'dshd.host.mux.unsubscribe',
            requestId: createCloudId('mux'),
          });
        } catch { /* ignore */ }
      }
    };
  }

  /**
   * @param {(frame: CloudMuxFrame) => void} onFrame
   * @returns {() => void}
   */
  onMux(onFrame) {
    return this.subscribeHostMux(onFrame);
  }

  /**
   * @param {string} spaceId
   * @param {string} [spaceName]
   * @returns {Promise<any>}
   */
  async selectSpace(spaceId, spaceName = '') {
    const target = String(spaceId || '').trim();
    if (!target) {
      throw new CloudGatewayError('缺少目标空间 ID', { code: 'VALIDATION_ERROR' });
    }
    if (!this.isConnected) {
      this.spaceId = target;
      if (spaceName) this.spaceName = spaceName;
      throw new CloudGatewayError('云端连接已断开，请重连后切换空间', {
        code: 'CONNECTION_CLOSED',
        retryable: true,
      });
    }
    const requestId = createCloudId('spc');
    if (spaceName) this.spaceName = spaceName;
    return dispatchTrackedFrame(
      this.socket,
      this.pendingSpaceSelects,
      requestId,
      this.rpcTimeoutMs,
      '切换云端空间超时',
      'SPACE_SELECT_TIMEOUT',
      { type: 'mobile.space.select', requestId, spaceId: target },
      { spaceId: target },
    );
  }

  /**
   * @param {{ timeoutMs?: number }} [params]
   * @returns {Promise<void>}
   */
  async checkLiveness(params = {}) {
    if (!this.isConnected) {
      throw new CloudGatewayError('云端连接已断开', { code: 'CONNECTION_CLOSED', retryable: true });
    }
    const timeoutMs = params?.timeoutMs ?? 3_000;
    const seq = ++this.pingSeq;
    return dispatchTrackedFrame(
      this.socket,
      this.pendingPings,
      seq,
      timeoutMs,
      '云端心跳探测超时',
      'PING_TIMEOUT',
      { type: 'mobile.ping', seq },
    );
  }

  /** @returns {Promise<void>} */
  async close() {
    if (this.closed) return;
    this.closed = true;
    this.reconnectEnabled = false;
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    this.#clearConnectionTimers();
    this.#rejectInflight(new CloudGatewayError('连接已关闭', { code: 'CLIENT_CLOSED' }));
    const ws = this.socket;
    this.socket = null;
    if (ws) {
      try { ws.close(1000, 'Client closed'); } catch { /* ignore */ }
    }
    this.#setConnectionState({ status: 'disconnected', reason: 'closed' });
  }
}
