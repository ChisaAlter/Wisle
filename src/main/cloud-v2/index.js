'use strict';

/**
 * Cloud v2 Unified Foundation Entrypoint (`createCloudV2Foundation`).
 *
 * Composes Stages 1–4.5:
 * - Stage 1: Commercial security base, multi-tenant keychain vault, multi-origin auth,
 *   OAuth 2.1 PKCE/DPoP, and CloudProvider control-plane registry.
 * - Stage 2: Loopback `EnvironmentGateway`, `ConnectionState` FSM, `probeEnvironment`,
 *   and `src/shared/env-client`.
 * - Stage 4: Fsync `WalJournal`, isolated `worktree-landing`, 3-layer `bundle-stream`,
 *   `HandoffCert`, `DaemonPlacementBridge`, canonical `TransferEngine`, and `cloud-v2-ipc`.
 * - Stage 4.5: Daemon authoritative `ManifestImporter` with backup checksum verification.
 *
 * Inert on boot: performs zero network I/O until explicitly invoked.
 */

const path = require('node:path');
const {
  TARGET_KINDS,
  TRUST_TIERS,
  COMPUTE_BILLING,
  MODEL_BILLING,
  ENTITY_KINDS,
  PLACEMENT_STATES,
  canonicalizeOrigin,
  canonicalOriginHash,
  deriveCloudEndpointId,
  deriveCloudNodeId,
  computeTargetKey,
  computeClientSessionKey,
  computeSecurityPartitionKey,
  createDefaultCapabilities,
  createLocalCapabilities,
  validateSecurityPartition,
  validateTargetRef,
  validatePlacementRecord,
  validateHandoffCert,
  validateV1AuthorityReceipt,
  validateCapabilities,
  isV1ActivationReady,
} = require('../../shared/env-contract/target-ref');
const {
  deriveTrustTier,
  classifyBilling,
  evaluateRpcPolicy,
} = require('./security/target-policy');
const {
  createKeychainVault,
  deriveDeviceIdFromPublicKey,
  zeroizeBuffer,
} = require('./security/keychain-vault');
const {
  MACHINE_ID_RE,
  isValidMachineId,
  loadOrCreateMachineId,
} = require('./security/machine-identity');
const {
  REQUIRED_DEVICE_CAPABILITIES,
  ALLOWED_DEVICE_RPC_METHODS,
  createDeviceTunnelClient,
} = require('./device-tunnel/device-tunnel-client');
const { createDeviceRpcHandler } = require('./device-tunnel/device-rpc-handler');
const {
  classifyIpAddress,
  assertAllowedIp,
  createPinnedAgent,
  pinnedFetch,
  sanitizeSubprocessEnv,
} = require('./security/ssrf-guard');
const {
  shannonEntropy,
  checkSecretFilePath,
  createStreamScanner,
  scanWorkspaceEntries,
  scanGitBlobs,
  redactSessionJsonlForExport,
} = require('./security/secret-scanner');
const {
  signDsseManifest,
  verifyDsseManifest,
  chunkStreamSha256,
  generateX25519KeyPair,
  sealE2eeEnvelope,
  openE2eeEnvelope,
  validateArchiveEntryPath,
  safeExtractEntries,
} = require('./security/transfer-crypto');
const { createMultiOriginStore } = require('./auth/multi-origin-store');
const { createAccountSessions, providerKey } = require('./auth/account-sessions');
const { resolveLoginTarget } = require('./auth/account-session-policy');
const { createBrowserOAuthManager } = require('./auth/browser-oauth');
const {
  assertNoTokenInUrl,
  createPkceChallenge,
  buildAuthorizationUrl,
  exportEd25519PublicJwk,
  computeJwkThumbprint,
  createDpopProof,
  verifyDpopProof,
  rotateRefreshToken,
} = require('./auth/oauth-pkce');
const {
  createProviderRegistry,
  assertCloudProviderContract,
} = require('./provider/cloud-provider');
const { createWisleCloudProvider } = require('./provider/wisle-cloud-provider');
const {
  CONNECTION_STATES,
  computeBackoffMs,
  createConnectionFsm,
} = require('./gateway/connection-fsm');
const {
  probeEnvironment,
  decideProbeAction,
} = require('./gateway/readiness-probe');
const { inspectTargetCatalogEmpty } = require('./gateway/runtime-readiness');
const { createRuntimeWakeCoordinator } = require('./gateway/runtime-wake-coordinator');
const {
  WS_PROTOCOL_V2,
  WS_AUTH_PREFIX,
  getActiveLoopbackOrigins,
  createEnvironmentGateway,
} = require('./gateway/environment-gateway');
const {
  FetchSseError,
  createSseParser,
  parseSseChunk,
  streamFetchSse,
  openFetchSse,
  HydrationError,
  extractCandidateModelId,
  catalogContainsModel,
  awaitHydrated,
  EnvClientError,
  createEnvironmentRegistry,
} = require('../../shared/env-client');
const {
  HANDSHAKE_FRAME_TYPE,
  HANDSHAKE_VERSION,
  createPlacementTokenVerifier,
  parseOneShotHandshakeFrame,
  createDaemonPlacementBridge,
} = require('./daemon-placement-bridge');
const {
  WAL_SCHEMA_VERSION,
  WAL_STATES,
  isTerminalWalState,
  isCommittedWalState,
  resolveWalPaths,
  createWalJournal,
} = require('./transfer/wal-journal');
const {
  GIT_SECURITY_ARGS,
  DEFAULT_DISK_MARGIN_BYTES,
  runSafeGit,
  inspectRepoFeatures,
  materializeWorktree,
  materializeNonGitSnapshot,
  rollbackWorktree,
  pruneOrphanWorktrees,
} = require('./transfer/worktree-landing');
const {
  BUNDLE_FORMAT,
  DEFAULT_STREAM_CHUNK_BYTES,
  MAX_STREAM_CHUNK_BYTES,
  DEFAULT_MAX_BUNDLE_BYTES,
  packBundleV2,
  unpackBundleV2,
} = require('./transfer/bundle-stream');
const {
  hashHandoffCert,
  issueHandoffCert,
  verifyHandoffCert,
  buildV1AuthorityReceipt,
} = require('./transfer/handoff-cert');
const { createTransferEngine } = require('./transfer/transfer-engine');
const { createManifestImporter, IMPORT_MARKER_FILENAME, V2_WRITE_WATERMARK_FILENAME, resolveImporterPaths, recordV2WriteWatermark, readV2WriteWatermark } = require('./migration/manifest-importer');
const { createModelSyncService } = require('./model-sync/model-sync-service');
const { createModelVaultSync } = require('./model-vault-sync');
const { STATE_CHANGED_EVENT, stripSecretFields, registerCloudV2Ipc } = require('./ipc/cloud-v2-ipc');

