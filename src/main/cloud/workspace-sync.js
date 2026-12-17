'use strict';

/**
 * Workspace directory snapshot packing, verification, staging unpack, conflict detection,
 * and atomic local apply for Unified Execution Switch (`WorkspaceSnapshotV1`).
 */

const fs = require('node:fs');
const path = require('node:path');
const zlib = require('node:zlib');
const { atomicWriteFileSync, safeRemoveSync } = require('../../shared/fs-safe');
const { createCloudError, isPlainObject } = require('./crypto-envelope');
const { assertNoSymlinkSegmentsUnder, assertSafeSha256, sha256EqualHex, sha256Hex } = require('./portable-bundle-jsonl');

const WORKSPACE_SNAPSHOT_SPEC_VERSION = 1;
const DEFAULT_EXCLUDED_RULES = Object.freeze([
  '.git',
  'node_modules',
  '.pnpm-store',
  'dist',
  'build',
  'out',
  '.next',
  '.nuxt',
  'target',
  '.venv',
  'venv',
  '__pycache__',
  '.pytest_cache',
  '.mypy_cache',
  '.turbo',
  '.cache',
  'coverage',
  '.DS_Store',
  'Thumbs.db',
  // Local secret env files must never be uploaded to the cloud sandbox (matching is done by `isSecretEnvFileName`).
  '.env',
  '.env.*',
]);
const DEFAULT_EXCLUDED_SET = new Set(DEFAULT_EXCLUDED_RULES);
const SECRET_ENV_FILE_EXEMPT_NAMES = new Set(['.env.example', '.env.sample', '.env.template', '.env.dist']);

const MAX_FILE_COUNT = 5000;
const MAX_SINGLE_FILE_BYTES = 8 * 1024 * 1024;
const MAX_TOTAL_BYTES = 32 * 1024 * 1024;
const MAX_ARCHIVE_BYTES = 32 * 1024 * 1024;
const MAX_GUNZIP_JSON_BYTES = 64 * 1024 * 1024;
const WORKSPACE_SLUG_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const WINDOWS_DRIVE_RE = /^[A-Za-z]:/;

/**
 * `.env` and `.env.*` (e.g. `.env.local`, `.env.production`) hold local secrets; `.env.example|sample|template|dist` are safe templates.
 * @param {string} name
 */
function isSecretEnvFileName(name) {
  if (typeof name !== 'string') return false;
  if (name === '.env') return true;
  return name.startsWith('.env.') && !SECRET_ENV_FILE_EXEMPT_NAMES.has(name);
}

/** @param {string} segment */
function isExcludedSegment(segment) {
  return DEFAULT_EXCLUDED_SET.has(segment) || segment.startsWith('.wisle-') || isSecretEnvFileName(segment);
}

/**
 * Drop baseline entries that are no longer syncable (e.g. a legacy binding recorded before `.env` became excluded),
 * so they can never be treated as conflicts or deletion targets.
 * @param {Record<string, string> | null | undefined} baselineFiles
 * @returns {Record<string, string>}
 */
function filterSyncableBaseline(baselineFiles) {
  /** @type {Record<string, string>} */
  const out = {};
  if (!isPlainObject(baselineFiles)) return out;
  for (const [relPath, sha] of Object.entries(baselineFiles)) {
    if (typeof relPath === 'string' && relPath.split('/').every((seg) => seg && !isExcludedSegment(seg))) out[relPath] = /** @type {string} */ (sha);
  }
  return out;
}

/** @param {string} a @param {string} b */
function compareAscii(a, b) {
  if (a < b) return -1;
  if (a > b) return 1;
  return 0;
}

/** @param {number} rawMode */
function normalizeFileMode(rawMode) {
  return (Number(rawMode) & 0o111) ? 0o755 : 0o644;
}

/** @param {string} localCwd */
function buildWorkspaceSlug(localCwd) {
  const resolved = path.resolve(localCwd);
  const rawBase = path.basename(resolved) || 'project';
  const cleaned = rawBase
    .replace(/[^A-Za-z0-9._-]+/g, '-')
    .replace(/\.{2,}/g, '.')
    .replace(/^[^A-Za-z0-9]+/, '')
    .slice(0, 48)
    .replace(/[.-]+$/, '');
  const prefix = cleaned || 'project';
  const hash8 = sha256Hex(Buffer.from(resolved.replace(/\\/g, '/'), 'utf8')).slice(0, 8);
  const slug = `${prefix}-${hash8}`;
  if (!WORKSPACE_SLUG_RE.test(slug) || slug.includes('..')) {
    return `project-${hash8}`;
  }
  return slug;
}

