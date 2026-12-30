'use strict';

const { createCloudError, errorCodeOf } = require('../../crypto-envelope');
const { isV1ActivationReady } = require('../../../shared/env-contract/target-ref');
const { buildV1AuthorityReceipt } = require('./handoff-cert');
const { WAL_STATES } = require('./wal-journal');
const { assertAccepted, releaseDaemonLease, requireCloud } = require('./transfer-effects');

/**
 * @typedef {import('./wal-journal').WalEntry} WalEntry
 * @typedef {import('./transfer-paths').TransferPathContext} Context
 */

/** @param {WalEntry} entry @param {Record<string, unknown>} result */
function checkCommit(entry, result) {
  const target = entry.direction === 'cloud-to-local' ? entry.srcTarget : entry.dstTarget;
  const digest = result.rootDigest ?? entry.rootDigest;
  const epoch = result.serverEpoch;
  const wrongScope = result.spaceId && target.spaceId !== result.spaceId;
  if (result.ok === false || result.opId !== entry.opId || result.status !== 'COMMITTED' || wrongScope ||
      typeof digest !== 'string' || !/^[0-9a-f]{64}$/.test(digest) ||
      (entry.rootDigest && digest !== entry.rootDigest) ||
      typeof epoch !== 'number' || !Number.isSafeInteger(epoch) || epoch < 1 ||
      (entry.nextServerEpoch != null && epoch !== entry.nextServerEpoch)) {
    throw createCloudError('COMMIT_UNVERIFIED', 'Server has not confirmed the requested switch');
  }
  if (entry.cloudRequested) verifyDestination(entry, result, target.spaceId, digest, epoch);
  return { target, digest, epoch };
}

/**
 * @param {WalEntry} entry @param {Record<string, unknown>} result
 * @param {string | null | undefined} spaceId @param {string} digest @param {number} epoch
 */
function verifyDestination(entry, result, spaceId, digest, epoch) {
  const materialized = /** @type {{rawSessionId?: string, verified?: boolean, rootDigest?: string}} */ (result.verifiedReceipt);
  if (result.spaceId !== spaceId || result.rootDigest !== digest ||
      result.resourceId !== (entry.logicalEntityId ?? entry.entityId) ||
      result.resourceKind !== entry.entityKind || result.sourceEpoch !== entry.serverEpoch ||
      epoch <= (entry.serverEpoch ?? 0) || materialized?.verified !== true ||
      materialized.rawSessionId !== entry.targetNativeSessionId || materialized.rootDigest !== digest) {
    throw createCloudError('SWITCH_SCOPE_MISMATCH', 'Server receipt does not identify the staged destination');
  }
}

/** @param {Context} ctx @param {WalEntry} entry @param {Record<string, unknown>} result */
function recordCommit(ctx, entry, result) {
  const { target, digest, epoch } = checkCommit(entry, result);
  const receipt = buildV1AuthorityReceipt({
    origin: target.origin, spaceId: target.spaceId, opId: entry.opId, terminalState: 'COMMITTED',
    serverEpoch: epoch, rootDigest: digest, receivedAtMs: ctx.nowFn?.() ?? Date.now(),
  });
  const updated = ctx.wal.transition(entry.opId, {
    state: WAL_STATES.COMMITTED, rootDigest: digest, nextServerEpoch: epoch,
    activeNonce: null, activeNonceStage: null, v1Receipt: { ...receipt, activation: result.activation },
  });
  ctx.emitUpdate(updated);
  return updated;
}

/** @param {Context} ctx @param {WalEntry} entry */
async function persistPlacement(ctx, entry) {
  if (entry.placementConfirmed) return entry;
  const handoff = entry.protocolMode === 'v2';
  const local = entry.direction === 'cloud-to-local';
  const receipt = entry.v1Receipt;
  if (handoff ? !entry.handoffCert : !receipt || receipt.opId !== entry.opId ||
      receipt.terminalState !== 'COMMITTED' || receipt.rootDigest !== entry.rootDigest ||
      receipt.serverEpoch !== entry.nextServerEpoch) {
    throw createCloudError('COMMIT_UNVERIFIED', 'Cannot change placement without a durable receipt');
  }
  const placement = await ctx.daemonBridge.commitPlacement({
    opId: entry.opId, entityId: entry.entityId, entityKind: entry.entityKind,
    state: handoff ? 'HANDED_OFF' : local ? 'ACTIVE' : 'REMOTE_OWNED',
    localGen: entry.nextLocalGen ?? entry.localGen + 1,
    serverEpoch: entry.nextServerEpoch, ownerNodeId: entry.dstTarget.nodeId, targetKey: entry.dstTarget.targetKey,
    handoffCert: entry.handoffCert, v1Receipt: entry.v1Receipt, localShadowActivate: local,
    rawSessionId: entry.targetNativeSessionId, frozenSnapshotDigest: entry.frozenSnapshotDigest,
  });
  assertAccepted(placement, 'placement');
  if (placement.activated === false || (entry.cloudRequested && local &&
      (placement.activated !== true || placement.rawSessionId !== entry.targetNativeSessionId))) {
    throw createCloudError('LOCAL_ACTIVATION_UNVERIFIED', 'The local shadow has not been activated');
  }
  const next = ctx.wal.transition(entry.opId, {
    state: handoff ? WAL_STATES.HANDED_OFF : WAL_STATES.ACTIVATING,
    placementConfirmed: true,
  });
  ctx.emitUpdate(next);
  return next;
}

