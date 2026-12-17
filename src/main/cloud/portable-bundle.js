'use strict';

/**
 * Portable Session Bundle v1/v2-lineage engine for Wisle desktop (`dsh-home` JSONL <-> Cloud Bundle).
 *
 * Strictly reads/writes Harness JSONL v4 session logs (`.jsonl` and `.jsonl.zstd`)
 * and content-addressed attachments under `attachments/v1/` with SHA-256 integrity
 * verification, lineage fidelity (`parentSession`, `isSeeded`, `inheritedEventCount`,
 * `subagentCatalog`), audit-profile secret redaction, collision pre-checks with rollback,
 * and byte-for-byte compatibility with Wisle-Cloud's `ManifestSchema`. Never copies SQLite files.
 */

const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const zlib = require('node:zlib');
const { atomicWriteFileSync } = require('../../shared/fs-safe');
const { tryGetDesktopDshHome } = require('../../shared/dsh-home');
const { redactText, redactValue } = require('../../shared/secret-redactor');
const { createCloudError } = require('./crypto-envelope');
const {
  SHA256_HEX_RE,
  assertNoSymlinkSegmentsUnder,
  assertSafeLeafFilename,
  assertSafeRelativeSubdir,
  assertSafeSha256,
  computeBundleSha256,
  decodeSessionLogBytes,
  decodeStrictBase64,
  encodeSegment,
  encodeSessionLogZstd,
  findLocalSessionLogFile,
  projectKey,
  sha256EqualHex,
  sha256Hex,
} = require('./portable-bundle-jsonl');
const {
  buildRestoredSessionHeader,
  computeInheritedEventCount,
  extractEventTitleCandidate,
  extractSubagentCatalog,
  normalizeDelegationDepth,
  normalizeSessionIdMap,
  serializeEventsWithRemap,
} = require('./portable-bundle-lineage');
const {
  DEFAULT_BUNDLE_WORKER_RESOURCE_LIMITS,
  createPortableBundleWorker,
  packLocalSessionToBundleAsync,
  restoreBundleToLocalSessionAsync,
} = require('./portable-bundle-worker-client');

const BUNDLE_VERSION = '1.0';
const SAFE_ID_RE = /^[A-Za-z0-9_-]{1,128}$/;
const ATTACHMENT_ID_SHA_RE = /^sha256:([a-f0-9]{64})$/i;
const MAX_COMPRESSED_BYTES = 32 * 1024 * 1024;
const MAX_UNCOMPRESSED_BYTES = 64 * 1024 * 1024;
const MAX_ATTACHMENT_COUNT = 128;
const MAX_SINGLE_ATTACHMENT_BYTES = 16 * 1024 * 1024;
const MAX_TOTAL_ATTACHMENT_BYTES = 64 * 1024 * 1024;

/** @param {unknown} v @param {number | undefined} prev */
function positiveIntOr(v, prev) {
  return Number.isInteger(v) && Number(v) > 0 ? Number(v) : prev;
}

/** @param {Record<string, any>} obj */
function attachmentShaFromObj(obj) {
  const refStr = typeof obj.attachmentId === 'string'
    ? obj.attachmentId
    : (typeof obj.sha256 === 'string' ? obj.sha256 : '');
  const idMatch = ATTACHMENT_ID_SHA_RE.exec(refStr) || (SHA256_HEX_RE.test(refStr) ? [refStr, refStr] : null);
  return idMatch ? idMatch[1].toLowerCase() : '';
}

/**
 * Extract normalized attachment metadata from an object carrying `attachmentId` or `sha256`.
 * @param {Record<string, any>} obj
 * @param {Map<string, any>} found
 */
function recordAttachmentMetadata(obj, found) {
  const sha = attachmentShaFromObj(obj);
  if (!sha) return;
  const kind = obj.kind === 'file' || obj.type === 'file' ? 'file' : 'image';
  const prev = found.get(sha);
  const originalName = typeof obj.originalName === 'string'
    ? obj.originalName
    : (typeof obj.filename === 'string' ? obj.filename : prev?.originalName);
  found.set(sha, {
    sha256: sha,
    kind: prev?.kind === 'file' ? 'file' : kind,
    mediaType: typeof obj.mediaType === 'string' ? obj.mediaType : prev?.mediaType,
    originalName,
    width: positiveIntOr(obj.width, prev?.width),
    height: positiveIntOr(obj.height, prev?.height),
  });
}

/**
 * Collect content-addressed attachment metadata (`sha256:<64hex>`) referenced in session events.
 * @param {unknown} value
 * @param {Map<string, any>} found
 */
function collectAttachmentRefs(value, found) {
  if (typeof value === 'string') {
    const m = ATTACHMENT_ID_SHA_RE.exec(value);
    if (m && !found.has(m[1].toLowerCase())) {
      found.set(m[1].toLowerCase(), { sha256: m[1].toLowerCase(), kind: 'image' });
    }
    return;
  }
  if (!value || typeof value !== 'object') return;
  if (Array.isArray(value)) {
    for (const item of value) collectAttachmentRefs(item, found);
    return;
  }
  const obj = /** @type {Record<string, any>} */ (value);
  recordAttachmentMetadata(obj, found);
  for (const child of Object.values(obj)) {
    collectAttachmentRefs(child, found);
  }
}

