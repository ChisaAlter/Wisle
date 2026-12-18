'use strict';

/**
 * Immutable Root Manifest construction/verification and isolated local staging
 * hydration / read-back verification / atomic activation / discard for
 * Unified Execution Switch (`portable-bundle*.js`).
 */

const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const zlib = require('node:zlib');
const CONTRACT = require('../../shared/execution-switch-contract.json');
const { tryGetDesktopDshHome } = require('../../shared/dsh-home');
const { atomicWriteFileSync, renameWithRetrySync, safeRemoveSync } = require('../../shared/fs-safe');
const { createCloudError, isPlainObject } = require('./crypto-envelope');
const {
  assertNoSymlinkSegmentsUnder,
  assertSafeLeafFilename,
  assertSafeRelativeSubdir,
  assertSafeSha256,
  computeBundleSha256,
  decodeSessionLogBytes,
  decodeStrictBase64,
  encodeSegment,
  encodeSessionLogZstd,
  projectKey,
  sha256EqualHex,
  sha256Hex,
} = require('./portable-bundle-jsonl');
const {
  buildRestoredSessionHeader,
  normalizeSessionIdMap,
  serializeEventsWithRemap,
} = require('./portable-bundle-lineage');
const {
  applyStagedWorkspaceToLocal,
  detectLocalWorkspaceConflicts,
  verifyAndUnpackWorkspaceSnapshot,
} = require('./workspace-sync');

const BUNDLE_VERSION = '1.0';
const STAGING_ROOT_NAME = '.wisle-switch-staging';
const SAFE_ID_RE = /^[A-Za-z0-9_-]{1,128}$/;
const MAX_COMPRESSED_BYTES = 32 * 1024 * 1024;
const MAX_UNCOMPRESSED_BYTES = 64 * 1024 * 1024;
const MAX_ATTACHMENT_COUNT = 128;
const MAX_SINGLE_ATTACHMENT_BYTES = 16 * 1024 * 1024;
const MAX_TOTAL_ATTACHMENT_BYTES = 64 * 1024 * 1024;

/** @param {unknown} v @returns {Record<string, any> | null} */
function asObj(v) {
  return isPlainObject(v) ? /** @type {Record<string, any>} */ (v) : null;
}

/** @param {unknown} raw @returns {string | null} */
function pickTrimmedOrNull(raw) {
  return typeof raw === 'string' && raw.trim() ? raw.trim() : null;
}

/** @param {string | undefined} rawDshHome */
function resolveDshHomeOrThrow(rawDshHome) {
  const dshHome = rawDshHome ? path.resolve(rawDshHome) : tryGetDesktopDshHome();
  if (!dshHome) throw createCloudError('DSH_HOME_UNAVAILABLE', 'Desktop DSH_HOME is not available');
  return dshHome;
}

/** @param {unknown} raw @param {string} label */
function requireNonEmptyStr(raw, label) {
  if (typeof raw !== 'string' || !raw.trim()) {
    throw createCloudError('VALIDATION_ERROR', `${label} is required`);
  }
  return raw.trim();
}

/** @param {unknown} raw */
function normalizeManifestSessionEntry(raw) {
  const entry = asObj(raw);
  if (!entry) throw createCloudError('VALIDATION_ERROR', 'Root manifest session entry must be an object');
  const logicalSessionId = requireNonEmptyStr(entry.logicalSessionId, 'sessions[].logicalSessionId');
  const rawSessionId = requireNonEmptyStr(entry.rawSessionId, 'sessions[].rawSessionId');
  if (!Number.isInteger(entry.tailSeq) || Number(entry.tailSeq) < -1) {
    throw createCloudError('VALIDATION_ERROR', 'sessions[].tailSeq must be an integer >= -1');
  }
  const bundleSha256 = assertSafeSha256(String(entry.bundleSha256 || ''), 'sessions[].bundleSha256');
  const rawAttachments = Array.isArray(entry.attachments) ? entry.attachments : [];
  const attachments = rawAttachments.map((rawAtt) => {
    const att = asObj(rawAtt);
    if (!att) throw createCloudError('VALIDATION_ERROR', 'sessions[].attachments[] must be an object');
    return {
      sha256: assertSafeSha256(String(att.sha256 || ''), 'sessions[].attachments[].sha256'),
      bytes: Number.isInteger(att.bytes) && Number(att.bytes) >= 0 ? Number(att.bytes) : 0,
      kind: att.kind === 'file' ? 'file' : 'image',
    };
  });
  return {
    logicalSessionId,
    rawSessionId,
    tailSeq: Number(entry.tailSeq),
    bundleSha256,
    eventCount: Number.isInteger(entry.eventCount) && Number(entry.eventCount) >= 0 ? Number(entry.eventCount) : 0,
    attachments,
  };
}

