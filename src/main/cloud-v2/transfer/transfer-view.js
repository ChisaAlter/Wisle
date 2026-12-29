'use strict';

const { computeClientSessionKey } = require('../../../shared/env-contract/target-ref');
const { canCancelTransfer, isTerminalWalState } = require('./wal-journal');

/**
 * The journal holds paths, receipts and recovery material. Only this projection
 * crosses the window boundary, whether pushed live or returned from a command.
 * @param {import('./wal-journal').WalEntry} entry
 */
function transferView(entry) {
  // Bot ids are stable across placement changes. Retire the actual source
  // conversation recorded by the owner, never a tab named after the bot.
  const sourceSessionId = entry.sourceNativeSessionId && entry.direction === 'cloud-to-local'
    ? computeClientSessionKey(entry.srcTarget.targetKey, entry.sourceNativeSessionId)
    : entry.sourceNativeSessionId;
  return {
    opId: entry.opId, entityId: entry.entityId, entityKind: entry.entityKind,
    direction: entry.direction, protocolMode: entry.protocolMode, state: entry.state,
    reverseOf: entry.reverseOf, reverseOpId: entry.reverseOpId,
    srcTargetKey: entry.srcTarget.targetKey, dstTargetKey: entry.dstTarget.targetKey,
    dstTrustTier: entry.dstTarget.trustTier,
    sourceNativeSessionId: entry.sourceNativeSessionId, sourceSessionId,
    targetSessionId: entry.targetClientSessionKey,
    targetClientSessionKey: entry.targetClientSessionKey, targetNativeSessionId: entry.targetNativeSessionId,
    targetThroughSeq: entry.targetThroughSeq, updatedAtMs: entry.updatedAtMs,
    coldExport: entry.coldExport, creditState: entry.creditState,
    creditRefundReceiptId: entry.creditRefundReceiptId, forkedEntityId: entry.forkedEntityId,
    activeNonce: entry.activeNonce, activeNonceStage: entry.activeNonceStage,
    lastErrorCode: entry.lastErrorCode, lastErrorMessage: entry.lastErrorMessage,
    canCancel: canCancelTransfer(entry.state),
    canReturn: entry.direction === 'local-to-cloud' && Boolean(entry.v1Receipt),
    canFork: entry.direction === 'local-to-cloud' && Boolean(entry.v1Receipt && entry.frozenSnapshotDigest),
  };
}

/** @param {Record<string,any>} result */
function transferResult(result) {
  const entry = result.entry && transferView(result.entry);
  return {
    ok: result.ok === true, opId: entry?.opId ?? result.opId,
    state: entry?.state ?? result.state, code: result.code, message: result.message,
    action: result.action, returnOpId: result.returnOpId, newEntityId: result.newEntityId,
    sourceMode: result.sourceMode, automationsPaused: result.automationsPaused,
    refundReceiptId: result.refundReceiptId, destinationVerified: result.destinationVerified === true, entry,
  };
}

/**
 * A live return owns its parent's lock. Only the child can accept a new
 * action. Once a return rolls back, the journal exposes the parent again.
 * @template {Pick<import('./wal-journal').WalEntry, 'state' | 'opId' | 'reverseOf' | 'reverseOpId'>} T
 * @param {T[]} rows
 */
function activeTransfersForUi(rows) {
  const active = rows.filter(row => !isTerminalWalState(row.state));
  const byId = new Map(active.map(row => [row.opId, row]));
  return active.filter(row => !row.reverseOpId || byId.get(row.reverseOpId)?.reverseOf !== row.opId);
}

/**
 * Rebuild both catalogs from confirmed transfers. Source-only retirement
 * keeps unfinished operations accessible for recovery. Cloud ids are
 * scoped by target, so the same native id on another account is unaffected.
 * @param {Array<ReturnType<typeof transferView>>} rows
 */
function retiredSessions(rows) {
  const local = new Set();
  const cloud = new Set();
  for (const row of rows) {
    if (!['COMPLETED', 'FORKED', 'RETURNED'].includes(row.state)) continue;
    if (row.direction === 'local-to-cloud') {
      if (row.sourceNativeSessionId) local.add(row.sourceNativeSessionId);
      if (row.targetClientSessionKey) cloud.delete(row.targetClientSessionKey);
    } else if (row.direction === 'cloud-to-local') {
      if (row.sourceSessionId) cloud.add(row.sourceSessionId);
      if (row.targetNativeSessionId) local.delete(row.targetNativeSessionId);
    }
  }
  return { movedLocalIds: [...local], movedCloudIds: [...cloud] };
}

module.exports = { transferView, transferResult, activeTransfersForUi, retiredSessions };
