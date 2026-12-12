'use strict';

const { validateRedeemSubscriptionReceipt, validateSpaceSandboxReceipt } = require('./cloud-api');
const {
  createCloudError,
  isPlainObject,
  normalizeNonEmptyId,
  normalizeServerOrigin,
} = require('./crypto-envelope');
const { packLocalSessionToBundleAsync, restoreBundleToLocalSessionAsync } = require('./portable-bundle');
const { normalizeSubscriptionSummary } = require('../../shared/cloud-validation.mjs');

const EXTERNAL_PROVIDER_RE = /^[a-z0-9][a-z0-9_-]{0,63}$/i;
const USD_EPSILON = 1e-9;

/**
 * Normalize a non-negative finite USD amount.
 * @param {unknown} raw
 * @param {string} fieldName
 * @returns {number}
 */
function parseNonNegativeUsd(raw, fieldName) {
  const num = Number(raw);
  if (!Number.isFinite(num) || num < 0) {
    throw createCloudError('VALIDATION_ERROR', `${fieldName} must be a non-negative finite number`);
  }
  return Math.round(num * 1_000_000) / 1_000_000;
}

/**
 * Create an in-process idempotent in-flight billing reservation ledger (`reserve` / `settle` / `release`).
 * Prevents concurrent dispatches from overspending the budget limit and guarantees idempotent settlement/rollback.
 * @param {{
 *   getBudgetLimitUsd?: () => number | null | undefined,
 *   now?: () => number,
 * }} [opts]
 */