/**
 * Build a content-addressable Immutable Root Manifest conforming to G0 `rootManifest.requiredFields`.
 * @param {{
 *   operationId: string,
 *   sourceEpoch: number,
 *   parentRootDigest?: string | null,
 *   watermarks?: Record<string, any>,
 *   sessions: Array<Record<string, any>>,
 *   whaleDomain?: Record<string, any> | null,
 * }} params
 */
function buildImmutableRootManifest(params) {
  if (!asObj(params)) {
    throw createCloudError('VALIDATION_ERROR', 'buildImmutableRootManifest params must be an object');
  }
  const operationId = requireNonEmptyStr(params.operationId, 'operationId');
  if (!Number.isInteger(params.sourceEpoch) || Number(params.sourceEpoch) < 1) {
    throw createCloudError('VALIDATION_ERROR', 'sourceEpoch must be a positive integer');
  }
  const parentRootDigest = params.parentRootDigest === undefined || params.parentRootDigest === null
    ? null
    : assertSafeSha256(String(params.parentRootDigest), 'parentRootDigest');
  if (!Array.isArray(params.sessions)) {
    throw createCloudError('VALIDATION_ERROR', 'sessions must be an array');
  }
  /** @type {Record<string, any>} */
  const manifest = {
    specVersion: CONTRACT.rootManifest.specVersion,
    operationId,
    sourceEpoch: Number(params.sourceEpoch),
    parentRootDigest,
    watermarks: asObj(params.watermarks) ? { ...params.watermarks } : {},
    sessions: params.sessions.map(normalizeManifestSessionEntry),
  };
  if (params.whaleDomain !== undefined && params.whaleDomain !== null) {
    if (!asObj(params.whaleDomain)) {
      throw createCloudError('VALIDATION_ERROR', 'whaleDomain must be a plain object when provided');
    }
    manifest.whaleDomain = params.whaleDomain;
  }
  return manifest;
}

/**
 * Validate an Immutable Root Manifest against G0 contract required fields and compute its digest.
 * @param {Record<string, any>} manifest
 * @param {string} [expectedDigest]
 * @returns {string}
 */
function validateImmutableRootManifest(manifest, expectedDigest) {
  const m = asObj(manifest);
  if (!m) throw createCloudError('VALIDATION_ERROR', 'Root manifest must be a plain object');
  for (const field of CONTRACT.rootManifest.requiredFields) {
    if (!Object.prototype.hasOwnProperty.call(m, field) || m[field] === undefined) {
      throw createCloudError('VALIDATION_ERROR', `Root manifest missing required field: ${field}`);
    }
  }
  if (m.specVersion !== CONTRACT.rootManifest.specVersion) {
    throw createCloudError('VALIDATION_ERROR', `Unsupported root manifest specVersion: ${String(m.specVersion)}`);
  }
  requireNonEmptyStr(m.operationId, 'manifest.operationId');
  if (!Number.isInteger(m.sourceEpoch) || Number(m.sourceEpoch) < 1) {
    throw createCloudError('VALIDATION_ERROR', 'manifest.sourceEpoch must be a positive integer');
  }
  if (m.parentRootDigest !== null) {
    assertSafeSha256(String(m.parentRootDigest), 'manifest.parentRootDigest');
  }
  if (!asObj(m.watermarks)) throw createCloudError('VALIDATION_ERROR', 'manifest.watermarks must be an object');
  if (!Array.isArray(m.sessions)) throw createCloudError('VALIDATION_ERROR', 'manifest.sessions must be an array');
  const digest = computeBundleSha256(m);
  if (expectedDigest !== undefined && expectedDigest !== null) {
    const cleanExpected = assertSafeSha256(String(expectedDigest), 'expectedRootDigest');
    if (!sha256EqualHex(digest, cleanExpected)) {
      throw createCloudError('BUNDLE_INTEGRITY_ERROR', 'Immutable root manifest digest mismatch');
    }
  }
  return digest;
}

/** @param {Record<string, any>} manifest @returns {string} */
function computeRootDigest(manifest) {
  return validateImmutableRootManifest(manifest);
}

/** @param {string} dshHome @param {string} operationId */
function resolveStagingPaths(dshHome, operationId) {
  const cleanOpId = requireNonEmptyStr(operationId, 'operationId');
  const encodedOp = encodeSegment(cleanOpId);
  const stagingRoot = path.join(dshHome, STAGING_ROOT_NAME);
  const opDir = path.join(stagingRoot, encodedOp);
  const activatedMarker = path.join(stagingRoot, `.activated-${encodedOp}.json`);
  assertNoSymlinkSegmentsUnder(dshHome, stagingRoot);
  assertNoSymlinkSegmentsUnder(stagingRoot, opDir);
  return { stagingRoot, opDir, metaPath: path.join(opDir, 'staging-meta.json'), activatedMarker };
}

