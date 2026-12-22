'use strict';

const { validateRedeemSubscriptionReceipt, validateSpaceSandboxReceipt } = require('./cloud-api');
const {
  createCloudError,
  isPlainObject,
  normalizeNonEmptyId,
  normalizeServerOrigin,
} = require('./crypto-envelope');
const { packLocalSessionToBundleAsync, restoreBundleToLocalSessionAsync } = require('./portable-bundle');
const { createExecutionSwitchEngine } = require('./execution-switch');
const { normalizeSubscriptionSummary } = require('../../shared/cloud-validation.mjs');

const EXTERNAL_PROVIDER_RE = /^[a-z0-9][a-z0-9_-]{0,63}$/i;
const { createDispatchBillingLedger } = require('./dispatch-ledger');

/**
 * Normalize billing summary query parameters (`spaceId`, `limit`, `offset`, `kind`).
 * @param {Record<string, any>} opts
 */
function parseBillingQuery(opts) {
  const spaceId = typeof opts?.spaceId === 'string' && opts.spaceId.trim() ? opts.spaceId.trim() : undefined;
  const limit = Number.isInteger(opts?.limit) && Number(opts.limit) > 0 ? Math.min(Number(opts.limit), 100) : 20;
  const offset = Number.isInteger(opts?.offset) && Number(opts.offset) >= 0 ? Number(opts.offset) : 0;
  const kind = typeof opts?.kind === 'string' && opts.kind.trim() ? opts.kind.trim() : undefined;
  return { spaceId, limit, offset, kind };
}

/**
 * Normalize billing account fields for desktop UI consumers.
 * @param {any} account
 */
function pickBillingAccountFields(account) {
  return {
    account: account || null,
    balanceCents: account?.balanceCents ?? null,
    currency: typeof account?.currency === 'string' && account.currency ? account.currency : 'USD',
    quotaLimitCents: account?.quotaLimitCents,
    usedThisPeriodCents: account?.usedThisPeriodCents ?? null,
    status: typeof account?.status === 'string' ? account.status : '',
    subscription: normalizeSubscriptionSummary(account?.subscription),
  };
}

/**
 * Format billing account and ledger payloads into a consistent desktop IPC summary.
 * @param {any} account
 * @param {any} ledger
 * @param {number} limit
 * @param {number} offset
 */
function formatBillingSummary(account, ledger, limit, offset) {
  const items = Array.isArray(ledger?.items) ? ledger.items : (Array.isArray(ledger) ? ledger : []);
  return {
    ok: true,
    ...(account?.enabled === false ? { enabled: false } : {}),
    items,
    ledger: items,
    total: Number.isFinite(ledger?.total) ? Number(ledger.total) : items.length,
    limit: Number.isFinite(ledger?.limit) ? Number(ledger.limit) : limit,
    offset: Number.isFinite(ledger?.offset) ? Number(ledger.offset) : offset,
    ...pickBillingAccountFields(account),
  };
}

/** @param {any} uploaded @param {string} sourceId @param {string} spaceId */
function assertNewSessionInSpace(uploaded, sourceId, spaceId) {
  const targetId = uploaded?.cloudSessionId || uploaded?.sessionId;
  if (typeof targetId !== 'string' || !targetId.trim() || targetId === sourceId || uploaded.ok === false
      || (uploaded.spaceId && uploaded.spaceId !== spaceId)
      || (uploaded.session?.spaceId && uploaded.session.spaceId !== spaceId)) {
    throw createCloudError('SESSION_BUNDLE_IMPORT_FAILED', 'Cloud did not confirm a new session in this Space');
  }
}

/** @param {...unknown} values */
function pickTrimmedString(...values) {
  for (const v of values) {
    if (typeof v === 'string' && v.trim()) return v.trim();
  }
  return undefined;
}

/**
 * Normalize uploaded session bundle receipt with target execution metadata.
 * @param {Record<string, any>} uploaded
 * @param {Record<string, any>} packed
 * @param {string} spaceId
 */