/** @param {string} raw */
function sanitizeHostPathHint(raw) {
  const winMatch = /^[A-Za-z]:\\Users\\[^\\]+(?:\\(.*))?$/i.exec(raw);
  if (winMatch) return winMatch[1] ? `~/${winMatch[1].replace(/\\/g, '/')}` : '~';
  const unixMatch = /^\/(?:Users|home)\/[^/]+(?:\/(.*))?$/.exec(raw);
  if (unixMatch) return unixMatch[1] ? `~/${unixMatch[1]}` : '~';
  return path.basename(raw.replace(/\\/g, '/')) || '.';
}

/**
 * Strip inline `contentBase64` keys recursively before audit redaction so raw binary
 * attachment copies never bloat exported event payloads.
 * @param {unknown} value
 * @returns {unknown}
 */
function stripInlineBase64(value) {
  if (value === null || value === undefined || typeof value !== 'object') return value;
  if (Array.isArray(value)) return value.map((item) => stripInlineBase64(item));
  /** @type {Record<string, unknown>} */
  const out = {};
  for (const [k, v] of Object.entries(/** @type {Record<string, unknown>} */ (value))) {
    if (k === 'contentBase64') continue;
    out[k] = stripInlineBase64(v);
  }
  return out;
}

/**
 * Redact both credential-like keys AND secret-bearing values (API keys, bearer tokens,
 * PEM blocks, credential URLs, etc.) using canonical `secret-redactor` (`profile: 'audit'`).
 * @param {unknown} value
 * @returns {unknown}
 */
function sanitizeExportValue(value) {
  const stripped = stripInlineBase64(value);
  return redactValue(stripped, {
    profile: 'audit',
    maxDepth: 16,
    maxArrayLength: 10_000,
  });
}

/** @param {string} text */
function redactAuditString(text) {
  const res = redactText(text, { profile: 'audit' });
  return res && res.ok && typeof res.text === 'string' ? res.text : '[REDACTED]';
}

/** @param {Record<string, any>} evt @param {Record<string, any>} sanitized @param {number} seq @param {Record<string, any>} header @param {() => number} nowFn */
function buildNormalizedExportEvent(evt, sanitized, seq, header, nowFn) {
  return {
    ...sanitized,
    type: typeof evt.type === 'string' ? evt.type : sanitized.type,
    seq,
    time: Number.isFinite(evt.time) ? Math.trunc(Number(evt.time)) : (Number(header.createdAt) || nowFn()),
    data: sanitized.data === undefined ? {} : sanitized.data,
    ignorable: evt.ignorable === true,
  };
}

/** @param {string[]} lines @param {string} titleOverride @param {() => number} nowFn @param {number} [upToSeq] */
function parseSessionLinesForExport(lines, titleOverride, nowFn, upToSeq) {
  const header = JSON.parse(lines[0]);
  if (!header || header.type !== 'session' || typeof header.id !== 'string') {
    throw createCloudError('BUNDLE_CORRUPT_LOG', 'First JSONL line is not a valid session header');
  }
  const normalizedEvents = [];
  let derivedTitle = titleOverride ? redactAuditString(titleOverride) : '';
  let presentationTitle = '';
  /** @type {Map<string, any>} */
  const attRefs = new Map();
  const seqCap = Number.isInteger(upToSeq) && Number(upToSeq) >= -1 ? Number(upToSeq) : null;

  for (let i = 1; i < lines.length; i += 1) {
    const evt = JSON.parse(lines[i]);
    if (!evt || typeof evt !== 'object' || Array.isArray(evt)) continue;
    if (seqCap !== null && normalizedEvents.length > seqCap) break;
    collectAttachmentRefs(evt, attRefs);
    const sanitizedEvt = /** @type {Record<string, any>} */ (sanitizeExportValue(evt));
    const titleHit = titleOverride ? null : extractEventTitleCandidate(sanitizedEvt);
    if (titleHit?.kind === 'title') derivedTitle = redactAuditString(titleHit.value);
    else if (titleHit?.kind === 'presentation') presentationTitle = redactAuditString(titleHit.value);
    normalizedEvents.push(buildNormalizedExportEvent(evt, sanitizedEvt, normalizedEvents.length, header, nowFn));
  }
  return { header, normalizedEvents, derivedTitle: derivedTitle || presentationTitle, attRefs };
}

/**
 * Read and SHA-256-verify referenced attachments under `<dshHome>/attachments/v1`.
 * @param {string} dshHome
 * @param {Map<string, any>} attRefs
 */
