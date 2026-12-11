/**
 * Offline Turn Parking & Reconnect CAS Recovery for multi-machine Bot executions.
 *
 * Guarantees:
 * - Atomic persistence of `(dispatchId, checkpoint, attemptEpoch, deadline, parkedReason)`
 *   when a remote node drops offline (`parkExecution`).
 * - Strict 5-step ordered reconnect verification (`resumeParkedExecution`):
 *   1. Device not tombstoned / revoked
 *   2. Caller authorization & Space still valid
 *   3. `attemptEpoch` matches current DB row
 *   4. In-flight budget reservation still active (`status === 'reserved'`)
 *   5. Current time has not exceeded `parked_deadline`
 *   Followed by CAS increment of `attemptEpoch` before resuming.
 * - Expired parked executions automatically settle as `failed('park_deadline_exceeded')`,
 *   releasing concurrency quota and budget reservations so old leases can never resurrect.
 */
import { ACTIVE_EXECUTION_STATES, PARKED_EXECUTION_STATE } from './work-store-executions.js';

export const DEFAULT_PARK_DEADLINE_MS = 30 * 60_000;
export const PARK_DEADLINE_EXCEEDED_REASON = 'park_deadline_exceeded';

/** @param {any} verdict @param {string} defaultCode @param {string} defaultReason */
function normalizeCheckResult(verdict, defaultCode, defaultReason) {
  if (verdict === true || verdict === undefined) return { ok: true };
  if (verdict === false) return { ok: false, code: defaultCode, reason: defaultReason };
  if (verdict && typeof verdict === 'object') {
    if (verdict.revoked === true) {
      return { ok: false, code: verdict.code || 'device_revoked', reason: verdict.reason || 'Paired device has been revoked.' };
    }
    if (verdict.tombstoned === true) {
      return { ok: false, code: verdict.code || 'device_tombstoned', reason: verdict.reason || 'Paired device has been tombstoned.' };
    }
    if (verdict.ok === false || verdict.valid === false || verdict.allowed === false) {
      return { ok: false, code: verdict.code || defaultCode, reason: verdict.reason || defaultReason };
    }
    return { ok: true };
  }
  return { ok: false, code: defaultCode, reason: defaultReason };
}

/** @param {any} execution @param {number} now @param {string} reason */
function buildExpiredReceipt(execution, now, reason) {
  return Object.freeze({
    version: 1,
    executionId: execution.executionId,
    dispatchId: execution.dispatchId,
    attempt: execution.attemptEpoch,
    specDigest: execution.specDigest,
    treeDigest: 'parked-expired',
    state: 'failed',
    passed: false,
    exitCode: 1,
    verifyStatus: null,
    verifyExitCode: null,
    worktree: null,
    error: reason,
    expired: true,
    settledAt: now,
  });
}

/** @param {any} params @param {number} now */
function resolveParkDeadline(params, now) {
  if (Number.isFinite(params.deadline)) return Math.trunc(Number(params.deadline));
  const delta = Number.isFinite(params.deadlineMs) && Number(params.deadlineMs) > 0
    ? Math.trunc(Number(params.deadlineMs))
    : DEFAULT_PARK_DEADLINE_MS;
  return now + delta;
}

/** @param {any} workStore @param {any} params */
function resolveParkAttemptEpoch(workStore, params) {
  if (Number.isInteger(params.attemptEpoch)) return Number(params.attemptEpoch);
  const existing = typeof workStore.getExecutionByDispatch === 'function' ? workStore.getExecutionByDispatch(params.dispatchId) : null;
  return existing?.attemptEpoch ?? 1;
}

