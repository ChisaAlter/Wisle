'use strict';

/**
 * Cloud profile/subscription sync & tunnel push coordinator (`cloud-sync-coordinator.js`).
 * Keeps `cloud-runtime.js` modular and within line/complexity budgets while centralizing
 * debounced profile/subscription sync, tunnel push ingestion, and token-refresh persistence.
 */

const os = require('node:os');
const {
  TUNNEL_CAPABILITIES,
  captureExpectedSession,
  computeNextUserProfile,
  matchesExpectedSession,
  optionalFiniteTimestampMs,
  resolveTokenExpiresAtMs,
} = require('./cloud-runtime-helpers');
const { createCloudError, errorCodeOf, errorMessageOf, isPlainObject, normalizeNonEmptyId } = require('./crypto-envelope');
const { DEVICE_STATES } = require('./device-store');

const RETRYABLE_NETWORK_ERROR_CODES = new Set([
  'SERVER_UNREACHABLE',
  'BAD_GATEWAY',
  'SERVICE_UNAVAILABLE',
  'GATEWAY_TIMEOUT',
  'ETIMEDOUT',
  'ECONNREFUSED',
  'ECONNRESET',
  'ENOTFOUND',
  'EAI_AGAIN',
  'TIMEOUT',
]);

/**
 * Determine whether an API/transport error is a transient network or 5xx error eligible
 * for sessionEpoch-bound background retry.
 * @param {unknown} error
 * @returns {boolean}
 */
function isRetryableNetworkError(error) {
  if (!error || typeof error !== 'object') return false;
  const code = errorCodeOf(error);
  if (RETRYABLE_NETWORK_ERROR_CODES.has(code)) return true;
  const status = typeof /** @type {any} */ (error).status === 'number'
    ? Number(/** @type {any} */ (error).status)
    : 0;
  return status >= 500 || status === 408 || status === 429;
}

/**
 * Return true if the evaluated device state is a security-gated hold state that must
 * require explicit user confirmation or client upgrade before reconnecting.
 * @param {Record<string, any> | null | undefined} deviceState
 * @returns {boolean}
 */
function isSecurityBlockedDeviceState(deviceState) {
  if (!deviceState || typeof deviceState !== 'object') return false;
  const state = deviceState.state;
  if (
    state === DEVICE_STATES.TOMBSTONE
    || state === DEVICE_STATES.FOREIGN
    || state === DEVICE_STATES.STOPPED
  ) {
    return true;
  }
  if ((state === DEVICE_STATES.BROKEN || state === DEVICE_STATES.ORPHANED) && !deviceState.needsTokenHeal) {
    return true;
  }
  return false;
}

/**
 * Enforce security confirmation gates for `reconnect()`: never silently bypass
 * `tombstone`, `foreign`, `stopped`, or non-healable `broken`/`orphaned` states.
 * @param {Record<string, any> | null | undefined} deviceState
 */
function assertReconnectAllowed(deviceState) {
  if (!isSecurityBlockedDeviceState(deviceState)) return;
  const state = deviceState?.state;
  const reason = typeof deviceState?.reason === 'string' ? deviceState.reason : '';
  if (state === DEVICE_STATES.TOMBSTONE) {
    throw createCloudError('DEVICE_TOMBSTONED', 'Device is tombstoned; explicit re-pair confirmation required');
  }
  if (state === DEVICE_STATES.FOREIGN) {
    throw createCloudError('DEVICE_FOREIGN', 'Device belongs to another account; explicit replacement confirmation required');
  }
  if (state === DEVICE_STATES.STOPPED) {
    throw createCloudError('INVALID_TRANSITION', 'Device is paused pending a client update');
  }
  if (reason === 'corrupt-store') {
    throw createCloudError('CORRUPT_STORE', 'Device credential store is corrupted; explicit repair confirmation required');
  }
  if (reason === 'keychain-unavailable') {
    throw createCloudError('KEYCHAIN_UNAVAILABLE', 'OS keychain encryption is unavailable; explicit recovery required');
  }
  throw createCloudError(
    'CONFIRMATION_REQUIRED',
    `Device state "${String(state || 'blocked')}" (${reason || 'blocked'}) requires explicit repair confirmation`,
  );
}

