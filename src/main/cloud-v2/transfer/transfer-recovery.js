'use strict';

const crypto = require('node:crypto');
const fs = require('node:fs');
const { isV1ActivationReady } = require('../../../shared/env-contract/target-ref');
const { constantTimeEqual } = require('../../../shared/secret');
const { createCloudError, errorCodeOf } = require('../../crypto-envelope');
const { WAL_STATES, isCommittedWalState, isTerminalWalState } = require('./wal-journal');
const { rollbackWorktree } = require('./worktree-landing');
const { assertAccepted, confirmedAbort, reconcileCredits } = require('./transfer-effects');
const { checkCommit, finishCommit, recordCommit } = require('./transfer-commit');
const { ensureDestinationReadiness } = require('./scoped-switch');
const { isMultiTargetDirection, recoverMultiTargetEntry } = require('./peer-transfer-paths');

/**
 * @typedef {import('./wal-journal').WalEntry} WalEntry
 * @typedef {import('./transfer-paths').TransferPathContext & {
 *   resolveCloudAccess: import('./transfer-paths').TransferPathContext['resolveCloudForEntry'],
 *   rollbackPreCommit: (entry: WalEntry, code: string, message?: string) => Promise<WalEntry>,
 *   inFlightOps: Set<string>,
 * }} RecoveryContext
 */

/**
 * Read and verify the frozen local snapshot file against `wal.frozenSnapshotDigest`.
 * Fails closed (`FROZEN_SNAPSHOT_DIGEST_MISMATCH`) on missing file or tampering!
 * @param {WalEntry} entry
 * @returns {Record<string, unknown>}
 */
function readAndVerifyFrozenSnapshot(entry) {
  if (!entry.frozenSnapshotDigest || !entry.frozenSnapshotPath) {
    throw createCloudError('FROZEN_SNAPSHOT_MISSING', 'Cannot reuse local frozen snapshot: snapshot path or digest is missing from WAL');
  }
  if (!fs.existsSync(entry.frozenSnapshotPath)) {
    throw createCloudError('FROZEN_SNAPSHOT_MISSING', `Local frozen snapshot file is missing: ${entry.frozenSnapshotPath}`);
  }
  const rawBytes = fs.readFileSync(entry.frozenSnapshotPath);
  const actualDigest = crypto.createHash('sha256').update(rawBytes).digest('hex');
  if (!constantTimeEqual(actualDigest, entry.frozenSnapshotDigest)) {
    throw createCloudError(
      'FROZEN_SNAPSHOT_DIGEST_MISMATCH',
      'Local frozen snapshot failed SHA-256 integrity check against WAL digest',
      { expected: entry.frozenSnapshotDigest, actual: actualDigest },
    );
  }
  try {
    return /** @type {Record<string, unknown>} */ (JSON.parse(rawBytes.toString('utf8')));
  } catch {
    throw createCloudError('FROZEN_SNAPSHOT_CORRUPT', 'Local frozen snapshot is not valid JSON');
  }
}

/**
 * Classify cloud activation status from v1 `getSwitchStatus` response for E3.
 * @param {Record<string, unknown>} statusRes
 * @param {'session' | 'bot'} entityKind
 * @returns {'never-activated' | 'activated' | 'unknown'}
 */
function classifyCloudActivationForReturn(statusRes, entityKind) {
  const act = /** @type {{ status?: unknown, botStateStatus?: unknown, everActivated?: unknown } | undefined} */ (
    statusRes.activation && typeof statusRes.activation === 'object' ? statusRes.activation : undefined
  );
  if (act?.everActivated === true || statusRes.cloudEverActivated === true) return 'activated';
  if (isV1ActivationReady(
    /** @type {{ status?: string, botStateStatus?: string } | undefined} */ (act),
    'local-to-cloud',
    entityKind,
    false,
  )) {
    return 'activated';
  }
  const st = typeof act?.status === 'string' ? act.status : '';
  const botSt = typeof act?.botStateStatus === 'string' ? act.botStateStatus : '';
  if (st === 'activated' || botSt === 'activated') return 'activated';
  if ((st === 'pending' || st === 'failed' || st === 'not-activated' || st === 'aborted') && act?.everActivated === false) {
    return 'never-activated';
  }
  return 'unknown';
}