function loadVerifiedLocalAttachments(dshHome, attRefs) {
  if (attRefs.size > MAX_ATTACHMENT_COUNT) {
    throw createCloudError('BUNDLE_TOO_LARGE', `Attachment count ${attRefs.size} exceeds limit (${MAX_ATTACHMENT_COUNT})`);
  }
  /** @type {Record<string, string>} */
  const blobs = {};
  /** @type {Array<Record<string, any>>} */
  const attachmentManifest = [];
  const attRoot = path.join(dshHome, 'attachments', 'v1');
  let totalBytes = 0;
  for (const ref of attRefs.values()) {
    const primary = path.join(attRoot, ref.kind === 'file' ? 'file-objects' : 'objects', ref.sha256.slice(0, 2), ref.sha256);
    const secondary = path.join(attRoot, ref.kind === 'file' ? 'objects' : 'file-objects', ref.sha256.slice(0, 2), ref.sha256);
    const primaryCheck = assertNoSymlinkSegmentsUnder(attRoot, primary, { forbidTargetDirectory: true });
    const chosen = primaryCheck.targetStat
      ? primaryCheck
      : assertNoSymlinkSegmentsUnder(attRoot, secondary, { forbidTargetDirectory: true });
    if (!chosen.targetStat) continue;
    if (chosen.targetStat.size > MAX_SINGLE_ATTACHMENT_BYTES) {
      throw createCloudError('BUNDLE_TOO_LARGE', `Local attachment ${ref.sha256} exceeds single-file limit`);
    }
    if (totalBytes + chosen.targetStat.size > MAX_TOTAL_ATTACHMENT_BYTES) {
      throw createCloudError('BUNDLE_TOO_LARGE', 'Total local attachment bytes exceed bundle limit');
    }
    const bytes = fs.readFileSync(chosen.safePath);
    if (bytes.byteLength > MAX_SINGLE_ATTACHMENT_BYTES || totalBytes + bytes.byteLength > MAX_TOTAL_ATTACHMENT_BYTES) {
      throw createCloudError('BUNDLE_TOO_LARGE', 'Attachment bytes exceed bundle limit');
    }
    if (!sha256EqualHex(sha256Hex(bytes), ref.sha256)) {
      throw createCloudError('BUNDLE_INTEGRITY_ERROR', `Local attachment ${ref.sha256} failed SHA-256 verification`);
    }
    totalBytes += bytes.byteLength;
    blobs[ref.sha256] = bytes.toString('base64');
    attachmentManifest.push({
      attachmentId: `att_${ref.sha256.slice(0, 24)}`,
      sha256: ref.sha256,
      kind: ref.kind,
      mediaType: ref.mediaType || (ref.kind === 'image' ? 'image/png' : 'application/octet-stream'),
      bytes: bytes.byteLength,
      ...(ref.width ? { width: ref.width } : {}),
      ...(ref.height ? { height: ref.height } : {}),
      ...(ref.originalName ? { originalName: path.basename(ref.originalName.replace(/\\/g, '/')) || 'file' } : {}),
      storageMode: 'bundled',
    });
  }
  return { blobs, attachmentManifest };
}

/** @param {string | undefined} cwd @param {Record<string, any> | undefined} override */
function buildExportWorkspaceRef(cwd, override) {
  if (override && typeof override === 'object' && !Array.isArray(override)) {
    const mode = override.mode || (cwd ? 'logical-folder' : 'no-directory');
    return {
      mode,
      ...(typeof override.logicalRepoKey === 'string' ? { logicalRepoKey: redactAuditString(override.logicalRepoKey) } : {}),
      ...(typeof override.gitRemoteUrl === 'string' ? { gitRemoteUrl: redactAuditString(override.gitRemoteUrl) } : {}),
      ...(typeof override.branch === 'string' ? { branch: redactAuditString(override.branch) } : {}),
      ...(typeof override.baseCommitSha === 'string' ? { baseCommitSha: override.baseCommitSha } : {}),
      ...(typeof override.relativeSubdir === 'string' ? { relativeSubdir: override.relativeSubdir } : {}),
      ...(cwd ? { legacyCwdHint: redactAuditString(sanitizeHostPathHint(cwd)) } : {}),
    };
  }
  if (!cwd) return { mode: 'no-directory' };
  return {
    mode: 'logical-folder',
    logicalRepoKey: redactAuditString(`folder:${path.basename(cwd) || 'workspace'}`),
    relativeSubdir: '.',
    legacyCwdHint: redactAuditString(sanitizeHostPathHint(cwd)),
  };
}

/** @param {unknown} raw @param {string} fallback */
function pickTrimmedOr(raw, fallback) {
  return typeof raw === 'string' && raw.trim() ? raw.trim() : fallback;
}

/**
 * Build canonical `BundleManifestV1.lineage` compatible with Wisle-Cloud's `ManifestSchema`
 * (strictly exact keys so `computeBundleSha256(ManifestSchema.parse(manifest))` matches byte-for-byte).
 * @param {Record<string, any>} header
 * @param {any[]} normalizedEvents
 */
function buildExportLineageBlock(header, normalizedEvents) {
  const headerIsSeeded = Boolean(header.isSeeded);
  const seedInfo = computeInheritedEventCount(normalizedEvents, headerIsSeeded);
  return {
    origin: header.origin || 'primary',
    parentSessionId: typeof header.parentSession === 'string' ? header.parentSession : null,
    isSeeded: headerIsSeeded,
    inheritedEventCount: seedInfo.inheritedEventCount,
    delegationDepth: normalizeDelegationDepth(header.delegationDepth, { strict: false }),
    agentPreset: typeof header.agentPreset === 'string' ? header.agentPreset : null,
  };
}

/**
 * Construct canonical `BundleManifestV1` object from parsed local session data.
 * @param {Record<string, any>} opts
 * @param {Record<string, any>} header
 * @param {any[]} normalizedEvents
 * @param {string} derivedTitle
 * @param {Array<Record<string, any>>} attachmentManifest
 * @param {Buffer} uncompressedBuf
 * @param {Buffer} compressedBuf
 * @param {() => number} nowFn
 */
