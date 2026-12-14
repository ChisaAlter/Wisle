'use strict';

const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { atomicWriteFile, safeRemove } = require('../../shared/fs-safe');
const { constantTimeEqual } = require('../../shared/secret');
const { assertAuthEpochCasUnchanged, createAuthEpochFence } = require('./cloud-handoff');
const { assertUrlNotBlockedControlOrigin } = require('./control-origin-guard');
const { createCloudError, errorMessageOf, isPlainObject, normalizeNonEmptyId, normalizeServerOrigin } = require('./crypto-envelope');
const handoffSnapshot = require('./handoff-snapshot');
const { computeBundleSha256, packLocalSessionToBundleAsync, sha256Hex } = require('./portable-bundle');
const { assertNoSymlinkSegmentsUnder } = require('./portable-bundle-jsonl');

const SAFE_MOVE_ID_RE = /^[A-Za-z0-9_-]{1,96}$/;
const STAGING_DIR_NAME = '.wisle-move-staging';

/**
 * Normalize an auth-state object into canonical CAS comparison fields.
 * @param {Record<string, any> | null | undefined} raw
 * @returns {{ authEpoch: number, signedIn: boolean, accountId: string | null, serverOrigin: string | null, accessToken: string | null }}
 */
function normalizeAuthState(raw) {
  const obj = isPlainObject(raw) ? raw : {};
  const authEpoch = Number.isInteger(obj.authEpoch) ? Number(obj.authEpoch) : 0;
  const accountId = typeof obj.accountId === 'string' && obj.accountId.trim()
    ? obj.accountId.trim()
    : (typeof obj.userId === 'string' && obj.userId.trim() ? obj.userId.trim() : null);
  const serverOrigin = typeof obj.serverOrigin === 'string' && obj.serverOrigin.trim()
    ? obj.serverOrigin.trim()
    : null;
  const accessToken = typeof obj.accessToken === 'string' && obj.accessToken.trim()
    ? obj.accessToken.trim()
    : null;
  const signedIn = typeof obj.signedIn === 'boolean' ? obj.signedIn : Boolean(accountId);
  return { authEpoch, signedIn, accountId, serverOrigin, accessToken };
}

/** @param {Record<string, any>} deps @param {Record<string, any>} ctx */
function resolveLocationCasEndpoint(deps, ctx) {
  const rawOrigin = ctx.liveAuth.serverOrigin || deps.locationCasOrigin || '';
  if (!rawOrigin) {
    throw createCloudError('CLOUD_NOT_SIGNED_IN', 'Remote location CAS commit requires an active serverOrigin');
  }
  const serverOrigin = normalizeServerOrigin(rawOrigin);
  const spaceId = ctx.payload.spaceId;
  const customPath = typeof ctx.payload.locationCasPath === 'string' && ctx.payload.locationCasPath.startsWith('/api/')
    ? ctx.payload.locationCasPath
    : '';
  const apiPath = customPath || (spaceId
    ? `/api/v1/spaces/${encodeURIComponent(spaceId)}/workspaces/location-cas`
    : '/api/v1/workspaces/location-cas');
  return new URL(apiPath, serverOrigin).toString();
}

/** @param {any} parsed @param {string} fallback */
function extractCasErrorMessage(parsed, fallback) {
  const errObj = isPlainObject(parsed?.error) ? parsed.error : null;
  if (typeof errObj?.message === 'string' && errObj.message) return errObj.message;
  if (typeof parsed?.error === 'string' && parsed.error) return parsed.error;
  return fallback;
}

/** @param {Response} response @param {any} parsed @param {string} targetHostId */
function parseLocationCasResponse(response, parsed, targetHostId) {
  if (response.status === 409) {
    const msg = extractCasErrorMessage(parsed, 'Multi-host workspace takeover CAS conflict (409)');
    const currentLocation = parsed?.currentLocation ?? parsed?.error?.details ?? null;
    throw Object.assign(createCloudError('MOVE_LOCATION_CAS_CONFLICT', msg), { status: 409, currentLocation });
  }
  if (!response.ok || parsed?.ok === false) {
    const code = typeof parsed?.error?.code === 'string' ? parsed.error.code : 'MOVE_LOCATION_CAS_FAILED';
    const msg = extractCasErrorMessage(parsed, `Remote location CAS failed with HTTP ${response.status}`);
    throw Object.assign(createCloudError(code, msg), { status: response.status });
  }
  const data = parsed?.ok === true && isPlainObject(parsed.data)
    ? parsed.data
    : (isPlainObject(parsed) ? parsed : {});
  // A node without location CAS can serve its landing page with HTTP 200.
  // Never manufacture confirmation from the host we asked for.
  if (data.hostId !== targetHostId || data.committed === false) {
    throw createCloudError('MOVE_TARGET_REJECTED', 'The destination did not confirm the requested workspace host');
  }
  return { remoteCommitted: true, hostId: data.hostId, location: data };
}

