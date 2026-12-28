'use strict';

const fs = require('node:fs');
const { createCloudError, errorCodeOf } = require('../../crypto-envelope');
const { rollbackWorktree } = require('./worktree-landing');
const { WAL_STATES } = require('./wal-journal');

/**
 * @typedef {import('./wal-journal').WalEntry} WalEntry
 * @typedef {import('./transfer-paths').TransferPathContext} Context
 */

/**
 * Validate resolved cloud access; preserves synchronous execution when
 * `resolveCloudForEntry` is synchronous and awaits cleanly when async.
 * @param {{ provider: import('../provider/cloud-provider').CloudProvider | null, reqCtx: import('../provider/cloud-provider').CloudRequestContext | null }} resolved
 * @param {WalEntry} entry
 */
function checkResolvedCloud(resolved, entry) {
  const { provider, reqCtx } = resolved || {};
  if (!provider || !reqCtx) {
    throw createCloudError('AUTH_REQUIRED', 'Sign in to the original connection to continue the transfer');
  }
  const target = entry.direction === 'cloud-to-local' ? entry.srcTarget : entry.dstTarget;
  if ((reqCtx.spaceId && reqCtx.spaceId !== target.spaceId) ||
      (reqCtx.connectionId && reqCtx.connectionId !== target.connectionId)) {
    throw createCloudError('SWITCH_SCOPE_MISMATCH', 'The original cloud connection has changed');
  }
  return { provider, reqCtx: { ...reqCtx, spaceId: target.spaceId } };
}

/** @param {Context} ctx @param {WalEntry} entry */
function requireCloud(ctx, entry) {
  const raw = ctx.resolveCloudForEntry(entry);
  if (raw && typeof (/** @type {{ then?: unknown }} */ (raw)).then === 'function') {
    return /** @type {Promise<{ provider: import('../provider/cloud-provider').CloudProvider | null, reqCtx: import('../provider/cloud-provider').CloudRequestContext | null }>} */ (raw)
      .then((resolved) => checkResolvedCloud(resolved, entry));
  }
  return checkResolvedCloud(
    /** @type {{ provider: import('../provider/cloud-provider').CloudProvider | null, reqCtx: import('../provider/cloud-provider').CloudRequestContext | null }} */ (raw),
    entry,
  );
}

/** @param {Record<string, unknown>} reply @param {string} operation */
function assertAccepted(reply, operation) {
  if (reply?.ok !== true || reply.accepted === false || reply.committed === false) {
    throw createCloudError(typeof reply?.code === 'string' ? reply.code : 'PLACEMENT_REJECTED',
      'Destination declined ' + operation);
  }
}

/** @param {Context} ctx @param {WalEntry} entry @param {number} amount */
async function reserveCredits(ctx, entry, amount) {
  const { provider, reqCtx } = await requireCloud(ctx, entry);
  ctx.wal.transition(entry.opId, { creditState: 'requesting', creditAmount: amount });
  let hold;
  try {
    hold = await provider.createCreditHold(reqCtx, {
      opId: entry.opId, estimatedMilliCredits: amount, purpose: `transfer:${entry.entityKind}`,
    });
  } catch (err) {
    if (errorCodeOf(err) === 'INSUFFICIENT_CREDITS') ctx.wal.transition(entry.opId, { creditState: 'declined' });
    throw err;
  }
  if (hold.status !== 'HELD' || typeof hold.holdId !== 'string' || !hold.holdId ||
      (hold.opId && hold.opId !== entry.opId)) {
    throw createCloudError('CREDIT_HOLD_UNVERIFIED', 'Missing or stale transfer reservation');
  }
  return ctx.wal.transition(entry.opId, { creditHoldId: hold.holdId, creditState: 'held' });
}

