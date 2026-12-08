import {
  isSameOriginCloudServer,
  loadCloudSession,
  mergeCloudUserSummary,
  normalizeServerUrl,
  saveCloudSession,
} from './cloud-store.js';
import {
  CloudGatewayError,
  createCloudId,
  refreshCloudToken,
} from './cloud-api.js';
import { constantTimeEqual } from './cloud-secret.js';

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
function isCloudTokenExpiredError(error) {
  if (!error || typeof error !== 'object') return false;
  const err = /** @type {{ status?: number }} */ (error);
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
 * @param {import('./cloud-store.js').CloudSessionState} session
 * @param {Storage | null | undefined} storage
 * @param {{ origin?: string } | null | undefined} locationLike
 * @param {(() => import('./cloud-store.js').CloudSessionState | null) | undefined} getLiveSession
 * @returns {import('./cloud-store.js').CloudSessionState | null}
 */
function readLiveSession(session, storage, locationLike, getLiveSession) {
  if (typeof getLiveSession === 'function') return getLiveSession();
  if (storage) return loadCloudSession(storage, { location: locationLike });
  return session;
}

/**
 * @param {import('./cloud-store.js').CloudSessionState} session
 * @param {import('./cloud-store.js').CloudSessionState | null} live
 * @param {string} staleToken
 * @param {boolean} hasLiveSource
 * @returns {CloudRefreshOutcome | null}
 */
function checkPreRefreshLive(session, live, staleToken, hasLiveSource) {
  if (!hasLiveSource) return null;
  if (!live || !isSameAccountIdentity(live, session)) {
    return { ok: false, status: 'stale_session', session: null };
  }
  if (staleToken && live.accessToken && !constantTimeEqual(live.accessToken, staleToken)) {
    return { ok: true, status: 'reused', session: live };
  }
  return null;
}

/**
 * @param {import('./cloud-store.js').CloudSessionState} session
 * @param {import('./cloud-store.js').CloudSessionState | null} postLive
 * @param {string} staleToken
 * @param {string} currentRefresh
 * @param {boolean} hasLiveSource
 * @returns {CloudRefreshOutcome | null}
 */
function checkPostRefreshLive(session, postLive, staleToken, currentRefresh, hasLiveSource) {
  if (!hasLiveSource) return null;
  if (!postLive || !isSameAccountIdentity(postLive, session)) {
    return { ok: false, status: 'stale_session', session: null };
  }
  if (
    postLive.refreshToken &&
    !constantTimeEqual(postLive.refreshToken, currentRefresh) &&
    postLive.accessToken &&
    !constantTimeEqual(postLive.accessToken, staleToken)
  ) {
    return { ok: true, status: 'reused', session: postLive };
  }
  return null;
}

/**
 * @param {any} refreshed
 * @param {number | null} fallback
 * @returns {number | null}
 */
function resolveRefreshedExpiresAt(refreshed, fallback) {
  if (typeof refreshed.expiresAtMs === 'number' && Number.isFinite(refreshed.expiresAtMs)) {
    return refreshed.expiresAtMs;
  }
  if (typeof refreshed.expiresInSec === 'number' && Number.isFinite(refreshed.expiresInSec)) {
    return Date.now() + refreshed.expiresInSec * 1000;
  }
  return fallback;
}

/**
 * @param {import('./cloud-store.js').CloudSessionState} targetBase
 * @param {any} refreshed
 * @param {string} currentRefresh
 * @param {Storage | null | undefined} storage
 * @param {{ origin?: string } | null | undefined} locationLike
 * @returns {import('./cloud-store.js').CloudSessionState}
 */
function commitRefreshedSession(targetBase, refreshed, currentRefresh, storage, locationLike) {
  const nextRefresh = typeof refreshed.refreshToken === 'string' && refreshed.refreshToken.trim()
    ? refreshed.refreshToken.trim()
    : currentRefresh;
  const nextExpiresAtMs = resolveRefreshedExpiresAt(refreshed, targetBase.expiresAtMs);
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

  if (!constantTimeEqual(nextRefresh, currentRefresh)) {
    rotationKeyByRefreshToken.delete(currentRefresh);
  }
  return updatedSession;
}

/**
 * @param {string} serverOrigin
 * @param {string} currentRefresh
 * @param {typeof fetch} fetchImpl
 * @param {((error: Error) => void) | undefined} onAuthInvalid
 * @returns {Promise<{ ok: true, refreshed: any } | { ok: false, outcome: CloudRefreshOutcome }>}
 */
async function requestTokenRotation(serverOrigin, currentRefresh, fetchImpl, onAuthInvalid) {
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
      return { ok: false, outcome: { ok: false, status: 'auth_invalid', error: err } };
    }
    return { ok: false, outcome: { ok: false, status: 'transient_error', error: err } };
  }
  if (!refreshed?.accessToken) {
    return {
      ok: false,
      outcome: {
        ok: false,
        status: 'transient_error',
        error: new CloudGatewayError('刷新令牌未返回有效 accessToken', { code: 'INVALID_RESPONSE', status: 500 }),
      },
    };
  }
  return { ok: true, refreshed };
}

