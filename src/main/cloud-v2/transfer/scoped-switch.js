'use strict';

const { z } = require('zod');
const { computeClientSessionKey } = require('../../../shared/env-contract/target-ref');
const { createCloudError } = require('../../crypto-envelope');
const { waitForCloudReadiness } = require('../gateway/runtime-readiness');
const { WAL_STATES } = require('./wal-journal');
const { requireCloud } = require('./transfer-effects');
const { packSession, unpackSession } = require('./portable-session');
const { verify } = require('./portable-workspace');

/**
 * @typedef {import('./wal-journal').WalEntry} WalEntry
 * @typedef {import('./transfer-paths').TransferPathContext} Context
 * @typedef {ReturnType<typeof packSession>} Package
 */

const Allocated = z.object({ rawSessionId: z.string().regex(/^[A-Za-z0-9_-]{1,128}$/) });
const Receipt = z.object({
  ok: z.literal(true), verified: z.literal(true), operationId: z.string(), rootDigest: z.string(),
  rawSessionId: z.string(), cwd: z.string().min(1), targetMode: z.string(), targetInstanceId: z.string().min(1),
  eventCount: z.number().int().positive(), attachmentCount: z.number().int().nonnegative(),
  workspaceSynced: z.boolean().optional(), workspaceDigest: z.string().optional(),
  workspaceFileCount: z.number().int().optional(), staged: z.boolean().optional(),
});

/** @param {WalEntry} entry @param {Record<string, unknown>} result @param {string} state */
function checkStep(entry, result, state) {
  if (result.opId !== entry.opId || result.status !== state || result.ok === false ||
      (entry.rootDigest && result.rootDigest !== entry.rootDigest) ||
      (entry.targetNativeSessionId && Allocated.parse(result.preallocatedTargetIds).rawSessionId !== entry.targetNativeSessionId)) {
    throw createCloudError('SWITCH_STAGE_UNVERIFIED', 'Invalid switch reply for ' + state);
  }
}

/** @param {Context} ctx @param {WalEntry} entry */
async function ensureDestination(ctx, entry) {
  const cloudOrPromise = requireCloud(ctx, entry);
  const { provider, reqCtx } = 'then' in cloudOrPromise ? await cloudOrPromise : cloudOrPromise;
  if (!provider.sealSwitch || !provider.abortSwitch || !provider.getSessionReady || !provider.exportSession) {
    throw createCloudError('CAPABILITY_UNAVAILABLE', 'Incomplete scoped switch transport');
  }
  const spaceId = entry.dstTarget.spaceId;
  const signal = ctx.signal && reqCtx.signal
    ? AbortSignal.any([ctx.signal, reqCtx.signal])
    : ctx.signal ?? reqCtx.signal;
  const request = { ...reqCtx, signal };
  const probe = await waitForCloudReadiness({
    signal,
    probe: () => provider.probeSpace(request, spaceId),
    wake: () => provider.ensureRuntimeAwake(request, spaceId),
  });
  const flags = /** @type {Record<string, unknown>} */ (probe.capabilities);
  if (probe.state !== 'ready' || probe.compatible !== true || probe.modelCatalogReady !== true ||
      flags?.executionSwitches !== true || !flags.stagedRead || (entry.entityKind === 'bot' && !flags.bots)) {
    throw createCloudError(String(probe.reasonCode || 'CAPABILITY_UNAVAILABLE'), 'Cloud destination is not ready');
  }
  return probe;
}

/**
 * The server allocates a new native session id on both legs. The original
 * native id remains a fenced history entry. Never overwrite that log in place.
 * @param {Context} ctx @param {WalEntry} entry @param {Package} [packed]
 */