function buildBundleManifest(opts, header, normalizedEvents, derivedTitle, attachmentManifest, uncompressedBuf, compressedBuf, nowFn) {
  const safeSessionId = SAFE_ID_RE.test(header.id) ? header.id : `ses_${sha256Hex(header.id).slice(0, 24)}`;
  const spaceId = pickTrimmedOr(opts?.spaceId, 'local');
  const clientVersion = pickTrimmedOr(opts?.clientVersion, '0.4.0');
  const count = normalizedEvents.length;
  return {
    bundleVersion: BUNDLE_VERSION,
    sessionId: safeSessionId,
    spaceId,
    title: redactAuditString(derivedTitle || `Session ${safeSessionId}`).slice(0, 200),
    createdAtMs: Number.isFinite(header.createdAt) ? Math.trunc(Number(header.createdAt)) : nowFn(),
    exportedAtMs: nowFn(),
    sourceRuntime: {
      kind: 'desktop',
      os: process.platform,
      arch: process.arch,
      harnessFormatVersion: 4,
      clientVersion,
    },
    workspaceRef: buildExportWorkspaceRef(header.cwd, opts?.workspaceRef),
    lineage: buildExportLineageBlock(header, normalizedEvents),
    ...(opts?.modelContext ? { modelContext: sanitizeExportValue(opts.modelContext) } : {}),
    eventsDigest: {
      codec: 'gzip',
      sha256Uncompressed: sha256Hex(uncompressedBuf),
      sha256Compressed: sha256Hex(compressedBuf),
      uncompressedBytes: uncompressedBuf.byteLength,
      compressedBytes: compressedBuf.byteLength,
      eventCount: count,
      firstSeq: count > 0 ? 0 : null,
      lastSeq: count > 0 ? count - 1 : null,
    },
    attachments: attachmentManifest,
  };
}

/** @param {string} dshHome @param {string} rawSessionId @param {string | undefined} cwd */
function loadLocalSessionLogLines(dshHome, rawSessionId, cwd) {
  const found = findLocalSessionLogFile(dshHome, rawSessionId, cwd);
  const rawLimit = found.isZstd ? MAX_COMPRESSED_BYTES : MAX_UNCOMPRESSED_BYTES;
  if (fs.statSync(found.path).size > rawLimit) {
    throw createCloudError('BUNDLE_TOO_LARGE', `Session log file exceeds maximum allowed size (${rawLimit} bytes)`);
  }
  const decoded = decodeSessionLogBytes(fs.readFileSync(found.path), found.isZstd, MAX_UNCOMPRESSED_BYTES);
  const lines = decoded.toString('utf8').split('\n').map((l) => l.trim()).filter(Boolean);
  if (lines.length === 0) throw createCloudError('BUNDLE_CORRUPT_LOG', 'Empty JSONL session log');
  return lines;
}

/** @param {Array<Record<string, any>>} normalizedEvents */
function compressExportedEvents(normalizedEvents) {
  const uncompressedBuf = Buffer.from(normalizedEvents.map((e) => JSON.stringify(e)).join('\n'), 'utf8');
  if (uncompressedBuf.byteLength > MAX_UNCOMPRESSED_BYTES) {
    throw createCloudError('BUNDLE_TOO_LARGE', 'Exported events exceed maximum uncompressed size');
  }
  const compressedBuf = zlib.gzipSync(uncompressedBuf);
  if (compressedBuf.byteLength > MAX_COMPRESSED_BYTES) {
    throw createCloudError('BUNDLE_TOO_LARGE', 'Exported events exceed maximum compressed size');
  }
  return { uncompressedBuf, compressedBuf };
}

/**
 * Read local JSONL session + verified attachments and pack into Portable Session Bundle v1.
 * @param {{ dshHome?: string, sessionId: string, spaceId?: string, cwd?: string, title?: string, upToSeq?: number, expectedAgentPreset?: string, workspaceRef?: Record<string, any>, modelContext?: Record<string, any>, clientVersion?: string, now?: () => number }} opts
 */
function packLocalSessionToBundle(opts) {
  const safeOpts = opts || /** @type {any} */ ({});
  const nowFn = typeof safeOpts.now === 'function' ? safeOpts.now : () => Date.now();
  const dshHome = safeOpts.dshHome ? path.resolve(safeOpts.dshHome) : tryGetDesktopDshHome();
  if (!dshHome) throw createCloudError('DSH_HOME_UNAVAILABLE', 'Desktop DSH_HOME is not available');
  const rawSessionId = String(safeOpts.sessionId || '').trim();
  if (!rawSessionId) throw createCloudError('VALIDATION_ERROR', 'sessionId is required');

  const lines = loadLocalSessionLogLines(dshHome, rawSessionId, safeOpts.cwd);
  const titleOverride = typeof safeOpts.title === 'string' && safeOpts.title.trim() ? safeOpts.title.trim() : '';
  const { header, normalizedEvents, derivedTitle, attRefs } = parseSessionLinesForExport(lines, titleOverride, nowFn, safeOpts.upToSeq);
  if (safeOpts.expectedAgentPreset && header.agentPreset && header.agentPreset !== safeOpts.expectedAgentPreset) {
    throw createCloudError('VALIDATION_ERROR', `Session agentPreset ${header.agentPreset} does not match ${safeOpts.expectedAgentPreset}`);
  }
  const { blobs, attachmentManifest } = loadVerifiedLocalAttachments(dshHome, attRefs);
  const { uncompressedBuf, compressedBuf } = compressExportedEvents(normalizedEvents);
  const manifest = buildBundleManifest(safeOpts, header, normalizedEvents, derivedTitle, attachmentManifest, uncompressedBuf, compressedBuf, nowFn);
  return {
    bundleVersion: BUNDLE_VERSION, bundleSha256: computeBundleSha256(manifest), manifest,
    eventsCodec: 'gzip', eventsGzipBase64: compressedBuf.toString('base64'), blobs,
    localSessionId: header.id, cwd: typeof header.cwd === 'string' ? header.cwd : null,
    agentPreset: typeof header.agentPreset === 'string' ? header.agentPreset : null,
    eventCount: normalizedEvents.length, tailSeq: normalizedEvents.length > 0 ? normalizedEvents.length - 1 : -1,
    subagentCatalog: extractSubagentCatalog(normalizedEvents),
  };
}