/** @param {string | undefined} rawCwd */
function validateTargetCwd(rawCwd) {
  if (typeof rawCwd !== 'string' || !rawCwd.trim()) return undefined;
  if (rawCwd.includes('\0')) throw createCloudError('BUNDLE_PATH_TRAVERSAL', 'Null byte in targetCwd');
  const trimmed = rawCwd.trim();
  if (trimmed.split(/[\\/]+/).includes('..')) {
    throw createCloudError('BUNDLE_PATH_TRAVERSAL', 'Path traversal forbidden in targetCwd');
  }
  // Cloud Linux sandbox paths (e.g. `/home/wisle/.dsh/workspace`) must not resolve into fake `C:\home\...` on Windows.
  if (process.platform === 'win32' && trimmed.startsWith('/') && !trimmed.startsWith('//')) {
    return undefined;
  }
  const resolved = path.resolve(trimmed);
  if (!path.isAbsolute(resolved)) throw createCloudError('VALIDATION_ERROR', 'targetCwd must be an absolute path');
  return resolved;
}

/** @param {string | undefined} requested @param {() => number} nowFn */
function pickTargetSessionId(requested, nowFn) {
  if (typeof requested === 'string' && requested.trim()) {
    const clean = requested.trim();
    if (!SAFE_ID_RE.test(clean) || clean.includes('..') || clean.includes('/') || clean.includes('\\')) {
      throw createCloudError('VALIDATION_ERROR', 'localSessionId contains forbidden characters');
    }
    return clean;
  }
  return `wisle_sw_${Math.trunc(nowFn())}_${crypto.randomUUID().slice(0, 8)}`;
}

/** @param {Record<string, any>} bundle */
function decodeVerifiedStagingBundle(bundle) {
  const b = asObj(bundle);
  if (!b) throw createCloudError('VALIDATION_ERROR', 'Bundle payload must be an object');
  const manifest = asObj(b.manifest);
  if (!manifest || manifest.bundleVersion !== BUNDLE_VERSION) {
    throw createCloudError('VALIDATION_ERROR', 'Bundle manifest must declare bundleVersion 1.0');
  }
  const bundleSha256 = assertSafeSha256(String(b.bundleSha256 || ''), 'bundleSha256');
  if (!sha256EqualHex(computeBundleSha256(manifest), bundleSha256)) {
    throw createCloudError('BUNDLE_INTEGRITY_ERROR', 'Bundle SHA-256 verification failed');
  }
  const wsRef = asObj(manifest.workspaceRef);
  if (wsRef?.relativeSubdir !== undefined) assertSafeRelativeSubdir(String(wsRef.relativeSubdir));
  const digest = asObj(manifest.eventsDigest);
  if (!digest || (digest.codec !== 'gzip' && digest.codec !== 'zstd')) {
    throw createCloudError('VALIDATION_ERROR', 'manifest.eventsDigest with gzip/zstd codec is required');
  }
  const rawB64 = b.eventsGzipBase64 ?? b.eventsBase64;
  const compressedBuf = decodeStrictBase64(String(rawB64 || ''), 'eventsGzipBase64', MAX_COMPRESSED_BYTES, 'BUNDLE_TOO_LARGE');
  if (compressedBuf.byteLength !== digest.compressedBytes || !sha256EqualHex(sha256Hex(compressedBuf), String(digest.sha256Compressed))) {
    throw createCloudError('BUNDLE_INTEGRITY_ERROR', 'Compressed events SHA-256 or size mismatch');
  }
  const uncompressed = digest.codec === 'zstd'
    ? zlib.zstdDecompressSync(compressedBuf, { maxOutputLength: MAX_UNCOMPRESSED_BYTES })
    : zlib.gunzipSync(compressedBuf, { maxOutputLength: MAX_UNCOMPRESSED_BYTES });
  if (uncompressed.byteLength !== digest.uncompressedBytes || !sha256EqualHex(sha256Hex(uncompressed), String(digest.sha256Uncompressed))) {
    throw createCloudError('BUNDLE_INTEGRITY_ERROR', 'Uncompressed events SHA-256 or size mismatch');
  }
  const lines = uncompressed.toString('utf8').split('\n').map((l) => l.trim()).filter(Boolean);
  if (Number.isInteger(digest.eventCount) && lines.length !== digest.eventCount) {
    throw createCloudError('BUNDLE_INTEGRITY_ERROR', `Bundle event count mismatch: expected ${digest.eventCount}, got ${lines.length}`);
  }
  /** @type {Array<Record<string, any>>} */
  const parsedEvents = lines.map((line, i) => {
    const parsed = asObj(JSON.parse(line));
    if (!parsed || typeof parsed.type !== 'string') {
      throw createCloudError('BUNDLE_CORRUPT_LOG', `Invalid event record at index ${i}`);
    }
    return parsed;
  });
  return { manifest, bundleSha256, parsedEvents };
}