function createDispatchBillingLedger(opts = {}) {
  const now = typeof opts.now === 'function' ? opts.now : () => Date.now();
  /** @type {Map<string, { reservationId: string, dispatchId: string, estimatedUsd: number, actualUsd: number | null, usageEventId: string | null, status: 'reserved' | 'settled' | 'released', reason: string, createdAtMs: number, updatedAtMs: number }>} */
  const byDispatchId = new Map();
  /** @type {Map<string, string>} */
  const dispatchByUsageEventId = new Map();
  let totalSettledUsd = 0;

  function totalReservedUsd() {
    let sum = 0;
    for (const rec of byDispatchId.values()) {
      if (rec.status === 'reserved') sum += rec.estimatedUsd;
    }
    return Math.round(sum * 1_000_000) / 1_000_000;
  }

  function snapshotSummary() {
    const rawLimit = typeof opts.getBudgetLimitUsd === 'function' ? opts.getBudgetLimitUsd() : null;
    const budgetLimitUsd = typeof rawLimit === 'number' && Number.isFinite(rawLimit) && rawLimit >= 0 ? rawLimit : null;
    const reservedUsd = totalReservedUsd();
    const remainingUsd = budgetLimitUsd !== null
      ? Math.max(0, Math.round((budgetLimitUsd - totalSettledUsd - reservedUsd) * 1_000_000) / 1_000_000)
      : null;
    return { budgetLimitUsd, settledUsd: totalSettledUsd, reservedUsd, remainingUsd };
  }

  /** @param {Record<string, any>} payload */
  function reserve(payload) {
    const dispatchId = normalizeNonEmptyId(payload.dispatchId, 'dispatchId', 128);
    const estimatedUsd = parseNonNegativeUsd(payload.estimatedUsd, 'estimatedUsd');
    const existing = byDispatchId.get(dispatchId);
    if (existing) {
      if (existing.status === 'reserved') {
        if (Math.abs(existing.estimatedUsd - estimatedUsd) <= USD_EPSILON) {
          return { ok: true, idempotent: true, reservation: { ...existing }, ...snapshotSummary() };
        }
        throw createCloudError('BILLING_RESERVATION_CONFLICT', `Dispatch ${dispatchId} already reserved with different amount`);
      }
      if (existing.status === 'settled') {
        throw createCloudError('BILLING_ALREADY_SETTLED', `Dispatch ${dispatchId} is already settled`);
      }
      throw createCloudError('BILLING_RESERVATION_CONFLICT', `Dispatch ${dispatchId} reservation was already released`);
    }
    const summary = snapshotSummary();
    if (summary.remainingUsd !== null && estimatedUsd > summary.remainingUsd + USD_EPSILON) {
      throw createCloudError(
        'BILLING_INSUFFICIENT_BUDGET',
        `Estimated cost $${estimatedUsd} exceeds remaining budget $${summary.remainingUsd}`,
      );
    }
    const reservationId = typeof payload.reservationId === 'string' && payload.reservationId.trim()
      ? normalizeNonEmptyId(payload.reservationId, 'reservationId', 128)
      : `res_${dispatchId}`;
    const ts = now();
    const record = {
      reservationId,
      dispatchId,
      estimatedUsd,
      actualUsd: null,
      usageEventId: null,
      status: /** @type {'reserved'} */ ('reserved'),
      reason: typeof payload.reason === 'string' ? payload.reason.slice(0, 200) : '',
      createdAtMs: ts,
      updatedAtMs: ts,
    };
    byDispatchId.set(dispatchId, record);
    return { ok: true, idempotent: false, reservation: { ...record }, ...snapshotSummary() };
  }

  /** @param {Record<string, any>} payload */
  function settle(payload) {
    const dispatchId = normalizeNonEmptyId(payload.dispatchId, 'dispatchId', 128);
    const actualUsd = parseNonNegativeUsd(payload.actualUsd, 'actualUsd');
    const usageEventId = normalizeNonEmptyId(payload.usageEventId, 'usageEventId', 128);
    const existingUsageDispatch = dispatchByUsageEventId.get(usageEventId);
    if (existingUsageDispatch && existingUsageDispatch !== dispatchId) {
      throw createCloudError('BILLING_SETTLE_CONFLICT', `usageEventId ${usageEventId} belongs to another dispatch`);
    }
    const existing = byDispatchId.get(dispatchId);
    if (!existing) {
      throw createCloudError('BILLING_RESERVATION_NOT_FOUND', `No budget reservation found for dispatch ${dispatchId}`);
    }
    if (existing.status === 'settled') {
      if (existing.usageEventId === usageEventId && Math.abs(Number(existing.actualUsd) - actualUsd) <= USD_EPSILON) {
        return { ok: true, idempotent: true, reservation: { ...existing }, ...snapshotSummary() };
      }
      throw createCloudError('BILLING_SETTLE_CONFLICT', `Dispatch ${dispatchId} already settled with different usageEventId/amount`);
    }
    if (existing.status === 'released') {
      throw createCloudError('BILLING_RESERVATION_RELEASED', `Cannot settle released reservation for dispatch ${dispatchId}`);
    }
    existing.status = 'settled';
    existing.actualUsd = actualUsd;
    existing.usageEventId = usageEventId;
    existing.reason = typeof payload.reason === 'string' ? payload.reason.slice(0, 200) : existing.reason;
    existing.updatedAtMs = now();
    totalSettledUsd = Math.round((totalSettledUsd + actualUsd) * 1_000_000) / 1_000_000;
    dispatchByUsageEventId.set(usageEventId, dispatchId);
    return { ok: true, idempotent: false, reservation: { ...existing }, ...snapshotSummary() };
  }

  /** @param {Record<string, any>} payload */
  function release(payload) {
    const dispatchId = normalizeNonEmptyId(payload.dispatchId, 'dispatchId', 128);
    const existing = byDispatchId.get(dispatchId);
    if (!existing) {
      return { ok: true, idempotent: true, released: false, reservation: null, ...snapshotSummary() };
    }
    if (existing.status === 'released') {
      return { ok: true, idempotent: true, released: true, reservation: { ...existing }, ...snapshotSummary() };
    }
    if (existing.status === 'settled') {
      throw createCloudError('BILLING_ALREADY_SETTLED', `Cannot release already settled dispatch ${dispatchId}`);
    }
    existing.status = 'released';
    existing.reason = typeof payload.reason === 'string' ? payload.reason.slice(0, 200) : existing.reason;
    existing.updatedAtMs = now();
    return { ok: true, idempotent: false, released: true, reservation: { ...existing }, ...snapshotSummary() };
  }

  /** @param {Record<string, any>} payload */
  function handle(payload) {
    if (!isPlainObject(payload)) {
      throw createCloudError('VALIDATION_ERROR', 'cloud-billing payload must be an object');
    }
    const action = typeof payload.action === 'string' ? payload.action.trim() : '';
    if (action === 'reserve') return reserve(payload);
    if (action === 'settle') return settle(payload);
    if (action === 'release') return release(payload);
    throw createCloudError('VALIDATION_ERROR', `Unsupported cloud-billing action: ${action || 'missing'}`);
  }

  /** @param {string} dispatchId */
  function getReservation(dispatchId) {
    const key = typeof dispatchId === 'string' ? dispatchId.trim() : '';
    const rec = key ? byDispatchId.get(key) : null;
    return rec ? { ...rec } : null;
  }

  return { reserve, settle, release, handle, snapshotSummary, getReservation };
}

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
    balanceCents: Number(account?.balanceCents ?? 0),
    currency: typeof account?.currency === 'string' && account.currency ? account.currency : 'USD',
    quotaLimitCents: account?.quotaLimitCents ?? null,
    usedThisPeriodCents: Number(account?.usedThisPeriodCents ?? 0),
    status: typeof account?.status === 'string' && account.status ? account.status : 'active',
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
    items,
    ledger: items,
    total: Number.isFinite(ledger?.total) ? Number(ledger.total) : items.length,
    limit: Number.isFinite(ledger?.limit) ? Number(ledger.limit) : limit,
    offset: Number.isFinite(ledger?.offset) ? Number(ledger.offset) : offset,
    ...pickBillingAccountFields(account),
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
 *   getBudgetLimitUsd?: () => number | null | undefined,
 *   clientVersion: string,
 *   now: () => number,
 * }} deps
 */