/** @param {string} codec @param {Buffer} compressedBuf */
function decompressVerifiedEvents(codec, compressedBuf) {
  if (codec === 'zstd' && typeof zlib.zstdDecompressSync !== 'function') {
    throw createCloudError('ZSTD_UNAVAILABLE', 'Node runtime does not support zstdDecompressSync');
  }
  try {
    return codec === 'zstd'
      ? zlib.zstdDecompressSync(compressedBuf, { maxOutputLength: MAX_UNCOMPRESSED_BYTES })
      : zlib.gunzipSync(compressedBuf, { maxOutputLength: MAX_UNCOMPRESSED_BYTES });
  } catch (err) {
    if (err && typeof err === 'object' && 'code' in err && err.code === 'ERR_BUFFER_TOO_LARGE') {
      throw createCloudError('BUNDLE_INTEGRITY_ERROR', 'Decompressed event stream exceeds maximum size');
    }
    throw createCloudError('BUNDLE_INTEGRITY_ERROR', `Failed to decompress ${codec} event stream`);
  }
}

/** @param {Record<string, any>} bundle @param {Record<string, any>} manifest */
function extractVerifiedEventsBuffer(bundle, manifest) {
  const digest = manifest.eventsDigest;
  if (!digest || typeof digest !== 'object') throw createCloudError('VALIDATION_ERROR', 'manifest.eventsDigest is required');
  if (digest.codec !== 'gzip' && digest.codec !== 'zstd') {
    throw createCloudError('VALIDATION_ERROR', `Unsupported eventsDigest.codec: ${String(digest.codec)}`);
  }
  if (!Number.isInteger(digest.compressedBytes) || digest.compressedBytes < 0 || digest.compressedBytes > MAX_COMPRESSED_BYTES) {
    throw createCloudError('VALIDATION_ERROR', 'Invalid eventsDigest.compressedBytes');
  }
  if (!Number.isInteger(digest.uncompressedBytes) || digest.uncompressedBytes < 0 || digest.uncompressedBytes > MAX_UNCOMPRESSED_BYTES) {
    throw createCloudError('VALIDATION_ERROR', 'Invalid eventsDigest.uncompressedBytes');
  }
  const rawB64 = bundle.eventsGzipBase64 ?? bundle.eventsBase64;
  if (typeof rawB64 !== 'string') throw createCloudError('VALIDATION_ERROR', 'eventsGzipBase64 is required');
  /** @type {Buffer | null} */
  let compressedBuf = decodeStrictBase64(rawB64, 'eventsGzipBase64', MAX_COMPRESSED_BYTES, 'BUNDLE_TOO_LARGE');
  if (compressedBuf.byteLength !== digest.compressedBytes
    || !sha256EqualHex(sha256Hex(compressedBuf), digest.sha256Compressed)) {
    throw createCloudError('BUNDLE_INTEGRITY_ERROR', 'Compressed events SHA-256 or size mismatch');
  }
  const uncompressed = decompressVerifiedEvents(digest.codec, compressedBuf);
  compressedBuf = null;
  if (uncompressed.byteLength > MAX_UNCOMPRESSED_BYTES) {
    throw createCloudError('BUNDLE_INTEGRITY_ERROR', 'Decompressed event stream exceeds maximum size');
  }
  if (uncompressed.byteLength !== digest.uncompressedBytes
    || !sha256EqualHex(sha256Hex(uncompressed), digest.sha256Uncompressed)) {
    throw createCloudError('BUNDLE_INTEGRITY_ERROR', 'Uncompressed events SHA-256 or size mismatch');
  }
  return uncompressed;
}

/**
 * Decode and SHA-256-verify all attachment blobs in memory before touching disk.
 * @param {unknown} attachments
 * @param {unknown} blobsMap
 * @returns {Array<{ sha: string, bucket: string, bytes: Buffer }>}
 */