/** @param {unknown} rawRelPath @returns {string} */
function validateWorkspaceRelPath(rawRelPath) {
  if (typeof rawRelPath !== 'string' || !rawRelPath) {
    throw createCloudError('WORKSPACE_PATH_INVALID', 'Workspace relPath must be a non-empty string');
  }
  if (rawRelPath.includes('\0') || rawRelPath.includes('\\') || rawRelPath.startsWith('/') || rawRelPath.endsWith('/') || WINDOWS_DRIVE_RE.test(rawRelPath)) {
    throw createCloudError('WORKSPACE_PATH_INVALID', `Forbidden workspace relPath: ${rawRelPath}`);
  }
  const segments = rawRelPath.split('/');
  for (const seg of segments) {
    if (!seg || seg === '.' || seg === '..' || isExcludedSegment(seg)) {
      throw createCloudError('WORKSPACE_PATH_INVALID', `Forbidden workspace path segment in ${rawRelPath}`);
    }
  }
  return rawRelPath;
}

/** @param {Array<{ relPath: string, sha256: string, bytes: number, mode: number }>} entries */
function computeWorkspaceDigest(entries) {
  const canonical = entries.map((e) => ({
    relPath: e.relPath,
    sha256: e.sha256,
    bytes: e.bytes,
    mode: e.mode,
  }));
  return sha256Hex(Buffer.from(JSON.stringify(canonical), 'utf8'));
}

/** @param {string} rootDir @param {string} relPath */
function resolveSafeChildPath(rootDir, relPath) {
  const cleanRel = validateWorkspaceRelPath(relPath);
  const fullPath = path.resolve(rootDir, ...cleanRel.split('/'));
  const relBack = path.relative(rootDir, fullPath);
  if (!relBack || relBack.startsWith('..') || path.isAbsolute(relBack)) {
    throw createCloudError('WORKSPACE_PATH_INVALID', `Resolved path escapes root: ${relPath}`);
  }
  return fullPath;
}

/** @param {string} filePath */
function lstatOrNull(filePath) {
  try {
    return fs.lstatSync(filePath);
  } catch (err) {
    const code = err && typeof err === 'object' ? /** @type {any} */ (err).code : '';
    if (code === 'ENOENT' || code === 'ENOTDIR') return null;
    throw err;
  }
}

/**
 * Scan non-excluded regular files under `rootDir`.
 * @param {string} rootDir
 * @param {{ enforceLimits?: boolean, maxFileCount?: number, maxSingleFileBytes?: number, maxTotalBytes?: number }} [opts]
 * @returns {{ entries: Array<{ relPath: string, sha256: string, bytes: number, mode: number, contentBase64?: string }>, totalBytes: number }}
 */
function scanWorkspaceRegularFiles(rootDir, opts = {}) {
  const resolvedRoot = path.resolve(rootDir);
  const enforceLimits = opts.enforceLimits === true;
  const maxFileCount = Number.isInteger(opts.maxFileCount) && Number(opts.maxFileCount) > 0 ? Number(opts.maxFileCount) : MAX_FILE_COUNT;
  const maxSingleFileBytes = Number.isInteger(opts.maxSingleFileBytes) && Number(opts.maxSingleFileBytes) > 0 ? Number(opts.maxSingleFileBytes) : MAX_SINGLE_FILE_BYTES;
  const maxTotalBytes = Number.isInteger(opts.maxTotalBytes) && Number(opts.maxTotalBytes) > 0 ? Number(opts.maxTotalBytes) : MAX_TOTAL_BYTES;
  /** @type {Array<{ relPath: string, sha256: string, bytes: number, mode: number, contentBase64?: string }>} */
  const entries = [];
  let totalBytes = 0;

  /** @param {string} dir @param {string} relPrefix */
  function walk(dir, relPrefix) {
    const dirents = fs.readdirSync(dir, { withFileTypes: true });
    dirents.sort((a, b) => compareAscii(a.name, b.name));
    for (const dirent of dirents) {
      if (isExcludedSegment(dirent.name)) continue;
      const fullPath = path.join(dir, dirent.name);
      const stat = lstatOrNull(fullPath);
      if (!stat || stat.isSymbolicLink()) continue;
      const relPath = relPrefix ? `${relPrefix}/${dirent.name}` : dirent.name;
      if (stat.isDirectory()) {
        walk(fullPath, relPath);
        continue;
      }
      if (!stat.isFile()) continue;
      if (enforceLimits) {
        if (entries.length >= maxFileCount) {
          throw createCloudError('WORKSPACE_SYNC_TOO_LARGE', `Workspace exceeds max file count (${maxFileCount})`);
        }
        if (stat.size > maxSingleFileBytes) {
          throw createCloudError('WORKSPACE_SYNC_TOO_LARGE', `File ${relPath} exceeds max size (${maxSingleFileBytes} bytes)`);
        }
        if (totalBytes + stat.size > maxTotalBytes) {
          throw createCloudError('WORKSPACE_SYNC_TOO_LARGE', `Workspace exceeds max total size (${maxTotalBytes} bytes)`);
        }
      }
      const bytesBuf = fs.readFileSync(fullPath);
      totalBytes += bytesBuf.byteLength;
      entries.push({
        relPath,
        sha256: sha256Hex(bytesBuf),
        bytes: bytesBuf.byteLength,
        mode: normalizeFileMode(stat.mode),
        ...(enforceLimits ? { contentBase64: bytesBuf.toString('base64') } : {}),
      });
    }
  }

  walk(resolvedRoot, '');
  entries.sort((a, b) => compareAscii(a.relPath, b.relPath));
  return { entries, totalBytes };
}

