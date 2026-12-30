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
  const remoteSource = entry.direction === 'cloud-to-local'
    || entry.direction === 'cloud-to-cloud'
    || entry.direction === 'peer-to-local';
  const sourceSessionId = entry.sourceNativeSessionId && remoteSource
    ? computeClientSessionKey(entry.srcTarget.targetKey, entry.sourceNativeSessionId)
    : entry.sourceNativeSessionId;
  return {
    opId: entry.opId, entityId: entry.entityId, entityKind: entry.entityKind,
    direction: entry.direction, protocolMode: entry.protocolMode, state: entry.state,
    reverseOf: entry.reverseOf, reverseOpId: entry.reverseOpId,
    srcTargetKey: entry.srcTarget.targetKey, dstTargetKey: entry.dstTarget.targetKey,
    dstKind: entry.dstTarget.kind, dstDisplayName: entry.dstTarget.displayName,
    dstTrustTier: entry.dstTarget.trustTier,
    sourceNativeSessionId: entry.sourceNativeSessionId, sourceSessionId,
    targetSessionId: entry.targetClientSessionKey,
    targetClientSessionKey: entry.targetClientSessionKey, targetNativeSessionId: entry.targetNativeSessionId,
    ...(entry.verifiedCloudCwdKey ? { verifiedCloudCwdKey: entry.verifiedCloudCwdKey } : {}),
    ...(entry.originWorkspaceId ? { originWorkspaceId: entry.originWorkspaceId } : {}),
    ...(entry.originWorkspaceTitle ? { originWorkspaceTitle: entry.originWorkspaceTitle } : {}),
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

/** @param {ReturnType<typeof transferView>} row */
function destinationIdOf(row) {
  if (row.entityKind === 'bot') return null;
  if (row.direction === 'cloud-to-local' || row.direction === 'peer-to-local') {
    return row.targetNativeSessionId || row.targetClientSessionKey || null;
  }
  return row.targetClientSessionKey || null;
}

/**
 * @param {ReturnType<typeof transferView>} row
 * @param {Map<string, { sessionId: string, targetKey: string, workspaceId: string, title?: string, verifiedCloudCwdKey?: string }>} bindings
 */
function recordWorkspaceBinding(row, bindings) {
  if (row.entityKind === 'bot') return;
  if (row.state === 'COMPLETED' && row.targetClientSessionKey && row.originWorkspaceId) {
    bindings.set(row.targetClientSessionKey, {
      sessionId: row.targetClientSessionKey,
      targetKey: row.dstTargetKey,
      workspaceId: row.originWorkspaceId,
      ...(row.originWorkspaceTitle ? { title: row.originWorkspaceTitle } : {}),
      ...(row.verifiedCloudCwdKey ? { verifiedCloudCwdKey: row.verifiedCloudCwdKey } : {}),
    });
  } else if (row.state === 'RETURNED' && row.targetClientSessionKey) {
    bindings.delete(row.targetClientSessionKey);
  }
}

/**
 * @param {ReturnType<typeof transferView>} row
 * @param {{ local: Set<string>, cloud: Set<string>, bindings: Map<string, { sessionId: string, targetKey: string, workspaceId: string, title?: string, verifiedCloudCwdKey?: string }> }} acc
 */
function applyConfirmedRow(row, { local, cloud, bindings }) {
  if (row.direction === 'local-to-cloud' || row.direction === 'local-to-peer' || row.direction === 'v2-handoff') {
    if (row.sourceNativeSessionId) local.add(row.sourceNativeSessionId);
    if (row.targetClientSessionKey) cloud.delete(row.targetClientSessionKey);
    recordWorkspaceBinding(row, bindings);
  } else if (row.direction === 'cloud-to-local' || row.direction === 'peer-to-local') {
    if (row.sourceSessionId) {
      cloud.add(row.sourceSessionId);
      bindings.delete(row.sourceSessionId);
    }
    if (row.targetNativeSessionId) local.delete(row.targetNativeSessionId);
  } else if (row.direction === 'cloud-to-cloud') {
    if (row.sourceSessionId) {
      cloud.add(row.sourceSessionId);
      bindings.delete(row.sourceSessionId);
    }
    if (row.targetClientSessionKey) cloud.delete(row.targetClientSessionKey);
    recordWorkspaceBinding(row, bindings);
  }
}

/**
 * Rebuild both catalogs from confirmed transfers, quarantine in-flight staging
 * destinations until `COMPLETED`, and project local-only workspace origin bindings.
 * @param {Array<ReturnType<typeof transferView>>} rows
 */
function retiredSessions(rows) {
  const local = new Set();
  const cloud = new Set();
  const pendingDestinations = new Set();
  const abortedDestinations = new Set();
  /** @type {Map<string, { sessionId: string, targetKey: string, workspaceId: string, title?: string, verifiedCloudCwdKey?: string }>} */
  const bindings = new Map();

  for (const row of rows) {
    const destId = destinationIdOf(row);
    if (!isTerminalWalState(row.state)) {
      if (destId) {
        pendingDestinations.add(destId);
        abortedDestinations.delete(destId);
      }
      continue;
    }
    if (row.state === 'ROLLED_BACK' || row.state === 'ABORTED') {
      if (destId) abortedDestinations.add(destId);
      continue;
    }
    if (!['COMPLETED', 'FORKED', 'RETURNED'].includes(row.state)) continue;
    if (destId) abortedDestinations.delete(destId);
    applyConfirmedRow(row, { local, cloud, bindings });
  }
  return {
    movedLocalIds: [...local],
    movedCloudIds: [...cloud],
    pendingDestinationIds: [...pendingDestinations],
    abortedDestinationIds: [...abortedDestinations],
    workspaceBindings: [...bindings.values()],
  };
}

module.exports = { transferView, transferResult, activeTransfersForUi, retiredSessions };