/** @param {Context} ctx @param {WalEntry} entry @param {boolean} [boot] */
async function verifyActivation(ctx, entry, boot = false) {
  if (entry.protocolMode === 'v2') {
    if (!ctx.activateV2Destination || !entry.handoffCert) {
      throw createCloudError('ACTIVATION_UNAVAILABLE', 'Missing handoff activation adapter');
    }
    const result = await ctx.activateV2Destination(entry, entry.handoffCert);
    assertAccepted(result, 'activation');
    if (result.activated !== true) throw createCloudError('ACTIVATION_UNVERIFIED', 'Missing destination activation');
  } else {
    const activation = /** @type {{status?:string,botStateStatus?:string}|undefined} */ (entry.v1Receipt?.activation);
    if (entry.direction === 'cloud-to-local') {
      if (!isV1ActivationReady(activation, entry.direction, entry.entityKind, entry.placementConfirmed === true)) {
        throw createCloudError('LOCAL_ACTIVATION_UNVERIFIED', 'Missing local activation');
      }
    } else if (entry.direction === 'local-to-cloud' && !isV1ActivationReady(activation, entry.direction, entry.entityKind, false)) {
      if (boot) return null;
      const { provider, reqCtx } = await requireCloud(ctx, entry);
      const result = await ctx.waitV1Activation(entry, provider, reqCtx, activation);
      if (!result.ready) throw createCloudError('V1_ACTIVATION_TIMEOUT', 'Cloud activation is pending');
    }
  }
  return ctx.wal.transition(entry.opId, { activationConfirmed: true });
}

/**
 * Shared by the original request, restart and explicit retry. No renderer
 * deadline is started at boot before its window is listening. During boot
 * replay (`boot: true`), pending v1 cloud activation is deferred without waking
 * the cloud runtime while preserving the WAL ownership lock.
 * @param {Context} ctx @param {WalEntry} entry @param {boolean} [boot]
 */
async function finishCommit(ctx, entry, boot = false) {
  let current = entry;
  try {
    current = await persistPlacement(ctx, current);
    if (!current.activationConfirmed) {
      const verified = await verifyActivation(ctx, current, boot);
      if (!verified) {
        const deferred = ctx.wal.transition(current.opId, {
          state: WAL_STATES.CONFIRMING,
          activeNonce: null,
          activeNonceStage: null,
          lastErrorCode: 'ACTIVATION_DEFERRED_ON_BOOT',
          lastErrorMessage: 'Cloud activation deferred until interactive user trigger',
        });
        ctx.emitUpdate(deferred, { deferred: true });
        return {
          ok: false,
          state: deferred.state,
          code: 'ACTIVATION_DEFERRED_ON_BOOT',
          entry: deferred,
          destinationVerified: false,
          deferred: true,
        };
      }
      current = verified;
    }
    const probe = await ctx.probeDestinationDataPlane(current);
    if (probe.ok !== true) throw createCloudError(probe.reasonCode || 'DATA_PLANE_PROBE_FAILED', 'Destination unavailable');
    await releaseDaemonLease(ctx, current, false);
    // A verified placement can release the admission hold even if the
    // tab closes. A successful reverse placement also resolves the hold
    // of its outbound transfer, which may never have finished activating.
    await ctx.settleCreditHoldIfHeld(current);
    const outbound = current.reverseOf && ctx.wal.getEntry(current.reverseOf);
    if (outbound && outbound.reverseOpId === current.opId) await ctx.settleCreditHoldIfHeld(outbound);
    if (boot) {
      const pending = ctx.wal.transition(current.opId, {
        state: WAL_STATES.COMMITTED_PENDING_HYDRATION, activeNonce: null, activeNonceStage: null,
      });
      ctx.emitUpdate(pending);
      return { ok: false, state: pending.state, entry: pending, destinationVerified: false };
    }
    if (entry.protocolMode === 'v1' || entry.state !== WAL_STATES.COMMITTING) {
      return await ctx.runPostCommitHydration(current);
    }
    const completed = ctx.wal.transition(current.opId, {
      state: WAL_STATES.COMPLETED, activeNonce: null, activeNonceStage: null, lastErrorCode: null, lastErrorMessage: null,
    });
    ctx.onV2Mutation?.();
    ctx.emitUpdate(completed, { destinationVerified: true });
    return { ok: true, state: completed.state, entry: completed, destinationVerified: true };
  } catch (error) {
    const code = errorCodeOf(error) || 'DESTINATION_ACTIVATION_FAILED';
    const message = error instanceof Error ? error.message : String(error);
    const failed = ctx.wal.transition(entry.opId, {
      state: entry.protocolMode === 'v2' ? WAL_STATES.CONFIRMING : WAL_STATES.COMMITTED_UNHEALTHY,
      activeNonce: null, activeNonceStage: null, lastErrorCode: code, lastErrorMessage: message,
    });
    ctx.emitUpdate(failed);
    return { ok: false, state: failed.state, code, message, entry: failed, destinationVerified: false };
  }
}

module.exports = { finishCommit, recordCommit, checkCommit };