/**
 * Determine whether `localCwd` is a real project directory eligible for workspace sync.
 * @param {string | undefined} localCwd
 * @param {string} dshHome
 * @returns {boolean}
 */
function isSyncableLocalWorkspaceDir(localCwd, dshHome) {
  if (typeof localCwd !== 'string' || !localCwd.trim()) return false;
  const resolved = path.resolve(localCwd.trim());
  if (dshHome) {
    const resolvedHome = path.resolve(dshHome);
    const relToHome = path.relative(resolvedHome, resolved);
    if (relToHome === '' || (!relToHome.startsWith('..') && !path.isAbsolute(relToHome))) {
      return false;
    }
  }
  const stat = lstatOrNull(resolved);
  return Boolean(stat && stat.isDirectory() && !stat.isSymbolicLink());
}

/**
 * Pack a local project directory into `WorkspaceSnapshotV1` plus baseline file hashes.
 * @param {string} localCwd
 * @param {{ maxFileCount?: number, maxSingleFileBytes?: number, maxTotalBytes?: number }} [opts]
 */
function packLocalWorkspace(localCwd, opts = {}) {
  const resolvedRoot = path.resolve(localCwd);
  const rootStat = lstatOrNull(resolvedRoot);
  if (!rootStat || !rootStat.isDirectory() || rootStat.isSymbolicLink()) {
    throw createCloudError('VALIDATION_ERROR', `Local workspace directory is invalid: ${localCwd}`);
  }
  const { entries, totalBytes } = scanWorkspaceRegularFiles(resolvedRoot, { ...opts, enforceLimits: true });
  const workspaceDigest = computeWorkspaceDigest(entries);
  const jsonBytes = Buffer.from(JSON.stringify({ entries }), 'utf8');
  const gzipBytes = zlib.gzipSync(jsonBytes);
  if (gzipBytes.byteLength > MAX_ARCHIVE_BYTES) {
    throw createCloudError('WORKSPACE_SYNC_TOO_LARGE', `Compressed workspace archive exceeds limit (${MAX_ARCHIVE_BYTES} bytes)`);
  }
  const archiveSha256 = sha256Hex(gzipBytes);
  const projectName = (path.basename(resolvedRoot) || 'project').slice(0, 128);
  const workspaceSlug = buildWorkspaceSlug(resolvedRoot);
  /** @type {Record<string, string>} */
  const baselineFiles = {};
  const publicEntries = entries.map((entry) => {
    baselineFiles[entry.relPath] = entry.sha256;
    return { relPath: entry.relPath, sha256: entry.sha256, bytes: entry.bytes, mode: entry.mode };
  });
  return {
    snapshot: {
      specVersion: WORKSPACE_SNAPSHOT_SPEC_VERSION,
      projectName,
      workspaceSlug,
      excludedRules: [...DEFAULT_EXCLUDED_RULES],
      fileCount: entries.length,
      totalBytes,
      workspaceDigest,
      codec: 'gzip',
      archiveSha256,
      archiveBase64: gzipBytes.toString('base64'),
    },
    entries: publicEntries,
    baselineFiles,
    fileCount: entries.length,
    totalBytes,
    workspaceDigest,
    workspaceSlug,
  };
}

