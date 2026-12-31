'use strict';

/**
 * Privilege-Split Cloud v2 IPC Registration (`shell:cloud-v2-*`).
 *
 * Security invariants (master-plan §2.1, §3 Stage 4, Opus 5.6 P0-12 & P2-8):
 * - Every channel registers through `src/main/ipc-register.js`, enforcing
 *   `src/main/ipc-authorization.js` (`HARNESS_ONLY` + `senderFrame === mainFrame`).
 * - Strict `zod` schemas in main process (ZERO `zod` in sandboxed preload!).
 * - Renderer NEVER receives raw tokens, private keys, gateway tokens, or placement tokens.
 * - Renderer NEVER dictates `trustTier`, `computeBilling`, `capabilities`, or primary `origin`:
 *   - `login` rejects non-primary origins (`PRIMARY_ORIGIN_MISMATCH`).
 *   - `transfer-start` rejects spoofed endpoint attributes (`.strict()`) and derives
 *     `kind`, `origin`, `computeBilling`, and `capabilities` authoritatively in main!
 * - Subscribes live to `transferEngine.subscribeStateChanged` so `pendingPrompt`/`nonce`
 *   events are pushed immediately to the harness renderer via `shell:cloud-v2-state-changed`.
 * - Wires harness renderer disconnect/crash/reload events (`render-process-gone`, `destroyed`,
 *   `did-start-loading`) to `transferEngine.notifyRendererDisconnected`.
 */

const { z } = require('zod');
const {
  TARGET_KINDS,
  COMPUTE_BILLING,
  MODEL_BILLING,
  computeTargetKey,
  createLocalCapabilities,
} = require('../../../shared/env-contract/target-ref');
const { errorCodeOf } = require('../../crypto-envelope');
const { registerIpc: defaultRegisterIpc, createRegisterIpc, ipcFailure } = require('../../ipc-register');
const { deriveTrustTier, transferHoldMilliCredits } = require('../security/target-policy');
const { isTerminalWalState } = require('../transfer/wal-journal');
const { transferResult, activeTransfersForUi, retiredSessions } = require('../transfer/transfer-view');
const { probeEnvironment } = require('../gateway/readiness-probe');
const { inspectTargetCatalogEmpty } = require('../gateway/runtime-readiness');
const { createRuntimeWakeCoordinator } = require('../gateway/runtime-wake-coordinator');
const { createDataRelay } = require('./data-relay');
const { CreatePeerSessionSchema, buildPeerDeviceTargets, prepareTransferRequest, executeCreatePeerSession } = require('./peer-ipc-helpers');
const { registerModelSyncIpc, cascadeModelSyncRevocation, syncCloudModelsForWake, buildAccountSnapshotFields } = require('./model-sync-ipc');
const { registerModelRelayIpc } = require('./model-relay-ipc');

const STATE_CHANGED_EVENT = 'shell:cloud-v2-state-changed';

const FORBIDDEN_SECRET_KEYS = Object.freeze(new Set([
  'token', 'accesstoken', 'refreshtoken', 'idtoken', 'privatekey', 'privatekeypem',
  'placementtoken', 'gatewaytoken', 'secret', 'password', 'authorization', 'dpopproof', 'devicesecret',
]));

const GetCreditsSchema = z.object({
  connectionId: z.string().min(1).max(128).optional(), includeLedger: z.boolean().optional(),
  cursor: z.string().min(1).max(256).optional(), limit: z.number().int().min(1).max(100).optional(),
}).strict();

const signInFields = {
  usernameOrEmail: z.string().trim().min(1).max(255).optional(),
  password: z.string().min(1).max(4096).optional(),
  userId: z.string().min(1).max(128).optional(),
  tenantId: z.string().min(1).max(128).nullable().optional(),
  spaceId: z.string().min(1).max(128).nullable().optional(),
  displayName: z.string().trim().min(1).max(128).optional(),
  accessToken: z.string().min(1).max(4096).optional(),
  refreshToken: z.string().min(1).max(4096).nullable().optional(),
  expiresAtMs: z.number().int().nonnegative().nullable().optional(),
};
const AuthActionSchema = z.discriminatedUnion('action', [
  z.object({ action: z.literal('login'), origin: z.string().min(1).max(512).optional(), ...signInFields }).strict(),
  z.object({ action: z.literal('revokeDevice'), connectionId: z.string().min(1).max(128), deviceId: z.string().min(1).max(128) }).strict(),
  z.object({ action: z.literal('setCloudShare'), connectionId: z.string().min(1).max(128), enabled: z.boolean() }).strict(),
  z.object({ action: z.literal('setModelVault'), connectionId: z.string().min(1).max(128), spaceId: z.string().min(1), enabled: z.boolean() }).strict(),
  z.object({ action: z.literal('refreshDevices'), connectionId: z.string().min(1).max(128).optional() }).strict(),
  z.object({ action: z.literal('reconnect'), connectionId: z.string().min(1).max(128) }).strict(),
  z.object({ action: z.literal('reconnectAll') }).strict(),
  z.object({ action: z.literal('logout'), connectionId: z.string().min(1).max(128), reason: z.string().min(1).max(128).optional() }).strict(),
  z.object({ action: z.literal('selectAccount'), connectionId: z.string().min(1).max(128) }).strict(),
  z.object({ action: z.literal('selectSpace'), connectionId: z.string().min(1).max(128), spaceId: z.string().min(1).max(128) }).strict(),
  z.object({ action: z.literal('addOtherCloud'), origin: z.string().min(1).max(512), ...signInFields, allowPrivateNetwork: z.boolean().optional(), allowLoopbackDev: z.boolean().optional() }).strict(),
  z.object({ action: z.literal('removeOtherCloud'), connectionId: z.string().min(1).max(128) }).strict(),
  z.object({ action: z.literal('redeemCredits'), connectionId: z.string().min(1).max(128).optional(), code: z.string().min(1).max(256) }).strict(),
  z.object({ action: z.literal('startOAuth'), kind: z.enum(['primary-cloud', 'other-cloud']).optional(), origin: z.string().min(1).max(512).optional(), displayName: z.string().trim().min(1).max(128).optional(), allowPrivateNetwork: z.boolean().optional(), allowLoopbackDev: z.boolean().optional() }).strict(),
  z.object({ action: z.literal('reopenOAuth'), flowId: z.string().min(1).max(128).optional() }).strict(),
  z.object({ action: z.literal('cancelOAuth'), flowId: z.string().min(1).max(128).optional() }).strict(),
  z.object({ action: z.literal('openAccountCenter'), connectionId: z.string().min(1).max(128).optional() }).strict(),
]);