/**
 * Create the runtime profile/subscription sync and refresh-persistence coordinator.
 * @param {{
 *   apiClient: { fetchCurrentUser: (origin: string, token: string) => Promise<any> },
 *   sessionStore: { save: (session: any) => any, clear: () => any },
 *   deviceStore: { markAllSignedOut: () => any },
 *   getActiveSession: () => import('./session-store').CloudSessionRecord | null,
 *   setActiveSession: (next: import('./session-store').CloudSessionRecord | null) => void,
 *   setActiveSpaceId: (spaceId: string) => void,
 *   getActiveSpaceId: () => string | null,
 *   getSessionEpoch: () => number,
 *   bumpSessionEpoch: () => number,
 *   nextProfileSyncSeq: () => number,
 *   syncActiveUserProfile: (me: any, expectedSession: any, expectedProfileSeq: number) => boolean,
 *   captureExpectedSession: (session: any, epoch: number) => any,
 *   getState: () => any,
 *   emitStateChanged: () => void,
 *   markSessionExpired: (reason: string) => void,
 *   bumpSubscriptionSyncVersion: () => void,
 *   clearRuntimeCaches: () => void,
 *   stopNetworkOnExpiry: () => Promise<void>,
 *   runInAuthEpochFence?: <T>(fn: () => Promise<T> | T) => Promise<T>,
 *   ensureDeviceConnectedIfNeeded?: (expectedEpoch: number) => Promise<boolean | void>,
 *   withFreshAuth: () => <T>(fn: (s: { serverOrigin: string, accessToken: string }) => Promise<T>) => Promise<T>,
 *   now: () => number,
 *   log: (line: string) => void,
 * }} deps
 */