/** @param {unknown} rawAttachments @param {unknown} rawBlobs */
function decodeVerifiedStagingAttachments(rawAttachments, rawBlobs) {
  const attachments = rawAttachments === undefined ? [] : rawAttachments;
  const blobs = asObj(rawBlobs === undefined ? {} : rawBlobs);
  if (!Array.isArray(attachments) || !blobs) {
    throw createCloudError('VALIDATION_ERROR', 'Invalid bundle attachments or blobs');
  }
  const blobEntries = Object.entries(blobs);
  if (attachments.length > MAX_ATTACHMENT_COUNT || blobEntries.length > MAX_ATTACHMENT_COUNT) {
    throw createCloudError('BUNDLE_TOO_LARGE', `Attachment count exceeds maximum (${MAX_ATTACHMENT_COUNT})`);
  }
  /** @type {Map<string, Buffer>} */
  const decoded = new Map();
  let totalBytes = 0;
  for (const [k, v] of blobEntries) {
    const sha = assertSafeSha256(k, 'blobs key');
    const bytes = decodeStrictBase64(String(v), `blobs[${sha}]`, MAX_SINGLE_ATTACHMENT_BYTES, 'BUNDLE_TOO_LARGE');
    totalBytes += bytes.byteLength;
    if (totalBytes > MAX_TOTAL_ATTACHMENT_BYTES) {
      throw createCloudError('BUNDLE_TOO_LARGE', 'Total attachment bytes exceed limit');
    }
    if (!sha256EqualHex(sha256Hex(bytes), sha)) {
      throw createCloudError('BUNDLE_INTEGRITY_ERROR', `Attachment blob ${sha} failed SHA-256 verification`);
    }
    decoded.set(sha, bytes);
  }
  /** @type {Array<{ sha: string, bucket: string, bytes: Buffer }>} */
  const out = [];
  for (const rawAtt of attachments) {
    const att = asObj(rawAtt);
    if (!att) continue;
    const sha = assertSafeSha256(String(att.sha256 || ''), 'manifest.attachments[].sha256');
    if (att.originalName !== undefined) assertSafeLeafFilename(String(att.originalName));
    const bytes = decoded.get(sha);
    if (!bytes) throw createCloudError('BUNDLE_INTEGRITY_ERROR', `Missing attachment blob ${sha}`);
    if (Number.isInteger(att.bytes) && bytes.byteLength !== att.bytes) {
      throw createCloudError('BUNDLE_INTEGRITY_ERROR', `Attachment ${sha} byte length mismatch`);
    }
    out.push({ sha, bucket: att.kind === 'file' ? 'file-objects' : 'objects', bytes });
  }
  return out;
}

/**
 * Read back a JSONL / Zstd session file from disk and strictly verify header and event count.
 * @param {string} sessionFilePath
 * @param {{ rawSessionId: string, cwd: string, agentPreset?: string | null, eventCount: number }} expected
 */
function readBackAndVerifySessionFile(sessionFilePath, expected) {
  if (!fs.existsSync(sessionFilePath)) {
    throw createCloudError(CONTRACT.errorCodes.verificationFailed, `Session file missing at ${sessionFilePath}`);
  }
  const isZstd = sessionFilePath.endsWith('.zstd');
  const decoded = decodeSessionLogBytes(fs.readFileSync(sessionFilePath), isZstd, MAX_UNCOMPRESSED_BYTES).toString('utf8');
  const lines = decoded.split('\n').map((l) => l.trim()).filter(Boolean);
  if (lines.length === 0) {
    throw createCloudError(CONTRACT.errorCodes.verificationFailed, 'Read-back session log is empty');
  }
  const header = asObj(JSON.parse(lines[0]));
  if (!header || header.type !== 'session' || header.version !== 4) {
    throw createCloudError(CONTRACT.errorCodes.verificationFailed, 'Read-back session header is invalid');
  }
  if (header.id !== expected.rawSessionId) {
    throw createCloudError(CONTRACT.errorCodes.verificationFailed, `Read-back rawSessionId mismatch: ${String(header.id)}`);
  }
  if (header.cwd !== expected.cwd) {
    throw createCloudError(CONTRACT.errorCodes.verificationFailed, `Read-back cwd mismatch: ${String(header.cwd)}`);
  }
  if (expected.agentPreset && header.agentPreset !== expected.agentPreset) {
    throw createCloudError(CONTRACT.errorCodes.verificationFailed, `Read-back agentPreset mismatch: ${String(header.agentPreset)}`);
  }
  const actualEventCount = lines.length - 1;
  if (actualEventCount !== expected.eventCount) {
    throw createCloudError(CONTRACT.errorCodes.verificationFailed, `Read-back eventCount mismatch: expected ${expected.eventCount}, got ${actualEventCount}`);
  }
  for (let i = 1; i < lines.length; i += 1) {
    const evt = asObj(JSON.parse(lines[i]));
    if (!evt || typeof evt.type !== 'string') {
      throw createCloudError(CONTRACT.errorCodes.verificationFailed, `Corrupt read-back event at line ${i}`);
    }
  }
  return { header, eventCount: actualEventCount };
}

