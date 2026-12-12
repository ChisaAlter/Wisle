'use strict';

const crypto = require('node:crypto');

const DEFAULT_DESKTOP_FOCUS_ESCALATION_MS = 15_000;
const SUPPRESSED_UNKNOWN_NO_BLIND_RESEND = 'delivery_status_unknown_no_blind_resend';

/**
 * @typedef {'claimed' | 'sent' | 'failed' | 'unknown'} DeliveryLedgerStatus
 *
 * @typedef {object} DeliveryClaimRecord
 * @property {string} claimId
 * @property {string} decisionId
 * @property {string} objectId
 * @property {string} channel
 * @property {string} targetUserId
 * @property {number} revision
 * @property {number} fencingToken
 * @property {DeliveryLedgerStatus} status
 * @property {string | null} messageId
 * @property {boolean} hasIdempotencyOrReconcile
 * @property {string | null} errorCode
 * @property {string | null} errorMessage
 * @property {number} createdAt
 * @property {number} updatedAt
 *
 * @typedef {object} ClaimSendInput
 * @property {string} decisionId
 * @property {string} channel
 * @property {string} targetUserId
 * @property {number} revision
 * @property {number} [now]
 *
 * @typedef {object} ClaimSendAllowed
 * @property {true} allowed
 * @property {string} claimId
 * @property {number} fencingToken
 * @property {string} decisionId
 * @property {string} objectId
 * @property {string} channel
 * @property {string} targetUserId
 * @property {number} revision
 *
 * @typedef {object} ClaimSendSuppressed
 * @property {false} allowed
 * @property {string} suppressedReason
 * @property {number} [currentRevision]
 *
 * @typedef {ClaimSendAllowed | ClaimSendSuppressed} ClaimSendResult
 *
 * @typedef {object} CompleteSendOutcome
 * @property {boolean} [delivered]
 * @property {string | null} [messageId]
 * @property {boolean} [hasIdempotencyOrReconcile]
 * @property {boolean} [definitelyNotSent]
 * @property {string | null} [errorCode]
 * @property {string | null} [errorMessage]
 * @property {number} [now]
 *
 * @typedef {object} CompleteSendSuccess
 * @property {true} ok
 * @property {string} claimId
 * @property {number} fencingToken
 * @property {DeliveryLedgerStatus} status
 * @property {string | null} messageId
 * @property {boolean} noBlindResend
 * @property {DeliveryClaimRecord} claim
 *
 * @typedef {object} CompleteSendFailure
 * @property {false} ok
 * @property {'claim_not_found' | 'fencing_token_mismatch' | 'claim_already_completed'} code
 * @property {number} [expectedFencingToken]
 * @property {DeliveryLedgerStatus} [status]
 *
 * @typedef {CompleteSendSuccess | CompleteSendFailure} CompleteSendResult
 *
 * @typedef {import('./decision-coordinator').DecisionCoordinator} DecisionCoordinator
 * @typedef {import('./decision-coordinator').DecisionRecord} DecisionRecord
 */

const LEDGER_SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS delivery_fencing_seq (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  next_token INTEGER NOT NULL CHECK (next_token >= 1)
);

INSERT OR IGNORE INTO delivery_fencing_seq (id, next_token) VALUES (1, 1);