/** @param {WalEntry} entry @param {string} action */
function outcome(entry, action) {
  return { entry, action, nextState: entry.state };
}

/** @param {RecoveryContext} ctx @param {WalEntry} entry @param {unknown} error */
function confirming(ctx, entry, error) {
  const waiting = ctx.wal.transition(entry.opId, {
    state: WAL_STATES.CONFIRMING, activeNonce: null, activeNonceStage: null,
    lastErrorCode: errorCodeOf(error) || 'SWITCH_STATUS_UNVERIFIED',
    lastErrorMessage: error instanceof Error ? error.message : 'Waiting for switch confirmation',
  });
  ctx.emitUpdate(waiting);
  return outcome(waiting, 'confirming');
}

/**
 * Run bounded readiness/wake on explicit retry for non-local destinations only
 * (never on `cloud-to-local`, `coldExport`, or boot replay) before starting the
 * post-commit `ui_hydrated` timer.
 * @param {RecoveryContext} ctx
 * @param {WalEntry} entry
 */
async function finishInteractiveCommit(ctx, entry) {
  const isCloudDst = entry.direction !== 'cloud-to-local'
    && entry.coldExport !== true
    && (entry.dstTarget.kind === 'primary-cloud' || entry.dstTarget.kind === 'other-cloud');
  if (isCloudDst) {
    try {
      const probe = await ensureDestinationReadiness(ctx, entry);
      if (probe && probe.state !== 'ready') {
        throw createCloudError(String(probe.reasonCode || 'CLOUD_NOT_READY'), 'Cloud destination is not ready');
      }
    } catch (error) {
      const code = errorCodeOf(error) || 'CLOUD_NOT_READY';
      const message = error instanceof Error ? error.message : String(error);
      const failed = ctx.wal.transition(entry.opId, {
        state: entry.protocolMode === 'v2' ? WAL_STATES.CONFIRMING : WAL_STATES.COMMITTED_UNHEALTHY,
        activeNonce: null,
        activeNonceStage: null,
        lastErrorCode: code,
        lastErrorMessage: message,
      });
      ctx.emitUpdate(failed);
      return { ok: false, state: failed.state, code, message, entry: failed, destinationVerified: false };
    }
  }
  return finishCommit(ctx, entry, false);
}

/** @param {RecoveryContext} ctx @param {WalEntry} entry @param {boolean} [boot] */
async function replay(ctx, entry, boot = true) {
  const result = boot ? await finishCommit(ctx, entry, true) : await finishInteractiveCommit(ctx, entry);
  const action = result.deferred
    ? 'activation_deferred'
    : entry.protocolMode === 'v2' ? 'v2_replayed_handoff'
      : entry.direction === 'cloud-to-local' ? 'replayed_local_shadow_activation' : 'preserved_remote_owned';
  return outcome(result.entry, action);
}

/**
 * A timed-out commit may *still be in flight*. A read of PREPARED or a 404
 * cannot authorize a thaw. Only a successful abort CAS or a terminal server
 * response establishes which side may write.
 * @param {RecoveryContext} ctx @param {WalEntry} entry @param {string} [triggerReason] @param {boolean} [boot]
 */
