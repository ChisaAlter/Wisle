'use strict';

/**
 * Protocol Execution Paths for `TransferEngine` (v2 Linearized Handoff + v1 Bidirectional).
 *
 * Key invariants enforced here:
 * - v2 (`stagedRead && handoffCert`): runs `AWAITING_HYDRATION_PRE_COMMIT` (`postCommit: false`)
 *   BEFORE issuing `HandoffCert` & persisting `HANDED_OFF`, so any pre-commit renderer crash or
 *   failure rolls back cleanly with credit refund; post-`HANDED_OFF` activation failure enters
 *   `CONFIRMING` (never silent stuck `HANDED_OFF` or fake rollback).
 * - v1 (`local-to-cloud` & `cloud-to-local`): persists `WAL_STATES.COMMITTING` BEFORE calling
 *   `provider.commitSwitch`, persists `WAL_STATES.COMMITTED` IMMEDIATELY upon server commit
 *   (BEFORE `daemonBridge.commitPlacement`), and catches post-commit daemon failures into
 *   `COMMITTED_UNHEALTHY` (never rolling back an already-committed server switch!).
 */

const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const {
  TARGET_KINDS,
  TRUST_TIERS,
  computeClientSessionKey,
} = require('../../../shared/env-contract/target-ref');
const { atomicWriteFileSync } = require('../../../shared/fs-safe');
const { createCloudError } = require('../../crypto-envelope');
const { WAL_STATES } = require('./wal-journal');
const { transferHoldMilliCredits } = require('../security/target-policy');
const { packBundleV2, unpackBundleV2 } = require('./bundle-stream');
const { materializeWorktree, materializeNonGitSnapshot } = require('./worktree-landing');
const { issueHandoffCert } = require('./handoff-cert');
const { verify } = require('./portable-workspace');
const { ensureDestination, ensureDestinationReadiness, requestSwitch, stageRemote, loadRemote, prepareReturn } = require('./scoped-switch');
const { packSession } = require('./portable-session');
const { requireCloud, reserveCredits, assertAccepted, confirmedAbort } = require('./transfer-effects');
const { finishCommit, recordCommit } = require('./transfer-commit');
const { returningWorkspace } = require('./return-workspace');