/**
 * Commit a multi-host workspace takeover location CAS to Wisle-Cloud.
 * Sends `expectedHostId`, `expectedGeneration`, and `authEpoch` and maps HTTP 409
 * to `MOVE_LOCATION_CAS_CONFLICT` so the caller atomically rolls back local staging.
 * @param {Record<string, any>} deps
 * @param {Record<string, any>} ctx
 */
async function commitRemoteWorkspaceLocationCas(deps, ctx) {
  const url = resolveLocationCasEndpoint(deps, ctx);
  await assertUrlNotBlockedControlOrigin(url, {
    blockedOrigins: deps.blockedControlOrigins,
    lookupImpl: deps.lookupHost,
  });
  const fetchImpl = typeof deps.fetchImpl === 'function' ? deps.fetchImpl : fetch;
  /** @type {Record<string, string>} */
  const headers = {
    Accept: 'application/json',
    'Content-Type': 'application/json',
    'Idempotency-Key': ctx.genCtx.requestId,
  };
  if (ctx.liveAuth.accessToken) headers.Authorization = `Bearer ${ctx.liveAuth.accessToken}`;
  const body = {
    moveId: ctx.genCtx.moveId,
    requestId: ctx.genCtx.requestId,
    workspaceRef: ctx.genCtx.workspaceRef,
    targetWorkspaceRef: ctx.targetWorkspaceRef,
    sourceMachineRef: ctx.genCtx.sourceMachineRef,
    targetMachineRef: ctx.genCtx.targetMachineRef,
    expectedHostId: ctx.expectedHostId,
    targetHostId: ctx.targetHostId,
    expectedGeneration: ctx.capturedGeneration,
    nextGeneration: ctx.nextGeneration,
    authEpoch: ctx.liveAuth.authEpoch,
    manifestSha256: ctx.manifestSha256,
  };
  let response;
  try {
    response = await fetchImpl(url, {
      method: 'POST',
      headers,
      body: JSON.stringify(body),
      redirect: 'manual',
      signal: AbortSignal.timeout(15_000),
    });
  } catch (error) {
    throw createCloudError('MOVE_LOCATION_CAS_FAILED', `Remote location CAS request failed: ${errorMessageOf(error)}`);
  }
  if (response.status >= 300 && response.status < 400) {
    throw Object.assign(
      createCloudError('SSRF_REDIRECT_BLOCKED', `Remote location CAS redirect (HTTP ${response.status}) is blocked (fail-closed)`),
      { status: response.status, location: response.headers.get('location') || '' },
    );
  }
  const parsed = /** @type {any} */ (await response.json().catch(() => null));
  return parseLocationCasResponse(response, parsed, ctx.targetHostId);
}

/**
 * Normalize `moveId` strictly so it can safely name a dedicated staging directory.
 * @param {unknown} rawMoveId
 * @returns {string}
 */
function resolveMoveId(rawMoveId) {
  if (rawMoveId === undefined || rawMoveId === null || rawMoveId === '') {
    return `move_${crypto.randomUUID().replaceAll('-', '').slice(0, 16)}`;
  }
  const clean = normalizeNonEmptyId(rawMoveId, 'moveId', 96);
  if (!SAFE_MOVE_ID_RE.test(clean)) {
    throw createCloudError('VALIDATION_ERROR', 'moveId must match /^[A-Za-z0-9_-]{1,96}$/');
  }
  return clean;
}

/**
 * Compute canonical digest of a workspace move specification for `requestId` idempotency.
 * @param {Record<string, any>} payload
 * @param {string} scope
 * @param {number} authEpoch
 * @returns {string}
 */
