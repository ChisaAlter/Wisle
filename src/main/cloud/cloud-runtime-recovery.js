'use strict';

/**
 * Cloud runtime startup recovery, sessionEpoch-bound background retry,
 * explicit reconnect, and OS power-resume orchestration (`cloud-runtime-recovery.js`).
 * Extracted from `cloud-runtime.js` to keep runtime orchestration cohesive and within
 * line and complexity budgets.
 */

const {
  captureExpectedSession,
  optionalFiniteTimestampMs,
  resolveTokenExpiresAtMs,
  resolveUserAvatarUrl,
} = require('./cloud-runtime-helpers');
const {
  assertReconnectAllowed,
  isRetryableNetworkError,
  isSecurityBlockedDeviceState,
} = require('./cloud-sync-coordinator');
const { createCloudError, errorMessageOf, isPlainObject } = require('./crypto-envelope');
const { DEVICE_STATES } = require('./device-store');

/**
 * Load persisted cloud session fail-closed after initializing device trust.
 * @param {{ ensureInitialized: () => void }} deviceTrust
 * @param {{ load: () => { status: string, session?: any } }} sessionStore
 * @param {(line: string) => void} log
 */
function loadInitialSessionFailClosed(deviceTrust, sessionStore, log) {
  try {
    deviceTrust.ensureInitialized();
  } catch (error) {
    log(`cloud trust initialization locked fail-closed: ${errorMessageOf(error)}`);
  }
  try {
    const loaded = sessionStore.load();
    return loaded.status === 'ok' && loaded.session ? loaded.session : null;
  } catch (error) {
    log(`cloud session load failed closed: ${errorMessageOf(error)}`);
    return null;
  }
}

/**
 * Normalize startup retry and OS resume throttle timings from runtime options.
 * @param {Record<string, any>} options
 */
function resolveRuntimeTimings(options) {
  const startupRetryBaseMs = Number.isFinite(options.startupRetryBaseMs) && Number(options.startupRetryBaseMs) > 0
    ? Number(options.startupRetryBaseMs)
    : 2_000;
  const startupRetryMaxMs = Number.isFinite(options.startupRetryMaxMs) && Number(options.startupRetryMaxMs) >= startupRetryBaseMs
    ? Number(options.startupRetryMaxMs)
    : 30_000;
  const resumeThrottleMs = Number.isFinite(options.resumeThrottleMs) && Number(options.resumeThrottleMs) >= 0
    ? Number(options.resumeThrottleMs)
    : 2_000;
  return { startupRetryBaseMs, startupRetryMaxMs, resumeThrottleMs };
}

/**
 * Build the normalized `CloudSessionRecord` payload to persist after sign-in completes.
 * @param {{
 *   serverOrigin: string,
 *   userId: string,
 *   user: Record<string, any> | null,
 *   accessToken: string,
 *   authPayload: Record<string, any>,
 *   activeSpaceId: string | null,
 *   accountHubSpaceId?: string | null,
 *   now: () => number,
 * }} params
 */
function buildSignedInSessionRecord({ serverOrigin, userId, user, accessToken, authPayload, activeSpaceId, accountHubSpaceId = null, now }) {
  return {
    serverOrigin,
    userId,
    email: typeof user?.email === 'string' ? user.email : null,
    username: typeof user?.username === 'string' ? user.username : null,
    displayName: typeof user?.displayName === 'string' ? user.displayName : null,
    avatarUrl: resolveUserAvatarUrl(serverOrigin, user?.avatarUrl) || '',
    hasPassword: typeof user?.hasPassword === 'boolean' ? user.hasPassword : null,
    profileUpdatedAtMs: optionalFiniteTimestampMs(user?.updatedAtMs),
    accessToken,
    refreshToken: typeof authPayload.refreshToken === 'string' ? authPayload.refreshToken : null,
    expiresAtMs: resolveTokenExpiresAtMs(authPayload, now),
    activeSpaceId,
    accountHubSpaceId: typeof accountHubSpaceId === 'string' && accountHubSpaceId.trim() ? accountHubSpaceId.trim() : null,
  };
}