/**
 * @typedef {import('./wal-journal').WalEntry} WalEntry
 * @typedef {import('./transfer-engine').StartTransferRequest} StartTransferRequest
 *
 * @typedef {object} TransferPathContext
 * @property {ReturnType<import('./wal-journal').createWalJournal>} wal
 * @property {ReturnType<import('../daemon-placement-bridge').createDaemonPlacementBridge>} daemonBridge
 * @property {{ privateKey: crypto.KeyObject, publicKey: crypto.KeyObject, keyId: string }} signingKeys
 * @property {AbortSignal} [signal]
 * @property {() => number} nowFn
 * @property {number} consentTimeoutMs
 * @property {number} hydrationTimeoutMs
 * @property {(entry: WalEntry) => Promise<{ provider: import('../provider/cloud-provider').CloudProvider | null, reqCtx: import('../provider/cloud-provider').CloudRequestContext | null }> | { provider: import('../provider/cloud-provider').CloudProvider | null, reqCtx: import('../provider/cloud-provider').CloudRequestContext | null }} resolveCloudForEntry
 * @property {(target: import('./wal-journal').WalTargetSummary) => Promise<{ provider: import('../provider/cloud-provider').CloudProvider | null, reqCtx: import('../provider/cloud-provider').CloudRequestContext | null }> | { provider: import('../provider/cloud-provider').CloudProvider | null, reqCtx: import('../provider/cloud-provider').CloudRequestContext | null }} [resolveCloudForTarget]
 * @property {(target: import('./wal-journal').WalTargetSummary, rpc: { method: string, params: Record<string, unknown>, signal?: AbortSignal }) => Promise<Record<string, unknown>>} [dispatchPeerRpc]
 * @property {(target: import('./wal-journal').WalTargetSummary) => string | null | undefined} [resolvePeerSignerId]
 * @property {(entry: WalEntry, body: Omit<import('../../../shared/env-contract/target-ref').HandoffCert, 'signature'>) => Record<string, unknown>} [signHandoffCert]
 * @property {(target: import('./wal-journal').WalTargetSummary, signal?: AbortSignal) => Promise<{ empty: boolean, reasonCode?: string } | null>} [inspectEmptyCatalog]
 * @property {(target: import('./wal-journal').WalTargetSummary, signal?: AbortSignal, onProgress?: (reasonCode: string) => void) => Promise<{ synced?: boolean } | null>} [syncTargetModels]
 * @property {(target: import('./wal-journal').WalTargetSummary, reasonCode: string, meta?: { terminal?: boolean }) => void} [onReadinessProgress]
 * @property {(entry: WalEntry, extra?: Record<string, unknown>) => void} emitUpdate
 * @property {(entry: WalEntry, stage: 'trust_consent' | 'ui_hydrated', cfg: { postCommit: boolean, timeoutMs: number }) => Promise<import('./transfer-engine').TransferRespondInput>} awaitRendererResponse
 * @property {(entry: WalEntry, provider: import('../provider/cloud-provider').CloudProvider, reqCtx: import('../provider/cloud-provider').CloudRequestContext, initialActivation?: Record<string, unknown>) => Promise<{ ready: boolean, activation: Record<string, unknown> | undefined, serverEpoch?: number }>} waitV1Activation
 * @property {(entry: WalEntry) => Promise<{ ok: boolean, reasonCode?: string }>} probeDestinationDataPlane
 * @property {(entry: WalEntry) => Promise<any>} runPostCommitHydration
 * @property {(entry: WalEntry) => Promise<void>} settleCreditHoldIfHeld
 * @property {import('./transfer-engine').TransferEngineOptions['abortRemoteShadow']} [abortRemoteShadow]
 * @property {() => void} [onV2Mutation]
 * @property {import('./transfer-engine').TransferEngineOptions['uploadBundle']} [uploadBundle]
 * @property {import('./transfer-engine').TransferEngineOptions['stageV2Shadow']} [stageV2Shadow]
 * @property {import('./transfer-engine').TransferEngineOptions['activateV2Destination']} [activateV2Destination]
 * @property {import('./transfer-engine').TransferEngineOptions['exportFromCloud']} [exportFromCloud]
 */

/**
 * Persist frozen snapshot JSON (`mode: 0o600`, fsync) and return its path + SHA-256 hex digest.
 * @param {string} snapshotsDir
 * @param {string} opId
 * @param {Record<string, unknown>} snapshotObj
 * @returns {{ snapshotPath: string, digest: string }}
 */
function writeFrozenSnapshotFile(snapshotsDir, opId, snapshotObj) {
  fs.mkdirSync(snapshotsDir, { recursive: true, mode: 0o700 });
  const safeName = crypto.createHash('sha256').update(opId).digest('hex') + '.snapshot.json';
  const snapshotPath = path.join(snapshotsDir, safeName);
  const bytes = Buffer.from(JSON.stringify(snapshotObj), 'utf8');
  const digest = crypto.createHash('sha256').update(bytes).digest('hex');
  atomicWriteFileSync(snapshotPath, bytes, { mode: 0o600, fsync: true });
  return { snapshotPath, digest };
}

/** @param {unknown} val @returns {Record<string, unknown>} */
function asObj(val) {
  return val && typeof val === 'object' && !Array.isArray(val)
    ? /** @type {Record<string, unknown>} */ (val)
    : {};
}

/** @param {unknown} val @param {string} fallback */
function strOr(val, fallback) {
  return typeof val === 'string' && val.length > 0 ? val : fallback;
}

/** @param {unknown} val @param {number} fallback */
function numOr(val, fallback) {
  return typeof val === 'number' && Number.isFinite(val) ? val : fallback;
}

/** @param {WalEntry} entry @param {Record<string, unknown> | null} mateRaw */
function buildTeammateLayer(entry, mateRaw) {
  if (entry.entityKind !== 'bot') return null;
  const m = asObj(mateRaw);
  return {
    botId: strOr(m.botId, entry.entityId),
    displayName: typeof m.displayName === 'string' ? m.displayName : undefined,
    automationsPaused: m.automationsPaused !== false,
    claimWatermark: numOr(m.claimWatermark, 0),
    nextRunAtMs: typeof m.nextRunAtMs === 'number' ? m.nextRunAtMs : null,
    automations: Array.isArray(m.automations) ? m.automations : [],
    outbox: Array.isArray(m.outbox) ? m.outbox : [],
    state: asObj(m.state),
  };
}