async function reconcileAmbiguousV1Entry(ctx, entry, triggerReason = 'VERIFY_COMMIT', boot = false) {
  try {
    const { provider, reqCtx } = await ctx.resolveCloudAccess(entry);
    if (!provider || !reqCtx) throw createCloudError('AUTH_REQUIRED', 'Original connection unavailable');
    let result = await provider.getSwitchStatus(reqCtx, entry.opId);
    if (result.opId !== entry.opId || result.ok === false) throw createCloudError('SWITCH_SCOPE_MISMATCH', 'Invalid status');
    if (result.status === 'COMMITTED') return replay(ctx, recordCommit(ctx, entry, result), boot);
    if (provider.abortSwitch && ['REQUESTED', 'FREEZING', 'SEALED', 'PREPARED'].includes(String(result.status))) {
      result = await provider.abortSwitch(reqCtx, entry.opId, { reason: triggerReason });
    }
    if (confirmedAbort(entry, result)) {
      return outcome(await ctx.rollbackPreCommit(entry, triggerReason), 'rolled_back');
    }
    throw createCloudError('SWITCH_STATUS_UNVERIFIED', 'No terminal switch outcome');
  } catch (error) {
    return confirming(ctx, entry, error);
  }
}

/** @param {RecoveryContext} ctx @param {WalEntry} entry @param {boolean} [boot] */
async function resumeOne(ctx, entry, boot = true) {
  if (isTerminalWalState(entry.state)) {
    await reconcileCredits(ctx, entry, entry.state === WAL_STATES.ROLLED_BACK);
    return outcome(ctx.wal.getEntry(entry.opId) || entry, 'credit_reconciled');
  }
  if (entry.reverseOpId) {
    const child = ctx.wal.getEntry(entry.reverseOpId);
    if (child?.state === WAL_STATES.COMPLETED) {
      return outcome(ctx.wal.transition(entry.opId, { state: WAL_STATES.RETURNED }), 'returned');
    }
    if (child && !isTerminalWalState(child.state)) return outcome(entry, 'return_pending');
    entry = ctx.wal.transition(entry.opId, { reverseOpId: undefined });
  }
  if (isMultiTargetDirection(entry.direction)) {
    return recoverMultiTargetEntry(ctx, entry);
  }
  if (entry.protocolMode === 'v1' && (entry.state === WAL_STATES.STAGED ||
      entry.state === WAL_STATES.COMMITTING || (isCommittedWalState(entry.state) && !entry.v1Receipt))) {
    return reconcileAmbiguousV1Entry(ctx, entry, 'VERIFY_COMMIT', boot);
  }
  if (entry.state === WAL_STATES.COMMITTING || isCommittedWalState(entry.state)) return replay(ctx, entry, boot);
  const rolled = await ctx.rollbackPreCommit(entry, entry.lastErrorCode || 'INTERRUPTED_BEFORE_COMMIT');
  return outcome(rolled, rolled.state === WAL_STATES.ROLLED_BACK ? 'rolled_back' : 'cleanup_pending');
}

/**
 * Only boot may resume placement. A balance refresh can finish a pending
 * credit release on a terminal transfer belonging to that exact account.
 * @param {RecoveryContext} ctx @param {{connectionId:string, spaceId:string}} [creditScope]
 */
async function reconcilePendingTransfers(ctx, creditScope) {
  const outcomes = [];
  for (const record of ctx.wal.listPendingEntries()) {
    const entry = ctx.wal.getEntry(record.opId);
    if (!entry || ctx.inFlightOps.has(entry.opId)) continue;
    const { opId, direction, state: previousState } = entry;
    if (creditScope) {
      const target = direction === 'cloud-to-local' ? entry.srcTarget : entry.dstTarget;
      if (!isTerminalWalState(previousState) || creditScope.connectionId !== target.connectionId ||
          creditScope.spaceId !== target.spaceId) continue;
    }
    ctx.inFlightOps.add(opId);
    try {
      const { action, nextState } = await resumeOne(ctx, entry);
      outcomes.push({ opId, direction, previousState, nextState, action });
    } catch (error) {
      outcomes.push({ opId, direction, previousState, nextState: ctx.wal.getEntry(opId)?.state,
        action: 'recovery_pending', code: errorCodeOf(error) });
    } finally {
      ctx.inFlightOps.delete(opId);
    }
  }
  return { reconciled: outcomes.length, outcomes };
}

