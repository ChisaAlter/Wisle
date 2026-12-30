'use strict';

/**
 * Multi-Target Transactional Transfer Paths:
 * - `executeCloudToCloud` (`cloud <-> cloud`, `wisle-portable/2`, zero-wake cold export on stopped source)
 * - `executeLocalToPeer` & `executePeerToLocal` (vault-backed Ed25519 `HandoffCert` + real `placement-service.js` contracts)
 * - `abortMultiTargetPreCommit` & `recoverMultiTargetEntry` (idempotent replay, zero-wake on boot)
 */

const crypto = require('node:crypto');
const { z } = require('zod');
const { computeClientSessionKey } = require('../../../shared/env-contract/target-ref');
const { constantTimeEqual } = require('../../../shared/secret');
const { createCloudError, errorCodeOf } = require('../../crypto-envelope');
const { WAL_STATES, isCommittedWalState } = require('./wal-journal');
const { buildV1AuthorityReceipt, issueHandoffCert } = require('./handoff-cert');
const { packSession, unpackSession } = require('./portable-session');
const { verify } = require('./portable-workspace');
const { ensureDestinationReadiness } = require('./scoped-switch');
const { assertAccepted, releaseDaemonLease } = require('./transfer-effects');

/**
 * @typedef {import('./wal-journal').WalEntry} WalEntry
 * @typedef {import('./wal-journal').WalTargetSummary} WalTargetSummary
 * @typedef {import('./transfer-paths').TransferPathContext} TransferPathContext
 * @typedef {import('./transfer-engine').StartTransferRequest} StartTransferRequest
 */

const DIGEST_RE = /^[0-9a-f]{64}$/;
const STOPPED_STATES = new Set(['stopped', 'sleeping', 'frozen']);
const AllocatedSchema = z.object({ rawSessionId: z.string().regex(/^[A-Za-z0-9_-]{1,128}$/) });
const PeerExportSchema = z.object({
  ok: z.literal(true), opId: z.string().min(1), localGen: z.number().int().nonnegative(),
  rootDigest: z.string().regex(DIGEST_RE), snapshotDigest: z.string().regex(DIGEST_RE).optional(),
  throughSeq: z.number().int().nonnegative(), eventCount: z.number().int().positive(),
  rawSessionId: z.string().min(1).optional(), snapshot: z.record(z.string(), z.unknown()),
});
const PeerStageReceiptSchema = z.object({
  ok: z.literal(true), opId: z.string().min(1), rootDigest: z.string().regex(DIGEST_RE),
  targetThroughSeq: z.number().int().nonnegative(), eventCount: z.number().int().positive(),
  rawSessionId: z.string().min(1).optional(), staged: z.boolean().optional(),
});
const PeerCommitReceiptSchema = z.object({
  ok: z.literal(true), opId: z.string().min(1), committed: z.literal(true),
  rootDigest: z.string().regex(DIGEST_RE), state: z.string().min(1).optional(),
  localGen: z.number().int().nonnegative().optional(),
});