function formatExportedSessionReceipt(uploaded, packed, spaceId) {
  const cloudSessionId = pickTrimmedString(uploaded.cloudSessionId, uploaded.sessionId, uploaded.session?.sessionId) || '';
  const targetMode = uploaded.targetMode || uploaded.session?.targetMode;
  const executionTarget = uploaded.executionTarget || uploaded.session?.executionTarget;
  const targetDeviceId = uploaded.targetDeviceId || uploaded.session?.targetDeviceId;
  return {
    ...uploaded,
    ok: true,
    spaceId,
    localSessionId: packed.localSessionId,
    sessionId: cloudSessionId,
    cloudSessionId,
    ...(targetMode ? { targetMode } : {}),
    ...(executionTarget ? { executionTarget } : {}),
    ...(targetDeviceId ? { targetDeviceId } : {}),
    ...(typeof uploaded.materialized === 'boolean' ? { materialized: uploaded.materialized } : {}),
    bundleSha256: uploaded.bundleSha256 || packed.bundleSha256,
    manifest: uploaded.manifest || packed.manifest,
  };
}

/**
 * Phase 2 Wisle Cloud runtime operations: external OAuth providers, billing/quota
 * summary, and Portable Session Bundle v1 export/import. Kept separate from
 * `cloud-runtime.js` to preserve modular line and complexity budgets.
 * @param {{
 *   apiClient: any,
 *   runBrowserSignIn: (params: {
 *     requestedOrigin?: string,
 *     spaceId?: string | null,
 *     requireOAuthEnabled?: boolean,
 *     buildAuthOptions: (ctx: { targetOrigin: string, serverInfo: Record<string, any> | null }) => {
 *       serverOrigin: string,
 *       authorizationEndpoint?: string,
 *       tokenEndpoint?: string,
 *       spaceId?: string,
 *       scope?: string,
 *     },
 *   }) => Promise<any>,
 *   getServerOrigin: () => string,
 *   getActiveSession: () => { serverOrigin: string, accessToken: string, userId?: string } | null,
 *   getSessionEpoch?: () => number,
 *   withFreshAuth?: <T>(fn: (session: { serverOrigin: string, accessToken: string, userId?: string, sessionEpoch?: number }) => Promise<T>) => Promise<T>,
 *   getActiveSpaceId: () => string | null,
 *   updateSpaceSummary?: (space: Record<string, any>, expectedSession?: { serverOrigin: string, userId?: string | null, sessionEpoch?: number }) => boolean | void,
 *   refreshActiveUserProfile?: (expectedSession: { serverOrigin: string, userId?: string | null, sessionEpoch?: number }) => Promise<boolean | void>,
 *   getDefaultDshHome: () => string | null,
 *   getDeviceId?: () => string | null,
 *   whaleCodec?: { sealBotDomainState?: (ctx: Record<string, any>) => Promise<any>, hydrateBotDomainState?: (ctx: Record<string, any>) => Promise<any> },
 *   ledgerFile?: string,
 *   getBudgetLimitUsd?: () => number | null | undefined,
 *   clientVersion: string,
 *   now: () => number,
 *   log?: (line: string) => void,
 * }} deps
 */
