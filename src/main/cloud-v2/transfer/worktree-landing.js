'use strict';

/**
 * CAPY-Style Isolated Git Worktree Materializer & Safe Non-Git Extractor.
 *
 * Security & boundary invariants (master-plan §2.3-E, P2-7):
 * - Every Git invocation passes `-c core.hooksPath=/dev/null -c protocol.file.allow=never`
 *   and runs with `sanitizeSubprocessEnv` to prevent hook RCE or secret leakage.
 * - Handles branch and worktree directory collisions deterministically.
 * - Verifies free disk space (`>= 2 * uncompressedBytes + margin`) before landing.
 * - Inspects shallow clones, submodules, and LFS indicators cleanly.
 * - Rolls back via `git worktree remove --force`, `git worktree prune`, branch delete,
 *   and `safeRemoveSync` on any failure so zero orphans remain.
 * - Non-Git workspaces (or missing baseCommit fallback) extract safely via Stage 1
 *   `transfer-crypto.safeExtractEntries`.
 */

const { execFileSync } = require('node:child_process');
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { atomicWriteFileSync, createUniqueDir, safeRemoveSync } = require('../../../shared/fs-safe');
const { createCloudError, errorCodeOf } = require('../../crypto-envelope');
const { sanitizeSubprocessEnv } = require('../security/ssrf-guard');
const { safeExtractEntries, validateArchiveEntryPath } = require('../security/transfer-crypto');

const DEFAULT_DISK_MARGIN_BYTES = 512 * 1024 * 1024;
const GIT_SECURITY_ARGS = Object.freeze([
  '-c', 'core.hooksPath=/dev/null',
  '-c', 'protocol.file.allow=never',
]);

/**
 * @typedef {(args: string[], opts: { cwd: string, env: Record<string, string>, timeoutMs?: number }) => string} GitExecFn
 *
 * @typedef {object} MaterializeWorktreeInput
 * @property {string} repoDir
 * @property {string} worktreeBaseDir
 * @property {(path: string, repo: string | null, branch: string | null) => void} [onAllocate]
 * @property {string} opId
 * @property {string} [baseCommit]
 * @property {string} [branchPrefix]
 * @property {string} [gitBundlePath]
 * @property {Array<import('../security/transfer-crypto').ArchiveEntryInput>} [overlayEntries]
 * @property {number} [uncompressedSizeBytes]
 * @property {number} [diskMarginBytes]
 * @property {GitExecFn} [gitExec]
 * @property {() => number | null} [getAvailableDiskBytes]
 *
 * @typedef {object} MaterializedWorktreeResult
 * @property {'git-worktree' | 'non-git-fallback'} mode
 * @property {string} worktreePath
 * @property {string | null} branchName
 * @property {string | null} repoDir
 * @property {string[]} appliedOverlayFiles
 * @property {string[]} warnings
 */

/**
 * Execute a git command with hooks disabled and sanitized subprocess environment.
 * @param {string[]} args
 * @param {{ cwd: string, timeoutMs?: number, gitExec?: GitExecFn }} opts
 * @returns {string}
 */