async function requestSwitch(ctx, entry, packed) {
  const { provider, reqCtx } = await requireCloud(ctx, entry);
  ctx.signal?.throwIfAborted();
  if (!provider.createSwitch) return entry;
  const returning = entry.direction === 'cloud-to-local';
  const local = returning ? entry.dstTarget : entry.srcTarget;
  const localHost = { kind: 'local', hostId: local.nodeId, instanceId: local.nodeId };
  const cloudHost = { kind: 'cloud-sandbox', spaceId: reqCtx.spaceId };
  const resourceId = entry.logicalEntityId ?? entry.entityId;
  ctx.wal.transition(entry.opId, { cloudRequested: true });
  const result = await provider.createSwitch(reqCtx, {
    operationId: entry.opId, transferProtocol: 'wisle-portable/1', resourceKind: entry.entityKind, resourceId,
    sourceHost: returning ? cloudHost : localHost, targetHost: returning ? localHost : cloudHost,
    ...(entry.serverEpoch ? { sourceEpoch: entry.serverEpoch } : {}),
    ...(packed?.teammate ? { preallocatedTargetIds: { botFolder: packed.teammate.folder } } : {}),
  });
  checkStep(entry, result, 'REQUESTED');
  verify(result.spaceId === reqCtx.spaceId && result.resourceKind === entry.entityKind &&
    result.resourceId === resourceId, 'Unexpected switch resource');
  const targetId = Allocated.parse(result.preallocatedTargetIds).rawSessionId;
  return ctx.wal.transition(entry.opId, {
    targetNativeSessionId: targetId, serverEpoch: z.number().int().positive().parse(result.sourceEpoch),
    targetClientSessionKey: returning ? targetId : computeClientSessionKey(entry.dstTarget.targetKey, targetId),
  });
}

/** @param {Context} ctx @param {WalEntry} entry @param {Package} packed */
async function stageRemote(ctx, entry, packed) {
  const { provider, reqCtx } = await requireCloud(ctx, entry);
  const { opId } = entry;
  const { bundle, throughSeq, rootDigest, rootManifest, workspaceSnapshot, teammate, selection } = packed;
  const current = ctx.wal.transition(opId, {
    state: WAL_STATES.TRANSFERRING, rootDigest, targetThroughSeq: throughSeq,
    targetModel: selection, shadowRequested: true,
  });
  ctx.emitUpdate(current);
  const sealed = await provider.sealSwitch(reqCtx, opId, { rootDigest, rootManifest, tailSeq: throughSeq });
  checkStep(current, sealed, 'SEALED');
  ctx.signal?.throwIfAborted();
  const prepared = await provider.prepareSwitch(reqCtx, {
    opId, rootDigest, bundle, workspaceSnapshot, staging: true, materializeOnSandbox: true,
    ...(teammate ? { rootManifest: { ...rootManifest, whaleDomain: teammate } } : {}),
    sessionMetadata: {
      title: bundle.manifest.title, logicalChatId: entry.logicalEntityId ?? entry.entityId,
      botId: teammate?.botId, botFolder: teammate?.folder, botName: teammate?.name,
    },
  });
  checkStep(current, prepared, 'PREPARED');
  const receipt = Receipt.parse(prepared.verifiedReceipt);
  verify(receipt.operationId === opId && receipt.staged && receipt.rootDigest === rootDigest &&
    receipt.rawSessionId === current.targetNativeSessionId && receipt.targetMode === 'cloud-sandbox' &&
    receipt.eventCount === throughSeq + 1 && receipt.attachmentCount === bundle.manifest.attachments.length,
  'Staged content did not match the exported log');
  if (workspaceSnapshot) {
    verify(receipt.workspaceSynced && receipt.workspaceDigest === workspaceSnapshot.workspaceDigest &&
      receipt.workspaceFileCount === workspaceSnapshot.fileCount, 'Workspace was not staged completely');
  }
  const staged = ctx.wal.transition(opId, {
    state: WAL_STATES.STAGED,
    ...(workspaceSnapshot ? {
      verifiedCloudCwdKey: computeClientSessionKey(entry.dstTarget.targetKey, 'cwd:' + receipt.cwd),
    } : {}),
  });
  ctx.emitUpdate(staged);
  await verifyRemoteSession(ctx, staged, true);
  return ctx.wal.transition(opId, { state: WAL_STATES.VERIFIED });
}

/** @param {Context} ctx @param {WalEntry} entry @param {boolean} stagedRead */
async function verifyRemoteSession(ctx, entry, stagedRead) {
  const { provider, reqCtx } = await requireCloud(ctx, entry);
  const id = entry.targetNativeSessionId;
  if (!id || !provider.getSessionReady) throw createCloudError('SESSION_NOT_READY', 'Missing target session');
  const result = await provider.getSessionReady(reqCtx, id, { stagedRead, operationId: entry.opId });
  const selected = /** @type {{provider?: string, model?: string}} */ (result.modelSelection);
  verify(result.ready === true && result.state === 'ready' && result.rootDigest === entry.rootDigest &&
    result.appliedSeq === entry.targetThroughSeq && result.botStateReady === true &&
    selected?.provider === entry.targetModel?.provider && selected?.model === entry.targetModel?.model,
  'Destination log or selected model does not match');
  return { ok: true };
}