/** @param {any} params */
export function parkExecution(params) {
  const src = params && typeof params === 'object' ? params : {};
  const { workStore, eventBus = null, dispatchId } = src;
  if (!workStore || typeof workStore.parkExecutionAtomic !== 'function') {
    throw Object.assign(new Error('workStore with parkExecutionAtomic is required'), { code: 'invalid_argument' });
  }
  const now = Number.isFinite(src.now) ? Number(src.now) : Date.now();
  const effectiveDeadline = resolveParkDeadline(src, now);
  const attemptEpoch = resolveParkAttemptEpoch(workStore, src);
  const parkedReason = typeof src.parkedReason === 'string' && src.parkedReason.trim() ? src.parkedReason.trim() : 'node_offline';

  const res = workStore.parkExecutionAtomic({
    dispatchId, attemptEpoch, expectedState: src.expectedState ?? ACTIVE_EXECUTION_STATES,
    parkedReason, checkpoint: src.checkpoint ?? null, parkedDeadline: effectiveDeadline, now,
  });

  if (res.parked && res.execution?.botId && eventBus) {
    eventBus.emit({ botIds: [res.execution.botId], kinds: ['workers', 'items', 'chats'] });
  }
  return {
    ok: res.parked, parked: res.parked, conflict: res.conflict, deadline: effectiveDeadline,
    attemptEpoch: res.execution?.attemptEpoch ?? attemptEpoch, execution: res.execution,
  };
}

/** @param {any} params */
async function cleanupExpiredBudgetAndItem({ workStore, budgetService, itemsStore, eventBus, controlBridge, execution, targetEpoch, reason, receipt, now }) {
  let budgetReleased = false;
  if (typeof budgetService?.releaseDispatchBudget === 'function') {
    budgetReleased = Boolean(budgetService.releaseDispatchBudget({ dispatchId: execution.dispatchId, at: now })?.released);
  } else if (typeof workStore.releaseDispatchBudgetAtomic === 'function') {
    budgetReleased = Boolean(workStore.releaseDispatchBudgetAtomic({ dispatchId: execution.dispatchId }, now)?.released);
  }
  if (execution.machineKind === 'cloud' && typeof controlBridge?.cloudBilling === 'function') {
    await controlBridge.cloudBilling({
      action: 'release', dispatchId: execution.dispatchId,
      reservationId: execution.budgetReservationId ?? undefined, reason,
    }).catch(() => null);
  }
  if (execution.itemUid && typeof itemsStore?.recordWorkerReceipt === 'function') {
    try {
      itemsStore.recordWorkerReceipt(execution.itemUid, {
        dispatchId: execution.dispatchId, executionId: execution.executionId, attemptEpoch: targetEpoch,
        status: 'needs_you', text: `Parked worker \`${execution.dispatchId}\` expired (${reason}).`, receipt,
      });
    } catch { /* Preserve expiration even if linked item was closed concurrently. */ }
  }
  eventBus?.emit?.({ botIds: [execution.botId], kinds: ['workers', 'items', 'chats'] });
  return budgetReleased;
}

/**
 * Atomically settle an expired parked execution as `failed('park_deadline_exceeded')`,
 * releasing worker concurrency quota and any active budget reservation.
 * @param {{
 *   workStore: any,
 *   budgetService?: any,
 *   itemsStore?: any,
 *   eventBus?: any,
 *   controlBridge?: any,
 *   dispatchId: string,
 *   attemptEpoch?: number,
 *   reason?: string,
 *   now?: number,
 * }} params
 */