function createCloudSyncCoordinator(deps) {
  /** @type {{ epoch: number, promise: Promise<{ ok: true, signedIn: boolean, changed: boolean, state: any }> } | null} */
  let inFlightProfileSync = null;
  let spaceSelection = 0;
  /** @type {ReturnType<typeof setTimeout> | null} */
  let profileSyncDebounceTimer = null;
  /** @type {ReturnType<typeof setTimeout> | null} */
  let subscriptionSyncDebounceTimer = null;

  function clearDebounceTimers() {
    if (profileSyncDebounceTimer) {
      clearTimeout(profileSyncDebounceTimer);
      profileSyncDebounceTimer = null;
    }
    if (subscriptionSyncDebounceTimer) {
      clearTimeout(subscriptionSyncDebounceTimer);
      subscriptionSyncDebounceTimer = null;
    }
  }

  /** A plain profile refresh must not undo an explicit choice of Space.
   * @param {string} spaceId @param {number} epoch @param {number} selection
   */
  function selectSpace(spaceId, epoch, selection) {
    const session = deps.getActiveSession();
    if (!session || epoch !== deps.getSessionEpoch() || selection !== spaceSelection) {
      throw createCloudError('CLOUD_SESSION_CHANGED', 'Cloud session changed while switching spaces');
    }
    const current = deps.getState();
    if (!current.spaces.some((/** @type {any} */ space) => space.id === spaceId)) {
      throw createCloudError('SPACE_NOT_FOUND', 'The selected space is no longer available');
    }
    if (spaceId === current.activeSpaceId) return false;
    const saved = deps.sessionStore.save({ ...session, activeSpaceId: spaceId });
    deps.setActiveSession(saved);
    deps.setActiveSpaceId(spaceId);
    deps.emitStateChanged();
    return true;
  }

  /**
   * Explicitly sync current user's profile and spaces via `/api/v1/auth/me`
   * with single-flight coalescing per `sessionEpoch` and automatic token refresh.
   * When profile sync succeeds with a valid session/space and the device is `unpaired`
   * or `active` without a running tunnel, automatically calls `ensureDeviceConnectedIfNeeded`.
   * @param {{ skipAutoEnsureDevice?: boolean, spaceId?: string }} [opts]
   */
  async function syncProfile(opts = {}) {
    const spaceId = opts?.spaceId === undefined ? '' : normalizeNonEmptyId(opts.spaceId, 'spaceId', 256);
    const selection = spaceId ? ++spaceSelection : 0;
    const active = deps.getActiveSession();
    if (!active) {
      if (spaceId) throw createCloudError('CLOUD_NOT_SIGNED_IN', 'Sign in to switch spaces');
      return { ok: true, signedIn: false, changed: false, state: deps.getState() };
    }
    const curEpoch = deps.getSessionEpoch();
    /** @type {Promise<{ ok: true, signedIn: boolean, changed: boolean, state: any }>} */
    let promise;
    if (inFlightProfileSync && inFlightProfileSync.epoch === curEpoch) {
      promise = inFlightProfileSync.promise;
    } else {
      const captured = deps.captureExpectedSession(active, curEpoch);
      const reqProfileSeq = deps.nextProfileSyncSeq();
      const runAuth = deps.withFreshAuth();
      promise = (async () => {
        const me = await runAuth(({ serverOrigin, accessToken }) => deps.apiClient.fetchCurrentUser(serverOrigin, accessToken));
        const changed = Boolean(me && deps.syncActiveUserProfile(me, captured, reqProfileSeq));
        if (changed) {
          deps.emitStateChanged();
        }
        return {
          ok: /** @type {const} */ (true),
          signedIn: Boolean(deps.getActiveSession()),
          changed,
          state: deps.getState(),
        };
      })().finally(() => {
        if (inFlightProfileSync && inFlightProfileSync.promise === promise) {
          inFlightProfileSync = null;
        }
      });
      inFlightProfileSync = { epoch: curEpoch, promise };
    }

    let result = await promise;
    if (spaceId && selectSpace(spaceId, curEpoch, selection)) {
      result = { ...result, changed: true, state: deps.getState() };
    }
    if (
      !opts?.skipAutoEnsureDevice
      && result.signedIn
      && deps.getSessionEpoch() === curEpoch
      && typeof deps.ensureDeviceConnectedIfNeeded === 'function'
    ) {
      const ensured = await deps.ensureDeviceConnectedIfNeeded(curEpoch);
      if (ensured) {
        return { ...result, state: deps.getState() };
      }
    }
    return result;
  }

  /** @param {number} [delayMs] */
  function scheduleDebouncedProfileSync(delayMs = 200) {
    if (!deps.getActiveSession()) return;
    if (profileSyncDebounceTimer) clearTimeout(profileSyncDebounceTimer);
    const expectedEpoch = deps.getSessionEpoch();
    profileSyncDebounceTimer = setTimeout(() => {
      profileSyncDebounceTimer = null;
      if (expectedEpoch !== deps.getSessionEpoch() || !deps.getActiveSession()) return;
      void syncProfile().catch((err) => {
        deps.log(`debounced cloud profile sync skipped: ${errorMessageOf(err)}`);
      });
    }, delayMs);
    if (typeof profileSyncDebounceTimer.unref === 'function') profileSyncDebounceTimer.unref();
  }

  /** @param {number} [delayMs] */
  function scheduleDebouncedSubscriptionSync(delayMs = 250) {
    if (!deps.getActiveSession()) return;
    if (subscriptionSyncDebounceTimer) clearTimeout(subscriptionSyncDebounceTimer);
    const expectedEpoch = deps.getSessionEpoch();
    subscriptionSyncDebounceTimer = setTimeout(() => {
      subscriptionSyncDebounceTimer = null;
      if (expectedEpoch !== deps.getSessionEpoch() || !deps.getActiveSession()) return;
      void syncProfile()
        .catch((err) => {
          deps.log(`debounced cloud subscription profile sync skipped: ${errorMessageOf(err)}`);
        })
        .finally(() => {
          if (expectedEpoch !== deps.getSessionEpoch() || !deps.getActiveSession()) return;
          deps.bumpSubscriptionSyncVersion();
          deps.emitStateChanged();
        });
    }, delayMs);
    if (typeof subscriptionSyncDebounceTimer.unref === 'function') subscriptionSyncDebounceTimer.unref();
  }

  /**
   * Atomically persist rotated tokens + optional refreshed user profile without emitting
   * state changes during silent renewal when profile fields did not change.
   * @param {number} expectedEpoch
   * @param {Record<string, any>} tokens
   */
  function applyRefreshedTokens(expectedEpoch, tokens) {
    const active = deps.getActiveSession();
    if (expectedEpoch !== deps.getSessionEpoch() || !active) return null;
    const nextAccessToken = normalizeNonEmptyId(tokens?.accessToken, 'accessToken', 16_384);
    const nextRefreshToken = typeof tokens?.refreshToken === 'string' && tokens.refreshToken.trim()
      ? tokens.refreshToken.trim()
      : active.refreshToken;
    const nextExpiresAtMs = resolveTokenExpiresAtMs(tokens || {}, deps.now) ?? active.expiresAtMs;
    const baseNext = {
      ...active,
      accessToken: nextAccessToken,
      refreshToken: nextRefreshToken,
      expiresAtMs: nextExpiresAtMs,
    };
    const profile = isPlainObject(tokens?.user)
      ? computeNextUserProfile(baseNext, tokens.user, deps.getActiveSpaceId())
      : { changed: false, nextSession: baseNext };
    const saved = deps.sessionStore.save(profile.nextSession);
    deps.setActiveSession(saved);
    if (profile.changed) {
      deps.emitStateChanged();
    }
    return saved;
  }

  /**
   * Handle terminal refresh-token rejection (HTTP 400/401) by clearing local session
   * and stopping proxy/tunnel so UI exits fake-online zombie state.
   * @param {number} expectedEpoch
   * @param {unknown} error
   */
  async function handleSessionExpired(expectedEpoch, error) {
    const runFenced = typeof deps.runInAuthEpochFence === 'function'
      ? deps.runInAuthEpochFence
      : (/** @type {() => any} */ fn) => Promise.resolve(fn());
    const didExpire = await runFenced(() => {
      if (expectedEpoch !== deps.getSessionEpoch() || !deps.getActiveSession()) return false;
      clearDebounceTimers();
      deps.bumpSessionEpoch();
      deps.nextProfileSyncSeq();
      deps.markSessionExpired(errorCodeOf(error) || 'AUTH_SESSION_EXPIRED');
      deps.clearRuntimeCaches();
      try {
        deps.sessionStore.clear();
      } catch (clearErr) {
        deps.log(`cloud session clear after expiry failed: ${errorMessageOf(clearErr)}`);
      }
      deps.deviceStore.markAllSignedOut();
      deps.setActiveSession(null);
      return true;
    });
    if (!didExpire) return;
    deps.emitStateChanged();
    await deps.stopNetworkOnExpiry();
    deps.emitStateChanged();
  }

  /** @param {Record<string, any>} frame @param {{ isReconnect?: boolean }} [meta] */
  function handleTunnelHelloAck(frame, meta) {
    const active = deps.getActiveSession();
    if (!active) return;
    const remoteUpdatedAt = optionalFiniteTimestampMs(frame?.userProfileUpdatedAtMs);
    if (remoteUpdatedAt !== null) {
      const localUpdatedAt = optionalFiniteTimestampMs(active.profileUpdatedAtMs);
      if (localUpdatedAt === null || remoteUpdatedAt > localUpdatedAt) {
        scheduleDebouncedProfileSync(100);
      }
      return;
    }
    if (meta?.isReconnect) {
      scheduleDebouncedProfileSync(200);
    }
  }

  /** @param {Record<string, any>} frame */
  function handleAccountProfileUpdated(frame) {
    const active = deps.getActiveSession();
    if (!active) return;
    if (typeof frame?.userId === 'string' && frame.userId.trim() && frame.userId.trim() !== active.userId) {
      return;
    }
    if (isPlainObject(frame?.user)) {
      const userPayload = frame.updatedAtMs !== undefined && !Object.prototype.hasOwnProperty.call(frame.user, 'updatedAtMs')
        ? { ...frame.user, updatedAtMs: frame.updatedAtMs }
        : frame.user;
      const profile = computeNextUserProfile(active, userPayload, deps.getActiveSpaceId());
      if (profile.changed) {
        deps.setActiveSession(deps.sessionStore.save(profile.nextSession));
        deps.emitStateChanged();
      }
      return;
    }
    scheduleDebouncedProfileSync(100);
  }

  /** @param {Record<string, any>} frame */
  function handleAccountSubscriptionUpdated(frame) {
    const active = deps.getActiveSession();
    if (!active) return;
    if (typeof frame?.userId === 'string' && frame.userId.trim() && frame.userId.trim() !== active.userId) {
      return;
    }
    scheduleDebouncedSubscriptionSync(150);
  }

  return {
    clearDebounceTimers,
    syncProfile,
    applyRefreshedTokens,
    handleSessionExpired,
    handleTunnelHelloAck,
    handleAccountProfileUpdated,
    handleAccountSubscriptionUpdated,
  };
}

