'use strict';

const path = require('node:path');
const { getActiveGitTunnelOrigins } = require('../dshd-git-tunnel');
const { loadWorkspaceAuthority } = require('../workspace-authority');
const { createSpaceWorkers } = require('./space-workers');
const { createCloudApiClient } = require('./cloud-api');
const { createLinkedServersOps } = require('./cloud-linked-servers');
const { createAuthEpochFence, performHandoffToCloud, performHandoffToLocal, runNativeTrustDialog } = require('./cloud-handoff');
const { createCloudProxyServer } = require('./cloud-proxy');
const { createPhase2CloudOps } = require('./cloud-phase2-ops');
const { getRegisteredControlOrigins } = require('./control-origin-guard');
const { createCloudDeviceOps, createCloudSyncCoordinator } = require('./cloud-sync-coordinator');
const { createWorkspaceMoveCoordinator } = require('./workspace-move-coordinator');
const { createSpaceDriveSyncClient } = require('./space-drive-sync');
const { createCloudWorkerMeteringController } = require('./cloud-worker-metering');
const { resolveConfiguredOfficialOrigin, resolveSessionServerMode } = require('./official-origin');
const {
  loadServerPreference, saveServerPreference, formatCloudRuntimeState, resolveVerifiedAccountHubSpaceId,
  normalizeSpaceSummary, mergeUpdatedSpace, resolveSignInProfile, pickInitialSpaceId, computeNextUserProfile,
  captureExpectedSession, matchesExpectedSession, computeNextSpacesSync, createCloudTrustOps,
  createAuthAttemptController, resolveServerTargetOrigin, probeServerInfoForAuth, resolveTargetOriginAndPersist,
  formatDesktopCloudStatus,
} = require('./cloud-runtime-helpers');
const {
  buildSignedInSessionRecord, createCloudRecoveryController, loadInitialSessionFailClosed, resolveRuntimeTimings,
} = require('./cloud-runtime-recovery');
const { wrapWorkspaceAuthorityWithExclusions } = require('./cloud-share-exclusions');
const { resolveWorkspaceGitRemotes } = require('./git-remote-key');
const { createCloudShareRuntimeOps, createLiveAuthorityProxy, initRuntimeCloudShareBridge, initRuntimePlaneBServices } = require('./cloud-share-runtime');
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
const { createTunnelPool } = require('./tunnel-client');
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
 *   accountRemote?: Pick<ReturnType<typeof import('./account-remote').createAccountRemote>, 'dispatch' | 'control'> & { handleRevoked?: (frame: Record<string, any>) => void },
 *   webSocketFactory?: (url: string, opts: { headers: Record<string, string>, handshakeTimeout?: number }) => any,
 *   harnessWebSocketImpl?: any,
 *   tunnelOptions?: Record<string, any>,
 *   startupRetryBaseMs?: number,
 *   startupRetryMaxMs?: number,
 *   resumeThrottleMs?: number,
 *   getAllowedProxyOrigin?: () => string | null,
 *   getHarnessOrigin?: () => string | null,
 *   getHarnessCookie?: () => string | null,
 *   sharedMux?: ReturnType<import('../approval-monitor/shared-mux').createSharedLoopbackMux>,
 *   powerSaveBlocker?: { start: (type: string) => number, stop: (id: number) => void } | null,
 *   resolveRefValue?: (ref: string, opts?: any) => Promise<string | undefined> | string | undefined,
 *   getControlBridgeOrigin?: () => string | null,
 *   blockedControlOrigins?: string[] | (() => string[]),
 *   lookupHost?: (host: string, opts?: any) => Promise<any>,
 *   getBudgetLimitUsd?: () => number | null | undefined,
 *   isLauncherPackage?: () => boolean,
 *   deepLinkCoordinator?: ReturnType<typeof createDeepLinkCoordinator>,
 *   whaleCodec?: { sealBotDomainState?: (ctx: Record<string, any>) => Promise<any>, hydrateBotDomainState?: (ctx: Record<string, any>) => Promise<any> },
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
  const { startupRetryBaseMs, startupRetryMaxMs, resumeThrottleMs } = resolveRuntimeTimings(options);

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

  const apiClient = createCloudApiClient({
    fetchImpl,
    blockedControlOrigins: () => resolveBlockedControlOrigins(),
    lookupHost: options.lookupHost,
  });
  const sessionStore = createCloudSessionStore({ userDataDir, safeStorage: options.safeStorage, now });
  const deviceStore = createCloudDeviceStore({ userDataDir, safeStorage: options.safeStorage, now });

  /** @param {Record<string, any>} prompt */
  const confirmNative = (prompt) => runNativeTrustDialog(options.presentNativeMessageBox, prompt);
  /** @type {import('./session-store').CloudSessionRecord | null} */
  let activeSession = null;
  /** @type {Array<Record<string, any>>} */
  let spaces = [];
  /** @type {string | null} */
  let activeSpaceId = null;
  const getAccountHubSpaceId = () => resolveVerifiedAccountHubSpaceId(activeSession, spaces);
  const resolveHarnessOrigin = () => (typeof options.getHarnessOrigin === 'function'
    ? options.getHarnessOrigin()
    : (typeof options.getAllowedProxyOrigin === 'function' ? options.getAllowedProxyOrigin() : null));
  const resolveHarnessCookie = () => (typeof options.getHarnessCookie === 'function' ? options.getHarnessCookie() : '');

  /** @type {any} */
  let tunnelPool;
  /** @type {any} */
  let cloudShareOps;
  /** @type {any} */
  let planeB;
  const { bridge: cloudShareBridge, getDispatchContext: getCloudShareDispatchContext } = initRuntimeCloudShareBridge({
    userDataDir,
    getActiveSession: () => activeSession,
    getAccountHubSpaceId,
    getCurrentDeviceState: () => getCurrentDeviceState(),
    resolveHarnessOrigin,
    resolveHarnessCookie,
    getCloudShareOps: () => cloudShareOps,
    getTunnelPool: () => tunnelPool,
    sharedMux: options.sharedMux,
    powerSaveBlocker: options.powerSaveBlocker,
    fetchImpl,
    harnessWebSocketImpl: options.harnessWebSocketImpl,
    emitStateChanged: () => emitStateChanged(),
    now,
    log,
  });

  const deviceTrust = createDeviceTrustManager({
    userDataDir, safeStorage: options.safeStorage, confirmNative, now,
    workspaceAuthority: createLiveAuthorityProxy(() => wrapWorkspaceAuthorityWithExclusions(authority(), cloudShareBridge.exclusionsStore)),
  });

  /** @type {{ mode: 'official' | 'self-hosted', serverOrigin: string }} */
  let serverConfig = { mode: officialOrigin ? 'official' : 'self-hosted', serverOrigin: officialOrigin };
  /** @type {Record<string, any> | null} */
  let serverInfo = null;
  let sessionEpoch = 0;
  let profileSyncSeq = 0;
  let sessionExpired = false;
  let sessionExpiredReason = '';
  let subscriptionSyncVersion = 0;
  serverConfig = loadServerPreference(userDataDir, officialOrigin);

  const oauthPkce = createOAuthPkceManager({
    now,
    openExternal: options.openExternal,
    fetchImpl,
    blockedControlOrigins: () => resolveBlockedControlOrigins(),
    lookupHost: options.lookupHost,
  });
  const authAttempts = createAuthAttemptController({
    oauthPkce,
    emitStateChanged: () => emitStateChanged(),
  });

  const handleDeepLink = async (/** @type {import('./deep-link').ParsedWisleDeepLink} */ link) => {
    if (link.route === 'auth/callback') oauthPkce.consumeDeepLinkCallback(link.rawUrl);
  };
  const deepLinkCoordinator = options.deepLinkCoordinator || createDeepLinkCoordinator({
    isLauncherPackage: options.isLauncherPackage,
    log,
    onDeepLink: handleDeepLink,
  });
  if (options.deepLinkCoordinator) deepLinkCoordinator.setHandler(handleDeepLink);

  const authEpochFence = createAuthEpochFence();
  const resolveBlockedControlOrigins = () => {
    const extra = typeof options.blockedControlOrigins === 'function'
      ? options.blockedControlOrigins()
      : options.blockedControlOrigins;
    return [
      ...getRegisteredControlOrigins(),
      cloudProxy.getBaseUrl(),
      typeof options.getAllowedProxyOrigin === 'function' ? options.getAllowedProxyOrigin() : null,
      typeof options.getControlBridgeOrigin === 'function' ? options.getControlBridgeOrigin() : null,
      ...(Array.isArray(extra) ? extra : []),
      ...getActiveGitTunnelOrigins(),
    ].filter(/** @returns {origin is string} */ (origin) => typeof origin === 'string' && origin.trim().length > 0);
  };

  const dispatcher = createTunnelDispatcher({
    accountRemote: options.accountRemote, deviceTrust, workspaceAuthority: () => authority(),
    exclusionsStore: cloudShareBridge.exclusionsStore, getCloudShareContext: getCloudShareDispatchContext,
    handoffApi: handoffSnapshot, getDeviceId: () => getCurrentDeviceState().deviceId, confirmAction: confirmNative,
    auditLog: (entry) => log(`[cloud-audit] ${JSON.stringify(entry)}`), onTasksChanged: () => emitStateChanged(),
    blockedControlOrigins: resolveBlockedControlOrigins, lookupHost: options.lookupHost, now,
  });

  const syncCoordinator = createCloudSyncCoordinator({
    apiClient, sessionStore, deviceStore,
    getActiveSession: () => activeSession,
    setActiveSession: (next) => { activeSession = next; if (!next) { spaces = []; activeSpaceId = null; } },
    getActiveSpaceId: () => activeSpaceId,
    setActiveSpaceId: (nextSpaceId) => { activeSpaceId = nextSpaceId; },
    getSessionEpoch: () => sessionEpoch,
    bumpSessionEpoch: () => { sessionEpoch += 1; credentialBroker.wipeOfflineCache('auth-epoch-bump'); planeB?.wipeVault(); return sessionEpoch; },
    nextProfileSyncSeq: () => { profileSyncSeq += 1; return profileSyncSeq; },
    syncActiveUserProfile: (me, expected, seq) => syncActiveUserProfile(me, expected, seq),
    captureExpectedSession, getState: () => getState(), emitStateChanged: () => emitStateChanged(),
    markSessionExpired: (reason) => { sessionExpired = true; sessionExpiredReason = reason; },
    bumpSubscriptionSyncVersion: () => { subscriptionSyncVersion += 1; },
    clearRuntimeCaches: () => {
      recoveryController.resetRecoveryState();
      credentialBroker.clearCache('auth-epoch-bump');
      credentialBroker.wipeOfflineCache('auth-epoch-bump');
      planeB?.wipeVault();
      linkedServersOps.clearCache();
      cloudShareBridge.reconcileAccountSession();
      planeB?.reconcileAccountSession();
    },
    stopNetworkOnExpiry: async () => {
      recoveryController.clearStartupRetryTimer();
      await Promise.all([cloudProxy.stop({ drainTimeoutMs: 300 }).catch(() => undefined), tunnelPool.stop({ keepDispatcher: false }).catch(() => undefined)]);
    },
    runInAuthEpochFence: (fn) => authEpochFence.run(fn),
    ensureDeviceConnectedIfNeeded: (expectedEpoch) => recoveryController.ensureDeviceConnectedIfNeeded(expectedEpoch),
    withFreshAuth: () => refreshManager.withFreshAuth, now, log,
  });

  const refreshManager = createRefreshTokenManager({
    getActiveSession: () => activeSession, getSessionEpoch: () => sessionEpoch,
    refreshSession: (serverOrigin, refreshToken, idempotencyKey) => apiClient.refreshSession(serverOrigin, refreshToken, idempotencyKey),
    applyRefreshedTokens: syncCoordinator.applyRefreshedTokens, onSessionExpired: syncCoordinator.handleSessionExpired, now, log,
  });

  tunnelPool = createTunnelPool({
    ...(isPlainObject(options.tunnelOptions) ? options.tunnelOptions : {}),
    dispatcher, deviceStore, deviceTrust, webSocketFactory: options.webSocketFactory, now, log,
    onStateChanged: () => emitStateChanged(),
    onHelloAck: (frame, meta) => { syncCoordinator.handleTunnelHelloAck(frame, meta); cloudShareOps.handleTunnelHelloAckForShare(meta); },
    onAccountProfileUpdated: syncCoordinator.handleAccountProfileUpdated,
    onAccountSubscriptionUpdated: syncCoordinator.handleAccountSubscriptionUpdated,
    onAccountRemoteRevoked: (frame) => options.accountRemote?.handleRevoked?.(frame),
    onStreamFrame: (frame, meta) => cloudShareOps.handleTunnelStreamFrame(frame, meta),
    onCredentialRevoked: (frame) => credentialBroker.handleCredentialRevoked(frame),
    onDisconnected: (meta) => cloudShareOps.handleTunnelDisconnectedForShare(meta),
    onTerminalState: (verdict) => cloudShareOps.handleTunnelTerminalState(verdict),
  });

  const credentialBroker = new CloudBackedCredentialProvider(/** @type {any} */ ({
    userDataDir, safeStorage: options.safeStorage, getDeviceId: () => getCurrentDeviceState().deviceId,
    resolveRefValue: options.resolveRefValue, fetchImpl, blockedControlOrigins: resolveBlockedControlOrigins,
    lookupHost: options.lookupHost, now, withFreshAuth: refreshManager.withFreshAuth,
    getSession: () => (activeSession ? { serverOrigin: activeSession.serverOrigin, accessToken: activeSession.accessToken, activeSpaceId, userId: activeSession.userId } : null),
  }));

  const cloudProxy = createCloudProxyServer({
    fetchImpl, getAllowedOrigin: options.getAllowedProxyOrigin, blockedControlOrigins: resolveBlockedControlOrigins,
    lookupHost: options.lookupHost, ensureFreshSession: refreshManager.ensureFreshSession,
    refreshAfterUnauthorized: refreshManager.refreshAfterUnauthorized,
    getSession: () => (activeSession ? { serverOrigin: activeSession.serverOrigin, accessToken: activeSession.accessToken, userId: activeSession.userId, sessionEpoch } : null),
  });

  function getCurrentDeviceState() {
    if (!activeSpaceId) {
      return {
        state: DEVICE_STATES.UNPAIRED, reason: activeSession ? 'no-active-space' : 'not-signed-in',
        deviceId: null, serverId: null, minClientVersion: null, matchedUserId: activeSession ? activeSession.userId : null,
      };
    }
    const { deviceSecret: _omit, ...publicState } = deviceStore.getDeviceState({
      serverOrigin: activeSession ? activeSession.serverOrigin : serverConfig.serverOrigin,
      spaceId: activeSpaceId, currentUserId: activeSession ? activeSession.userId : null, clientVersion, includeSecret: false,
    });
    return publicState;
  }

  function activeShellWork() { return [...dispatcher.activeShellWork(), ...Array.from(activeHandoffTasks.values())]; }
  function getActiveTunnelFilter() {
    return {
      serverOrigin: activeSession ? activeSession.serverOrigin : serverConfig.serverOrigin,
      subject: activeSession ? activeSession.userId : undefined,
      spaceId: activeSpaceId || undefined,
    };
  }
  function getActiveTunnelState() { return tunnelPool.getActivePartitionState(getActiveTunnelFilter()); }

  function getState() {
    const { signInPending, pendingAuthorizeUrl } = authAttempts.getPendingState();
    const tunnelSnap = getActiveTunnelState();
    const shareStatus = cloudShareBridge.getStatus();
    return {
      ...formatCloudRuntimeState({
        activeSession, signInPending, pendingAuthorizeUrl, officialOrigin, serverConfig, serverInfo,
        spaces, activeSpaceId, deviceState: getCurrentDeviceState(), trust: deviceTrust.load(),
        tunnelConnected: Boolean(tunnelSnap.connected),
        activeTunnelTasks: activeSession ? activeShellWork().filter(task => task.spaceId === activeSpaceId || task.spaceId === getAccountHubSpaceId()) : [],
        proxyBaseUrl: cloudProxy.getBaseUrl(), sessionExpired, sessionExpiredReason, subscriptionSyncVersion,
      }),
      machineId: cloudShareBridge.machineId,
      cloudShare: shareStatus,
      cloudShareState: shareStatus,
      profileSync: planeB ? planeB.accountProfileSync.getStatus() : undefined,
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
    apiClient, deviceStore, tunnelPool, clientVersion, getCurrentDeviceState, getState, emitStateChanged,
    getActiveSession: () => activeSession, getActiveSpaceId: () => activeSpaceId,
    setActiveSpaceId: (nextSpaceId) => { activeSpaceId = nextSpaceId; },
    getServerOrigin: () => serverConfig.serverOrigin, getServerInfo: () => serverInfo,
    getSessionEpoch: () => sessionEpoch, nextProfileSyncSeq: () => { profileSyncSeq += 1; return profileSyncSeq; },
    syncActiveUserProfile: (me, expected, seq) => syncActiveUserProfile(me, expected, seq),
    withFreshAuth: refreshManager.withFreshAuth,
  });
  const { ensureDeviceConnected, confirmForeignDevice, repairDevice, listDevices, revokeDevice: baseRevokeDevice } = deviceOps;

  cloudShareOps = createCloudShareRuntimeOps({
    apiClient, deviceStore, deviceTrust, tunnelPool, credentialBroker, cloudShareBridge, refreshManager,
    ensureDeviceConnected,
    onTerminalWipe: () => planeB?.wipeVault(),
    getActiveSession: () => activeSession,
    getActiveSpaceId: () => activeSpaceId,
    getAccountHubSpaceId,
    getServerOrigin: () => serverConfig.serverOrigin,
    getServerInfo: () => serverInfo,
    getClientVersion: () => clientVersion,
    getState, emitStateChanged, log,
  });

  /** @param {{ deviceId: string, reason?: 'revoked' | 'second-factor' }} payload */
  async function revokeDevice(payload) {
    const res = await baseRevokeDevice(payload);
    cloudShareOps.checkDeviceStateForCredentialWipe(getCurrentDeviceState());
    return res;
  }

  const recoveryController = createCloudRecoveryController({
    startupRetryBaseMs, startupRetryMaxMs, resumeThrottleMs, apiClient,
    setServerInfo: (info, ep) => { if (sessionEpoch === ep) serverInfo = info; },
    cloudProxy,
    tunnelClient: { getState: () => getActiveTunnelState(), forceReconnect: cloudShareOps.forceReconnectDualPartitions },
    syncCoordinator, refreshManager,
    getActiveSession: () => activeSession,
    getActiveSpaceId: () => activeSpaceId,
    getAccountHubSpaceId,
    getSpacesCount: () => spaces.length,
    getSessionEpoch: () => sessionEpoch,
    nextProfileSyncSeq: () => { profileSyncSeq += 1; return profileSyncSeq; },
    syncActiveUserProfile: (me, expected, seq) => syncActiveUserProfile(me, expected, seq),
    getCurrentDeviceState,
    ensureDeviceConnected: cloudShareOps.ensureDualPartitionsConnected,
    getState, emitStateChanged, now, log,
  });

  /** @param {Record<string, any> | null | undefined} me @param {{ serverOrigin: string, userId?: string | null, sessionEpoch?: number } | null} [expectedSession] @param {number | null} [expectedProfileSeq] */
  function syncActiveUserProfile(me, expectedSession = null, expectedProfileSeq = null) {
    if (expectedProfileSeq !== null && expectedProfileSeq !== profileSyncSeq) return false;
    if (!matchesExpectedSession(activeSession, expectedSession, sessionEpoch) || !activeSession) return false;
    const synced = computeNextSpacesSync(spaces, activeSpaceId, me);
    spaces = synced.spaces;
    activeSpaceId = synced.activeSpaceId;
    const nextHubId = synced.accountHubSpaceId ?? activeSession.accountHubSpaceId ?? null;
    const profile = computeNextUserProfile(activeSession, me?.user, activeSpaceId);
    const hubChanged = (activeSession.accountHubSpaceId || null) !== nextHubId;
    if (profile.changed || activeSession.activeSpaceId !== (activeSpaceId || '') || hubChanged) {
      activeSession = sessionStore.save({ ...profile.nextSession, activeSpaceId: activeSpaceId || '', accountHubSpaceId: nextHubId });
    }
    return profile.changed || synced.changed || hubChanged;
  }

  /** @param {string} serverOrigin @param {Record<string, any>} authPayload @param {string | null} [preferredSpaceId] @param {number | null} [expectedGen] */
  async function completeSignIn(serverOrigin, authPayload, preferredSpaceId = null, expectedGen = null) {
    const cleanOrigin = normalizeServerOrigin(serverOrigin);
    const accessToken = normalizeNonEmptyId(authPayload.accessToken, 'accessToken', 16_384);
    const { user, resolvedSpaces, defaultSpace, accountHubSpaceId } = await resolveSignInProfile(apiClient, cleanOrigin, accessToken, authPayload);
    if (expectedGen !== null) authAttempts.assertCurrent(expectedGen);
    const userId = normalizeNonEmptyId(user?.id, 'user.id', 256);
    const chosenSpaceId = pickInitialSpaceId(preferredSpaceId, defaultSpace, resolvedSpaces);
    if (expectedGen !== null) authAttempts.commitIfCurrent(expectedGen);

    syncCoordinator.clearDebounceTimers();
    recoveryController.resetRecoveryState();
    if (tunnelPool.listPartitions().length > 0) {
      await tunnelPool.stop({ keepDispatcher: true });
    }
    const signedInEpoch = await authEpochFence.run(() => {
      sessionEpoch += 1;
      sessionExpired = false;
      sessionExpiredReason = '';
      credentialBroker.clearCache('account-switch');
      credentialBroker.wipeOfflineCache('account-switch');
      planeB?.wipeVault();
      if (cleanOrigin !== serverConfig.serverOrigin) {
        serverConfig = saveServerPreference(userDataDir, resolveSessionServerMode(cleanOrigin, officialOrigin), cleanOrigin);
        serverInfo = null;
      }
      activeSession = sessionStore.save(buildSignedInSessionRecord({
        serverOrigin: cleanOrigin, userId, user, accessToken, authPayload, activeSpaceId: chosenSpaceId, accountHubSpaceId, now,
      }));
      spaces = resolvedSpaces.map(normalizeSpaceSummary);
      activeSpaceId = chosenSpaceId;
      profileSyncSeq += 1;
      return sessionEpoch;
    });
    cloudShareBridge.reconcileAccountSession();
    planeB?.reconcileAccountSession();
    linkedServersOps.reconcileAccountCache({ serverOrigin: cleanOrigin, userId });

    await cloudProxy.start();
    try {
      const info = await apiClient.getServerInfo(cleanOrigin);
      if (sessionEpoch === signedInEpoch) serverInfo = info;
    } catch {
      // Non-fatal if /server-info is unreachable after auth token exchange.
    }
    await recoveryController.connectDeviceAfterSignIn(signedInEpoch);
    emitStateChanged();
    return getState();
  }

  async function start() {
    activeSession = loadInitialSessionFailClosed(deviceTrust, sessionStore, log);
    if (activeSession) {
      recoveryController.resetRecoveryState();
      sessionEpoch += 1;
      const startupEpoch = sessionEpoch;
      sessionExpired = false;
      sessionExpiredReason = '';
      serverConfig = {
        mode: resolveSessionServerMode(activeSession.serverOrigin, officialOrigin),
        serverOrigin: activeSession.serverOrigin,
      };
      activeSpaceId = activeSession.activeSpaceId || null;
      await cloudProxy.start();
      await recoveryController.recoverStartupSession(startupEpoch);
      void phase2Ops.reconcilePendingSwitchesOnBoot().catch(() => undefined);
    }
    await deepLinkCoordinator.flush();
    emitStateChanged();
    return getState();
  }

  async function stop() {
    syncCoordinator.clearDebounceTimers();
    recoveryController.resetRecoveryState();
    cloudShareBridge.dispose();
    await authAttempts.invalidate();
    await tunnelPool.stop({ keepDispatcher: false });
    await cloudProxy.stop();
    phase2Ops.closeLedger();
    emitStateChanged();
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
    // A connection test must not re-label or disconnect the current account.
    if (activeSession && activeSession.serverOrigin !== targetOrigin) {
      return { ...getState(), probedServerInfo: probedInfo };
    }
    await authEpochFence.run(() => {
      serverConfig = saveServerPreference(userDataDir, mode, targetOrigin);
      serverInfo = probedInfo;
      recoveryController.resetRecoveryState();
      credentialBroker.wipeOfflineCache('origin-switch');
      planeB?.wipeVault();
      sessionEpoch += 1;
      profileSyncSeq += 1;
    });
    cloudShareBridge.reconcileAccountSession();
    planeB?.reconcileAccountSession();
    emitStateChanged();
    return getState();
  }

  /** @param {string | undefined} requestedOrigin */
  function resolveAuthTargetOrigin(requestedOrigin) {
    if (activeSession) return normalizeServerOrigin(requestedOrigin?.trim() || activeSession.serverOrigin);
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
      if (!activeSession || activeSession.serverOrigin === targetOrigin) serverInfo = probedInfo;
      if (requireOAuthEnabled && probedInfo?.oauth?.enabled === false) {
        throw createCloudError('OAUTH_UNAVAILABLE', '当前服务器未开启浏览器授权登录，请使用账号密码登录');
      }
      authAttempts.enterBrowserWait(gen);
      const authOutcome = await oauthPkce.authenticateWithBrowser({
        ...buildAuthOptions({ targetOrigin, serverInfo: probedInfo }),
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
    recoveryController.resetRecoveryState();
    await authAttempts.invalidate();
    const previousSession = await authEpochFence.run(() => {
      const prev = activeSession;
      credentialBroker.clearCache('sign-out');
      credentialBroker.wipeOfflineCache('sign-out');
      planeB?.wipeVault();
      cloudShareOps.safeRevokeOwnerLiveShareGrant();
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
      return prev;
    });
    cloudShareBridge.reconcileAccountSession();
    planeB?.reconcileAccountSession();
    emitStateChanged();
    await Promise.all([
      cloudProxy.stop({ drainTimeoutMs: 300 }),
      tunnelPool.stop({ keepDispatcher: false }),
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

  const { setTrustMode, resetTrustAfterTamper, grantStanding, revokeStanding } = createCloudTrustOps({
    deviceTrust, tunnelPool, apiClient, refreshManager, authority, emitStateChanged, getState, log,
    getActiveSession: () => activeSession, getActiveSpaceId: () => activeSpaceId,
  });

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
    apiClient, ledgerFile: path.join(userDataDir, 'cloud-dispatch-budget.sqlite'),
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
    getDeviceId: () => getCurrentDeviceState().deviceId,
    whaleCodec: options.whaleCodec,
    getBudgetLimitUsd: options.getBudgetLimitUsd,
    clientVersion,
    now,
    log,
  });

  const workspaceMoveCoordinator = createWorkspaceMoveCoordinator({
    stagingRoot: userDataDir, authEpochFence, fetchImpl, blockedControlOrigins: resolveBlockedControlOrigins,
    lookupHost: options.lookupHost, getActiveSpaceId: () => activeSpaceId, workspaceAuthority: authority(), now,
    getAuthState: () => ({
      authEpoch: sessionEpoch, signedIn: Boolean(activeSession), accountId: activeSession?.userId || null,
      serverOrigin: activeSession?.serverOrigin || null, accessToken: activeSession?.accessToken || null,
    }),
    dshHome: typeof options.dshHome === 'string' && options.dshHome.trim() ? options.dshHome.trim() : (tryGetDesktopDshHome() || undefined),
  });
  const readDriveSession = () => (activeSession ? { serverOrigin: activeSession.serverOrigin, accessToken: activeSession.accessToken, activeSpaceId } : null);
  const spaceDriveSync = createSpaceDriveSyncClient({
    fetchImpl, withFreshAuth: refreshManager.withFreshAuth, blockedControlOrigins: resolveBlockedControlOrigins, lookupHost: options.lookupHost, getSession: readDriveSession,
  });
  planeB = initRuntimePlaneBServices({
    userDataDir, safeStorage: options.safeStorage, apiClient, withFreshAuth: refreshManager.withFreshAuth, spaceDriveSync,
    getDshHome: () => (typeof options.dshHome === 'string' && options.dshHome.trim() ? options.dshHome.trim() : tryGetDesktopDshHome()),
    getActiveSession: () => activeSession, getAccountHubSpaceId,
    onRoutingSynced: () => credentialBroker.loadPersistedRouting(), emitStateChanged, now, log,
  });
  const spaceWorkers = createSpaceWorkers({
    apiClient, withFreshAuth: refreshManager.withFreshAuth,
    getContext: () => {
      const active = spaces.find(space => (space.id || space.spaceId) === activeSpaceId);
      return activeSession && active && activeSpaceId ? { spaceId: activeSpaceId, role: active.role, epoch: sessionEpoch } : null;
    },
  });

  const workerMetering = createCloudWorkerMeteringController({
    stopWorker: spaceWorkers.stopMeteredWorker, recordMeteringEvent: phase2Ops.recordMeteringEvent,
    getBillingScope: phase2Ops.billingScope,
    handleCloudBilling: phase2Ops.handleCloudBilling, getAuthoritativeReservation: phase2Ops.getDispatchReservation,
    fetchImpl, getSession: readDriveSession, blockedControlOrigins: resolveBlockedControlOrigins, lookupHost: options.lookupHost, now,
  });

  const getDesktopCloudStatus = () => formatDesktopCloudStatus(getState());

  const linkedServersOps = createLinkedServersOps({
    userDataDir, officialOrigin, fetchImpl, blockedControlOrigins: resolveBlockedControlOrigins,
    lookupHost: options.lookupHost, getActiveSession: () => activeSession, getSessionEpoch: () => sessionEpoch,
    withFreshAuth: refreshManager.withFreshAuth, setServer, now,
    signInOAuth: opts => signInOAuth({ ...opts, serverOrigin: officialOrigin }),
    signInExternalOAuth: phase2Ops.signInExternalOAuth,
  });

  function buildHandoffContext() {
    return {
      session: activeSession
        ? { serverOrigin: activeSession.serverOrigin, accessToken: activeSession.accessToken, userId: activeSession.userId, sessionEpoch }
        : null,
      sessionEpoch, getActiveSession: () => activeSession, getSessionEpoch: () => sessionEpoch,
      getActiveSpaceId: () => activeSpaceId,
      withFreshAuth: refreshManager.withFreshAuth, authority: authority(), apiClient, trackTask: trackHandoffTask, confirmNative,
    };
  }

  const withAuth = refreshManager.withFreshAuth;
  return {
    ...spaceWorkers,
    controlAccountRemote: options.accountRemote?.control,
    accountRemote: (/** @type {string} */ d, /** @type {Record<string, string>} */ b) => withAuth(a => apiClient.accountRemote(a, d, b)),
    accountRemoteAccess: () => withAuth(a => apiClient.accountRemoteAccess(a)),
    createAccountRemoteInvitation: (/** @type {Record<string, any>} */ b) => withAuth(a => apiClient.createAccountRemoteInvitation(a, b)),
    revokeAccountRemoteInvitation: (/** @type {string} */ id) => withAuth(a => apiClient.revokeAccountRemoteInvitation(a, id)),
    acceptAccountRemoteInvitation: (/** @type {{ code: string }} */ b) => withAuth(a => apiClient.acceptAccountRemoteInvitation(a, b)),
    revokeAccountRemoteGrant: (/** @type {string} */ id) => withAuth(a => apiClient.revokeAccountRemoteGrant(a, id)),
    start, stop, getState, syncProfile: syncCoordinator.syncProfile, reconnect: recoveryController.reconnect,
    handleSystemResume: recoveryController.handleSystemResume, handleSystemSuspend: cloudShareOps.handleSystemSuspend, handleHarnessOriginChange: cloudShareOps.handleHarnessOriginChange,
    cloudShareGet: cloudShareOps.cloudShareGet, cloudShareSet: cloudShareOps.cloudShareSet, resolveWorkspaceGitRemotes,
    cloudShareStatus: cloudShareOps.cloudShareStatus, cloudShareSetExclusion: cloudShareOps.cloudShareSetExclusion,
    cloudProfileSyncGet: planeB.cloudProfileSyncGet, cloudProfileSyncSet: planeB.cloudProfileSyncSet, cloudProfileSyncNow: planeB.cloudProfileSyncNow,
    accountProfileSync: planeB.accountProfileSync, e2eeVault: planeB.e2eeVault,
    cloudShareBridge, listAuthProviders: phase2Ops.listAuthProviders,
    signInExternalOAuth: phase2Ops.signInExternalOAuth, getBillingSummary: phase2Ops.getBillingSummary,
    handleCloudBilling: phase2Ops.handleCloudBilling, redeemSubscriptionCode: phase2Ops.redeemSubscriptionCode,
    setSpaceSandboxConfig: phase2Ops.setSpaceSandboxConfig, exportSessionToCloud: phase2Ops.exportSessionToCloud,
    importSessionFromCloud: phase2Ops.importSessionFromCloud, startSwitch: phase2Ops.startSwitch, getSwitch: phase2Ops.getSwitch,
    listPendingSwitches: phase2Ops.listPendingSwitches, reconcilePendingSwitchesOnBoot: phase2Ops.reconcilePendingSwitchesOnBoot,
    listLinkedServers: linkedServersOps.listLinkedServers, createLinkedServer: linkedServersOps.createLinkedServer,
    updateLinkedServer: linkedServersOps.updateLinkedServer, rotateLinkedServerSecret: linkedServersOps.rotateLinkedServerSecret,
    deleteLinkedServer: linkedServersOps.deleteLinkedServer, switchLinkedServer: linkedServersOps.switchLinkedServer, getDesktopCloudStatus,
    handleDesktopCredentialRequest: (/** @type {any} */ req) => credentialBroker.handleDesktopControlRequest(req, { spaceId: activeSpaceId }),
    setServer, signInOAuth, cancelSignIn, signInPassword, signOut, confirmForeignDevice, repairDevice, listDevices, revokeDevice,
    setTrustMode, resetTrustAfterTamper, grantStanding, revokeStanding,
    listSyncedCredentials: (/** @type {{ spaceId?: string }} */ opts = {}) => credentialBroker.listSyncedCredentials(opts),
    setCredentialSync: (/** @type {any} */ payload) => credentialBroker.setCredentialSync(payload),
    setModelRouting: (/** @type {{ spaceId?: string, policy: Record<string, any> }} */ p) => { const u = credentialBroker.setModelRouting(p); emitStateChanged(); return u; },
    handoffToLocal: (/** @type {Record<string, any>} */ payload) => performHandoffToLocal(buildHandoffContext(), payload),
    handoffToCloud: (/** @type {Record<string, any>} */ payload) => performHandoffToCloud(buildHandoffContext(), payload),
    moveWorkspace: workspaceMoveCoordinator.moveWorkspace, spaceDriveSync, workerMetering, authEpochFence,
    getBlockedControlOrigins: resolveBlockedControlOrigins, onStateChanged, activeShellWork, setAdmissionPaused: dispatcher.setAdmissionPaused,
    deepLinkCoordinator, credentialBroker, cloudProxy, tunnelPool, tunnelClient: tunnelPool, deviceStore, deviceTrust, sessionStore,
  };
}

module.exports = { createCloudRuntime };