function createPhase2CloudOps(deps) {
  const executionSwitch = createExecutionSwitchEngine({
    apiClient: deps.apiClient,
    getDefaultDshHome: deps.getDefaultDshHome,
    getActiveSession: deps.getActiveSession,
    getActiveSpaceId: deps.getActiveSpaceId,
    getSessionEpoch: deps.getSessionEpoch,
    withFreshAuth: deps.withFreshAuth,
    getDeviceId: deps.getDeviceId,
    clientVersion: deps.clientVersion,
    whaleCodec: deps.whaleCodec,
    now: deps.now,
    log: deps.log,
  });
  function billingScope() {
    const account = deps.getActiveSession();
    return JSON.stringify([account?.serverOrigin, account?.userId, deps.getActiveSpaceId()]);
  }
  const billingLedger = createDispatchBillingLedger({
    file: deps.ledgerFile, scope: billingScope,
    getBudgetLimitUsd: deps.getBudgetLimitUsd,
    now: deps.now,
  });
  function requireSignedInSession() {
    const session = deps.getActiveSession();
    if (!session || typeof session.accessToken !== 'string' || !session.accessToken.trim()) {
      throw createCloudError('CLOUD_NOT_SIGNED_IN', 'Cloud sign-in is required');
    }
    return session;
  }

  /**
   * Execute an API call with single-flight token refresh when provided.
   * @template T
   * @param {(session: { serverOrigin: string, accessToken: string, userId?: string, sessionEpoch?: number }) => Promise<T>} fn
   * @returns {Promise<T>}
   */
  async function runAuth(fn) {
    if (typeof deps.withFreshAuth === 'function') {
      return await deps.withFreshAuth(fn);
    }
    return await fn(requireSignedInSession());
  }

  /** @param {{ serverOrigin: string, userId?: string | null }} session */
  function captureSessionIdentity(session) {
    return {
      serverOrigin: session.serverOrigin,
      userId: typeof session.userId === 'string' && session.userId ? session.userId : null,
      ...(typeof deps.getSessionEpoch === 'function' ? { sessionEpoch: deps.getSessionEpoch() } : {}),
    };
  }

  /** @param {{ serverOrigin: string, userId?: string | null, sessionEpoch?: number }} captured */
  function assertSameActiveSession(captured) {
    const current = deps.getActiveSession();
    if (
      !current
      || typeof current.accessToken !== 'string'
      || !current.accessToken.trim()
      || current.serverOrigin !== captured.serverOrigin
      || (captured.userId && current.userId && current.userId !== captured.userId)
      || (captured.sessionEpoch !== undefined && typeof deps.getSessionEpoch === 'function' && deps.getSessionEpoch() !== captured.sessionEpoch)
    ) {
      throw createCloudError('CLOUD_SESSION_CHANGED', 'Cloud session changed before request completed');
    }
  }

  /** @param {{ serverOrigin?: string }} [opts] */
  async function listAuthProviders(opts = {}) {
    if (opts !== undefined && opts !== null && !isPlainObject(opts)) {
      throw createCloudError('VALIDATION_ERROR', 'listAuthProviders options must be an object');
    }
    const rawOrigin = typeof opts?.serverOrigin === 'string' && opts.serverOrigin.trim()
      ? opts.serverOrigin.trim()
      : (deps.getActiveSession()?.serverOrigin || deps.getServerOrigin());
    if (!rawOrigin) {
      return { ok: true, serverOrigin: '', providers: [] };
    }
    const targetOrigin = normalizeServerOrigin(rawOrigin);
    const data = await deps.apiClient.listAuthProviders(targetOrigin);
    const providers = Array.isArray(data?.providers)
      ? data.providers
      : (Array.isArray(data) ? data : []);
    return {
      ok: true,
      serverOrigin: targetOrigin,
      providers,
    };
  }

  /** @param {{ provider: string, serverOrigin?: string, spaceId?: string, scope?: string }} payload */
  async function signInExternalOAuth(payload) {
    if (!isPlainObject(payload)) {
      throw createCloudError('VALIDATION_ERROR', 'signInExternalOAuth payload must be an object');
    }
    const provider = normalizeNonEmptyId(payload.provider, 'provider', 64);
    if (!EXTERNAL_PROVIDER_RE.test(provider)) {
      throw createCloudError('VALIDATION_ERROR', `Invalid external OAuth provider: ${provider}`);
    }
    const spaceId = typeof payload.spaceId === 'string' && payload.spaceId.trim() ? payload.spaceId.trim() : null;
    const scope = typeof payload.scope === 'string' && payload.scope.trim() ? payload.scope.trim() : undefined;
    return await deps.runBrowserSignIn({
      requestedOrigin: payload.serverOrigin,
      spaceId,
      requireOAuthEnabled: false,
      buildAuthOptions: ({ targetOrigin, serverInfo }) => ({
        serverOrigin: targetOrigin,
        authorizationEndpoint: `/api/v1/auth/external/${encodeURIComponent(provider)}/start?redirect=true`,
        tokenEndpoint: serverInfo?.oauth?.tokenEndpoint || '/api/v1/auth/oauth/token',
        ...(spaceId ? { spaceId } : {}),
        ...(scope ? { scope } : {}),
      }),
    });
  }

  /** @param {{ spaceId?: string, limit?: number, offset?: number, kind?: string }} [opts] */
  async function getBillingSummary(opts = {}) {
    if (opts !== undefined && opts !== null && !isPlainObject(opts)) {
      throw createCloudError('VALIDATION_ERROR', 'getBillingSummary options must be an object');
    }
    const session = requireSignedInSession();
    const captured = captureSessionIdentity(session);
    const { spaceId, limit, offset, kind } = parseBillingQuery(opts);
    try {
      const [account, ledger] = await Promise.all([
        runAuth(({ serverOrigin, accessToken }) => deps.apiClient.getBillingAccount(serverOrigin, accessToken, { spaceId })),
        runAuth(({ serverOrigin, accessToken }) => deps.apiClient.listBillingLedger(serverOrigin, accessToken, { spaceId, limit, offset, kind })),
      ]);
      assertSameActiveSession(captured);
      return formatBillingSummary(account, ledger, limit, offset);
    } catch (error) {
      // Preserve this explicit server status across Electron's error serialization.
      if (/** @type {any} */ (error)?.code !== 'BILLING_DISABLED') throw error;
      assertSameActiveSession(captured);
      return { ok: false, enabled: false, code: 'BILLING_DISABLED' };
    }
  }

  /** @param {{ code: string, spaceId?: string }} payload */
  async function redeemSubscriptionCode(payload) {
    if (!isPlainObject(payload)) {
      throw createCloudError('VALIDATION_ERROR', 'redeemSubscriptionCode payload must be an object');
    }
    const session = requireSignedInSession();
    const captured = captureSessionIdentity(session);
    const code = normalizeNonEmptyId(payload.code, 'code', 128).toUpperCase();
    const rawSpaceId = typeof payload.spaceId === 'string' && payload.spaceId.trim()
      ? payload.spaceId.trim()
      : '';
    const spaceId = rawSpaceId ? normalizeNonEmptyId(rawSpaceId, 'spaceId', 128) : undefined;
    const res = await runAuth(({ serverOrigin, accessToken }) => deps.apiClient.redeemSubscriptionCode(serverOrigin, accessToken, {
      code,
      ...(spaceId ? { spaceId } : {}),
    }));
    assertSameActiveSession(captured);
    const { subscription, redemption } = validateRedeemSubscriptionReceipt(res);
    if (typeof deps.refreshActiveUserProfile === 'function') {
      try {
        await deps.refreshActiveUserProfile(captured);
      } catch {
        // Best-effort profile/spaces sync after subscription activation.
      }
    }
    return {
      ok: true,
      subscription: normalizeSubscriptionSummary(subscription),
      redemption,
    };
  }

  /** @param {{ spaceId?: string, machineSize: 's_1c2g' | 's_2c2g' | 'm_2c4g' }} payload */
  async function setSpaceSandboxConfig(payload) {
    if (!isPlainObject(payload)) {
      throw createCloudError('VALIDATION_ERROR', 'setSpaceSandboxConfig payload must be an object');
    }
    const session = requireSignedInSession();
    const captured = captureSessionIdentity(session);
    const spaceId = normalizeNonEmptyId(payload.spaceId || deps.getActiveSpaceId(), 'spaceId', 128);
    const machineSize = typeof payload.machineSize === 'string' ? payload.machineSize.trim() : '';
    if (machineSize !== 's_1c2g' && machineSize !== 's_2c2g' && machineSize !== 'm_2c4g') {
      throw createCloudError('VALIDATION_ERROR', "machineSize must be 's_1c2g', 's_2c2g', or 'm_2c4g'");
    }
    const res = await runAuth(({ serverOrigin, accessToken }) => deps.apiClient.setSpaceSandboxConfig(serverOrigin, accessToken, spaceId, {
      machineSize,
    }));
    assertSameActiveSession(captured);
    const { space, sandboxMachineSize } = validateSpaceSandboxReceipt(res, spaceId);
    const updatedSpace = {
      ...space,
      sandboxMachineSize,
    };
    if (typeof deps.updateSpaceSummary === 'function') {
      deps.updateSpaceSummary(updatedSpace, captured);
    }
    return {
      ok: true,
      spaceId,
      sandboxMachineSize,
      space: updatedSpace,
    };
  }

  /** @param {Record<string, any>} payload */
  function assertNoPayloadDshHome(payload) {
    if (Object.prototype.hasOwnProperty.call(payload, 'dshHome') && payload.dshHome !== undefined) {
      throw createCloudError('VALIDATION_ERROR', 'dshHome override is not allowed');
    }
  }

  // Capture the source account *before* packing. A token refresh may retry
  // under a new session, but the data must never follow the new identity.
  function bindBundleTransfer() {
    const captured = captureSessionIdentity(requireSignedInSession());
    const activeSpace = deps.getActiveSpaceId();
    const check = () => {
      assertSameActiveSession(captured);
      if (activeSpace !== deps.getActiveSpaceId()) {
        throw createCloudError('CLOUD_SESSION_CHANGED', 'Active Space changed during session transfer');
      }
    };
    /** @param {(session: { serverOrigin: string, accessToken: string }) => Promise<any>} fn */
    return async (fn) => {
      check();
      const result = await runAuth((fresh) => {
        check();
        if (fresh.serverOrigin !== captured.serverOrigin || (fresh.userId || null) !== captured.userId
            || (fresh.sessionEpoch !== undefined && captured.sessionEpoch !== undefined && fresh.sessionEpoch !== captured.sessionEpoch)) {
          throw createCloudError('CLOUD_SESSION_CHANGED', 'Account changed during session transfer');
        }
        return fn(fresh);
      });
      check();
      return result;
    };
  }

  /** @param {Record<string, any>} payload */
  async function exportSessionToCloud(payload) {
    if (!isPlainObject(payload)) {
      throw createCloudError('VALIDATION_ERROR', 'exportSessionToCloud payload must be an object');
    }
    assertNoPayloadDshHome(payload);
    const transfer = bindBundleTransfer();
    const sessionId = normalizeNonEmptyId(payload.sessionId, 'sessionId', 256);
    const spaceId = normalizeNonEmptyId(payload.spaceId || deps.getActiveSpaceId(), 'spaceId', 128);
    const dshHome = deps.getDefaultDshHome();

    const packed = await packLocalSessionToBundleAsync({
      dshHome: dshHome || undefined,
      sessionId,
      spaceId,
      cwd: pickTrimmedString(payload.cwd, payload.workspacePath),
      title: pickTrimmedString(payload.title),
      workspaceRef: isPlainObject(payload.workspaceRef) ? payload.workspaceRef : undefined,
      modelContext: isPlainObject(payload.modelContext) ? payload.modelContext : undefined,
      clientVersion: deps.clientVersion,
      now: deps.now,
      serializeUploadPayload: true,
      materialize: payload.materialize !== false,
    });

    const uploaded = await transfer(({ serverOrigin, accessToken }) => deps.apiClient.importSessionBundle(
      serverOrigin,
      accessToken,
      spaceId,
      packed.uploadBodyBytes,
    ));
    assertNewSessionInSpace(uploaded, packed.localSessionId, spaceId);
    return formatExportedSessionReceipt(uploaded, packed, spaceId);
  }

  /** @param {Record<string, any>} payload */
  async function importSessionFromCloud(payload) {
    if (!isPlainObject(payload)) {
      throw createCloudError('VALIDATION_ERROR', 'importSessionFromCloud payload must be an object');
    }
    assertNoPayloadDshHome(payload);
    let bundle = isPlainObject(payload.bundle) ? payload.bundle : null;
    if (!bundle) {
      const transfer = bindBundleTransfer();
      const spaceId = normalizeNonEmptyId(payload.spaceId || deps.getActiveSpaceId(), 'spaceId', 128);
      if (typeof payload.bundleId === 'string' && payload.bundleId.trim()) {
        const cleanBundleId = normalizeNonEmptyId(payload.bundleId, 'bundleId', 128);
        bundle = await transfer(({ serverOrigin, accessToken }) => deps.apiClient.fetchSessionBundle(
          serverOrigin,
          accessToken,
          spaceId,
          cleanBundleId,
        ));
      } else {
        const cloudSessionId = normalizeNonEmptyId(payload.sessionId, 'sessionId', 128);
        const exportBody = isPlainObject(payload.workspaceRef) ? { workspaceRef: payload.workspaceRef } : {};
        bundle = await transfer(({ serverOrigin, accessToken }) => deps.apiClient.exportSessionBundle(
          serverOrigin,
          accessToken,
          spaceId,
          cloudSessionId,
          exportBody,
        ));
      }
      if (!bundle || (bundle.spaceId && bundle.spaceId !== spaceId)) {
        throw createCloudError('SESSION_BUNDLE_EXPORT_FAILED', 'Cloud did not return a session from this Space');
      }
    }

    const dshHome = deps.getDefaultDshHome();
    return await restoreBundleToLocalSessionAsync(/** @type {Record<string, any>} */ (bundle), {
      dshHome: dshHome || undefined,
      localSessionId: typeof payload.localSessionId === 'string' ? payload.localSessionId : undefined,
      parentSessionId: typeof payload.parentSessionId === 'string' ? payload.parentSessionId : undefined,
      sessionIdMap: isPlainObject(payload.sessionIdMap)
        ? /** @type {Record<string, string>} */ (payload.sessionIdMap)
        : undefined,
      targetCwd: typeof payload.targetCwd === 'string' ? payload.targetCwd : payload.targetWorkspacePath,
      compression: payload.compression === 'none' ? 'none' : 'zstd',
      now: deps.now,
    });
  }

  return {
    listAuthProviders,
    signInExternalOAuth,
    getBillingSummary,
    billingScope, closeLedger: billingLedger.close,
    handleCloudBilling: billingLedger.handle,
    getDispatchReservation: billingLedger.getReservation,
    recordMeteringEvent: billingLedger.meter,
    reserveDispatchBudget: billingLedger.reserve,
    settleDispatchBudget: billingLedger.settle,
    releaseDispatchBudget: billingLedger.release,
    redeemSubscriptionCode,
    setSpaceSandboxConfig,
    exportSessionToCloud,
    importSessionFromCloud,
    startSwitch: (/** @type {Record<string, any>} */ payload) => executionSwitch.startSwitch(payload),
    getSwitch: (/** @type {string | { operationId: string, spaceId?: string }} */ payload) => executionSwitch.getSwitch(payload),
    listPendingSwitches: (/** @type {Record<string, any>} */ opts) => executionSwitch.listPendingSwitches(opts || {}),
    reconcilePendingSwitchesOnBoot: () => executionSwitch.reconcilePendingSwitchesOnBoot(),
    isResourceFrozen: (/** @type {string} */ kind, /** @type {string} */ id) => executionSwitch.isResourceFrozen(kind, id),
  };
}

module.exports = {
  createPhase2CloudOps,
};