function runSafeGit(args, opts) {
  const fullArgs = [...GIT_SECURITY_ARGS, ...args];
  const env = sanitizeSubprocessEnv(process.env);
  if (typeof opts.gitExec === 'function') {
    return opts.gitExec(fullArgs, { cwd: opts.cwd, env, timeoutMs: opts.timeoutMs ?? 30000 });
  }
  const out = execFileSync('git', fullArgs, {
    cwd: opts.cwd,
    env,
    encoding: 'utf8',
    timeout: opts.timeoutMs ?? 30000,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  return typeof out === 'string' ? out.trim() : '';
}

/**
 * Query available disk space on the filesystem containing `targetDir`.
 * Returns `null` if the platform does not expose `fs.statfsSync`.
 * @param {string} targetDir
 * @returns {number | null}
 */
function queryAvailableDiskBytes(targetDir) {
  if (typeof fs.statfsSync !== 'function') return null;
  let probe = path.resolve(targetDir);
  while (!fs.existsSync(probe)) {
    const parent = path.dirname(probe);
    if (parent === probe) break;
    probe = parent;
  }
  try {
    const stat = fs.statfsSync(probe);
    return Number(stat.bavail) * Number(stat.bsize);
  } catch {
    return null;
  }
}

/**
 * Enforce `available >= 2 * uncompressedBytes + margin` when disk space can be queried.
 * @param {string} targetDir
 * @param {number} uncompressedBytes
 * @param {number} marginBytes
 * @param {() => number | null} [overrideQuery]
 */
function assertSufficientDiskSpace(targetDir, uncompressedBytes, marginBytes, overrideQuery) {
  const required = (Math.max(0, uncompressedBytes) * 2) + Math.max(0, marginBytes);
  const avail = typeof overrideQuery === 'function' ? overrideQuery() : queryAvailableDiskBytes(targetDir);
  if (avail !== null && avail < required) {
    throw createCloudError(
      'DISK_SPACE_INSUFFICIENT',
      `Insufficient disk space at ${targetDir}: available=${avail}, required=${required}`,
      { availableBytes: avail, requiredBytes: required },
    );
  }
}

/**
 * Check whether `repoDir` is a valid git working tree or repository.
 * @param {string} repoDir
 * @param {GitExecFn} [gitExec]
 * @returns {boolean}
 */
function isGitRepository(repoDir, gitExec) {
  if (!repoDir || !fs.existsSync(repoDir)) return false;
  try {
    const out = runSafeGit(['rev-parse', '--is-inside-work-tree'], { cwd: repoDir, gitExec });
    return out.trim() === 'true';
  } catch {
    return false;
  }
}

/**
 * Inspect repository boundary conditions (shallow clone, submodules, LFS pointers).
 * @param {string} repoDir
 * @param {GitExecFn} [gitExec]
 * @returns {{ isGit: boolean, isShallow: boolean, hasSubmodules: boolean, hasLfs: boolean }}
 */
function inspectRepoFeatures(repoDir, gitExec) {
  if (!isGitRepository(repoDir, gitExec)) {
    return { isGit: false, isShallow: false, hasSubmodules: false, hasLfs: false };
  }
  let isShallow = false;
  try {
    isShallow = runSafeGit(['rev-parse', '--is-shallow-repository'], { cwd: repoDir, gitExec }).trim() === 'true';
  } catch {
    isShallow = false;
  }
  const hasSubmodules = fs.existsSync(path.join(repoDir, '.gitmodules'));
  let hasLfs = false;
  const gitattrsPath = path.join(repoDir, '.gitattributes');
  if (fs.existsSync(gitattrsPath)) {
    try {
      hasLfs = /filter=lfs/i.test(fs.readFileSync(gitattrsPath, 'utf8'));
    } catch {
      hasLfs = false;
    }
  }
  return { isGit: true, isShallow, hasSubmodules, hasLfs };
}

/**
 * Check whether a git commit/ref exists in `repoDir`.
 * @param {string} repoDir
 * @param {string} ref
 * @param {GitExecFn} [gitExec]
 * @returns {boolean}
 */
function commitExists(repoDir, ref, gitExec) {
  if (!ref) return false;
  try {
    runSafeGit(['cat-file', '-e', `${ref}^{commit}`], { cwd: repoDir, gitExec });
    return true;
  } catch {
    return false;
  }
}

/**
 * Allocate a collision-free branch name in `repoDir`.
 * @param {string} repoDir
 * @param {string} branchPrefix
 * @param {string} opId
 * @param {GitExecFn} [gitExec]
 * @returns {string}
 */
function allocateUniqueBranchName(repoDir, branchPrefix, opId, gitExec) {
  const safeOp = opId.replace(/[^A-Za-z0-9._-]/g, '-').slice(0, 32) || 'transfer';
  const base = `${branchPrefix}/${safeOp}`;
  for (let attempt = 0; attempt < 8; attempt += 1) {
    const candidate = attempt === 0
      ? base
      : `${base}-${crypto.randomBytes(3).toString('hex')}`;
    try {
      runSafeGit(['show-ref', '--verify', '--quiet', `refs/heads/${candidate}`], { cwd: repoDir, gitExec });
      // Branch already exists; retry with unique suffix
    } catch {
      return candidate;
    }
  }
  return `${base}-${crypto.randomBytes(6).toString('hex')}`;
}

/**
 * Verify every intermediate directory segment inside `targetDir` is a real directory
 * (never a symlink) before creating or writing a leaf file.
 * @param {string} targetDir
 * @param {string[]} dirSegments
 */
function ensureSafeWorktreeSubdirs(targetDir, dirSegments) {
  let cursor = targetDir;
  for (const seg of dirSegments) {
    cursor = path.join(cursor, seg);
    /** @type {import('node:fs').Stats | null} */
    let stat = null;
    try {
      stat = fs.lstatSync(cursor);
    } catch (error) {
      if (errorCodeOf(error) !== 'ENOENT') throw error;
    }
    if (!stat) {
      fs.mkdirSync(cursor, { mode: 0o700 });
      continue;
    }
    if (stat.isSymbolicLink() || !stat.isDirectory()) {
      throw createCloudError('WORKTREE_SYMLINK_ESCAPE', `Refusing to traverse symlink or non-directory in worktree: ${cursor}`);
    }
  }
}

/**
 * Copy safely-extracted overlay files from `stagingDir` into `targetDir`,
 * rejecting any attempt to touch `.git` internals or traverse/overwrite symlinks.
 * @param {string} stagingDir
 * @param {string} targetDir
 * @param {string[]} relFiles
 * @returns {string[]}
 */
function copyOverlayFilesIntoWorktree(stagingDir, targetDir, relFiles) {
  /** @type {string[]} */
  const copied = [];
  for (const relPosix of relFiles) {
    const clean = validateArchiveEntryPath(relPosix);
    const segments = clean.split('/');
    if (segments[0].toLowerCase() === '.git') {
      throw createCloudError('WORKTREE_GIT_DIR_FORBIDDEN', `Overlay entry may not modify .git: ${clean}`);
    }
    ensureSafeWorktreeSubdirs(targetDir, segments.slice(0, -1));
    const srcPath = path.join(stagingDir, ...segments);
    const dstPath = path.join(targetDir, ...segments);
    /** @type {import('node:fs').Stats | null} */
    let dstStat = null;
    try {
      dstStat = fs.lstatSync(dstPath);
    } catch (error) {
      if (errorCodeOf(error) !== 'ENOENT') throw error;
    }
    if (dstStat && dstStat.isSymbolicLink()) {
      throw createCloudError('WORKTREE_SYMLINK_TARGET', `Refusing to overwrite symlink in worktree: ${clean}`);
    }
    const data = fs.readFileSync(srcPath);
    atomicWriteFileSync(dstPath, data, { fsync: false });
    copied.push(clean);
  }
  return copied;
}

/**
 * Cleanly roll back a materialized worktree, pruning metadata and deleting its branch.
 * Never throws; returns structured cleanup status.
 * @param {object} target
 * @param {string | null | undefined} target.repoDir
 * @param {string | null | undefined} target.worktreePath
 * @param {string | null | undefined} [target.branchName]
 * @param {GitExecFn} [target.gitExec]
 * @returns {{ ok: boolean, removedWorktree: boolean, removedBranch: boolean }}
 */
function rollbackWorktree({ repoDir, worktreePath, branchName, gitExec }) {
  let removedWorktree = false;
  let removedBranch = false;
  if (repoDir && worktreePath && isGitRepository(repoDir, gitExec)) {
    try {
      runSafeGit(['worktree', 'remove', '--force', worktreePath], { cwd: repoDir, gitExec });
      removedWorktree = true;
    } catch {
      // Fall through to safeRemoveSync + prune
    }
    try {
      runSafeGit(['worktree', 'prune'], { cwd: repoDir, gitExec });
    } catch {
      // Best-effort prune
    }
    if (branchName) {
      try {
        runSafeGit(['branch', '-D', branchName], { cwd: repoDir, gitExec });
        removedBranch = true;
      } catch {
        // Branch may not have been created
      }
    }
  }
  if (worktreePath && fs.existsSync(worktreePath)) {
    const res = safeRemoveSync(worktreePath);
    if (res.ok) removedWorktree = true;
  }
  if (worktreePath && path.basename(worktreePath) === 'tree') {
    const holderDir = path.dirname(worktreePath);
    if (path.basename(holderDir).startsWith('wt-') && fs.existsSync(holderDir)) {
      try {
        if (fs.readdirSync(holderDir).length === 0) {
          safeRemoveSync(holderDir);
        }
      } catch {
        // Ignore holder cleanup error
      }
    }
  }
  return { ok: true, removedWorktree, removedBranch };
}

/**
 * Prune orphaned Git worktrees on startup reconciliation.
 * @param {string} repoDir
 * @param {GitExecFn} [gitExec]
 * @returns {boolean}
 */
function pruneOrphanWorktrees(repoDir, gitExec) {
  if (!isGitRepository(repoDir, gitExec)) return false;
  try {
    runSafeGit(['worktree', 'prune'], { cwd: repoDir, gitExec });
    return true;
  } catch {
    return false;
  }
}

/**
 * Safely materialize a non-Git workspace snapshot via Stage 1 `safeExtractEntries`.
 * @param {object} input
 * @param {string} input.destParentDir
 * @param {MaterializeWorktreeInput['onAllocate']} [input.onAllocate]
 * @param {Array<import('../security/transfer-crypto').ArchiveEntryInput>} input.entries
 * @param {number} [input.uncompressedSizeBytes]
 * @param {number} [input.diskMarginBytes]
 * @param {() => number | null} [input.getAvailableDiskBytes]
 */
async function materializeNonGitSnapshot(input) {
  assertSufficientDiskSpace(
    input.destParentDir,
    input.uncompressedSizeBytes ?? 0,
    input.diskMarginBytes ?? DEFAULT_DISK_MARGIN_BYTES,
    input.getAvailableDiskBytes,
  );
  const extracted = await safeExtractEntries(input.entries || [], {
    destParentDir: input.destParentDir,
    onAllocate: (created) => input.onAllocate?.(created, null, null),
  });
  return {
    mode: /** @type {'non-git-fallback'} */ ('non-git-fallback'),
    worktreePath: extracted.extractedDir,
    branchName: null,
    repoDir: null,
    appliedOverlayFiles: extracted.files,
    warnings: [],
  };
}

/**
 * Resolve the base commit for worktree creation, optionally fetching from a local bundle.
 * @param {string} repoDir
 * @param {string | undefined} baseCommit
 * @param {string | undefined} gitBundlePath
 * @param {GitExecFn | undefined} gitExec
 * @returns {string | null}
 */
function resolveBaseCommit(repoDir, baseCommit, gitBundlePath, gitExec) {
  if (!baseCommit) {
    return commitExists(repoDir, 'HEAD', gitExec) ? 'HEAD' : null;
  }
  if (commitExists(repoDir, baseCommit, gitExec)) {
    return baseCommit;
  }
  if (gitBundlePath && fs.existsSync(gitBundlePath)) {
    try {
      runSafeGit(['fetch', gitBundlePath, baseCommit], { cwd: repoDir, gitExec });
    } catch {
      try {
        runSafeGit(['fetch', gitBundlePath, 'HEAD'], { cwd: repoDir, gitExec });
      } catch {
        // Fallback handled below
      }
    }
    if (commitExists(repoDir, baseCommit, gitExec)) {
      return baseCommit;
    }
  }
  return null;
}

/**
 * Materialize an isolated Git worktree (with hooks disabled) and optionally apply
 * safely-extracted overlay entries. Falls back to isolated non-git extraction when
 * `repoDir` is not a git repo or `baseCommit` cannot be resolved.
 * @param {MaterializeWorktreeInput} input
 * @returns {Promise<MaterializedWorktreeResult>}
 */
async function materializeWorktree(input) {
  const marginBytes = input.diskMarginBytes ?? DEFAULT_DISK_MARGIN_BYTES;
  assertSufficientDiskSpace(
    input.worktreeBaseDir,
    input.uncompressedSizeBytes ?? 0,
    marginBytes,
    input.getAvailableDiskBytes,
  );

  const features = inspectRepoFeatures(input.repoDir, input.gitExec);
  /** @type {string[]} */
  const warnings = [];
  if (features.isShallow) warnings.push('SHALLOW_REPOSITORY');
  if (features.hasSubmodules) warnings.push('SUBMODULES_PRESENT');
  if (features.hasLfs) warnings.push('GIT_LFS_PRESENT');

  if (!features.isGit) {
    const fallback = await materializeNonGitSnapshot({
      destParentDir: input.worktreeBaseDir,
      onAllocate: input.onAllocate,
      entries: input.overlayEntries || [],
      uncompressedSizeBytes: input.uncompressedSizeBytes,
      diskMarginBytes: marginBytes,
      getAvailableDiskBytes: input.getAvailableDiskBytes,
    });
    return { ...fallback, warnings: [...warnings, 'NON_GIT_WORKSPACE'] };
  }

  const baseRef = resolveBaseCommit(input.repoDir, input.baseCommit, input.gitBundlePath, input.gitExec);
  if (!baseRef) {
    const fallback = await materializeNonGitSnapshot({
      destParentDir: input.worktreeBaseDir,
      onAllocate: input.onAllocate,
      entries: input.overlayEntries || [],
      uncompressedSizeBytes: input.uncompressedSizeBytes,
      diskMarginBytes: marginBytes,
      getAvailableDiskBytes: input.getAvailableDiskBytes,
    });
    return { ...fallback, warnings: [...warnings, 'MISSING_BASE_COMMIT_FALLBACK'] };
  }

  fs.mkdirSync(input.worktreeBaseDir, { recursive: true, mode: 0o700 });
  const holderDir = createUniqueDir(input.worktreeBaseDir, 'wt-');
  const worktreePath = path.join(holderDir, 'tree');
  const branchName = allocateUniqueBranchName(
    input.repoDir,
    input.branchPrefix || 'wisle-transfer',
    input.opId,
    input.gitExec,
  );

  /** @type {string | null} */
  let overlayStagingDir = null;
  try {
    input.onAllocate?.(worktreePath, input.repoDir, branchName);
    runSafeGit(['worktree', 'add', '-b', branchName, worktreePath, baseRef], {
      cwd: input.repoDir,
      gitExec: input.gitExec,
    });

    /** @type {string[]} */
    let appliedOverlayFiles = [];
    if (Array.isArray(input.overlayEntries) && input.overlayEntries.length > 0) {
      const extracted = await safeExtractEntries(input.overlayEntries, {
        destParentDir: holderDir,
      });
      overlayStagingDir = extracted.extractedDir;
      appliedOverlayFiles = copyOverlayFilesIntoWorktree(overlayStagingDir, worktreePath, extracted.files);
      safeRemoveSync(overlayStagingDir);
      overlayStagingDir = null;
    }

    return {
      mode: 'git-worktree',
      worktreePath,
      branchName,
      repoDir: input.repoDir,
      appliedOverlayFiles,
      warnings,
    };
  } catch (err) {
    if (overlayStagingDir) safeRemoveSync(overlayStagingDir);
    rollbackWorktree({ repoDir: input.repoDir, worktreePath, branchName, gitExec: input.gitExec });
    safeRemoveSync(holderDir);
    throw err;
  }
}

module.exports = {
  GIT_SECURITY_ARGS,
  DEFAULT_DISK_MARGIN_BYTES,
  runSafeGit,
  inspectRepoFeatures,
  materializeWorktree,
  materializeNonGitSnapshot,
  rollbackWorktree,
  pruneOrphanWorktrees,
};