CREATE TABLE IF NOT EXISTS delivery_ledger (
  claim_id TEXT PRIMARY KEY,
  decision_id TEXT NOT NULL,
  object_id TEXT NOT NULL,
  channel TEXT NOT NULL,
  target_user_id TEXT NOT NULL,
  revision INTEGER NOT NULL CHECK (revision >= 1),
  fencing_token INTEGER NOT NULL UNIQUE CHECK (fencing_token >= 1),
  status TEXT NOT NULL CHECK (status IN ('claimed', 'sent', 'failed', 'unknown')),
  message_id TEXT,
  has_idempotency_or_reconcile INTEGER NOT NULL DEFAULT 0,
  error_code TEXT,
  error_message TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_delivery_ledger_key
  ON delivery_ledger (decision_id, channel, revision, status);
`;

/** @param {unknown} value @param {string} field @returns {string} */
function requireNonEmpty(value, field) {
  if (typeof value !== 'string' || value.trim() === '') {
    throw new TypeError(`${field} must be a non-empty string`);
  }
  return value.trim();
}

/** @param {unknown} value @returns {string | null} */
function cleanMessageId(value) {
  return typeof value === 'string' && value.trim() !== '' ? value.trim() : null;
}

/** @param {unknown} value @param {string} field @returns {number} */
function requirePositiveInt(value, field) {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 1) {
    throw new TypeError(`${field} must be a positive integer`);
  }
  return value;
}

/** @param {Record<string, any> | undefined} row @returns {DeliveryClaimRecord | null} */
function mapClaimRow(row) {
  if (!row) return null;
  return {
    claimId: String(row.claim_id),
    decisionId: String(row.decision_id),
    objectId: String(row.object_id),
    channel: String(row.channel),
    targetUserId: String(row.target_user_id),
    revision: Number(row.revision),
    fencingToken: Number(row.fencing_token),
    status: /** @type {DeliveryLedgerStatus} */ (row.status),
    messageId: row.message_id === null || row.message_id === undefined ? null : String(row.message_id),
    hasIdempotencyOrReconcile: Number(row.has_idempotency_or_reconcile) === 1,
    errorCode: row.error_code === null || row.error_code === undefined ? null : String(row.error_code),
    errorMessage: row.error_message === null || row.error_message === undefined ? null : String(row.error_message),
    createdAt: Number(row.created_at),
    updatedAt: Number(row.updated_at),
  };
}

/**
 * Determine the ledger completion status from a delivery outcome.
 * Critical invariant: if delivery appeared to succeed with an empty `messageId`
 * (or transport outcome is ambiguous) and `hasIdempotencyOrReconcile !== true`,
 * record `'unknown'` so future `claimSend` calls hard-suppress blind resends.
 * @param {CompleteSendOutcome} outcome
 * @returns {{ status: DeliveryLedgerStatus, messageId: string | null, canReconcile: boolean }}
 */
function resolveCompletionStatus(outcome) {
  const messageId = cleanMessageId(outcome?.messageId);
  const delivered = outcome?.delivered === true;
  const canReconcile = outcome?.hasIdempotencyOrReconcile === true;
  const definitelyNotSent = outcome?.definitelyNotSent === true;

  if (delivered && messageId !== null) {
    return { status: 'sent', messageId, canReconcile };
  }
  if (delivered && canReconcile) {
    return { status: 'sent', messageId: null, canReconcile };
  }
  if (delivered) {
    return { status: 'unknown', messageId: null, canReconcile: false };
  }
  if (definitelyNotSent || canReconcile) {
    return { status: 'failed', messageId: null, canReconcile };
  }
  return { status: 'unknown', messageId: null, canReconcile: false };
}

/**
 * Transaction-bound delivery ledger sharing the same SQLite transaction boundary
 * as `DecisionCoordinator`. `claimSend` is the sole linearization point for outbound sends.
 */
class DeliveryLedger {
  /**
   * @param {object} options
   * @param {DecisionCoordinator} options.coordinator
   * @param {() => number} [options.nowImpl]
   */
  constructor(options) {
    if (!options?.coordinator) {
      throw new TypeError('DeliveryLedger requires a DecisionCoordinator instance');
    }
    this.coordinator = options.coordinator;
    this.db = options.coordinator.db;
    this._now = typeof options.nowImpl === 'function' ? options.nowImpl : Date.now;

    this.db.exec(LEDGER_SCHEMA_SQL);

    this._stmts = {
      getSeq: this.db.prepare('SELECT next_token FROM delivery_fencing_seq WHERE id = 1'),
      setSeq: this.db.prepare('UPDATE delivery_fencing_seq SET next_token = ? WHERE id = 1'),
      listByKey: this.db.prepare(`
        SELECT status FROM delivery_ledger
        WHERE decision_id = ? AND channel = ? AND revision = ?
      `),
      insertClaim: this.db.prepare(`
        INSERT INTO delivery_ledger (
          claim_id, decision_id, object_id, channel, target_user_id, revision,
          fencing_token, status, message_id, has_idempotency_or_reconcile,
          error_code, error_message, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, 'claimed', NULL, 0, NULL, NULL, ?, ?)
      `),
      getClaim: this.db.prepare('SELECT * FROM delivery_ledger WHERE claim_id = ?'),
      completeClaim: this.db.prepare(`
        UPDATE delivery_ledger
        SET status = ?,
            message_id = ?,
            has_idempotency_or_reconcile = ?,
            error_code = ?,
            error_message = ?,
            updated_at = ?
        WHERE claim_id = ? AND fencing_token = ? AND status = 'claimed'
      `),
      listByDecision: this.db.prepare(
        'SELECT * FROM delivery_ledger WHERE decision_id = ? ORDER BY fencing_token ASC',
      ),
      listAll: this.db.prepare('SELECT * FROM delivery_ledger ORDER BY fencing_token ASC'),
    };
  }

  /**
   * Single atomic linearization point for outbound delivery authorization.
   * @param {ClaimSendInput} input
   * @returns {ClaimSendResult}
   */
  claimSend(input) {
    const decisionId = requireNonEmpty(input?.decisionId, 'decisionId');
    const channel = requireNonEmpty(input?.channel, 'channel').toLowerCase();
    const targetUserId = requireNonEmpty(input?.targetUserId, 'targetUserId');
    const revision = requirePositiveInt(input?.revision, 'revision');
    const now = typeof input?.now === 'number' ? input.now : this._now();

    return this.coordinator.runInTransaction(() => {
      const decision = this.coordinator.get(decisionId);
      if (!decision) {
        return { allowed: false, suppressedReason: 'decision_not_found' };
      }
      if (decision.status !== 'open') {
        return {
          allowed: false,
          suppressedReason: decision.status === 'cancelled'
            ? 'decision_cancelled'
            : 'decision_already_resolved',
        };
      }
      if (decision.revision !== revision) {
        return {
          allowed: false,
          suppressedReason: 'revision_mismatch',
          currentRevision: decision.revision,
        };
      }

      const observations = this.coordinator.getObservationsForRevision({
        userId: targetUserId,
        objectId: decision.objectId,
        exactRevision: revision,
      });
      if (observations.some((obs) => obs.state === 'handled')) {
        return { allowed: false, suppressedReason: 'already_handled_by_user' };
      }
      if (observations.some((obs) => obs.state === 'seen')) {
        return { allowed: false, suppressedReason: 'already_seen_by_user' };
      }

      const priorRows = /** @type {Array<{ status: DeliveryLedgerStatus }>} */ (
        this._stmts.listByKey.all(decisionId, channel, revision)
      );
      if (priorRows.some((row) => row.status === 'unknown')) {
        return { allowed: false, suppressedReason: SUPPRESSED_UNKNOWN_NO_BLIND_RESEND };
      }
      if (priorRows.some((row) => row.status === 'sent')) {
        return { allowed: false, suppressedReason: 'already_sent' };
      }
      if (priorRows.some((row) => row.status === 'claimed')) {
        return { allowed: false, suppressedReason: 'delivery_in_flight' };
      }

      const seqRow = /** @type {{ next_token: number }} */ (this._stmts.getSeq.get());
      const fencingToken = Number(seqRow.next_token);
      this._stmts.setSeq.run(fencingToken + 1);
      const claimId = `claim-${fencingToken}-${crypto.randomUUID().slice(0, 8)}`;

      this._stmts.insertClaim.run(
        claimId,
        decisionId,
        decision.objectId,
        channel,
        targetUserId,
        revision,
        fencingToken,
        now,
        now,
      );

      return {
        allowed: true,
        claimId,
        fencingToken,
        decisionId,
        objectId: decision.objectId,
        channel,
        targetUserId,
        revision,
      };
    });
  }

  /**
   * Reconcile an in-flight claim using its exact fencing token.
   * @param {string} claimId
   * @param {number} fencingToken
   * @param {CompleteSendOutcome} outcome
   * @returns {CompleteSendResult}
   */
  completeSend(claimId, fencingToken, outcome = {}) {
    const cleanId = requireNonEmpty(claimId, 'claimId');
    const expectedFence = requirePositiveInt(fencingToken, 'fencingToken');
    const now = typeof outcome?.now === 'number' ? outcome.now : this._now();

    return this.coordinator.runInTransaction(() => {
      const existing = mapClaimRow(this._stmts.getClaim.get(cleanId));
      if (!existing) {
        return { ok: false, code: 'claim_not_found' };
      }
      if (existing.fencingToken < expectedFence || existing.fencingToken > expectedFence) {
        return {
          ok: false,
          code: 'fencing_token_mismatch',
          expectedFencingToken: existing.fencingToken,
        };
      }
      if (existing.status !== 'claimed') {
        return { ok: false, code: 'claim_already_completed', status: existing.status };
      }

      const resolved = resolveCompletionStatus(outcome);
      const errorCode = typeof outcome?.errorCode === 'string' && outcome.errorCode.trim()
        ? outcome.errorCode.trim()
        : null;
      const errorMessage = typeof outcome?.errorMessage === 'string' && outcome.errorMessage.trim()
        ? outcome.errorMessage.trim()
        : null;

      this._stmts.completeClaim.run(
        resolved.status,
        resolved.messageId,
        resolved.canReconcile ? 1 : 0,
        errorCode,
        errorMessage,
        now,
        cleanId,
        expectedFence,
      );
      const updated = /** @type {DeliveryClaimRecord} */ (
        mapClaimRow(this._stmts.getClaim.get(cleanId))
      );
      return {
        ok: true,
        claimId: cleanId,
        fencingToken: expectedFence,
        status: resolved.status,
        messageId: resolved.messageId,
        noBlindResend: resolved.status === 'unknown',
        claim: updated,
      };
    });
  }

  /** @param {string} claimId @returns {DeliveryClaimRecord | null} */
  getClaim(claimId) {
    return mapClaimRow(this._stmts.getClaim.get(claimId));
  }

  /**
   * @param {{ decisionId?: string }} [filter]
   * @returns {DeliveryClaimRecord[]}
   */
  listClaims(filter = {}) {
    const rows = filter.decisionId
      ? this._stmts.listByDecision.all(filter.decisionId)
      : this._stmts.listAll.all();
    return rows
      .map((row) => mapClaimRow(/** @type {Record<string, any>} */ (row)))
      .filter((item) => item !== null);
  }
}

/**
 * @param {ConstructorParameters<typeof DeliveryLedger>[0]} options
 * @returns {DeliveryLedger}
 */
function createDeliveryLedger(options) {
  return new DeliveryLedger(options);
}

/**
 * Desktop-focused 15_000ms delayed escalation scheduler.
 * When desktop is online & focused, shows the desktop card first and arms a 15_000ms timer.
 * On expiry, re-enters `ledger.claimSend(...)` so any desktop `act`, `seen`, or revision bump
 * 100% suppresses the IM push.
 *
 * @param {object} options
 * @param {DecisionCoordinator} options.coordinator
 * @param {DeliveryLedger} options.ledger
 * @param {() => boolean} [options.isDesktopFocused]
 * @param {number} [options.escalationDelayMs]
 * @param {(ctx: { decision: DecisionRecord, claim: ClaimSendAllowed, channel: string, targetUserId: string, revision: number }) => Promise<CompleteSendOutcome> | CompleteSendOutcome} options.onEscalate
 * @param {string} [options.defaultChannel]
 * @param {string} [options.defaultTargetUserId]
 */
function createDesktopEscalationScheduler(options) {
  const coordinator = options.coordinator;
  const ledger = options.ledger;
  const isDesktopFocused = typeof options.isDesktopFocused === 'function'
    ? options.isDesktopFocused
    : () => false;
  const escalationDelayMs = typeof options.escalationDelayMs === 'number' && options.escalationDelayMs >= 0
    ? options.escalationDelayMs
    : DEFAULT_DESKTOP_FOCUS_ESCALATION_MS;
  const onEscalate = options.onEscalate;
  const defaultChannel = options.defaultChannel || 'feishu';
  const defaultTargetUserId = options.defaultTargetUserId || 'desktop-owner';

  /** @type {Map<string, { decisionId: string, timer: ReturnType<typeof setTimeout>, resolve: (value: any) => void }>} */
  const pending = new Map();
  let disposed = false;

  /**
   * @param {{ decisionId: string, channel?: string, targetUserId?: string, revision?: number }} input
   * @returns {Promise<{ escalated: boolean, suppressedReason?: string, claim?: ClaimSendAllowed, completion?: CompleteSendResult }>}
   */
  async function attemptEscalation(input) {
    if (disposed) {
      return { escalated: false, suppressedReason: 'scheduler_disposed' };
    }
    const decision = coordinator.get(input.decisionId);
    const channel = input.channel || defaultChannel;
    const targetUserId = input.targetUserId || defaultTargetUserId;
    const revision = typeof input.revision === 'number' ? input.revision : (decision?.revision ?? 1);

    const claim = ledger.claimSend({
      decisionId: input.decisionId,
      channel,
      targetUserId,
      revision,
    });
    if (!claim.allowed) {
      return { escalated: false, suppressedReason: claim.suppressedReason };
    }
    const liveDecision = /** @type {DecisionRecord} */ (coordinator.get(input.decisionId));
    try {
      const outcome = (await onEscalate({
        decision: liveDecision,
        claim,
        channel,
        targetUserId,
        revision,
      })) || {};
      const completion = ledger.completeSend(claim.claimId, claim.fencingToken, outcome);
      return { escalated: true, claim, completion };
    } catch (error) {
      const err = /** @type {any} */ (error);
      const completion = ledger.completeSend(claim.claimId, claim.fencingToken, {
        delivered: false,
        messageId: null,
        hasIdempotencyOrReconcile: err?.hasIdempotencyOrReconcile === true,
        definitelyNotSent: err?.definitelyNotSent === true,
        errorCode: typeof err?.code === 'string' ? err.code : 'escalation_failed',
        errorMessage: error instanceof Error ? error.message : String(error),
      });
      return { escalated: true, claim, completion };
    }
  }

  /** @param {string} key @param {string} reason */
  function clearKey(key, reason) {
    const entry = pending.get(key);
    if (!entry) return;
    pending.delete(key);
    clearTimeout(entry.timer);
    entry.resolve({ escalated: false, suppressedReason: reason });
  }

  /**
   * @param {{ decisionId: string, channel?: string, targetUserId?: string, revision?: number }} input
   * @returns {{ scheduled: boolean, immediate: boolean, delayMs: number, promise: Promise<{ escalated: boolean, suppressedReason?: string, claim?: ClaimSendAllowed, completion?: CompleteSendResult }> }}
   */
  function schedule(input) {
    if (disposed) {
      return {
        scheduled: false,
        immediate: false,
        delayMs: 0,
        promise: Promise.resolve({ escalated: false, suppressedReason: 'scheduler_disposed' }),
      };
    }
    const channel = (input.channel || defaultChannel).toLowerCase();
    const targetUserId = input.targetUserId || defaultTargetUserId;
    const key = `${input.decisionId}:${channel}:${targetUserId}`;
    clearKey(key, 'rescheduled');

    if (!isDesktopFocused()) {
      return {
        scheduled: false,
        immediate: true,
        delayMs: 0,
        promise: attemptEscalation({ ...input, channel, targetUserId }),
      };
    }

    /** @type {(value: any) => void} */
    let resolvePromise = () => {};
    const promise = new Promise((resolve) => {
      resolvePromise = resolve;
    });
    const timer = setTimeout(() => {
      pending.delete(key);
      void attemptEscalation({ ...input, channel, targetUserId }).then(resolvePromise);
    }, escalationDelayMs);
    timer.unref?.();
    pending.set(key, { decisionId: input.decisionId, timer, resolve: resolvePromise });
    return { scheduled: true, immediate: false, delayMs: escalationDelayMs, promise };
  }

  /** @param {string} decisionId */
  function cancel(decisionId) {
    for (const [key, entry] of [...pending.entries()]) {
      if (entry.decisionId === decisionId) {
        clearKey(key, 'cancelled');
      }
    }
  }

  function dispose() {
    disposed = true;
    for (const key of [...pending.keys()]) {
      clearKey(key, 'scheduler_disposed');
    }
  }

  return {
    schedule,
    attemptEscalation,
    cancel,
    dispose,
    hasPending: (/** @type {string} */ decisionId) => [...pending.values()].some((e) => e.decisionId === decisionId),
    pendingCount: () => pending.size,
  };
}

/**
 * Pre-RPC coordinator CAS guard + immediate `'seen'` observation fence so
 * an already-resolved or stale-revision settle never dispatches `$events/result`,
 * and an in-flight RPC crossing the 15_000ms timer suppresses duplicate IM push.
 * @param {DecisionCoordinator} coordinator
 * @param {string} eventId
 * @param {string} action
 * @param {{ expectedRevision?: number, actionId?: string, actor?: import('./decision-coordinator').DecisionActor | string }} settleOpts
 * @param {string} defaultTargetUserId
 */
function prepareCoordinatorSettle(coordinator, eventId, action, settleOpts, defaultTargetUserId) {
  return coordinator.runInTransaction(() => {
    const current = coordinator.get(eventId);
    if (!current) return { proceed: true, commit: null };

    const expectedRevision = settleOpts.expectedRevision ?? current.revision;
    const actionId = settleOpts.actionId || `desktop:${eventId}:${expectedRevision}:${action}`;
    const actor = settleOpts.actor || { userId: defaultTargetUserId, channel: 'desktop' };
    const actorUserId = typeof actor === 'string' ? actor : actor.userId;

    if (current.status !== 'open') {
      if (settleOpts.actionId && current.resolvedActionId === actionId) {
        return {
          proceed: false,
          cleanupRecipe: true,
          result: coordinator.act(eventId, expectedRevision, action, actionId, actor),
        };
      }
      return {
        proceed: false,
        cleanupRecipe: true,
        result: {
          ok: false,
          code: /** @type {'already_resolved'} */ ('already_resolved'),
          currentRevision: current.revision,
          status: current.status,
          resolvedAction: current.resolvedAction,
          resolvedActionId: current.resolvedActionId,
        },
      };
    }

    if (current.revision !== expectedRevision) {
      return {
        proceed: false,
        cleanupRecipe: false,
        result: {
          ok: false,
          code: /** @type {'revision_conflict'} */ ('revision_conflict'),
          currentRevision: current.revision,
        },
      };
    }

    coordinator.observe({
      userId: actorUserId,
      decisionId: eventId,
      objectId: current.objectId,
      exactRevision: expectedRevision,
      state: 'seen',
    });

    return {
      proceed: true,
      commit: { expectedRevision, actionId, actor },
    };
  });
}

module.exports = {
  DEFAULT_DESKTOP_FOCUS_ESCALATION_MS,
  SUPPRESSED_UNKNOWN_NO_BLIND_RESEND,
  DeliveryLedger,
  createDeliveryLedger,
  createDesktopEscalationScheduler,
  prepareCoordinatorSettle,
};
