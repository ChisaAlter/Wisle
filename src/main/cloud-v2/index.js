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
const {
  IMPORT_MARKER_FILENAME,
  V2_WRITE_WATERMARK_FILENAME,
  resolveImporterPaths,
  recordV2WriteWatermark,
  readV2WriteWatermark,
  createManifestImporter,
} = require('./migration/manifest-importer');
const {
  STATE_CHANGED_EVENT,
  stripSecretFields,
  registerCloudV2Ipc,
} = require('./ipc/cloud-v2-ipc');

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
 */

/**
 * Initialize the Cloud v2 foundation (inert on boot: performs zero network I/O).
 * @param {CloudV2FoundationOptions} options
 */
function createCloudV2Foundation(options) {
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
    const candidates = multiOriginStore.listConnections().filter((conn) =>
      conn.origin === targetOrigin && (!info.connectionId || conn.connectionId === info.connectionId) &&
      (!info.userId || conn.userId === info.userId));
    if (candidates.length === 1) void accounts.logout(candidates[0].connectionId, 'DEVICE_REVOKED').catch(() => {
      options.log?.('cloud-v2 could not erase a revoked credential', 'app');
    });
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
   * Resolve cloud provider + request context for a `WalTargetSummary`.
   * @param {import('./transfer/wal-journal').WalTargetSummary} target
   */
  function resolveCloudAccessForTarget(target) {
    const conn = multiOriginStore.getConnection(target.connectionId) ??
      (target.userId && target.tenantId ? multiOriginStore.getConnectionByOrigin(target.origin, target.userId) : null);
    if (!conn || conn.origin !== target.origin || conn.kind !== target.kind || conn.spaceId !== target.spaceId ||
        (target.userId && target.userId !== conn.userId) ||
        (target.tenantId !== undefined && target.tenantId !== conn.tenantId)) {
      return { provider: null, reqCtx: null };
    }
    const creds = multiOriginStore.getCredentials(conn.connectionId);
    if (!creds) return { provider: null, reqCtx: null };
    const provider = providerRegistry.get(target.providerId);
    if (!provider || provider.kind !== conn.kind || provider.origin !== conn.origin || providerKey(conn) !== target.providerId) {
      return { provider: null, reqCtx: null };
    }
    return {
      provider,
      reqCtx: {
        accessToken: creds.accessToken,
        connectionId: conn.connectionId,
        userId: conn.userId,
        tenantId: conn.tenantId,
        spaceId: target.spaceId || conn.spaceId,
      },
    };
  }

  const transferEngine = createTransferEngine({
    wal,
    daemonBridge,
    primaryOrigin,
    resolveCloudAccess: resolveCloudAccessForTarget,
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
    primaryOrigin, store: multiOriginStore, gateway, envRegistry, dnsLookup: options.dnsLookup, now: options.now,
    providerFor: (conn) => /** @type {typeof primaryProvider} */ (providerRegistry.get(providerKey(conn)) ||
      (conn.kind === TARGET_KINDS.PRIMARY_CLOUD ? primaryProvider : registerOtherCloudProvider(conn))),
    setCapabilities: setConnectionCapabilities,
    dropProvider: (id) => providerRegistry.unregister(id),
  });

  for (const conn of multiOriginStore.listConnections()) {
    if (conn.kind !== TARGET_KINDS.OTHER_CLOUD) continue;
    registerOtherCloudProvider({
      origin: conn.origin, allowPrivateNetwork: conn.allowPrivateNetwork, allowLoopbackDev: conn.allowLoopbackDev,
    });
  }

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
    accounts.dispose();
    gateway.stop().catch(() => { /* ignore shutdown errors */ });
    daemonBridge.dispose();
    vault.zeroizeMemoryCache();
  }

  return {
    primaryOrigin,
    dshHome,
    vault,
    multiOriginStore,
    accounts,
    providerRegistry,
    gateway,
    envRegistry,
    wal,
    daemonBridge,
    transferEngine,
    manifestImporter,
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
    security: {
      deriveTrustTier,
      classifyBilling,
      evaluateRpcPolicy,
      deriveDeviceIdFromPublicKey,
      zeroizeBuffer,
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
}

module.exports = {
  createCloudV2Foundation,
};
