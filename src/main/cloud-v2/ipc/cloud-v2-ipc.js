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
  computeClientSessionKey,
  computeTargetKey,
  createLocalCapabilities,
} = require('../../../shared/env-contract/target-ref');
const { createCloudError, errorCodeOf } = require('../../crypto-envelope');
const { registerIpc: defaultRegisterIpc, createRegisterIpc, ipcFailure } = require('../../ipc-register');
const { deriveTrustTier, classifyBilling, transferHoldMilliCredits } = require('../security/target-policy');
const { isTerminalWalState } = require('../transfer/wal-journal');
const { transferResult, activeTransfersForUi, retiredSessions } = require('../transfer/transfer-view');
const { probeEnvironment } = require('../gateway/readiness-probe');
const { waitForCloudReadiness } = require('../gateway/runtime-readiness');
const { awaitPreparation } = require('../preparation');

const { createDataRelay } = require('./data-relay');

const STATE_CHANGED_EVENT = 'shell:cloud-v2-state-changed';

const FORBIDDEN_SECRET_KEYS = Object.freeze(new Set([
  'token',
  'accesstoken',
  'refreshtoken',
  'idtoken',
  'privatekey',
  'privatekeypem',
  'placementtoken',
  'gatewaytoken',
  'secret',
  'password',
  'authorization',
  'dpopproof',
  'devicesecret',
]));

