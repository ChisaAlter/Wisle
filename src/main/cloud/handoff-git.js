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
const { createCloudError } = require('./crypto-envelope');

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

/** @param {string} finalPath */
function assertPackLeafSafe(finalPath) {
  let leafStat;
  try {
    leafStat = fs.lstatSync(finalPath);
  } catch (err) {
    if (err && typeof err === 'object' && 'code' in err && err.code === 'ENOENT') return;
    throw err;
  }
  if (leafStat.isSymbolicLink() || leafStat.isDirectory()) {
    throw createCloudError('WORKSPACE_UNAUTHORIZED', 'packPath must not be a symlink or directory');
  }
}

/**
 * Validate an auxiliary pack file path so it resides inside an authorized
 * workspace or OS temp dir and never lands inside `.git`.
 * @param {string} candidatePath
 * @param {string[]} authorizedRoots
 * @returns {string}
 */
function assertSafePackFilePath(candidatePath, authorizedRoots) {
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
  const tmpReal = fs.realpathSync.native(os.tmpdir());
  const inTmp = isPathInside(tmpReal, realParent);
  const inAuth = authorizedRoots.some((root) => isPathInside(normalizeAuthorizedRoot(root), realParent));
  if (!inTmp && !inAuth) {
    throw createCloudError('WORKSPACE_UNAUTHORIZED', `packPath is outside authorized roots: ${candidatePath}`);
  }
  const finalPath = path.join(realParent, path.basename(resolved));
  assertPackLeafSafe(finalPath);
  return finalPath;
}

module.exports = {
  resolveDesktopGitBin,
  execGitOrThrow,
  normalizeHandoffId,
  parsePorcelainZ,
  assertSafePackFilePath,
};