const ReadOfflineSchema = z.object({
  connectionId: z.string().min(1).max(128),
  spaceId: z.string().min(1).max(128),
  generationId: z.number().int().positive(),
  sessionId: z.string().min(1).max(128).optional(),
}).strict();

const EnsureReadySchema = z.object({
  generationId: z.number().int().positive().optional(),
  connectionId: z.string().min(1).max(128).optional(),
  spaceId: z.string().min(1).max(128).optional(),
  sessionId: z.string().min(1).max(128).optional(),
  wake: z.boolean().optional(),
}).strict();

// Strictly forbids renderer-supplied trustTier, verifiedOwnerPeer, attestedByo, or unknown keys!
const TransferEndpointInputSchema = z.object({
  generationId: z.number().int().positive().optional(),
  connectionId: z.string().min(1).max(128),
  spaceId: z.string().min(1).max(128).optional(),
  modelSource: z.enum(['official-proxy', 'byok', 'provider-direct']).optional(),
  displayName: z.string().min(1).max(128).optional(),
}).strict();

const TransferStartSchema = z.object({
  opId: z.string().regex(/^[A-Za-z0-9_-]{1,128}$/).optional(),
  sourceNativeSessionId: z.string().min(1).max(256).optional(),
  entityId: z.string().min(1).max(128),
  entityKind: z.enum(['session', 'bot']),
  srcTarget: TransferEndpointInputSchema,
  dstTarget: TransferEndpointInputSchema,
  localGen: z.number().int().nonnegative().optional(),
  serverEpoch: z.number().int().nonnegative().nullable().optional(),
  coldExport: z.boolean().optional(),
  botAutomationState: z.object({
    runningWorkers: z.number().int().nonnegative().optional(),
    enabledWebhooks: z.number().int().nonnegative().optional(),
    activeImRoutes: z.number().int().nonnegative().optional(),
  }).strict().optional(),
}).strict();

const TransferLookupSchema = z.object({
  opId: z.string().min(1).max(128),
}).strict();

const TransferRespondSchema = z.object({
  opId: z.string().min(1).max(128),
  stage: z.enum(['trust_consent', 'ui_hydrated']),
  nonce: z.string().regex(/^[0-9a-f]{32,128}$/),
  approved: z.boolean().optional(),
  hydrated: z.boolean().optional(),
  targetKey: z.string().min(1).max(128).optional(),
  clientSessionKey: z.string().min(1).max(256).optional(),
  resolvedModelId: z.string().min(1).max(512).optional(),
  appliedSeq: z.number().int().nonnegative().optional(),
  errorCode: z.string().min(1).max(128).optional(),
  errorMessage: z.string().min(1).max(1024).optional(),
}).strict();

const TransferRecoverSchema = z.object({
  opId: z.string().min(1).max(128),
  action: z.enum(['retryActivation', 'returnToLocal', 'forceTakeoverFork']),
  newEntityId: z.string().min(1).max(128).optional(),
  displayName: z.string().min(1).max(128).optional(),
}).strict();

/** @param {unknown} value @returns {unknown} */
function stripSecretFields(value) {
  if (Array.isArray(value)) return value.map(stripSecretFields);
  if (!value || typeof value !== 'object') return value;
  /** @type {Record<string, unknown>} */
  const out = {};
  for (const [k, v] of Object.entries(value)) {
    if (FORBIDDEN_SECRET_KEYS.has(k.toLowerCase())) continue;
    out[k] = stripSecretFields(v);
  }
  return out;
}