function computeMoveSpecDigest(payload, scope, authEpoch) {
  return sha256Hex(Buffer.from(JSON.stringify({
    scope, authEpoch,
    targetHostId: payload.targetHostId || null,
    sourceMachineRef: payload.sourceMachineRef,
    targetMachineRef: payload.targetMachineRef,
    workspaceRef: payload.workspaceRef,
    sourcePath: payload.sourcePath || null,
    targetWorkspaceRef: payload.targetWorkspaceRef || null,
    sessionId: payload.sessionId || null,
  }), 'utf8'));
}

/**
 * Compute canonical SHA-256 digest of a staging manifest (excluding self-digest field).
 * @param {Record<string, any>} manifestBody
 * @returns {string}
 */
function computeMoveManifestSha256(manifestBody) {
  const { manifestSha256: _omit, ...canonical } = manifestBody;
  return sha256Hex(Buffer.from(JSON.stringify(canonical), 'utf8'));
}

/** @param {string} stagingRoot @param {string} moveId */
async function createMoveStagingDir(stagingRoot, moveId) {
  const root = path.resolve(stagingRoot);
  const parent = path.join(root, STAGING_DIR_NAME);
  await fs.promises.mkdir(parent, { recursive: true });
  assertNoSymlinkSegmentsUnder(root, parent);
  const dir = path.join(parent, moveId);
  // Never adopt another move's retained files, including a previous keepStaging receipt.
  await fs.promises.mkdir(dir);
  return dir;
}

/**
 * Stage packed buffers into `<stagingRoot>/.wisle-move-staging/<moveId>` with `move-manifest.json`.
 * Never writes into any live production workspace directory.
 * @param {{
 *   stagingDir: string,
 *   moveId: string,
 *   requestId: string,
 *   sourceMachineRef: string,
 *   targetMachineRef: string,
 *   workspaceRef: unknown,
 *   sourceGeneration: number,
 *   artifacts: Array<{ role: string, relPath: string, buffer: Buffer, meta?: Record<string, any> }>,
 *   now: () => number,
 * }} params
 */
async function writeStagingPackage(params) {
  const { stagingDir } = params;

  /** @type {Array<{ role: string, relPath: string, bytes: number, sha256: string, meta?: Record<string, any> }>} */
  const manifestArtifacts = [];
  for (const item of params.artifacts) {
    const cleanRel = String(item.relPath || '').replaceAll('\\', '/').replace(/^\/+/, '');
    if (!cleanRel || cleanRel.split('/').includes('..') || cleanRel.includes('\0')) {
      throw createCloudError('VALIDATION_ERROR', `Unsafe staging artifact path: ${item.relPath}`);
    }
    const targetFile = path.join(stagingDir, cleanRel);
    const { safePath } = assertNoSymlinkSegmentsUnder(stagingDir, targetFile, { forbidTargetDirectory: true });
    await fs.promises.mkdir(path.dirname(safePath), { recursive: true });
    await atomicWriteFile(safePath, item.buffer, { encoding: null, mode: 0o600 });
    manifestArtifacts.push({
      role: item.role,
      relPath: cleanRel,
      bytes: item.buffer.byteLength,
      sha256: sha256Hex(item.buffer),
      ...(item.meta ? { meta: item.meta } : {}),
    });
  }

  const manifestBody = {
    version: 1,
    moveId: params.moveId,
    requestId: params.requestId,
    sourceMachineRef: params.sourceMachineRef,
    targetMachineRef: params.targetMachineRef,
    workspaceRef: params.workspaceRef,
    sourceGeneration: params.sourceGeneration,
    createdAtMs: params.now(),
    artifacts: manifestArtifacts,
  };
  const manifestSha256 = computeMoveManifestSha256(manifestBody);
  const fullManifest = { ...manifestBody, manifestSha256 };
  const manifestFile = path.join(stagingDir, 'move-manifest.json');
  await atomicWriteFile(manifestFile, `${JSON.stringify(fullManifest, null, 2)}\n`, { encoding: 'utf8', mode: 0o600 });
  return { manifest: fullManifest, manifestSha256 };
}

/**
 * Verify a single staged artifact entry (no traversal/symlink, byte length, SHA-256, and bundle integrity).
 * @param {string} stagingDir
 * @param {unknown} entry
 */