/** @param {Context} ctx @param {WalEntry} current @param {string} id @param {boolean} refund */
async function finalizeHold(ctx, current, id, refund) {
  const opId = current.opId;
  const retry = current.creditState === 'refunding' || current.creditState === 'settling';
  ctx.wal.transition(opId, { creditState: refund ? 'refunding' : 'settling' });
  const { provider, reqCtx } = await requireCloud(ctx, current);
  const lookup = () => provider.getCreditHold?.(reqCtx, id);
  let result = retry ? await lookup() : null;
  if (!result || result.status === 'HELD') {
    try {
      result = refund
        ? await provider.refundCreditHold(reqCtx, id, {
          reason: current.lastErrorCode || 'transfer_aborted', idempotencyKey: 'refund:' + opId,
        })
        : await provider.settleCreditHold(reqCtx, id, { actualMilliCredits: 0, idempotencyKey: 'settle:' + opId });
    } catch (err) {
      if (errorCodeOf(err) !== 'CREDIT_HOLD_CONFLICT') throw err;
      result = await lookup();
    }
  }
  return result;
}

/**
 * The transfer itself has no metered runtime duration. The compute ledger bills
 * usage separately. A failed release stays outstanding across completion/restart.
 * @param {Context} ctx @param {WalEntry} entry @param {boolean} refund
 */
async function reconcileCredits(ctx, entry, refund) {
  if (['expired', 'settled', 'refunded', 'declined'].includes(entry.creditState ?? '')) return;
  if (!entry.creditHoldId && entry.creditState !== 'requesting') return;
  let current = entry;
  if (!current.creditHoldId && current.creditAmount) {
    current = await reserveCredits(ctx, current, current.creditAmount);
  }
  const id = current.creditHoldId;
  if (!id) throw createCloudError('CREDIT_HOLD_UNVERIFIED', 'No hold receipt');
  const opId = current.opId;
  const result = await finalizeHold(ctx, current, id, refund);
  if (result?.holdId !== id || (result.status !== 'EXPIRED' && result.status !== (refund ? 'REFUNDED' : 'SETTLED'))) {
    throw createCloudError('CREDIT_FINALIZATION_UNVERIFIED', 'Reservation release pending verification');
  }
  ctx.wal.transition(opId, {
    creditState: result.status === 'EXPIRED' ? 'expired' : refund ? 'refunded' : 'settled',
    creditRefundReceiptId: typeof result.refundReceiptId === 'string' ? result.refundReceiptId : null,
  });
}

/** @param {Context} ctx @param {WalEntry} entry @param {boolean} abort */
async function releaseDaemonLease(ctx, entry, abort) {
  if (entry.releaseConfirmed) return;
  assertAccepted(await ctx.daemonBridge.retireLease({
    opId: entry.opId, entityId: entry.entityId, entityKind: entry.entityKind,
    reason: abort ? entry.lastErrorCode || 'transfer_aborted' : 'transfer_committed',
    abortShadow: abort, unfreeze: abort,
  }), 'release');
  ctx.wal.transition(entry.opId, { releaseConfirmed: true });
}

/**
 * A transport-level outcome or a different account's cancellation cannot
 * authorize thawing an entity. Older flat providers use just the operation id.
 * @param {WalEntry} entry @param {Record<string, unknown>} result
 */
function confirmedAbort(entry, result) {
  if (result?.ok === false || result?.opId !== entry.opId || result?.status !== 'ABORTED') return false;
  const target = entry.direction === 'cloud-to-local' ? entry.srcTarget : entry.dstTarget;
  if (result.spaceId && result.spaceId !== target.spaceId) return false;
  return !entry.cloudRequested || (result.spaceId === target.spaceId &&
    result.resourceKind === entry.entityKind && result.resourceId === (entry.logicalEntityId ?? entry.entityId) &&
    (entry.serverEpoch == null || result.sourceEpoch === entry.serverEpoch));
}

