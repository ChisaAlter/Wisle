import {
  clearCloudSession,
  isSameOriginCloudServer,
  loadCloudSession,
  loadCloudSessionForOrigin,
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
/** @type {Set<(info: { serverOrigin: string, userId: string, sessionEpoch: number, refreshToken: string, error: Error }) => void>} */
const authInvalidSubscribers = new Set();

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
 * Subscribe to terminal refresh rejections (HTTP 400/401) so active WS clients
 * and UI surfaces terminate immediately after session invalidation.
 * @param {(info: { serverOrigin: string, userId: string, sessionEpoch: number, refreshToken: string, error: Error }) => void} listener
 * @returns {() => void}
 */
export function subscribeCloudAuthInvalid(listener) {
  if (typeof listener !== 'function') return () => {};
  authInvalidSubscribers.add(listener);
  return () => {
    authInvalidSubscribers.delete(listener);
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
 * @param {{ refreshToken?: string, accessToken?: string } | null | undefined} a
 * @param {{ refreshToken?: string, accessToken?: string } | null | undefined} b
 * @returns {boolean}
 */
function hasMatchingTokenCredential(a, b) {
  const rtA = String(a?.refreshToken || '').trim();
  const rtB = String(b?.refreshToken || '').trim();
  if (rtA && rtB && constantTimeEqual(rtA, rtB)) return true;
  const atA = String(a?.accessToken || '').trim();
  const atB = String(b?.accessToken || '').trim();
  return Boolean(atA && atB && constantTimeEqual(atA, atB));
}

/**
 * @param {{ serverOrigin?: string, user?: { id?: string } | null, userId?: string, refreshToken?: string, accessToken?: string } | null | undefined} a
 * @param {{ serverOrigin?: string, user?: { id?: string } | null, userId?: string, refreshToken?: string, accessToken?: string } | null | undefined} b
 * @returns {boolean}
 */
function isSameAccountIdentity(a, b) {
  if (!a || !b) return false;
  let originA = '';
  let originB = '';
  try {
    originA = normalizeServerUrl(String(a.serverOrigin || ''));
    originB = normalizeServerUrl(String(b.serverOrigin || ''));
  } catch {
    return false;
  }
  if (!originA || originA !== originB) return false;
  const uidA = String(a.user?.id || a.userId || '').trim();
  const uidB = String(b.user?.id || b.userId || '').trim();
  if (uidA && uidB) return uidA === uidB;
  return hasMatchingTokenCredential(a, b);
}

/** @param {string} serverOrigin @param {string} refreshToken */
function rotationMapKey(serverOrigin, refreshToken) {
  return `${serverOrigin}::${refreshToken}`;
}

/** @param {string} serverOrigin @param {string} refreshToken */
function getOrCreateRotationKey(serverOrigin, refreshToken) {
  const mapKey = rotationMapKey(serverOrigin, refreshToken);
  let key = rotationKeyByRefreshToken.get(mapKey);
  if (!key) {
    key = createCloudId('rot');
    if (rotationKeyByRefreshToken.size > 32) {
      const oldest = rotationKeyByRefreshToken.keys().next().value;
      if (oldest !== undefined) rotationKeyByRefreshToken.delete(oldest);
    }
    rotationKeyByRefreshToken.set(mapKey, key);
  }
  return key;
}

/** @template T @param {string} serverOrigin @param {Storage | null | undefined} storage @param {{ origin?: string } | null | undefined} locationLike @param {() => Promise<T>} fn @returns {Promise<T>} */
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

/** @param {string} a @param {string} b */
function isSameOriginUrl(a, b) {
  try {
    return Boolean(a && b && normalizeServerUrl(a) === normalizeServerUrl(b));
  } catch {
    return false;
  }
}

/** @param {import('./cloud-store.js').CloudSessionState} session @param {Storage | null | undefined} storage @param {{ origin?: string } | null | undefined} locationLike @param {(() => import('./cloud-store.js').CloudSessionState | null) | undefined} getLiveSession */
function readLiveSession(session, storage, locationLike, getLiveSession) {
  if (typeof getLiveSession === 'function') return getLiveSession();
  if (storage) return loadCloudSession(storage, { bootstrapWebSession: false, location: locationLike });
  return session;
}

/** @param {import('./cloud-store.js').CloudSessionState} session @param {Storage | null | undefined} storage @param {{ origin?: string } | null | undefined} locationLike @param {(() => import('./cloud-store.js').CloudSessionState | null) | undefined} getLiveSession */
function readOriginSession(session, storage, locationLike, getLiveSession) {
  if (typeof getLiveSession === 'function') {
    const live = getLiveSession();
    if (live && isSameOriginUrl(live.serverOrigin, session.serverOrigin)) return live;
    if (storage) return loadCloudSessionForOrigin(session.serverOrigin, storage);
    return live;
  }
  if (storage) {
    const byOrigin = loadCloudSessionForOrigin(session.serverOrigin, storage);
    if (byOrigin) return byOrigin;
    const active = loadCloudSession(storage, { location: locationLike });
    return active && isSameOriginUrl(active.serverOrigin, session.serverOrigin) ? active : null;
  }
  return session;
}

/** @param {import('./cloud-store.js').CloudSessionState} session @param {Storage | null | undefined} storage @param {{ origin?: string } | null | undefined} locationLike @param {(() => import('./cloud-store.js').CloudSessionState | null) | undefined} getLiveSession */
function isOriginCurrentlyActive(session, storage, locationLike, getLiveSession) {
  const active = readLiveSession(session, storage, locationLike, getLiveSession);
  return Boolean(active && isSameAccountIdentity(active, session) && hasSameSessionEpoch(active, session));
}

/** @param {{ sessionEpoch?: number } | null | undefined} a @param {{ sessionEpoch?: number } | null | undefined} b */
function hasSameSessionEpoch(a, b) {
  const epochA = typeof a?.sessionEpoch === 'number' && Number.isFinite(a.sessionEpoch) ? a.sessionEpoch : 0;
  const epochB = typeof b?.sessionEpoch === 'number' && Number.isFinite(b.sessionEpoch) ? b.sessionEpoch : 0;
  return epochA === epochB;
}

/** @param {import('./cloud-store.js').CloudSessionState} session @param {import('./cloud-store.js').CloudSessionState | null} live @param {string} staleToken @param {boolean} hasLiveSource @returns {CloudRefreshOutcome | null} */
function checkPreRefreshLive(session, live, staleToken, hasLiveSource) {
  if (!hasLiveSource) return null;
  if (!live || !isSameAccountIdentity(live, session) || !hasSameSessionEpoch(live, session)) {
    return { ok: false, status: 'stale_session', session: null };
  }
  if (staleToken && live.accessToken && !constantTimeEqual(live.accessToken, staleToken)) {
    return { ok: true, status: 'reused', session: live };
  }
  return null;
}

/** @param {import('./cloud-store.js').CloudSessionState} session @param {import('./cloud-store.js').CloudSessionState | null} postLive @param {string} staleToken @param {string} currentRefresh @param {boolean} hasLiveSource @returns {CloudRefreshOutcome | null} */
function checkPostRefreshLive(session, postLive, staleToken, currentRefresh, hasLiveSource) {
  if (!hasLiveSource) return null;
  if (!postLive || !isSameAccountIdentity(postLive, session) || !hasSameSessionEpoch(postLive, session)) {
    return { ok: false, status: 'stale_session', session: null };
  }
  if (!postLive.refreshToken || !constantTimeEqual(postLive.refreshToken, currentRefresh)) {
    if (postLive.accessToken && !constantTimeEqual(postLive.accessToken, staleToken)) {
      return { ok: true, status: 'reused', session: postLive };
    }
    return { ok: false, status: 'stale_session', session: null };
  }
  return null;
}

/** @param {any} refreshed @param {number | null} fallback */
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
 * @param {{ setActive?: boolean }} [opts]
 * @returns {import('./cloud-store.js').CloudSessionState}
 */
function commitRefreshedSession(targetBase, refreshed, currentRefresh, storage, locationLike, { setActive = true } = {}) {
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
      sessionEpoch: targetBase.sessionEpoch,
      ...(refreshed.user !== undefined ? { user: nextUser } : {}),
    }, storage, { location: locationLike, setActive, syncWebSession: setActive })
    : {
      ...targetBase,
      accessToken: refreshed.accessToken,
      refreshToken: nextRefresh,
      expiresAtMs: nextExpiresAtMs,
      user: nextUser,
      savedAt: Date.now(),
    };

  if (!constantTimeEqual(nextRefresh, currentRefresh)) {
    rotationKeyByRefreshToken.delete(rotationMapKey(targetBase.serverOrigin, currentRefresh));
  }
  return updatedSession;
}

/**
 * @param {string} serverOrigin
 * @param {string} currentRefresh
 * @param {typeof fetch} fetchImpl
 * @returns {Promise<{ ok: true, refreshed: any } | { ok: false, outcome: CloudRefreshOutcome }>}
 */
async function requestTokenRotation(serverOrigin, currentRefresh, fetchImpl) {
  const idempotencyKey = getOrCreateRotationKey(serverOrigin, currentRefresh);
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
      rotationKeyByRefreshToken.delete(rotationMapKey(serverOrigin, currentRefresh));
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
        error: new CloudGatewayError('登录凭据刷新失败，请重新登录。', { code: 'INVALID_RESPONSE', status: 500 }),
      },
    };
  }
  return { ok: true, refreshed };
}

