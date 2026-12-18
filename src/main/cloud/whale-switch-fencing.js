'use strict';

/**
 * Synchronizes local `bots.db` placement fences (`bot_placement_fences`) with
 * `ExecutionSwitchEngine` terminal outcomes (commit / abort) via `whaleCodec`.
 */

/** @param {Record<string, any> | null | undefined} target */
function hostMetaOf(target) {
  const kind = typeof target?.kind === 'string' && target.kind.trim() ? target.kind.trim() : null;
  const hostId = typeof target?.hostId === 'string' && target.hostId.trim() ? target.hostId.trim() : null;
  const instanceId = typeof target?.instanceId === 'string' && target.instanceId.trim() ? target.instanceId.trim() : null;
  return { kind, hostId, instanceId };
}

/**
 * Retire local `bots.db` placement fence after `local-to-cloud` switch commit.
 * @param {any} whaleCodec
 * @param {Record<string, any>} localRecord
 * @param {string} dshHome
 * @param {number} nextEpoch
 * @param {(line: string) => void} [log]
 */
async function syncBotFenceOnLocalToCloudCommit(whaleCodec, localRecord, dshHome, nextEpoch, log) {
  if (localRecord?.resourceKind !== 'bot' || typeof whaleCodec?.retireBotAfterSwitch !== 'function') return null;
  const target = hostMetaOf(localRecord.targetHost);
  try {
    return await whaleCodec.retireBotAfterSwitch({
      dshHome,
      botId: localRecord.resourceId,
      operationId: localRecord.operationId,
      nextEpoch,
      activeHostKind: target.kind || 'cloud',
      activeHostId: target.hostId || localRecord.spaceId || 'cloud',
      targetInstanceId: target.instanceId || null,
    });
  } catch (err) {
    log?.(`switch ${localRecord.operationId} bot retire fence warning: ${err instanceof Error ? err.message : String(err)}`);
    return null;
  }
}

/**
 * Activate local `bots.db` placement fence after `cloud-to-local` switch commit.
 * @param {any} whaleCodec
 * @param {Record<string, any>} localRecord
 * @param {string} dshHome
 * @param {number} leaseEpoch
 * @param {string | null} rootDigest
 */
async function syncBotFenceOnCloudToLocalCommit(whaleCodec, localRecord, dshHome, leaseEpoch, rootDigest) {
  if (localRecord?.resourceKind !== 'bot' || typeof whaleCodec?.activateBotPlacement !== 'function') return null;
  const target = hostMetaOf(localRecord.targetHost);
  return await whaleCodec.activateBotPlacement({
    dshHome,
    botId: localRecord.resourceId,
    operationId: localRecord.operationId,
    leaseEpoch,
    rootDigest: rootDigest || null,
    activeHostKind: 'local',
    activeHostId: target.hostId || 'local',
    targetInstanceId: target.instanceId || 'local-desktop',
  });
}

/**
 * Unfreeze local `bots.db` placement fence ONLY after confirmed control-plane `ABORTED`.
 * @param {any} whaleCodec
 * @param {Record<string, any>} localRecord
 * @param {string} dshHome
 * @param {(line: string) => void} [log]
 */
async function syncBotFenceOnConfirmedAbort(whaleCodec, localRecord, dshHome, log) {
  if (localRecord?.resourceKind !== 'bot' || localRecord?.direction !== 'local-to-cloud') return null;
  if (typeof whaleCodec?.unfreezeBotIfAborted !== 'function') return null;
  try {
    return await whaleCodec.unfreezeBotIfAborted({
      dshHome,
      botId: localRecord.resourceId,
      operationId: localRecord.operationId,
      sourceEpoch: localRecord.sourceEpoch,
    });
  } catch (err) {
    log?.(`switch ${localRecord.operationId} bot unfreeze fence warning: ${err instanceof Error ? err.message : String(err)}`);
    return null;
  }
}

module.exports = {
  syncBotFenceOnCloudToLocalCommit,
  syncBotFenceOnConfirmedAbort,
  syncBotFenceOnLocalToCloudCommit,
};
