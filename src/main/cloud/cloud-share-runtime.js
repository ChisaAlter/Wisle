'use strict';

/**
 * Runtime glue for Account Hub dual-partition lifecycle, `cloudShareSet` /
 * `cloudShareSetExclusion`, `Owner Live-Share Run Grant` mint/revoke, and
 * `credentialBroker` security-event offline-cache wiping (`cloud-share-runtime.js`).
 * Extracted from `cloud-runtime.js` to keep `cloud-runtime.js` strictly <= 800 lines.
 */

const wsPkg = require('ws');
const { DEVICE_STATES } = require('./device-store');
const { createCloudError, isPlainObject } = require('./crypto-envelope');
const { SHARE_CAPABILITIES, createCloudShareBridge } = require('./cloud-share-bridge');
const { OWNER_LIVE_SHARE_RUN_METHODS } = require('./trust-policy');
const { createAccountProfileSync } = require('./account-profile-sync');
const { createE2eeVault } = require('./e2ee-vault');

const DefaultHarnessWebSocket = wsPkg.WebSocket || wsPkg;

const TERMINAL_WIPE_DEVICE_STATES = Object.freeze(new Set([
  DEVICE_STATES.TOMBSTONE,
  DEVICE_STATES.FOREIGN,
  DEVICE_STATES.STOPPED,
]));

/** @param {unknown} v @returns {string} */
function cleanStr(v) { return typeof v === 'string' ? v.trim() : ''; }

/**
 * Resolve a constructible WebSocket implementation for loopback Harness WS fallback.
 * Supports explicit constructor (`harnessWebSocketImpl`), factory function (`webSocketFactory`),
 * and defaults to the real `ws` constructor when neither is injected.
 * @param {any} impl
 * @returns {any}
 */
function resolveHarnessWebSocketImpl(impl) {
  if (typeof impl !== 'function') return DefaultHarnessWebSocket;
  if (impl.prototype && typeof impl.prototype === 'object') return impl;
  return function HarnessWebSocketAdapter(/** @type {string} */ url, /** @type {any} */ opts) {
    return impl(url, opts);
  };
}

/**
 * Create a live workspace-authority proxy delegating to `getAuthority()` so
 * `deviceTrust` and `tunnel-dispatch` share one dynamic exclusion-wrapped authority.
 * @param {() => any} getAuthority
 */
function createLiveAuthorityProxy(getAuthority) {
  return {
    authorizedRoot: () => getAuthority().authorizedRoot(),
    authorizedRoots: () => getAuthority().authorizedRoots(),
    resolveAuthorizedCwd: (/** @type {unknown} */ c) => getAuthority().resolveAuthorizedCwd(c),
    resolveInside: (/** @type {unknown} */ cwd, /** @type {unknown} */ rel) => getAuthority().resolveInside(cwd, rel),
  };
}

/**
 * Create Account Hub partition & Cloud Share orchestration helpers for `cloud-runtime.js`.
 * @param {{
 *   apiClient: any,
 *   deviceStore: any,
 *   deviceTrust: any,
 *   tunnelPool: any,
 *   credentialBroker: any,
 *   cloudShareBridge: ReturnType<import('./cloud-share-bridge').createCloudShareBridge>,
 *   refreshManager: { withFreshAuth: <T>(fn: (s: { serverOrigin: string, accessToken: string }) => Promise<T>) => Promise<T> },
 *   ensureDeviceConnected: (opts?: { spaceId?: string }) => Promise<void>,
 *   onTerminalWipe?: (reason: string) => void,
 *   getActiveSession: () => import('./session-store').CloudSessionRecord | null,
 *   getActiveSpaceId: () => string | null,
 *   getAccountHubSpaceId: () => string | null,
 *   getServerOrigin: () => string,
 *   getServerInfo: () => Record<string, any> | null,
 *   getClientVersion: () => string,
 *   getState: () => any,
 *   emitStateChanged: () => void,
 *   log: (line: string) => void,
 * }} deps
 */