/** @param {Record<string, any>} snapshot */
function decodeVerifiedWorkspaceSnapshot(snapshot) {
  if (!isPlainObject(snapshot)) {
    throw createCloudError('VALIDATION_ERROR', 'Workspace snapshot must be a plain object');
  }
  if (snapshot.specVersion !== WORKSPACE_SNAPSHOT_SPEC_VERSION) {
    throw createCloudError('VALIDATION_ERROR', `Unsupported workspaceSnapshot specVersion: ${String(snapshot.specVersion)}`);
  }
  if (snapshot.codec !== 'gzip') {
    throw createCloudError('VALIDATION_ERROR', `Unsupported workspaceSnapshot codec: ${String(snapshot.codec)}`);
  }
  if (typeof snapshot.workspaceSlug !== 'string' || !WORKSPACE_SLUG_RE.test(snapshot.workspaceSlug) || snapshot.workspaceSlug.includes('..')) {
    throw createCloudError('VALIDATION_ERROR', `Invalid workspaceSlug: ${String(snapshot.workspaceSlug || '')}`);
  }
  const expectedArchiveSha = assertSafeSha256(String(snapshot.archiveSha256 || ''), 'workspaceSnapshot.archiveSha256');
  const expectedDigest = assertSafeSha256(String(snapshot.workspaceDigest || ''), 'workspaceSnapshot.workspaceDigest');
  if (typeof snapshot.archiveBase64 !== 'string' || !snapshot.archiveBase64.trim()) {
    throw createCloudError('VALIDATION_ERROR', 'workspaceSnapshot.archiveBase64 is required');
  }
  const gzipBytes = Buffer.from(snapshot.archiveBase64, 'base64');
  if (gzipBytes.byteLength > MAX_ARCHIVE_BYTES) {
    throw createCloudError('WORKSPACE_SYNC_TOO_LARGE', `Workspace archive exceeds limit (${MAX_ARCHIVE_BYTES} bytes)`);
  }
  if (!sha256EqualHex(sha256Hex(gzipBytes), expectedArchiveSha)) {
    throw createCloudError('BUNDLE_INTEGRITY_ERROR', 'workspaceSnapshot.archiveSha256 mismatch');
  }
  const jsonText = zlib.gunzipSync(gzipBytes, { maxOutputLength: MAX_GUNZIP_JSON_BYTES }).toString('utf8');
  const payload = JSON.parse(jsonText);
  if (!isPlainObject(payload) || !Array.isArray(payload.entries)) {
    throw createCloudError('VALIDATION_ERROR', 'Decoded workspace archive missing entries array');
  }
  if (payload.entries.length > MAX_FILE_COUNT || payload.entries.length !== Number(snapshot.fileCount)) {
    throw createCloudError('BUNDLE_INTEGRITY_ERROR', 'workspaceSnapshot.fileCount mismatch or limit exceeded');
  }
  return { rawEntries: payload.entries, expectedDigest, expectedTotalBytes: Number(snapshot.totalBytes) };
}

/**
 * Verify a `WorkspaceSnapshotV1`, unpack it into `stagingWorkspaceDir`, and read back SHA-256 of every file.
 * @param {Record<string, any>} snapshot
 * @param {string} stagingWorkspaceDir
 */
function verifyAndUnpackWorkspaceSnapshot(snapshot, stagingWorkspaceDir) {
  const { rawEntries, expectedDigest, expectedTotalBytes } = decodeVerifiedWorkspaceSnapshot(snapshot);
  const resolvedStage = path.resolve(stagingWorkspaceDir);
  if (fs.existsSync(resolvedStage)) safeRemoveSync(resolvedStage);
  fs.mkdirSync(resolvedStage, { recursive: true });

  /** @type {Array<{ relPath: string, sha256: string, bytes: number, mode: number }>} */
  const entries = [];
  /** @type {Record<string, string>} */
  const fileMap = {};
  const stageVerifiedDirs = new Set();
  const seen = new Set();
  let totalBytes = 0;

  for (const raw of rawEntries) {
    if (!isPlainObject(raw)) throw createCloudError('VALIDATION_ERROR', 'Workspace entry must be an object');
    const relPath = validateWorkspaceRelPath(raw.relPath);
    if (seen.has(relPath)) throw createCloudError('BUNDLE_INTEGRITY_ERROR', `Duplicate workspace entry: ${relPath}`);
    seen.add(relPath);
    const expectedSha = assertSafeSha256(String(raw.sha256 || ''), `entry[${relPath}].sha256`);
    const contentBuf = Buffer.from(String(raw.contentBase64 || ''), 'base64');
    if (contentBuf.byteLength > MAX_SINGLE_FILE_BYTES || contentBuf.byteLength !== Number(raw.bytes)) {
      throw createCloudError('BUNDLE_INTEGRITY_ERROR', `Workspace entry size mismatch: ${relPath}`);
    }
    totalBytes += contentBuf.byteLength;
    if (totalBytes > MAX_TOTAL_BYTES) {
      throw createCloudError('WORKSPACE_SYNC_TOO_LARGE', `Workspace exceeds max total size (${MAX_TOTAL_BYTES} bytes)`);
    }
    if (!sha256EqualHex(sha256Hex(contentBuf), expectedSha)) {
      throw createCloudError('BUNDLE_INTEGRITY_ERROR', `Workspace entry SHA-256 mismatch: ${relPath}`);
    }
    const mode = normalizeFileMode(Number(raw.mode ?? 0o644));
    const dstPath = resolveSafeChildPath(resolvedStage, relPath);
    assertNoSymlinkSegmentsUnder(resolvedStage, dstPath, { forbidTargetDirectory: true, verifiedDirs: stageVerifiedDirs });
    fs.mkdirSync(path.dirname(dstPath), { recursive: true });
    // Staging is disposable and every file is read back + SHA-verified (and re-verified before local apply), so skip per-file fsync
    // while keeping atomic temp+rename via fs-safe (TC-1201: 500 files <= 2s).
    atomicWriteFileSync(dstPath, contentBuf, { mode, fsync: false });
    const readBack = fs.readFileSync(dstPath);
    if (!sha256EqualHex(sha256Hex(readBack), expectedSha)) {
      throw createCloudError('BUNDLE_INTEGRITY_ERROR', `Staged workspace read-back mismatch: ${relPath}`);
    }
    entries.push({ relPath, sha256: expectedSha, bytes: contentBuf.byteLength, mode });
    fileMap[relPath] = expectedSha;
  }

  entries.sort((a, b) => compareAscii(a.relPath, b.relPath));
  if (totalBytes !== expectedTotalBytes) {
    throw createCloudError('BUNDLE_INTEGRITY_ERROR', 'workspaceSnapshot.totalBytes mismatch');
  }
  const actualDigest = computeWorkspaceDigest(entries);
  if (!sha256EqualHex(actualDigest, expectedDigest)) {
    throw createCloudError('BUNDLE_INTEGRITY_ERROR', 'workspaceSnapshot.workspaceDigest mismatch');
  }
  return { entries, fileMap, workspaceDigest: actualDigest, fileCount: entries.length, totalBytes };
}