function prepareVerifiedAttachments(attachments, blobsMap) {
  if (!Array.isArray(attachments)) {
    throw createCloudError('VALIDATION_ERROR', 'manifest.attachments must be an array');
  }
  if (!blobsMap || typeof blobsMap !== 'object' || Array.isArray(blobsMap)) {
    throw createCloudError('VALIDATION_ERROR', 'bundle.blobs must be an object');
  }
  const blobEntries = Object.entries(/** @type {Record<string, string>} */ (blobsMap));
  if (attachments.length > MAX_ATTACHMENT_COUNT || blobEntries.length > MAX_ATTACHMENT_COUNT) {
    throw createCloudError('BUNDLE_TOO_LARGE', `Attachment count exceeds maximum (${MAX_ATTACHMENT_COUNT})`);
  }
  const decodedBlobs = new Map();
  let totalBytes = 0;
  for (const [rawKey, b64] of blobEntries) {
    const sha = assertSafeSha256(rawKey, 'blobs key');
    const bytes = decodeStrictBase64(b64, `blobs[${sha}]`, MAX_SINGLE_ATTACHMENT_BYTES, 'BUNDLE_TOO_LARGE');
    totalBytes += bytes.byteLength;
    if (totalBytes > MAX_TOTAL_ATTACHMENT_BYTES) {
      throw createCloudError('BUNDLE_TOO_LARGE', `Total attachment size exceeds limit (${MAX_TOTAL_ATTACHMENT_BYTES} bytes)`);
    }
    if (!sha256EqualHex(sha256Hex(bytes), sha)) {
      throw createCloudError('BUNDLE_INTEGRITY_ERROR', `Attachment blob ${sha} failed SHA-256 verification`);
    }
    decodedBlobs.set(sha, bytes);
  }
  /** @type {Array<{ sha: string, bucket: string, bytes: Buffer }>} */
  const prepared = [];
  for (const att of attachments) {
    if (!att || typeof att !== 'object') continue;
    const sha = assertSafeSha256(att.sha256, 'manifest.attachments[].sha256');
    if (att.originalName !== undefined) assertSafeLeafFilename(att.originalName);
    const bytes = decodedBlobs.get(sha);
    if (!bytes) throw createCloudError('BUNDLE_INTEGRITY_ERROR', `Missing attachment blob ${sha}`);
    if (Number.isInteger(att.bytes) && bytes.byteLength !== att.bytes) {
      throw createCloudError('BUNDLE_INTEGRITY_ERROR', `Attachment ${sha} byte length mismatch`);
    }
    const bucket = att.kind === 'file' ? 'file-objects' : 'objects';
    prepared.push({ sha, bucket, bytes });
  }
  return prepared;
}

/**
 * Persist prepared verified attachments under `<dshHome>/attachments/v1/` and roll back
 * newly created files if any attachment write fails mid-loop.
 * @param {string} dshHome
 * @param {Array<{ sha: string, bucket: string, bytes: Buffer }>} prepared
 * @returns {{ restoredCount: number, newlyCreatedPaths: string[] }}
 */
function writeVerifiedAttachments(dshHome, prepared) {
  const attRoot = path.join(dshHome, 'attachments', 'v1');
  /** @type {string[]} */
  const newlyCreatedPaths = [];
  let restoredCount = 0;
  try {
    for (const item of prepared) {
      const candidate = path.join(attRoot, item.bucket, item.sha.slice(0, 2), item.sha);
      const { safePath: target, targetStat } = assertNoSymlinkSegmentsUnder(attRoot, candidate, { forbidTargetDirectory: true });
      fs.mkdirSync(path.dirname(target), { recursive: true });
      if (targetStat) {
        if (targetStat.size !== item.bytes.length || !fs.readFileSync(target).equals(item.bytes)) {
          throw createCloudError('BUNDLE_INTEGRITY_ERROR', 'Existing local attachment differs from the verified copy');
        }
      } else {
        atomicWriteFileSync(target, item.bytes, { mode: 0o600 });
        newlyCreatedPaths.push(target);
      }
      restoredCount += 1;
    }
    return { restoredCount, newlyCreatedPaths };
  } catch (err) {
    for (const attPath of newlyCreatedPaths) {
      try { fs.rmSync(attPath, { force: true }); } catch { /* best-effort rollback */ }
    }
    throw err;
  }
}

/** @param {string | undefined} requested @param {() => number} nowFn */
function pickLocalImportSessionId(requested, nowFn) {
  if (typeof requested === 'string' && requested.trim()) {
    const clean = requested.trim();
    if (!SAFE_ID_RE.test(clean) || clean.includes('..') || clean.includes('/') || clean.includes('\\')) {
      throw createCloudError('VALIDATION_ERROR', 'localSessionId contains forbidden characters');
    }
    return clean;
  }
  return `wisle_imp_${Math.trunc(nowFn())}_${crypto.randomUUID().slice(0, 8)}`;
}

/** @param {string | undefined} rawCwd */
function validateOptionalTargetCwd(rawCwd) {
  if (typeof rawCwd !== 'string' || !rawCwd.trim()) return undefined;
  if (rawCwd.includes('\0')) throw createCloudError('BUNDLE_PATH_TRAVERSAL', 'Null byte in targetCwd');
  const trimmed = rawCwd.trim();
  if (trimmed.split(/[\\/]+/).includes('..')) {
    throw createCloudError('BUNDLE_PATH_TRAVERSAL', 'Path traversal forbidden in targetCwd');
  }
  const resolved = path.resolve(trimmed);
  if (!path.isAbsolute(resolved)) throw createCloudError('VALIDATION_ERROR', 'targetCwd must be an absolute path');
  return resolved;
}