/** @param {string} dshHome @param {Record<string, any>} manifest @param {Record<string, any>} opts */
function resolvePlacementCwdAndPreset(dshHome, manifest, opts) {
  const explicitTargetCwd = validateTargetCwd(opts.targetCwd);
  const placement = asObj(opts.expectedPlacement);
  const allowedCwd = placement?.allowedCwd ? validateTargetCwd(String(placement.allowedCwd)) : undefined;
  const resolvedCwd = explicitTargetCwd || allowedCwd || path.join(dshHome, 'no-workspace');
  if (allowedCwd && path.resolve(resolvedCwd) !== path.resolve(allowedCwd)) {
    throw createCloudError('VALIDATION_ERROR', `targetCwd ${resolvedCwd} violates placement cwd ${allowedCwd}`);
  }
  const expectedPreset = pickTrimmedOrNull(opts.expectedAgentPreset) || pickTrimmedOrNull(placement?.agentPreset);
  const manifestPreset = pickTrimmedOrNull(asObj(manifest.lineage)?.agentPreset);
  if (expectedPreset && manifestPreset && manifestPreset !== expectedPreset) {
    throw createCloudError('VALIDATION_ERROR', `Session agentPreset ${manifestPreset} does not match placement preset ${expectedPreset}`);
  }
  return {
    resolvedCwd,
    ensureScratchCwd: !explicitTargetCwd && !allowedCwd,
    effectiveAgentPreset: expectedPreset || manifestPreset,
  };
}

/**
 * Verify a staged operation on disk by reading back session JSONL and all staged attachments.
 * @param {string} dshHome
 * @param {string} operationId
 * @param {{ expectedRootDigest?: string, expectedRawSessionId?: string }} [expected]
 */
function verifyLocalStagedSession(dshHome, operationId, expected = {}) {
  const resolvedHome = resolveDshHomeOrThrow(dshHome);
  const { opDir, metaPath } = resolveStagingPaths(resolvedHome, operationId);
  if (!fs.existsSync(metaPath)) {
    throw createCloudError(CONTRACT.errorCodes.verificationFailed, `Staging metadata not found for ${operationId}`);
  }
  const meta = asObj(JSON.parse(fs.readFileSync(metaPath, 'utf8')));
  if (!meta || meta.operationId !== operationId) {
    throw createCloudError(CONTRACT.errorCodes.verificationFailed, 'Staging metadata operationId mismatch');
  }
  if (expected.expectedRootDigest && !sha256EqualHex(String(meta.rootDigest), expected.expectedRootDigest)) {
    throw createCloudError(CONTRACT.errorCodes.idempotencyDigestMismatch, 'Staged operation rootDigest mismatch');
  }
  if (expected.expectedRawSessionId && meta.rawSessionId !== expected.expectedRawSessionId) {
    throw createCloudError(CONTRACT.errorCodes.verificationFailed, 'Staged rawSessionId mismatch');
  }
  const sessionFile = path.join(opDir, 'session', String(meta.sessionFileName));
  assertNoSymlinkSegmentsUnder(opDir, sessionFile, { forbidTargetDirectory: true });
  readBackAndVerifySessionFile(sessionFile, {
    rawSessionId: String(meta.rawSessionId),
    cwd: String(meta.cwd),
    agentPreset: pickTrimmedOrNull(meta.agentPreset),
    eventCount: Number(meta.eventCount),
  });
  /** @type {Array<{ sha: string, bucket: string }>} */
  const stagedAttachments = Array.isArray(meta.attachments) ? meta.attachments : [];
  for (const att of stagedAttachments) {
    const attPath = path.join(opDir, 'attachments', att.bucket, att.sha.slice(0, 2), att.sha);
    const { safePath, targetStat } = assertNoSymlinkSegmentsUnder(opDir, attPath, { forbidTargetDirectory: true });
    if (!targetStat) throw createCloudError(CONTRACT.errorCodes.verificationFailed, `Missing staged attachment ${att.sha}`);
    if (!sha256EqualHex(sha256Hex(fs.readFileSync(safePath)), att.sha)) {
      throw createCloudError(CONTRACT.errorCodes.verificationFailed, `Corrupt staged attachment ${att.sha}`);
    }
  }
  return {
    meta,
    receipt: {
      ok: true,
      verified: true,
      operationId: String(meta.operationId),
      rawSessionId: String(meta.rawSessionId),
      sessionId: String(meta.rawSessionId),
      rootDigest: String(meta.rootDigest),
      bundleSha256: String(meta.bundleSha256),
      targetMode: 'local',
      targetInstanceId: String(meta.targetInstanceId),
      cwd: String(meta.cwd),
      eventCount: Number(meta.eventCount),
      attachmentCount: stagedAttachments.length,
      ...(meta.workspace ? {
        workspaceSynced: true,
        workspaceDigest: String(meta.workspace.workspaceDigest || ''),
        workspaceFileCount: Number(meta.workspace.fileCount || 0),
      } : {}),
      staged: true,
      stagingDir: opDir,
    },
  };
}