/**
 * Compare current local files against `baselineFiles` and `cloudEntries` to detect conflicts and safe deletes.
 * Never touches excluded directories or local untracked files absent from `baselineFiles`.
 * @param {string} localCwd
 * @param {Record<string, string> | null | undefined} baselineFiles
 * @param {Array<{ relPath: string, sha256: string, bytes?: number, mode?: number }>} cloudEntries
 */
function detectLocalWorkspaceConflicts(localCwd, baselineFiles, cloudEntries) {
  const resolvedLocal = path.resolve(localCwd);
  const baseline = filterSyncableBaseline(baselineFiles);
  const localScan = lstatOrNull(resolvedLocal)?.isDirectory()
    ? scanWorkspaceRegularFiles(resolvedLocal, { enforceLimits: false }).entries
    : [];
  /** @type {Map<string, string>} */
  const localMap = new Map(localScan.map((e) => [e.relPath, e.sha256]));
  /** @type {Map<string, { relPath: string, sha256: string, mode: number }>} */
  const cloudMap = new Map(cloudEntries.map((e) => [e.relPath, { relPath: e.relPath, sha256: e.sha256, mode: normalizeFileMode(e.mode ?? 0o644) }]));

  /** @type {string[]} */
  const conflicts = [];
  /** @type {Array<{ relPath: string, sha256: string, mode: number }>} */
  const toApply = [];
  /** @type {string[]} */
  const toDelete = [];

  for (const [relPath, cloudEntry] of cloudMap.entries()) {
    const baseSha = typeof baseline[relPath] === 'string' ? baseline[relPath] : null;
    const localSha = localMap.get(relPath) ?? null;
    if (localSha === cloudEntry.sha256) continue;
    const localChanged = baseSha === null ? localSha !== null : localSha !== baseSha;
    if (localChanged) {
      conflicts.push(relPath);
    } else {
      toApply.push(cloudEntry);
    }
  }

  for (const [relPath, baseSha] of Object.entries(baseline)) {
    if (cloudMap.has(relPath)) continue;
    const localSha = localMap.get(relPath) ?? null;
    if (localSha === null) continue;
    if (localSha !== baseSha) {
      conflicts.push(relPath);
    } else {
      toDelete.push(relPath);
    }
  }

  conflicts.sort(compareAscii);
  toApply.sort((a, b) => compareAscii(a.relPath, b.relPath));
  toDelete.sort(compareAscii);
  return { conflicts, toApply, toDelete };
}

/** @param {string} rootDir @param {string} filePath */
function pruneEmptyParentDirs(rootDir, filePath) {
  const resolvedRoot = path.resolve(rootDir);
  let cur = path.dirname(filePath);
  while (cur.length > resolvedRoot.length && cur.startsWith(resolvedRoot)) {
    try {
      if (fs.readdirSync(cur).length > 0) break;
      fs.rmdirSync(cur);
    } catch {
      break;
    }
    cur = path.dirname(cur);
  }
}