export async function expireParkedExecution(params) {
  const { workStore, budgetService = null, itemsStore = null, eventBus = null, controlBridge = null, dispatchId } = params ?? {};
  const now = Number.isFinite(params?.now) ? Number(params.now) : Date.now();
  const reason = typeof params?.reason === 'string' && params.reason.trim() ? params.reason.trim() : PARK_DEADLINE_EXCEEDED_REASON;
  const execution = workStore?.getExecutionByDispatch?.(dispatchId) ?? null;
  if (!execution || execution.state !== PARKED_EXECUTION_STATE) {
    return { expired: false, conflict: true, execution, budgetReleased: false };
  }
  const targetEpoch = Number.isInteger(params?.attemptEpoch) ? Number(params.attemptEpoch) : execution.attemptEpoch;
  const receipt = buildExpiredReceipt(execution, now, reason);
  const settled = workStore.settleExecutionConditional({
    dispatchId: execution.dispatchId, attemptEpoch: targetEpoch,
    expectedState: [PARKED_EXECUTION_STATE], terminalState: 'failed',
    treeDigest: receipt.treeDigest, receipt, error: reason,
    closeReason: PARK_DEADLINE_EXCEEDED_REASON, itemUid: execution.itemUid ?? null,
    wakePayload: {
      kind: 'worker_settled', executionId: execution.executionId, dispatchId: execution.dispatchId,
      attempt: targetEpoch, state: 'failed', passed: false, reason,
      summary: `Parked worker ${execution.dispatchId} expired (${reason}).`, receipt,
    },
    now,
  });

  const budgetReleased = settled.settled
    ? await cleanupExpiredBudgetAndItem({ workStore, budgetService, itemsStore, eventBus, controlBridge, execution, targetEpoch, reason, receipt, now })
    : false;

  return { expired: settled.settled, conflict: settled.conflict, execution: settled.execution, receipt, budgetReleased };
}

/**
 * Sweep and settle all parked executions whose `parked_deadline <= now`.
 * @param {{ workStore: any, budgetService?: any, itemsStore?: any, eventBus?: any, controlBridge?: any, botId?: string | null, now?: number, limit?: number }} params
 */
export async function reapExpiredParkedExecutions(params) {
  const { workStore, botId = null, limit = 100 } = params ?? {};
  const now = Number.isFinite(params?.now) ? Number(params.now) : Date.now();
  if (!workStore || typeof workStore.listParkedExecutions !== 'function') {
    return { ok: true, expiredCount: 0, expiredDispatchIds: [] };
  }
  const expiredRows = workStore.listParkedExecutions({ botId, expiredBefore: now, limit });
  /** @type {string[]} */
  const expiredDispatchIds = [];
  for (const row of expiredRows) {
    const res = await expireParkedExecution({ ...params, dispatchId: row.dispatchId, attemptEpoch: row.attemptEpoch, now });
    if (res.expired) expiredDispatchIds.push(row.dispatchId);
  }
  return { ok: true, expiredCount: expiredDispatchIds.length, expiredDispatchIds };
}

/** @param {any} workStore @param {any} execution */
function verifyBudgetReservationActive(workStore, execution) {
  const getResv = workStore.getBudgetReservationByDispatch;
  if (typeof getResv !== 'function') return { ok: true };
  const reservation = getResv(execution.dispatchId);
  if (execution.budgetReservationId) {
    if (!reservation || reservation.reservationId !== execution.budgetReservationId || reservation.status !== 'reserved') {
      return {
        ok: false, code: 'budget_reservation_invalid',
        reason: `Budget reservation "${execution.budgetReservationId}" is no longer active (status=${reservation?.status ?? 'missing'}).`,
      };
    }
    return { ok: true };
  }
  if (reservation && reservation.status !== 'reserved') {
    return {
      ok: false, code: 'budget_reservation_invalid',
      reason: `Budget reservation for "${execution.dispatchId}" is no longer active (status=${reservation.status}).`,
    };
  }
  return { ok: true };
}

/** @param {any} params @param {any} execution */
async function evaluateResumePreconditions(params, execution) {
  if (typeof params.checkDeviceStatus === 'function') {
    const devCheck = normalizeCheckResult(await params.checkDeviceStatus(execution), 'device_revoked', 'Target device is revoked or tombstoned.');
    if (!devCheck.ok) return { ok: false, resumed: false, code: devCheck.code, reason: devCheck.reason, execution };
  }
  if (typeof params.checkAuthorization === 'function') {
    const authCheck = normalizeCheckResult(await params.checkAuthorization(execution), 'authorization_invalid', 'Authorization or Space binding is no longer valid.');
    if (!authCheck.ok) return { ok: false, resumed: false, code: authCheck.code, reason: authCheck.reason, execution };
  }
  if (params.expectedAttemptEpoch !== undefined && Number(params.expectedAttemptEpoch) !== execution.attemptEpoch) {
    return {
      ok: false, resumed: false, code: 'attempt_epoch_mismatch',
      reason: `Stale attemptEpoch ${params.expectedAttemptEpoch}; current DB attemptEpoch is ${execution.attemptEpoch}.`,
      currentAttemptEpoch: execution.attemptEpoch, execution,
    };
  }
  const budgetCheck = verifyBudgetReservationActive(params.workStore, execution);
  if (!budgetCheck.ok) return { ok: false, resumed: false, code: budgetCheck.code, reason: budgetCheck.reason, execution };
  return null;
}