/** @param {WalEntry} entry @param {Record<string, unknown>} snapshot */
function extractBundleLayers(entry, snapshot) {
  const wsRaw = asObj(snapshot.workspace);
  const sessRaw = asObj(snapshot.session);
  const mateRaw = snapshot.teammate && typeof snapshot.teammate === 'object'
    ? /** @type {Record<string, unknown>} */ (snapshot.teammate)
    : null;
  return {
    workspace: {
      isGit: Boolean(wsRaw.isGit),
      baseCommit: typeof wsRaw.baseCommit === 'string' ? wsRaw.baseCommit : null,
      branch: typeof wsRaw.branch === 'string' ? wsRaw.branch : null,
      entries: Array.isArray(wsRaw.entries) ? wsRaw.entries : [],
      gitBlobs: Array.isArray(wsRaw.gitBlobs) ? wsRaw.gitBlobs : [],
    },
    session: {
      sessionId: strOr(sessRaw.sessionId, entry.entityId),
      throughSeq: numOr(sessRaw.throughSeq, 0),
      jsonl: typeof sessRaw.jsonl === 'string' ? sessRaw.jsonl : '',
      metadata: asObj(sessRaw.metadata),
    },
    teammate: buildTeammateLayer(entry, mateRaw),
  };
}

/**
 * Execute preflight trust consent (T2) and optional credit hold (exempting cold-export escape hatch).
 * @param {TransferPathContext} ctx
 * @param {WalEntry} entry
 * @param {StartTransferRequest} req
 * @returns {Promise<WalEntry>}
 */
async function runPreflightGates(ctx, entry, req) {
  ctx.signal?.throwIfAborted();
  let current = entry;
  if (current.dstTarget.trustTier === TRUST_TIERS.T2_EXTERNAL_UNTRUSTED) {
    current = ctx.wal.transition(current.opId, { state: WAL_STATES.AWAITING_CONSENT });
    const consent = await ctx.awaitRendererResponse(current, 'trust_consent', {
      postCommit: false,
      timeoutMs: ctx.consentTimeoutMs,
    });
    if (consent.approved !== true) {
      throw createCloudError('TRUST_CONSENT_DENIED', 'User declined T2 external cloud transfer consent');
    }
  }

  ctx.signal?.throwIfAborted();
  const hold = transferHoldMilliCredits(
    current.dstTarget.computeBilling, req.dstTarget.capabilities, req.estimatedMilliCredits,
  );
  if (hold) current = await reserveCredits(ctx, current, hold);
  ctx.signal?.throwIfAborted();
  return current;
}

/** @param {TransferPathContext} ctx @param {WalEntry} entry */
async function freezeLocal(ctx, entry) {
  ctx.signal?.throwIfAborted();
  const intent = ctx.wal.transition(entry.opId, { state: WAL_STATES.FREEZING, freezeRequested: true });
  ctx.emitUpdate(intent);
  const freezeRes = await ctx.daemonBridge.freezeEntity({
    opId: entry.opId,
    entityId: entry.entityId,
    entityKind: entry.entityKind,
    targetKey: entry.srcTarget.targetKey,
  });
  if (freezeRes.ok === false || !freezeRes.snapshot) throw createCloudError('FREEZE_UNVERIFIED', 'Missing frozen session');
  const snapshot = asObj(freezeRes.snapshot);
  const { snapshotPath, digest } = writeFrozenSnapshotFile(ctx.wal.snapshotsDir, entry.opId, snapshot);
  const fromGen = numOr(freezeRes.localGen, entry.localGen);
  const toGen = fromGen + 1;
  const projectMeta = asObj(freezeRes.projectMeta);
  const originWorkspaceId = typeof projectMeta.workspaceId === 'string' && projectMeta.workspaceId.trim()
    ? projectMeta.workspaceId.trim() : undefined;
  const rawProjectName = typeof asObj(snapshot.workspace).projectName === 'string'
    ? String(asObj(snapshot.workspace).projectName).trim() : '';
  const originWorkspaceTitle = (typeof projectMeta.title === 'string' && projectMeta.title.trim()
    ? projectMeta.title.trim() : rawProjectName) || undefined;
  const frozen = ctx.wal.transition(entry.opId, {
    state: WAL_STATES.FROZEN,
    sourceNativeSessionId: typeof asObj(snapshot.session).sessionId === 'string'
      ? String(asObj(snapshot.session).sessionId) : entry.sourceNativeSessionId,
    localGen: fromGen,
    nextLocalGen: toGen,
    frozenSnapshotDigest: digest,
    frozenSnapshotPath: snapshotPath,
    ...(originWorkspaceId ? { originWorkspaceId } : {}),
    ...(originWorkspaceTitle ? { originWorkspaceTitle } : {}),
  });
  ctx.emitUpdate(frozen);

  return { frozen, snapshot, fromGen, toGen, digest };
}