/**
 * Atomically apply a verified staged workspace directory into `localCwd`.
 * @param {string} localCwd
 * @param {string} stagingWorkspaceDir
 * @param {{
 *   baselineFiles?: Record<string, string> | null,
 *   cloudEntries: Array<{ relPath: string, sha256: string, bytes?: number, mode?: number }>,
 *   workspaceDigest?: string,
 *   conflictPolicy?: 'fail' | 'overwrite',
 * }} opts
 */
function applyStagedWorkspaceToLocal(localCwd, stagingWorkspaceDir, opts) {
  const resolvedLocal = path.resolve(localCwd);
  const resolvedStage = path.resolve(stagingWorkspaceDir);
  const conflictPolicy = opts?.conflictPolicy === 'overwrite' ? 'overwrite' : 'fail';
  const cloudEntries = Array.isArray(opts?.cloudEntries) ? opts.cloudEntries : [];
  const baseline = filterSyncableBaseline(opts?.baselineFiles);
  const { conflicts, toApply, toDelete } = detectLocalWorkspaceConflicts(resolvedLocal, baseline, cloudEntries);

  if (conflicts.length > 0 && conflictPolicy !== 'overwrite') {
    const err = createCloudError(
      'WORKSPACE_LOCAL_CONFLICT',
      `Local workspace has conflicting changes in ${conflicts.length} file(s): ${conflicts.slice(0, 5).join(', ')}`,
    );
    /** @type {any} */ (err).conflicts = conflicts;
    throw err;
  }

  fs.mkdirSync(resolvedLocal, { recursive: true });
  const writeTargets = conflictPolicy === 'overwrite'
    ? cloudEntries.map((e) => ({ relPath: e.relPath, sha256: e.sha256, mode: normalizeFileMode(e.mode ?? 0o644) }))
    : toApply;
  const deleteTargets = conflictPolicy === 'overwrite'
    ? Object.keys(baseline).filter((relPath) => !cloudEntries.some((e) => e.relPath === relPath))
    : toDelete;

  /** @type {string[]} */
  const appliedFiles = [];
  const applyStageDirs = new Set();
  const applyLocalDirs = new Set();
  for (const entry of writeTargets) {
    const srcPath = resolveSafeChildPath(resolvedStage, entry.relPath);
    const dstPath = resolveSafeChildPath(resolvedLocal, entry.relPath);
    assertNoSymlinkSegmentsUnder(resolvedStage, srcPath, { forbidTargetDirectory: true, verifiedDirs: applyStageDirs });
    assertNoSymlinkSegmentsUnder(resolvedLocal, dstPath, { forbidTargetDirectory: true, verifiedDirs: applyLocalDirs });
    const bytes = fs.readFileSync(srcPath);
    if (!sha256EqualHex(sha256Hex(bytes), entry.sha256)) {
      throw createCloudError('BUNDLE_INTEGRITY_ERROR', `Staged file corrupted before local apply: ${entry.relPath}`);
    }
    fs.mkdirSync(path.dirname(dstPath), { recursive: true });
    // Working-tree files follow git-checkout durability semantics (atomic temp+rename, no per-file fsync): the staged copy is SHA-verified
    // immediately above and stays available until activation completes, while per-file fsync cost ~8ms/file (TC-1201).
    atomicWriteFileSync(dstPath, bytes, { mode: entry.mode, fsync: false });
    appliedFiles.push(entry.relPath);
  }

  /** @type {string[]} */
  const deletedFiles = [];
  for (const relPath of deleteTargets) {
    const dstPath = resolveSafeChildPath(resolvedLocal, relPath);
    const stat = lstatOrNull(dstPath);
    if (!stat || stat.isSymbolicLink() || !stat.isFile()) continue;
    assertNoSymlinkSegmentsUnder(resolvedLocal, dstPath, { forbidTargetDirectory: true });
    safeRemoveSync(dstPath);
    pruneEmptyParentDirs(resolvedLocal, dstPath);
    deletedFiles.push(relPath);
  }

  const nextBaseline = Object.fromEntries(cloudEntries.map((e) => [e.relPath, e.sha256]));
  const digest = opts?.workspaceDigest || computeWorkspaceDigest(
    cloudEntries.map((e) => ({
      relPath: e.relPath,
      sha256: e.sha256,
      bytes: Number(e.bytes || 0),
      mode: normalizeFileMode(e.mode ?? 0o644),
    })),
  );
  return {
    synced: true,
    localCwd: resolvedLocal,
    appliedFiles,
    deletedFiles,
    workspaceDigest: digest,
    baselineFiles: nextBaseline,
  };
}

