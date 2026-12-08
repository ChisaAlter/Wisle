'use strict';

/**
 * Single-flight Refresh Token Manager (`refresh-token-manager.js`).
 *
 * Coordinates proactive (<60s before `expiresAtMs`) and reactive (HTTP 401 /
 * `AUTH_TOKEN_EXPIRED`) session renewal across all 6 main-process consumers:
 * - Deduplicates concurrent 401 refreshes by `(failedAccessToken, sessionEpoch)`
 *   so rotating refresh tokens are never double-spent.
 * - Verifies `sessionEpoch` before persisting refreshed credentials so concurrent
 *   `signOut()` or account switches are never overwritten.
 * - Marks session expired only on explicit server refresh rejection (HTTP 400/401);
 *   transient network/5xx errors preserve local `refreshToken` intact.
 */

const crypto = require('node:crypto');
const { constantTimeEqual } = require('../../shared/secret');
const { createCloudError, errorCodeOf, errorMessageOf } = require('./crypto-envelope');

const DEFAULT_PROACTIVE_REFRESH_WINDOW_MS = 60_000;
const EXPIRED_ACCESS_ERROR_CODES = new Set([
  'AUTH_TOKEN_EXPIRED',
  'AUTH_INVALID_TOKEN',
  'AUTH_EXPIRED',
  'UNAUTHORIZED',
]);
const TERMINAL_REFRESH_ERROR_CODES = new Set([
  'INVALID_REFRESH_TOKEN',
  'AUTH_REFRESH_TOKEN_INVALID',
  'AUTH_REFRESH_TOKEN_EXPIRED',
  'AUTH_SESSION_REVOKED',
  'AUTH_TOKEN_REVOKED',
  'AUTH_INVALID_CREDENTIALS',
  'REFRESH_TOKEN_REVOKED',
  'INVALID_GRANT',
  'invalid_grant',
]);

/**
 * Determine whether a failed API error indicates an expired or unauthorized access token.
 * @param {unknown} error
 * @returns {boolean}
 */
function isExpiredAccessTokenError(error) {
  if (!error || typeof error !== 'object') return false;
  const rec = /** @type {Record<string, any>} */ (error);
  if (rec.status === 401) return true;
  if (typeof rec.code === 'string' && EXPIRED_ACCESS_ERROR_CODES.has(rec.code)) return true;
  return false;
}

/**
 * Determine whether a refresh-token exchange failure is a terminal server rejection
 * (HTTP 400/401 or explicit invalid/revoked refresh token code).
 * Network errors (`SERVER_UNREACHABLE`) and HTTP 5xx/429 are strictly non-terminal.
 * @param {unknown} error
 * @returns {boolean}
 */
function isTerminalRefreshRejection(error) {
  if (!error || typeof error !== 'object') return false;
  const rec = /** @type {Record<string, any>} */ (error);
  if (rec.code === 'SERVER_UNREACHABLE') return false;
  if (typeof rec.status === 'number') {
    if (rec.status === 400 || rec.status === 401) return true;
    if (rec.status >= 500 || rec.status === 429) return false;
  }
  if (typeof rec.code === 'string' && TERMINAL_REFRESH_ERROR_CODES.has(rec.code)) {
    return true;
  }
  return false;
}

/**
 * @typedef {object} AuthSessionSnapshot
 * @property {string} serverOrigin
 * @property {string} accessToken
 * @property {string} userId
 * @property {number} sessionEpoch
 */

/**
 * Create the main-process single-flight refresh token coordinator.
 * @param {{
 *   getActiveSession: () => import('./session-store').CloudSessionRecord | null,
 *   getSessionEpoch: () => number,
 *   refreshSession: (serverOrigin: string, refreshToken: string, idempotencyKey: string) => Promise<Record<string, any>>,
 *   applyRefreshedTokens: (expectedEpoch: number, tokens: Record<string, any>) => import('./session-store').CloudSessionRecord | null,
 *   onSessionExpired: (expectedEpoch: number, error: unknown) => Promise<void> | void,
 *   proactiveWindowMs?: number,
 *   now?: () => number,
 *   log?: (line: string) => void,
 * }} deps
 */