/** @param {Record<string, any>} bundle */
function validateBundleImportEnvelope(bundle) {
  if (!bundle || typeof bundle !== 'object' || Array.isArray(bundle)) {
    throw createCloudError('VALIDATION_ERROR', 'Bundle payload must be an object');
  }
  const manifest = bundle.manifest;
  if (!manifest || typeof manifest !== 'object' || Array.isArray(manifest) || manifest.bundleVersion !== BUNDLE_VERSION) {
    throw createCloudError('VALIDATION_ERROR', 'Bundle manifest must declare bundleVersion 1.0');
  }
  const expectedBundleSha = assertSafeSha256(bundle.bundleSha256, 'bundleSha256');
  if (!sha256EqualHex(computeBundleSha256(manifest), expectedBundleSha)) {
    throw createCloudError('BUNDLE_INTEGRITY_ERROR', 'Bundle SHA-256 verification failed');
  }
  if (manifest.workspaceRef?.relativeSubdir !== undefined) {
    assertSafeRelativeSubdir(manifest.workspaceRef.relativeSubdir);
  }
  if (typeof manifest.workspaceRef?.legacyCwdHint === 'string' && manifest.workspaceRef.legacyCwdHint.includes('\0')) {
    throw createCloudError('BUNDLE_PATH_TRAVERSAL', 'Null byte forbidden in legacyCwdHint');
  }
  return { manifest, expectedBundleSha };
}

/** @param {Record<string, any>} bundle @param {Record<string, any>} manifest */
function parseVerifiedBundleEvents(bundle, manifest) {
  /** @type {Buffer | null} */
  let eventsBuf = extractVerifiedEventsBuffer(bundle, manifest);
  /** @type {string[] | null} */
  let ndjsonLines = eventsBuf.toString('utf8').split('\n').map((l) => l.trim()).filter(Boolean);
  eventsBuf = null;
  const expectedCount = manifest.eventsDigest?.eventCount;
  if (Number.isInteger(expectedCount) && ndjsonLines.length !== expectedCount) {
    throw createCloudError('BUNDLE_INTEGRITY_ERROR', `Bundle event count mismatch: expected ${expectedCount}, got ${ndjsonLines.length}`);
  }
  /** @type {Array<Record<string, any>>} */
  const parsedEvents = [];
  for (let i = 0; i < ndjsonLines.length; i += 1) {
    const parsed = JSON.parse(ndjsonLines[i]);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed) || typeof parsed.type !== 'string') {
      throw createCloudError('BUNDLE_CORRUPT_LOG', `Invalid event record at index ${i}`);
    }
    parsedEvents.push(parsed);
  }
  ndjsonLines = null;
  return { parsedEvents };
}

/** @param {Record<string, any>} params */
function persistRestoredSessionFiles(params) {
  const { dshHome, resolvedCwd, ensureScratchCwd, localSessionId, manifest, header, parsedEvents, preparedAttachments } = params;
  const sessionsRoot = path.join(dshHome, 'sessions');
  const projectDirPath = path.join(sessionsRoot, projectKey(resolvedCwd));
  assertNoSymlinkSegmentsUnder(dshHome, sessionsRoot);
  if (ensureScratchCwd) assertNoSymlinkSegmentsUnder(dshHome, resolvedCwd);
  const { safePath: sessionDirPath, targetStat: existingDirStat } = assertNoSymlinkSegmentsUnder(
    sessionsRoot,
    path.join(projectDirPath, encodeSegment(localSessionId)),
  );
  if (existingDirStat !== null) {
    throw createCloudError('SESSION_ALREADY_EXISTS', `Local session directory already exists for ${localSessionId}`);
  }

  const effectiveSessionIdMap = normalizeSessionIdMap(params.sessionIdMap);
  if (typeof manifest.sessionId === 'string' && manifest.sessionId) {
    effectiveSessionIdMap[manifest.sessionId] = localSessionId;
  }
  const remapped = serializeEventsWithRemap(parsedEvents, effectiveSessionIdMap);
  const eventCount = remapped.serializedLines.length;
  const restoredCatalog = remapped.subagentCatalog;
  const headerLine = JSON.stringify(header);
  const eventsBody = eventCount > 0 ? `${remapped.serializedLines.join('\n')}\n` : '';
  remapped.serializedLines.length = 0;
  const useZstd = params.compression !== 'none' && typeof zlib.zstdCompressSync === 'function';
  const fileBytes = useZstd
    ? encodeSessionLogZstd(headerLine, eventsBody)
    : Buffer.from(`${headerLine}\n${eventsBody}`, 'utf8');

  params.beforePersist?.();
  const created = fs.mkdirSync(projectDirPath, { recursive: true });
  try {
    fs.mkdirSync(sessionDirPath);
  } catch (err) {
    if (/** @type {NodeJS.ErrnoException} */ (err).code === 'EEXIST') {
      throw createCloudError('SESSION_ALREADY_EXISTS', `Local session directory already exists for ${localSessionId}`);
    }
    throw err;
  }
  /** @type {string[]} */
  let newObjects = [];
  try {
    const { restoredCount, newlyCreatedPaths } = writeVerifiedAttachments(dshHome, preparedAttachments);
    newObjects = newlyCreatedPaths;
    if (ensureScratchCwd) fs.mkdirSync(resolvedCwd, { recursive: true });
    const { safePath: targetFile } = assertNoSymlinkSegmentsUnder(
      sessionDirPath,
      path.join(sessionDirPath, useZstd ? 'session.v4.jsonl.zstd' : 'session.v4.jsonl'),
      { forbidTargetDirectory: true },
    );
    atomicWriteFileSync(targetFile, fileBytes, { mode: 0o600 });
    return { targetFile, eventCount, restoredCount, subagentCatalog: restoredCatalog };
  } catch (err) {
    try {
      fs.rmdirSync(sessionDirPath);
      if (created) fs.rmdirSync(projectDirPath);
      if (created && created !== projectDirPath) fs.rmdirSync(sessionsRoot);
    } catch { /* not empty or already gone */ }
    for (const attPath of newObjects) {
      try { fs.rmSync(attPath, { force: true }); } catch { /* best-effort rollback */ }
    }
    throw err;
  }
}