/**
 * @param {{
 *   session: import('./cloud-store.js').CloudSessionState,
 *   serverOrigin: string,
 *   staleToken: string,
 *   storage: Storage | null | undefined,
 *   fetchImpl: typeof fetch,
 *   locationLike: { origin?: string } | null | undefined,
 *   getLiveSession: (() => import('./cloud-store.js').CloudSessionState | null) | undefined,
 *   onRefreshed: ((session: import('./cloud-store.js').CloudSessionState, raw: any) => void) | undefined,
 *   onAuthInvalid: ((error: Error) => void) | undefined,
 * }} ctx
 * @returns {Promise<CloudRefreshOutcome>}
 */
async function executeRefreshAttempt(ctx) {
  const {
    session,
    serverOrigin,
    staleToken,
    storage,
    fetchImpl,
    locationLike,
    getLiveSession,
    onRefreshed,
    onAuthInvalid,
  } = ctx;
  const hasLiveSource = Boolean(storage || typeof getLiveSession === 'function');
  const live = readLiveSession(session, storage, locationLike, getLiveSession);
  const preCheck = checkPreRefreshLive(session, live, staleToken, hasLiveSource);
  if (preCheck) return preCheck;

  const baseSession = live || session;
  const currentRefresh = String(baseSession.refreshToken || session.refreshToken || '').trim();
  if (!currentRefresh) {
    return { ok: false, status: 'missing_refresh_token', session: null };
  }

  const rotated = await requestTokenRotation(serverOrigin, currentRefresh, fetchImpl, onAuthInvalid);
  if (!rotated.ok) return rotated.outcome;

  const postLive = readLiveSession(session, storage, locationLike, getLiveSession);
  const postCheck = checkPostRefreshLive(session, postLive, staleToken, currentRefresh, hasLiveSource);
  if (postCheck) return postCheck;

  const updatedSession = commitRefreshedSession(
    postLive || baseSession,
    rotated.refreshed,
    currentRefresh,
    storage,
    locationLike,
  );
  onRefreshed?.(updatedSession, rotated.refreshed);
  for (const listener of [...tokenRefreshSubscribers]) {
    try {
      listener(updatedSession, rotated.refreshed);
    } catch { /* isolate listener failures */ }
  }
  return {
    ok: true,
    status: 'refreshed',
    session: updatedSession,
    tokens: rotated.refreshed,
  };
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
async function refreshCloudSessionSingleFlight(opts) {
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

  const promise = withSameOriginRefreshLock(serverOrigin, storage, locationLike, () =>
    executeRefreshAttempt({
      session,
      serverOrigin,
      staleToken,
      storage,
      fetchImpl,
      locationLike,
      getLiveSession,
      onRefreshed,
      onAuthInvalid,
    }),
  ).finally(() => {
    if (inFlightRefreshes.get(flightKey) === promise) {
      inFlightRefreshes.delete(flightKey);
    }
  });
  inFlightRefreshes.set(flightKey, promise);
  return promise;
}

/**
 * @param {import('./cloud-store.js').CloudSessionState} activeSession
 * @param {Storage | null | undefined} storage
 * @param {{ origin?: string } | null | undefined} locationLike
 * @param {(() => import('./cloud-store.js').CloudSessionState | null) | undefined} getLiveSession
 * @returns {boolean}
 */
function hasFallbackRefreshPath(activeSession, storage, locationLike, getLiveSession) {
  if (activeSession.refreshToken) return true;
  const latestLive = typeof getLiveSession === 'function'
    ? getLiveSession()
    : (storage ? loadCloudSession(storage, { location: locationLike }) : null);
  if (!latestLive || !isSameAccountIdentity(latestLive, activeSession)) return false;
  if (latestLive.refreshToken) return true;
  return Boolean(latestLive.accessToken && !constantTimeEqual(latestLive.accessToken, activeSession.accessToken));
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

  const liveCandidate = readLiveSession(session, storage, locationLike, getLiveSession);
  let activeSession = liveCandidate && isSameAccountIdentity(liveCandidate, session)
    ? liveCandidate
    : session;

  const expiresAt = activeSession.expiresAtMs;
  const nearExpiry =
    activeSession.refreshToken &&
    typeof expiresAt === 'number' &&
    Number.isFinite(expiresAt) &&
    expiresAt - Date.now() <= PROACTIVE_REFRESH_WINDOW_MS;
  if (nearExpiry) {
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
    if (!hasFallbackRefreshPath(activeSession, storage, locationLike, getLiveSession)) {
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

/**
 * Refresh tokens for a connected/reconnecting `CloudGatewayClient` instance, preferring
 * single-flight storage coordination when the stored session matches `serverUrl`.
 *
 * @param {{
 *   serverUrl: string,
 *   accessToken: string,
 *   refreshToken: string,
 *   storage: Storage | null,
 *   fetchImpl: typeof fetch,
 * }} opts
 * @returns {Promise<{ accessToken: string, refreshToken?: string, expiresInSec?: number, expiresAtMs?: number | null, user?: any } | null>}
 */
export async function refreshGatewayClientToken({
  serverUrl,
  accessToken,
  refreshToken,
  storage,
  fetchImpl,
}) {
  if (storage) {
    const stored = loadCloudSession(storage);
    if (stored && stored.serverOrigin === serverUrl) {
      const outcome = await refreshCloudSessionSingleFlight({
        session: stored,
        failedAccessToken: accessToken,
        storage,
        fetchImpl,
      });
      if (!outcome.ok || !outcome.session?.accessToken) return null;
      return {
        accessToken: outcome.session.accessToken,
        refreshToken: outcome.session.refreshToken,
        expiresAtMs: outcome.session.expiresAtMs,
        ...(outcome.tokens?.expiresInSec !== undefined ? { expiresInSec: outcome.tokens.expiresInSec } : {}),
        ...(outcome.tokens?.user !== undefined ? { user: outcome.tokens.user } : (outcome.session.user ? { user: outcome.session.user } : {})),
      };
    }
  }
  const idempotencyKey = getOrCreateRotationKey(refreshToken);
  const refreshed = await refreshCloudToken(serverUrl, refreshToken, {
    fetchImpl,
    idempotencyKey,
  });
  if (!refreshed?.accessToken) return null;
  if (refreshed.refreshToken && !constantTimeEqual(refreshed.refreshToken, refreshToken)) {
    rotationKeyByRefreshToken.delete(refreshToken);
  }
  return refreshed;
}
