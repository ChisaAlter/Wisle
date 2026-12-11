'use strict';

/**
 * Desktop shell adapter around `vendor/dsh-shared/lib/git-snapshot-core.cjs`.
 * Resolves the shell's discovered git executable (`probeGitExecutable`) and
 * validates auxiliary packfile paths against `workspace-authority.js` while
 * inheriting all hook/filter/symlink hardening from `git-snapshot-core`.
 */

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { loadGitSnapshotCore } = require('../../shared/git-snapshot-core');
const { GIT_TIMEOUT_MS, probeGitExecutable } = require('../git-exec');
const { isPathInside, hasGitDirSegment, hasGitMetadataTarget } = require('../workspace-authority');
const { createCloudError, errorCodeOf } = require('./crypto-envelope');

const HANDOFF_PACK_STAGING_DIRNAME = 'wisle-handoff-packs';
const snapshotCore = loadGitSnapshotCore();
const { normalizeSnapshotId, parsePorcelainZ } = snapshotCore;

/**
 * Resolve desktop-probed git executable path (falling back to `'git'`).
 * @returns {string}
 */
function resolveDesktopGitBin() {
  return probeGitExecutable() || 'git';
}

/**
 * Run hardened git (`-c core.hooksPath=/dev/null -c core.fsmonitor=false`) and
 * throw a structured cloud error on non-zero exit.
 * @param {string} cwd
 * @param {string[]} args
 * @param {{
 *   input?: Buffer | string,
 *   binary?: boolean,
 *   env?: NodeJS.ProcessEnv,
 *   timeoutMs?: number,
 *   maxBytes?: number,
 * }} [options]
 * @returns {Promise<{ code: number, stdout: string, stdoutBuffer: Buffer, stderr: string, timedOut: boolean, missing: boolean }>}
 */
async function execGitOrThrow(cwd, args, options = {}) {
  const result = await snapshotCore.runGitHardened(cwd, args, {
    ...options,
    timeoutMs: options.timeoutMs ?? GIT_TIMEOUT_MS,
    gitBin: resolveDesktopGitBin(),
  });
  if (result.code !== 0) {
    throw createCloudError(
      'GIT_COMMAND_FAILED',
      `git ${args[0] || ''} failed (${result.code}): ${result.stderr.trim() || result.stdout.trim() || 'unknown error'}`,
    );
  }
  return result;
}

/**
 * Validate a snapshot or worktree identifier.
 * @param {unknown} raw
 * @param {string} fieldName
 * @returns {string}
 */
function normalizeHandoffId(raw, fieldName) {
  return normalizeSnapshotId(raw, fieldName);
}

/** @param {string} root */
function normalizeAuthorizedRoot(root) {
  try {
    return fs.realpathSync.native(root);
  } catch {
    return path.resolve(root);
  }
}

/**
 * Return the canonical path to the dedicated Wisle handoff packfile staging
 * subdirectory under `os.tmpdir()`.
 * @returns {string}
 */
function getHandoffPackStagingDir() {
  const tmpReal = fs.realpathSync.native(os.tmpdir());
  return path.join(tmpReal, HANDOFF_PACK_STAGING_DIRNAME);
}

/**
 * True when a canonicalized parent directory resides inside the dedicated Wisle
 * handoff staging subdirectory and that staging root is a real directory.
 * @param {string} realParent
 * @returns {boolean}
 */
function isInsideHandoffStagingDir(realParent) {
  const stagingDir = getHandoffPackStagingDir();
  if (!isPathInside(stagingDir, realParent)) return false;
  try {
    const stat = fs.lstatSync(stagingDir);
    return !stat.isSymbolicLink() && stat.isDirectory();
  } catch {
    return false;
  }
}

/**
 * Verify leaf existence, file type (regular file, never symlink/directory),
 * and canonical realpath containment for a validated packfile path.
 * @param {string} safePath
 * @param {string} candidatePath
 * @param {string[]} authorizedRoots
 * @param {'read' | 'write' | 'delete'} mode
 */
function assertSafePackLeaf(safePath, candidatePath, authorizedRoots, mode) {
  let leafStat;
  try {
    leafStat = fs.lstatSync(safePath);
  } catch (error) {
    if (errorCodeOf(error) === 'ENOENT') {
      if (mode === 'write') return;
      throw createCloudError('ENOENT', `packPath does not exist: ${candidatePath}`);
    }
    throw createCloudError('WORKSPACE_UNAUTHORIZED', `packPath cannot be inspected: ${candidatePath}`);
  }
  if (leafStat.isSymbolicLink() || !leafStat.isFile()) {
    throw createCloudError('WORKSPACE_UNAUTHORIZED', 'packPath must be a regular file and must not be a symlink or directory');
  }
  let realLeaf;
  try {
    realLeaf = fs.realpathSync.native(safePath);
  } catch {
    throw createCloudError('WORKSPACE_UNAUTHORIZED', `packPath cannot be resolved: ${candidatePath}`);
  }
  if (hasGitDirSegment(realLeaf)) {
    throw createCloudError('WORKSPACE_UNAUTHORIZED', 'packPath must never reside inside .git');
  }
  const leafInStaging = isInsideHandoffStagingDir(path.dirname(realLeaf));
  const leafInAuth = authorizedRoots.some((root) => isPathInside(root, realLeaf));
  if (!leafInStaging && !leafInAuth) {
    throw createCloudError('WORKSPACE_UNAUTHORIZED', `packPath realpath escapes authorized roots: ${candidatePath}`);
  }
}