const GetCreditsSchema = z.object({
  connectionId: z.string().min(1).max(128).optional(),
  includeLedger: z.boolean().optional(),
  cursor: z.string().min(1).max(256).optional(),
  limit: z.number().int().min(1).max(100).optional(),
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
  z.object({
    action: z.literal('login'),
    origin: z.string().min(1).max(512).optional(),
    ...signInFields,
  }).strict(),
  z.object({
    action: z.literal('revokeDevice'),
    connectionId: z.string().min(1).max(128),
    deviceId: z.string().min(1).max(128),
  }).strict(),
  z.object({
    action: z.literal('refreshDevices'),
    connectionId: z.string().min(1).max(128).optional(),
  }).strict(),
  z.object({
    action: z.literal('reconnect'),
    connectionId: z.string().min(1).max(128),
  }).strict(),
  z.object({
    action: z.literal('reconnectAll'),
  }).strict(),
  z.object({
    action: z.literal('logout'),
    connectionId: z.string().min(1).max(128),
    reason: z.string().min(1).max(128).optional(),
  }).strict(),
  z.object({
    action: z.literal('selectAccount'),
    connectionId: z.string().min(1).max(128),
  }).strict(),
  z.object({
    action: z.literal('selectSpace'),
    connectionId: z.string().min(1).max(128),
    spaceId: z.string().min(1).max(128),
  }).strict(),
  z.object({
    action: z.literal('addOtherCloud'),
    origin: z.string().min(1).max(512),
    ...signInFields,
    allowPrivateNetwork: z.boolean().optional(),
    allowLoopbackDev: z.boolean().optional(),
  }).strict(),
  z.object({
    action: z.literal('removeOtherCloud'),
    connectionId: z.string().min(1).max(128),
  }).strict(),
  z.object({
    action: z.literal('redeemCredits'),
    connectionId: z.string().min(1).max(128).optional(),
    code: z.string().min(1).max(256),
  }).strict(),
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

/**
 * Authoritatively resolve a renderer endpoint selector (`connectionId` + optional `spaceId`/`modelSource`)
 * into a main-process-derived `TransferEndpointInput` using `classifyBilling` and server-negotiated capabilities.
 * @param {any} cloudV2
 * @param {z.infer<typeof TransferEndpointInputSchema>} selector
 * @returns {import('../transfer/transfer-engine').TransferEndpointInput}
 */
function resolveAuthoritativeEndpoint(cloudV2, selector) {
  if (selector.connectionId === 'local') {
    const billing = classifyBilling({ kind: TARGET_KINDS.LOCAL, modelSource: selector.modelSource || 'byok' });
    return {
      connectionId: 'local',
      kind: TARGET_KINDS.LOCAL,
      providerId: 'local',
      endpointId: 'local',
      nodeId: cloudV2.localNodeId || 'local',
      spaceId: 'local',
      origin: 'local',
      computeBilling: billing.computeBilling,
      modelBilling: billing.modelBilling,
      displayName: '本机',
      capabilities: createLocalCapabilities(),
    };
  }

  const { conn, target } = cloudV2.accounts.requireSession(selector.connectionId, selector.spaceId, selector.generationId);
  return {
    ...target, userId: conn.userId, tenantId: conn.tenantId,
    capabilities: cloudV2.getConnectionCapabilities(conn.connectionId),
  };
}

/** @param {any} cloudV2 @param {z.infer<typeof TransferStartSchema>} input @param {AbortSignal} signal */
async function prepareRequest(cloudV2, input, signal) {
  const srcTarget = resolveAuthoritativeEndpoint(cloudV2, input.srcTarget);
  const dstTarget = resolveAuthoritativeEndpoint(cloudV2, input.dstTarget);
  const outgoing = srcTarget.kind === TARGET_KINDS.LOCAL;
  if (outgoing === (dstTarget.kind === TARGET_KINDS.LOCAL)) {
    throw createCloudError('INVALID_TRANSFER_TARGETS', 'Select one local and one cloud endpoint');
  }
  if (input.entityKind === 'session') {
    const native = input.sourceNativeSessionId || input.entityId;
    const source = outgoing ? native : computeClientSessionKey(
      computeTargetKey(srcTarget), native,
    );
    if (input.entityId !== source) {
      throw createCloudError('SOURCE_SESSION_MISMATCH', 'Source session does not belong to this target');
    }
  }
  const cloud = outgoing ? dstTarget : srcTarget;
  const session = cloudV2.accounts.requireSession(cloud.connectionId, cloud.spaceId);
  const ctx = await cloudV2.accounts.requestContext(session);
  signal.throwIfAborted();
  const active = ctx.signal ? AbortSignal.any([ctx.signal, signal]) : signal;
  const negotiation = await awaitPreparation(active, () =>
    session.provider.negotiateCapabilities({ ...ctx, signal: active }));
  signal.throwIfAborted();
  cloudV2.accounts.assertCurrent(session);
  cloud.capabilities = negotiation.capabilities;
  cloudV2.setConnectionCapabilities(cloud.connectionId, cloud.capabilities);
  if (!cloud.capabilities?.executionSwitches) {
    throw createCloudError('CAPABILITY_UNAVAILABLE', 'This server does not support verified session switches');
  }
  return { ...input, srcTarget, dstTarget, accountSignal: ctx.signal };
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
      nodeId: cloudV2.localNodeId || 'local',
      spaceId: 'local',
      origin: 'local',
      trustTier: deriveTrustTier({ kind: TARGET_KINDS.LOCAL, origin: 'local' }),
      computeBilling: COMPUTE_BILLING.UNMETERED_USER,
      modelBilling: MODEL_BILLING.BYOK_UNMETERED,
      displayName: '本机',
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
    targets.push({
      ...view,
      capabilities,
      transferHoldMilliCredits: transferHoldMilliCredits(view.computeBilling, capabilities),
      transport: view.available ? 'desktop-ipc' : null,
    });
  }
  return targets;
}

/** @param {any} cloudV2 @param {z.infer<typeof AuthActionSchema>} input */
async function executeAuthAction(cloudV2, input) {
  const accounts = cloudV2.accounts;
  if (input.action === 'login' || input.action === 'addOtherCloud') {
    const conn = await accounts.login(input);
    return { ok: true, connection: accounts.view(conn) };
  }
  if (input.action === 'logout' || input.action === 'removeOtherCloud') {
    const reason = input.action === 'logout' ? 'sign_out' : 'remove_other_cloud';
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
  if (input.action === 'selectAccount') {
    return { ok: true, connection: accounts.view(accounts.selectAccount(session)) };
  }
  if (input.action === 'selectSpace') {
    return { ok: true, connection: accounts.view(await accounts.changeSpace(session, input.spaceId)) };
  }
  if (input.action === 'revokeDevice') {
    return { ok: true, devices: await accounts.revokeDevice(session, input.deviceId) };
  }
  if (input.action === 'refreshDevices') {
    return { ok: true, devices: await accounts.refreshDevices(session) };
  }
  const redeemed = await session.provider.redeemCreditCode(await accounts.requestContext(session), input.code);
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
  /** @type {(() => void)|undefined} */
  let unsubscribeTargets;

  /** @type {any} */
  let boundFoundation = null;
  /** @type {(() => void) | null} */
  let unsubscribeTransfer = null;
  /** @type {(() => void) | null} */
  let unsubscribeAccounts = null;
  /** @type {WeakSet<object>} */
  const boundWebContents = new WeakSet();

  /** @param {any} cloudV2 */
  function buildStateSnapshot(cloudV2) {
    if (!cloudV2) {
      return { stateSeq, available: false, primaryOrigin: null, connections: [], activeTransfers: [], migrationStatus: null };
    }
    const connections = cloudV2.multiOriginStore.listConnections().map(cloudV2.accounts.view);
    const account = cloudV2.accounts.current();
    const transfers = cloudV2.transferEngine?.listTransfersForUi?.() ?? [];
    const activeTransfers = activeTransfersForUi(transfers);
    const migrationStatus = typeof cloudV2.manifestImporter?.getStatus === 'function'
      ? cloudV2.manifestImporter.getStatus()
      : null;
    return /** @type {Record<string, unknown>} */ (stripSecretFields({
      stateSeq, creditRevision,
      available: true,
      primaryOrigin: cloudV2.primaryOrigin,
      connections, targets: buildTargetsList(cloudV2),
      signedIn: account?.conn.kind === TARGET_KINDS.PRIMARY_CLOUD,
      primaryConnectionId: account?.conn.kind === TARGET_KINDS.PRIMARY_CLOUD ? account.conn.connectionId : null,
      devices: account?.devices ?? [], deviceError: account?.deviceError ?? null,
      activeTransfers, ...retiredSessions(transfers),
      migrationStatus,
    }));
  }

  // A terminal event can be lost independently of the invoke reply. The
  // receipt must carry the same version of the catalogs that excludes the
  // source, including all earlier transfers and completed returns.
  /** @param {any} cloudV2 @param {Record<string,any>} result */
  function transferReply(cloudV2, result) {
    const row = result.transfer ?? result.entry;
    if (row && isTerminalWalState(row.state)) {
      return { .../** @type {Record<string,unknown>} */ (stripSecretFields(result)), snapshot: buildStateSnapshot(cloudV2) };
    }
    return stripSecretFields(result);
  }

  /** @param {Record<string, unknown>} [extra] */
  function pushStateChanged(extra = {}) {
    stateSeq += 1;
    const wc = options.getHarnessWebContents?.();
    if (!wc || (typeof wc.isDestroyed === 'function' && wc.isDestroyed())) return;
    bindHarnessWebContents(wc);
    const payload = stripSecretFields({
      ...buildStateSnapshot(getCloudV2()),
      ...extra,
      stateSeq,
    });
    wc.send(STATE_CHANGED_EVENT, payload);
  }

  /**
   * Wire live `render-process-gone` / `destroyed` / `did-start-loading` disconnect events
   * on the harness `webContents` into `transferEngine.notifyRendererDisconnected`.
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
  }

  /**
   * Subscribe live to `cloudV2.transferEngine` so `pendingPrompt`/`nonce` & phase transitions
   * immediately broadcast on `shell:cloud-v2-state-changed`.
   * @param {any} cloudV2
   */
  function bindCloudV2(cloudV2) {
    if (!cloudV2 || cloudV2 === boundFoundation) return;
    if (unsubscribeTransfer) {
      unsubscribeTransfer();
      unsubscribeTransfer = null;
    }
    unsubscribeTargets?.();
    relay.prune();
    unsubscribeTargets = cloudV2.envRegistry?.subscribe(() => relay.prune(cloudV2.envRegistry));
    pendingCredits.clear();
    boundFoundation = cloudV2;
    unsubscribeAccounts?.();
    unsubscribeAccounts = cloudV2.accounts?.subscribe(() => pushStateChanged({ trigger: 'account:changed' }));
    if (typeof cloudV2.transferEngine?.subscribeStateChanged === 'function') {
      unsubscribeTransfer = cloudV2.transferEngine.subscribeStateChanged((/** @type {any} */ _entry, /** @type {Record<string, unknown>} */ event) => {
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
      });
    }
    bindHarnessWebContents(options.getHarnessWebContents?.());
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

  mount('shell:cloud-v2-get-credits', async (_event, rawInput = {}) => {
    const parsed = GetCreditsSchema.safeParse(rawInput ?? {});
    if (!parsed.success) return ipcFailure('VALIDATION_ERROR', parsed.error.message);
    const cloudV2 = resolveLiveCloudV2();
    if (!cloudV2) return ipcFailure('CLOUD_V2_UNAVAILABLE', 'Cloud v2 service is unavailable');
    try {
      const session = cloudV2.accounts.requireSession(parsed.data.connectionId);
      const { conn, provider } = session;
      const reqCtx = await cloudV2.accounts.requestContext(session);
      await cloudV2.transferEngine?.reconcileCreditReleases?.({ connectionId: conn.connectionId, spaceId: conn.spaceId });
      cloudV2.accounts.assertCurrent(session);
      const balance = await provider.getCreditsBalance(reqCtx);
      const ledger = parsed.data.includeLedger === true
        ? await provider.getCreditsLedger(reqCtx, { cursor: parsed.data.cursor, limit: parsed.data.limit })
        : null;
      cloudV2.accounts.assertCurrent(session);
      return stripSecretFields({
        ok: true, connectionId: conn.connectionId, spaceId: conn.spaceId, tenantId: conn.tenantId,
        generationId: session.generationId, balance, ledger,
      });
    } catch (err) {
      return toSafeIpcFailure(err, 'CREDITS_FETCH_FAILED');
    }
  });

  mount('shell:cloud-v2-auth-action', async (_event, rawInput) => {
    const parsed = AuthActionSchema.safeParse(rawInput);
    if (!parsed.success) return ipcFailure('VALIDATION_ERROR', parsed.error.message);
    const cloudV2 = resolveLiveCloudV2();
    if (!cloudV2) return ipcFailure('CLOUD_V2_UNAVAILABLE', 'Cloud v2 service is unavailable');
    let trigger = 'auth:failed';
    try {
      const res = await executeAuthAction(cloudV2, parsed.data);
      if (res?.ok === true) trigger = `auth:${parsed.data.action}`;
      return stripSecretFields(res);
    } catch (err) {
      return toSafeIpcFailure(err, 'AUTH_ACTION_FAILED');
    } finally {
      // A transport failure does not prove the redemption was rolled back.
      if (parsed.data.action === 'redeemCredits') creditRevision++;
      pushStateChanged({ trigger });
    }
  });

  mount('shell:cloud-v2-read-offline', async (_event, rawInput) => {
    const parsed = ReadOfflineSchema.safeParse(rawInput);
    if (!parsed.success) return ipcFailure('VALIDATION_ERROR', parsed.error.message);
    const cloudV2 = resolveLiveCloudV2();
    if (!cloudV2) return ipcFailure('CLOUD_V2_UNAVAILABLE', 'Connection unavailable');
    try {
      const { connectionId, spaceId, generationId, sessionId } = parsed.data;
      const session = cloudV2.accounts.requireSession(connectionId, spaceId, generationId);
      const context = await cloudV2.accounts.requestContext(session);
      const value = await session.provider.readOffline(context, spaceId, sessionId);
      cloudV2.accounts.assertCurrent(session);
      return { ok: true, value };
    } catch (error) {
      return toSafeIpcFailure(error, 'CLOUD_READ_FAILED');
    }
  });

  mount('shell:cloud-v2-ensure-ready', async (_event, rawInput) => {
    const parsed = EnsureReadySchema.safeParse(rawInput);
    if (!parsed.success) return ipcFailure('VALIDATION_ERROR', parsed.error.message);
    const cloudV2 = resolveLiveCloudV2();
    if (!cloudV2) return ipcFailure('CLOUD_V2_UNAVAILABLE', 'Cloud v2 service is unavailable');
    try {
      const session = cloudV2.accounts.requireSession(parsed.data.connectionId, parsed.data.spaceId, parsed.data.generationId);
      const { conn, provider } = session;
      const spaceId = conn.spaceId;
      const reqCtx = await cloudV2.accounts.requestContext(session);
      const read = () => probeEnvironment({
        provider,
        requestContext: reqCtx,
        origin: conn.origin,
        spaceId,
        sessionId: parsed.data.sessionId,
        kind: conn.kind,
        ssrfPolicy: { allowLoopbackDev: conn.allowLoopbackDev, allowPrivateNetwork: conn.allowPrivateNetwork },
      }, reqCtx.signal);
      const probe = parsed.data.wake === false ? await read() : await waitForCloudReadiness({
        signal: reqCtx.signal,
        probe: read,
        wake: () => provider.ensureRuntimeAwake(reqCtx, spaceId),
        onProgress: ({ reasonCode }) => {
          const next = reasonCode === 'RUNTIME_NOT_RUNNING' || reasonCode === 'RUNTIME_STOPPED'
            ? 'Sleeping'
            : 'Warming';
          cloudV2.accounts.reportReadinessState?.(conn.connectionId, next, reasonCode || 'readiness_progress');
        },
      });
      cloudV2.accounts.assertCurrent(session);
      if (probe.capabilities && typeof cloudV2.setConnectionCapabilities === 'function') {
        cloudV2.setConnectionCapabilities(conn.connectionId, probe.capabilities);
      }
      if (probe.state !== 'ready') {
        const mappedState = probe.reasonCode === 'RUNTIME_NOT_RUNNING' || probe.reasonCode === 'RUNTIME_STOPPED'
          ? 'Sleeping'
          : (probe.reasonCode === 'RUNTIME_STARTING' || probe.reasonCode === 'MODEL_CATALOG_NOT_READY'
            ? 'Warming'
            : 'Degraded');
        cloudV2.accounts.reportReadinessState?.(conn.connectionId, mappedState, probe.reasonCode || 'readiness_not_ready');
        const message = probe.reasonCode === 'RUNTIME_NOT_RUNNING' ? '云端已暂停'
          : probe.reasonCode === 'MODEL_CATALOG_NOT_READY' ? '云端模型尚未就绪' : '目标环境尚未就绪';
        return stripSecretFields(ipcFailure(probe.reasonCode || 'RUNTIME_NOT_READY', message, { probe }));
      }
      cloudV2.accounts.reportReadinessState?.(conn.connectionId, 'Connected', 'readiness_ready');
      return stripSecretFields({ ok: true, probe });
    } catch (err) {
      return toSafeIpcFailure(err, 'ENSURE_READY_FAILED');
    }
  });

  mount('shell:cloud-v2-transfer-start', async (_event, rawInput) => {
    const parsed = TransferStartSchema.safeParse(rawInput);
    if (!parsed.success) return ipcFailure('VALIDATION_ERROR', parsed.error.message);
    const cloudV2 = resolveLiveCloudV2();
    if (!cloudV2?.transferEngine) return ipcFailure('CLOUD_V2_UNAVAILABLE', 'Cloud v2 transfer engine is unavailable');
    try {
      const result = await cloudV2.transferEngine.prepareAndStart(parsed.data,
        (/** @type {AbortSignal} */ signal) => prepareRequest(cloudV2, parsed.data, signal));
      return transferReply(cloudV2, transferResult(result));
    } catch (err) {
      return toSafeIpcFailure(err, 'TRANSFER_START_FAILED');
    }
  });

  mount('shell:cloud-v2-transfer-status', (_event, rawInput) => {
    const parsed = TransferLookupSchema.safeParse(rawInput);
    if (!parsed.success) return ipcFailure('VALIDATION_ERROR', parsed.error.message);
    const cloudV2 = resolveLiveCloudV2();
    if (!cloudV2?.transferEngine) return ipcFailure('CLOUD_V2_UNAVAILABLE', 'Cloud v2 transfer engine is unavailable');
    const { opId } = parsed.data;
    return transferReply(cloudV2, { ok: true, opId, stateSeq, transfer: cloudV2.transferEngine.statusForUi(opId) });
  });

  mount('shell:cloud-v2-transfer-cancel', (_event, rawInput) => {
    const parsed = TransferLookupSchema.safeParse(rawInput);
    if (!parsed.success) return ipcFailure('VALIDATION_ERROR', parsed.error.message);
    const cloudV2 = resolveLiveCloudV2();
    if (!cloudV2?.transferEngine) return ipcFailure('CLOUD_V2_UNAVAILABLE', 'Cloud v2 transfer engine is unavailable');
    try {
      const result = cloudV2.transferEngine.cancelTransfer(parsed.data.opId);
      pushStateChanged({ trigger: 'transfer:cancel', opId: parsed.data.opId });
      return stripSecretFields(result);
    } catch (err) {
      return toSafeIpcFailure(err, 'TRANSFER_CANCEL_FAILED');
    }
  });

  mount('shell:cloud-v2-transfer-respond', (_event, rawInput) => {
    const parsed = TransferRespondSchema.safeParse(rawInput);
    if (!parsed.success) return ipcFailure('VALIDATION_ERROR', parsed.error.message);
    const cloudV2 = resolveLiveCloudV2();
    if (!cloudV2?.transferEngine) return ipcFailure('CLOUD_V2_UNAVAILABLE', 'Cloud v2 transfer engine is unavailable');
    try {
      return stripSecretFields(cloudV2.transferEngine.respondTransfer(parsed.data));
    } catch (err) {
      return toSafeIpcFailure(err, 'TRANSFER_RESPOND_FAILED');
    }
  });

  mount('shell:cloud-v2-transfer-recover', async (_event, rawInput) => {
    const parsed = TransferRecoverSchema.safeParse(rawInput);
    if (!parsed.success) return ipcFailure('VALIDATION_ERROR', parsed.error.message);
    const cloudV2 = resolveLiveCloudV2();
    if (!cloudV2?.transferEngine) return ipcFailure('CLOUD_V2_UNAVAILABLE', 'Cloud v2 transfer engine is unavailable');
    try {
      return transferReply(cloudV2, transferResult(await cloudV2.transferEngine.recoverTransfer(parsed.data)));
    } catch (err) {
      return toSafeIpcFailure(err, 'TRANSFER_RECOVER_FAILED');
    }
  });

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