/**
 * Helper to look up and update persisted `workspaceBindings` inside switch `state.json`.
 * @param {Record<string, any>} data
 * @param {{ spaceId?: string, cloudRawSessionId?: string, logicalSessionId?: string, localSessionId?: string }} keys
 */
function findWorkspaceBinding(data, keys) {
  const bindings = isPlainObject(data?.workspaceBindings) ? data.workspaceBindings : {};
  const spaceId = typeof keys?.spaceId === 'string' ? keys.spaceId.trim() : '';
  const cloudId = typeof keys?.cloudRawSessionId === 'string' ? keys.cloudRawSessionId.trim() : '';
  const logicalId = typeof keys?.logicalSessionId === 'string' ? keys.logicalSessionId.trim() : '';
  const localId = typeof keys?.localSessionId === 'string' ? keys.localSessionId.trim() : '';
  const candidates = [
    spaceId && cloudId ? `cloud:${spaceId}:${cloudId}` : '',
    logicalId ? `logical:${logicalId}` : '',
    localId ? `local:${localId}` : '',
  ].filter(Boolean);
  for (const key of candidates) {
    if (isPlainObject(bindings[key])) return { ...bindings[key] };
  }
  return null;
}

/**
 * Store a workspace binding indexed by cloud session, logical session, and optional local session.
 * @param {Record<string, any>} data
 * @param {{ spaceId: string, localCwd: string, workspaceSlug?: string, baselineFiles?: Record<string, string>, workspaceDigest?: string, cloudRawSessionId?: string, logicalSessionId?: string, localSessionId?: string, updatedAtMs: number }} entry
 */
function saveWorkspaceBinding(data, entry) {
  if (!isPlainObject(data.workspaceBindings)) data.workspaceBindings = {};
  const record = {
    spaceId: entry.spaceId,
    localCwd: path.resolve(entry.localCwd),
    workspaceSlug: entry.workspaceSlug || buildWorkspaceSlug(entry.localCwd),
    baselineFiles: isPlainObject(entry.baselineFiles) ? { ...entry.baselineFiles } : {},
    workspaceDigest: entry.workspaceDigest || '',
    cloudRawSessionId: entry.cloudRawSessionId || '',
    logicalSessionId: entry.logicalSessionId || '',
    localSessionId: entry.localSessionId || '',
    updatedAtMs: entry.updatedAtMs,
  };
  if (entry.spaceId && entry.cloudRawSessionId) {
    data.workspaceBindings[`cloud:${entry.spaceId}:${entry.cloudRawSessionId}`] = record;
  }
  if (entry.logicalSessionId) {
    data.workspaceBindings[`logical:${entry.logicalSessionId}`] = record;
  }
  if (entry.localSessionId) {
    data.workspaceBindings[`local:${entry.localSessionId}`] = record;
  }
  return record;
}

/**
 * Extract serializable pending workspace binding metadata from a packed workspace result.
 * @param {Record<string, any> | null | undefined} packedWorkspace
 */
function buildPendingWorkspaceBinding(packedWorkspace) {
  if (!isPlainObject(packedWorkspace) || !packedWorkspace.localCwd) return null;
  return {
    localCwd: packedWorkspace.localCwd,
    workspaceSlug: packedWorkspace.workspaceSlug,
    baselineFiles: packedWorkspace.baselineFiles,
    workspaceDigest: packedWorkspace.workspaceDigest,
    fileCount: packedWorkspace.fileCount,
  };
}

/**
 * When a cloud session is bound to a local project directory that has since been renamed/deleted (or replaced by a file/symlink),
 * return the stale absolute path so callers can fail closed instead of silently degrading to a scratch dir.
 * Bindings that point inside `dshHome` (legacy/internal, not user projects) are ignored.
 * @param {Record<string, any> | null | undefined} storedBinding
 * @param {string | null | undefined} dshHome
 * @returns {string | null}
 */
function findMissingBoundWorkspaceDir(storedBinding, dshHome) {
  const raw = typeof storedBinding?.localCwd === 'string' ? storedBinding.localCwd.trim() : '';
  if (!raw) return null;
  const resolved = path.resolve(raw);
  if (isSyncableLocalWorkspaceDir(resolved, dshHome || '')) return null;
  if (dshHome) {
    const rel = path.relative(path.resolve(dshHome), resolved);
    if (rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel))) return null;
  }
  return resolved;
}

/**
 * Resolve `targetCwd` on `cloud-to-local` using persisted binding when explicit `targetCwd` is omitted.
 * @param {string | undefined} explicitTargetCwd
 * @param {Record<string, any> | null | undefined} storedBinding
 * @param {string | null | undefined} dshHome
 * @returns {string | undefined}
 */