/**
 * Device registration, pairing reconciliation, listing, and revocation operations
 * extracted from `cloud-runtime.js` to keep runtime orchestration concise.
 * @param {{
 *   apiClient: any,
 *   deviceStore: any,
 *   tunnelPool?: {
 *     connectPartition: (target: any) => Promise<any>,
 *     disconnectMatching: (filter: any, opts?: any) => Promise<any>,
 *     stop: (opts?: any) => Promise<any>,
 *   },
 *   tunnelClient?: any,
 *   clientVersion: string,
 *   getActiveSession: () => import('./session-store').CloudSessionRecord | null,
 *   getActiveSpaceId: () => string | null,
 *   setActiveSpaceId: (spaceId: string | null) => void,
 *   getServerOrigin: () => string,
 *   getServerInfo: () => Record<string, any> | null,
 *   getSessionEpoch: () => number,
 *   nextProfileSyncSeq: () => number,
 *   syncActiveUserProfile: (me: any, expected: any, seq: number) => boolean,
 *   getCurrentDeviceState: () => Record<string, any>,
 *   getState: () => any,
 *   emitStateChanged: () => void,
 *   withFreshAuth: <T>(fn: (s: { serverOrigin: string, accessToken: string }) => Promise<T>) => Promise<T>,
 * }} deps
 */
