'use strict';

const { WAL_STATES } = require('./wal-journal');

/**
 * A cloud session has a new native id. Correlate it to one local export using
 * the desktop's journal only. A cloud path, title or slug cannot select a
 * directory on this computer.
 * @param {import('./transfer-paths').TransferPathContext['wal']} wal
 * @param {import('./wal-journal').WalEntry} entry
 */
function returningWorkspace(wal, entry) {
  if (entry.direction !== 'cloud-to-local' || entry.entityKind !== 'session' ||
      !entry.sourceNativeSessionId || !entry.cloudRequested) return undefined;
  const source = entry.srcTarget;
  const matches = wal.listEntries().filter((outbound) =>
    outbound.direction === 'local-to-cloud' && outbound.entityKind === 'session' &&
    (outbound.state === WAL_STATES.COMPLETED || outbound.opId === entry.reverseOf) &&
    outbound.placementConfirmed && outbound.targetNativeSessionId === entry.sourceNativeSessionId &&
    outbound.srcTarget.nodeId === entry.dstTarget.nodeId &&
    outbound.dstTarget.targetKey === source.targetKey && outbound.dstTarget.origin === source.origin &&
    outbound.dstTarget.userId === source.userId && outbound.dstTarget.tenantId === source.tenantId &&
    outbound.dstTarget.spaceId === source.spaceId);
  const [prior] = matches;
  if (matches.length !== 1 || !prior.frozenSnapshotDigest) return undefined;
  return { opId: prior.opId, entityId: prior.entityId, snapshotDigest: prior.frozenSnapshotDigest };
}

module.exports = { returningWorkspace };
