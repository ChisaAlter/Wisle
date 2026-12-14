'use strict';

const { assertUrlNotBlockedControlOrigin } = require('./control-origin-guard');
const { createCloudError, errorMessageOf, isPlainObject, normalizeNonEmptyId, normalizeServerOrigin } = require('./crypto-envelope');

const USD_EPSILON = 1e-9;

/** @param {number} value @returns {number} */
function roundUsd(value) {
  return Math.round(value * 1_000_000) / 1_000_000;
}

/** @param {unknown} raw @param {string} field @returns {number} */
function parseNonNegativeUsd(raw, field) {
  const num = Number(raw);
  if (!Number.isFinite(num) || num < 0) {
    throw createCloudError('VALIDATION_ERROR', `${field} must be a non-negative finite number`);
  }
  return roundUsd(num);
}

/** @param {any} run */
function snapshotMeteringRun(run) {
  return {
    dispatchId: run.dispatchId,
    sessionId: run.sessionId,
    machineRef: run.machineRef,
    reservationId: run.reservationId,
    hardCapUsd: run.hardCapUsd,
    cumulativeUsd: run.cumulativeUsd,
    remainingCapUsd: Math.max(0, roundUsd(run.hardCapUsd - run.cumulativeUsd)),
    status: run.status,
    tripped: run.tripped,
    stopConfirmed: run.stopConfirmed,
    eventCount: run.seenEvents.size,
    settlement: run.settlement,
    stopResult: run.stopResult,
    updatedAtMs: run.updatedAtMs,
  };
}

/**
 * Create a real-time cloud worker metering event consumer with an automatic
 * hard-cap circuit breaker.
 *
 * Invariants:
 * - Metering events are deduplicated by `usageEventId` (idempotent replay,
 *   cross-dispatch reuse rejected with `METERING_EVENT_CONFLICT`).
 * - Authoritative budget cap is bound from the billing reservation (`getAuthoritativeReservation`);
 *   metering events can NEVER raise or override an authoritative reserved cap.
 * - On reaching `hardCapUsd`, the run transitions to `'stopping'` (only becoming
 *   `'hard_stopped'` once BOTH stop RPC and billing settlement succeed).
 * - Transient stop/settle failures release the single-flight lock while keeping the
 *   latched `triggerEventId` / `settleUsageEventId` so retries (including replaying
 *   the triggering `usageEventId`) only re-run unfinished steps.
 *
 * @param {{
 *   handleCloudBilling?: (payload: Record<string, any>) => any,
 *   getAuthoritativeReservation?: (dispatchId: string) => { reservationId?: string, estimatedUsd: number, status: string } | null,
 *   stopWorker?: (ctx: {
 *     dispatchId: string,
 *     sessionId: string | null,
 *     machineRef: string | null,
 *     reason: string,
 *     actualUsd: number,
 *     hardCapUsd: number,
 *     usageEventId: string,
 *   }) => Promise<any> | any,
 *   fetchImpl?: typeof fetch,
 *   getBillingScope?: () => string,
 *   recordMeteringEvent?: (input: Record<string, any>) => { cumulativeUsd: number, duplicate: boolean, trigger: string | null },
 *   getSession?: () => { serverOrigin: string, accessToken: string, activeSpaceId?: string | null } | null,
 *   blockedControlOrigins?: string[] | (() => string[]),
 *   lookupHost?: (host: string, opts?: any) => Promise<any>,
 *   onHardCapTriggered?: (info: Record<string, any>) => void,
 *   now?: () => number,
 * }} [deps]
 */