/** @param {string} opDir @param {string} resolvedCwd @param {boolean} ensureScratchCwd @param {Record<string, any>} opts */
function stageWorkspaceSnapshotIfProvided(opDir, resolvedCwd, ensureScratchCwd, opts) {
  if (!asObj(opts.workspaceSnapshot) || ensureScratchCwd) return null;
  const stageWsDir = path.join(opDir, 'workspace');
  const unpacked = verifyAndUnpackWorkspaceSnapshot(opts.workspaceSnapshot, stageWsDir);
  const conflictPolicy = opts.conflictPolicy === 'overwrite' ? 'overwrite' : 'fail';
  const baselineFiles = asObj(opts.baselineFiles) || {};
  const { conflicts } = detectLocalWorkspaceConflicts(resolvedCwd, baselineFiles, unpacked.entries);
  if (conflicts.length > 0 && conflictPolicy !== 'overwrite') {
    safeRemoveSync(opDir);
    const err = createCloudError(
      CONTRACT.errorCodes.workspaceLocalConflict || 'WORKSPACE_LOCAL_CONFLICT',
      `Local workspace has conflicting changes in ${conflicts.length} file(s): ${conflicts.slice(0, 5).join(', ')}`,
    );
    /** @type {any} */ (err).conflicts = conflicts;
    throw err;
  }
  return {
    targetDir: resolvedCwd,
    workspaceSlug: String(opts.workspaceSnapshot.workspaceSlug || ''),
    workspaceDigest: unpacked.workspaceDigest,
    fileCount: unpacked.fileCount,
    totalBytes: unpacked.totalBytes,
    baselineFiles,
    cloudEntries: unpacked.entries,
    conflictPolicy,
  };
}

/**
 * Hydrate a verified Portable Session Bundle into `<dshHome>/.wisle-switch-staging/<op>/`
 * without touching `<dshHome>/sessions/`, then strictly read back verify.
 * @param {Record<string, any>} bundle
 * @param {{
 *   dshHome?: string,
 *   operationId: string,
 *   localSessionId?: string,
 *   targetCwd?: string,
 *   expectedRootDigest?: string,
 *   targetInstanceId?: string,
 *   expectedAgentPreset?: string,
 *   expectedPlacement?: Record<string, any>,
 *   parentSessionId?: string,
 *   sessionIdMap?: Record<string, string>,
 *   compression?: 'zstd' | 'none',
 *   workspaceSnapshot?: Record<string, any> | null,
 *   baselineFiles?: Record<string, string>,
 *   conflictPolicy?: 'fail' | 'overwrite',
 *   now?: () => number,
 * }} opts
 */