/** @param {RecoveryContext} ctx @param {WalEntry} entry */
async function recoverRetryActivation(ctx, entry) {
  if (entry.state === WAL_STATES.ROLLING_BACK || isTerminalWalState(entry.state)) {
    const res = await resumeOne(ctx, entry);
    return { ok: false, entry: res.entry, state: res.nextState, destinationVerified: false };
  }
  if (!isCommittedWalState(entry.state) && entry.state !== WAL_STATES.COMMITTING) {
    throw createCloudError('RECOVERY_INVALID_STATE', 'This operation has not committed');
  }
  if (isMultiTargetDirection(entry.direction)) {
    const recovered = await recoverMultiTargetEntry(ctx, entry);
    return {
      ok: recovered.nextState === WAL_STATES.COMPLETED,
      state: recovered.nextState,
      entry: recovered.entry,
      destinationVerified: recovered.nextState === WAL_STATES.COMPLETED,
    };
  }
  if (entry.protocolMode === 'v1' && !entry.v1Receipt) {
    const result = await reconcileAmbiguousV1Entry(ctx, entry, 'VERIFY_COMMIT', false);
    if (result.entry.state !== WAL_STATES.COMMITTED_PENDING_HYDRATION) {
      return { ok: false, state: result.nextState, entry: result.entry, destinationVerified: false };
    }
    entry = result.entry;
  }
  return finishInteractiveCommit(ctx, entry);
}

/** @param {RecoveryContext} ctx @param {WalEntry} entry */
async function planReturnToLocal(ctx, entry) {
  if (entry.direction !== 'local-to-cloud' || !isCommittedWalState(entry.state) || !entry.v1Receipt) {
    throw createCloudError('RECOVERY_INVALID_STATE', 'A verified cloud commit is required');
  }
  const { provider, reqCtx } = await ctx.resolveCloudAccess(entry);
  if (!provider || !reqCtx) throw createCloudError('AUTH_REQUIRED', 'Original account required');
  const status = await provider.getSwitchStatus(reqCtx, entry.opId).catch(() => {
    throw createCloudError('CLOUD_UNREACHABLE_FAIL_CLOSED', 'Cannot confirm the active cloud copy');
  });
  if (status.opId !== entry.opId || status.status !== 'COMMITTED' ||
      (status.serverEpoch != null && status.serverEpoch !== entry.nextServerEpoch)) {
    throw createCloudError('STALE_LEASE_EPOCH', 'Cloud ownership changed');
  }
  if (entry.cloudRequested) checkCommit(entry, status);
  // A scoped switch always exports a fresh, server-fenced copy. Legacy servers
  // can authorize the original frozen copy explicitly at the same epoch.
  const reuse = !entry.cloudRequested && !entry.activationConfirmed &&
    classifyCloudActivationForReturn(status, entry.entityKind) === 'never-activated' &&
    status.serverEpoch === entry.nextServerEpoch;
  if (!reuse && !provider.exportSession && !ctx.exportFromCloud) {
    throw createCloudError('CLOUD_EXPORT_REQUIRED_UNAVAILABLE', 'The current cloud version must be exported');
  }
  const snapshot = reuse ? readAndVerifyFrozenSnapshot(entry) : undefined;
  const opId = 'return-' + crypto.randomUUID();
  return { opId, snapshot, sourceMode: reuse ? 'reused-verified-frozen-snapshot' : 'exported-from-active-cloud' };
}

/**
 * Recovery Path ③ (`forceTakeoverFork`, R2-B4):
 * Creates a brand-new `newEntityId` with `forkedFrom`, leaves original `entityId`
 * strictly as `REMOTE_OWNED` under the direction-appropriate remote owner, sets
 * `automationsPaused: true` on bot forks, and records the v2 write watermark!
 * @param {RecoveryContext} ctx
 * @param {WalEntry} entry
 * @param {{ newEntityId?: string, displayName?: string }} [opts]
 */