function createPhase2CloudOps(deps) {
  const billingLedger = createDispatchBillingLedger({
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
    const [account, ledger] = await Promise.all([
      runAuth(({ serverOrigin, accessToken }) => deps.apiClient.getBillingAccount(serverOrigin, accessToken, { spaceId })),
      runAuth(({ serverOrigin, accessToken }) => deps.apiClient.listBillingLedger(serverOrigin, accessToken, { spaceId, limit, offset, kind })),
    ]);
    assertSameActiveSession(captured);
    return formatBillingSummary(account, ledger, limit, offset);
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

  /** @param {{ spaceId?: string, machineSize: 's_1c2g' | 'm_2c4g' }} payload */
  async function setSpaceSandboxConfig(payload) {
    if (!isPlainObject(payload)) {
      throw createCloudError('VALIDATION_ERROR', 'setSpaceSandboxConfig payload must be an object');
    }
    const session = requireSignedInSession();
    const captured = captureSessionIdentity(session);
    const spaceId = normalizeNonEmptyId(payload.spaceId || deps.getActiveSpaceId(), 'spaceId', 128);
    const machineSize = typeof payload.machineSize === 'string' ? payload.machineSize.trim() : '';
    if (machineSize !== 's_1c2g' && machineSize !== 'm_2c4g') {
      throw createCloudError('VALIDATION_ERROR', "machineSize must be 's_1c2g' or 'm_2c4g'");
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

  /** @param {Record<string, any>} payload */
  async function exportSessionToCloud(payload) {
    if (!isPlainObject(payload)) {
      throw createCloudError('VALIDATION_ERROR', 'exportSessionToCloud payload must be an object');
    }
    assertNoPayloadDshHome(payload);
    const session = requireSignedInSession();
    const sessionId = normalizeNonEmptyId(payload.sessionId, 'sessionId', 256);
    const spaceId = normalizeNonEmptyId(payload.spaceId || deps.getActiveSpaceId(), 'spaceId', 128);
    const dshHome = deps.getDefaultDshHome();

    const packed = await packLocalSessionToBundleAsync({
      dshHome: dshHome || undefined,
      sessionId,
      spaceId,
      cwd: typeof payload.cwd === 'string' && payload.cwd.trim() ? payload.cwd.trim() : undefined,
      title: typeof payload.title === 'string' && payload.title.trim() ? payload.title.trim() : undefined,
      workspaceRef: isPlainObject(payload.workspaceRef) ? payload.workspaceRef : undefined,
      modelContext: isPlainObject(payload.modelContext) ? payload.modelContext : undefined,
      clientVersion: deps.clientVersion,
      now: deps.now,
      serializeUploadPayload: true,
    });

    const uploaded = await runAuth(({ serverOrigin, accessToken }) => deps.apiClient.importSessionBundle(
      serverOrigin,
      accessToken,
      spaceId,
      packed.uploadBodyBytes,
    ));
    return {
      ok: true,
      spaceId,
      localSessionId: packed.localSessionId,
      bundleSha256: packed.bundleSha256,
      manifest: packed.manifest,
      ...(isPlainObject(uploaded) ? uploaded : {}),
    };
  }

  /** @param {Record<string, any>} payload */
  async function importSessionFromCloud(payload) {
    if (!isPlainObject(payload)) {
      throw createCloudError('VALIDATION_ERROR', 'importSessionFromCloud payload must be an object');
    }
    assertNoPayloadDshHome(payload);
    let bundle = isPlainObject(payload.bundle) ? payload.bundle : null;
    if (!bundle) {
      requireSignedInSession();
      const spaceId = normalizeNonEmptyId(payload.spaceId || deps.getActiveSpaceId(), 'spaceId', 128);
      if (typeof payload.bundleId === 'string' && payload.bundleId.trim()) {
        const cleanBundleId = normalizeNonEmptyId(payload.bundleId, 'bundleId', 128);
        bundle = await runAuth(({ serverOrigin, accessToken }) => deps.apiClient.fetchSessionBundle(
          serverOrigin,
          accessToken,
          spaceId,
          cleanBundleId,
        ));
      } else {
        const cloudSessionId = normalizeNonEmptyId(payload.sessionId, 'sessionId', 128);
        const exportBody = isPlainObject(payload.workspaceRef) ? { workspaceRef: payload.workspaceRef } : {};
        bundle = await runAuth(({ serverOrigin, accessToken }) => deps.apiClient.exportSessionBundle(
          serverOrigin,
          accessToken,
          spaceId,
          cloudSessionId,
          exportBody,
        ));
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
      targetCwd: typeof payload.targetCwd === 'string' ? payload.targetCwd : undefined,
      compression: payload.compression === 'none' ? 'none' : 'zstd',
      now: deps.now,
    });
  }

  return {
    listAuthProviders,
    signInExternalOAuth,
    getBillingSummary,
    handleCloudBilling: billingLedger.handle,
    getDispatchReservation: billingLedger.getReservation,
    reserveDispatchBudget: billingLedger.reserve,
    settleDispatchBudget: billingLedger.settle,
    releaseDispatchBudget: billingLedger.release,
    redeemSubscriptionCode,
    setSpaceSandboxConfig,
    exportSessionToCloud,
    importSessionFromCloud,
  };
}

module.exports = {
  createPhase2CloudOps,
};