async function verifySingleStagedArtifact(stagingDir, entry) {
  if (!isPlainObject(entry) || typeof entry.relPath !== 'string' || typeof entry.sha256 !== 'string') {
    throw createCloudError('MOVE_STAGING_DIGEST_MISMATCH', 'Staging manifest contains invalid artifact descriptor');
  }
  const cleanRel = entry.relPath.replaceAll('\\', '/');
  if (cleanRel.startsWith('/') || cleanRel.split('/').includes('..')) {
    throw createCloudError('MOVE_STAGING_DIGEST_MISMATCH', `Staging artifact escapes root: ${entry.relPath}`);
  }
  const candidate = path.join(stagingDir, cleanRel);
  const { safePath, targetStat } = assertNoSymlinkSegmentsUnder(stagingDir, candidate, { forbidTargetDirectory: true });
  if (!targetStat || !targetStat.isFile()) {
    throw createCloudError('MOVE_STAGING_DIGEST_MISMATCH', `Staged artifact missing: ${cleanRel}`);
  }
  const bytes = await fs.promises.readFile(safePath);
  if (Number.isInteger(entry.bytes) && bytes.byteLength !== entry.bytes) {
    throw createCloudError('MOVE_STAGING_DIGEST_MISMATCH', `Staged artifact size mismatch for ${cleanRel}`);
  }
  if (!constantTimeEqual(sha256Hex(bytes), entry.sha256)) {
    throw createCloudError('MOVE_STAGING_DIGEST_MISMATCH', `Staged artifact SHA-256 mismatch for ${cleanRel}`);
  }
  if (entry.role === 'session-bundle') {
    const parsedBundle = JSON.parse(bytes.toString('utf8'));
    if (
      !isPlainObject(parsedBundle)
      || !isPlainObject(parsedBundle.manifest)
      || typeof parsedBundle.bundleSha256 !== 'string'
      || !constantTimeEqual(computeBundleSha256(parsedBundle.manifest), parsedBundle.bundleSha256)
    ) {
      throw createCloudError('MOVE_STAGING_DIGEST_MISMATCH', 'Staged Portable Session Bundle SHA-256 mismatch');
    }
  }
}

/**
 * Re-read and verify every artifact and manifest SHA-256 digest inside `stagingDir`.
 * Throws `MOVE_STAGING_DIGEST_MISMATCH` on any missing, tampered, or size-mismatched file.
 * @param {string} stagingDir
 * @param {string} expectedManifestSha256
 * @returns {Promise<{ manifest: Record<string, any>, verifiedCount: number }>}
 */
async function verifyStagedPackageDigests(stagingDir, expectedManifestSha256) {
  const manifestPath = path.join(stagingDir, 'move-manifest.json');
  let rawManifest;
  try {
    const checked = assertNoSymlinkSegmentsUnder(stagingDir, manifestPath, { forbidTargetDirectory: true });
    rawManifest = JSON.parse(await fs.promises.readFile(checked.safePath, 'utf8'));
  } catch (err) {
    throw createCloudError('MOVE_STAGING_DIGEST_MISMATCH', `Failed to read staging manifest: ${err instanceof Error ? err.message : String(err)}`);
  }
  if (!isPlainObject(rawManifest) || !Array.isArray(rawManifest.artifacts)) {
    throw createCloudError('MOVE_STAGING_DIGEST_MISMATCH', 'Staging manifest is malformed');
  }
  const recomputedManifestSha = computeMoveManifestSha256(rawManifest);
  if (
    typeof rawManifest.manifestSha256 !== 'string'
    || !constantTimeEqual(rawManifest.manifestSha256, expectedManifestSha256)
    || !constantTimeEqual(recomputedManifestSha, expectedManifestSha256)
  ) {
    throw createCloudError('MOVE_STAGING_DIGEST_MISMATCH', 'Staging manifest SHA-256 verification failed');
  }
  for (const entry of rawManifest.artifacts) {
    await verifySingleStagedArtifact(stagingDir, entry);
  }
  return { manifest: rawManifest, verifiedCount: rawManifest.artifacts.length };
}

/**
 * Collect git packfile, portable session bundle, and optional extra artifacts during Phase 1.
 * @param {Record<string, any>} deps
 * @param {Record<string, any>} payload
 * @param {string} moveId
 */