/** @param {{activeRawSessionId?:unknown} | null | undefined} bot */
function activeBotSession(bot) {
  if (typeof bot?.activeRawSessionId !== 'string' || !bot.activeRawSessionId) {
    throw createCloudError('BOT_SESSION_MISSING', 'No active chat for this teammate');
  }
  return bot.activeRawSessionId;
}

/**
 * @param {Awaited<ReturnType<typeof requireCloud>>} connection
 * @param {WalEntry} entry
 * @param {string} sessionId
 */
async function exportFrozenSession({ provider, reqCtx }, entry, sessionId) {
  const request = {
    sessionId, freezeOperationId: entry.opId, includeWorkspace: true,
    switchOperationId: entry.cloudRequested ? entry.opId : undefined,
  };
  if (entry.coldExport) {
    const cold = await provider.requestColdExport(reqCtx, entry.srcTarget.spaceId, request);
    verify(cold.wakeAvoided === true && cold.billedMilliCredits === 0 && cold.bundle, 'No verified zero-credit snapshot');
    return cold.bundle;
  }
  if (!provider.exportSession) throw createCloudError('EXPORT_UNAVAILABLE', 'Missing remote export transport');
  return provider.exportSession(reqCtx, sessionId, request);
}

/** @param {Context} ctx @param {WalEntry} entry */
async function loadRemote(ctx, entry) {
  const { provider, reqCtx } = await requireCloud(ctx, entry);
  const { spaceId } = entry.srcTarget;
  const sessionId = entry.entityKind === 'bot'
    ? activeBotSession(await provider.getBotPlacement?.(reqCtx, entry.entityId))
    : entry.sourceNativeSessionId || entry.entityId;
  ctx.signal?.throwIfAborted();
  const current = ctx.wal.transition(entry.opId, {
    sourceNativeSessionId: sessionId, freezeRequested: true, state: WAL_STATES.FREEZING,
  });
  ctx.emitUpdate(current);
  const wire = await exportFrozenSession({ provider, reqCtx }, entry, sessionId);
  const exported = unpackSession(wire, { spaceId, sessionId, scoped: entry.cloudRequested });
  if (entry.cloudRequested) {
    verify(exported.frozen && exported.freezeOperationId === current.opId, 'Cloud source has not been fenced');
  }
  if (entry.entityKind === 'bot') {
    verify(exported.snapshot.teammate?.botId === entry.entityId && Array.isArray(exported.snapshot.teammate?.files),
      'Cloud did not supply a complete teammate snapshot');
  }
  const frozen = ctx.wal.transition(entry.opId, {
    rootDigest: exported.rootDigest, targetThroughSeq: exported.throughSeq, targetModel: exported.selection ?? undefined,
    state: WAL_STATES.FROZEN,
  });
  if (entry.cloudRequested) {
    ctx.signal?.throwIfAborted();
    const sealed = await provider.sealSwitch(reqCtx, entry.opId, {
      rootDigest: exported.rootDigest, tailSeq: exported.throughSeq,
      watermarks: { sourceSessionId: sessionId, frozen: true, coldExport: entry.coldExport === true },
    });
    checkStep(frozen, sealed, 'SEALED');
  }
  return {
    importedSnapshot: exported.snapshot, rootDigest: exported.rootDigest,
    workspaceEntries: exported.workspaceEntries || [], throughSeq: exported.throughSeq, baseCommit: null,
    workspaceDigest: z.object({ workspaceDigest: z.string() }).safeParse(
      /** @type {Record<string,unknown>} */ (wire).workspaceSnapshot,
    ).data?.workspaceDigest,
  };
}

/** @param {Context} ctx @param {WalEntry} entry @param {Record<string,unknown>} shadow */
async function prepareReturn(ctx, entry, shadow) {
  const { provider, reqCtx } = await requireCloud(ctx, entry);
  const receipt = Receipt.parse(shadow);
  verify(receipt.operationId === entry.opId && receipt.rootDigest === entry.rootDigest &&
    receipt.rawSessionId === entry.targetNativeSessionId && receipt.targetMode === 'local' &&
    receipt.targetInstanceId === entry.dstTarget.nodeId && receipt.eventCount === (entry.targetThroughSeq ?? -1) + 1,
  'Local daemon did not verify the requested shadow');
  const prepared = await provider.prepareSwitch(reqCtx, {
    opId: entry.opId, rootDigest: entry.rootDigest, verifiedReceipt: receipt,
  });
  checkStep(entry, prepared, 'PREPARED');
}

module.exports = { ensureDestination, requestSwitch, stageRemote, verifyRemoteSession, loadRemote, prepareReturn };