/** @param {TransferPathContext} ctx @param {WalEntry} entry */
async function freezeAndPackLocalSource(ctx, entry) {
  const { frozen, snapshot, fromGen, toGen, digest } = await freezeLocal(ctx, entry);
  const layers = extractBundleLayers(frozen, snapshot);
  const bundle = await packBundleV2({
    opId: frozen.opId,
    entityKind: frozen.entityKind,
    entityId: frozen.entityId,
    srcNodeId: frozen.srcTarget.nodeId,
    dstNodeId: frozen.dstTarget.nodeId,
    fencingGeneration: toGen,
    workspace: layers.workspace,
    session: layers.session,
    teammate: layers.teammate,
  }, {
    signingPrivateKey: ctx.signingKeys.privateKey,
    signingKeyId: ctx.signingKeys.keyId,
    redactSessionForExport: frozen.dstTarget.trustTier === TRUST_TIERS.T2_EXTERNAL_UNTRUSTED,
    nowMs: ctx.nowFn(),
  });

  ctx.signal?.throwIfAborted();
  const transferring = ctx.wal.transition(frozen.opId, {
    state: WAL_STATES.TRANSFERRING, rootDigest: bundle.rootDigest, shadowRequested: true,
  });
  ctx.emitUpdate(transferring);
  if (typeof ctx.uploadBundle === 'function') {
    const uploaded = await ctx.uploadBundle(transferring, bundle);
    if (uploaded?.ok === false) throw createCloudError('UPLOAD_REJECTED', 'Upload rejected');
  }
  ctx.signal?.throwIfAborted();
  return { current: transferring, fromGen, toGen, digest, layers, bundle };
}


/** @param {WalEntry} entry */
function isCloudDestination(entry) {
  return entry.dstTarget.kind === TARGET_KINDS.PRIMARY_CLOUD || entry.dstTarget.kind === TARGET_KINDS.OTHER_CLOUD;
}

/** @param {TransferPathContext} ctx @param {WalEntry} entry */
async function ensureCloudDestinationReady(ctx, entry) {
  if (!isCloudDestination(entry)) return;
  const probe = await ensureDestinationReadiness(ctx, entry);
  if (probe && probe.state !== 'ready') {
    throw createCloudError(String(probe.reasonCode || 'CAPABILITY_UNAVAILABLE'), 'Cloud destination is not ready');
  }
}