/** @param {unknown} value @returns {string} */
function canonicalJson(value) {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`;
  if (value && typeof value === 'object') {
    const entries = Object.entries(value).filter(([, v]) => v !== undefined).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
    return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${canonicalJson(v)}`).join(',')}}`;
  }
  return JSON.stringify(value);
}

/** @param {unknown} value @returns {string} */
function canonicalJsonSha256(value) {
  return crypto.createHash('sha256').update(canonicalJson(value), 'utf8').digest('hex');
}

/** @param {unknown} value @returns {string} */
function rawJsonSha256(value) {
  return crypto.createHash('sha256').update(JSON.stringify(value), 'utf8').digest('hex');
}

/** @param {string} prefix @param {string} opId */
function deriveRawSessionId(prefix, opId) {
  return `${prefix}-${crypto.createHash('sha256').update(opId, 'utf8').digest('hex').slice(0, 24)}`;
}

/** @param {WalEntry} entry */
function remotePeerEntityId(entry) {
  return entry.entityKind === 'bot' ? entry.entityId : (entry.sourceNativeSessionId || entry.entityId);
}

/** @param {unknown} val @returns {boolean} */
function isFullVerifiedReceipt(val) {
  if (!val || typeof val !== 'object' || Array.isArray(val)) return false;
  const r = /** @type {Record<string, unknown>} */ (val);
  return r.ok === true && r.verified === true
    && typeof r.operationId === 'string' && r.operationId.length > 0
    && typeof r.rawSessionId === 'string' && r.rawSessionId.length > 0
    && typeof r.targetMode === 'string' && r.targetMode.length > 0
    && typeof r.targetInstanceId === 'string' && r.targetInstanceId.length > 0
    && typeof r.cwd === 'string' && r.cwd.length > 0;
}

/** @param {string} direction */
function isMultiTargetDirection(direction) {
  return direction === 'cloud-to-cloud' || direction === 'local-to-peer' || direction === 'peer-to-local';
}

/** @param {TransferPathContext} ctx @param {WalTargetSummary} target */
async function resolveCloudTarget(ctx, target) {
  const resolved = typeof ctx.resolveCloudForTarget === 'function' ? await ctx.resolveCloudForTarget(target) : null;
  if (!resolved?.provider || !resolved?.reqCtx) throw createCloudError('AUTH_REQUIRED', `Connection unavailable for ${target.displayName}`);
  return { provider: resolved.provider, reqCtx: { ...resolved.reqCtx, spaceId: target.spaceId, signal: ctx.signal ?? resolved.reqCtx.signal } };
}

/** @param {TransferPathContext} ctx @param {WalTargetSummary} target @param {string} method @param {Record<string, unknown>} params */
async function callPeerRpc(ctx, target, method, params) {
  if (typeof ctx.dispatchPeerRpc !== 'function') throw createCloudError('CAPABILITY_UNAVAILABLE', 'Peer RPC transport unavailable');
  const reply = await ctx.dispatchPeerRpc(target, { method, params, signal: ctx.signal });
  if (reply && typeof reply === 'object' && 'result' in reply && Object.keys(reply).length === 1) {
    return /** @type {Record<string, unknown>} */ (reply.result);
  }
  return /** @type {Record<string, unknown>} */ (reply);
}

/** @param {Record<string, unknown>} reply @param {string} opId @param {string} state */
function assertSwitchStep(reply, opId, state) {
  if (!reply || reply.ok === false || reply.opId !== opId || reply.status !== state) {
    throw createCloudError('SWITCH_STAGE_UNVERIFIED', `Invalid switch response for ${state}`);
  }
  return reply;
}

/** @param {WalTargetSummary} src @param {WalTargetSummary} dst */
function hostPair(src, dst) {
  return {
    sourceHost: { kind: 'cloud-sandbox', spaceId: src.spaceId, hostId: src.nodeId },
    targetHost: { kind: 'cloud-sandbox', spaceId: dst.spaceId, hostId: dst.nodeId },
  };
}

/** @param {TransferPathContext} ctx @param {WalEntry} entry @param {string} code @param {string} msg */
function enterConfirming(ctx, entry, code, msg) {
  const waiting = ctx.wal.transition(entry.opId, { state: WAL_STATES.CONFIRMING, activeNonce: null, activeNonceStage: null, lastErrorCode: code, lastErrorMessage: msg });
  ctx.emitUpdate(waiting, { destinationVerified: false });
  return { ok: false, state: waiting.state, code, message: msg, entry: waiting, destinationVerified: false };
}

/** @param {TransferPathContext} ctx @param {WalTargetSummary} peerTarget */
function localPeerNodeId(ctx, peerTarget) {
  return ctx.resolvePeerSignerId?.(peerTarget) || null;
}

/** @param {TransferPathContext} ctx @param {WalEntry} entry @param {{ entityId: string, fromGen: number, toGen: number, srcNodeId: string, dstNodeId: string, rootDigest: string }} fields */
function signPeerCert(ctx, entry, fields) {
  const body = { entityId: fields.entityId, entityKind: entry.entityKind, opId: entry.opId, fromGen: fields.fromGen, toGen: fields.toGen, srcNodeId: fields.srcNodeId, dstNodeId: fields.dstNodeId, rootDigest: fields.rootDigest, prevCertHash: null, issuedAtMs: ctx.nowFn() };
  if (typeof ctx.signHandoffCert === 'function') return ctx.signHandoffCert(entry, body);
  return /** @type {Record<string, unknown>} */ (/** @type {unknown} */ (issueHandoffCert(body, ctx.signingKeys.privateKey)));
}

/** @param {TransferPathContext} ctx @param {WalEntry} entry */
function completeEntry(ctx, entry, extra = {}) {
  const done = ctx.wal.transition(entry.opId, {
    state: WAL_STATES.COMPLETED, releaseConfirmed: true, activeNonce: null, activeNonceStage: null,
    lastErrorCode: null, lastErrorMessage: null, ...extra,
  });
  ctx.onV2Mutation?.();
  ctx.emitUpdate(done, { destinationVerified: true });
  return { ok: true, state: done.state, entry: done, destinationVerified: true };
}

/** @param {any} provider @param {any} reqCtx @param {string} opId @param {string} reason */
async function abortCloudSafe(provider, reqCtx, opId, reason) {
  if (typeof provider.abortSwitch !== 'function') return false;
  try {
    const res = await provider.abortSwitch(reqCtx, opId, { reason });
    return res?.opId === opId && (res.status === 'ABORTED' || res.ok === true);
  } catch (err) {
    return errorCodeOf(err) === 'SWITCH_NOT_FOUND';
  }
}

/** @param {TransferPathContext} ctx @param {WalEntry} entry @param {string} code @param {string} [message] */
async function abortCloudToCloudPreCommit(ctx, entry, code, message) {
  ctx.wal.transition(entry.opId, { state: WAL_STATES.ROLLING_BACK, activeNonce: null, activeNonceStage: null, lastErrorCode: code, lastErrorMessage: message || code });
  const tryAbort = async (/** @type {WalTargetSummary} */ target, /** @type {string} */ opId) => {
    try { const conn = await resolveCloudTarget(ctx, target); return await abortCloudSafe(conn.provider, conn.reqCtx, opId, code); }
    catch { return false; }
  };
  const dstOk = await tryAbort(entry.dstTarget, entry.destinationOpId || `${entry.opId}:dst`);
  const srcOk = await tryAbort(entry.srcTarget, entry.sourceOpId || `${entry.opId}:src`);
  const updated = ctx.wal.transition(entry.opId, { state: dstOk && srcOk ? WAL_STATES.ROLLED_BACK : WAL_STATES.ROLLING_BACK, ...(dstOk && srcOk ? { shadowAborted: true } : {}) });
  ctx.emitUpdate(updated, { destinationVerified: false });
  return updated;
}

/** @param {TransferPathContext} ctx @param {WalEntry} entry @param {string} code @param {string} [message] */
async function abortPeerTransferPreCommit(ctx, entry, code, message) {
  const peer = entry.direction === 'local-to-peer' ? entry.dstTarget : entry.srcTarget;
  const peerEntityId = entry.direction === 'peer-to-local' ? remotePeerEntityId(entry) : entry.entityId;
  ctx.wal.transition(entry.opId, { state: WAL_STATES.ROLLING_BACK, activeNonce: null, activeNonceStage: null, lastErrorCode: code, lastErrorMessage: message || code });
  let peerOk = !entry.shadowRequested && !entry.freezeRequested;
  if (!peerOk) {
    try {
      const res = await callPeerRpc(ctx, peer, 'transfer.abortPortable', { opId: entry.opId, entityId: peerEntityId, entityKind: entry.entityKind, reason: code });
      peerOk = res?.ok === true && (res.aborted === true || res.discarded === true);
    } catch { peerOk = false; }
  }
  let localOk = true;
  if (entry.freezeRequested || entry.shadowRequested) {
    try { await releaseDaemonLease(ctx, entry, true); } catch { localOk = false; }
  }
  const updated = ctx.wal.transition(entry.opId, { state: peerOk && localOk ? WAL_STATES.ROLLED_BACK : WAL_STATES.ROLLING_BACK, ...(peerOk && localOk ? { shadowAborted: true } : {}) });
  ctx.emitUpdate(updated, { destinationVerified: false });
  return updated;
}

/** @param {TransferPathContext} ctx @param {WalEntry} entry @param {string} code @param {string} [message] */
function abortMultiTargetPreCommit(ctx, entry, code, message) {
  return entry.direction === 'cloud-to-cloud'
    ? abortCloudToCloudPreCommit(ctx, entry, code, message)
    : abortPeerTransferPreCommit(ctx, entry, code, message);
}

/** @param {TransferPathContext} ctx @param {WalEntry} entry */
async function runPreCommitHydration(ctx, entry) {
  const awaiting = ctx.wal.transition(entry.opId, { state: WAL_STATES.AWAITING_HYDRATION_PRE_COMMIT });
  const ack = await ctx.awaitRendererResponse(awaiting, 'ui_hydrated', { postCommit: false, timeoutMs: ctx.hydrationTimeoutMs });
  if (ack.hydrated !== true) throw createCloudError(ack.errorCode || 'UI_HYDRATION_FAILED', ack.errorMessage || 'Pre-commit hydration failed');
  ctx.signal?.throwIfAborted();
}

/** @param {any} srcAccess @param {string} spaceId @param {boolean} explicitCold */
async function detectColdSource(srcAccess, spaceId, explicitCold) {
  if (explicitCold || typeof srcAccess.provider.getRuntimeStatus !== 'function') return explicitCold;
  const st = await srcAccess.provider.getRuntimeStatus(srcAccess.reqCtx, spaceId);
  return STOPPED_STATES.has(String(st?.state || ''));
}

/** @param {any} srcAccess @param {WalEntry} entry @param {string} srcOpId @param {string} sessionId @param {boolean} isCold */
async function exportSourceBundle(srcAccess, entry, srcOpId, sessionId, isCold) {
  const req = { sessionId, freezeOperationId: srcOpId, switchOperationId: srcOpId, includeWorkspace: true };
  if (isCold) {
    const cold = await srcAccess.provider.requestColdExport(srcAccess.reqCtx, entry.srcTarget.spaceId, req);
    verify(cold.wakeAvoided === true && cold.billedMilliCredits === 0 && cold.bundle, 'Cold export did not avoid wake');
    return cold.bundle;
  }
  if (!srcAccess.provider.exportSession) throw createCloudError('EXPORT_UNAVAILABLE', 'Source export unavailable');
  return srcAccess.provider.exportSession(srcAccess.reqCtx, sessionId, req);
}

/** @param {TransferPathContext} ctx @param {WalEntry} entry @param {any} srcAccess @param {boolean} explicitCold */
async function freezeAndSealCloudSource(ctx, entry, srcAccess, explicitCold) {
  const srcOpId = entry.sourceOpId || `${entry.opId}:src`;
  const isCold = await detectColdSource(srcAccess, entry.srcTarget.spaceId, explicitCold);
  const sourceSessionId = entry.sourceNativeSessionId || entry.entityId;
  const created = assertSwitchStep(await srcAccess.provider.createSwitch(srcAccess.reqCtx, {
    operationId: srcOpId, transferProtocol: 'wisle-portable/2', resourceKind: entry.entityKind,
    resourceId: entry.logicalEntityId ?? entry.entityId, ...hostPair(entry.srcTarget, entry.dstTarget),
    ...(entry.serverEpoch ? { sourceEpoch: entry.serverEpoch } : {}),
  }), srcOpId, 'REQUESTED');
  const srcEpoch = typeof created.sourceEpoch === 'number' ? created.sourceEpoch : (entry.serverEpoch ?? 1);
  let cur = ctx.wal.transition(entry.opId, {
    state: WAL_STATES.FREEZING, sourceNativeSessionId: sourceSessionId, serverEpoch: srcEpoch,
    coldExport: isCold, freezeRequested: true, cloudRequested: true,
  });
  ctx.emitUpdate(cur);
  const wire = await exportSourceBundle(srcAccess, cur, srcOpId, sourceSessionId, isCold);
  const exported = unpackSession(wire, { spaceId: cur.srcTarget.spaceId, sessionId: sourceSessionId, scoped: false });
  const wireRec = wire && typeof wire === 'object' ? /** @type {Record<string, unknown>} */ (wire) : {};
  const wsDigest = wireRec.workspaceSnapshot && typeof wireRec.workspaceSnapshot === 'object' ? /** @type {Record<string, unknown>} */ (wireRec.workspaceSnapshot).workspaceDigest ?? null : null;
  const botDigest = wireRec.whaleDomain && typeof wireRec.whaleDomain === 'object' ? canonicalJsonSha256(wireRec.whaleDomain) : null;
  const expectedV2Digest = canonicalJsonSha256({ format: 'wisle-portable/2', bundleSha256: wireRec.bundleSha256, workspaceDigest: wsDigest, botDigest });
  verify(wireRec.rootDigest === expectedV2Digest, 'Cloud export wisle-portable/2 rootDigest mismatch');
  verify(exported.frozen && exported.freezeOperationId === srcOpId, 'Cloud source has not been fenced');
  cur = ctx.wal.transition(cur.opId, { state: WAL_STATES.FROZEN, rootDigest: expectedV2Digest, targetThroughSeq: exported.throughSeq, targetModel: exported.selection ?? undefined });
  ctx.emitUpdate(cur);
  assertSwitchStep(await srcAccess.provider.sealSwitch(srcAccess.reqCtx, srcOpId, {
    rootDigest: expectedV2Digest, tailSeq: exported.throughSeq,
    watermarks: { role: 'source', sourceSessionId, frozen: true, coldExport: isCold },
  }), srcOpId, 'SEALED');
  return { cur, exported, wire, srcEpoch };
}

/** @param {any} wire @param {any} exported @param {WalEntry} entry @param {string} dstOpId @param {number} nowMs @param {Record<string, unknown>} dstProbe */
function buildPortableV2Payload(wire, exported, entry, dstOpId, nowMs, dstProbe) {
  const wireRec = wire && typeof wire === 'object' ? /** @type {Record<string, unknown>} */ (wire) : {};
  const srcBundleSha = typeof wireRec.bundleSha256 === 'string' ? wireRec.bundleSha256 : null;
  if (srcBundleSha && wireRec.manifest && typeof wireRec.eventsGzipBase64 === 'string') {
    const ws = wireRec.workspaceSnapshot && typeof wireRec.workspaceSnapshot === 'object' ? /** @type {Record<string, unknown>} */ (wireRec.workspaceSnapshot) : undefined;
    const whale = wireRec.whaleDomain && typeof wireRec.whaleDomain === 'object' ? /** @type {Record<string, unknown>} */ (wireRec.whaleDomain) : undefined;
    const rootManifest = { format: 'wisle-portable/2', bundleSha256: srcBundleSha, workspaceDigest: typeof ws?.workspaceDigest === 'string' ? ws.workspaceDigest : null, botDigest: whale ? canonicalJsonSha256(whale) : null };
    return {
      bundle: { bundleSha256: srcBundleSha, manifest: wireRec.manifest, eventsGzipBase64: wireRec.eventsGzipBase64, blobs: wireRec.blobs && typeof wireRec.blobs === 'object' ? wireRec.blobs : {} },
      workspaceSnapshot: ws, teammate: whale, rootManifest, rootDigest: canonicalJsonSha256(rootManifest),
      throughSeq: exported.throughSeq, selection: exported.selection,
    };
  }
  const modelIds = Array.isArray(dstProbe.modelIds) ? /** @type {readonly string[]} */ (dstProbe.modelIds) : undefined;
  const packed = packSession(exported.snapshot, {
    spaceId: entry.srcTarget.spaceId, opId: dstOpId, nowMs,
    ...(modelIds ? { availableModelIds: modelIds, defaultModelId: typeof dstProbe.defaultModelId === 'string' ? dstProbe.defaultModelId : null } : {}),
  });
  const rootManifest = { ...packed.rootManifest, format: 'wisle-portable/2' };
  return { ...packed, rootManifest, rootDigest: canonicalJsonSha256(rootManifest) };
}

/** @param {TransferPathContext} ctx @param {WalEntry} entry @param {any} dstAccess @param {string} dstOpId @param {string} rawTargetId @param {any} packed */
async function verifyCloudDestinationReady(ctx, entry, dstAccess, dstOpId, rawTargetId, packed) {
  const staged = ctx.wal.transition(entry.opId, {
    state: WAL_STATES.STAGED, targetNativeSessionId: rawTargetId,
    targetClientSessionKey: computeClientSessionKey(entry.dstTarget.targetKey, rawTargetId),
    targetThroughSeq: packed.throughSeq, targetModel: packed.selection ?? undefined, shadowRequested: true,
  });
  ctx.emitUpdate(staged);
  if (!dstAccess.provider.getSessionReady) throw createCloudError('SESSION_NOT_READY', 'Destination stagedRead unavailable');
  const ready = await dstAccess.provider.getSessionReady(dstAccess.reqCtx, rawTargetId, { stagedRead: true, operationId: dstOpId });
  const digestOk = !ready.rootDigest || ready.rootDigest === packed.rootDigest;
  const botOk = entry.entityKind !== 'bot' || ready.botStateReady !== false;
  verify(ready.ready === true && ready.state === 'ready' && ready.appliedSeq === packed.throughSeq && digestOk && botOk, 'Destination not ready');
  const verified = ctx.wal.transition(entry.opId, { state: WAL_STATES.VERIFIED });
  ctx.emitUpdate(verified);
  return verified;
}

/** @param {TransferPathContext} ctx @param {WalEntry} entry @param {any} exported @param {any} wire @param {any} dstAccess @param {Record<string, unknown>} dstProbe */
async function stageCloudDestination(ctx, entry, exported, wire, dstAccess, dstProbe) {
  const dstOpId = entry.destinationOpId || `${entry.opId}:dst`;
  const packed = buildPortableV2Payload(wire, exported, entry, dstOpId, ctx.nowFn(), dstProbe);
  const preallocated = packed.teammate?.folder ? { preallocatedTargetIds: { botFolder: String(packed.teammate.folder) } } : {};
  const created = assertSwitchStep(await dstAccess.provider.createSwitch(dstAccess.reqCtx, {
    operationId: dstOpId, transferProtocol: 'wisle-portable/2', resourceKind: entry.entityKind,
    resourceId: entry.logicalEntityId ?? entry.entityId, ...hostPair(entry.srcTarget, entry.dstTarget),
    ...(entry.serverEpoch ? { sourceEpoch: entry.serverEpoch } : {}),
    ...preallocated,
  }), dstOpId, 'REQUESTED');
  const rawTargetId = AllocatedSchema.parse(created.preallocatedTargetIds).rawSessionId;
  assertSwitchStep(await dstAccess.provider.sealSwitch(dstAccess.reqCtx, dstOpId, {
    rootDigest: packed.rootDigest, rootManifest: packed.rootManifest, tailSeq: packed.throughSeq, watermarks: { role: 'destination' },
  }), dstOpId, 'SEALED');
  ctx.signal?.throwIfAborted();
  const title = /** @type {{ title?: unknown }} */ (packed.bundle.manifest)?.title;
  const prepared = assertSwitchStep(await dstAccess.provider.prepareSwitch(dstAccess.reqCtx, {
    opId: dstOpId, rootDigest: packed.rootDigest, bundle: packed.bundle, workspaceSnapshot: packed.workspaceSnapshot,
    staging: true, materializeOnSandbox: true,
    ...(packed.teammate ? { rootManifest: { ...packed.rootManifest, whaleDomain: packed.teammate } } : {}),
    sessionMetadata: { title: typeof title === 'string' ? title : 'Session', logicalChatId: entry.logicalEntityId ?? entry.entityId, botId: packed.teammate?.botId, botFolder: packed.teammate?.folder, botName: packed.teammate?.name },
  }), dstOpId, 'PREPARED');
  const verified = await verifyCloudDestinationReady(ctx, entry, dstAccess, dstOpId, rawTargetId, packed);
  return { verified, dstDigest: packed.rootDigest, preparedReceipt: prepared.verifiedReceipt };
}

/** @param {TransferPathContext} ctx @param {WalEntry} entry @param {any} srcAccess @param {Record<string, unknown>} dstReceipt */
async function retireCloudSource(ctx, entry, srcAccess, dstReceipt) {
  if (!isFullVerifiedReceipt(dstReceipt)) throw createCloudError('DST_RECEIPT_MISSING', 'Full verified destination receipt is required to retire source');
  const srcOpId = entry.sourceOpId || `${entry.opId}:src`;
  const status = await srcAccess.provider.getSwitchStatus(srcAccess.reqCtx, srcOpId);
  if (status.opId !== srcOpId) throw createCloudError('SWITCH_SCOPE_MISMATCH', 'Source switch opId mismatch');
  if (status.status === 'COMMITTED') return status;
  if (status.status === 'SEALED') {
    assertSwitchStep(await srcAccess.provider.prepareSwitch(srcAccess.reqCtx, { opId: srcOpId, rootDigest: entry.rootDigest, verifiedReceipt: dstReceipt }), srcOpId, 'PREPARED');
  }
  return assertSwitchStep(await srcAccess.provider.commitSwitch(srcAccess.reqCtx, srcOpId, { spaceId: entry.srcTarget.spaceId, rootDigest: entry.rootDigest }), srcOpId, 'COMMITTED');
}

/** @param {TransferPathContext} ctx @param {WalEntry} entry @param {StartTransferRequest} req */
async function executeCloudToCloud(ctx, entry, req) {
  const srcOpId = `${entry.opId}:src`;
  const dstOpId = `${entry.opId}:dst`;
  const init = ctx.wal.transition(entry.opId, { sourceOpId: srcOpId, destinationOpId: dstOpId });
  const [srcAccess, dstAccess] = await Promise.all([resolveCloudTarget(ctx, init.srcTarget), resolveCloudTarget(ctx, init.dstTarget)]);
  if (!srcAccess.provider.createSwitch || !srcAccess.provider.sealSwitch || !dstAccess.provider.createSwitch || !dstAccess.provider.sealSwitch) {
    throw createCloudError('CAPABILITY_UNAVAILABLE', 'Both clouds must support wisle-portable/2 switches');
  }
  const { cur, exported, wire, srcEpoch } = await freezeAndSealCloudSource(ctx, init, srcAccess, req.coldExport === true);
  const dstProbe = await ensureDestinationReadiness(ctx, cur);
  if (dstProbe && dstProbe.state !== 'ready') throw createCloudError(String(dstProbe.reasonCode || 'CLOUD_NOT_READY'), 'Destination not ready');
  const staged = await stageCloudDestination(ctx, cur, exported, wire, dstAccess, /** @type {Record<string, unknown>} */ (dstProbe || {}));
  await runPreCommitHydration(ctx, staged.verified);
  const committing = ctx.wal.transition(cur.opId, { state: WAL_STATES.COMMITTING });
  ctx.emitUpdate(committing);
  let dstCommitted;
  try {
    dstCommitted = assertSwitchStep(await dstAccess.provider.commitSwitch(dstAccess.reqCtx, dstOpId, { spaceId: cur.dstTarget.spaceId, rootDigest: staged.dstDigest }), dstOpId, 'COMMITTED');
  } catch (err) {
    return enterConfirming(ctx, committing, errorCodeOf(err) || 'DST_COMMIT_UNVERIFIED', err instanceof Error ? err.message : String(err));
  }
  const nextEpoch = typeof dstCommitted.serverEpoch === 'number' ? dstCommitted.serverEpoch : srcEpoch + 1;
  const committed = ctx.wal.transition(cur.opId, {
    state: WAL_STATES.COMMITTED, nextServerEpoch: nextEpoch, placementConfirmed: true, activationConfirmed: true,
    v1Receipt: { kind: 'v1-tls-authority', origin: cur.dstTarget.origin, spaceId: cur.dstTarget.spaceId, opId: dstOpId, terminalState: 'COMMITTED', serverEpoch: nextEpoch, rootDigest: staged.dstDigest, receivedAtMs: ctx.nowFn() },
  });
  ctx.emitUpdate(committed, { destinationVerified: false });
  const proof = dstCommitted.verifiedReceipt ?? staged.preparedReceipt;
  try {
    await retireCloudSource(ctx, committed, srcAccess, /** @type {Record<string, unknown>} */ (proof));
  } catch (err) {
    return enterConfirming(ctx, committed, 'SOURCE_RETIRE_PENDING', err instanceof Error ? err.message : String(err));
  }
  return completeEntry(ctx, committed);
}

/** @param {Record<string, unknown>} res @param {Record<string, unknown>} snapshot */
function extractOriginWorkspaceMeta(res, snapshot) {
  const meta = res.projectMeta && typeof res.projectMeta === 'object' ? /** @type {Record<string, unknown>} */ (res.projectMeta) : {};
  const ws = snapshot.workspace && typeof snapshot.workspace === 'object' ? /** @type {Record<string, unknown>} */ (snapshot.workspace) : {};
  const originWorkspaceId = typeof meta.workspaceId === 'string' && meta.workspaceId.trim() ? meta.workspaceId.trim() : undefined;
  const rawTitle = typeof meta.title === 'string' && meta.title.trim() ? meta.title.trim() : (typeof ws.projectName === 'string' ? ws.projectName.trim() : '');
  const originWorkspaceTitle = rawTitle || undefined;
  return {
    ...(originWorkspaceId ? { originWorkspaceId } : {}),
    ...(originWorkspaceTitle ? { originWorkspaceTitle } : {}),
  };
}

/** @param {TransferPathContext} ctx @param {WalEntry} entry */
async function freezeLocalSnapshot(ctx, entry) {
  ctx.emitUpdate(ctx.wal.transition(entry.opId, { state: WAL_STATES.FREEZING, freezeRequested: true }));
  const res = await ctx.daemonBridge.freezeEntity({ opId: entry.opId, entityId: entry.entityId, entityKind: entry.entityKind, targetKey: entry.srcTarget.targetKey });
  if (res.ok === false || !res.snapshot || typeof res.snapshot !== 'object') throw createCloudError('FREEZE_UNVERIFIED', 'Missing frozen local snapshot');
  const snapshot = /** @type {Record<string, unknown>} */ (res.snapshot);
  const sess = snapshot.session && typeof snapshot.session === 'object' ? /** @type {Record<string, unknown>} */ (snapshot.session) : {};
  const fromGen = typeof res.localGen === 'number' ? res.localGen : entry.localGen;
  const throughSeq = typeof sess.throughSeq === 'number' ? sess.throughSeq : 0;
  const rootDigest = canonicalJsonSha256(snapshot);
  const snapshotDigest = rawJsonSha256(snapshot);
  const frozen = ctx.wal.transition(entry.opId, {
    state: WAL_STATES.FROZEN, localGen: fromGen, nextLocalGen: fromGen + 1,
    sourceNativeSessionId: typeof sess.sessionId === 'string' ? sess.sessionId : entry.sourceNativeSessionId,
    rootDigest, frozenSnapshotDigest: snapshotDigest, targetThroughSeq: throughSeq,
    ...extractOriginWorkspaceMeta(res, snapshot),
  });
  ctx.emitUpdate(frozen);
  return { frozen, snapshot, fromGen, toGen: fromGen + 1, throughSeq, rootDigest, snapshotDigest };
}

/** @param {TransferPathContext} ctx @param {WalEntry} entry */
async function retireLocalSourceForPeer(ctx, entry) {
  assertAccepted(await ctx.daemonBridge.commitPlacement({
    opId: entry.opId, entityId: entry.entityId, entityKind: entry.entityKind, state: 'HANDED_OFF',
    localGen: entry.nextLocalGen ?? (entry.localGen + 1), serverEpoch: entry.serverEpoch, ownerNodeId: entry.dstTarget.nodeId,
    targetKey: entry.srcTarget.targetKey, handoffCert: entry.handoffCert,
    frozenSnapshotDigest: entry.frozenSnapshotDigest || entry.rootDigest,
  }), 'commitPlacement(HANDED_OFF)');
  await releaseDaemonLease(ctx, entry, false);
}

/** @param {TransferPathContext} ctx @param {WalEntry} entry */
async function executeLocalToPeer(ctx, entry) {
  ctx.signal?.throwIfAborted();
  if (typeof ctx.syncTargetModels === 'function') {
    await ctx.syncTargetModels(entry.dstTarget, ctx.signal).catch(() => {
      // Non-fatal: peer transfer proceeds with target's existing models if model sync fails.
    });
  }
  ctx.signal?.throwIfAborted();
  const { frozen, snapshot, fromGen, toGen, throughSeq, rootDigest } = await freezeLocalSnapshot(ctx, entry);
  const srcNodeId = localPeerNodeId(ctx, frozen.dstTarget) || frozen.srcTarget.nodeId;
  const rawTargetId = deriveRawSessionId('peer', frozen.opId);
  ctx.emitUpdate(ctx.wal.transition(frozen.opId, { state: WAL_STATES.TRANSFERRING, shadowRequested: true }));
  const stageReceipt = PeerStageReceiptSchema.parse(await callPeerRpc(ctx, frozen.dstTarget, 'transfer.stagePortable', {
    opId: frozen.opId, entityId: frozen.entityId, entityKind: frozen.entityKind, srcNodeId,
    dstNodeId: frozen.dstTarget.nodeId, localGen: fromGen, rootDigest, throughSeq, snapshot,
    rawSessionId: rawTargetId, targetKey: frozen.dstTarget.targetKey,
  }));
  verify(stageReceipt.opId === frozen.opId && constantTimeEqual(stageReceipt.rootDigest, rootDigest) && stageReceipt.eventCount === throughSeq + 1, 'Peer stage receipt invalid');
  const verifiedRawId = stageReceipt.rawSessionId || rawTargetId;
  const staged = ctx.wal.transition(frozen.opId, {
    state: WAL_STATES.STAGED, targetNativeSessionId: verifiedRawId,
    targetClientSessionKey: computeClientSessionKey(frozen.dstTarget.targetKey, verifiedRawId), targetThroughSeq: stageReceipt.targetThroughSeq,
  });
  ctx.emitUpdate(staged);
  ctx.signal?.throwIfAborted();
  const handoffCert = signPeerCert(ctx, staged, { entityId: staged.entityId, fromGen, toGen, srcNodeId, dstNodeId: staged.dstTarget.nodeId, rootDigest });
  const committing = ctx.wal.transition(frozen.opId, { state: WAL_STATES.COMMITTING, handoffCert });
  ctx.emitUpdate(committing);
  try {
    const commitReceipt = PeerCommitReceiptSchema.parse(await callPeerRpc(ctx, frozen.dstTarget, 'transfer.commitPortable', {
      opId: frozen.opId, entityId: frozen.entityId, entityKind: frozen.entityKind, role: 'destination',
      rootDigest, handoffCert, localGen: toGen, targetKey: frozen.dstTarget.targetKey, rawSessionId: verifiedRawId,
    }));
    verify(commitReceipt.opId === frozen.opId && constantTimeEqual(commitReceipt.rootDigest, rootDigest), 'Peer commit mismatch');
  } catch (err) {
    return enterConfirming(ctx, committing, errorCodeOf(err) || 'PEER_COMMIT_UNVERIFIED', err instanceof Error ? err.message : String(err));
  }
  const committed = ctx.wal.transition(frozen.opId, { state: WAL_STATES.COMMITTED, activationConfirmed: true });
  ctx.emitUpdate(committed, { destinationVerified: false });
  try {
    await retireLocalSourceForPeer(ctx, committed);
  } catch (err) {
    return enterConfirming(ctx, committed, 'SOURCE_RETIRE_PENDING', err instanceof Error ? err.message : String(err));
  }
  return completeEntry(ctx, committed, { placementConfirmed: true });
}

/** @param {TransferPathContext} ctx @param {WalEntry} entry */
async function executePeerToLocal(ctx, entry) {
  ctx.signal?.throwIfAborted();
  if (!ctx.daemonBridge.importShadowSnapshot) throw createCloudError('CAPABILITY_UNAVAILABLE', 'Local shadow import unavailable');
  const remoteEntityId = remotePeerEntityId(entry);
  const dstNodeId = localPeerNodeId(ctx, entry.srcTarget) || entry.dstTarget.nodeId;
  ctx.emitUpdate(ctx.wal.transition(entry.opId, { state: WAL_STATES.FREEZING, freezeRequested: true }));
  const exported = PeerExportSchema.parse(await callPeerRpc(ctx, entry.srcTarget, 'transfer.freezeAndExport', {
    opId: entry.opId, entityId: remoteEntityId, entityKind: entry.entityKind, dstNodeId, targetKey: entry.srcTarget.targetKey,
  }));
  verify(exported.opId === entry.opId && constantTimeEqual(canonicalJsonSha256(exported.snapshot), exported.rootDigest), 'Peer export digest mismatch');
  const fromGen = exported.localGen;
  const toGen = fromGen + 1;
  const rawLocalId = deriveRawSessionId('peer-ret', entry.opId);
  ctx.emitUpdate(ctx.wal.transition(entry.opId, { state: WAL_STATES.FROZEN, localGen: fromGen, nextLocalGen: toGen, sourceNativeSessionId: exported.rawSessionId || remoteEntityId, rootDigest: exported.rootDigest, targetThroughSeq: exported.throughSeq }));
  ctx.emitUpdate(ctx.wal.transition(entry.opId, { state: WAL_STATES.TRANSFERRING, shadowRequested: true }));
  const shadow = await ctx.daemonBridge.importShadowSnapshot({
    opId: entry.opId, entityId: entry.entityId, entityKind: entry.entityKind, targetKey: entry.dstTarget.targetKey,
    rootDigest: exported.rootDigest, worktreePath: null, bundle: exported.snapshot, rawSessionId: rawLocalId, targetInstanceId: dstNodeId,
  });
  assertAccepted(shadow, 'importShadowSnapshot');
  verify(typeof shadow.targetThroughSeq !== 'number' || shadow.targetThroughSeq === exported.throughSeq, 'Local shadow incomplete');
  const targetNativeId = typeof shadow.rawSessionId === 'string' ? shadow.rawSessionId : rawLocalId;
  const localGen = typeof shadow.nextLocalGen === 'number' && shadow.nextLocalGen > 0 ? shadow.nextLocalGen : toGen;
  const serverEpoch = Math.max(1, entry.serverEpoch ?? toGen);
  const v1Receipt = buildV1AuthorityReceipt({ origin: 'local', spaceId: entry.dstTarget.targetKey, opId: entry.opId, terminalState: 'COMMITTED', serverEpoch, rootDigest: exported.rootDigest, receivedAtMs: ctx.nowFn() });
  const handoffCert = signPeerCert(ctx, entry, { entityId: remoteEntityId, fromGen, toGen, srcNodeId: entry.srcTarget.nodeId, dstNodeId, rootDigest: exported.rootDigest });
  ctx.emitUpdate(ctx.wal.transition(entry.opId, { state: WAL_STATES.COMMITTING, targetNativeSessionId: targetNativeId, targetClientSessionKey: targetNativeId, handoffCert, v1Receipt, nextServerEpoch: serverEpoch }));
  assertAccepted(await ctx.daemonBridge.commitPlacement({
    opId: entry.opId, entityId: entry.entityId, entityKind: entry.entityKind, state: 'ACTIVE', localGen,
    serverEpoch, ownerNodeId: dstNodeId, targetKey: entry.dstTarget.targetKey, v1Receipt, localShadowActivate: true, rawSessionId: targetNativeId,
  }), 'commitPlacement(ACTIVE)');
  const committed = ctx.wal.transition(entry.opId, { state: WAL_STATES.COMMITTED, placementConfirmed: true, activationConfirmed: true });
  ctx.emitUpdate(committed, { destinationVerified: false });
  try {
    PeerCommitReceiptSchema.parse(await callPeerRpc(ctx, entry.srcTarget, 'transfer.commitPortable', {
      opId: entry.opId, entityId: remoteEntityId, entityKind: entry.entityKind, role: 'source',
      rootDigest: exported.rootDigest, handoffCert, localGen: toGen, targetKey: entry.srcTarget.targetKey,
    }));
  } catch (err) {
    return enterConfirming(ctx, committed, 'SOURCE_RETIRE_PENDING', err instanceof Error ? err.message : String(err));
  }
  const released = ctx.wal.transition(entry.opId, { releaseConfirmed: true });
  return ctx.runPostCommitHydration(released);
}

/** @param {TransferPathContext} ctx @param {WalEntry} entry */
async function recoverCloudToCloud(ctx, entry) {
  const dstOpId = entry.destinationOpId || `${entry.opId}:dst`;
  let cur = entry;
  let dstReceipt = null;
  const dst = await resolveCloudTarget(ctx, cur.dstTarget);
  const dstStatus = await dst.provider.getSwitchStatus(dst.reqCtx, dstOpId);
  if (!cur.placementConfirmed) {
    if (dstStatus.status === 'ABORTED') {
      const rolled = await abortCloudToCloudPreCommit(ctx, cur, 'DST_ABORTED');
      return { entry: rolled, action: 'rolled_back', nextState: rolled.state };
    }
    if (dstStatus.status !== 'COMMITTED') return { entry: cur, action: 'confirming', nextState: WAL_STATES.CONFIRMING };
    cur = ctx.wal.transition(cur.opId, { state: WAL_STATES.COMMITTED, placementConfirmed: true, activationConfirmed: true, nextServerEpoch: typeof dstStatus.serverEpoch === 'number' ? dstStatus.serverEpoch : cur.nextServerEpoch });
  }
  dstReceipt = dstStatus.verifiedReceipt;
  if (!isFullVerifiedReceipt(dstReceipt)) {
    const waiting = enterConfirming(ctx, cur, 'DST_RECEIPT_MISSING', 'Destination switch status missing verifiedReceipt');
    return { entry: waiting.entry, action: 'confirming', nextState: waiting.state };
  }
  const src = await resolveCloudTarget(ctx, cur.srcTarget);
  await retireCloudSource(ctx, cur, src, /** @type {Record<string, unknown>} */ (dstReceipt));
  const done = completeEntry(ctx, cur);
  return { entry: done.entry, action: 'source_retired', nextState: done.state };
}

/** @param {TransferPathContext} ctx @param {WalEntry} entry */
async function recoverLocalToPeer(ctx, entry) {
  const rootDigest = entry.rootDigest;
  if (!entry.handoffCert || !rootDigest) return { entry, action: 'confirming', nextState: WAL_STATES.CONFIRMING };
  let cur = entry;
  if (!cur.activationConfirmed) {
    const commitReceipt = PeerCommitReceiptSchema.parse(await callPeerRpc(ctx, cur.dstTarget, 'transfer.commitPortable', {
      opId: cur.opId, entityId: cur.entityId, entityKind: cur.entityKind, role: 'destination',
      rootDigest, handoffCert: cur.handoffCert, localGen: cur.nextLocalGen ?? (cur.localGen + 1),
      targetKey: cur.dstTarget.targetKey, rawSessionId: cur.targetNativeSessionId,
    }));
    verify(commitReceipt.opId === cur.opId && constantTimeEqual(commitReceipt.rootDigest, rootDigest), 'Peer commit replay mismatch');
    cur = ctx.wal.transition(cur.opId, { state: WAL_STATES.COMMITTED, activationConfirmed: true });
  }
  await retireLocalSourceForPeer(ctx, cur);
  const done = completeEntry(ctx, cur, { placementConfirmed: true });
  return { entry: done.entry, action: 'source_retired', nextState: done.state };
}

/** @param {TransferPathContext} ctx @param {WalEntry} entry */
async function recoverPeerToLocal(ctx, entry) {
  if (!entry.placementConfirmed || !entry.handoffCert || !entry.rootDigest) return { entry, action: 'confirming', nextState: WAL_STATES.CONFIRMING };
  if (!entry.releaseConfirmed) {
    PeerCommitReceiptSchema.parse(await callPeerRpc(ctx, entry.srcTarget, 'transfer.commitPortable', {
      opId: entry.opId, entityId: remotePeerEntityId(entry), entityKind: entry.entityKind, role: 'source',
      rootDigest: entry.rootDigest, handoffCert: entry.handoffCert, localGen: entry.nextLocalGen ?? (entry.localGen + 1), targetKey: entry.srcTarget.targetKey,
    }));
    entry = ctx.wal.transition(entry.opId, { releaseConfirmed: true });
  }
  const done = completeEntry(ctx, entry);
  return { entry: done.entry, action: 'source_retired', nextState: done.state };
}

/** @param {TransferPathContext} ctx @param {WalEntry} entry */
async function recoverMultiTargetEntry(ctx, entry) {
  if (entry.state !== WAL_STATES.COMMITTING && !isCommittedWalState(entry.state)) {
    const rolled = await abortMultiTargetPreCommit(ctx, entry, entry.lastErrorCode || 'INTERRUPTED_BEFORE_COMMIT');
    return { entry: rolled, action: rolled.state === WAL_STATES.ROLLED_BACK ? 'rolled_back' : 'cleanup_pending', nextState: rolled.state };
  }
  try {
    if (entry.direction === 'cloud-to-cloud') return await recoverCloudToCloud(ctx, entry);
    if (entry.direction === 'local-to-peer') return await recoverLocalToPeer(ctx, entry);
    return await recoverPeerToLocal(ctx, entry);
  } catch (err) {
    const waiting = enterConfirming(ctx, entry, errorCodeOf(err) || 'SOURCE_RETIRE_PENDING', err instanceof Error ? err.message : String(err));
    return { entry: waiting.entry, action: 'confirming', nextState: waiting.state };
  }
}

module.exports = {
  isMultiTargetDirection,
  executeCloudToCloud,
  executeLocalToPeer,
  executePeerToLocal,
  abortMultiTargetPreCommit,
  recoverMultiTargetEntry,
};