/**
 * Determine whether background startup/resume retry should be scheduled for the current device/tunnel state.
 * @param {string | null} activeSpaceId
 * @param {Record<string, any>} devState
 * @param {{ tunnelState?: string }} tunnelSnap
 */
function shouldScheduleDeviceRetry(activeSpaceId, devState, tunnelSnap) {
  if (isSecurityBlockedDeviceState(devState)) return false;
  return !activeSpaceId
    || devState.state === DEVICE_STATES.UNPAIRED
    || Boolean(devState.needsTokenHeal)
    || tunnelSnap.tunnelState === 'disconnected';
}

/**
 * Determine whether `syncProfile()` should auto-connect the current device slot.
 * @param {Record<string, any>} devState
 * @param {{ tunnelState?: string }} tunnelSnap
 */
function needsDeviceAutoConnect(devState, tunnelSnap) {
  if (isSecurityBlockedDeviceState(devState)) return false;
  return devState.state === DEVICE_STATES.UNPAIRED
    || devState.state === DEVICE_STATES.SIGNED_OUT
    || devState.needsTokenHeal === true
    || (devState.state === DEVICE_STATES.ACTIVE && tunnelSnap.tunnelState === 'disconnected');
}

/**
 * Create the startup/sign-in retry, explicit reconnect, and OS resume recovery controller.
 * @param {{
 *   startupRetryBaseMs: number,
 *   startupRetryMaxMs: number,
 *   resumeThrottleMs: number,
 *   apiClient: { fetchCurrentUser: (origin: string, token: string) => Promise<any>, getServerInfo?: (origin: string) => Promise<any> },
 *   setServerInfo?: (info: Record<string, any> | null, expectedEpoch: number) => void,
 *   cloudProxy: { start: () => Promise<any> },
 *   tunnelClient: { getState: () => any, forceReconnect: () => boolean },
 *   syncCoordinator: { syncProfile: (opts?: { skipAutoEnsureDevice?: boolean }) => Promise<any> },
 *   refreshManager: { withFreshAuth: <T>(fn: (s: { serverOrigin: string, accessToken: string }) => Promise<T>) => Promise<T> },
 *   getActiveSession: () => import('./session-store').CloudSessionRecord | null,
 *   getActiveSpaceId: () => string | null,
 *   getAccountHubSpaceId?: () => string | null,
 *   getSpacesCount: () => number,
 *   getSessionEpoch: () => number,
 *   nextProfileSyncSeq: () => number,
 *   syncActiveUserProfile: (me: any, expectedSession: any, expectedProfileSeq: number) => boolean,
 *   getCurrentDeviceState: () => Record<string, any>,
 *   ensureDeviceConnected: () => Promise<void>,
 *   getState: () => any,
 *   emitStateChanged: () => void,
 *   now: () => number,
 *   log: (line: string) => void,
 * }} deps
 */