/** @param {TransferPathContext} ctx @param {WalEntry} entry @param {StartTransferRequest} req */
async function executeV2Transfer(ctx, entry, req) {
  if (!ctx.uploadBundle || !ctx.stageV2Shadow || !ctx.activateV2Destination) {
    throw createCloudError('CAPABILITY_UNAVAILABLE', 'Handoff requires upload, staging and activation');
  }
  const packed = await freezeAndPackLocalSource(ctx, await runPreflightGates(ctx, entry, req));
  let current = packed.current;
  ctx.signal?.throwIfAborted();
  const stagedRes = await ctx.stageV2Shadow(current, packed.bundle);
  verify(stagedRes?.targetThroughSeq === packed.layers.session.throughSeq &&
    (!('ok' in stagedRes) || stagedRes.ok === true), 'Unverified destination watermark');
  current = ctx.wal.transition(current.opId, {
    state: WAL_STATES.STAGED,
    targetThroughSeq: stagedRes.targetThroughSeq,
    targetClientSessionKey: stagedRes.targetClientSessionKey
      || computeClientSessionKey(current.dstTarget.targetKey, current.entityId),
  });
  ctx.emitUpdate(current);

  // Ensure cloud runtime readiness/wake completes BEFORE probing & starting the 30s pre-commit hydration timer.
  await ensureCloudDestinationReady(ctx, current);
  ctx.signal?.throwIfAborted();

  const probe = await ctx.probeDestinationDataPlane(current);
  if (!probe.ok) {
    throw createCloudError(probe.reasonCode || 'STAGED_DATA_PLANE_UNHEALTHY', 'v2 stagedRead data-plane verification failed');
  }
  current = ctx.wal.transition(current.opId, { state: WAL_STATES.VERIFIED });
  ctx.emitUpdate(current);

  // P0-12 & §2.3-B: Pre-commit UI hydration barrier BEFORE HANDED_OFF commit point!
  current = ctx.wal.transition(current.opId, { state: WAL_STATES.AWAITING_HYDRATION_PRE_COMMIT });
  const preCommitAck = await ctx.awaitRendererResponse(current, 'ui_hydrated', {
    postCommit: false,
    timeoutMs: ctx.hydrationTimeoutMs,
  });
  if (preCommitAck.hydrated !== true) {
    throw createCloudError(
      preCommitAck.errorCode || 'UI_HYDRATION_FAILED',
      preCommitAck.errorMessage || 'Renderer reported pre-commit v2 hydration failure',
    );
  }
  ctx.signal?.throwIfAborted();

  // LINEARIZATION COMMIT POINT: issue Ed25519 HandoffCert & persist HANDED_OFF on source
  const cert = issueHandoffCert({
    entityId: current.entityId,
    entityKind: current.entityKind,
    opId: current.opId,
    fromGen: packed.fromGen,
    toGen: packed.toGen,
    srcNodeId: current.srcTarget.nodeId,
    dstNodeId: current.dstTarget.nodeId,
    rootDigest: packed.bundle.rootDigest,
    prevCertHash: null,
    issuedAtMs: ctx.nowFn(),
  }, ctx.signingKeys.privateKey);
  const certObj = /** @type {Record<string, unknown>} */ (/** @type {unknown} */ (cert));

  current = ctx.wal.transition(current.opId, { state: WAL_STATES.COMMITTING, handoffCert: certObj });
  ctx.emitUpdate(current);
  return finishCommit(ctx, current);
}

/** @param {TransferPathContext} ctx @param {WalEntry} entry */
async function commitSwitch(ctx, entry) {
  ctx.signal?.throwIfAborted();
  const { provider, reqCtx } = await requireCloud(ctx, entry);
  ctx.signal?.throwIfAborted();
  const committing = ctx.wal.transition(entry.opId, { state: WAL_STATES.COMMITTING });
  ctx.emitUpdate(committing);
  const result = await provider.commitSwitch(reqCtx, entry.opId, {
    spaceId: reqCtx.spaceId, direction: entry.direction, rootDigest: entry.rootDigest,
  });
  if (confirmedAbort(entry, result)) {
    ctx.wal.transition(entry.opId, { state: WAL_STATES.ROLLING_BACK });
    throw createCloudError('SWITCH_ABORTED', 'Server aborted the switch');
  }
  return finishCommit(ctx, recordCommit(ctx, committing, result));
}