function createCloudWorkerMeteringController(deps = {}) {
  const now = typeof deps.now === 'function' ? deps.now : () => Date.now();
  const fetchImpl = typeof deps.fetchImpl === 'function' ? deps.fetchImpl : fetch;
  /** @type {Map<string, any>} */
  const runs = new Map();
  /** @type {Map<string, string>} */
  const dispatchByEventId = new Map();
  const scope = () => deps.getBillingScope?.() ?? '';
  const scoped = (/** @type {string} */ id) => JSON.stringify([scope(), id]);

  /** @param {string} dispatchId */
  function readAuthoritativeReservation(dispatchId) {
    if (typeof deps.getAuthoritativeReservation !== 'function') return null;
    const rec = deps.getAuthoritativeReservation(dispatchId);
    return isPlainObject(rec) ? rec : null;
  }

  /** @param {Record<string, any>} params @param {number} hardCapUsd @param {string | null} reservationId */
  function createRunRecord(params, hardCapUsd, reservationId) {
    const ts = now();
    return {
      scope: scope(), dispatchId: params.dispatchId,
      sessionId: typeof params.sessionId === 'string' && params.sessionId.trim() ? params.sessionId.trim() : null,
      machineRef: typeof params.machineRef === 'string' && params.machineRef.trim() ? params.machineRef.trim() : null,
      reservationId,
      hardCapUsd,
      cumulativeUsd: 0,
      status: /** @type {'running' | 'stopping' | 'hard_stopped' | 'settled'} */ ('running'),
      tripped: false,
      triggerEventId: /** @type {string | null} */ (null),
      settleUsageEventId: /** @type {string | null} */ (null),
      hardStopActualUsd: /** @type {number | null} */ (null),
      stopConfirmed: false,
      stopPromise: /** @type {Promise<any> | null} */ (null),
      stopResult: null,
      settlement: null,
      seenEvents: new Set(),
      createdAtMs: ts,
      updatedAtMs: ts,
    };
  }

  /** @param {string} dispatchId @param {Record<string, any>} params */
  function resolveAuthoritativeTrackCap(dispatchId, params) {
    const authRes = readAuthoritativeReservation(dispatchId);
    if (authRes && authRes.status === 'reserved') {
      const reservedCap = parseNonNegativeUsd(authRes.estimatedUsd, 'estimatedUsd');
      const requested = params.hardCapUsd !== undefined ? parseNonNegativeUsd(params.hardCapUsd, 'hardCapUsd') : reservedCap;
      return {
        hardCapUsd: Math.min(requested, reservedCap),
        reservationId: typeof authRes.reservationId === 'string' && authRes.reservationId.trim() ? authRes.reservationId.trim() : null,
      };
    }
    return {
      hardCapUsd: parseNonNegativeUsd(params.hardCapUsd, 'hardCapUsd'),
      reservationId: typeof params.reservationId === 'string' && params.reservationId.trim() ? params.reservationId.trim() : null,
    };
  }

  /**
   * Register an active cloud worker run and its hard spend cap.
   * @param {{
   *   dispatchId: string,
   *   hardCapUsd?: number,
   *   sessionId?: string | null,
   *   machineRef?: string | null,
   *   reservationId?: string | null,
   *   reserveBilling?: boolean,
   * }} params
   */
  function trackRun(params) {
    if (!isPlainObject(params)) {
      throw createCloudError('VALIDATION_ERROR', 'trackRun payload must be an object');
    }
    const dispatchId = normalizeNonEmptyId(params.dispatchId, 'dispatchId', 128);
    let { hardCapUsd, reservationId } = resolveAuthoritativeTrackCap(dispatchId, params);
    const existing = runs.get(scoped(dispatchId));
    if (existing) {
      if (Math.abs(existing.hardCapUsd - hardCapUsd) <= USD_EPSILON) {
        return { ok: true, idempotent: true, run: snapshotMeteringRun(existing) };
      }
      throw createCloudError('METERING_RUN_CONFLICT', `Dispatch ${dispatchId} is already tracked with a different hardCapUsd`);
    }
    if (params.reserveBilling === true && typeof deps.handleCloudBilling === 'function') {
      const reserved = deps.handleCloudBilling({
        action: 'reserve',
        dispatchId,
        estimatedUsd: hardCapUsd,
        ...(reservationId ? { reservationId } : {}),
      });
      if (reserved?.reservation) {
        reservationId = reserved.reservation.reservationId || reservationId;
        hardCapUsd = parseNonNegativeUsd(reserved.reservation.estimatedUsd, 'estimatedUsd');
      }
    }
    const record = createRunRecord({ ...params, dispatchId }, hardCapUsd, reservationId);
    runs.set(scoped(dispatchId), record);
    return { ok: true, idempotent: false, run: snapshotMeteringRun(record) };
  }

  /** @param {{ serverOrigin: string, accessToken?: string, activeSpaceId?: string | null }} session @param {{ dispatchId: string, sessionId: string | null }} ctx */
  function buildStopRequest(session, ctx) {
    const origin = normalizeServerOrigin(session.serverOrigin);
    const spaceId = typeof session.activeSpaceId === 'string' ? session.activeSpaceId.trim() : '';
    const apiPath = spaceId && ctx.sessionId
      ? `/api/v1/spaces/${encodeURIComponent(spaceId)}/sessions/${encodeURIComponent(ctx.sessionId)}/stop`
      : `/api/v1/workers/${encodeURIComponent(ctx.dispatchId)}/stop`;
    /** @type {Record<string, string>} */
    const headers = {
      Accept: 'application/json',
      'Content-Type': 'application/json',
      'Idempotency-Key': `stop:${ctx.dispatchId}`,
    };
    const token = typeof session.accessToken === 'string' ? session.accessToken.trim() : '';
    if (token) headers.Authorization = `Bearer ${token}`;
    return { url: new URL(apiPath, origin).toString(), headers };
  }

  /** @param {Response} res @param {any} parsed */
  function parseStopResponse(res, parsed) {
    if (res.status >= 300 && res.status < 400) {
      throw Object.assign(
        createCloudError('SSRF_REDIRECT_BLOCKED', `Cloud worker stop RPC redirect (HTTP ${res.status}) is blocked (fail-closed)`),
        { status: res.status, location: res.headers.get('location') || '' },
      );
    }
    if (!res.ok || parsed?.ok === false) {
      const code = parsed?.error?.code || 'WORKER_STOP_FAILED';
      const msg = parsed?.error?.message || `Cloud worker stop RPC failed with HTTP ${res.status}`;
      throw Object.assign(createCloudError(code, msg), { status: res.status });
    }
    return parsed?.ok === true && isPlainObject(parsed.data) ? parsed.data : (parsed || { ok: true });
  }

  /**
   * Default idempotent HTTP `stop` RPC when no custom `stopWorker` callback is supplied.
   * Enforces `redirect: 'manual'` and fail-closed rejection on 3xx responses.
   * @param {{ dispatchId: string, sessionId: string | null, machineRef: string | null, reason: string, actualUsd: number, hardCapUsd: number, usageEventId: string }} ctx
   */
  async function defaultHttpStopWorker(ctx) {
    const session = typeof deps.getSession === 'function' ? deps.getSession() : null;
    if (!session?.serverOrigin) throw createCloudError('CLOUD_NOT_SIGNED_IN', 'Sign in to confirm this worker has stopped');
    const { url, headers } = buildStopRequest(session, ctx);
    await assertUrlNotBlockedControlOrigin(url, {
      blockedOrigins: deps.blockedControlOrigins,
      lookupImpl: deps.lookupHost,
    });
    let res;
    try {
      res = await fetchImpl(url, {
        method: 'POST',
        headers,
        body: JSON.stringify(ctx),
        redirect: 'manual',
        signal: AbortSignal.timeout(15_000),
      });
    } catch (error) {
      throw createCloudError('WORKER_STOP_FAILED', `Cloud worker stop RPC failed: ${errorMessageOf(error)}`);
    }
    if (res.status >= 300 && res.status < 400) {
      return parseStopResponse(res, null);
    }
    const parsed = /** @type {any} */ (await res.json().catch(() => null));
    return parseStopResponse(res, parsed);
  }

  /**
   * Execute single-flight retryable idempotent stop RPC + billing settlement.
   * Clears the single-flight lock on failure so callers can retry without repeating completed steps.
   * @param {any} run
   */
  async function executeHardStopAndSettle(run) {
    if (run.status === 'hard_stopped') {
      return { stopResult: run.stopResult, settlement: run.settlement, alreadyStopped: true };
    }
    if (!run.stopPromise) {
      const stopCtx = {
        dispatchId: run.dispatchId,
        sessionId: run.sessionId,
        machineRef: run.machineRef,
        reason: 'hard_cap_exceeded',
        actualUsd: run.hardStopActualUsd,
        hardCapUsd: run.hardCapUsd,
        usageEventId: run.triggerEventId,
      };
      const attempt = (async () => {
        if (!run.stopConfirmed) {
          const stopResult = typeof deps.stopWorker === 'function'
            ? await deps.stopWorker(stopCtx)
            : await defaultHttpStopWorker(stopCtx);
          if (!stopResult || stopResult.ok === false || (stopResult.stopped !== true && stopResult.state !== 'stopped')
              || (stopResult.dispatchId && stopResult.dispatchId !== run.dispatchId)
              || (run.sessionId && stopResult.sessionId && stopResult.sessionId !== run.sessionId)) {
            throw createCloudError('WORKER_STOP_UNCONFIRMED', 'The node has not confirmed this worker stopped');
          }
          run.stopResult = stopResult;
          run.stopConfirmed = true;
        }
        if (run.scope !== scope()) throw createCloudError('SESSION_CHANGED', 'Worker account or Space changed.');
        if (!run.settlement && typeof deps.handleCloudBilling === 'function') {
          const settlement = await deps.handleCloudBilling({
            action: 'settle',
            dispatchId: run.dispatchId,
            actualUsd: run.hardStopActualUsd,
            usageEventId: run.settleUsageEventId,
            reason: 'hard_cap_exceeded',
          });
          if (!settlement || settlement.ok === false) {
            throw createCloudError('BILLING_SETTLE_FAILED', 'Settlement was not confirmed');
          }
          run.settlement = settlement;
        }
        run.status = 'hard_stopped';
        run.updatedAtMs = now();
        deps.onHardCapTriggered?.(snapshotMeteringRun(run));
        return { stopResult: run.stopResult, settlement: run.settlement, alreadyStopped: false };
      })();
      run.stopPromise = attempt;
      attempt.catch(() => {
        if (run.stopPromise === attempt) run.stopPromise = null;
      });
    }
    return await run.stopPromise;
  }

  /** @param {string} dispatchId @param {Record<string, any>} event */
  function resolveOrBindRun(dispatchId, event) {
    const existing = runs.get(scoped(dispatchId));
    if (existing) return existing;
    const authRes = readAuthoritativeReservation(dispatchId);
    if (authRes) {
      if (authRes.status !== 'reserved') {
        throw createCloudError('METERING_RESERVATION_INACTIVE', `Reservation for dispatch ${dispatchId} is ${authRes.status}`);
      }
      const cap = parseNonNegativeUsd(authRes.estimatedUsd, 'estimatedUsd');
      const resId = typeof authRes.reservationId === 'string' && authRes.reservationId.trim() ? authRes.reservationId.trim() : null;
      const bound = createRunRecord({ ...event, dispatchId }, cap, resId);
      runs.set(scoped(dispatchId), bound);
      return bound;
    }
    if (typeof deps.getAuthoritativeReservation === 'function') {
      throw createCloudError('METERING_RUN_NOT_FOUND', `No active billing reservation found for dispatch ${dispatchId}`);
    }
    if (event.hardCapUsd !== undefined) {
      trackRun({
        dispatchId,
        hardCapUsd: Number(event.hardCapUsd),
        sessionId: event.sessionId,
        machineRef: event.machineRef,
      });
      return runs.get(scoped(dispatchId));
    }
    throw createCloudError('METERING_RUN_NOT_FOUND', `No tracked metering run found for dispatch ${dispatchId}`);
  }

  /** @param {any} run @param {string} usageEventId */
  function latchTripMetadata(run, usageEventId) {
    if (!run.tripped) {
      run.tripped = true;
      run.status = 'stopping';
      run.triggerEventId = usageEventId;
      run.settleUsageEventId = `hardcap:${run.dispatchId}:${usageEventId}`;
      run.hardStopActualUsd = run.cumulativeUsd;
    }
  }

  /** @param {any} run @param {boolean} duplicate */
  async function handleTrippedRun(run, duplicate) {
    if (run.status === 'hard_stopped') {
      return {
        ok: true,
        duplicate,
        tripped: true,
        stopTriggered: false,
        alreadyStopped: true,
        stopResult: run.stopResult,
        settlement: run.settlement,
        run: snapshotMeteringRun(run),
      };
    }
    const outcome = await executeHardStopAndSettle(run);
    return {
      ok: true,
      duplicate,
      tripped: true,
      stopTriggered: !outcome.alreadyStopped,
      settled: Boolean(outcome.settlement),
      stopResult: outcome.stopResult,
      settlement: outcome.settlement,
      run: snapshotMeteringRun(run),
    };
  }

  /** @param {any} run @param {Record<string, any>} event */
  function computeNextCumulativeUsd(run, event) {
    const hasDelta = event.deltaUsd !== undefined;
    const hasCumulative = event.cumulativeUsd !== undefined;
    if (!hasDelta && !hasCumulative) {
      throw createCloudError('VALIDATION_ERROR', 'metering event requires deltaUsd or cumulativeUsd');
    }
    return hasCumulative
      ? Math.max(run.cumulativeUsd, parseNonNegativeUsd(event.cumulativeUsd, 'cumulativeUsd'))
      : roundUsd(run.cumulativeUsd + parseNonNegativeUsd(event.deltaUsd, 'deltaUsd'));
  }

  /**
   * Ingest one real-time metering event for a tracked or billing-reserved cloud worker run.
   * @param {{
   *   dispatchId: string,
   *   usageEventId: string,
   *   deltaUsd?: number,
   *   cumulativeUsd?: number,
   *   hardCapUsd?: number,
   *   sessionId?: string,
   *   machineRef?: string,
   *   timestampMs?: number,
   * }} event
   */
  async function ingestMeteringEvent(event) {
    if (!isPlainObject(event)) {
      throw createCloudError('VALIDATION_ERROR', 'metering event must be an object');
    }
    const dispatchId = normalizeNonEmptyId(event.dispatchId, 'dispatchId', 128);
    const usageEventId = normalizeNonEmptyId(event.usageEventId, 'usageEventId', 128);
    const ownerDispatch = dispatchByEventId.get(scoped(usageEventId));
    if (ownerDispatch && ownerDispatch !== dispatchId) {
      throw createCloudError('METERING_EVENT_CONFLICT', `usageEventId ${usageEventId} belongs to another dispatch`);
    }

    const run = resolveOrBindRun(dispatchId, event);
    if (run.seenEvents.has(usageEventId)) {
      if (run.tripped) return await handleTrippedRun(run, true);
      return { ok: true, duplicate: true, tripped: false, stopTriggered: false, run: snapshotMeteringRun(run) };
    }

    const nextCumulative = computeNextCumulativeUsd(run, event);
    const saved = deps.recordMeteringEvent && run.status === 'running'
      ? deps.recordMeteringEvent({ ...event, dispatchId, usageEventId, hardCapUsd: run.hardCapUsd })
      : null;
    run.seenEvents.add(usageEventId);
    dispatchByEventId.set(scoped(usageEventId), dispatchId);
    run.cumulativeUsd = saved?.cumulativeUsd ?? nextCumulative;
    run.updatedAtMs = typeof event.timestampMs === 'number' ? event.timestampMs : now();

    if (run.status === 'settled') {
      return { ok: true, duplicate: false, tripped: run.tripped, stopTriggered: false, run: snapshotMeteringRun(run) };
    }
    if (run.tripped || run.cumulativeUsd + USD_EPSILON >= run.hardCapUsd) {
      latchTripMetadata(run, saved?.trigger ?? usageEventId);
      return await handleTrippedRun(run, Boolean(saved?.duplicate));
    }
    return { ok: true, duplicate: Boolean(saved?.duplicate), tripped: false, stopTriggered: false, run: snapshotMeteringRun(run) };
  }

  /**
   * Settle a normally completed run (below hard cap) idempotently.
   * @param {{ dispatchId: string, actualUsd?: number, usageEventId: string, reason?: string }} params
   */
  async function settleCompletedRun(params) {
    const dispatchId = normalizeNonEmptyId(params?.dispatchId, 'dispatchId', 128);
    const usageEventId = normalizeNonEmptyId(params?.usageEventId, 'usageEventId', 128);
    const run = runs.get(scoped(dispatchId));
    if (!run) {
      throw createCloudError('METERING_RUN_NOT_FOUND', `No tracked metering run found for dispatch ${dispatchId}`);
    }
    if (run.tripped) {
      const outcome = await executeHardStopAndSettle(run);
      return { ok: true, idempotent: true, settlement: outcome.settlement, run: snapshotMeteringRun(run) };
    }
    if (run.settlement) {
      return { ok: true, idempotent: true, settlement: run.settlement, run: snapshotMeteringRun(run) };
    }
    const finalUsd = params?.actualUsd !== undefined
      ? parseNonNegativeUsd(params.actualUsd, 'actualUsd')
      : run.cumulativeUsd;
    run.cumulativeUsd = Math.max(run.cumulativeUsd, finalUsd);
    if (typeof deps.handleCloudBilling === 'function') {
      run.settlement = await deps.handleCloudBilling({
        action: 'settle',
        dispatchId,
        actualUsd: run.cumulativeUsd,
        usageEventId,
        reason: typeof params?.reason === 'string' ? params.reason : 'worker_completed',
      });
    }
    run.status = 'settled';
    run.updatedAtMs = now();
    return { ok: true, idempotent: false, settlement: run.settlement, run: snapshotMeteringRun(run) };
  }

  return {
    trackRun,
    ingestMeteringEvent,
    settleCompletedRun,
    getRunState: (/** @type {string} */ dispatchId) => {
      const rec = runs.get(scoped(String(dispatchId || '').trim()));
      return rec ? snapshotMeteringRun(rec) : null;
    },
    listActiveRuns: () => [...runs.values()].filter((r) => r.scope === scope() && (r.status === 'running' || r.status === 'stopping')).map(snapshotMeteringRun),
  };
}

module.exports = {
  createCloudWorkerMeteringController,
};