/** @param {Context} ctx @param {WalEntry} entry */
async function discardRemote(ctx, entry) {
  if (entry.shadowAborted) return;
  if (entry.cloudRequested) {
    const { provider, reqCtx } = await requireCloud(ctx, entry);
    if (!provider.abortSwitch) throw createCloudError('ABORT_UNAVAILABLE', 'Missing authoritative abort');
    try {
      const result = await provider.abortSwitch(reqCtx, entry.opId, {
        reason: entry.lastErrorCode, unfreezeSessionId: entry.sourceNativeSessionId,
      });
      if (!confirmedAbort(entry, result) || result.cleanupPending === true) {
        throw createCloudError('ABORT_UNVERIFIED', 'Waiting for the cloud to release the source');
      }
    } catch (err) {
      // A rejected allocation has no remote source or staged target. A frozen
      // *local* source can still be released after this authoritative miss.
      if (errorCodeOf(err) !== 'SWITCH_NOT_FOUND' || entry.targetNativeSessionId || entry.shadowRequested ||
          (entry.direction === 'cloud-to-local' && entry.freezeRequested)) throw err;
    }
  }
  if (entry.shadowRequested && entry.protocolMode === 'v2') {
    if (!ctx.abortRemoteShadow) throw createCloudError('ABORT_UNAVAILABLE', 'Missing peer cleanup transport');
    const result = await ctx.abortRemoteShadow(entry);
    if (result?.ok !== true || result.opId !== entry.opId || result.discarded !== true) {
      throw createCloudError('ABORT_UNVERIFIED', 'Peer shadow cleanup is pending');
    }
  }
  ctx.wal.transition(entry.opId, { shadowAborted: true });
}

/**
 * Resume idempotent compensations from the last durable intent. The source
 * stays fenced until the server can no longer commit the staged copy.
 * @param {Context} ctx @param {WalEntry} entry @param {string} code @param {string} [message]
 */
async function rollbackTransfer(ctx, entry, code, message) {
  const { wal } = ctx;
  const opId = entry.opId;
  const needLease = entry.freezeRequested || entry.shadowRequested ||
    (!entry.cloudRequested && !['PREFLIGHT', 'AWAITING_CONSENT'].includes(entry.state));
  const intent = wal.transition(opId, {
    state: WAL_STATES.ROLLING_BACK, activeNonce: null, activeNonceStage: null,
    lastErrorCode: code, lastErrorMessage: message || code,
  });
  // Both actions have independent, durable intents. Only the entry into
  // ROLLING_BACK authorizes a refund. A stalled cleanup must keep ownership
  // fenced without blocking the refund, and a lost receipt must not extend
  // a confirmed lease release. Each branch patches only its own WAL fields.
  const [cleanup, refund] = await Promise.allSettled([
    releaseSource(ctx, intent, needLease),
    reconcileCredits(ctx, intent, true),
  ]);
  if (refund.status === 'rejected') {
    const pending = wal.getEntry(opId);
    if (!pending?.creditState || !['requesting', 'refunding', 'declined'].includes(pending.creditState)) {
      throw refund.reason;
    }
  }
  const current = cleanup.status === 'fulfilled'
    ? wal.transition(opId, { state: WAL_STATES.ROLLED_BACK })
    : wal.transition(opId, {
      lastErrorMessage: cleanup.reason instanceof Error ? cleanup.reason.message : 'Cleanup not confirmed',
    });
  ctx.emitUpdate(current, { destinationVerified: false, refundReceiptId: current.creditRefundReceiptId });
  return current;
}

/** @param {Context} ctx @param {WalEntry} entry @param {boolean} needLease */
async function releaseSource(ctx, entry, needLease) {
  await discardRemote(ctx, entry);
  if (needLease) await releaseDaemonLease(ctx, entry, true);
  if (!entry.shadowWorktreePath) return;
  rollbackWorktree({ repoDir: entry.shadowRepoPath, worktreePath: entry.shadowWorktreePath, branchName: entry.shadowBranchName });
  if (fs.existsSync(entry.shadowWorktreePath)) throw createCloudError('WORKTREE_CLEANUP_PENDING', 'Worktree still exists');
  ctx.wal.transition(entry.opId, { shadowWorktreePath: null, shadowBranchName: null, shadowRepoPath: null });
}

module.exports = { assertAccepted, confirmedAbort, requireCloud, reserveCredits, reconcileCredits, rollbackTransfer, releaseDaemonLease };