/** @param {string} dshHome @param {Record<string, any>} manifest @param {Record<string, any>} opts */
function resolveRestorePlacement(dshHome, manifest, opts) {
  const explicitTargetCwd = validateOptionalTargetCwd(opts.targetCwd);
  const allowedCwd = opts.expectedPlacement?.allowedCwd ? validateOptionalTargetCwd(opts.expectedPlacement.allowedCwd) : undefined;
  const resolvedCwd = explicitTargetCwd || allowedCwd || path.join(dshHome, 'no-workspace');
  if (allowedCwd && path.resolve(resolvedCwd) !== path.resolve(allowedCwd)) {
    throw createCloudError('VALIDATION_ERROR', `targetCwd ${resolvedCwd} violates placement cwd ${allowedCwd}`);
  }
  const expectedPreset = opts.expectedAgentPreset || opts.expectedPlacement?.agentPreset || null;
  if (expectedPreset && manifest.lineage?.agentPreset && manifest.lineage.agentPreset !== expectedPreset) {
    throw createCloudError('VALIDATION_ERROR', `Session agentPreset ${manifest.lineage.agentPreset} does not match ${expectedPreset}`);
  }
  return { resolvedCwd, ensureScratchCwd: !explicitTargetCwd && !allowedCwd, expectedPreset };
}

/**
 * Restore a verified Portable Session Bundle into `dshHome` as an independent local Harness v4 session log.
 * @param {Record<string, any>} bundle
 * @param {{ dshHome?: string, localSessionId?: string, parentSessionId?: string, sessionIdMap?: Record<string, string>, targetCwd?: string, expectedAgentPreset?: string, expectedPlacement?: { allowedCwd?: string, agentPreset?: string }, compression?: 'zstd' | 'none', beforePersist?: () => void, now?: () => number }} [opts]
 */
function restoreBundleToLocalSession(bundle, opts = {}) {
  const nowFn = typeof opts.now === 'function' ? opts.now : () => Date.now();
  const dshHome = opts.dshHome ? path.resolve(opts.dshHome) : tryGetDesktopDshHome();
  if (!dshHome) throw createCloudError('DSH_HOME_UNAVAILABLE', 'Desktop DSH_HOME is not available');

  const { manifest, expectedBundleSha } = validateBundleImportEnvelope(bundle);
  const { parsedEvents } = parseVerifiedBundleEvents(bundle, manifest);
  const preparedAttachments = prepareVerifiedAttachments(
    manifest.attachments === undefined ? [] : manifest.attachments,
    bundle.blobs === undefined ? {} : bundle.blobs,
  );
  const localSessionId = pickLocalImportSessionId(opts.localSessionId, nowFn);
  const { resolvedCwd, ensureScratchCwd, expectedPreset } = resolveRestorePlacement(dshHome, manifest, opts);
  const { header, inheritedEventCount } = buildRestoredSessionHeader(
    manifest, parsedEvents, localSessionId, resolvedCwd,
    { parentSessionId: opts.parentSessionId, sessionIdMap: opts.sessionIdMap }, nowFn,
  );
  if (expectedPreset) header.agentPreset = expectedPreset;

  const { targetFile, eventCount, restoredCount, subagentCatalog: restoredCatalog } = persistRestoredSessionFiles({
    dshHome, resolvedCwd, ensureScratchCwd, localSessionId, manifest, header, parsedEvents, preparedAttachments,
    sessionIdMap: opts.sessionIdMap, compression: opts.compression, beforePersist: opts.beforePersist,
  });

  return {
    ok: true, localSessionId, cloudSessionId: manifest.sessionId,
    bundleId: typeof bundle.bundleId === 'string' ? bundle.bundleId : null,
    bundleSha256: expectedBundleSha,
    spaceId: typeof bundle.spaceId === 'string' ? bundle.spaceId : (manifest.spaceId || null),
    sessionPath: targetFile, cwd: resolvedCwd || null, eventCount, attachmentCount: restoredCount,
    lineage: {
      parentSession: typeof header.parentSession === 'string' ? header.parentSession : null,
      isSeeded: Boolean(header.isSeeded), inheritedEventCount,
      delegationDepth: Number(header.delegationDepth || 0), origin: header.origin || 'primary',
      subagentCatalog: restoredCatalog,
    },
  };
}

module.exports = {
  DEFAULT_BUNDLE_WORKER_RESOURCE_LIMITS,
  sha256Hex,
  computeBundleSha256,
  encodeSegment,
  projectKey,
  decodeSessionLogBytes,
  encodeSessionLogZstd,
  packLocalSessionToBundle,
  restoreBundleToLocalSession,
  createPortableBundleWorker,
  packLocalSessionToBundleAsync,
  restoreBundleToLocalSessionAsync,
};