/** @param {any} cloudV2 */
function buildTargetsList(cloudV2) {
  const localTargetKey = computeTargetKey({ connectionId: 'local', spaceId: 'local', endpointId: 'local' });
  /** @type {Array<Record<string, unknown>>} */
  const targets = [
    {
      targetKey: localTargetKey,
      connectionId: 'local',
      kind: TARGET_KINDS.LOCAL,
      providerId: 'local',
      endpointId: 'local',
      nodeId: cloudV2.localNodeId || cloudV2.selfMachineId || 'local',
      spaceId: 'local',
      origin: 'local',
      trustTier: deriveTrustTier({ kind: TARGET_KINDS.LOCAL, origin: 'local' }),
      computeBilling: COMPUTE_BILLING.UNMETERED_USER,
      modelBilling: MODEL_BILLING.BYOK_UNMETERED,
      displayName: '本机',
      authState: 'authenticated',
      runtimeState: 'online',
      linkState: 'online',
      accessGates: { known: true, canControl: true, canDispatch: true },
      authenticated: true,
      available: true,
      state: 'Connected',
      connectionState: 'Connected',
      disabledReason: null,
      capabilities: createLocalCapabilities(),
    },
  ];
  for (const conn of cloudV2.multiOriginStore.listConnections()) {
    const view = cloudV2.accounts.view(conn);
    const capabilities = cloudV2.getConnectionCapabilities(conn.connectionId);
    const addressable = Boolean(view.accessGates?.canControl && view.generationId > 0);
    targets.push({
      ...view,
      capabilities,
      transferHoldMilliCredits: transferHoldMilliCredits(view.computeBilling, capabilities),
      transport: addressable ? 'desktop-ipc' : null,
    });
  }
  targets.push(...buildPeerDeviceTargets(cloudV2));
  return targets;
}

const SLEEPING_CODES = new Set(['RUNTIME_NOT_RUNNING', 'RUNTIME_STOPPED', 'RUNTIME_SLEEPING']);
const WARMING_CODES = new Set(['RUNTIME_STARTING', 'MODEL_CATALOG_NOT_READY', 'SESSION_NOT_READY']);
/** @type {Readonly<Record<string, string>>} */
const READINESS_MESSAGES = Object.freeze({
  RUNTIME_NOT_RUNNING: '云端已暂停', RUNTIME_STOPPED: '云端已暂停', RUNTIME_SLEEPING: '云端已暂停',
  RUNTIME_STARTING: '云端正在启动', MODEL_CATALOG_NOT_READY: '云端模型尚未就绪',
  MODEL_CATALOG_EMPTY: '目标云端暂无可用模型', SESSION_NOT_READY: '会话正在准备', SYNCING_MODELS: '正在同步模型',
});

/** @param {string} reasonCode @returns {'Sleeping' | 'Warming' | 'Degraded'} */
function readinessFsmStateOf(reasonCode) {
  if (SLEEPING_CODES.has(reasonCode)) return 'Sleeping';
  return WARMING_CODES.has(reasonCode) ? 'Warming' : 'Degraded';
}

/**
 * Run either interactive wake or passive probe via `RuntimeWakeCoordinator`.
 * @param {object} ctx
 * @param {any} ctx.cloudV2
 * @param {any} ctx.session
 * @param {z.infer<typeof EnsureReadySchema>} ctx.data
 * @param {ReturnType<typeof createRuntimeWakeCoordinator>} ctx.coordinator
 * @param {string} ctx.targetKey
 * @param {number} ctx.generationId
 * @param {any} ctx.provider
 * @param {any} ctx.reqCtx
 * @param {string} ctx.spaceId
 */
async function runWakeOutcome({ cloudV2, session, data, coordinator, targetKey, generationId, provider, reqCtx, spaceId }) {
  const { conn } = session;
  const ssrfPolicy = { allowLoopbackDev: conn.allowLoopbackDev, allowPrivateNetwork: conn.allowPrivateNetwork };
  const makeProbe = (/** @type {string | undefined} */ sessionId, /** @type {'passive' | 'interactive'} */ intent, /** @type {AbortSignal | undefined} */ signal) => probeEnvironment({
    provider, requestContext: { ...reqCtx, signal }, origin: conn.origin, spaceId, sessionId, intent, kind: conn.kind, ssrfPolicy,
  }, signal);
  if (data.wake !== true) {
    return coordinator.probe({
      targetKey, generationId, sessionId: data.sessionId, signal: reqCtx.signal,
      probe: async (sig) => {
        const result = await makeProbe(data.sessionId, 'passive', sig);
        if (result.state === 'waiting' && result.reasonCode === 'MODEL_CATALOG_NOT_READY' && result.runtimeState === 'running') {
          const empty = await inspectTargetCatalogEmpty(cloudV2.envRegistry, targetKey, sig);
          if (empty?.empty === true) {
            return { ...result, state: 'failed', modelCatalogReady: false, reasonCode: empty.reasonCode || 'MODEL_CATALOG_EMPTY' };
          }
        }
        return result;
      },
    });
  }
  let syncedInWake = false;
  const outcome = await coordinator.ensureAwake({
    targetKey, generationId, sessionId: data.sessionId, signal: reqCtx.signal,
    probe: (sig) => makeProbe(undefined, 'interactive', sig),
    probeStatus: provider.getRuntimeStatus ? (sig) => provider.getRuntimeStatus({ ...reqCtx, signal: sig }, spaceId) : undefined,
    inspectEmptyCatalog: (sig) => inspectTargetCatalogEmpty(cloudV2.envRegistry, targetKey, sig),
    syncEmptyCatalog: async (sig) => {
      const ok = await syncCloudModelsForWake(cloudV2, conn, spaceId, targetKey, sig);
      if (ok) syncedInWake = true;
      return ok;
    },
    wake: (sig) => provider.ensureRuntimeAwake({ ...reqCtx, signal: sig }, spaceId),
    verifySession: data.sessionId ? (sig) => makeProbe(data.sessionId, 'interactive', sig) : undefined,
    onProgress: ({ reasonCode }) => {
      cloudV2.accounts.reportReadinessState?.(conn.connectionId, readinessFsmStateOf(reasonCode || '') === 'Sleeping' ? 'Sleeping' : 'Warming', reasonCode || 'readiness_progress');
    },
  });
  if (outcome.spaceResult?.state === 'ready' && !syncedInWake) {
    await syncCloudModelsForWake(cloudV2, conn, spaceId, targetKey, reqCtx.signal);
  }
  return outcome;
}

