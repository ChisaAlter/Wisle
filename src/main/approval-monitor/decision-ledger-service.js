'use strict';

const { createDecisionCoordinator } = require('./decision-coordinator');
const { createDeliveryLedger } = require('./delivery-ledger');

const VALID_ACTIONS = new Set([
  'register',
  'bump-revision',
  'claim-send',
  'complete-send',
  'act',
  'observe',
  'get',
]);

/** @param {unknown} value @returns {value is Record<string, any>} */
function isPlainObject(value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

/** @param {string} message */
function validationError(message) {
  return Object.assign(new TypeError(message), { code: 'VALIDATION_ERROR' });
}

/** @param {Record<string, any>} raw */
function extractCompleteSendOutcome(raw) {
  if (isPlainObject(raw.outcome)) return raw.outcome;
  return {
    delivered: raw.delivered,
    messageId: raw.messageId,
    hasIdempotencyOrReconcile: raw.hasIdempotencyOrReconcile,
    definitelyNotSent: raw.definitelyNotSent,
    errorCode: raw.errorCode,
    errorMessage: raw.errorMessage,
    now: raw.now,
  };
}

/**
 * @param {import('./decision-coordinator').DecisionCoordinator} coordinator
 * @param {import('./delivery-ledger').DeliveryLedger} ledger
 * @param {Record<string, any>} raw
 */
function handleCoordinatorAction(coordinator, ledger, raw) {
  if (raw.action === 'register') {
    return {
      ok: true,
      ...coordinator.register({
        decisionId: raw.decisionId,
        kind: raw.kind,
        objectId: raw.objectId ?? raw.decisionId,
        sessionId: raw.sessionId,
        runId: raw.runId,
        summary: typeof raw.summary === 'string' ? raw.summary : '',
        payload: raw.payload,
        createdAt: raw.createdAt,
      }),
    };
  }
  if (raw.action === 'bump-revision') {
    const nextPayload = raw.nextPayload !== undefined ? raw.nextPayload : raw.payload;
    const opts = {};
    if (typeof raw.summary === 'string') opts.summary = raw.summary;
    if (typeof raw.updatedAt === 'number') opts.updatedAt = raw.updatedAt;
    return coordinator.bumpRevision(raw.decisionId, nextPayload, opts);
  }
  if (raw.action === 'act') {
    const decisionAction = raw.decisionAction ?? raw.settlementAction ?? raw.verb;
    const opts = typeof raw.actedAt === 'number' ? { actedAt: raw.actedAt } : {};
    return coordinator.act(raw.decisionId, raw.expectedRevision, decisionAction, raw.actionId, raw.actor, opts);
  }
  if (raw.action === 'observe') {
    return coordinator.observe({
      userId: raw.userId,
      decisionId: raw.decisionId,
      objectId: raw.objectId,
      exactRevision: raw.exactRevision,
      state: raw.state,
      ...(typeof raw.observedAt === 'number' ? { observedAt: raw.observedAt } : {}),
    });
  }
  if (typeof raw.decisionId !== 'string' || !raw.decisionId.trim()) {
    throw validationError('decisionId must be a non-empty string');
  }
  const decisionId = raw.decisionId.trim();
  return { ok: true, decision: coordinator.get(decisionId), claims: ledger.listClaims({ decisionId }) };
}

/**
 * Execute a narrow `/desktop/decision-ledger` action against a shared
 * `DecisionCoordinator` + `DeliveryLedger` pair.
 * @param {import('./decision-coordinator').DecisionCoordinator} coordinator
 * @param {import('./delivery-ledger').DeliveryLedger} ledger
 * @param {unknown} rawPayload
 * @returns {Record<string, any>}
 */
function executeDecisionLedgerAction(coordinator, ledger, rawPayload) {
  if (!isPlainObject(rawPayload)) {
    throw validationError('decision-ledger payload must be an object');
  }
  const action = typeof rawPayload.action === 'string' ? rawPayload.action.trim() : '';
  if (!VALID_ACTIONS.has(action)) {
    throw validationError(`unsupported decision-ledger action: ${action || 'missing'}`);
  }
  if (action === 'claim-send') {
    const input = {
      decisionId: rawPayload.decisionId,
      channel: rawPayload.channel,
      targetUserId: rawPayload.targetUserId,
      revision: rawPayload.revision,
      ...(typeof rawPayload.now === 'number' ? { now: rawPayload.now } : {}),
    };
    return { ok: true, ...ledger.claimSend(input) };
  }
  if (action === 'complete-send') {
    return ledger.completeSend(rawPayload.claimId, rawPayload.fencingToken, extractCompleteSendOutcome(rawPayload));
  }
  return handleCoordinatorAction(coordinator, ledger, { ...rawPayload, action });
}

/**
 * Create a shared main-process `DecisionCoordinator` + `DeliveryLedger` service
 * consumed by both `approval-monitor` and `POST /desktop/decision-ledger`.
 * @param {{
 *   dbPath?: string,
 *   coordinator?: import('./decision-coordinator').DecisionCoordinator,
 *   ledger?: import('./delivery-ledger').DeliveryLedger,
 *   nowImpl?: () => number,
 * }} [options]
 */
function createDecisionLedgerService(options = {}) {
  const ownsCoordinator = !options.coordinator;
  const coordinator = options.coordinator || createDecisionCoordinator({
    dbPath: options.dbPath,
    nowImpl: options.nowImpl,
  });
  const ledger = options.ledger || createDeliveryLedger({
    coordinator,
    nowImpl: options.nowImpl,
  });
  return {
    coordinator,
    ledger,
    handleAction: (/** @type {unknown} */ payload) => executeDecisionLedgerAction(coordinator, ledger, payload),
    close: () => {
      if (ownsCoordinator) coordinator.close();
    },
  };
}

module.exports = {
  createDecisionLedgerService,
  executeDecisionLedgerAction,
};