function createRefreshTokenManager(deps) {
  const now = typeof deps.now === 'function' ? deps.now : () => Date.now();
  const proactiveWindowMs = Number.isFinite(deps.proactiveWindowMs) && Number(deps.proactiveWindowMs) >= 0
    ? Number(deps.proactiveWindowMs)
    : DEFAULT_PROACTIVE_REFRESH_WINDOW_MS;
  const log = typeof deps.log === 'function' ? deps.log : () => {};

  /** @type {{ epoch: number, promise: Promise<AuthSessionSnapshot> } | null} */
  let inFlight = null;
  /** @type {{ epoch: number, serverOrigin: string, refreshToken: string, key: string } | null} */
  let pendingIdempotency = null;

  /**
   * Reuse the same Idempotency-Key across transient failures for an unrotated
   * `(epoch, serverOrigin, refreshToken)` tuple so timeout/5xx retries remain idempotent.
   * @param {number} epoch
   * @param {string} serverOrigin
   * @param {string} refreshToken
   * @returns {string}
   */
  function getOrCreateIdempotencyKey(epoch, serverOrigin, refreshToken) {
    if (
      pendingIdempotency
      && pendingIdempotency.epoch === epoch
      && pendingIdempotency.serverOrigin === serverOrigin
      && constantTimeEqual(pendingIdempotency.refreshToken, refreshToken)
    ) {
      return pendingIdempotency.key;
    }
    const key = crypto.randomUUID();
    pendingIdempotency = { epoch, serverOrigin, refreshToken, key };
    return key;
  }

  /**
   * Clear a pending idempotency key after rotation completion, terminal rejection, or epoch change.
   * @param {number} epoch
   * @param {string} key
   */
  function clearPendingIdempotencyKey(epoch, key) {
    if (pendingIdempotency && pendingIdempotency.epoch === epoch && pendingIdempotency.key === key) {
      pendingIdempotency = null;
    }
  }

  /**
   * Build a minimal immutable auth snapshot for the currently active session.
   * @returns {AuthSessionSnapshot | null}
   */
  function snapshotCurrent() {
    const cur = deps.getActiveSession();
    if (!cur || typeof cur.accessToken !== 'string' || !cur.accessToken.trim()) {
      return null;
    }
    return {
      serverOrigin: cur.serverOrigin,
      accessToken: cur.accessToken,
      userId: cur.userId,
      sessionEpoch: deps.getSessionEpoch(),
    };
  }

  /**
   * Perform single-flight token refresh deduplicated by `(failedAccessToken, sessionEpoch)`.
   * @param {{ failedAccessToken?: string, expectedEpoch?: number }} [opts]
   * @returns {Promise<AuthSessionSnapshot>}
   */
  async function refresh(opts = {}) {
    const curSession = deps.getActiveSession();
    const curEpoch = deps.getSessionEpoch();
    if (!curSession || typeof curSession.accessToken !== 'string' || !curSession.accessToken.trim()) {
      throw createCloudError('CLOUD_NOT_SIGNED_IN', 'Cloud sign-in is required');
    }
    if (opts.expectedEpoch !== undefined && opts.expectedEpoch !== curEpoch) {
      throw createCloudError('CLOUD_SESSION_CHANGED', 'Cloud session changed before token refresh');
    }

    // Deduplicate concurrent reactive 401s: if another caller already rotated accessToken
    // within the same sessionEpoch, immediately reuse the new token without re-spending refreshToken.
    if (typeof opts.failedAccessToken === 'string' && opts.failedAccessToken && !constantTimeEqual(curSession.accessToken, opts.failedAccessToken)) {
      return {
        serverOrigin: curSession.serverOrigin,
        accessToken: curSession.accessToken,
        userId: curSession.userId,
        sessionEpoch: curEpoch,
      };
    }

    if (inFlight && inFlight.epoch === curEpoch) {
      return await inFlight.promise;
    }

    if (typeof curSession.refreshToken !== 'string' || !curSession.refreshToken.trim()) {
      const missingErr = createCloudError('AUTH_SESSION_EXPIRED', 'Cloud session expired and no refresh token is available');
      /** @type {any} */ (missingErr).status = 401;
      if (opts.failedAccessToken) {
        await Promise.resolve(deps.onSessionExpired(curEpoch, missingErr));
      }
      throw missingErr;
    }

    const originAtStart = curSession.serverOrigin;
    const refreshTokenAtStart = curSession.refreshToken.trim();
    const idempotencyKey = getOrCreateIdempotencyKey(curEpoch, originAtStart, refreshTokenAtStart);

    /** @type {Promise<AuthSessionSnapshot>} */
    const refreshPromise = (async () => {
      let refreshedPayload;
      try {
        refreshedPayload = await deps.refreshSession(originAtStart, refreshTokenAtStart, idempotencyKey);
        clearPendingIdempotencyKey(curEpoch, idempotencyKey);
      } catch (error) {
        if (deps.getSessionEpoch() !== curEpoch || !deps.getActiveSession()) {
          clearPendingIdempotencyKey(curEpoch, idempotencyKey);
          throw createCloudError('CLOUD_SESSION_CHANGED', 'Cloud session changed during token refresh');
        }
        if (isTerminalRefreshRejection(error)) {
          clearPendingIdempotencyKey(curEpoch, idempotencyKey);
          log(`cloud refresh token rejected (${errorCodeOf(error)}): ${errorMessageOf(error)}`);
          await Promise.resolve(deps.onSessionExpired(curEpoch, error));
        } else {
          log(`cloud refresh transient failure preserved refreshToken (${errorCodeOf(error)}): ${errorMessageOf(error)}`);
        }
        throw error;
      }

      if (deps.getSessionEpoch() !== curEpoch || !deps.getActiveSession()) {
        throw createCloudError('CLOUD_SESSION_CHANGED', 'Cloud session changed before refreshed tokens could be persisted');
      }

      const persisted = deps.applyRefreshedTokens(curEpoch, refreshedPayload);
      if (!persisted || deps.getSessionEpoch() !== curEpoch) {
        throw createCloudError('CLOUD_SESSION_CHANGED', 'Cloud session changed while persisting refreshed tokens');
      }

      return {
        serverOrigin: persisted.serverOrigin,
        accessToken: persisted.accessToken,
        userId: persisted.userId,
        sessionEpoch: curEpoch,
      };
    })().finally(() => {
      if (inFlight && inFlight.promise === refreshPromise) {
        inFlight = null;
      }
    });

    inFlight = { epoch: curEpoch, promise: refreshPromise };
    return await refreshPromise;
  }

  /**
   * Ensure a fresh access token before an outbound API/proxy call.
   * Proactively triggers a single-flight refresh when within `proactiveWindowMs` of `expiresAtMs`.
   * @returns {Promise<AuthSessionSnapshot | null>}
   */
  async function ensureFreshSession() {
    const cur = deps.getActiveSession();
    const curEpoch = deps.getSessionEpoch();
    if (!cur || typeof cur.accessToken !== 'string' || !cur.accessToken.trim()) {
      return null;
    }
    if (inFlight && inFlight.epoch === curEpoch) {
      return await inFlight.promise;
    }
    const expiresAtMs = cur.expiresAtMs;
    const hasRefreshToken = typeof cur.refreshToken === 'string' && cur.refreshToken.trim().length > 0;
    const currentMs = now();
    const withinWindow = hasRefreshToken
      && typeof expiresAtMs === 'number'
      && Number.isFinite(expiresAtMs)
      && currentMs >= (expiresAtMs - proactiveWindowMs);

    if (!withinWindow) {
      return {
        serverOrigin: cur.serverOrigin,
        accessToken: cur.accessToken,
        userId: cur.userId,
        sessionEpoch: curEpoch,
      };
    }

    try {
      return await refresh({ expectedEpoch: curEpoch });
    } catch (error) {
      // If the token has not actually expired yet and refresh only hit a transient error,
      // allow the caller to attempt the request with the still-valid access token.
      const stillValid = typeof expiresAtMs === 'number' && Number.isFinite(expiresAtMs) && now() < expiresAtMs;
      if (stillValid && !isTerminalRefreshRejection(error) && deps.getSessionEpoch() === curEpoch && deps.getActiveSession()) {
        return snapshotCurrent();
      }
      throw error;
    }
  }

  /**
   * Execute an authenticated cloud operation with proactive refresh and a single
   * deduplicated 401 retry.
   * @template T
   * @param {(session: AuthSessionSnapshot) => Promise<T>} operation
   * @returns {Promise<T>}
   */
  async function withFreshAuth(operation) {
    const initial = await ensureFreshSession();
    if (!initial) {
      throw createCloudError('CLOUD_NOT_SIGNED_IN', 'Cloud sign-in is required');
    }
    try {
      return await operation(initial);
    } catch (error) {
      if (!isExpiredAccessTokenError(error)) {
        throw error;
      }
      const refreshed = await refresh({
        failedAccessToken: initial.accessToken,
        expectedEpoch: initial.sessionEpoch,
      });
      return await operation(refreshed);
    }
  }

  /**
   * Reactive 401 helper for low-level HTTP/WS proxy callers that inspect status codes directly.
   * @param {string} failedAccessToken
   * @param {number} [expectedEpoch]
   * @returns {Promise<AuthSessionSnapshot | null>}
   */
  async function refreshAfterUnauthorized(failedAccessToken, expectedEpoch) {
    try {
      return await refresh({ failedAccessToken, expectedEpoch });
    } catch {
      return null;
    }
  }

  return {
    ensureFreshSession,
    refresh,
    refreshAfterUnauthorized,
    withFreshAuth,
  };
}

module.exports = {
  createRefreshTokenManager,
};