/**
 * Commit space-level capabilities/FSM updates and return IPC readiness payload.
 * @param {any} cloudV2 @param {any} session @param {z.infer<typeof EnsureReadySchema>} data
 * @param {ReturnType<typeof createRuntimeWakeCoordinator>} coordinator
 * @param {string} targetKey @param {number} generationId
 * @param {{ result: any, spaceResult?: any, seq: number, committed: boolean }} outcome
 */
function finalizeEnsureReadyOutcome(cloudV2, session, data, coordinator, targetKey, generationId, outcome) {
  const { conn } = session;
  const probe = outcome.result;
  const spaceProbe = outcome.spaceResult ?? probe;
  cloudV2.accounts.assertCurrent(session);
  const canCommit = outcome.committed && coordinator.canCommit(targetKey, generationId, outcome.seq);
  if (canCommit && spaceProbe.capabilities && spaceProbe.capabilitiesNegotiated !== false) {
    cloudV2.setConnectionCapabilities?.(conn.connectionId, spaceProbe.capabilities);
  }
  if (canCommit) {
    const spaceRc = spaceProbe.reasonCode || 'RUNTIME_NOT_READY';
    if (spaceProbe.state === 'ready') cloudV2.accounts.reportReadinessState?.(conn.connectionId, 'Connected', 'readiness_ready');
    else if (spaceRc === 'MODEL_CATALOG_EMPTY') cloudV2.accounts.reportReadinessState?.(conn.connectionId, 'Probing', spaceRc);
    else if (!(spaceRc === 'SESSION_NOT_READY' && data.sessionId)) {
      cloudV2.accounts.reportReadinessState?.(conn.connectionId, readinessFsmStateOf(spaceRc), spaceRc);
    }
  }
  if (probe.state !== 'ready') {
    const rc = probe.reasonCode || 'RUNTIME_NOT_READY';
    return stripSecretFields(ipcFailure(rc, READINESS_MESSAGES[rc] || '目标环境尚未就绪', { probe }));
  }
  return stripSecretFields({ ok: true, probe });
}

/**
 * Execute `shell:cloud-v2-ensure-ready` through `RuntimeWakeCoordinator`.
 * Respects `wake === true` (interactive) vs `wake !== true` (passive default).
 * @param {any} cloudV2
 * @param {z.infer<typeof EnsureReadySchema>} data
 * @param {ReturnType<typeof createRuntimeWakeCoordinator>} coordinator
 * @param {(cloudV2: any) => void} syncWakeGens
 */
async function executeEnsureReady(cloudV2, data, coordinator, syncWakeGens) {
  await cloudV2.accounts.restore(data.connectionId);
  const session = cloudV2.accounts.requireSession(data.connectionId, data.spaceId, data.generationId);
  syncWakeGens(cloudV2);
  const { conn } = session;
  const provider = cloudV2.accounts.getRefreshingProvider?.(session) ?? session.provider;
  const spaceId = conn.spaceId;
  const targetKey = session.target?.targetKey || computeTargetKey({ connectionId: conn.connectionId, spaceId, endpointId: spaceId });
  const generationId = session.generationId;
  const reqCtx = await cloudV2.accounts.requestContext(session);
  let outcome;
  try {
    outcome = await runWakeOutcome({ cloudV2, session, data, coordinator, targetKey, generationId, provider, reqCtx, spaceId });
  } catch (err) {
    cloudV2.accounts.assertCurrent(session);
    throw err;
  }
  return finalizeEnsureReadyOutcome(cloudV2, session, data, coordinator, targetKey, generationId, outcome);
}

/** @param {any} cloudV2 */
function oauthSnapshotOf(cloudV2) {
  return cloudV2.browserOAuth?.getSnapshot?.() ?? { pendingOAuth: null, oauthError: null };
}

/** @typedef {z.infer<typeof AuthActionSchema>} AuthAction */
/** @typedef {Extract<AuthAction, { action: 'startOAuth' | 'reopenOAuth' | 'cancelOAuth' | 'openAccountCenter' }>} OAuthAction */

/** @param {AuthAction} input @returns {input is OAuthAction} */
function isOAuthAction(input) {
  return input.action === 'startOAuth' || input.action === 'reopenOAuth' || input.action === 'cancelOAuth' || input.action === 'openAccountCenter';
}