function stageBundleToLocalHiddenDir(bundle, opts) {
  const nowFn = typeof opts?.now === 'function' ? opts.now : () => Date.now();
  const dshHome = resolveDshHomeOrThrow(opts?.dshHome);
  const operationId = requireNonEmptyStr(opts?.operationId, 'operationId');
  const { manifest, bundleSha256, parsedEvents } = decodeVerifiedStagingBundle(bundle);
  const effectiveRootDigest = opts.expectedRootDigest
    ? assertSafeSha256(String(opts.expectedRootDigest), 'expectedRootDigest')
    : bundleSha256;
  const { opDir, metaPath } = resolveStagingPaths(dshHome, operationId);

  if (fs.existsSync(metaPath)) {
    return verifyLocalStagedSession(dshHome, operationId, {
      expectedRootDigest: effectiveRootDigest,
      expectedRawSessionId: pickTrimmedOrNull(opts.localSessionId) || undefined,
    }).receipt;
  }

  const preparedAttachments = decodeVerifiedStagingAttachments(manifest.attachments, bundle.blobs);
  const localSessionId = pickTargetSessionId(opts.localSessionId, nowFn);
  const { resolvedCwd, ensureScratchCwd, effectiveAgentPreset } = resolvePlacementCwdAndPreset(dshHome, manifest, opts);
  const { header } = buildRestoredSessionHeader(
    manifest, parsedEvents, localSessionId, resolvedCwd,
    { parentSessionId: opts.parentSessionId, sessionIdMap: opts.sessionIdMap }, nowFn,
  );
  if (effectiveAgentPreset) header.agentPreset = effectiveAgentPreset;

  const effectiveSessionIdMap = normalizeSessionIdMap(opts.sessionIdMap);
  if (typeof manifest.sessionId === 'string' && manifest.sessionId) {
    effectiveSessionIdMap[manifest.sessionId] = localSessionId;
  }
  const remapped = serializeEventsWithRemap(parsedEvents, effectiveSessionIdMap);
  const eventCount = remapped.serializedLines.length;
  const headerLine = JSON.stringify(header);
  const eventsBody = eventCount > 0 ? `${remapped.serializedLines.join('\n')}\n` : '';
  const useZstd = opts.compression !== 'none' && typeof zlib.zstdCompressSync === 'function';
  const sessionFileName = useZstd ? 'session.v4.jsonl.zstd' : 'session.v4.jsonl';
  const fileBytes = useZstd ? encodeSessionLogZstd(headerLine, eventsBody) : Buffer.from(`${headerLine}\n${eventsBody}`, 'utf8');

  const sessionStageDir = path.join(opDir, 'session');
  fs.mkdirSync(sessionStageDir, { recursive: true });
  const stagedSessionFile = path.join(sessionStageDir, sessionFileName);
  assertNoSymlinkSegmentsUnder(opDir, stagedSessionFile, { forbidTargetDirectory: true });
  atomicWriteFileSync(stagedSessionFile, fileBytes, { mode: 0o600 });

  for (const att of preparedAttachments) {
    const attFile = path.join(opDir, 'attachments', att.bucket, att.sha.slice(0, 2), att.sha);
    assertNoSymlinkSegmentsUnder(opDir, attFile, { forbidTargetDirectory: true });
    fs.mkdirSync(path.dirname(attFile), { recursive: true });
    atomicWriteFileSync(attFile, att.bytes, { mode: 0o600 });
  }

  const workspaceMeta = stageWorkspaceSnapshotIfProvided(opDir, resolvedCwd, ensureScratchCwd, opts);

  const targetInstanceId = pickTrimmedOrNull(opts.targetInstanceId) || 'local-desktop';
  const meta = {
    specVersion: CONTRACT.rootManifest.specVersion,
    operationId,
    rawSessionId: localSessionId,
    cloudSessionId: typeof manifest.sessionId === 'string' ? manifest.sessionId : null,
    rootDigest: effectiveRootDigest,
    bundleSha256,
    targetMode: 'local',
    targetInstanceId,
    cwd: resolvedCwd,
    ensureScratchCwd,
    agentPreset: effectiveAgentPreset,
    sessionFileName,
    eventCount,
    attachments: preparedAttachments.map((a) => ({ sha: a.sha, bucket: a.bucket, bytes: a.bytes.byteLength })),
    ...(workspaceMeta ? { workspace: workspaceMeta } : {}),
    stagedAtMs: nowFn(),
  };
  atomicWriteFileSync(metaPath, JSON.stringify(meta, null, 2), { mode: 0o600 });
  return verifyLocalStagedSession(dshHome, operationId, {
    expectedRootDigest: effectiveRootDigest,
    expectedRawSessionId: localSessionId,
  }).receipt;
}

/** @param {string} dshHome @param {string} opDir @param {Array<{ sha: string, bucket: string }>} attachments */
function promoteStagedAttachmentsToLive(dshHome, opDir, attachments) {
  const attRoot = path.join(dshHome, 'attachments', 'v1');
  for (const att of attachments) {
    const srcAtt = path.join(opDir, 'attachments', att.bucket, att.sha.slice(0, 2), att.sha);
    const dstAtt = path.join(attRoot, att.bucket, att.sha.slice(0, 2), att.sha);
    const { safePath, targetStat } = assertNoSymlinkSegmentsUnder(attRoot, dstAtt, { forbidTargetDirectory: true });
    const bytes = fs.readFileSync(srcAtt);
    fs.mkdirSync(path.dirname(safePath), { recursive: true });
    if (targetStat) {
      if (targetStat.size !== bytes.byteLength || !fs.readFileSync(safePath).equals(bytes)) {
        throw createCloudError('BUNDLE_INTEGRITY_ERROR', `Existing attachment ${att.sha} differs from verified staged copy`);
      }
    } else {
      atomicWriteFileSync(safePath, bytes, { mode: 0o600 });
    }
  }
}

/**
 * Promote a verified hidden staging session atomically into `<dshHome>/sessions/`
 * and `<dshHome>/attachments/v1/`, verify read-back at the live path, and clean staging.
 * @param {{
 *   dshHome?: string,
 *   operationId: string,
 *   expectedRootDigest?: string,
 *   expectedRawSessionId?: string,
 *   leaseEpoch?: number,
 *   now?: () => number,
 * }} opts
 */