const DEFAULT_PRIMARY_CLOUD_ORIGIN = 'https://wisle.net';

/**
 * @typedef {object} CloudV2FoundationOptions
 * @property {string} userDataDir
 * @property {string} [dshHome]
 * @property {import('./security/keychain-vault').ExtendedSafeStorage | null} [safeStorage]
 * @property {string} [primaryOrigin]
 * @property {NodeJS.Platform | string} [platform]
 * @property {import('./security/ssrf-guard').DnsLookupFn} [dnsLookup]
 * @property {() => string[]} [getTrustedOrigins]
 * @property {string[]} [trustedOrigins]
 * @property {() => string | null} [getDaemonBaseUrl]
 * @property {() => string} [getDaemonCookie]
 * @property {import('./daemon-placement-bridge').DaemonRpcTransport} [daemonRpcTransport]
 * @property {() => number} [now]
 * @property {(line: string, category?: string) => void} [log]
 * @property {string | null} [localNodeId]
 * @property {string | null} [selfMachineId]
 * @property {boolean} [enableDeviceTunnel]
 * @property {import('./device-tunnel/device-tunnel-client').DeviceRpcHandler} [onDeviceRpcRequest]
 * @property {(srcNodeId: string) => import('node:crypto').KeyObject | string | Buffer | null | undefined} [resolveTrustedPublicKey]
 * @property {object} [workspaceAuthority]
 * @property {string} [deviceTunnelClientVersion]
 * @property {number} [deviceTunnelHeartbeatIntervalMs]
 * @property {(url: string) => Promise<boolean>} [openExternal]
 * @property {() => void} [onFocusMainWindow]
 */