/** @param {TransferPathContext} ctx @param {WalEntry} entry @param {StartTransferRequest} req */
async function executeV1LocalToCloud(ctx, entry, req) {
  const cloudOrPromise = requireCloud(ctx, entry);
  const { provider, reqCtx } = 'then' in cloudOrPromise ? await cloudOrPromise : cloudOrPromise;
  ctx.signal?.throwIfAborted();
  if (!provider.createSwitch) {
    // Original single-call providers receive the complete signed payload at prepare.
    await ensureCloudDestinationReady(ctx, entry);
    ctx.signal?.throwIfAborted();
    const packed = await freezeAndPackLocalSource(ctx, await runPreflightGates(ctx, entry, req));
    const result = await provider.prepareSwitch(reqCtx, {
      opId: entry.opId, entityId: entry.entityId, entityKind: entry.entityKind,
      spaceId: entry.dstTarget.spaceId, direction: entry.direction, rootDigest: packed.bundle.rootDigest,
      bundle: packed.bundle,
    });
    verify(result.status === 'PREPARED' && result.opId === entry.opId && result.ok !== false, 'Preparation declined');
    const staged = ctx.wal.transition(entry.opId, {
      state: WAL_STATES.STAGED, targetThroughSeq: packed.layers.session.throughSeq,
      targetClientSessionKey: computeClientSessionKey(entry.dstTarget.targetKey, entry.entityId),
    });
    ctx.emitUpdate(staged);
    return commitSwitch(ctx, staged);
  }
  const probe = await ensureDestination(ctx, entry);
  const probeModelIds = Array.isArray(probe.modelIds)
    ? /** @type {readonly string[]} */ (probe.modelIds)
    : undefined;
  if (probeModelIds && probeModelIds.length === 0) {
    throw createCloudError('TARGET_MODEL_UNAVAILABLE', 'Destination exposes no available models');
  }
  const { snapshot } = await freezeLocal(ctx, entry);
  const defaultModelId = typeof probe.defaultModelId === 'string' ? probe.defaultModelId : null;
  const packed = packSession(snapshot, {
    spaceId: reqCtx.spaceId,
    opId: entry.opId,
    nowMs: ctx.nowFn(),
    availableModelIds: probeModelIds ?? [],
    defaultModelId,
  });
  if (entry.entityKind === 'bot') verify(packed.teammate?.botId === entry.entityId, 'Missing teammate state');
  else verify(packed.bundle.manifest.sessionId === (entry.sourceNativeSessionId ?? entry.entityId), 'Unexpected frozen session');
  const audited = ctx.wal.transition(entry.opId, { audit: packed.audit });
  const approved = await runPreflightGates(ctx, audited, req);
  const allocated = await requestSwitch(ctx, approved, packed);
  ctx.signal?.throwIfAborted();
  return commitSwitch(ctx, await stageRemote(ctx, allocated, packed));
}

/** @param {TransferPathContext} ctx @param {WalEntry} entry */
async function fetchCloudSource(ctx, entry) {
  if (entry.cloudRequested || entry.coldExport) return loadRemote(ctx, entry);
  if (!ctx.exportFromCloud) throw createCloudError('EXPORT_UNAVAILABLE', 'Cloud export adapter required');
  const exported = await ctx.exportFromCloud(entry, {
    opId: entry.opId,
    spaceId: entry.srcTarget.spaceId,
    entityId: entry.entityId,
    entityKind: entry.entityKind,
  });
  if (!exported.bundle) {
    if (!Object.keys(exported.snapshot ?? {}).length && !exported.workspaceEntries?.length) {
      throw createCloudError('EXPORT_EMPTY', 'The source did not return a session or workspace');
    }
    return {
      rootDigest: exported.rootDigest,
      importedSnapshot: exported.snapshot,
      workspaceEntries: exported.workspaceEntries || [],
      baseCommit: exported.baseCommit ?? null,
      throughSeq: exported.throughSeq ?? 0,
    };
  }
  const unpacked = await unpackBundleV2(exported.bundle, {
    verifyPublicKey: ctx.signingKeys.publicKey,
    expectedDstNodeId: entry.dstTarget.nodeId,
    minFencingGeneration: entry.localGen + 1,
    nowMs: ctx.nowFn(),
  });
  return {
    rootDigest: unpacked.rootDigest,
    importedSnapshot: { ...unpacked.payload },
    workspaceEntries: unpacked.workspaceEntries,
    baseCommit: unpacked.payload.workspace.baseCommit,
    throughSeq: unpacked.payload.session.throughSeq,
  };
}


/**
 * Register the exact allocated directory before Git checkout, extraction or daemon RPC.
 * With no linked local repository, keep the returned project in an isolated directory.
 * @param {TransferPathContext} ctx @param {WalEntry} entry @param {StartTransferRequest} req
 * @param {Awaited<ReturnType<typeof fetchCloudSource>>} source
 */