/**
 * Validate an auxiliary pack file path so it resides inside an authorized
 * workspace or the dedicated Wisle handoff staging subdirectory under
 * `os.tmpdir()`, never lands inside `.git`, and is never a symlink or
 * non-regular file (such as a directory).
 * @param {string} candidatePath
 * @param {string[]} authorizedRoots
 * @param {{ mode?: 'read' | 'write' | 'delete' }} [options]
 * @returns {string}
 */
function assertSafePackFilePath(candidatePath, authorizedRoots, options = {}) {
  const mode = options.mode || 'read';
  if (typeof candidatePath !== 'string' || !candidatePath.trim() || /[\0\r\n]/.test(candidatePath)) {
    throw createCloudError('VALIDATION_ERROR', 'Invalid packPath');
  }
  const resolved = path.resolve(candidatePath.trim());
  if (hasGitDirSegment(resolved) || hasGitMetadataTarget(path.dirname(resolved))) {
    throw createCloudError('WORKSPACE_UNAUTHORIZED', 'packPath must never reside inside .git');
  }
  let realParent;
  try {
    const parentStat = fs.lstatSync(path.dirname(resolved));
    if (parentStat.isSymbolicLink()) {
      throw createCloudError('WORKSPACE_UNAUTHORIZED', 'packPath parent directory must not be a symlink');
    }
    realParent = fs.realpathSync.native(path.dirname(resolved));
  } catch (err) {
    if (err && typeof err === 'object' && 'code' in err && err.code === 'WORKSPACE_UNAUTHORIZED') throw err;
    throw createCloudError('WORKSPACE_UNAUTHORIZED', 'packPath parent directory must exist');
  }
  if (hasGitDirSegment(realParent)) {
    throw createCloudError('WORKSPACE_UNAUTHORIZED', 'packPath must never reside inside .git');
  }
  const normalizedRoots = authorizedRoots.map(normalizeAuthorizedRoot);
  const inStaging = isInsideHandoffStagingDir(realParent);
  const inAuth = normalizedRoots.some((root) => isPathInside(root, realParent));
  if (!inStaging && !inAuth) {
    throw createCloudError('WORKSPACE_UNAUTHORIZED', `packPath is outside authorized roots: ${candidatePath}`);
  }
  const safePath = path.join(realParent, path.basename(resolved));
  if (hasGitDirSegment(safePath)) {
    throw createCloudError('WORKSPACE_UNAUTHORIZED', 'packPath must never reside inside .git');
  }
  assertSafePackLeaf(safePath, candidatePath, normalizedRoots, mode);
  return safePath;
}

/**
 * Validate optional `packPath` / `packOutPath` against the dedicated handoff
 * staging directory and workspace boundaries, returning workspace-relative
 * paths for standing-grant `pathPrefixes` enforcement.
 * @param {string[]} authorizedRoots
 * @param {string} authorizedCwd
 * @param {string[]} packCandidates
 * @returns {{ ok: true, packRelativePaths: string[], packPathOutsideCwd: boolean } | { ok: false, reason: string }}
 */
function verifyRequestPackPaths(authorizedRoots, authorizedCwd, packCandidates) {
  /** @type {string[]} */
  const packRelativePaths = [];
  let packPathOutsideCwd = false;
  const normalizedRoots = authorizedRoots.map(normalizeAuthorizedRoot);
  for (const candidate of packCandidates) {
    if (/[\0\r\n]/.test(candidate)) {
      return { ok: false, reason: 'pack-path-unauthorized' };
    }
    const resolved = path.resolve(candidate);
    if (hasGitDirSegment(resolved) || hasGitMetadataTarget(path.dirname(resolved))) {
      return { ok: false, reason: 'pack-path-unauthorized' };
    }
    let realParent;
    try {
      realParent = fs.realpathSync.native(path.dirname(resolved));
    } catch {
      return { ok: false, reason: 'pack-path-unauthorized' };
    }
    if (hasGitDirSegment(realParent)) {
      return { ok: false, reason: 'pack-path-unauthorized' };
    }
    const safeCandidate = path.join(realParent, path.basename(resolved));
    if (hasGitDirSegment(safeCandidate)) {
      return { ok: false, reason: 'pack-path-unauthorized' };
    }
    if (isInsideHandoffStagingDir(realParent)) {
      continue;
    }
    if (isPathInside(authorizedCwd, realParent)) {
      const packRel = path.relative(authorizedCwd, safeCandidate).replaceAll('\\', '/') || '.';
      packRelativePaths.push(packRel);
      continue;
    }
    if (normalizedRoots.some((root) => isPathInside(root, realParent))) {
      packPathOutsideCwd = true;
      continue;
    }
    return { ok: false, reason: 'pack-path-unauthorized' };
  }
  return { ok: true, packRelativePaths, packPathOutsideCwd };
}

module.exports = {
  resolveDesktopGitBin,
  execGitOrThrow,
  normalizeHandoffId,
  parsePorcelainZ,
  getHandoffPackStagingDir,
  assertSafePackFilePath,
  verifyRequestPackPaths,
};
