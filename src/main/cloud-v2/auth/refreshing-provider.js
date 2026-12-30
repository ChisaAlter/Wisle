'use strict';

/**
 * Shared single-flight reactive 401 refresh Proxy wrapper for Cloud v2 providers.
 *
 * Used identically for both active sessions and pre-attach restore checks so
 * concurrent expired-token requests share one refresh rotation and retry once.
 */

const { createCloudError } = require('../../crypto-envelope');
const { constantTimeEqual } = require('../../../shared/secret');
const { isRetryableAuthStatus, markAuthEndpointError, refreshMetaFor } = require('./account-session-policy');

/**
 * @typedef {import('./multi-origin-store').OriginConnectionRecord} Connection
 * @typedef {import('./multi-origin-store').OriginTokenBundle} Credentials
 * @typedef {ReturnType<typeof import('../provider/wisle-cloud-provider').createWisleCloudProvider>} Provider
 * @typedef {ReturnType<typeof import('./multi-origin-store').createMultiOriginStore>} MultiOriginStore
 */

/**
 * Perform a single-flight refresh for a saved connection record (pre-attach or active).
 * Always passes scoped `{ connectionId, userId, tenantId, spaceId }` to `provider.refresh`.
 * @param {object} params
 * @param {Provider} params.provider
 * @param {Connection} params.conn
 * @param {Credentials} params.tokens
 * @param {MultiOriginStore} params.store
 * @param {AbortSignal} [params.signal]
 * @param {() => void} [params.guard]
 */
async function rotateForConnection({ provider, conn, tokens, store, signal, guard }) {
  if (!tokens.refreshToken) {
    throw markAuthEndpointError(createCloudError('AUTH_REQUIRED', 'Sign in again to renew this account'));
  }
  let next;
  try {
    next = await provider.refresh(tokens.refreshToken, refreshMetaFor(conn, signal));
  } catch (err) {
    throw markAuthEndpointError(err);
  }
  guard?.();
  if (next.user.id !== conn.userId) {
    throw createCloudError('ACCOUNT_MISMATCH', 'Account changed during renewal');
  }
  store.updateTokens(conn.connectionId, next);
  return next;
}

/**
 * @param {object} options
 * @param {Provider} options.provider
 * @param {string} options.connectionId
 * @param {MultiOriginStore} options.store
 * @param {() => number} options.now
 * @param {() => boolean} options.isStillCurrent
 * @param {(args: { alreadyRotated: boolean, failedAccessToken: string, signal?: AbortSignal }) => Promise<string>} options.getRefreshedAccessToken
 * @returns {Provider}
 */
function createRefreshingProviderProxy(options) {
  const { provider, connectionId, store, now, isStillCurrent, getRefreshedAccessToken } = options;
  return new Proxy(provider, {
    get(target, prop, receiver) {
      const value = Reflect.get(target, prop, receiver);
      if (typeof value !== 'function' || prop === 'login' || prop === 'refresh' || prop === 'logout') {
        return value;
      }
      return async (/** @type {any[]} */ ...args) => {
        const first = args[0];
        const hasCtx = Boolean(first && typeof first === 'object' && 'accessToken' in first);
        try {
          return await value.apply(target, args);
        } catch (err) {
          if (!hasCtx || !isRetryableAuthStatus(err) || !isStillCurrent()) {
            throw err;
          }
          const currentTokens = store.getCredentials(connectionId);
          const failedAccessToken = String(first.accessToken || '');
          const alreadyRotated = Boolean(
            currentTokens?.accessToken
            && !constantTimeEqual(currentTokens.accessToken, failedAccessToken)
            && (currentTokens.expiresAtMs == null || currentTokens.expiresAtMs > now() + 20_000),
          );
          const nextAccessToken = await getRefreshedAccessToken({
            alreadyRotated,
            failedAccessToken,
            signal: first.signal,
          });
          const nextArgs = [{ ...first, accessToken: nextAccessToken }, ...args.slice(1)];
          try {
            return await value.apply(target, nextArgs);
          } catch (retryErr) {
            if (prop === 'getAuthStatus') throw markAuthEndpointError(retryErr);
            throw retryErr;
          }
        }
      };
    },
  });
}

module.exports = {
  createRefreshingProviderProxy,
  rotateForConnection,
};