/**
 * Initialize the Cloud v2 foundation (inert on boot: performs zero network I/O).
 * @param {CloudV2FoundationOptions} options
 */
function createCloudV2Foundation(options) {
  const localNodeId = typeof options.localNodeId === 'string' && options.localNodeId.trim() && options.localNodeId.trim() !== 'local'
    ? options.localNodeId.trim()
    : null;
  const selfMachineId = typeof options.selfMachineId === 'string' && options.selfMachineId.trim() && options.selfMachineId.trim() !== 'local'
    ? options.selfMachineId.trim()
    : loadOrCreateMachineId(options.userDataDir);
  const primaryOrigin = canonicalizeOrigin(options.primaryOrigin || DEFAULT_PRIMARY_CLOUD_ORIGIN);
  const dshHome = options.dshHome
    ? path.resolve(options.dshHome)
    : path.join(path.resolve(options.userDataDir), 'dsh-home');
  const vault = createKeychainVault({
    userDataDir: options.userDataDir,
    safeStorage: options.safeStorage,
    platform: options.platform,
    now: options.now,
  });
  const wal = createWalJournal({ dshHome, now: options.now });
  const multiOriginStore = createMultiOriginStore({
    userDataDir: options.userDataDir,
    vault,
    now: options.now,
    priorConnectionId(identity) {
      if (!identity.tenantId) return undefined;
      for (const entry of wal.listEntries().reverse()) {
        const target = entry.direction === 'cloud-to-local' ? entry.srcTarget : entry.dstTarget;
        if (identity.kind === target.kind && identity.origin === target.origin &&
            identity.userId === target.userId && identity.tenantId === target.tenantId) return target.connectionId;
      }
      return undefined;
    },
  });
  const providerRegistry = createProviderRegistry();
  const gateway = createEnvironmentGateway({
    trustedOrigins: options.trustedOrigins,
    getTrustedOrigins: options.getTrustedOrigins,
    log: options.log,
  });
  const envRegistry = createEnvironmentRegistry();
  const wakeCoordinator = createRuntimeWakeCoordinator();
  const daemonBridge = createDaemonPlacementBridge({
    getBaseUrl: options.getDaemonBaseUrl,
    getCookie: options.getDaemonCookie,
    rpcTransport: options.daemonRpcTransport,
    log: options.log,
  });
  const manifestImporter = createManifestImporter({
    dshHome,
    daemonBridge,
    now: options.now,
    log: options.log,
  });
  /** @type {Map<string, import('../../shared/env-contract/target-ref').CapabilitySet>} */
  const negotiatedCapabilities = new Map();

  /** @param {string} connectionId @param {import('../../shared/env-contract/target-ref').CapabilitySet|null} caps */
  function setConnectionCapabilities(connectionId, caps) {
    if (caps) negotiatedCapabilities.set(connectionId, caps);
    else negotiatedCapabilities.delete(connectionId);
  }

  /** @param {string} connectionId */
  function getConnectionCapabilities(connectionId) {
    return negotiatedCapabilities.get(connectionId) ?? null;
  }

  /**
   * Scope revocation strictly to the revoked account (`connectionId` or `(origin, userId)`),
   * never revoking another user sharing the same origin.
   * @param {string} targetOrigin
   * @param {{ reason: string, connectionId?: string, userId?: string }} info
   */
  function revokeScopedConnection(targetOrigin, info) {
    if (!info.connectionId && !info.userId) {
      options.log?.(`cloud-v2 ignored unscoped revocation (${info.reason}) on ${targetOrigin}`, 'app');
      return;
    }
    const candidates = multiOriginStore.listConnections().filter((conn) =>
      conn.origin === targetOrigin && (!info.connectionId || conn.connectionId === info.connectionId) &&
      (!info.userId || conn.userId === info.userId));
    if (candidates.length === 1) {
      modelSync.revokeByConnection(candidates[0].connectionId);
      void accounts.logout(candidates[0].connectionId, 'DEVICE_REVOKED').catch(() => {
        options.log?.('cloud-v2 could not erase a revoked credential', 'app');
      });
    }
  }

  // Register default primary Wisle-Cloud provider (inert HTTP client; zero I/O on construction).
  const primaryProvider = createWisleCloudProvider({
    id: 'wisle-cloud',
    kind: TARGET_KINDS.PRIMARY_CLOUD,
    origin: primaryOrigin,
    ssrfPolicy: { allowLoopbackDev: ['127.0.0.1', '[::1]', 'localhost'].includes(new URL(primaryOrigin).hostname) },
    dnsLookup: options.dnsLookup,
    onDeviceRevoked: (info) => {
      revokeScopedConnection(primaryOrigin, info);
      options.log?.(`cloud-v2 primary provider revoked (${info.reason}); partition wiped`, 'app');
    },
  });
  providerRegistry.register(assertCloudProviderContract(primaryProvider));

  /**
   * Create and register a provider instance for a self-hosted / Other Cloud origin.
   * @param {{ origin: string, id?: string, allowPrivateNetwork?: boolean, allowLoopbackDev?: boolean }} cfg
   */
  function registerOtherCloudProvider(cfg) {
    const id = cfg.id || providerKey({ ...cfg, kind: TARGET_KINDS.OTHER_CLOUD });
    const existing = providerRegistry.get(id);
    if (existing) return existing;
    const provider = createWisleCloudProvider({
      id,
      kind: TARGET_KINDS.OTHER_CLOUD,
      origin: cfg.origin,
      ssrfPolicy: {
        allowPrivateNetwork: cfg.allowPrivateNetwork === true,
        allowLoopbackDev: cfg.allowLoopbackDev === true,
      },
      dnsLookup: options.dnsLookup,
      onDeviceRevoked: (info) => {
        revokeScopedConnection(cfg.origin, info);
      },
    });
    return providerRegistry.register(provider);
  }

  const accounts = createAccountSessions({
    primaryOrigin, store: multiOriginStore, vault, gateway, envRegistry, dnsLookup: options.dnsLookup,
    selfMachineId, now: options.now,
    providerFor: (conn) => /** @type {typeof primaryProvider} */ (providerRegistry.get(providerKey(conn)) ||
      (conn.kind === TARGET_KINDS.PRIMARY_CLOUD ? primaryProvider : registerOtherCloudProvider(conn))),
    setCapabilities: setConnectionCapabilities,
    dropProvider: (id) => providerRegistry.unregister(id),
  });
  const modelSync = createModelSyncService({
    userDataDir: options.userDataDir, dshHome, vault, multiOriginStore, accounts, envRegistry, now: options.now,
  });
  const modelVaultSync = createModelVaultSync({
    accounts, primaryOrigin, machineId: selfMachineId, dshHome, userDataDir: options.userDataDir,
    getDaemonBaseUrl: options.getDaemonBaseUrl, getDaemonCookie: options.getDaemonCookie,
  });
  const browserOAuth = createBrowserOAuthManager({
    openExternal: options.openExternal,
    onFocusMainWindow: options.onFocusMainWindow,
    now: options.now,
    log: options.log,
  });

  /**
   * @param {{ kind?: 'primary-cloud' | 'other-cloud', origin?: string, displayName?: string, allowPrivateNetwork?: boolean, allowLoopbackDev?: boolean }} input
   */
  async function startBrowserOAuth(input = {}) {
    const action = input.kind === TARGET_KINDS.OTHER_CLOUD ? 'addOtherCloud' : 'login';
    const { config, primary, origin } = resolveLoginTarget({ ...input, action }, primaryOrigin);
    const id = providerKey(config);
    const existed = Boolean(providerRegistry.get(id));
    const provider = primary ? primaryProvider : registerOtherCloudProvider(config);
    try {
      return await browserOAuth.start({
        kind: config.kind,
        origin,
        displayName: input.displayName,
        provider,
        completeLogin: (issued) => accounts.login({
          action,
          origin,
          displayName: input.displayName,
          allowPrivateNetwork: config.allowPrivateNetwork,
          allowLoopbackDev: config.allowLoopbackDev,
          accessToken: issued.accessToken,
          refreshToken: issued.refreshToken,
          expiresAtMs: issued.expiresAtMs,
          userId: issued.user.id,
          spaceId: issued.defaultSpace.id,
        }),
      });
    } catch (err) {
      if (!primary && !existed && !multiOriginStore.listConnections().some((rec) => providerKey(rec) === id)) {
        providerRegistry.unregister(id);
      }
      throw err;
    }
  }

  /** @param {string} id */
  const resolveDefaultTrustedKey = (id) => {
    const custom = options.resolveTrustedPublicKey?.(id);
    if (custom) return custom;
    const currentSession = accounts.current();
    if (currentSession) {
      const partition = { origin: currentSession.conn.origin, userId: currentSession.conn.userId, tenantId: currentSession.conn.tenantId ?? null };
      try {
        const selfId = vault.getOrCreateDeviceIdentity(partition);
        if (id === selfId.deviceId || id === selfMachineId) return selfId.publicKeyPem;
      } catch { /* ignore unavailable vault */ }
      if (Array.isArray(currentSession.devices)) {
        const hit = currentSession.devices.find((d) => d.machineId === id || d.deviceId === id);
        if (typeof hit?.ed25519PublicKey === 'string' && hit.ed25519PublicKey.trim()) return hit.ed25519PublicKey;
      }
    }
    return null;
  };
  const getLocalDeviceIds = () => {
    const ids = [localNodeId || '', selfMachineId || ''];
    const currentSession = accounts.current();
    if (currentSession) {
      const partition = { origin: currentSession.conn.origin, userId: currentSession.conn.userId, tenantId: currentSession.conn.tenantId ?? null };
      try { ids.push(vault.getOrCreateDeviceIdentity(partition).deviceId); } catch { /* ignore */ }
    }
    return ids.filter(Boolean);
  };
  /** @type {Promise<void> | null} */
  let pendingTrustedRefresh = null;
  /** @param {string} id */
  const refreshDefaultTrustedKey = async (id) => {
    const currentSession = accounts.current();
    if (!currentSession) return null;
    if (!pendingTrustedRefresh) {
      pendingTrustedRefresh = accounts.refreshDevices(currentSession)
        .then(() => undefined)
        .finally(() => { pendingTrustedRefresh = null; });
    }
    await pendingTrustedRefresh;
    return resolveDefaultTrustedKey(id);
  };
  const defaultDeviceRpcHandler = createDeviceRpcHandler({
    daemonBridge,
    getDaemonBaseUrl: options.getDaemonBaseUrl,
    getDaemonCookie: options.getDaemonCookie,
    getLocalNodeId: () => localNodeId || selfMachineId,
    getLocalDeviceIds,
    getCurrentUserId: () => accounts.current()?.conn?.userId ?? null,
    now: options.now,
    resolveTrustedPublicKey: resolveDefaultTrustedKey,
    refreshTrustedPublicKey: refreshDefaultTrustedKey,
  });

  const enableDeviceTunnel = options.enableDeviceTunnel === true;
  const modelRelay = require('../model-relay').createModelRelay({ dshHome, userDataDir: options.userDataDir, primaryOrigin, getDaemonBaseUrl: options.getDaemonBaseUrl, getDaemonCookie: options.getDaemonCookie, settings: modelVaultSync });
  const liveShare = enableDeviceTunnel && options.getDaemonBaseUrl
    ? require('./live-share/runtime').createLiveShare({
      userDataDir: options.userDataDir, machineId: selfMachineId, primaryOrigin, getHarnessOrigin: options.getDaemonBaseUrl,
      getHarnessCookie: options.getDaemonCookie, workspaceAuthority: options.workspaceAuthority, log: options.log,
    }) : undefined;
  const deviceTunnel = enableDeviceTunnel
    ? createDeviceTunnelClient({
      vault,
      machineId: selfMachineId,
      liveShare, modelRelay,
      onRpcRequest: options.onDeviceRpcRequest ?? defaultDeviceRpcHandler,
      clientVersion: options.deviceTunnelClientVersion,
      heartbeatIntervalMs: options.deviceTunnelHeartbeatIntervalMs,
      now: options.now,
      log: options.log,
    })
    : null;
  /** @type {string | null} */
  let connectedTunnelKey = null;
  const syncDeviceTunnel = () => {
    if (!deviceTunnel) return;
    const session = accounts.current();
    if (!session) {
      if (connectedTunnelKey !== null) {
        connectedTunnelKey = null;
        deviceTunnel.disconnect();
      }
      return;
    }
    const nextKey = `${session.conn.connectionId}:${session.conn.spaceId}:${session.generationId}`;
    if (nextKey === connectedTunnelKey) return;
    connectedTunnelKey = nextKey;
    void deviceTunnel.connect({
      origin: session.conn.origin,
      spaceId: session.conn.spaceId || session.target.spaceId,
      userId: session.conn.userId,
      tenantId: session.conn.tenantId ?? null,
      ssrfPolicy: {
        allowPrivateNetwork: session.conn.allowPrivateNetwork,
        allowLoopbackDev: session.conn.allowLoopbackDev,
      },
      dnsLookup: options.dnsLookup,
      provider: accounts.getRefreshingProvider(session),
      getRequestContext: () => accounts.requestContext(session),
    });
  };
  const unsubscribeDeviceTunnel = deviceTunnel ? accounts.subscribe(syncDeviceTunnel) : null;

  for (const conn of multiOriginStore.listConnections()) {
    if (conn.kind !== TARGET_KINDS.OTHER_CLOUD) continue;
    registerOtherCloudProvider({
      origin: conn.origin, allowPrivateNetwork: conn.allowPrivateNetwork, allowLoopbackDev: conn.allowLoopbackDev,
    });
  }

  /**
   * Resolve fresh cloud provider + request context for a `WalTargetSummary`,
   * routing exclusively through `accounts.resolveAccessForTarget` so expired
   * access tokens are refreshed and reactive 401 retries stay single-flight.
   * @param {import('./transfer/wal-journal').WalTargetSummary} target
   */
  async function resolveCloudAccessForTarget(target) {
    return await accounts.resolveAccessForTarget(target);
  }

  /**
   * Dispatch a device-tunnel RPC to an owner peer via its owning cloud session.
   * @param {import('./transfer/wal-journal').WalTargetSummary} target
   * @param {{ method: string, params: Record<string, unknown>, signal?: AbortSignal }} rpc
   */
  async function dispatchPeerRpc(target, rpc) {
    const ownerSession = target.providerId
      ? accounts.requireSession(target.providerId, target.spaceId)
      : accounts.current();
    if (!ownerSession) {
      throw Object.assign(new Error('No authenticated cloud session for peer device'), { code: 'AUTH_REQUIRED' });
    }
    const provider = accounts.getRefreshingProvider(ownerSession);
    const reqCtx = await accounts.requestContext(ownerSession);
    return await provider.dispatchDeviceRpc(
      { ...reqCtx, signal: rpc.signal ?? reqCtx.signal },
      target.connectionId,
      { method: rpc.method, params: rpc.params },
    );
  }

  /** @param {import('./transfer/wal-journal').WalTargetSummary} target */
  function partitionForPeerTarget(target) {
    const ownerSession = target.providerId ? accounts.requireSession(target.providerId, target.spaceId) : accounts.current();
    if (!ownerSession) return null;
    return { origin: ownerSession.conn.origin, userId: ownerSession.conn.userId, tenantId: ownerSession.conn.tenantId ?? null };
  }

  /** @param {import('./transfer/wal-journal').WalTargetSummary} target */
  function resolvePeerSignerId(target) {
    const partition = partitionForPeerTarget(target);
    return partition ? vault.getOrCreateDeviceIdentity(partition).deviceId : null;
  }

  /** @param {import('./transfer/wal-journal').WalEntry} entry @param {Omit<import('../../shared/env-contract/target-ref').HandoffCert, 'signature'>} body */
  function signHandoffCert(entry, body) {
    const peerTarget = entry.direction === 'local-to-peer' ? entry.dstTarget : entry.srcTarget;
    const partition = partitionForPeerTarget(peerTarget);
    if (!partition) throw Object.assign(new Error('No authenticated account partition for peer signing'), { code: 'AUTH_REQUIRED' });
    return vault.withDeviceKeyPair(partition, ({ privateKey }) =>
      /** @type {Record<string, unknown>} */ (/** @type {unknown} */ (issueHandoffCert(body, privateKey))));
  }

  const transferEngine = createTransferEngine({
    wal,
    daemonBridge,
    primaryOrigin,
    resolveCloudAccess: resolveCloudAccessForTarget,
    dispatchPeerRpc,
    resolvePeerSignerId,
    signHandoffCert,
    inspectEmptyCatalog: (target, signal) => inspectTargetCatalogEmpty(envRegistry, target.targetKey, signal),
    syncTargetModels: (target, signal, onProgress) => (target.kind === TARGET_KINDS.PEER_DEVICE
      ? modelSync.syncPeerDeviceIfGranted({ deviceId: target.connectionId, spaceId: target.spaceId, signal })
      : modelSync.syncCloudTargetIfGranted({ connectionId: target.connectionId, spaceId: target.spaceId, targetKey: target.targetKey, signal, onProgress })),
    onReadinessProgress: (target, reasonCode, meta) => {
      if (reasonCode === 'READY') accounts.reportReadinessState(target.connectionId, CONNECTION_STATES.CONNECTED, 'transfer_ready');
      else if (['RUNTIME_NOT_RUNNING', 'RUNTIME_STOPPED', 'RUNTIME_SLEEPING'].includes(reasonCode)) {
        accounts.reportReadinessState(target.connectionId, CONNECTION_STATES.SLEEPING, reasonCode);
      } else if (meta?.terminal !== true && ['RUNTIME_STARTING', 'MODEL_CATALOG_NOT_READY', 'SESSION_NOT_READY', 'SYNCING_MODELS'].includes(reasonCode)) {
        accounts.reportReadinessState(target.connectionId, CONNECTION_STATES.WARMING, reasonCode);
      } else {
        accounts.reportReadinessState(target.connectionId, CONNECTION_STATES.PROBING, reasonCode || 'readiness_failed');
      }
    },
    now: options.now,
    onV2Mutation: () => {
      try {
        manifestImporter.recordV2Write('transfer_completed');
      } catch {
        // Non-fatal watermark write failure
      }
    },
  });

  /**
   * Return active transfer count for `app-lifecycle` task protection.
   * @returns {number}
   */
  function getActiveTransferCount() {
    return transferEngine.getActiveTransferCount();
  }

  /**
   * Run direction-branched WAL boot reconciliation safely.
   */
  async function reconcileOnBoot() {
    await Promise.all([manifestImporter.importManifestIfPresent(), accounts.restore()]);
    return await transferEngine.reconcileOnBoot();
  }

  /**
   * Zeroize all volatile key/secret buffers in RAM and stop the loopback gateway on shutdown.
   */
  function dispose() {
    transferEngine.notifyRendererDisconnected('CLOUD_DISPOSED');
    unsubscribeDeviceTunnel?.();
    deviceTunnel?.dispose(); modelRelay.dispose();
    browserOAuth.dispose();
    modelVaultSync.dispose();
    accounts.dispose();
    wakeCoordinator.dispose();
    gateway.stop().catch(() => { /* ignore shutdown errors */ });
    daemonBridge.dispose();
    vault.zeroizeMemoryCache();
  }

  const foundation = {
    primaryOrigin,
    localNodeId, modelRelay,
    selfMachineId,
    dshHome,
    vault,
    multiOriginStore,
    accounts,
    browserOAuth,
    startBrowserOAuth,
    liveShare,
    deviceTunnel,
    providerRegistry,
    gateway,
    envRegistry,
    wakeCoordinator,
    wal,
    daemonBridge,
    transferEngine,
    manifestImporter,
    modelSync,
    modelVaultSync,
    registerOtherCloudProvider,
    setConnectionCapabilities,
    getConnectionCapabilities,
    getActiveTransferCount,
    reconcileOnBoot,
    dispose,
    transferApi: {
      WAL_SCHEMA_VERSION,
      WAL_STATES,
      isTerminalWalState,
      isCommittedWalState,
      resolveWalPaths,
      createWalJournal,
      GIT_SECURITY_ARGS,
      DEFAULT_DISK_MARGIN_BYTES,
      runSafeGit,
      inspectRepoFeatures,
      materializeWorktree,
      materializeNonGitSnapshot,
      rollbackWorktree,
      pruneOrphanWorktrees,
      BUNDLE_FORMAT,
      DEFAULT_STREAM_CHUNK_BYTES,
      MAX_STREAM_CHUNK_BYTES,
      DEFAULT_MAX_BUNDLE_BYTES,
      packBundleV2,
      unpackBundleV2,
      hashHandoffCert,
      issueHandoffCert,
      verifyHandoffCert,
      buildV1AuthorityReceipt,
      createTransferEngine,
    },
    daemonApi: {
      HANDSHAKE_FRAME_TYPE,
      HANDSHAKE_VERSION,
      createPlacementTokenVerifier,
      parseOneShotHandshakeFrame,
      createDaemonPlacementBridge,
    },
    migrationApi: {
      IMPORT_MARKER_FILENAME,
      V2_WRITE_WATERMARK_FILENAME,
      resolveImporterPaths,
      recordV2WriteWatermark,
      readV2WriteWatermark,
      createManifestImporter,
    },
    ipcApi: {
      STATE_CHANGED_EVENT,
      stripSecretFields,
      registerCloudV2Ipc,
    },
    gatewayApi: {
      CONNECTION_STATES,
      computeBackoffMs,
      createConnectionFsm,
      probeEnvironment,
      decideProbeAction,
      WS_PROTOCOL_V2,
      WS_AUTH_PREFIX,
      getActiveLoopbackOrigins,
      createEnvironmentGateway,
    },
    envClient: {
      FetchSseError,
      createSseParser,
      parseSseChunk,
      streamFetchSse,
      openFetchSse,
      HydrationError,
      extractCandidateModelId,
      catalogContainsModel,
      awaitHydrated,
      EnvClientError,
      createEnvironmentRegistry,
    },
    contracts: {
      TARGET_KINDS,
      TRUST_TIERS,
      COMPUTE_BILLING,
      MODEL_BILLING,
      ENTITY_KINDS,
      PLACEMENT_STATES,
      canonicalizeOrigin,
      canonicalOriginHash,
      deriveCloudEndpointId,
      deriveCloudNodeId,
      computeTargetKey,
      computeClientSessionKey,
      computeSecurityPartitionKey,
      createDefaultCapabilities,
      createLocalCapabilities,
      validateSecurityPartition,
      validateTargetRef,
      validatePlacementRecord,
      validateHandoffCert,
      validateV1AuthorityReceipt,
      validateCapabilities,
      isV1ActivationReady,
    },
    deviceTunnelApi: {
      REQUIRED_DEVICE_CAPABILITIES,
      ALLOWED_DEVICE_RPC_METHODS,
      createDeviceTunnelClient,
    },
    security: {
      deriveTrustTier,
      classifyBilling,
      evaluateRpcPolicy,
      deriveDeviceIdFromPublicKey,
      zeroizeBuffer,
      MACHINE_ID_RE,
      isValidMachineId,
      loadOrCreateMachineId,
      classifyIpAddress,
      assertAllowedIp,
      createPinnedAgent,
      pinnedFetch,
      sanitizeSubprocessEnv,
      shannonEntropy,
      checkSecretFilePath,
      createStreamScanner,
      scanWorkspaceEntries,
      scanGitBlobs,
      redactSessionJsonlForExport,
      signDsseManifest,
      verifyDsseManifest,
      chunkStreamSha256,
      generateX25519KeyPair,
      sealE2eeEnvelope,
      openE2eeEnvelope,
      validateArchiveEntryPath,
      safeExtractEntries,
    },
    auth: {
      assertNoTokenInUrl,
      createPkceChallenge,
      buildAuthorizationUrl,
      exportEd25519PublicJwk,
      computeJwkThumbprint,
      createDpopProof,
      verifyDpopProof,
      rotateRefreshToken,
    },
  };
  return foundation;
}

module.exports = {
  createCloudV2Foundation,
};