function activateLocalStagedSession(opts) {
  const nowFn = typeof opts?.now === 'function' ? opts.now : () => Date.now();
  const dshHome = resolveDshHomeOrThrow(opts?.dshHome);
  const operationId = requireNonEmptyStr(opts?.operationId, 'operationId');
  const { opDir, metaPath, activatedMarker } = resolveStagingPaths(dshHome, operationId);

  if (!fs.existsSync(metaPath) && fs.existsSync(activatedMarker)) {
    const marker = asObj(JSON.parse(fs.readFileSync(activatedMarker, 'utf8'))) || {};
    if (opts.expectedRootDigest && !sha256EqualHex(String(marker.rootDigest), opts.expectedRootDigest)) {
      throw createCloudError(CONTRACT.errorCodes.idempotencyDigestMismatch, 'Activated operation rootDigest mismatch');
    }
    readBackAndVerifySessionFile(String(marker.sessionPath), {
      rawSessionId: String(marker.rawSessionId),
      cwd: String(marker.cwd),
      agentPreset: pickTrimmedOrNull(marker.agentPreset),
      eventCount: Number(marker.eventCount),
    });
    return { ...marker, ok: true, verified: true, activated: true, replayed: true };
  }

  const { meta } = verifyLocalStagedSession(dshHome, operationId, {
    expectedRootDigest: opts.expectedRootDigest,
    expectedRawSessionId: opts.expectedRawSessionId,
  });
  let workspaceSync = null;
  if (asObj(meta.workspace)) {
    workspaceSync = applyStagedWorkspaceToLocal(
      String(meta.workspace.targetDir),
      path.join(opDir, 'workspace'),
      {
        baselineFiles: meta.workspace.baselineFiles,
        cloudEntries: meta.workspace.cloudEntries,
        workspaceDigest: String(meta.workspace.workspaceDigest || ''),
        conflictPolicy: meta.workspace.conflictPolicy === 'overwrite' ? 'overwrite' : 'fail',
      },
    );
  }
  promoteStagedAttachmentsToLive(dshHome, opDir, Array.isArray(meta.attachments) ? meta.attachments : []);

  const sessionsRoot = path.join(dshHome, 'sessions');
  const projectDir = path.join(sessionsRoot, projectKey(String(meta.cwd)));
  const targetSessionDir = path.join(projectDir, encodeSegment(String(meta.rawSessionId)));
  assertNoSymlinkSegmentsUnder(dshHome, sessionsRoot);
  if (meta.ensureScratchCwd) {
    assertNoSymlinkSegmentsUnder(dshHome, String(meta.cwd));
    fs.mkdirSync(String(meta.cwd), { recursive: true });
  }
  const { safePath: safeSessionDir } = assertNoSymlinkSegmentsUnder(sessionsRoot, targetSessionDir);
  fs.mkdirSync(safeSessionDir, { recursive: true });

  const stagedSessionFile = path.join(opDir, 'session', String(meta.sessionFileName));
  const liveSessionFile = path.join(safeSessionDir, String(meta.sessionFileName));
  assertNoSymlinkSegmentsUnder(safeSessionDir, liveSessionFile, { forbidTargetDirectory: true });
  renameWithRetrySync(stagedSessionFile, liveSessionFile);

  readBackAndVerifySessionFile(liveSessionFile, {
    rawSessionId: String(meta.rawSessionId),
    cwd: String(meta.cwd),
    agentPreset: pickTrimmedOrNull(meta.agentPreset),
    eventCount: Number(meta.eventCount),
  });

  const result = {
    ok: true,
    verified: true,
    activated: true,
    operationId,
    rawSessionId: String(meta.rawSessionId),
    sessionId: String(meta.rawSessionId),
    localSessionId: String(meta.rawSessionId),
    cloudSessionId: pickTrimmedOrNull(meta.cloudSessionId),
    rootDigest: String(meta.rootDigest),
    bundleSha256: String(meta.bundleSha256),
    cwd: String(meta.cwd),
    agentPreset: pickTrimmedOrNull(meta.agentPreset),
    sessionPath: liveSessionFile,
    eventCount: Number(meta.eventCount),
    attachmentCount: Array.isArray(meta.attachments) ? meta.attachments.length : 0,
    ...(workspaceSync ? { workspaceSync } : {}),
    leaseEpoch: Number.isInteger(opts.leaseEpoch) ? Number(opts.leaseEpoch) : null,
    activatedAtMs: nowFn(),
  };
  atomicWriteFileSync(activatedMarker, JSON.stringify(result, null, 2), { mode: 0o600 });
  safeRemoveSync(opDir);
  return result;
}

/**
 * Remove only the hidden staging directory for an aborted/expired switch operation.
 * @param {{ dshHome?: string, operationId: string }} opts
 */
function discardLocalStagedSession(opts) {
  const dshHome = resolveDshHomeOrThrow(opts?.dshHome);
  const operationId = requireNonEmptyStr(opts?.operationId, 'operationId');
  const { opDir } = resolveStagingPaths(dshHome, operationId);
  const existed = fs.existsSync(opDir);
  if (existed) safeRemoveSync(opDir);
  return { ok: true, discarded: existed, operationId };
}

module.exports = {
  buildImmutableRootManifest,
  validateImmutableRootManifest,
  computeRootDigest,
  stageBundleToLocalHiddenDir,
  activateLocalStagedSession,
  discardLocalStagedSession,
};