async function packMoveArtifacts(deps, payload, moveId) {
  /** @type {Array<{ role: string, relPath: string, buffer: Buffer, meta?: Record<string, any> }>} */
  const artifacts = [];
  if (typeof deps.packGitSnapshot === 'function') {
    const snap = await deps.packGitSnapshot({ moveId, payload });
    if (snap && Buffer.isBuffer(snap.packBuffer)) {
      artifacts.push({
        role: 'git-pack',
        relPath: 'git.pack',
        buffer: snap.packBuffer,
        meta: {
          snapshotId: snap.snapshotId || moveId,
          snapshotCommitSha: snap.snapshotCommitSha || null,
          baseSha: snap.baseSha || null,
          bundleSha256: snap.bundleSha256 || sha256Hex(snap.packBuffer),
        },
      });
    }
  } else if (typeof payload.sourcePath === 'string' && payload.sourcePath.trim() && deps.workspaceAuthority) {
    const snapshot = {
      repoPath: payload.sourcePath.trim(),
      snapshotId: `move_${crypto.randomUUID()}`,
      workspaceAuthority: deps.workspaceAuthority,
    };
    const snap = await handoffSnapshot.captureSnapshot(snapshot);
    await handoffSnapshot.releaseSnapshot({ ...snapshot, expectedOid: snap.snapshotCommitSha });
    artifacts.push({
      role: 'git-pack',
      relPath: 'git.pack',
      buffer: snap.packBuffer,
      meta: {
        snapshotId: snap.snapshotId,
        snapshotCommitSha: snap.snapshotCommitSha,
        baseSha: snap.baseSha,
        bundleSha256: snap.bundleSha256,
      },
    });
  }

  if (typeof deps.packSessionBundle === 'function') {
    const bundle = await deps.packSessionBundle({ moveId, payload });
    if (bundle) {
      artifacts.push({
        role: 'session-bundle',
        relPath: 'session-bundle.json',
        buffer: Buffer.from(JSON.stringify(bundle), 'utf8'),
        meta: { bundleSha256: bundle.bundleSha256 || null },
      });
    }
  } else if (typeof payload.sessionId === 'string' && payload.sessionId.trim()) {
    const bundle = await packLocalSessionToBundleAsync({
      dshHome: deps.dshHome,
      sessionId: payload.sessionId.trim(),
      cwd: typeof payload.sourcePath === 'string' ? payload.sourcePath : undefined,
      now: deps.now,
    });
    artifacts.push({
      role: 'session-bundle',
      relPath: 'session-bundle.json',
      buffer: Buffer.from(JSON.stringify(bundle), 'utf8'),
      meta: { bundleSha256: bundle.bundleSha256 },
    });
  }

  if (artifacts.length === 0) {
    const descriptor = Buffer.from(JSON.stringify({
      moveId,
      workspaceRef: payload.workspaceRef,
      sourceMachineRef: payload.sourceMachineRef,
      targetMachineRef: payload.targetMachineRef,
    }), 'utf8');
    artifacts.push({ role: 'workspace-descriptor', relPath: 'workspace-descriptor.json', buffer: descriptor });
  }
  return artifacts;
}

/**
 * Create a two-phase Staging + Auth-Epoch Pre-Publish Fence CAS coordinator for `bot_workspace_move`.
 *
 * Lifecycle:
 * 1. Drain source writes & freeze source session.
 * 2. Pack Git packfile + Portable Session Bundle into a SHA-256 digest manifest.
 * 3. Write into a `moveId`-dedicated staging dir (never touching live production dirs) and verify every digest.
 * 4. Acquire the serial `authEpochFence`, CAS-check `authEpoch`/account and `sourceGeneration`, and commit atomically.
 * 5. On any digest mismatch, account switch/sign-out, or generation drift, abort commit and reclaim staging dir.
 * @param {{
 *   stagingRoot: string,
 *   getAuthState: () => Record<string, any>,
 *   authEpochFence?: ReturnType<typeof createAuthEpochFence>,
 *   getSourceGeneration?: (ctx: Record<string, any>) => Promise<number> | number,
 *   drainSourceWrites?: (ctx: Record<string, any>) => Promise<void> | void,
 *   freezeSourceSession?: (ctx: Record<string, any>) => Promise<{ unfreeze?: () => Promise<void> | void } | void> | { unfreeze?: () => Promise<void> | void } | void,
 *   packGitSnapshot?: (ctx: Record<string, any>) => Promise<any>,
 *   packSessionBundle?: (ctx: Record<string, any>) => Promise<any>,
 *   stageToTarget?: (ctx: Record<string, any>) => Promise<void> | void,
 *   verifyStaging?: (ctx: Record<string, any>) => Promise<void> | void,
 *   commitTargetLocation?: (ctx: Record<string, any>) => Promise<Record<string, any> | void> | Record<string, any> | void,
 *   fetchImpl?: typeof fetch,
 *   blockedControlOrigins?: string[] | (() => string[]),
 *   lookupHost?: (host: string, opts?: any) => Promise<any>,
 *   getActiveSpaceId?: () => string | null,
 *   locationCasOrigin?: string,
 *   commitRemoteLocation?: boolean,
 *   workspaceAuthority?: any,
 *   dshHome?: string,
 *   now?: () => number,
 * }} deps
 */