async function recoverForceTakeoverFork(ctx, entry, opts = {}) {
  if (isTerminalWalState(entry.state) || !isCommittedWalState(entry.state)) {
    throw createCloudError('RECOVERY_INVALID_STATE', `forceTakeoverFork is not valid in state ${entry.state}`);
  }

  /** @type {Record<string, unknown> | null} */
  let verifiedSnapshot = null;
  if (entry.frozenSnapshotPath && entry.frozenSnapshotDigest) {
    verifiedSnapshot = readAndVerifyFrozenSnapshot(entry);
  }

  const newEntityId = entry.forkedEntityId || ((typeof opts.newEntityId === 'string' && opts.newEntityId.trim())
    ? opts.newEntityId.trim()
    : `${entry.entityId}-fork-${crypto.randomBytes(4).toString('hex')}`);
  if (newEntityId === entry.entityId) {
    throw createCloudError('FORK_ENTITY_ID_COLLISION', 'Force-takeover fork MUST use a brand-new entityId');
  }

  // Direction-aware remote owner: for cloud-to-local, the remote owner is srcTarget!
  const remoteTarget = entry.direction === 'cloud-to-local' ? entry.srcTarget : entry.dstTarget;
  if (entry.state === WAL_STATES.CONFIRMING || (entry.cloudRequested && (!entry.v1Receipt || entry.direction === 'cloud-to-local'))) {
    throw createCloudError('COMMIT_UNVERIFIED', 'Resolve destination ownership before forking');
  }
  ctx.wal.transition(entry.opId, { forkedEntityId: newEntityId });
  assertAccepted(await ctx.daemonBridge.commitPlacement({
    opId: entry.opId,
    entityId: entry.entityId,
    entityKind: entry.entityKind,
    state: 'REMOTE_OWNED',
    localGen: entry.nextLocalGen ?? (entry.localGen + 1),
    serverEpoch: entry.nextServerEpoch ?? entry.serverEpoch,
    ownerNodeId: remoteTarget.nodeId,
    targetKey: remoteTarget.targetKey,
    frozenSnapshotDigest: entry.frozenSnapshotDigest,
    v1Receipt: entry.v1Receipt,
  }), 'original placement');

  const automationsPaused = entry.entityKind === 'bot';
  const forkedFrom = {
    entityId: entry.entityId,
    opId: entry.opId,
    atGen: entry.localGen,
  };

  const forkRes = await ctx.daemonBridge.forkEntity({
    opId: `fork-${entry.opId}`,
    sourceEntityId: entry.entityId,
    entityKind: entry.entityKind,
    newEntityId,
    forkedFrom,
    automationsPaused,
    ...(opts.displayName ? { displayName: opts.displayName } : {}),
    snapshotDigest: entry.frozenSnapshotDigest,
    snapshot: verifiedSnapshot,
  });

  assertAccepted(forkRes, 'fork');
  await ctx.settleCreditHoldIfHeld(entry);
  if (entry.shadowWorktreePath) {
    rollbackWorktree({
      repoDir: entry.shadowRepoPath,
      worktreePath: entry.shadowWorktreePath,
      branchName: entry.shadowBranchName,
    });
  }

  const updated = ctx.wal.transition(entry.opId, {
    state: WAL_STATES.FORKED,
    forkedEntityId: newEntityId,
    activeNonce: null,
    activeNonceStage: null,
    lastErrorCode: null,
    lastErrorMessage: null,
  });
  ctx.onV2Mutation?.();
  ctx.emitUpdate(updated);

  return {
    ok: true,
    action: 'forceTakeoverFork',
    originalEntityId: entry.entityId,
    originalState: 'REMOTE_OWNED',
    originalRemoteOwnerNodeId: remoteTarget.nodeId,
    newEntityId,
    forkedFrom,
    automationsPaused,
    daemonResult: forkRes,
    entry: updated,
  };
}

module.exports = {
  reconcileAmbiguousV1Entry,
  reconcilePendingTransfers,
  recoverRetryActivation,
  planReturnToLocal,
  recoverForceTakeoverFork,
};
