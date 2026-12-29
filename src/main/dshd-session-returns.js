'use strict';

const { passSecretToChild } = require('../shared/secret');
const { WAL_STATES } = require('./cloud-v2/transfer/wal-journal');

/**
 * Advertise only confirmed replacements of sessions from this computer.
 * A phone may reconnect after several round trips or a Desktop restart.
 * The paired daemon needs only the two local ids, never cloud credentials,
 * project paths or the contents of the transfer journal.
 * @param {Pick<ReturnType<typeof import('./cloud-v2').createCloudV2Foundation>, 'wal' | 'transferEngine'>} foundation
 * @param {import('./dshd-remote').DshdRemote} remote
 */
function connectSessionReturns({ wal, transferEngine }, remote) {
  /** @param {import('./cloud-v2/transfer/wal-journal').WalEntry} entry */
  function publish(entry) {
    const child = remote.daemon?.child;
    if (!child?.stdin || child.killed || entry.direction !== 'cloud-to-local' || entry.entityKind !== 'session' ||
        !entry.cloudRequested || !entry.placementConfirmed || !entry.activationConfirmed ||
        entry.state !== WAL_STATES.COMPLETED) return;
    const from = entry.resumesLocalSessionId;
    const to = entry.targetNativeSessionId;
    if (from && to && from !== to) passSecretToChild(child, 'session-return', JSON.stringify([from, to]));
  }
  function replay() {
    if (remote.daemon) for (const entry of wal.listEntries()) publish(entry);
  }
  const unsubscribe = transferEngine.subscribeStateChanged(publish);
  remote.on('harness-bound', replay);
  replay();
  return () => {
    unsubscribe();
    remote.off('harness-bound', replay);
  };
}

module.exports = { connectSessionReturns };