/**
 * Confirm live storage/state still holds the exact same login epoch and refreshable credential
 * before terminal 400/401 invalidation wipes storage (protects same-account Wisle Token re-logins).
 * @param {import('./cloud-store.js').CloudSessionState | null} postLive
 * @param {import('./cloud-store.js').CloudSessionState} baseSession
 * @param {string} currentRefresh
 * @returns {boolean}
 */
function isLiveSessionStillInvalidatedTarget(postLive, baseSession, currentRefresh) {
  if (!postLive || !isSameAccountIdentity(postLive, baseSession)) return false;
  if (!hasSameSessionEpoch(postLive, baseSession)) return false;
  if (!postLive.refreshToken || !constantTimeEqual(postLive.refreshToken, currentRefresh)) return false;
  const baseAccess = String(baseSession.accessToken || '').trim();
  const liveAccess = String(postLive.accessToken || '').trim();
  if (baseAccess && liveAccess && !constantTimeEqual(liveAccess, baseAccess)) return false;
  return true;
}

/**
 * Clear persisted cloud session and notify active auth-invalid listeners if live session still matches.
 * @param {{
 *   session: import('./cloud-store.js').CloudSessionState,
 *   baseSession: import('./cloud-store.js').CloudSessionState,
 *   serverOrigin: string,
 *   currentRefresh: string,
 *   storage: Storage | null | undefined,
 *   locationLike: { origin?: string } | null | undefined,
 *   getLiveSession: (() => import('./cloud-store.js').CloudSessionState | null) | undefined,
 *   onAuthInvalid: ((error: Error) => void) | undefined,
 *   error: Error,
 * }} ctx
 * @returns {boolean}
 */