async function landWorkspace(ctx, entry, req, source) {
  if (!source.workspaceEntries.length && !('workspaceDigest' in source && source.workspaceDigest)) return null;
  const dest = req.worktreeBaseDir ?? path.join(ctx.wal.dir, 'projects');
  const onAllocate = (/** @type {string} */ dir, /** @type {string|null} */ repo, /** @type {string|null} */ branch) => {
    ctx.wal.transition(entry.opId, { shadowWorktreePath: dir, shadowRepoPath: repo, shadowBranchName: branch });
  };
  const entries = source.workspaceEntries.map((file) => ({
    path: file.path, content: Buffer.isBuffer(file.content) ? file.content : Buffer.from(file.content),
    mode: 'mode' in file && typeof file.mode === 'number' ? file.mode : undefined,
  }));
  const size = entries.reduce((bytes, file) => bytes + file.content.length, 0);
  if (req.repoDir && source.baseCommit) {
    return materializeWorktree({
      repoDir: req.repoDir, worktreeBaseDir: dest, opId: entry.opId, baseCommit: source.baseCommit,
      overlayEntries: entries, uncompressedSizeBytes: size, onAllocate,
    });
  }
  return materializeNonGitSnapshot({ entries, destParentDir: dest, uncompressedSizeBytes: size, onAllocate });
}

/** @param {TransferPathContext} ctx @param {WalEntry} entry @param {StartTransferRequest} req */
async function executeV1CloudToLocal(ctx, entry, req) {
  const { provider, reqCtx } = await requireCloud(ctx, entry);
  ctx.signal?.throwIfAborted();
  if (!ctx.daemonBridge.importShadowSnapshot || (provider.createSwitch &&
      (!provider.sealSwitch || !provider.abortSwitch || !(req.coldExport ? provider.requestColdExport : provider.exportSession)))) {
    throw createCloudError('CAPABILITY_UNAVAILABLE', 'Missing import or export transport');
  }
  const approved = await runPreflightGates(ctx, entry, req);
  const allocated = await requestSwitch(ctx, approved);
  ctx.signal?.throwIfAborted();
  const source = await fetchCloudSource(ctx, allocated);
  ctx.signal?.throwIfAborted();
  const opId = entry.opId;
  const intent = ctx.wal.transition(opId, {
    state: WAL_STATES.TRANSFERRING, rootDigest: source.rootDigest, shadowRequested: true,
    targetThroughSeq: source.throughSeq, nextLocalGen: entry.localGen + 1,
    targetClientSessionKey: allocated.targetClientSessionKey ?? entry.entityId,
  });
  ctx.emitUpdate(intent);
  const landed = await landWorkspace(ctx, intent, req, source);
  ctx.signal?.throwIfAborted();
  const returnFrom = returningWorkspace(ctx.wal, intent);
  const shadow = await ctx.daemonBridge.importShadowSnapshot({
    opId, entityId: entry.entityId, entityKind: entry.entityKind, targetKey: entry.dstTarget.targetKey,
    rootDigest: source.rootDigest, worktreePath: landed?.worktreePath ?? null,
    bundle: source.importedSnapshot, rawSessionId: intent.targetNativeSessionId,
    targetInstanceId: entry.dstTarget.nodeId,
    returnFrom,
    workspaceDigest: 'workspaceDigest' in source ? source.workspaceDigest : undefined,
  });
  assertAccepted(shadow, 'shadow import');
  ctx.signal?.throwIfAborted();
  if (intent.cloudRequested) {
    verify(shadow.targetThroughSeq === source.throughSeq, 'Local shadow log is incomplete');
    await prepareReturn(ctx, intent, shadow);
  } else {
    const res = await provider.prepareSwitch(reqCtx, {
      opId, entityId: entry.entityId, entityKind: entry.entityKind, direction: entry.direction,
      spaceId: entry.srcTarget.spaceId, rootDigest: source.rootDigest, verifiedReceipt: shadow, coldExport: req.coldExport === true,
    });
    verify(res.status === 'PREPARED' && res.ok !== false, 'Shadow preparation declined');
  }
  const staged = ctx.wal.transition(opId, {
    state: WAL_STATES.STAGED, nextLocalGen: numOr(shadow.nextLocalGen, intent.localGen + 1),
    ...(returnFrom && shadow.resumesLocalSessionId === returnFrom.entityId
      ? { resumesLocalSessionId: returnFrom.entityId } : {}),
  });
  ctx.emitUpdate(staged);
  return commitSwitch(ctx, staged);
}

module.exports = { executeV2Transfer, executeV1LocalToCloud, executeV1CloudToLocal };