function resolveTargetCwdFromBinding(explicitTargetCwd, storedBinding, dshHome) {
  if (explicitTargetCwd) return explicitTargetCwd;
  if (storedBinding?.localCwd && dshHome && isSyncableLocalWorkspaceDir(storedBinding.localCwd, dshHome)) {
    return path.resolve(storedBinding.localCwd);
  }
  return undefined;
}

/** @param {{ saveWorkspaceBinding: (entry: Record<string, any>) => any }} store @param {Record<string, any>} localRecord @param {Record<string, any>} updatedBase @param {Record<string, any> | null | undefined} remoteOp @param {number} nowMs */
function recordCloudCommitWorkspaceBinding(store, localRecord, updatedBase, remoteOp, nowMs) {
  const pendingWs = isPlainObject(updatedBase.pendingWorkspaceBinding) ? updatedBase.pendingWorkspaceBinding : null;
  if (!pendingWs || updatedBase.verifiedReceipt?.workspaceSynced !== true) return updatedBase.workspaceSync || null;
  const rawCloud = remoteOp?.placement?.activeRawSessionId
    || updatedBase.verifiedReceipt?.rawSessionId
    || updatedBase.preallocatedTargetIds?.rawSessionId
    || '';
  store.saveWorkspaceBinding({
    ...pendingWs,
    spaceId: localRecord.spaceId,
    cloudRawSessionId: typeof rawCloud === 'string' ? rawCloud.trim() : '',
    logicalSessionId: localRecord.logicalSessionId || localRecord.resourceId,
    localSessionId: localRecord.resourceId,
    updatedAtMs: nowMs,
  });
  return { synced: true, localCwd: pendingWs.localCwd, workspaceDigest: pendingWs.workspaceDigest, fileCount: pendingWs.fileCount };
}

/** @param {{ saveWorkspaceBinding: (entry: Record<string, any>) => any }} store @param {Record<string, any>} localRecord @param {Record<string, any>} updatedBase @param {Record<string, any> | null | undefined} activationResult @param {number} nowMs */
function recordLocalCommitWorkspaceBinding(store, localRecord, updatedBase, activationResult, nowMs) {
  if (activationResult?.workspaceSync?.synced !== true) return updatedBase.workspaceSync || null;
  const ws = activationResult.workspaceSync;
  store.saveWorkspaceBinding({
    spaceId: localRecord.spaceId,
    localCwd: ws.localCwd,
    baselineFiles: ws.baselineFiles,
    workspaceDigest: ws.workspaceDigest,
    logicalSessionId: localRecord.logicalSessionId || localRecord.resourceId,
    localSessionId: activationResult.rawSessionId,
    updatedAtMs: nowMs,
  });
  return { synced: true, localCwd: ws.localCwd, appliedFiles: ws.appliedFiles, deletedFiles: ws.deletedFiles, workspaceDigest: ws.workspaceDigest };
}

/**
 * Persist workspace binding on switch commit and return the UI-facing `workspaceSync` summary.
 * @param {{ saveWorkspaceBinding: (entry: Record<string, any>) => any }} store
 * @param {Record<string, any>} localRecord
 * @param {Record<string, any>} updatedBase
 * @param {Record<string, any> | null | undefined} remoteOp
 * @param {Record<string, any> | null | undefined} activationResult
 * @param {number} nowMs
 */
function recordCommittedWorkspaceBinding(store, localRecord, updatedBase, remoteOp, activationResult, nowMs) {
  return localRecord.direction === 'local-to-cloud'
    ? recordCloudCommitWorkspaceBinding(store, localRecord, updatedBase, remoteOp, nowMs)
    : recordLocalCommitWorkspaceBinding(store, localRecord, updatedBase, activationResult, nowMs);
}

module.exports = {
  WORKSPACE_SNAPSHOT_SPEC_VERSION,
  DEFAULT_EXCLUDED_RULES,
  MAX_FILE_COUNT,
  MAX_SINGLE_FILE_BYTES,
  MAX_TOTAL_BYTES,
  MAX_ARCHIVE_BYTES,
  buildWorkspaceSlug,
  validateWorkspaceRelPath,
  isSecretEnvFileName,
  computeWorkspaceDigest,
  isSyncableLocalWorkspaceDir,
  packLocalWorkspace,
  verifyAndUnpackWorkspaceSnapshot,
  detectLocalWorkspaceConflicts,
  applyStagedWorkspaceToLocal,
  findWorkspaceBinding,
  saveWorkspaceBinding,
  buildPendingWorkspaceBinding,
  resolveTargetCwdFromBinding,
  findMissingBoundWorkspaceDir,
  recordCommittedWorkspaceBinding,
};