/**
 * Resume a parked execution after strictly verifying all 5 preconditions in order:
 * 1. Device not tombstoned / revoked
 * 2. Authorization & Space still valid
 * 3. `attemptEpoch` matches current DB value
 * 4. Budget reservation still active
 * 5. Not past `parked_deadline` (expired tasks auto-settle as `failed('park_deadline_exceeded')`)
 *
 * @param {{
 *   workStore: any,
 *   budgetService?: any,
 *   itemsStore?: any,
 *   eventBus?: any,
 *   controlBridge?: any,
 *   dispatchId: string,
 *   expectedAttemptEpoch?: number,
 *   nextState?: string,
 *   now?: number,
 *   checkDeviceStatus?: (execution: any) => Promise<any> | any,
 *   checkAuthorization?: (execution: any) => Promise<any> | any,
 *   onResume?: (execution: any, meta: { previousAttemptEpoch: number, attemptEpoch: number, checkpoint: any }) => Promise<any> | any,
 * }} params
 */
export async function resumeParkedExecution(params) {
  const { workStore, eventBus = null, dispatchId, nextState = 'running', onResume = null } = params ?? {};
  const now = Number.isFinite(params?.now) ? Number(params.now) : Date.now();
  const execution = workStore?.getExecutionByDispatch?.(dispatchId) ?? null;
  if (!execution) {
    return { ok: false, resumed: false, code: 'execution_not_found', reason: `Execution not found: ${dispatchId}`, execution: null };
  }
  if (execution.state !== PARKED_EXECUTION_STATE) {
    return { ok: false, resumed: false, code: 'not_parked', reason: `Execution "${dispatchId}" is in state "${execution.state}" and cannot be resumed from park.`, execution };
  }

  const blocked = await evaluateResumePreconditions(params, execution);
  if (blocked) return blocked;

  if (execution.parkedDeadline !== null && now >= execution.parkedDeadline) {
    const expired = await expireParkedExecution({ ...params, dispatchId: execution.dispatchId, attemptEpoch: execution.attemptEpoch, now, reason: PARK_DEADLINE_EXCEEDED_REASON });
    return {
      ok: false, resumed: false, expired: true, code: PARK_DEADLINE_EXCEEDED_REASON,
      reason: `Parked execution "${dispatchId}" exceeded parked_deadline (${execution.parkedDeadline}) and was settled as failed.`,
      budgetReleased: expired.budgetReleased, execution: expired.execution,
    };
  }

  const previousAttemptEpoch = execution.attemptEpoch;
  const savedCheckpoint = execution.parkedCheckpoint;
  const cas = workStore.resumeParkedExecutionCas({ dispatchId: execution.dispatchId, expectedAttemptEpoch: previousAttemptEpoch, nextState, now });
  if (!cas.resumed) {
    return { ok: false, resumed: false, conflict: true, code: 'resume_cas_conflict', reason: `Concurrent state change prevented resuming parked execution "${dispatchId}".`, execution: cas.execution };
  }

  eventBus?.emit?.({ botIds: [execution.botId], kinds: ['workers', 'items', 'chats'] });
  const resumeResult = typeof onResume === 'function'
    ? await onResume(cas.execution, { previousAttemptEpoch, attemptEpoch: cas.attemptEpoch, checkpoint: savedCheckpoint })
    : null;
  return { ok: true, resumed: true, previousAttemptEpoch, attemptEpoch: cas.attemptEpoch, checkpoint: savedCheckpoint, execution: cas.execution, resumeResult };
}