function createCloudDeviceOps(deps) {
  /** @type {{ epoch: number, spaceId: string, promise: Promise<void> } | null} */
  let inFlightEnsure = null;

  /** @param {string} spaceId @param {string} [deviceId] */
  async function registerRemoteDevice(spaceId, deviceId) {
    const reg = await deps.withFreshAuth(({ serverOrigin, accessToken }) => deps.apiClient.registerDevice(serverOrigin, accessToken, {
      deviceId,
      spaceId,
      name: os.hostname() || 'wisle-desktop',
      platform: process.platform,
      arch: process.arch,
      clientVersion: deps.clientVersion,
      capabilities: [...TUNNEL_CAPABILITIES],
    }));
    return {
      deviceId: reg.deviceId,
      deviceSecret: reg.deviceSecret,
      serverId: reg.serverId || deps.getServerInfo()?.serverId,
    };
  }

  /** @param {{ state: string, needsTokenHeal?: boolean }} reconciled */
  function isBlockedDeviceReconcile(reconciled) {
    if (
      reconciled.state === DEVICE_STATES.TOMBSTONE
      || reconciled.state === DEVICE_STATES.FOREIGN
      || reconciled.state === DEVICE_STATES.STOPPED
    ) {
      return true;
    }
    return (reconciled.state === DEVICE_STATES.BROKEN || reconciled.state === DEVICE_STATES.ORPHANED) && !reconciled.needsTokenHeal;
  }

  /** @param {{ serverOrigin?: string, subject?: string, spaceId?: string, deviceId?: string }} filter */
  async function disconnectTunnelPartition(filter) {
    if (deps.tunnelPool) {
      await deps.tunnelPool.disconnectMatching(filter, { keepDispatcher: true });
      return;
    }
    if (deps.tunnelClient) {
      await deps.tunnelClient.stop({ keepDispatcher: true });
    }
  }

  /** @param {{ spaceId?: string }} [opts] */
  async function ensureDeviceConnected(opts = {}) {
    const active = deps.getActiveSession();
    const spaceId = typeof opts?.spaceId === 'string' && opts.spaceId.trim()
      ? opts.spaceId.trim()
      : deps.getActiveSpaceId();
    if (!active || !spaceId) return;
    const expectedEpoch = deps.getSessionEpoch();
    if (inFlightEnsure && inFlightEnsure.epoch === expectedEpoch && inFlightEnsure.spaceId === spaceId) {
      return await inFlightEnsure.promise;
    }

    const run = (async () => {
      const serverOrigin = active.serverOrigin;
      const userId = active.userId;
      const reconciled = deps.deviceStore.reconcileSession({
        serverOrigin,
        spaceId,
        userId,
        clientVersion: deps.clientVersion,
      });

      if (isBlockedDeviceReconcile(reconciled)) {
        await disconnectTunnelPartition({ serverOrigin, subject: userId, spaceId });
        return;
      }

      const registerFn = (/** @type {{ spaceId: string, deviceId?: string }} */ params) =>
        registerRemoteDevice(params.spaceId, params.deviceId);

      if (reconciled.needsTokenHeal) {
        await deps.deviceStore.healMissingToken({
          serverOrigin,
          spaceId,
          userId,
          serverId: deps.getServerInfo()?.serverId || undefined,
          clientVersion: deps.clientVersion,
          registerDevice: registerFn,
        });
      } else if (reconciled.state === DEVICE_STATES.UNPAIRED) {
        const deviceId = reconciled.deviceId || deps.deviceStore.getOrCreateDeviceId({ serverOrigin, spaceId }).deviceId;
        const reg = await registerFn({ spaceId, deviceId });
        if (deps.getSessionEpoch() !== expectedEpoch || !deps.getActiveSession()) return;
        deps.deviceStore.savePairing({
          serverOrigin,
          spaceId,
          userId,
          serverId: reg.serverId,
          deviceId: reg.deviceId,
          deviceSecret: reg.deviceSecret,
        });
      }

      if (deps.getSessionEpoch() !== expectedEpoch || !deps.getActiveSession()) return;

      const latest = deps.deviceStore.getDeviceState({
        serverOrigin,
        spaceId,
        currentUserId: userId,
        clientVersion: deps.clientVersion,
      });
      if (latest.state === DEVICE_STATES.ACTIVE && latest.deviceId && latest.deviceSecret) {
        const target = {
          serverOrigin,
          subject: userId,
          spaceId,
          deviceId: latest.deviceId,
          deviceSecret: latest.deviceSecret,
          clientVersion: deps.clientVersion,
        };
        if (deps.tunnelPool) {
          await deps.tunnelPool.connectPartition(target);
        } else if (deps.tunnelClient) {
          await deps.tunnelClient.connect(target);
        }
      }
    })().finally(() => {
      if (inFlightEnsure && inFlightEnsure.promise === run) {
        inFlightEnsure = null;
      }
    });

    inFlightEnsure = { epoch: expectedEpoch, spaceId, promise: run };
    return await run;
  }

  /** @param {{ spaceId: string, action: 'replace' | 'cancel' }} payload */
  async function confirmForeignDevice(payload) {
    if (!isPlainObject(payload) || (payload.action !== 'replace' && payload.action !== 'cancel')) {
      throw createCloudError('VALIDATION_ERROR', "action must be 'replace' or 'cancel'");
    }
    const active = deps.getActiveSession();
    if (!active) {
      throw createCloudError('CLOUD_NOT_SIGNED_IN', 'Must sign in before confirming foreign device');
    }
    const spaceId = normalizeNonEmptyId(payload.spaceId, 'spaceId', 256);
    if (payload.action === 'cancel') {
      await disconnectTunnelPartition({ serverOrigin: active.serverOrigin, subject: active.userId, spaceId });
      deps.emitStateChanged();
      return deps.getState();
    }

    await deps.deviceStore.confirmReplaceForeign({
      serverOrigin: active.serverOrigin,
      spaceId,
      newUserId: active.userId,
      confirmed: true,
      registerDevice: (/** @type {{ spaceId: string, deviceId?: string }} */ params) =>
        registerRemoteDevice(params.spaceId, params.deviceId),
    });
    deps.setActiveSpaceId(spaceId);
    await ensureDeviceConnected();
    deps.emitStateChanged();
    return deps.getState();
  }

  /** @param {{ spaceId?: string, confirmed?: boolean }} [payload] */
  async function repairDevice(payload = {}) {
    if (!isPlainObject(payload) || payload.confirmed !== true) {
      throw createCloudError('CONFIRMATION_REQUIRED', 'Repairing local device credentials requires explicit confirmation');
    }
    const active = deps.getActiveSession();
    if (!active) {
      throw createCloudError('CLOUD_NOT_SIGNED_IN', 'Must sign in before repairing device credentials');
    }
    const spaceId = normalizeNonEmptyId(payload.spaceId || deps.getActiveSpaceId(), 'spaceId', 256);
    const current = deps.deviceStore.getDeviceState({
      serverOrigin: active.serverOrigin,
      spaceId,
      currentUserId: active.userId,
      clientVersion: deps.clientVersion,
    });
    const registerFn = (/** @type {{ spaceId: string, deviceId?: string }} */ params) =>
      registerRemoteDevice(params.spaceId, params.deviceId);

    if (current.state === DEVICE_STATES.TOMBSTONE) {
      await deps.deviceStore.rePairAfterTombstone({
        serverOrigin: active.serverOrigin,
        spaceId,
        userId: active.userId,
        confirmed: true,
        registerDevice: registerFn,
      });
    } else if (current.state === DEVICE_STATES.BROKEN || current.state === DEVICE_STATES.ORPHANED) {
      await deps.deviceStore.repairDeviceSlot({
        serverOrigin: active.serverOrigin,
        spaceId,
        userId: active.userId,
        confirmed: true,
        allowCorruptReset: current.reason === 'corrupt-store',
        registerDevice: registerFn,
      });
    } else if (current.state === DEVICE_STATES.FOREIGN) {
      throw createCloudError('DEVICE_FOREIGN', 'Device belongs to another account; use confirmForeignDevice instead');
    } else if (current.state === DEVICE_STATES.STOPPED) {
      throw createCloudError('INVALID_TRANSITION', 'Device is paused pending a client update');
    }

    deps.setActiveSpaceId(spaceId);
    await ensureDeviceConnected();
    deps.emitStateChanged();
    return deps.getState();
  }

  /** @param {{ spaceId?: string }} [opts] */
  async function listDevices(opts = {}) {
    const active = deps.getActiveSession();
    const targetSpaceId = typeof opts?.spaceId === 'string' && opts.spaceId.trim()
      ? opts.spaceId.trim()
      : (deps.getActiveSpaceId() || undefined);
    const localDevices = deps.deviceStore.listDevices({
      currentUserId: active ? active.userId : null,
      serverOrigin: active ? active.serverOrigin : deps.getServerOrigin(),
      spaceId: targetSpaceId || null,
      clientVersion: deps.clientVersion,
    });
    /** @type {any[]} */
    let serverDevices = [];
    const captured = captureExpectedSession(active, deps.getSessionEpoch());
    if (captured) {
      const reqProfileSeq = deps.nextProfileSyncSeq();
      const [devOutcome, meOutcome] = await Promise.allSettled([
        deps.withFreshAuth(({ serverOrigin, accessToken }) => deps.apiClient.listDevices(serverOrigin, accessToken, targetSpaceId)),
        deps.withFreshAuth(({ serverOrigin, accessToken }) => deps.apiClient.fetchCurrentUser(serverOrigin, accessToken)),
      ]);
      if (meOutcome.status === 'fulfilled' && meOutcome.value && deps.syncActiveUserProfile(meOutcome.value, captured, reqProfileSeq)) {
        deps.emitStateChanged();
      }
      if (devOutcome.status === 'rejected') throw devOutcome.reason;
      if (matchesExpectedSession(deps.getActiveSession(), captured, deps.getSessionEpoch())) {
        const res = devOutcome.value;
        serverDevices = Array.isArray(res?.items) ? res.items : (Array.isArray(res) ? res : []);
      }
    }
    return { localDevices, serverDevices };
  }

  /** @param {{ deviceId: string, reason?: 'revoked' | 'second-factor' }} payload */
  async function revokeDevice(payload) {
    if (!isPlainObject(payload)) {
      throw createCloudError('VALIDATION_ERROR', 'revokeDevice payload must be an object');
    }
    const active = deps.getActiveSession();
    if (!active) {
      throw createCloudError('CLOUD_NOT_SIGNED_IN', 'Cloud sign-in required to revoke device');
    }
    const deviceId = normalizeNonEmptyId(payload.deviceId, 'deviceId', 256);
    const reason = payload.reason === 'second-factor' ? 'second-factor' : 'revoked';
    const captured = captureExpectedSession(active, deps.getSessionEpoch());
    await deps.withFreshAuth(({ serverOrigin, accessToken }) => deps.apiClient.revokeDevice(serverOrigin, accessToken, deviceId, reason));

    const current = deps.getActiveSession();
    if (!current || !matchesExpectedSession(current, captured, deps.getSessionEpoch())) {
      return { revoked: true, deviceId, state: deps.getState() };
    }
    const matchingLocal = deps.deviceStore.listDevices({
      currentUserId: current.userId,
      serverOrigin: current.serverOrigin,
      clientVersion: deps.clientVersion,
    }).filter((/** @type {any} */ entry) => entry.deviceId === deviceId);

    for (const slot of matchingLocal) {
      deps.deviceStore.markTombstone({ serverOrigin: slot.serverOrigin, spaceId: slot.spaceId, userId: current.userId, reason });
    }
    if (deps.getCurrentDeviceState().deviceId === deviceId || matchingLocal.length > 0) {
      await disconnectTunnelPartition({
        serverOrigin: current.serverOrigin,
        subject: current.userId,
        deviceId,
      });
    }
    deps.emitStateChanged();
    return { revoked: true, deviceId, state: deps.getState() };
  }

  return {
    ensureDeviceConnected,
    confirmForeignDevice,
    repairDevice,
    listDevices,
    revokeDevice,
  };
}

module.exports = {
  createCloudSyncCoordinator,
  createCloudDeviceOps,
  isRetryableNetworkError,
  isSecurityBlockedDeviceState,
  assertReconnectAllowed,
};