/** @param {any} cloudV2 @param {OAuthAction} input */
async function executeOAuthAction(cloudV2, input) {
  if (input.action === 'startOAuth') return await cloudV2.startBrowserOAuth(input);
  if (input.action === 'reopenOAuth') return await cloudV2.browserOAuth.reopen(input.flowId);
  if (input.action === 'cancelOAuth') return await cloudV2.browserOAuth.cancel(input.flowId);
  const conn = input.connectionId ? cloudV2.multiOriginStore.getConnection(input.connectionId) : cloudV2.accounts.current()?.conn;
  return await cloudV2.browserOAuth.openAccountCenter(conn?.origin || cloudV2.primaryOrigin);
}

/** @param {any} cloudV2 @param {any} session @param {Extract<AuthAction, {action: 'setModelVault' | 'setCloudShare'}>} input */
async function setSharing(cloudV2, session, input) {
  const vault = input.action === 'setModelVault';
  if (vault) {
    if (session !== cloudV2.accounts.current() || session.conn.kind !== TARGET_KINDS.PRIMARY_CLOUD
      || session.conn.spaceId !== input.spaceId || typeof cloudV2.modelRelay?.setEnabled !== 'function') {
      return ipcFailure('ACCOUNT_HUB_UNAVAILABLE', '请先连接个人空间');
    }
    try {
      await cloudV2.modelRelay.setEnabled(input.enabled);
      return { ok: true };
    } catch {
      return ipcFailure('MODEL_VAULT_UNAVAILABLE', '未能更新模型云端设置，请重试');
    }
  }
  const service = cloudV2.liveShare;
  if (!service || session !== cloudV2.accounts.current() || session.conn.kind !== TARGET_KINDS.PRIMARY_CLOUD) {
    return ipcFailure('ACCOUNT_HUB_UNAVAILABLE', '请先连接个人空间');
  }
  await service.setEnabled(input.enabled);
  return { ok: true };
}

/** @param {any} cloudV2 @param {AuthAction} input */
async function executeAuthAction(cloudV2, input) {
  if (isOAuthAction(input)) return await executeOAuthAction(cloudV2, input);
  const accounts = cloudV2.accounts;
  if (input.action === 'login' || input.action === 'addOtherCloud') {
    const conn = await accounts.login(input);
    return { ok: true, connection: accounts.view(conn) };
  }
  if (input.action === 'logout' || input.action === 'removeOtherCloud') {
    const reason = input.action === 'logout' ? 'sign_out' : 'remove_other_cloud';
    cascadeModelSyncRevocation(cloudV2, input);
    return { ok: true, ...await accounts.logout(input.connectionId, reason) };
  }
  if (input.action === 'reconnect') {
    const session = await accounts.reconnect(input.connectionId);
    return { ok: true, connection: accounts.view(session.conn) };
  }
  if (input.action === 'reconnectAll') {
    const connections = await accounts.reconnectAll();
    return { ok: true, connections };
  }
  const session = accounts.requireSession(input.connectionId);
  if (input.action === 'setModelVault' || input.action === 'setCloudShare') return setSharing(cloudV2, session, input);
  if (input.action === 'selectAccount') {
    return { ok: true, connection: accounts.view(accounts.selectAccount(session)) };
  }
  if (input.action === 'selectSpace') {
    return { ok: true, connection: accounts.view(await accounts.changeSpace(session, input.spaceId)) };
  }
  if (input.action === 'revokeDevice') {
    const devices = await accounts.revokeDevice(session, input.deviceId);
    cascadeModelSyncRevocation(cloudV2, { action: 'revokeDevice', connectionId: session.conn.connectionId, deviceId: input.deviceId });
    return { ok: true, devices };
  }
  if (input.action === 'refreshDevices') {
    return { ok: true, devices: await accounts.refreshDevices(session) };
  }
  const provider = accounts.getRefreshingProvider?.(session) ?? session.provider;
  const redeemed = await provider.redeemCreditCode(await accounts.requestContext(session), input.code);
  accounts.assertCurrent(session);
  return { ok: true, ...redeemed };
}

/** @param {unknown} err @param {string} fallbackCode */
function toSafeIpcFailure(err, fallbackCode) {
  const code = errorCodeOf(err) || fallbackCode;
  const message = err instanceof Error ? err.message : String(err);
  return ipcFailure(code, message);
}

/**
 * Register all privilege-split `shell:cloud-v2-*` IPC channels and wire live state
 * push + renderer disconnect lifecycle notifications.
 * @param {object} options
 * @param {() => any} options.getCloudV2
 * @param {() => { send: (channel: string, payload: unknown) => void, isDestroyed?: () => boolean, on?: (event: string, listener: (...args: any[]) => void) => unknown } | null | undefined} [options.getHarnessWebContents]
 * @param {{ on: (channel: string, listener: (...args: unknown[]) => void) => unknown, handle: (channel: string, listener: (...args: unknown[]) => unknown) => unknown }} [options.ipcMain]
 * @param {import('../../ipc-authorization').IpcSenderOptions} [options.senderOptions]
 */