function createWorkspaceMoveCoordinator(deps) {
  if (!deps || typeof deps.stagingRoot !== 'string' || !deps.stagingRoot.trim()) {
    throw createCloudError('VALIDATION_ERROR', 'createWorkspaceMoveCoordinator requires stagingRoot');
  }
  if (typeof deps.getAuthState !== 'function') {
    throw createCloudError('VALIDATION_ERROR', 'createWorkspaceMoveCoordinator requires getAuthState');
  }
  const now = typeof deps.now === 'function' ? deps.now : () => Date.now();
  const authEpochFence = deps.authEpochFence || createAuthEpochFence();
  /** @type {Map<string, number>} */
  const generations = new Map();
  /** @type {Map<string, { specDigest: string, result: Record<string, any> }>} */
  const committedByRequestId = new Map();
  /** @type {Map<string, { specDigest: string, promise: Promise<Record<string, any>> }>} */
  const inFlightByRequestId = new Map();
  /** @type {Set<string>} */
  const activeMoveIds = new Set();

  /** @param {Record<string, any>} ctx @param {string} generationKey */
  async function readSourceGeneration(ctx, generationKey) {
    if (typeof deps.getSourceGeneration === 'function') {
      return Number(await deps.getSourceGeneration(ctx));
    }
    return generations.get(generationKey) ?? 1;
  }

  /** @param {Record<string, any>} payload */
  function validateMoveInput(payload) {
    if (!isPlainObject(payload)) throw createCloudError('VALIDATION_ERROR', 'moveWorkspace payload must be an object');
    const requestId = normalizeNonEmptyId(payload.requestId, 'requestId', 128);
    const sourceMachineRef = normalizeNonEmptyId(payload.sourceMachineRef, 'sourceMachineRef', 160);
    const targetMachineRef = normalizeNonEmptyId(payload.targetMachineRef, 'targetMachineRef', 160);
    if (payload.workspaceRef === undefined || payload.workspaceRef === null || payload.workspaceRef === '') {
      throw createCloudError('VALIDATION_ERROR', 'workspaceRef is required');
    }
    const capturedAuth = normalizeAuthState(deps.getAuthState());
    const activeSpaceId = deps.getActiveSpaceId?.() || '';
    const explicitSpace = typeof payload.spaceId === 'string' ? payload.spaceId.trim() : '';
    const spaceId = explicitSpace || activeSpaceId;
    const normalizedPayload = { ...payload, requestId, sourceMachineRef, targetMachineRef, spaceId };
    const scope = JSON.stringify([capturedAuth.serverOrigin, capturedAuth.accountId, activeSpaceId, spaceId]);
    return {
      requestId, sourceMachineRef, targetMachineRef, payload: normalizedPayload, capturedAuth, activeSpaceId,
      generationKey: JSON.stringify([scope, sourceMachineRef, payload.workspaceRef]),
      specDigest: computeMoveSpecDigest(normalizedPayload, scope, capturedAuth.authEpoch),
    };
  }

  /** @param {Record<string, any>} payload */
  async function moveWorkspace(payload) {
    const request = validateMoveInput(payload);
    const { requestId, specDigest } = request;
    const prevCommit = committedByRequestId.get(requestId);
    if (prevCommit) {
      if (prevCommit.specDigest !== specDigest) {
        throw createCloudError('REQUEST_ID_CONFLICT', `requestId ${requestId} was already committed with a different move spec`);
      }
      return { ...prevCommit.result, idempotent: true };
    }
    const inflight = inFlightByRequestId.get(requestId);
    if (inflight) {
      if (inflight.specDigest !== specDigest) {
        throw createCloudError('REQUEST_ID_CONFLICT', `requestId ${requestId} is already in flight with a different move spec`);
      }
      return { ...(await inflight.promise), idempotent: true };
    }
    const moveId = resolveMoveId(payload.moveId);
    if (activeMoveIds.has(moveId)) {
      throw createCloudError('MOVE_ID_CONFLICT', `moveId ${moveId} is already in flight`);
    }
    activeMoveIds.add(moveId);
    const runPromise = executeWorkspaceMove({ ...request, moveId });
    inFlightByRequestId.set(requestId, { specDigest, promise: runPromise });
    try {
      return await runPromise;
    } finally {
      if (inFlightByRequestId.get(requestId)?.promise === runPromise) {
        inFlightByRequestId.delete(requestId);
      }
      activeMoveIds.delete(moveId);
    }
  }

  /** @param {Record<string, any>} ctx */
  function assertPublishAvailable({ payload, capturedAuth }) {
    if (payload.expectedAuthEpoch !== undefined && capturedAuth.authEpoch !== payload.expectedAuthEpoch) {
      throw createCloudError('MOVE_AUTH_EPOCH_CONFLICT', `Expected authEpoch ${payload.expectedAuthEpoch}, current is ${capturedAuth.authEpoch}`);
    }
    if (typeof deps.commitTargetLocation !== 'function'
        && (!(capturedAuth.serverOrigin || deps.locationCasOrigin)
          || !(payload.expectedHostId || payload.commitRemoteLocation === true || deps.commitRemoteLocation === true))) {
      throw createCloudError('MOVE_TARGET_UNAVAILABLE', 'No destination can publish this workspace');
    }
  }

  /** @param {Record<string, any>} ctx */
  function currentMoveAuth({ capturedAuth, activeSpaceId }) {
    const liveAuth = normalizeAuthState(deps.getAuthState());
    assertAuthEpochCasUnchanged(capturedAuth, liveAuth);
    if ((deps.getActiveSpaceId?.() || '') !== activeSpaceId) {
      throw createCloudError('MOVE_AUTH_EPOCH_CONFLICT', 'Active Space changed before workspace publication');
    }
    return liveAuth;
  }

  /** @param {Record<string, any>} ctx */
  async function executeWorkspaceMove(ctx) {
    const { payload, requestId, moveId, sourceMachineRef, targetMachineRef, specDigest } = ctx;
    assertPublishAvailable(ctx);
    const genCtx = { moveId, requestId, sourceMachineRef, targetMachineRef, workspaceRef: payload.workspaceRef };
    const capturedGeneration = await readSourceGeneration(genCtx, ctx.generationKey);
    const expectedGen = payload.expectedGeneration !== undefined
      ? payload.expectedGeneration
      : payload.expectedSourceGeneration;
    if (expectedGen !== undefined && capturedGeneration !== expectedGen) {
      throw createCloudError('MOVE_SOURCE_GENERATION_CONFLICT', `Expected source generation ${expectedGen}, current is ${capturedGeneration}`);
    }

    /** @type {{ unfreeze?: () => Promise<void> | void } | null} */
    let freezeHandle = null;
    /** @type {string | null} */
    let stagingDir = null;
    let committed = false;
    try {
      if (typeof deps.drainSourceWrites === 'function') await deps.drainSourceWrites({ ...genCtx, sourcePath: payload.sourcePath });
      if (typeof deps.freezeSourceSession === 'function') {
        const res = await deps.freezeSourceSession({ ...genCtx, sourcePath: payload.sourcePath });
        if (res && typeof res === 'object') freezeHandle = res;
      }
      const artifacts = await packMoveArtifacts({ ...deps, now }, payload, moveId);
      stagingDir = await createMoveStagingDir(deps.stagingRoot, moveId);
      const staged = await writeStagingPackage({
        stagingDir, moveId, requestId, sourceMachineRef, targetMachineRef,
        workspaceRef: payload.workspaceRef, sourceGeneration: capturedGeneration, artifacts, now,
      });
      if (typeof deps.stageToTarget === 'function') {
        currentMoveAuth(ctx);
        await deps.stageToTarget({ moveId, requestId, stagingDir, manifest: staged.manifest, manifestSha256: staged.manifestSha256, payload });
      }
      const verified = await verifyStagedPackageDigests(stagingDir, staged.manifestSha256);
      if (typeof deps.verifyStaging === 'function') {
        await deps.verifyStaging({ moveId, requestId, stagingDir, manifest: verified.manifest, manifestSha256: staged.manifestSha256 });
      }
      const commitOutcome = await commitWithAuthEpochFence({
        ...ctx, genCtx, capturedGeneration, stagingDir, verified, manifestSha256: staged.manifestSha256,
      });
      committed = true;
      committedByRequestId.set(requestId, { specDigest, result: commitOutcome });
      if (!(/** @type {Record<string, any>} */ (commitOutcome)).keepStaging && stagingDir) await safeRemove(stagingDir);
      return commitOutcome;
    } finally {
      if (!committed && stagingDir) await safeRemove(stagingDir);
      if (freezeHandle && typeof freezeHandle.unfreeze === 'function') {
        try { await freezeHandle.unfreeze(); } catch { /* Best-effort source session unfreeze after move completion or abort. */ }
      }
    }
  }

  /** @param {Record<string, any>} ctx */
  async function commitWithAuthEpochFence(ctx) {
    const { genCtx, capturedGeneration, stagingDir, verified, manifestSha256, payload } = ctx;
    return await authEpochFence.run(async () => {
      const liveGeneration = await readSourceGeneration(genCtx, ctx.generationKey);
      const liveAuth = currentMoveAuth(ctx);
      if (liveGeneration !== capturedGeneration) {
        throw createCloudError(
          'MOVE_SOURCE_GENERATION_CONFLICT',
          `Source generation drifted before publish (expected ${capturedGeneration}, got ${liveGeneration})`,
        );
      }
      const nextGeneration = capturedGeneration + 1;
      const targetWorkspaceRef = payload.targetWorkspaceRef ?? payload.workspaceRef;
      const expectedHostId = typeof payload.expectedHostId === 'string' && payload.expectedHostId.trim()
        ? payload.expectedHostId.trim()
        : genCtx.sourceMachineRef;
      const targetHostId = typeof payload.targetHostId === 'string' && payload.targetHostId.trim()
        ? payload.targetHostId.trim()
        : genCtx.targetMachineRef;
      /** @type {Record<string, any> | void} */
      let published;
      if (typeof deps.commitTargetLocation === 'function') {
        published = await deps.commitTargetLocation({
          ...genCtx,
          stagingDir,
          targetWorkspaceRef,
          expectedHostId,
          targetHostId,
          expectedGeneration: capturedGeneration,
          previousGeneration: capturedGeneration,
          generation: nextGeneration,
          authEpoch: liveAuth.authEpoch,
          manifest: verified.manifest,
          manifestSha256,
        });
      } else {
        published = await commitRemoteWorkspaceLocationCas(deps, {
          genCtx,
          liveAuth,
          payload,
          targetWorkspaceRef,
          expectedHostId,
          targetHostId,
          capturedGeneration,
          nextGeneration,
          manifestSha256,
        });
      }
      if (published && (published.ok === false || published.committed === false)) {
        throw createCloudError('MOVE_TARGET_REJECTED', 'The destination did not commit this workspace');
      }
      if (typeof deps.getSourceGeneration !== 'function') generations.set(ctx.generationKey, nextGeneration);
      return {
        ok: true,
        status: 'committed',
        ...genCtx,
        targetWorkspaceRef,
        expectedHostId,
        targetHostId,
        previousGeneration: capturedGeneration,
        generation: nextGeneration,
        authEpoch: liveAuth.authEpoch,
        manifestSha256,
        verifiedArtifacts: verified.verifiedCount,
        ...(isPlainObject(published) ? published : {}),
      };
    });
  }

  return {
    moveWorkspace,
    authEpochFence,
    getStagingPathForMove: (/** @type {string} */ moveId) => path.join(path.resolve(deps.stagingRoot), STAGING_DIR_NAME, resolveMoveId(moveId)),
  };
}

module.exports = {
  createWorkspaceMoveCoordinator,
};