function createCloudRecoveryController(deps) {
  /** @type {ReturnType<typeof setTimeout> | null} */
  let startupRetryTimer = null;
  let lastResumeAtMs = -Infinity;

  /** @param {number} expectedEpoch */
  function isSameActiveEpoch(expectedEpoch) {
    return Boolean(deps.getActiveSession()) && expectedEpoch === deps.getSessionEpoch();
  }

  function clearStartupRetryTimer() {
    if (!startupRetryTimer) return;
    clearTimeout(startupRetryTimer);
    startupRetryTimer = null;
  }

  function resetRecoveryState() {
    clearStartupRetryTimer();
    lastResumeAtMs = -Infinity;
  }

  /** @param {number} expectedEpoch @param {boolean} shouldRetry */
  function maybeScheduleBackgroundRetry(expectedEpoch, shouldRetry) {
    if (!shouldRetry || !isSameActiveEpoch(expectedEpoch)) return;
    const dev = deps.getCurrentDeviceState();
    const tunnel = deps.tunnelClient.getState();
    if (shouldScheduleDeviceRetry(deps.getActiveSpaceId(), dev, tunnel)) {
      scheduleStartupConnectRetry(expectedEpoch, 0);
    }
  }

  /** @param {number} expectedEpoch @param {number} attempt */
  async function runStartupRetryAttempt(expectedEpoch, attempt) {
    try {
      if (!deps.getActiveSpaceId() || deps.getSpacesCount() === 0) {
        await deps.syncCoordinator.syncProfile({ skipAutoEnsureDevice: true });
      }
      if (!isSameActiveEpoch(expectedEpoch)) return;
      if (!deps.getActiveSpaceId()) {
        scheduleStartupConnectRetry(expectedEpoch, attempt + 1);
        return;
      }
      if (isSecurityBlockedDeviceState(deps.getCurrentDeviceState())) return;
      await deps.ensureDeviceConnected();
      if (isSameActiveEpoch(expectedEpoch)) {
        deps.emitStateChanged();
      }
    } catch (error) {
      deps.log(`cloud startup background retry #${attempt + 1} deferred: ${errorMessageOf(error)}`);
      if (isRetryableNetworkError(error) && isSameActiveEpoch(expectedEpoch)) {
        scheduleStartupConnectRetry(expectedEpoch, attempt + 1);
      }
    }
  }

  /**
   * Schedule sessionEpoch-bound exponential backoff retry when startup or sync encounters
   * transient network/5xx failures before device registration/tunnel connection completes.
   * @param {number} expectedEpoch
   * @param {number} [attempt]
   */
  function scheduleStartupConnectRetry(expectedEpoch, attempt = 0) {
    clearStartupRetryTimer();
    if (!isSameActiveEpoch(expectedEpoch)) return;
    const delayMs = Math.min(deps.startupRetryMaxMs, deps.startupRetryBaseMs * (2 ** Math.min(6, attempt)));
    startupRetryTimer = setTimeout(() => {
      startupRetryTimer = null;
      if (!isSameActiveEpoch(expectedEpoch)) return;
      void runStartupRetryAttempt(expectedEpoch, attempt);
    }, delayMs);
    if (typeof startupRetryTimer.unref === 'function') startupRetryTimer.unref();
  }

  /**
   * Connect device immediately after sign-in, deferring to background retry on transient errors.
   * @param {number} signedInEpoch
   */
  async function connectDeviceAfterSignIn(signedInEpoch) {
    try {
      await deps.ensureDeviceConnected();
    } catch (error) {
      deps.log(`cloud device registration deferred: ${errorMessageOf(error)}`);
      if (isRetryableNetworkError(error) && isSameActiveEpoch(signedInEpoch)) {
        scheduleStartupConnectRetry(signedInEpoch, 0);
      }
    }
  }

  /** @param {any} expectedSession @param {number} profileSeq */
  async function tryFetchStartupProfile(expectedSession, profileSeq) {
    try {
      const me = await deps.refreshManager.withFreshAuth(({ serverOrigin, accessToken }) => deps.apiClient.fetchCurrentUser(serverOrigin, accessToken));
      deps.syncActiveUserProfile(me, expectedSession, profileSeq);
      return false;
    } catch (error) {
      deps.log(`cloud startup session validation skipped: ${errorMessageOf(error)}`);
      return isRetryableNetworkError(error);
    }
  }

  async function tryConnectStartupDevice() {
    try {
      await deps.ensureDeviceConnected();
      return false;
    } catch (error) {
      deps.log(`cloud startup device connect deferred: ${errorMessageOf(error)}`);
      return isRetryableNetworkError(error);
    }
  }

  /** @param {number} startupEpoch */
  async function tryFetchStartupServerInfo(startupEpoch) {
    const active = deps.getActiveSession();
    if (!active || typeof deps.apiClient.getServerInfo !== 'function' || typeof deps.setServerInfo !== 'function') return;
    try {
      const info = await deps.apiClient.getServerInfo(active.serverOrigin);
      if (isSameActiveEpoch(startupEpoch)) {
        deps.setServerInfo(info, startupEpoch);
      }
    } catch {
      // Non-fatal: server-info capabilities remain best-effort on cold start.
    }
  }

  /**
   * Validate loaded startup session, connect device tunnel, and arm background retry if needed.
   * @param {number} startupEpoch
   */
  async function recoverStartupSession(startupEpoch) {
    const startupCaptured = captureExpectedSession(deps.getActiveSession(), startupEpoch);
    const startupProfileSeq = deps.nextProfileSyncSeq();
    const [, profileRetry] = await Promise.all([
      tryFetchStartupServerInfo(startupEpoch),
      tryFetchStartupProfile(startupCaptured, startupProfileSeq),
    ]);
    let shouldScheduleRetry = profileRetry;
    if (isSameActiveEpoch(startupEpoch)) {
      const deviceRetry = await tryConnectStartupDevice();
      if (deviceRetry) shouldScheduleRetry = true;
    }
    maybeScheduleBackgroundRetry(startupEpoch, shouldScheduleRetry);
  }

  /**
   * Called after `syncProfile()` succeeds to auto-connect unpaired devices or active devices
   * whose tunnel has not started yet, without touching already-running tunnels or blocked states.
   * @param {number} expectedEpoch
   * @returns {Promise<boolean>}
   */
  async function ensureDeviceConnectedIfNeeded(expectedEpoch) {
    if (!isSameActiveEpoch(expectedEpoch) || !deps.getActiveSpaceId()) return false;
    const dev = deps.getCurrentDeviceState();
    if (!needsDeviceAutoConnect(dev, deps.tunnelClient.getState())) return false;
    try {
      await deps.ensureDeviceConnected();
      if (!isSameActiveEpoch(expectedEpoch)) return false;
      clearStartupRetryTimer();
      deps.emitStateChanged();
      return true;
    } catch (error) {
      deps.log(`cloud sync device connect deferred: ${errorMessageOf(error)}`);
      if (isRetryableNetworkError(error) && isSameActiveEpoch(expectedEpoch)) {
        scheduleStartupConnectRetry(expectedEpoch, 0);
      }
      return false;
    }
  }

  /** @param {number} expectedEpoch */
  async function syncProfileForReconnect(expectedEpoch) {
    try {
      await deps.syncCoordinator.syncProfile({ skipAutoEnsureDevice: true });
    } catch (error) {
      if (!isSameActiveEpoch(expectedEpoch)) throw error;
      const curDev = deps.getCurrentDeviceState();
      if (isRetryableNetworkError(error) && deps.getActiveSpaceId() && curDev.state === DEVICE_STATES.ACTIVE) {
        deps.log(`cloud reconnect profile sync skipped on active device: ${errorMessageOf(error)}`);
        return;
      }
      if (isRetryableNetworkError(error)) {
        scheduleStartupConnectRetry(expectedEpoch, 0);
      }
      throw error;
    }
  }

  /**
   * Explicitly reconnect the cloud tunnel and sync profile when signed in and not
   * in a security-gated hold state (`tombstone`, `foreign`, `stopped`, or non-healable `broken`/`orphaned`).
   * @param {{ spaceId?: string }} [payload]
   */
  async function reconnect(payload = {}) {
    if (payload !== undefined && payload !== null && !isPlainObject(payload)) {
      throw createCloudError('VALIDATION_ERROR', 'reconnect payload must be an object');
    }
    if (!deps.getActiveSession()) {
      throw createCloudError('CLOUD_NOT_SIGNED_IN', 'Must sign in before reconnecting cloud device');
    }
    if (deps.getActiveSpaceId()) {
      assertReconnectAllowed(deps.getCurrentDeviceState());
    }
    const expectedEpoch = deps.getSessionEpoch();
    clearStartupRetryTimer();
    await deps.cloudProxy.start();
    await syncProfileForReconnect(expectedEpoch);

    if (!isSameActiveEpoch(expectedEpoch)) {
      throw createCloudError('CLOUD_SESSION_CHANGED', 'Cloud session changed during reconnect');
    }
    const devState = deps.getCurrentDeviceState();
    if (deps.getActiveSpaceId()) {
      assertReconnectAllowed(devState);
    }

    if (devState.state === DEVICE_STATES.ACTIVE) {
      if (!deps.tunnelClient.forceReconnect()) {
        await deps.ensureDeviceConnected();
      } else {
        const hubSpaceId = typeof deps.getAccountHubSpaceId === 'function' ? deps.getAccountHubSpaceId() : null;
        if (hubSpaceId && hubSpaceId !== deps.getActiveSpaceId()) {
          await deps.ensureDeviceConnected().catch(() => undefined);
        }
      }
    } else if (deps.getActiveSpaceId() || deps.getAccountHubSpaceId?.()) {
      await deps.ensureDeviceConnected();
    }

    deps.emitStateChanged();
    return deps.getState();
  }

  async function tryRecoverDeviceOnResume() {
    const activeSpaceId = deps.getActiveSpaceId();
    const hubSpaceId = typeof deps.getAccountHubSpaceId === 'function' ? deps.getAccountHubSpaceId() : null;
    if (!activeSpaceId && !hubSpaceId) return false;
    const currentDev = deps.getCurrentDeviceState();
    if (activeSpaceId && isSecurityBlockedDeviceState(currentDev)) return false;
    const reconnected = deps.tunnelClient.forceReconnect();
    if (currentDev.state === DEVICE_STATES.ACTIVE && reconnected && (!hubSpaceId || hubSpaceId === activeSpaceId)) {
      return false;
    }
    try {
      await deps.ensureDeviceConnected();
      return false;
    } catch (error) {
      deps.log(`cloud resume device connect deferred: ${errorMessageOf(error)}`);
      return isRetryableNetworkError(error);
    }
  }

  /** @param {number} expectedEpoch */
  async function trySyncProfileOnResume(expectedEpoch) {
    if (!isSameActiveEpoch(expectedEpoch)) return false;
    try {
      await deps.syncCoordinator.syncProfile();
      return false;
    } catch (error) {
      deps.log(`cloud resume profile sync skipped: ${errorMessageOf(error)}`);
      return isRetryableNetworkError(error);
    }
  }

  /**
   * Handle OS power resume / screen unlock events with throttling so half-open TCP
   * sockets are immediately replaced and expired access tokens are silently refreshed.
   */
  async function handleSystemResume() {
    if (!deps.getActiveSession()) {
      return { handled: false, reason: 'not-signed-in' };
    }
    const ts = deps.now();
    if (ts - lastResumeAtMs < deps.resumeThrottleMs) {
      return { handled: false, throttled: true };
    }
    lastResumeAtMs = ts;

    if (deps.getActiveSpaceId()) {
      const devState = deps.getCurrentDeviceState();
      if (isSecurityBlockedDeviceState(devState)) {
        return { handled: false, reason: devState.state };
      }
    }

    const expectedEpoch = deps.getSessionEpoch();
    clearStartupRetryTimer();
    await deps.cloudProxy.start().catch((error) => {
      deps.log(`cloud proxy start on resume failed: ${errorMessageOf(error)}`);
    });
    if (!isSameActiveEpoch(expectedEpoch)) {
      return { handled: false, reason: 'session-changed' };
    }

    const deviceNeedsRetry = await tryRecoverDeviceOnResume();
    const profileNeedsRetry = await trySyncProfileOnResume(expectedEpoch);
    maybeScheduleBackgroundRetry(expectedEpoch, deviceNeedsRetry || profileNeedsRetry);
    return { handled: true, state: deps.getState() };
  }

  return {
    clearStartupRetryTimer,
    resetRecoveryState,
    connectDeviceAfterSignIn,
    recoverStartupSession,
    ensureDeviceConnectedIfNeeded,
    reconnect,
    handleSystemResume,
  };
}

module.exports = {
  loadInitialSessionFailClosed,
  resolveRuntimeTimings,
  buildSignedInSessionRecord,
  createCloudRecoveryController,
};
