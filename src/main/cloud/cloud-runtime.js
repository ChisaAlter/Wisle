'use strict';

const path = require('node:path');
const { loadWorkspaceAuthority } = require('../workspace-authority');
const { createCloudApiClient } = require('./cloud-api');
const { createLinkedServersOps } = require('./cloud-linked-servers');
const { performHandoffToCloud, performHandoffToLocal, runNativeTrustDialog } = require('./cloud-handoff');
const { createCloudProxyServer } = require('./cloud-proxy');
const { createPhase2CloudOps } = require('./cloud-phase2-ops');
const {
  createCloudDeviceOps,
  createCloudSyncCoordinator,
  isRetryableNetworkError,
  isSecurityBlockedDeviceState,
  assertReconnectAllowed,
} = require('./cloud-sync-coordinator');
const {
  optionalFiniteTimestampMs, resolveConfiguredOfficialOrigin, resolveUserAvatarUrl, loadServerPreference,
  saveServerPreference, formatCloudRuntimeState, normalizeSpaceSummary, mergeUpdatedSpace, resolveSignInProfile,
  resolveTokenExpiresAtMs, pickInitialSpaceId, computeNextUserProfile, captureExpectedSession,
  matchesExpectedSession, computeNextSpacesSync, buildStandingGrantPayload, createAuthAttemptController,
  resolveServerTargetOrigin, probeServerInfoForAuth, resolveTargetOriginAndPersist, formatDesktopCloudStatus,
} = require('./cloud-runtime-helpers');
const { tryGetDesktopDshHome } = require('../../shared/dsh-home');
const { CloudBackedCredentialProvider } = require('./credential-broker');
const { createCloudError, errorMessageOf, isPlainObject, normalizeNonEmptyId, normalizeServerOrigin } = require('./crypto-envelope');
const { createDeepLinkCoordinator } = require('./deep-link');
const { createCloudDeviceStore, DEVICE_STATES } = require('./device-store');
const { createDeviceTrustManager } = require('./device-trust');
const handoffSnapshot = require('./handoff-snapshot');
const { createOAuthPkceManager } = require('./oauth-pkce');
const { createRefreshTokenManager } = require('./refresh-token-manager');
const { createCloudSessionStore } = require('./session-store');
const { createTunnelClient } = require('./tunnel-client');
const { createTunnelDispatcher } = require('./tunnel-dispatch');

/**
 * Create the main-process Wisle Cloud runtime orchestrator integrating
 * `sessionStore`, `deviceStore`, `deviceTrust`, `oauthPkce`, `deepLink`,
 * `tunnelClient`, `credentialBroker`, `cloudProxy`, and native confirmations.
 * @param {{
 *   userDataDir: string,
 *   dshHome?: string,
 *   safeStorage?: import('./crypto-envelope').SafeStorageLike | null,
 *   clientVersion?: string,
 *   officialServerOrigin?: string,
 *   presentNativeMessageBox?: (options: Record<string, any>) => Promise<{ response?: number, checkboxChecked?: boolean }>,
 *   workspaceAuthority?: ReturnType<typeof loadWorkspaceAuthority> | (() => ReturnType<typeof loadWorkspaceAuthority>),
 *   fetchImpl?: typeof fetch,
 *   openExternal?: (url: string) => Promise<boolean>,
 *   webSocketFactory?: (url: string, opts: { headers: Record<string, string>, handshakeTimeout?: number }) => any,
 *   tunnelOptions?: Record<string, any>,
 *   startupRetryBaseMs?: number,
 *   startupRetryMaxMs?: number,
 *   resumeThrottleMs?: number,
 *   getAllowedProxyOrigin?: () => string | null,
 *   isLauncherPackage?: () => boolean,
 *   deepLinkCoordinator?: ReturnType<typeof createDeepLinkCoordinator>,
 *   now?: () => number,
 *   log?: (line: string) => void,
 * }} options
 */