function invalidateMatchingLiveSession({
  session,
  baseSession,
  serverOrigin,
  currentRefresh,
  storage,
  locationLike,
  getLiveSession,
  onAuthInvalid,
  error,
}) {
  const hasLiveSource = Boolean(storage || typeof getLiveSession === 'function');
  const postLive = readOriginSession(session, storage, locationLike, getLiveSession);
  if (hasLiveSource && !isLiveSessionStillInvalidatedTarget(postLive, baseSession, currentRefresh)) {
    return false;
  }
  const isActiveOrigin = isOriginCurrentlyActive(baseSession, storage, locationLike, getLiveSession);
  if (storage) {
    clearCloudSession(storage, {
      origin: serverOrigin,
      keepServer: isActiveOrigin,
      syncWebSession: isActiveOrigin,
      location: locationLike,
    });
  }
  onAuthInvalid?.(error);
  const info = {
    serverOrigin,
    userId: String(baseSession.user?.id || '').trim(),
    sessionEpoch: Number(baseSession.sessionEpoch) || 0,
    refreshToken: currentRefresh,
    error,
  };
  for (const listener of [...authInvalidSubscribers]) {
    try {
      listener(info);
    } catch { /* isolate listener failures */ }
  }
  return true;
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
  const live = readOriginSession(session, storage, locationLike, getLiveSession);
  const preCheck = checkPreRefreshLive(session, live, staleToken, hasLiveSource);
  if (preCheck) return preCheck;

  const baseSession = live || session;
  const currentRefresh = String(baseSession.refreshToken || session.refreshToken || '').trim();
  if (!currentRefresh) {
    return { ok: false, status: 'missing_refresh_token', session: null };
  }

  const rotated = await requestTokenRotation(serverOrigin, currentRefresh, fetchImpl);
  if (!rotated.ok) {
    if (rotated.outcome.status === 'auth_invalid' && rotated.outcome.error) {
      const invalidated = invalidateMatchingLiveSession({
        session,
        baseSession,
        serverOrigin,
        currentRefresh,
        storage,
        locationLike,
        getLiveSession,
        onAuthInvalid,
        error: rotated.outcome.error,
      });
      if (!invalidated) {
        return { ok: false, status: 'stale_session', session: null };
      }
    }
    return rotated.outcome;
  }

  const postLive = readOriginSession(session, storage, locationLike, getLiveSession);
  const postCheck = checkPostRefreshLive(session, postLive, staleToken, currentRefresh, hasLiveSource);
  if (postCheck) return postCheck;

  const targetBase = postLive || baseSession;
  const isActiveOrigin = isOriginCurrentlyActive(targetBase, storage, locationLike, getLiveSession);
  const updatedSession = commitRefreshedSession(
    targetBase,
    rotated.refreshed,
    currentRefresh,
    storage,
    locationLike,
    { setActive: isActiveOrigin },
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
  const latestLive = readOriginSession(activeSession, storage, locationLike, getLiveSession);
  if (!latestLive || !isSameAccountIdentity(latestLive, activeSession)) return false;
  if (latestLive.refreshToken) return true;
  return Boolean(latestLive.accessToken && !constantTimeEqual(latestLive.accessToken, activeSession.accessToken));
}

/**
 * Check whether an access token is within `PROACTIVE_REFRESH_WINDOW_MS` of expiry.
 * @param {import('./cloud-store.js').CloudSessionState} session
 * @returns {boolean}
 */
function isNearCloudExpiry(session) {
  const expiresAt = session.expiresAtMs;
  return Boolean(
    session.refreshToken &&
    typeof expiresAt === 'number' &&
    Number.isFinite(expiresAt) &&
    expiresAt - Date.now() <= PROACTIVE_REFRESH_WINDOW_MS,
  );
}

/**
 * Proactively rotate access token when `expiresAtMs` is within `PROACTIVE_REFRESH_WINDOW_MS`.
 * @param {import('./cloud-store.js').CloudSessionState} activeSession
 * @param {{
 *   storage: Storage | null | undefined,
 *   fetchImpl: typeof fetch,
 *   locationLike: { origin?: string } | null | undefined,
 *   getLiveSession: (() => import('./cloud-store.js').CloudSessionState | null) | undefined,
 *   onRefreshed: ((session: import('./cloud-store.js').CloudSessionState, raw: any) => void) | undefined,
 *   onAuthInvalid: ((error: Error) => void) | undefined,
 * }} ctx
 * @returns {Promise<import('./cloud-store.js').CloudSessionState>}
 */
async function resolveProactiveSession(activeSession, ctx) {
  const proactive = await refreshCloudSessionSingleFlight({
    session: activeSession,
    failedAccessToken: activeSession.accessToken,
    storage: ctx.storage,
    fetchImpl: ctx.fetchImpl,
    location: ctx.locationLike,
    getLiveSession: ctx.getLiveSession,
    onRefreshed: ctx.onRefreshed,
    onAuthInvalid: ctx.onAuthInvalid,
  });
  if (proactive.status === 'auth_invalid') {
    throw proactive.error || new CloudGatewayError('云端登录凭据已失效，请重新登录', { code: 'AUTH_INVALID', status: 401 });
  }
  return proactive.ok && proactive.session?.accessToken ? proactive.session : activeSession;
}

/**
 * Recover once from an expired-token 401 by single-flight refreshing and re-running `run`.
 * @template T
 * @param {unknown} error
 * @param {import('./cloud-store.js').CloudSessionState} activeSession
 * @param {{
 *   storage: Storage | null | undefined,
 *   fetchImpl: typeof fetch,
 *   locationLike: { origin?: string } | null | undefined,
 *   getLiveSession: (() => import('./cloud-store.js').CloudSessionState | null) | undefined,
 *   onRefreshed: ((session: import('./cloud-store.js').CloudSessionState, raw: any) => void) | undefined,
 *   onAuthInvalid: ((error: Error) => void) | undefined,
 *   run: (accessToken: string, activeSession: import('./cloud-store.js').CloudSessionState) => Promise<T>,
 * }} ctx
 * @returns {Promise<T>}
 */
async function retryAfterExpiredToken(error, activeSession, ctx) {
  if (
    !isCloudTokenExpiredError(error) ||
    !hasFallbackRefreshPath(activeSession, ctx.storage, ctx.locationLike, ctx.getLiveSession)
  ) {
    throw error;
  }
  const outcome = await refreshCloudSessionSingleFlight({
    session: activeSession,
    failedAccessToken: activeSession.accessToken,
    storage: ctx.storage,
    fetchImpl: ctx.fetchImpl,
    location: ctx.locationLike,
    getLiveSession: ctx.getLiveSession,
    onRefreshed: ctx.onRefreshed,
    onAuthInvalid: ctx.onAuthInvalid,
  });
  if (outcome.status === 'auth_invalid') {
    throw outcome.error || error;
  }
  if (!outcome.ok || !outcome.session?.accessToken) {
    throw error;
  }
  return ctx.run(outcome.session.accessToken, outcome.session);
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

  const liveCandidate = readOriginSession(session, storage, locationLike, getLiveSession);
  const initialSession = liveCandidate && isSameAccountIdentity(liveCandidate, session)
    ? liveCandidate
    : session;
  const ctx = { storage, fetchImpl, locationLike, getLiveSession, onRefreshed, onAuthInvalid, run };
  const activeSession = isNearCloudExpiry(initialSession)
    ? await resolveProactiveSession(initialSession, ctx)
    : initialSession;

  try {
    return await run(activeSession.accessToken, activeSession);
  } catch (error) {
    return retryAfterExpiredToken(error, activeSession, ctx);
  }
}

/**
 * Format single-flight outcome into gateway refresh token response.
 * @param {CloudRefreshOutcome} outcome
 * @returns {{ accessToken: string, refreshToken?: string, expiresInSec?: number, expiresAtMs?: number | null, user?: any } | null}
 */
function toGatewayRefreshResult(outcome) {
  if (!outcome.ok || !outcome.session?.accessToken) return null;
  const userField = outcome.tokens?.user !== undefined
    ? { user: outcome.tokens.user }
    : (outcome.session.user ? { user: outcome.session.user } : {});
  return {
    accessToken: outcome.session.accessToken,
    refreshToken: outcome.session.refreshToken,
    expiresAtMs: outcome.session.expiresAtMs,
    ...(outcome.tokens?.expiresInSec !== undefined ? { expiresInSec: outcome.tokens.expiresInSec } : {}),
    ...userField,
  };
}

/**
 * Refresh tokens without storage backing (used by standalone headless gateway clients).
 * @param {{ serverUrl: string, refreshToken: string, fetchImpl: typeof fetch, onAuthInvalid?: (error: Error) => void }} opts
 * @returns {Promise<{ accessToken: string, refreshToken?: string, expiresInSec?: number, expiresAtMs?: number | null, user?: any } | null>}
 */
async function refreshDirectGatewaySession({ serverUrl, refreshToken, fetchImpl, onAuthInvalid }) {
  const originKey = normalizeServerUrl(serverUrl);
  const idempotencyKey = getOrCreateRotationKey(originKey, refreshToken);
  let refreshed;
  try {
    refreshed = await refreshCloudToken(serverUrl, refreshToken, { fetchImpl, idempotencyKey });
  } catch (error) {
    const err = error instanceof Error ? error : new Error(String(error));
    const status = /** @type {any} */ (err).status;
    if (status === 400 || status === 401) {
      rotationKeyByRefreshToken.delete(rotationMapKey(originKey, refreshToken));
      onAuthInvalid?.(err);
      return null;
    }
    throw err;
  }
  if (!refreshed?.accessToken) return null;
  if (refreshed.refreshToken && !constantTimeEqual(refreshed.refreshToken, refreshToken)) {
    rotationKeyByRefreshToken.delete(rotationMapKey(originKey, refreshToken));
  }
  return refreshed;
}

/**
 * Refresh tokens for a connected/reconnecting `CloudGatewayClient` instance, preferring
 * single-flight storage coordination only when the stored session matches `serverUrl`,
 * account identity (`userId` or credential token), and login `sessionEpoch`.
 *
 * @param {{
 *   serverUrl: string,
 *   accessToken: string,
 *   refreshToken: string,
 *   userId?: string,
 *   sessionEpoch?: number,
 *   storage: Storage | null,
 *   fetchImpl: typeof fetch,
 *   onAuthInvalid?: (error: Error) => void,
 * }} opts
 * @returns {Promise<{ accessToken: string, refreshToken?: string, expiresInSec?: number, expiresAtMs?: number | null, user?: any } | null>}
 */
export async function refreshGatewayClientToken({
  serverUrl,
  accessToken,
  refreshToken,
  userId = '',
  sessionEpoch = 0,
  storage,
  fetchImpl,
  onAuthInvalid,
}) {
  if (storage) {
    const stored = loadCloudSessionForOrigin(serverUrl, storage) || loadCloudSession(storage);
    const matchesIdentity = Boolean(
      stored
      && isSameAccountIdentity(stored, { serverOrigin: serverUrl, userId, refreshToken, accessToken })
      && hasSameSessionEpoch(stored, { sessionEpoch }),
    );
    if (!stored || !matchesIdentity) return null;
    const outcome = await refreshCloudSessionSingleFlight({
      session: stored,
      failedAccessToken: accessToken,
      storage,
      fetchImpl,
      onAuthInvalid,
    });
    return toGatewayRefreshResult(outcome);
  }
  return refreshDirectGatewaySession({ serverUrl, refreshToken, fetchImpl, onAuthInvalid });
}