function registerCloudV2Ipc(options) {
  const register = options.ipcMain ? createRegisterIpc(options.ipcMain) : defaultRegisterIpc;
  const getCloudV2 = options.getCloudV2;
  let stateSeq = 0;
  // A push may be missed or arrive after an invoke response. Carry the
  // billing revision in every snapshot, including terminal switch receipts.
  let creditRevision = 0;
  /** @type {Map<string, string>} */
  const pendingCredits = new Map();
  const relay = createDataRelay();
  const defaultWakeCoordinator = createRuntimeWakeCoordinator();
  /** @type {Map<string, { targetKey: string, generationId: number }>} */
  const trackedWakeGens = new Map();

  /** @param {any} cloudV2 */
  function getWakeCoordinator(cloudV2) {
    return cloudV2?.wakeCoordinator ?? defaultWakeCoordinator;
  }

  /** @param {any} cloudV2 */
  function syncWakeGenerations(cloudV2) {
    if (!cloudV2?.multiOriginStore || !cloudV2?.accounts) return;
    const coordinator = getWakeCoordinator(cloudV2);
    /** @type {Set<string>} */
    const seen = new Set();
    for (const conn of cloudV2.multiOriginStore.listConnections()) {
      const view = cloudV2.accounts.view(conn);
      const id = conn.connectionId;
      seen.add(id);
      const prev = trackedWakeGens.get(id);
      if (prev && (prev.targetKey !== view.targetKey || prev.generationId !== view.generationId)) coordinator.invalidate(prev.targetKey, prev.generationId);
      if (view.generationId > 0) trackedWakeGens.set(id, { targetKey: view.targetKey, generationId: view.generationId });
      else trackedWakeGens.delete(id);
    }
    for (const [id, prev] of [...trackedWakeGens.entries()]) {
      if (!seen.has(id)) {
        coordinator.invalidate(prev.targetKey, prev.generationId);
        trackedWakeGens.delete(id);
      }
    }
  }

  /** @type {any} */
  let boundFoundation = null;
  /** @type {Array<(() => void) | undefined>} */
  let subscriptions = [];
  /** @type {WeakSet<object>} */
  const boundWebContents = new WeakSet();

  /** @param {any} cloudV2 */
  function buildStateSnapshot(cloudV2) {
    stateSeq += 1;
    if (!cloudV2) {
      return { stateSeq, available: false, primaryOrigin: null, connections: [], activeTransfers: [], migrationStatus: null };
    }
    const connections = cloudV2.multiOriginStore.listConnections().map(cloudV2.accounts.view);
    const account = cloudV2.accounts.current();
    const transfers = cloudV2.transferEngine?.listTransfersForUi?.() ?? [];
    const activeTransfers = activeTransfersForUi(transfers);
    return /** @type {Record<string, unknown>} */ (stripSecretFields({
      stateSeq, creditRevision, cloudShare: cloudV2.liveShare?.snapshot() ?? null,
      modelVaultEnabled: cloudV2.modelRelay?.isEnabled?.() ?? (cloudV2.modelVaultSync?.isEnabled() ?? false),
      modelVaultSpaceEnabled: cloudV2.modelVaultSync?.isEnabled() ?? false,
      available: true,
      primaryOrigin: cloudV2.primaryOrigin,
      connections, targets: buildTargetsList(cloudV2),
      ...buildAccountSnapshotFields(cloudV2, account, TARGET_KINDS.PRIMARY_CLOUD),
      activeTransfers, ...retiredSessions(transfers),
      ...oauthSnapshotOf(cloudV2),
    }));
  }

  // A terminal event can be lost independently of the invoke reply. The
  // receipt must carry the same version of the catalogs that excludes the
  // source, including all earlier transfers and completed returns.
  /** @param {any} cloudV2 @param {Record<string,any>} result */
  function transferReply(cloudV2, result) {
    const row = result.transfer ?? result.entry;
    if (row && isTerminalWalState(row.state)) {
      const snapshot = buildStateSnapshot(cloudV2);
      return {
        .../** @type {Record<string,unknown>} */ (stripSecretFields(result)),
        ...(Object.hasOwn(result, 'stateSeq') ? { stateSeq: snapshot.stateSeq } : {}),
        snapshot,
      };
    }
    return stripSecretFields(result);
  }

  /** @param {Record<string, unknown>} [extra] */
  function pushStateChanged(extra = {}) {
    const wc = options.getHarnessWebContents?.();
    if (!wc || (typeof wc.isDestroyed === 'function' && wc.isDestroyed())) return;
    bindHarnessWebContents(wc);
    const snapshot = buildStateSnapshot(getCloudV2());
    const payload = stripSecretFields({
      ...snapshot,
      ...extra,
      stateSeq: snapshot.stateSeq,
    });
    wc.send(STATE_CHANGED_EVENT, payload);
  }

  /**
   * Wire live `render-process-gone` / `destroyed` / `did-start-loading` disconnect events
   * on the harness `webContents` into `transferEngine.notifyRendererDisconnected`, and
   * replay a fresh state snapshot on `did-finish-load` when bound.
   * @param {any} wc
   */
  function bindHarnessWebContents(wc) {
    if (!wc || typeof wc !== 'object' || typeof wc.on !== 'function' || boundWebContents.has(wc)) return;
    boundWebContents.add(wc);
    const onDisconnect = (/** @type {string} */ reason) => {
      relay.prune();
      getCloudV2()?.transferEngine?.notifyRendererDisconnected?.(reason);
    };
    wc.on('render-process-gone', () => onDisconnect('RENDER_PROCESS_GONE'));
    wc.on('destroyed', () => onDisconnect('WEBCONTENTS_DESTROYED'));
    wc.on('did-start-loading', () => onDisconnect('RENDERER_RELOADED'));
    wc.on('did-finish-load', () => {
      if (boundFoundation) pushStateChanged({ trigger: 'renderer:did-finish-load' });
    });
  }

  /**
   * Subscribe live to `cloudV2.transferEngine` so `pendingPrompt`/`nonce` & phase transitions
   * immediately broadcast on `shell:cloud-v2-state-changed`.
   * @param {any} cloudV2
   */
  function bindCloudV2(cloudV2) {
    if (!cloudV2 || cloudV2 === boundFoundation) return;
    for (const unsubscribe of subscriptions) unsubscribe?.();
    relay.prune();
    pendingCredits.clear();
    boundFoundation = cloudV2;
    subscriptions = [
      cloudV2.envRegistry?.subscribe(() => relay.prune(cloudV2.envRegistry)),
      cloudV2.accounts?.subscribe(() => {
        syncWakeGenerations(cloudV2);
        pushStateChanged({ trigger: 'account:changed' });
      }),
      cloudV2.browserOAuth?.subscribe?.(() => pushStateChanged({ trigger: 'oauth:changed' })),
      cloudV2.liveShare?.subscribe(() => pushStateChanged({ trigger: 'cloudShare:changed' })),
      cloudV2.modelVaultSync?.subscribe(() => pushStateChanged({ trigger: 'modelVault:changed' })),
      cloudV2.modelRelay?.subscribe?.(() => pushStateChanged({ trigger: 'modelVault:changed' })),
      cloudV2.modelSync?.subscribe?.(() => pushStateChanged({ trigger: 'modelSync:changed' })),
      cloudV2.transferEngine?.subscribeStateChanged?.((/** @type {unknown} */ _entry, /** @type {Record<string, unknown>} */ event) => {
        if (typeof event.opId === 'string' && typeof event.creditState === 'string') {
          if (pendingCredits.get(event.opId) !== event.creditState) creditRevision++;
          if (isTerminalWalState(String(event.state))) pendingCredits.delete(event.opId);
          else pendingCredits.set(event.opId, event.creditState);
        }
        pushStateChanged({
          trigger: `transfer:${String(event.state || 'updated')}`,
          transferEvent: event,
          ...(event.pendingPrompt ? { pendingPrompt: event.pendingPrompt } : {}),
        });
      }),
    ];
    bindHarnessWebContents(options.getHarnessWebContents?.());
    pushStateChanged({ trigger: 'ipc:bound' });
  }

  function resolveLiveCloudV2() {
    const cloudV2 = getCloudV2();
    if (cloudV2) bindCloudV2(cloudV2);
    return cloudV2;
  }

  // Bind immediately if foundation is already constructed
  resolveLiveCloudV2();

  /** @param {string} channel @param {(...args: any[]) => any} handler */
  const mount = (channel, handler) => {
    register({
      channel,
      ...(options.senderOptions ? { senderOptions: options.senderOptions } : {}),
      handler,
    });
  };

  mount('shell:cloud-v2-get-state', async () => {
    const cloudV2 = resolveLiveCloudV2();
    await cloudV2?.accounts.restore();
    return buildStateSnapshot(cloudV2);
  });

  mount('shell:cloud-v2-list-targets', async () => {
    const cloudV2 = resolveLiveCloudV2();
    if (!cloudV2) return [];
    await cloudV2.accounts.restore();
    return stripSecretFields(buildTargetsList(cloudV2));
  });

  mount('shell:cloud-v2-data-request', async (_event, rawInput) => {
    const cloudV2 = resolveLiveCloudV2();
    if (!cloudV2) return ipcFailure('CLOUD_V2_UNAVAILABLE', 'Connection unavailable');
    try {
      const value = await relay.handle(cloudV2.envRegistry, rawInput);
      return { ok: true, value };
    } catch (error) {
      return toSafeIpcFailure(error, 'CLOUD_REQUEST_FAILED');
    }
  });

  /**
   * Validate before looking up accounts. Sender checks stay in registerIpc.
   * @template T
   * @param {z.ZodType<T>} schema
   * @param {string} failure
   * @param {(cloud: any, input: T) => Promise<unknown>} run
   * @param {string} [unavailable]
   */
  function request(schema, failure, run, unavailable = 'Cloud v2 service is unavailable') {
    return async (/** @type {unknown} */ _event, /** @type {unknown} */ input = {}) => {
      const parsed = schema.safeParse(input);
      if (!parsed.success) return ipcFailure('VALIDATION_ERROR', parsed.error.message);
      const cloud = resolveLiveCloudV2();
      if (!cloud) return ipcFailure('CLOUD_V2_UNAVAILABLE', unavailable);
      try {
        return await run(cloud, parsed.data);
      } catch (error) {
        return toSafeIpcFailure(error, failure);
      }
    };
  }

  mount('shell:cloud-v2-get-credits', request(GetCreditsSchema, 'CREDITS_FETCH_FAILED', async ({ accounts, transferEngine }, input) => {
    await accounts.restore(input.connectionId);
    const session = accounts.requireSession(input.connectionId);
    const { connectionId, spaceId, tenantId } = session.conn;
    const provider = accounts.getRefreshingProvider?.(session) ?? session.provider;
    const reqCtx = await accounts.requestContext(session);
    await transferEngine?.reconcileCreditReleases?.({ connectionId, spaceId });
    accounts.assertCurrent(session);
    const balance = await provider.getCreditsBalance(reqCtx);
    const ledger = input.includeLedger
      ? await provider.getCreditsLedger(reqCtx, { cursor: input.cursor, limit: input.limit })
      : null;
    accounts.assertCurrent(session);
    return stripSecretFields({ ok: true, connectionId, spaceId, tenantId, generationId: session.generationId, balance, ledger });
  }));

  mount('shell:cloud-v2-auth-action', request(AuthActionSchema, 'AUTH_ACTION_FAILED', async (cloud, input) => {
    let trigger = 'auth:failed';
    try {
      const result = await executeAuthAction(cloud, input);
      if (result?.ok === true) trigger = `auth:${input.action}`;
      return stripSecretFields(result);
    } finally {
      // A transport failure does not prove the redemption was rolled back.
      if (input.action === 'redeemCredits') creditRevision++;
      pushStateChanged({ trigger });
    }
  }));

  mount('shell:cloud-v2-read-offline', request(ReadOfflineSchema, 'CLOUD_READ_FAILED', async ({ accounts }, input) => {
    const { connectionId, spaceId, generationId, sessionId } = input;
    await accounts.restore(connectionId);
    const session = accounts.requireSession(connectionId, spaceId, generationId);
    const provider = accounts.getRefreshingProvider?.(session) ?? session.provider;
    const context = await accounts.requestContext(session);
    const value = await provider.readOffline(context, spaceId, sessionId);
    accounts.assertCurrent(session);
    return { ok: true, value };
  }, 'Connection unavailable'));

  mount('shell:cloud-v2-ensure-ready', request(EnsureReadySchema, 'ENSURE_READY_FAILED',
    (cloud, input) => executeEnsureReady(cloud, input, getWakeCoordinator(cloud), syncWakeGenerations)));

  // Keep status, cancel and respond synchronous, including during negotiation.
  /** @template T @param {z.ZodType<T>} schema @param {unknown} input */
  function transferRequest(schema, input) {
    const parsed = schema.safeParse(input);
    if (!parsed.success) return ipcFailure('VALIDATION_ERROR', parsed.error.message);
    const cloud = resolveLiveCloudV2();
    if (!cloud?.transferEngine) return ipcFailure('CLOUD_V2_UNAVAILABLE', 'Cloud v2 transfer engine is unavailable');
    return { ok: /** @type {const} */ (true), cloud, data: parsed.data };
  }

  mount('shell:cloud-v2-transfer-start', async (_event, input) => {
    const req = transferRequest(TransferStartSchema, input);
    if (!req.ok) return req;
    const { cloud, data } = req;
    try {
      const result = await cloud.transferEngine.prepareAndStart(data,
        (/** @type {AbortSignal} */ signal) => prepareTransferRequest(cloud, data, signal));
      return transferReply(cloud, transferResult(result));
    } catch (err) {
      return toSafeIpcFailure(err, 'TRANSFER_START_FAILED');
    }
  });

  mount('shell:cloud-v2-transfer-status', (_event, input) => {
    const req = transferRequest(TransferLookupSchema, input);
    if (!req.ok) return req;
    const { opId } = req.data;
    return transferReply(req.cloud, { ok: true, opId, stateSeq, transfer: req.cloud.transferEngine.statusForUi(opId) });
  });

  mount('shell:cloud-v2-transfer-cancel', (_event, input) => {
    const req = transferRequest(TransferLookupSchema, input);
    if (!req.ok) return req;
    const { opId } = req.data;
    try {
      const result = req.cloud.transferEngine.cancelTransfer(opId);
      pushStateChanged({ trigger: 'transfer:cancel', opId });
      return stripSecretFields(result);
    } catch (err) {
      return toSafeIpcFailure(err, 'TRANSFER_CANCEL_FAILED');
    }
  });

  mount('shell:cloud-v2-transfer-respond', (_event, input) => {
    const req = transferRequest(TransferRespondSchema, input);
    if (!req.ok) return req;
    try {
      return stripSecretFields(req.cloud.transferEngine.respondTransfer(req.data));
    } catch (err) {
      return toSafeIpcFailure(err, 'TRANSFER_RESPOND_FAILED');
    }
  });

  mount('shell:cloud-v2-transfer-recover', async (_event, input) => {
    const req = transferRequest(TransferRecoverSchema, input);
    if (!req.ok) return req;
    try {
      const result = await req.cloud.transferEngine.recoverTransfer(req.data);
      return transferReply(req.cloud, transferResult(result));
    } catch (err) {
      return toSafeIpcFailure(err, 'TRANSFER_RECOVER_FAILED');
    }
  });

  mount('shell:cloud-v2-create-peer-session', request(CreatePeerSessionSchema, 'PEER_SESSION_CREATE_FAILED',
    async (cloud, input) => stripSecretFields(await executeCreatePeerSession(cloud, input))));
  registerModelSyncIpc({ mount, request, stripSecretFields });
  registerModelRelayIpc({ mount, request });

  return {
    bindCloudV2,
    bindHarnessWebContents,
    pushStateChanged: (/** @type {Record<string, unknown>} */ extra = {}) => pushStateChanged(extra),
  };
}

module.exports = {
  STATE_CHANGED_EVENT,
  stripSecretFields,
  registerCloudV2Ipc,
};