function createCloudShareRuntimeOps(deps) {
  /** @param {string | null | undefined} spaceId */
  function getDeviceStateForSpace(spaceId) {
    const active = deps.getActiveSession();
    const cleanSpace = cleanStr(spaceId);
    if (!cleanSpace) {
      return { state: DEVICE_STATES.UNPAIRED, deviceId: null, reason: active ? 'no-space' : 'not-signed-in' };
    }
    const { deviceSecret: _omit, ...pub } = deps.deviceStore.getDeviceState({
      serverOrigin: active ? active.serverOrigin : deps.getServerOrigin(),
      spaceId: cleanSpace,
      currentUserId: active ? active.userId : null,
      clientVersion: deps.getClientVersion(),
      includeSecret: false,
    });
    return pub;
  }

  function getHubTunnelFilter() {
    const active = deps.getActiveSession();
    const hubSpaceId = deps.getAccountHubSpaceId();
    return {
      serverOrigin: active ? active.serverOrigin : deps.getServerOrigin(),
      subject: active ? active.userId : undefined,
      spaceId: hubSpaceId || undefined,
    };
  }

  function isHubTunnelConnected() {
    const hubSpaceId = deps.getAccountHubSpaceId();
    if (!hubSpaceId) return false;
    return Boolean(deps.tunnelPool.getActivePartitionState(getHubTunnelFilter()).connected);
  }

  /** Ensure both `activeSpaceId` and dedicated verified `accountHubSpaceId` tunnel partitions are connected. */
  async function ensureDualPartitionsConnected() {
    const activeSpaceId = deps.getActiveSpaceId();
    const hubSpaceId = deps.getAccountHubSpaceId();
    if (activeSpaceId) {
      await deps.ensureDeviceConnected({ spaceId: activeSpaceId });
      checkDeviceStateForCredentialWipe(getDeviceStateForSpace(activeSpaceId));
    }
    if (hubSpaceId && hubSpaceId !== activeSpaceId) {
      const hubDev = getDeviceStateForSpace(hubSpaceId);
      const hubSnap = deps.tunnelPool.getActivePartitionState(getHubTunnelFilter());
      const hubAlreadyConnected = Boolean(
        hubDev.state === DEVICE_STATES.ACTIVE
        && hubDev.deviceId
        && hubSnap.connected
        && hubSnap.deviceId === hubDev.deviceId,
      );
      if (!hubAlreadyConnected) {
        await deps.ensureDeviceConnected({ spaceId: hubSpaceId });
      }
      checkDeviceStateForCredentialWipe(getDeviceStateForSpace(hubSpaceId));
    }
  }

  /** Force-reconnect both `activeSpaceId` and dedicated `accountHubSpaceId` tunnel partitions on OS resume. */
  function forceReconnectDualPartitions() {
    const active = deps.getActiveSession();
    const serverOrigin = active ? active.serverOrigin : deps.getServerOrigin();
    const subject = active ? active.userId : undefined;
    const activeSpaceId = deps.getActiveSpaceId();
    const hubSpaceId = deps.getAccountHubSpaceId();
    const spaceIds = Array.from(new Set([activeSpaceId, hubSpaceId].filter(Boolean)));
    let anyReconnected = false;
    for (const spaceId of spaceIds) {
      if (deps.tunnelPool.forceReconnect({ serverOrigin, subject, spaceId })) {
        anyReconnected = true;
      }
    }
    return anyReconnected;
  }

  /** Wipe `credentialBroker` offline cache + E2EE vault + revoke live-share grant if device enters `tombstone`/`foreign`/`stopped`. @param {Record<string, any> | null | undefined} devState */
  function checkDeviceStateForCredentialWipe(devState) {
    const state = devState?.state;
    if (!state || !TERMINAL_WIPE_DEVICE_STATES.has(state)) return;
    deps.credentialBroker.wipeOfflineCache(`device-${state}`);
    deps.onTerminalWipe?.(`device-${state}`);
    if (state === DEVICE_STATES.TOMBSTONE) {
      safeRevokeOwnerLiveShareGrant();
      if (deps.cloudShareBridge.isEnabled()) {
        void deps.cloudShareBridge.setConfig({ enabled: false }).catch(() => undefined);
      }
    }
  }

  function safeRevokeOwnerLiveShareGrant() {
    try {
      const loaded = deps.deviceTrust.load();
      if (loaded.ownerLiveShareRunGrant && !loaded.tamperDetected && !loaded.keychainUnavailable) {
        deps.deviceTrust.revokeOwnerLiveShareRun();
      }
    } catch {
      /* fail-closed: trust may be uninitialized or locked */
    }
  }

  /** @param {string} hubSpaceId @param {string} hubDeviceId @param {boolean} enabled */
  async function syncRemoteCloudShareFlag(hubSpaceId, hubDeviceId, enabled) {
    if (!hubSpaceId || !hubDeviceId || typeof deps.apiClient.setDeviceCloudShare !== 'function') return;
    try {
      await deps.refreshManager.withFreshAuth(({ serverOrigin, accessToken }) => deps.apiClient.setDeviceCloudShare(
        serverOrigin,
        accessToken,
        hubSpaceId,
        hubDeviceId,
        { enabled, machineId: deps.cloudShareBridge.machineId, shareCapabilities: [...SHARE_CAPABILITIES] },
      ));
    } catch (err) {
      deps.log(`cloud-share REST sync warning: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  /** @param {string} hubSpaceId @param {string} userId @param {boolean} currentlyEnabled */
  async function ensureOwnerLiveShareRunGrant(hubSpaceId, userId, currentlyEnabled) {
    const existingGrant = deps.deviceTrust.load().ownerLiveShareRunGrant;
    const existingMethods = Array.isArray(existingGrant?.allowedMethods) ? new Set(existingGrant.allowedMethods) : null;
    const hasAllRequiredMethods = Boolean(
      existingMethods
      && [...OWNER_LIVE_SHARE_RUN_METHODS].every((m) => existingMethods.has(m)),
    );
    const grantMatches = Boolean(
      existingGrant
      && hasAllRequiredMethods
      && (!existingGrant.spaceId || existingGrant.spaceId === hubSpaceId)
      && (!existingGrant.userId || existingGrant.userId === userId)
      && (!existingGrant.machineId || existingGrant.machineId === deps.cloudShareBridge.machineId),
    );
    if (!currentlyEnabled || !grantMatches) {
      await deps.deviceTrust.grantOwnerLiveShareRun({
        spaceId: hubSpaceId, userId, machineId: deps.cloudShareBridge.machineId,
      });
    }
  }

  /** @param {Record<string, any>} payload @param {import('./session-store').CloudSessionRecord | null} active @param {boolean} currentlyEnabled */
  async function enableCloudSharing(payload, active, currentlyEnabled) {
    if (!active) throw createCloudError('CLOUD_NOT_SIGNED_IN', 'Sign in before enabling Cloud Sharing');
    if (deps.getServerInfo()?.capabilities?.cloudSharing === false) {
      throw createCloudError('CLOUD_SHARING_UNSUPPORTED', 'Server does not support Cloud Sharing');
    }
    const hubSpaceId = deps.getAccountHubSpaceId();
    if (!hubSpaceId) {
      throw createCloudError('ACCOUNT_HUB_UNAVAILABLE', 'Verified personal Account Hub space is required for Cloud Sharing');
    }
    if (deps.cloudShareBridge.exclusionsStore.isCorrupt()) {
      throw createCloudError('EXCLUSIONS_CORRUPT', 'Local exclusions list is corrupted; reset before enabling Cloud Sharing');
    }
    let hubDev = getDeviceStateForSpace(hubSpaceId);
    if (hubDev.state !== DEVICE_STATES.ACTIVE) {
      await deps.ensureDeviceConnected({ spaceId: hubSpaceId });
      hubDev = getDeviceStateForSpace(hubSpaceId);
    }
    checkDeviceStateForCredentialWipe(hubDev);
    if (hubDev.state !== DEVICE_STATES.ACTIVE) {
      throw createCloudError('DEVICE_NOT_ACTIVE', `Account Hub device must be active to enable Cloud Sharing (state=${hubDev.state})`);
    }
    await ensureOwnerLiveShareRunGrant(hubSpaceId, active.userId, currentlyEnabled);
    const status = await deps.cloudShareBridge.setConfig(payload);
    if (hubDev.deviceId) await syncRemoteCloudShareFlag(hubSpaceId, hubDev.deviceId, true);
    deps.emitStateChanged();
    return { ...status, cloudShare: status, state: deps.getState() };
  }

  /** @param {Record<string, any>} payload */
  async function cloudShareSet(payload) {
    if (!isPlainObject(payload)) {
      throw createCloudError('VALIDATION_ERROR', 'cloudShareSet payload must be an object');
    }
    const active = deps.getActiveSession();
    const currentlyEnabled = deps.cloudShareBridge.isEnabled();
    const nextEnabled = typeof payload.enabled === 'boolean' ? payload.enabled : currentlyEnabled;
    if (nextEnabled) return await enableCloudSharing(payload, active, currentlyEnabled);

    safeRevokeOwnerLiveShareGrant();
    const status = await deps.cloudShareBridge.setConfig({ ...payload, enabled: false });
    const hubSpaceId = deps.getAccountHubSpaceId();
    const hubDev = hubSpaceId ? getDeviceStateForSpace(hubSpaceId) : null;
    if (active && hubSpaceId && hubDev?.deviceId) {
      await syncRemoteCloudShareFlag(hubSpaceId, hubDev.deviceId, false);
    }
    deps.emitStateChanged();
    return { ...status, cloudShare: status, state: deps.getState() };
  }

  /** @param {Record<string, any>} payload */
  async function cloudShareSetExclusion(payload) {
    const status = await deps.cloudShareBridge.setExclusion(payload);
    deps.emitStateChanged();
    return { ...status, cloudShare: status };
  }

  /** Handle tunnel `device.hello_ack` for the dedicated Account Hub partition. @param {Record<string, any>} meta */
  function handleTunnelHelloAckForShare(meta) {
    const hubSpaceId = deps.getAccountHubSpaceId();
    if (hubSpaceId && meta?.spaceId === hubSpaceId) {
      void (async () => {
        const active = deps.getActiveSession();
        if (deps.cloudShareBridge.isEnabled() && active) {
          await ensureOwnerLiveShareRunGrant(hubSpaceId, active.userId, true).catch((err) => {
            deps.log(`cloud-share grant upgrade warning: ${err instanceof Error ? err.message : String(err)}`);
          });
        }
        await deps.cloudShareBridge.handleHubConnected();
      })().catch((err) => {
        deps.log(`cloud-share hub connect sync failed: ${err instanceof Error ? err.message : String(err)}`);
      });
    }
  }

  /** Handle tunnel partition disconnect for the dedicated Account Hub partition. @param {Record<string, any>} meta */
  function handleTunnelDisconnectedForShare(meta) {
    const hubSpaceId = deps.getAccountHubSpaceId();
    if (!hubSpaceId || meta?.spaceId === hubSpaceId) {
      deps.cloudShareBridge.handleHubDisconnected(cleanStr(meta?.reason) || 'hub-disconnected');
    }
  }

  /** Handle inbound stream frames (`stream.open`/`stream.cancel`) on the Account Hub partition. @param {Record<string, any>} frame @param {Record<string, any>} meta */
  function handleTunnelStreamFrame(frame, meta) {
    const hubSpaceId = deps.getAccountHubSpaceId();
    if (!hubSpaceId || meta?.spaceId !== hubSpaceId) return;
    deps.cloudShareBridge.handleIncomingStreamFrame(frame);
  }

  /** Handle terminal verdicts (`tombstone`/`stopped`) from any tunnel partition. @param {Record<string, any>} verdict */
  function handleTunnelTerminalState(verdict) {
    if (!verdict || !TERMINAL_WIPE_DEVICE_STATES.has(verdict.terminalState)) return;
    deps.credentialBroker.wipeOfflineCache(`tunnel-${verdict.terminalState}`);
    deps.onTerminalWipe?.(`tunnel-${verdict.terminalState}`);
    if (verdict.terminalState === DEVICE_STATES.TOMBSTONE) {
      safeRevokeOwnerLiveShareGrant();
      if (deps.cloudShareBridge.isEnabled()) {
        void deps.cloudShareBridge.setConfig({ enabled: false }).catch(() => undefined);
      }
    }
  }

  return {
    getDeviceStateForSpace,
    getHubTunnelFilter,
    isHubTunnelConnected,
    ensureDualPartitionsConnected,
    forceReconnectDualPartitions,
    checkDeviceStateForCredentialWipe,
    safeRevokeOwnerLiveShareGrant,
    cloudShareGet: () => deps.cloudShareBridge.getStatus(),
    cloudShareStatus: () => deps.cloudShareBridge.getStatus(),
    cloudShareSet,
    cloudShareSetExclusion,
    handleSystemSuspend: () => deps.cloudShareBridge.handleSystemSuspend(),
    handleHarnessOriginChange: (/** @type {string | null | undefined} */ origin) => deps.cloudShareBridge.handleHarnessOriginChange(origin),
    handleTunnelHelloAckForShare,
    handleTunnelDisconnectedForShare,
    handleTunnelStreamFrame,
    handleTunnelTerminalState,
  };
}

/**
 * Create the `cloudShareBridge` + dispatcher context getter wired cleanly to runtime getters.
 * @param {Record<string, any>} deps
 */
function initRuntimeCloudShareBridge(deps) {
  const bridge = createCloudShareBridge({
    userDataDir: deps.userDataDir,
    getSession: () => {
      const s = deps.getActiveSession();
      return s ? { serverOrigin: s.serverOrigin, userId: s.userId, accessToken: s.accessToken } : null;
    },
    getAccountHubSpaceId: deps.getAccountHubSpaceId,
    getDeviceId: () => deps.getCloudShareOps()?.getDeviceStateForSpace(deps.getAccountHubSpaceId())?.deviceId || null,
    getHarnessOrigin: deps.resolveHarnessOrigin,
    getHarnessCookie: deps.resolveHarnessCookie,
    isHubTunnelConnected: () => Boolean(deps.getCloudShareOps()?.isHubTunnelConnected()),
    sendHubFrame: (frame) => Boolean(deps.getTunnelPool()?.sendFrame(deps.getCloudShareOps().getHubTunnelFilter(), frame)),
    publishHubCloudShare: (cfg) => Boolean(deps.getTunnelPool()?.publishCloudShare(deps.getAccountHubSpaceId(), cfg)),
    sendHubGoingOffline: (reason, meta) => {
      const pool = deps.getTunnelPool();
      return pool ? pool.sendGoingOffline(deps.getCloudShareOps().getHubTunnelFilter(), reason, meta) : Promise.resolve(false);
    },
    getHubBufferedAmount: () => (deps.getTunnelPool() ? deps.getTunnelPool().getBufferedAmount(deps.getCloudShareOps().getHubTunnelFilter()) : 0),
    sharedMux: deps.sharedMux,
    powerSaveBlocker: deps.powerSaveBlocker,
    fetchImpl: deps.fetchImpl,
    WebSocketImpl: resolveHarnessWebSocketImpl(deps.harnessWebSocketImpl || deps.webSocketFactory),
    onStateChanged: deps.emitStateChanged,
    now: deps.now,
    log: deps.log,
  });

  const getDispatchContext = () => ({
    cloudShareEnabled: bridge.isEnabled(),
    accountHubSpaceId: deps.getAccountHubSpaceId(),
    ownerUserId: deps.getActiveSession()?.userId || null,
    machineId: bridge.machineId,
    exclusionsStore: bridge.exclusionsStore,
    resolveWorkspaceById: bridge.resolveWorkspaceById,
    resolveSessionContext: bridge.resolveSessionContext,
    resolveParentSession: bridge.resolveParentSession,
    resolveApprovalSessionId: bridge.resolveApprovalSessionId,
    forwardRemoteApprovalDecision: bridge.forwardRemoteApprovalDecision,
    getHarnessOrigin: deps.resolveHarnessOrigin,
    getHarnessCookie: deps.resolveHarnessCookie,
    fetchImpl: deps.fetchImpl,
  });

  return { bridge, getDispatchContext };
}

/**
 * Initialize Plane B companion services (`accountProfileSync` + Mode B `e2eeVault`),
 * strictly orthogonal to Plane A `cloudShareBridge` and anchored to verified `accountHubSpaceId`.
 * @param {Record<string, any>} deps
 */
function initRuntimePlaneBServices(deps) {
  const readSession = () => {
    const s = deps.getActiveSession();
    return s ? { serverOrigin: s.serverOrigin, userId: s.userId, accessToken: s.accessToken } : null;
  };
  const e2eeVault = createE2eeVault({
    userDataDir: deps.userDataDir,
    safeStorage: deps.safeStorage,
    getSession: readSession,
    now: deps.now,
  });
  const accountProfileSync = createAccountProfileSync({
    userDataDir: deps.userDataDir,
    getDshHome: deps.getDshHome,
    apiClient: deps.apiClient,
    withFreshAuth: deps.withFreshAuth,
    spaceDriveSync: deps.spaceDriveSync,
    getSession: readSession,
    getAccountHubSpaceId: deps.getAccountHubSpaceId,
    onRoutingSynced: deps.onRoutingSynced,
    onStateChanged: deps.emitStateChanged,
    now: deps.now,
    log: deps.log,
  });
  return {
    accountProfileSync,
    e2eeVault,
    cloudProfileSyncGet: () => accountProfileSync.getStatus(),
    cloudProfileSyncSet: (/** @type {any} */ payload) => accountProfileSync.setConfig(payload),
    cloudProfileSyncNow: (/** @type {any} */ opts) => accountProfileSync.syncNow(opts || {}),
    reconcileAccountSession: () => {
      accountProfileSync.reconcileAccountSession();
      e2eeVault.reconcileSession();
    },
    wipeVault: () => e2eeVault.wipe(),
  };
}

module.exports = {
  createLiveAuthorityProxy,
  initRuntimeCloudShareBridge,
  initRuntimePlaneBServices,
  createCloudShareRuntimeOps,
};