function createCloudRuntime(options) {
  if (!options || typeof options.userDataDir !== 'string' || !options.userDataDir.trim()) {
    throw createCloudError('VALIDATION_ERROR', 'createCloudRuntime requires userDataDir');
  }
  const userDataDir = path.resolve(options.userDataDir.trim());
  const officialOrigin = resolveConfiguredOfficialOrigin(options.officialServerOrigin);
  const clientVersion = typeof options.clientVersion === 'string' && options.clientVersion.trim()
    ? options.clientVersion.trim()
    : '0.0.0';
  const fetchImpl = typeof options.fetchImpl === 'function' ? options.fetchImpl : fetch;
  const now = typeof options.now === 'function' ? options.now : () => Date.now();
  const log = typeof options.log === 'function' ? options.log : () => {};
  const startupRetryBaseMs = Number.isFinite(options.startupRetryBaseMs) && Number(options.startupRetryBaseMs) > 0
    ? Number(options.startupRetryBaseMs)
    : 2_000;
  const startupRetryMaxMs = Number.isFinite(options.startupRetryMaxMs) && Number(options.startupRetryMaxMs) >= startupRetryBaseMs
    ? Number(options.startupRetryMaxMs)
    : 30_000;
  const resumeThrottleMs = Number.isFinite(options.resumeThrottleMs) && Number(options.resumeThrottleMs) >= 0
    ? Number(options.resumeThrottleMs)
    : 2_000;

  /** @returns {ReturnType<typeof loadWorkspaceAuthority>} */
  function authority() {
    if (typeof options.workspaceAuthority === 'function') {
      return options.workspaceAuthority();
    }
    return options.workspaceAuthority || loadWorkspaceAuthority();
  }

  /** @type {Set<(state: any) => void>} */
  const stateListeners = new Set();
  /** @type {Map<string, { kind: 'cloud-handoff', id: string, method: string, spaceId: string, startedAtMs: number }>} */
  const activeHandoffTasks = new Map();

  const apiClient = createCloudApiClient({ fetchImpl });
  const sessionStore = createCloudSessionStore({ userDataDir, safeStorage: options.safeStorage, now });
  const deviceStore = createCloudDeviceStore({ userDataDir, safeStorage: options.safeStorage, now });

  /** @param {Record<string, any>} prompt */
  const confirmNative = (prompt) => runNativeTrustDialog(options.presentNativeMessageBox, prompt);

  const deviceTrust = createDeviceTrustManager({
    userDataDir,
    safeStorage: options.safeStorage,
    confirmNative,
    workspaceAuthority: authority(),
    now,
  });

  /** @type {{ mode: 'official' | 'self-hosted', serverOrigin: string }} */
  let serverConfig = { mode: officialOrigin ? 'official' : 'self-hosted', serverOrigin: officialOrigin };
  /** @type {Record<string, any> | null} */
  let serverInfo = null;
  /** @type {import('./session-store').CloudSessionRecord | null} */
  let activeSession = null;
  /** @type {Array<Record<string, any>>} */
  let spaces = [];
  /** @type {string | null} */
  let activeSpaceId = null;
  let sessionEpoch = 0;
  let profileSyncSeq = 0;
  let sessionExpired = false;
  let sessionExpiredReason = '';
  let subscriptionSyncVersion = 0;
  /** @type {ReturnType<typeof setTimeout> | null} */
  let startupRetryTimer = null;
  let lastResumeAtMs = -Infinity;
  serverConfig = loadServerPreference(userDataDir, officialOrigin);

  function clearStartupRetryTimer() {
    if (!startupRetryTimer) return;
    clearTimeout(startupRetryTimer);
    startupRetryTimer = null;
  }

  const oauthPkce = createOAuthPkceManager({ now, openExternal: options.openExternal, fetchImpl });
  const authAttempts = createAuthAttemptController({
    oauthPkce,
    emitStateChanged: () => emitStateChanged(),
  });

  const handleDeepLink = async (/** @type {import('./deep-link').ParsedWisleDeepLink} */ link) => {
    if (link.route === 'auth/callback') {
      oauthPkce.consumeDeepLinkCallback(link.rawUrl);
    }
  };
  const deepLinkCoordinator = options.deepLinkCoordinator || createDeepLinkCoordinator({
    isLauncherPackage: options.isLauncherPackage,
    log,
    onDeepLink: handleDeepLink,
  });
  if (options.deepLinkCoordinator) {
    deepLinkCoordinator.setHandler(handleDeepLink);
  }

  const dispatcher = createTunnelDispatcher({
    deviceTrust,
    workspaceAuthority: () => authority(),
    handoffApi: handoffSnapshot,
    getDeviceId: () => getCurrentDeviceState().deviceId,
    confirmAction: confirmNative,
    auditLog: (entry) => log(`[cloud-audit] ${JSON.stringify(entry)}`),
    onTasksChanged: () => emitStateChanged(),
    now,
  });

  const syncCoordinator = createCloudSyncCoordinator({
    apiClient,
    sessionStore,
    deviceStore,
    getActiveSession: () => activeSession,
    setActiveSession: (next) => {
      activeSession = next;
      if (!next) {
        spaces = [];
        activeSpaceId = null;
      }
    },
    getActiveSpaceId: () => activeSpaceId,
    getSessionEpoch: () => sessionEpoch,
    bumpSessionEpoch: () => { sessionEpoch += 1; return sessionEpoch; },
    nextProfileSyncSeq: () => { profileSyncSeq += 1; return profileSyncSeq; },
    syncActiveUserProfile: (me, expected, seq) => syncActiveUserProfile(me, expected, seq),
    captureExpectedSession,
    getState: () => getState(),
    emitStateChanged: () => emitStateChanged(),
    markSessionExpired: (reason) => {
      sessionExpired = true;
      sessionExpiredReason = reason;
    },
    bumpSubscriptionSyncVersion: () => { subscriptionSyncVersion += 1; },
    clearRuntimeCaches: () => {
      clearStartupRetryTimer();
      lastResumeAtMs = -Infinity;
      credentialBroker.clearCache();
      linkedServersOps.clearCache();
    },
    stopNetworkOnExpiry: async () => {
      clearStartupRetryTimer();
      await Promise.all([
        cloudProxy.stop({ drainTimeoutMs: 300 }).catch(() => undefined),
        tunnelClient.stop({ keepDispatcher: false }).catch(() => undefined),
      ]);
    },
    ensureDeviceConnectedIfNeeded: (expectedEpoch) => ensureDeviceConnectedIfNeeded(expectedEpoch),
    withFreshAuth: () => refreshManager.withFreshAuth,
    now,
    log,
  });

  const refreshManager = createRefreshTokenManager({
    getActiveSession: () => activeSession,
    getSessionEpoch: () => sessionEpoch,
    refreshSession: (serverOrigin, refreshToken, idempotencyKey) => apiClient.refreshSession(serverOrigin, refreshToken, idempotencyKey),
    applyRefreshedTokens: syncCoordinator.applyRefreshedTokens,
    onSessionExpired: syncCoordinator.handleSessionExpired,
    now,
    log,
  });

  const tunnelClient = createTunnelClient({
    ...(isPlainObject(options.tunnelOptions) ? options.tunnelOptions : {}),
    dispatcher,
    deviceStore,
    deviceTrust,
    webSocketFactory: options.webSocketFactory,
    now,
    onStateChanged: () => emitStateChanged(),
    onHelloAck: syncCoordinator.handleTunnelHelloAck,
    onAccountProfileUpdated: syncCoordinator.handleAccountProfileUpdated,
    onAccountSubscriptionUpdated: syncCoordinator.handleAccountSubscriptionUpdated,
    log,
  });

  const credentialBroker = new CloudBackedCredentialProvider({
    userDataDir,
    fetchImpl,
    now,
    getSession: () => (activeSession
      ? { serverOrigin: activeSession.serverOrigin, accessToken: activeSession.accessToken, activeSpaceId }
      : null),
    withFreshAuth: refreshManager.withFreshAuth,
  });

  const cloudProxy = createCloudProxyServer({
    fetchImpl,
    getAllowedOrigin: options.getAllowedProxyOrigin,
    getSession: () => (activeSession
      ? {
        serverOrigin: activeSession.serverOrigin,
        accessToken: activeSession.accessToken,
        userId: activeSession.userId,
        sessionEpoch,
      }
      : null),
    ensureFreshSession: refreshManager.ensureFreshSession,
    refreshAfterUnauthorized: refreshManager.refreshAfterUnauthorized,
  });

  function getCurrentDeviceState() {
    if (!activeSpaceId) {
      return {
        state: DEVICE_STATES.UNPAIRED,
        reason: activeSession ? 'no-active-space' : 'not-signed-in',
        deviceId: null,
        serverId: null,
        minClientVersion: null,
        matchedUserId: activeSession ? activeSession.userId : null,
      };
    }
    const evaluated = deviceStore.getDeviceState({
      serverOrigin: activeSession ? activeSession.serverOrigin : serverConfig.serverOrigin,
      spaceId: activeSpaceId,
      currentUserId: activeSession ? activeSession.userId : null,
      clientVersion,
    });
    const { deviceSecret: _omit, ...publicState } = evaluated;
    return publicState;
  }

  function activeShellWork() {
    return [...dispatcher.activeShellWork(), ...Array.from(activeHandoffTasks.values())];
  }

  function getState() {
    const { signInPending, pendingAuthorizeUrl } = authAttempts.getPendingState();
    const tunnelSnap = tunnelClient.getState();
    return {
      ...formatCloudRuntimeState({
        activeSession,
        signInPending,
        pendingAuthorizeUrl,
        officialOrigin,
        serverConfig,
        serverInfo,
        spaces,
        activeSpaceId,
        deviceState: getCurrentDeviceState(),
        trust: deviceTrust.load(),
        tunnelConnected: Boolean(tunnelSnap.connected),
        activeTunnelTasks: activeShellWork(),
        proxyBaseUrl: cloudProxy.getBaseUrl(),
        sessionExpired,
        sessionExpiredReason,
        subscriptionSyncVersion,
      }),
      tunnelState: tunnelSnap.tunnelState,
      tunnelError: tunnelSnap.tunnelError,
      tunnelReconnectAttempt: tunnelSnap.tunnelReconnectAttempt,
    };
  }

  function emitStateChanged() {
    const snapshot = getState();
    for (const listener of stateListeners) {
      try {
        listener(snapshot);
      } catch (error) {
        log(`cloud state listener error: ${errorMessageOf(error)}`);
      }
    }
  }

  const deviceOps = createCloudDeviceOps({
    apiClient,
    deviceStore,
    tunnelClient,
    clientVersion,
    getActiveSession: () => activeSession,
    getActiveSpaceId: () => activeSpaceId,
    setActiveSpaceId: (nextSpaceId) => { activeSpaceId = nextSpaceId; },
    getServerOrigin: () => serverConfig.serverOrigin,
    getServerInfo: () => serverInfo,
    getSessionEpoch: () => sessionEpoch,
    nextProfileSyncSeq: () => { profileSyncSeq += 1; return profileSyncSeq; },
    syncActiveUserProfile: (me, expected, seq) => syncActiveUserProfile(me, expected, seq),
    getCurrentDeviceState,
    getState,
    emitStateChanged,
    withFreshAuth: refreshManager.withFreshAuth,
  });
  const { ensureDeviceConnected, confirmForeignDevice, repairDevice, listDevices, revokeDevice } = deviceOps;

  /**
   * Schedule sessionEpoch-bound exponential backoff retry when startup or sync encounters
   * transient network/5xx failures before device registration/tunnel connection completes.
   * @param {number} expectedEpoch
   * @param {number} [attempt]
   */
  function scheduleStartupConnectRetry(expectedEpoch, attempt = 0) {
    clearStartupRetryTimer();
    if (!activeSession || expectedEpoch !== sessionEpoch) return;
    const delayMs = Math.min(startupRetryMaxMs, startupRetryBaseMs * (2 ** Math.min(6, attempt)));
    startupRetryTimer = setTimeout(() => {
      startupRetryTimer = null;
      if (!activeSession || expectedEpoch !== sessionEpoch) return;
      void (async () => {
        try {
          if (!activeSpaceId || spaces.length === 0) {
            await syncCoordinator.syncProfile({ skipAutoEnsureDevice: true });
          }
          if (!activeSession || expectedEpoch !== sessionEpoch) return;
          if (!activeSpaceId) {
            scheduleStartupConnectRetry(expectedEpoch, attempt + 1);
            return;
          }
          const dev = getCurrentDeviceState();
          if (isSecurityBlockedDeviceState(dev)) return;
          await ensureDeviceConnected();
          if (activeSession && expectedEpoch === sessionEpoch) {
            emitStateChanged();
          }
        } catch (error) {
          log(`cloud startup background retry #${attempt + 1} deferred: ${errorMessageOf(error)}`);
          if (isRetryableNetworkError(error) && activeSession && expectedEpoch === sessionEpoch) {
            scheduleStartupConnectRetry(expectedEpoch, attempt + 1);
          }
        }
      })();
    }, delayMs);
    if (typeof startupRetryTimer.unref === 'function') startupRetryTimer.unref();
  }

  /**
   * Called after `syncProfile()` succeeds to auto-connect unpaired devices or active devices
   * whose tunnel has not started yet, without touching already-running tunnels or blocked states.
   * @param {number} expectedEpoch
   * @returns {Promise<boolean>}
   */
  async function ensureDeviceConnectedIfNeeded(expectedEpoch) {
    if (expectedEpoch !== sessionEpoch || !activeSession || !activeSpaceId) return false;
    const dev = getCurrentDeviceState();
    if (isSecurityBlockedDeviceState(dev)) return false;
    const tunnelSnap = tunnelClient.getState();
    const shouldConnect = dev.state === DEVICE_STATES.UNPAIRED
      || dev.state === DEVICE_STATES.SIGNED_OUT
      || dev.needsTokenHeal === true
      || (dev.state === DEVICE_STATES.ACTIVE && tunnelSnap.tunnelState === 'disconnected');
    if (!shouldConnect) return false;
    try {
      await ensureDeviceConnected();
      if (expectedEpoch === sessionEpoch && activeSession) {
        clearStartupRetryTimer();
        emitStateChanged();
        return true;
      }
      return false;
    } catch (error) {
      log(`cloud sync device connect deferred: ${errorMessageOf(error)}`);
      if (isRetryableNetworkError(error) && expectedEpoch === sessionEpoch && activeSession) {
        scheduleStartupConnectRetry(expectedEpoch, 0);
      }
      return false;
    }
  }

  /**
   * @param {Record<string, any> | null | undefined} me
   * @param {{ serverOrigin: string, userId?: string | null, sessionEpoch?: number } | null} [expectedSession]
   * @param {number | null} [expectedProfileSeq]
   */
  function syncActiveUserProfile(me, expectedSession = null, expectedProfileSeq = null) {
    if (expectedProfileSeq !== null && expectedProfileSeq !== profileSyncSeq) return false;
    if (!matchesExpectedSession(activeSession, expectedSession, sessionEpoch) || !activeSession) return false;
    const synced = computeNextSpacesSync(spaces, activeSpaceId, me);
    spaces = synced.spaces;
    activeSpaceId = synced.activeSpaceId;
    const profile = computeNextUserProfile(activeSession, me?.user, activeSpaceId);
    if (profile.changed) {
      activeSession = sessionStore.save(profile.nextSession);
    }
    return profile.changed || synced.changed;
  }

  /** @param {string} serverOrigin @param {Record<string, any>} authPayload @param {string | null} [preferredSpaceId] @param {number | null} [expectedGen] */
  async function completeSignIn(serverOrigin, authPayload, preferredSpaceId = null, expectedGen = null) {
    const cleanOrigin = normalizeServerOrigin(serverOrigin);
    const accessToken = normalizeNonEmptyId(authPayload.accessToken, 'accessToken', 16_384);
    const { user, resolvedSpaces, defaultSpace } = await resolveSignInProfile(apiClient, cleanOrigin, accessToken, authPayload);
    if (expectedGen !== null) {
      authAttempts.assertCurrent(expectedGen);
    }
    const userId = normalizeNonEmptyId(user?.id, 'user.id', 256);
    const chosenSpaceId = pickInitialSpaceId(preferredSpaceId, defaultSpace, resolvedSpaces);
    if (expectedGen !== null) {
      authAttempts.commitIfCurrent(expectedGen);
    }

    syncCoordinator.clearDebounceTimers();
    clearStartupRetryTimer();
    lastResumeAtMs = -Infinity;
    sessionEpoch += 1;
    const signedInEpoch = sessionEpoch;
    sessionExpired = false;
    sessionExpiredReason = '';
    activeSession = sessionStore.save({
      serverOrigin: cleanOrigin,
      userId,
      email: typeof user?.email === 'string' ? user.email : null,
      username: typeof user?.username === 'string' ? user.username : null,
      displayName: typeof user?.displayName === 'string' ? user.displayName : null,
      avatarUrl: resolveUserAvatarUrl(cleanOrigin, user?.avatarUrl) || '',
      hasPassword: typeof user?.hasPassword === 'boolean' ? user.hasPassword : null,
      profileUpdatedAtMs: optionalFiniteTimestampMs(user?.updatedAtMs),
      accessToken,
      refreshToken: typeof authPayload.refreshToken === 'string' ? authPayload.refreshToken : null,
      expiresAtMs: resolveTokenExpiresAtMs(authPayload, now),
      activeSpaceId: chosenSpaceId,
    });
    spaces = resolvedSpaces.map(normalizeSpaceSummary);
    activeSpaceId = chosenSpaceId;
    profileSyncSeq += 1;
    linkedServersOps.reconcileAccountCache({ serverOrigin: cleanOrigin, userId });

    await cloudProxy.start();
    try {
      serverInfo = await apiClient.getServerInfo(cleanOrigin);
    } catch {
      // Non-fatal if /server-info is unreachable after auth token exchange.
    }
    try {
      await ensureDeviceConnected();
    } catch (error) {
      log(`cloud device registration deferred: ${errorMessageOf(error)}`);
      if (isRetryableNetworkError(error) && activeSession && sessionEpoch === signedInEpoch) {
        scheduleStartupConnectRetry(signedInEpoch, 0);
      }
    }
    emitStateChanged();
    return getState();
  }

  async function start() {
    try {
      deviceTrust.ensureInitialized();
    } catch (error) {
      log(`cloud trust initialization locked fail-closed: ${errorMessageOf(error)}`);
    }
    try {
      const loaded = sessionStore.load();
      activeSession = loaded.status === 'ok' && loaded.session ? loaded.session : null;
    } catch (error) {
      log(`cloud session load failed closed: ${errorMessageOf(error)}`);
      activeSession = null;
    }
    if (activeSession) {
      clearStartupRetryTimer();
      lastResumeAtMs = -Infinity;
      sessionEpoch += 1;
      const startupEpoch = sessionEpoch;
      sessionExpired = false;
      sessionExpiredReason = '';
      serverConfig = {
        mode: officialOrigin && activeSession.serverOrigin === officialOrigin ? 'official' : 'self-hosted',
        serverOrigin: activeSession.serverOrigin,
      };
      activeSpaceId = activeSession.activeSpaceId || null;
      await cloudProxy.start();
      const startupCaptured = captureExpectedSession(activeSession, startupEpoch);
      const startupProfileSeq = ++profileSyncSeq;
      let shouldScheduleRetry = false;
      try {
        const me = await refreshManager.withFreshAuth(({ serverOrigin, accessToken }) => apiClient.fetchCurrentUser(serverOrigin, accessToken));
        syncActiveUserProfile(me, startupCaptured, startupProfileSeq);
      } catch (error) {
        log(`cloud startup session validation skipped: ${errorMessageOf(error)}`);
        if (isRetryableNetworkError(error)) {
          shouldScheduleRetry = true;
        }
      }
      if (activeSession && sessionEpoch === startupEpoch) {
        try {
          await ensureDeviceConnected();
        } catch (error) {
          log(`cloud startup device connect deferred: ${errorMessageOf(error)}`);
          if (isRetryableNetworkError(error)) {
            shouldScheduleRetry = true;
          }
        }
      }
      if (shouldScheduleRetry && activeSession && sessionEpoch === startupEpoch) {
        const devAfterStart = getCurrentDeviceState();
        const tunnelAfterStart = tunnelClient.getState();
        if (
          !isSecurityBlockedDeviceState(devAfterStart)
          && (!activeSpaceId || devAfterStart.state === DEVICE_STATES.UNPAIRED || devAfterStart.needsTokenHeal || tunnelAfterStart.tunnelState === 'disconnected')
        ) {
          scheduleStartupConnectRetry(startupEpoch, 0);
        }
      }
    }
    await deepLinkCoordinator.flush();
    emitStateChanged();
    return getState();
  }

  async function stop() {
    syncCoordinator.clearDebounceTimers();
    clearStartupRetryTimer();
    lastResumeAtMs = -Infinity;
    await authAttempts.invalidate();
    await tunnelClient.stop({ keepDispatcher: false });
    await cloudProxy.stop();
    emitStateChanged();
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
    if (!activeSession) {
      throw createCloudError('CLOUD_NOT_SIGNED_IN', 'Must sign in before reconnecting cloud device');
    }
    if (activeSpaceId) {
      assertReconnectAllowed(getCurrentDeviceState());
    }
    const expectedEpoch = sessionEpoch;
    clearStartupRetryTimer();
    await cloudProxy.start();

    try {
      await syncCoordinator.syncProfile({ skipAutoEnsureDevice: true });
    } catch (error) {
      if (expectedEpoch !== sessionEpoch || !activeSession) {
        throw error;
      }
      const curDev = getCurrentDeviceState();
      if (isRetryableNetworkError(error) && activeSpaceId && curDev.state === DEVICE_STATES.ACTIVE) {
        log(`cloud reconnect profile sync skipped on active device: ${errorMessageOf(error)}`);
      } else {
        if (isRetryableNetworkError(error)) {
          scheduleStartupConnectRetry(expectedEpoch, 0);
        }
        throw error;
      }
    }

    if (expectedEpoch !== sessionEpoch || !activeSession) {
      throw createCloudError('CLOUD_SESSION_CHANGED', 'Cloud session changed during reconnect');
    }
    const devState = getCurrentDeviceState();
    if (activeSpaceId) {
      assertReconnectAllowed(devState);
    }

    if (devState.state === DEVICE_STATES.ACTIVE) {
      const forced = tunnelClient.forceReconnect();
      if (!forced) {
        await ensureDeviceConnected();
      }
    } else if (activeSpaceId) {
      await ensureDeviceConnected();
    }

    emitStateChanged();
    return getState();
  }

  /**
   * Handle OS power resume / screen unlock events with throttling so half-open TCP
   * sockets are immediately replaced and expired access tokens are silently refreshed.
   */
  async function handleSystemResume() {
    if (!activeSession) {
      return { handled: false, reason: 'not-signed-in' };
    }
    const ts = now();
    if (ts - lastResumeAtMs < resumeThrottleMs) {
      return { handled: false, throttled: true };
    }
    lastResumeAtMs = ts;

    if (activeSpaceId) {
      const devState = getCurrentDeviceState();
      if (isSecurityBlockedDeviceState(devState)) {
        return { handled: false, reason: devState.state };
      }
    }

    const expectedEpoch = sessionEpoch;
    clearStartupRetryTimer();
    await cloudProxy.start().catch((error) => {
      log(`cloud proxy start on resume failed: ${errorMessageOf(error)}`);
    });
    if (expectedEpoch !== sessionEpoch || !activeSession) {
      return { handled: false, reason: 'session-changed' };
    }

    let needBackgroundRetry = false;
    const currentDev = getCurrentDeviceState();
    if (activeSpaceId && !isSecurityBlockedDeviceState(currentDev)) {
      if (currentDev.state === DEVICE_STATES.ACTIVE) {
        const forced = tunnelClient.forceReconnect();
        if (!forced) {
          try {
            await ensureDeviceConnected();
          } catch (error) {
            log(`cloud resume device connect deferred: ${errorMessageOf(error)}`);
            if (isRetryableNetworkError(error)) needBackgroundRetry = true;
          }
        }
      } else {
        try {
          await ensureDeviceConnected();
        } catch (error) {
          log(`cloud resume device connect deferred: ${errorMessageOf(error)}`);
          if (isRetryableNetworkError(error)) needBackgroundRetry = true;
        }
      }
    }

    if (expectedEpoch === sessionEpoch && activeSession) {
      try {
        await syncCoordinator.syncProfile();
      } catch (error) {
        log(`cloud resume profile sync skipped: ${errorMessageOf(error)}`);
        if (isRetryableNetworkError(error)) needBackgroundRetry = true;
      }
    }

    if (needBackgroundRetry && expectedEpoch === sessionEpoch && activeSession) {
      const afterDev = getCurrentDeviceState();
      const afterTunnel = tunnelClient.getState();
      if (
        !isSecurityBlockedDeviceState(afterDev)
        && (!activeSpaceId || afterDev.state === DEVICE_STATES.UNPAIRED || afterDev.needsTokenHeal || afterTunnel.tunnelState === 'disconnected')
      ) {
        scheduleStartupConnectRetry(expectedEpoch, 0);
      }
    }

    return { handled: true, state: getState() };
  }

  /** @param {{ mode: 'official' | 'self-hosted', serverOrigin?: string, verify?: boolean }} payload */
  async function setServer(payload) {
    const { mode, targetOrigin, verify } = resolveServerTargetOrigin(payload, officialOrigin);
    if (await authAttempts.invalidate()) {
      emitStateChanged();
    }
    let probedInfo = null;
    try {
      probedInfo = await apiClient.getServerInfo(targetOrigin);
    } catch (error) {
      if (verify) throw error;
      probedInfo = null;
    }
    serverConfig = saveServerPreference(userDataDir, mode, targetOrigin);
    serverInfo = probedInfo;
    clearStartupRetryTimer();
    lastResumeAtMs = -Infinity;
    sessionEpoch += 1;
    profileSyncSeq += 1;
    emitStateChanged();
    return getState();
  }

  /** @param {string | undefined} requestedOrigin */
  function resolveAuthTargetOrigin(requestedOrigin) {
    const resolved = resolveTargetOriginAndPersist(requestedOrigin, serverConfig, userDataDir, officialOrigin);
    serverConfig = resolved.nextServerConfig;
    return resolved.targetOrigin;
  }

  /**
   * @param {{
   *   requestedOrigin?: string,
   *   spaceId?: string | null,
   *   requireOAuthEnabled?: boolean,
   *   buildAuthOptions: (ctx: { targetOrigin: string, serverInfo: Record<string, any> | null }) => {
   *     serverOrigin: string,
   *     authorizationEndpoint?: string,
   *     tokenEndpoint?: string,
   *     spaceId?: string,
   *     scope?: string,
   *   },
   * }} params
   */
  async function runBrowserSignIn({ requestedOrigin, spaceId = null, requireOAuthEnabled = false, buildAuthOptions }) {
    const targetOrigin = resolveAuthTargetOrigin(requestedOrigin);
    const gen = await authAttempts.begin('browser');
    try {
      const probedInfo = await probeServerInfoForAuth(apiClient, targetOrigin, () => authAttempts.assertCurrent(gen));
      authAttempts.assertCurrent(gen);
      serverInfo = probedInfo;
      if (requireOAuthEnabled && serverInfo && serverInfo.oauth && serverInfo.oauth.enabled === false) {
        throw createCloudError('OAUTH_UNAVAILABLE', '当前服务器未开启浏览器授权登录，请使用账号密码登录');
      }
      authAttempts.enterBrowserWait(gen);
      const authOutcome = await oauthPkce.authenticateWithBrowser({
        ...buildAuthOptions({ targetOrigin, serverInfo }),
        onFlowReady: (/** @type {import('./oauth-pkce').OAuthPkceFlowHandle} */ flow) => authAttempts.onFlowReady(gen, flow),
      });
      authAttempts.assertCurrent(gen);
      return await completeSignIn(targetOrigin, authOutcome.tokens, spaceId, gen);
    } finally {
      authAttempts.clearIfCurrent(gen);
    }
  }

  /** @param {{ serverOrigin?: string, spaceId?: string }} [opts] */
  async function signInOAuth(opts = {}) {
    const spaceId = typeof opts?.spaceId === 'string' && opts.spaceId.trim() ? opts.spaceId.trim() : null;
    return await runBrowserSignIn({
      requestedOrigin: opts?.serverOrigin,
      spaceId,
      requireOAuthEnabled: true,
      buildAuthOptions: ({ targetOrigin, serverInfo: info }) => ({
        serverOrigin: targetOrigin,
        authorizationEndpoint: info?.oauth?.authorizationEndpoint,
        tokenEndpoint: info?.oauth?.tokenEndpoint,
        spaceId: typeof opts?.spaceId === 'string' ? opts.spaceId : undefined,
      }),
    });
  }

  async function cancelSignIn() {
    await authAttempts.invalidate();
    emitStateChanged();
    return getState();
  }

  /** @param {{ email: string, password: string, displayName?: string, register?: boolean, serverOrigin?: string }} payload */
  async function signInPassword(payload) {
    if (!isPlainObject(payload)) {
      throw createCloudError('VALIDATION_ERROR', 'signInPassword payload must be an object');
    }
    const targetOrigin = resolveAuthTargetOrigin(payload.serverOrigin);
    const gen = await authAttempts.begin('password');
    try {
      const tokens = await apiClient.signInWithPassword(targetOrigin, {
        email: payload.email,
        password: payload.password,
        displayName: payload.displayName,
        register: Boolean(payload.register),
      });
      authAttempts.assertCurrent(gen);
      return await completeSignIn(targetOrigin, tokens, null, gen);
    } finally {
      authAttempts.clearIfCurrent(gen);
    }
  }

  async function signOut() {
    syncCoordinator.clearDebounceTimers();
    clearStartupRetryTimer();
    lastResumeAtMs = -Infinity;
    await authAttempts.invalidate();
    const previousSession = activeSession;
    credentialBroker.clearCache();
    linkedServersOps.clearCache();
    sessionStore.clear();
    deviceStore.markAllSignedOut();
    activeSession = null;
    spaces = [];
    activeSpaceId = null;
    sessionEpoch += 1;
    sessionExpired = false;
    sessionExpiredReason = '';
    profileSyncSeq += 1;
    emitStateChanged();
    await Promise.all([
      cloudProxy.stop({ drainTimeoutMs: 300 }),
      tunnelClient.stop({ keepDispatcher: false }),
    ]);
    if (previousSession) {
      try {
        await apiClient.logout(previousSession.serverOrigin, previousSession.accessToken, previousSession.refreshToken);
      } catch {
        // Remote logout revocation is best-effort; local credentials must still clear.
      }
    }
    emitStateChanged();
    return getState();
  }

  /** @param {{ mode: 'enforce' | 'observe' | 'off', reason?: string }} payload */
  async function setTrustMode(payload) {
    if (!isPlainObject(payload)) {
      throw createCloudError('VALIDATION_ERROR', 'setTrustMode payload must be an object');
    }
    await deviceTrust.setMode(payload.mode, { reason: payload.reason || '' });
    tunnelClient.notifyTrustStateChanged();
    emitStateChanged();
    return getState();
  }

  /** @param {Record<string, any>} payload */
  async function grantStanding(payload) {
    if (!isPlainObject(payload)) {
      throw createCloudError('VALIDATION_ERROR', 'grantStanding payload must be an object');
    }
    const { ttlDays, input } = buildStandingGrantPayload(payload, activeSpaceId, authority());
    const { grant } = await deviceTrust.issueStandingGrant(input);

    if (activeSession) {
      try {
        await refreshManager.withFreshAuth(({ serverOrigin, accessToken }) => apiClient.createStandingGrantRemote(serverOrigin, accessToken, input.spaceId, {
          botId: grant.botId,
          deviceId: grant.deviceId,
          logicalRepoKey: grant.logicalRepoKey || null,
          allowedTier: grant.allowedTier,
          toolAllowlist: grant.toolAllowlist,
          pathPrefixes: grant.pathPrefixes,
          commandPrefixes: grant.commandPrefixes,
          ttlDays: Math.max(1, Math.round(ttlDays)),
          localAttestation: JSON.stringify(grant.localAttestation),
        }));
      } catch (error) {
        log(`remote standing-grant sync skipped: ${errorMessageOf(error)}`);
      }
    }
    emitStateChanged();
    return { grant, state: getState() };
  }

  /** @param {{ grantId: string }} payload */
  async function revokeStanding(payload) {
    if (!isPlainObject(payload)) {
      throw createCloudError('VALIDATION_ERROR', 'revokeStanding payload must be an object');
    }
    const grantId = normalizeNonEmptyId(payload.grantId, 'grantId', 256);
    deviceTrust.revokeStandingGrant(grantId);
    if (activeSession && activeSpaceId) {
      const targetSpaceId = activeSpaceId;
      try {
        await refreshManager.withFreshAuth(({ serverOrigin, accessToken }) => apiClient.revokeStandingGrantRemote(serverOrigin, accessToken, targetSpaceId, grantId));
      } catch (error) {
        log(`remote standing-grant revoke skipped: ${errorMessageOf(error)}`);
      }
    }
    emitStateChanged();
    return getState();
  }

  /** @param {{ kind: 'cloud-handoff', id: string, method: string, spaceId: string }} task */
  function trackHandoffTask(task) {
    activeHandoffTasks.set(task.id, { ...task, startedAtMs: now() });
    emitStateChanged();
    return () => {
      activeHandoffTasks.delete(task.id);
      emitStateChanged();
    };
  }

  /** @param {(state: any) => void} listener */
  function onStateChanged(listener) {
    if (typeof listener !== 'function') return () => {};
    stateListeners.add(listener);
    return () => {
      stateListeners.delete(listener);
    };
  }

  const phase2Ops = createPhase2CloudOps({
    apiClient,
    runBrowserSignIn,
    getServerOrigin: () => serverConfig.serverOrigin,
    getActiveSession: () => activeSession,
    getSessionEpoch: () => sessionEpoch,
    withFreshAuth: refreshManager.withFreshAuth,
    getActiveSpaceId: () => activeSpaceId,
    updateSpaceSummary: (space, expectedSession) => {
      if (expectedSession && !matchesExpectedSession(activeSession, expectedSession, sessionEpoch)) return false;
      profileSyncSeq += 1;
      spaces = mergeUpdatedSpace(spaces, space);
      emitStateChanged();
      return true;
    },
    refreshActiveUserProfile: async (expectedSession) => {
      if (!expectedSession || !matchesExpectedSession(activeSession, expectedSession, sessionEpoch)) return false;
      const reqProfileSeq = ++profileSyncSeq;
      const me = await refreshManager.withFreshAuth(({ serverOrigin, accessToken }) => apiClient.fetchCurrentUser(serverOrigin, accessToken));
      if (me && syncActiveUserProfile(me, expectedSession, reqProfileSeq)) {
        emitStateChanged();
        return true;
      }
      return false;
    },
    getDefaultDshHome: () => (typeof options.dshHome === 'string' && options.dshHome.trim() ? options.dshHome.trim() : tryGetDesktopDshHome()),
    clientVersion,
    now,
  });

  const getDesktopCloudStatus = () => formatDesktopCloudStatus(getState());

  const linkedServersOps = createLinkedServersOps({
    userDataDir,
    officialOrigin,
    fetchImpl,
    getActiveSession: () => activeSession,
    getSessionEpoch: () => sessionEpoch,
    withFreshAuth: refreshManager.withFreshAuth,
    setServer,
    signInOAuth,
    signInExternalOAuth: phase2Ops.signInExternalOAuth,
    now,
  });

  function buildHandoffContext() {
    return {
      session: activeSession
        ? {
          serverOrigin: activeSession.serverOrigin,
          accessToken: activeSession.accessToken,
          userId: activeSession.userId,
          sessionEpoch,
        }
        : null,
      sessionEpoch,
      getActiveSession: () => activeSession,
      getSessionEpoch: () => sessionEpoch,
      withFreshAuth: refreshManager.withFreshAuth,
      authority: authority(),
      apiClient,
      trackTask: trackHandoffTask,
    };
  }

  return {
    start,
    stop,
    getState,
    syncProfile: syncCoordinator.syncProfile,
    reconnect,
    handleSystemResume,
    listAuthProviders: phase2Ops.listAuthProviders,
    signInExternalOAuth: phase2Ops.signInExternalOAuth,
    getBillingSummary: phase2Ops.getBillingSummary,
    redeemSubscriptionCode: phase2Ops.redeemSubscriptionCode,
    setSpaceSandboxConfig: phase2Ops.setSpaceSandboxConfig,
    exportSessionToCloud: phase2Ops.exportSessionToCloud,
    importSessionFromCloud: phase2Ops.importSessionFromCloud,
    listLinkedServers: linkedServersOps.listLinkedServers,
    createLinkedServer: linkedServersOps.createLinkedServer,
    updateLinkedServer: linkedServersOps.updateLinkedServer,
    rotateLinkedServerSecret: linkedServersOps.rotateLinkedServerSecret,
    deleteLinkedServer: linkedServersOps.deleteLinkedServer,
    switchLinkedServer: linkedServersOps.switchLinkedServer,
    getDesktopCloudStatus,
    handleDesktopCredentialRequest: (/** @type {any} */ req) => credentialBroker.handleDesktopControlRequest(req, { spaceId: activeSpaceId }),
    setServer,
    signInOAuth,
    cancelSignIn,
    signInPassword,
    signOut,
    confirmForeignDevice,
    repairDevice,
    listDevices,
    revokeDevice,
    setTrustMode,
    grantStanding,
    revokeStanding,
    listSyncedCredentials: (/** @type {{ spaceId?: string }} */ opts = {}) => credentialBroker.listSyncedCredentials(opts),
    setCredentialSync: (/** @type {any} */ payload) => credentialBroker.setCredentialSync(payload),
    setModelRouting: (/** @type {{ spaceId?: string, policy: Record<string, any> }} */ payload) => {
      const updated = credentialBroker.setModelRouting(payload);
      emitStateChanged();
      return updated;
    },
    handoffToLocal: (/** @type {Record<string, any>} */ payload) => performHandoffToLocal(buildHandoffContext(), payload),
    handoffToCloud: (/** @type {Record<string, any>} */ payload) => performHandoffToCloud(buildHandoffContext(), payload),
    onStateChanged,
    activeShellWork,
    deepLinkCoordinator,
    credentialBroker,
    cloudProxy,
    tunnelClient,
    deviceStore,
    deviceTrust,
    sessionStore,
  };
}

module.exports = {
  createCloudRuntime,
};
