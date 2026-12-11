'use strict';

/**
 * Desktop workspace-authority wrapper over `vendor/dsh-shared/lib/git-snapshot-core.cjs`.
 *
 * Enforces desktop `workspace-authority.js` bounds on all paths (repos, worktrees,
 * packfiles, probe file lists) while delegating all Git snapshot, ref-isolation,
 * CAS-delete, hook/filter/symlink hardening, and base negotiation logic to the
 * cloud-free shared package.
 */

const fs = require('node:fs');
const path = require('node:path');
const { loadGitSnapshotCore } = require('../../shared/git-snapshot-core');
const { loadWorkspaceAuthority } = require('../workspace-authority');
const { createCloudError, errorCodeOf } = require('./crypto-envelope');
const {
  assertSafePackFilePath,
  normalizeHandoffId,
  resolveDesktopGitBin,
} = require('./handoff-git');

const snapshotCore = loadGitSnapshotCore();
const { HANDOFF_REF_PREFIX } = snapshotCore;

/**
 * @typedef {object} WorkspaceFingerprint
 * @property {string | null} headSha
 * @property {string} indexTreeSha
 * @property {string} worktreeTreeSha
 * @property {string} statusHash
 */

/**
 * @typedef {object} HandoffSnapshot
 * @property {string} snapshotId
 * @property {'handoff' | 'subagent-seed'} domain
 * @property {string} ownerId
 * @property {string} refName
 * @property {string | null} headSha
 * @property {string | null} baseSha
 * @property {string} baseNegotiation
 * @property {number} unpushedCommitCount
 * @property {string} indexTreeSha
 * @property {string} worktreeTreeSha
 * @property {string} indexCommitSha
 * @property {string} snapshotCommitSha
 * @property {Buffer} packBuffer
 * @property {number} packBytes
 * @property {string} bundleSha256
 * @property {string | null} packOutPath
 * @property {WorkspaceFingerprint} fingerprint
 * @property {string[]} stagedFiles
 * @property {string[]} unstagedFiles
 * @property {string[]} untrackedFiles
 */

/**
 * @param {ReturnType<typeof loadWorkspaceAuthority> | undefined} injected
 * @returns {ReturnType<typeof loadWorkspaceAuthority>}
 */
function resolveAuthority(injected) {
  return injected || loadWorkspaceAuthority();
}

/**
 * @param {ReturnType<typeof loadWorkspaceAuthority>} authority
 * @param {unknown} candidate
 * @param {string} label
 * @returns {string}
 */
function requireAuthorizedDir(authority, candidate, label) {
  const authorized = authority.resolveAuthorizedCwd(candidate);
  if (!authorized) {
    throw createCloudError('WORKSPACE_UNAUTHORIZED', `${label} is outside workspace-authority: ${String(candidate)}`);
  }
  return authorized;
}

/**
 * Validate optional target file list against `authority` and return normalized relative paths.
 * @param {ReturnType<typeof loadWorkspaceAuthority>} authority
 * @param {string} repoCwd
 * @param {unknown} files
 * @returns {string[]}
 */
function normalizeProbeFiles(authority, repoCwd, files) {
  if (!Array.isArray(files)) return [];
  /** @type {string[]} */
  const out = [];
  for (const relFile of files) {
    const resolvedInside = authority.resolveInside(repoCwd, relFile);
    if (!resolvedInside) {
      throw createCloudError('WORKSPACE_UNAUTHORIZED', `Probe file escapes workspace: ${String(relFile)}`);
    }
    out.push(path.relative(repoCwd, resolvedInside).replaceAll('\\', '/'));
  }
  return out;
}

/**
 * Capture a lossless snapshot of `HEAD + index + worktree + untracked` under
 * `refs/wisle/handoff/<snapshotId>` (or `refs/wisle/subagent-seed/<snapshotId>`)
 * and emit an incremental delta packfile via `git-snapshot-core`.
 * @param {{
 *   repoPath: string,
 *   snapshotId: string,
 *   domain?: 'handoff' | 'subagent-seed',
 *   ownerId?: string,
 *   baseSha?: string | null,
 *   negotiateBase?: boolean,
 *   targetKnownCommits?: string[],
 *   includeUntracked?: boolean,
 *   emitPack?: boolean,
 *   packOutPath?: string,
 *   maxPackBytes?: number,
 *   maxDirtyFiles?: number,
 *   maxDirtyBytes?: number,
 *   workspaceAuthority?: ReturnType<typeof loadWorkspaceAuthority>,
 * }} options
 * @returns {Promise<HandoffSnapshot>}
 */
async function captureSnapshot(options) {
  const authority = resolveAuthority(options?.workspaceAuthority);
  const repoCwd = requireAuthorizedDir(authority, options?.repoPath, 'repoPath');
  const snapshotId = normalizeHandoffId(options?.snapshotId, 'snapshotId');

  let validatedPackOutPath;
  if (typeof options?.packOutPath === 'string' && options.packOutPath.trim()) {
    validatedPackOutPath = assertSafePackFilePath(options.packOutPath, authority.authorizedRoots(), { mode: 'write' });
  }

  return snapshotCore.captureSnapshotCore({
    repoPath: repoCwd,
    snapshotId,
    domain: options?.domain || 'handoff',
    ownerId: options?.ownerId,
    ...(Object.prototype.hasOwnProperty.call(options || {}, 'baseSha') ? { baseSha: options.baseSha } : {}),
    negotiateBase: options?.negotiateBase,
    targetKnownCommits: options?.targetKnownCommits,
    includeUntracked: options?.includeUntracked,
    emitPack: options?.emitPack,
    packOutPath: validatedPackOutPath,
    maxPackBytes: options?.maxPackBytes,
    maxDirtyFiles: options?.maxDirtyFiles,
    maxDirtyBytes: options?.maxDirtyBytes,
    gitBin: resolveDesktopGitBin(),
  });
}

/**
 * Inspect whether a repository or worktree remains untouched relative to an
 * expected fingerprint or clean base SHA. Never mutates `.git/index`.
 * @param {{
 *   repoPath: string,
 *   expectedFingerprint?: WorkspaceFingerprint,
 *   expectedBaseSha?: string | null,
 *   files?: string[],
 *   workspaceAuthority?: ReturnType<typeof loadWorkspaceAuthority>,
 * }} options
 */
async function probeUntouched(options) {
  const authority = resolveAuthority(options?.workspaceAuthority);
  const repoCwd = requireAuthorizedDir(authority, options?.repoPath, 'repoPath');
  const normalizedTargetFiles = normalizeProbeFiles(authority, repoCwd, options?.files);

  return snapshotCore.probeUntouchedCore({
    repoPath: repoCwd,
    expectedFingerprint: options?.expectedFingerprint,
    expectedBaseSha: options?.expectedBaseSha,
    files: normalizedTargetFiles,
    gitBin: resolveDesktopGitBin(),
  });
}

/**
 * Create or reuse an isolated handoff worktree under an authorized `worktreeRoot`.
 * @param {{
 *   repoPath: string,
 *   worktreeRoot: string,
 *   worktreeId: string,
 *   baseRef?: string,
 *   workspaceAuthority?: ReturnType<typeof loadWorkspaceAuthority>,
 * }} options
 */
async function ensureHandoffWorktree(options) {
  const authority = resolveAuthority(options?.workspaceAuthority);
  const repoCwd = requireAuthorizedDir(authority, options?.repoPath, 'repoPath');
  const rootDir = requireAuthorizedDir(authority, options?.worktreeRoot, 'worktreeRoot');
  const worktreeId = normalizeHandoffId(options?.worktreeId, 'worktreeId');
  const targetPath = authority.resolveInside(rootDir, worktreeId);
  if (!targetPath) {
    throw createCloudError('WORKSPACE_UNAUTHORIZED', `worktreeId escapes worktreeRoot: ${worktreeId}`);
  }
  return snapshotCore.ensureIsolatedWorktreeCore({
    repoPath: repoCwd,
    worktreeRoot: rootDir,
    worktreeId,
    baseRef: options?.baseRef,
    gitBin: resolveDesktopGitBin(),
  });
}

/**
 * Read a validated packfile without following symlinks (`O_NOFOLLOW` where
 * supported, plus pre-open lstat/realpath containment verification on Windows).
 * @param {string} safePack
 * @param {string[]} authorizedRoots
 * @returns {Promise<Buffer>}
 */
async function readSafePackFile(safePack, authorizedRoots) {
  const noFollowFlag = typeof fs.constants.O_NOFOLLOW === 'number' ? fs.constants.O_NOFOLLOW : 0;
  if (!noFollowFlag) {
    assertSafePackFilePath(safePack, authorizedRoots, { mode: 'read' });
  }
  let handle;
  try {
    handle = await fs.promises.open(safePack, fs.constants.O_RDONLY | noFollowFlag);
    const stat = await handle.stat();
    if (!stat.isFile()) {
      throw createCloudError('WORKSPACE_UNAUTHORIZED', 'packPath must be a regular file');
    }
    return await handle.readFile();
  } catch (error) {
    const code = errorCodeOf(error);
    if (code === 'ELOOP' || code === 'EISDIR') {
      throw createCloudError('WORKSPACE_UNAUTHORIZED', 'packPath must be a regular file and must not be a symlink or directory');
    }
    throw error;
  } finally {
    if (handle) await handle.close().catch(() => { /* Preserve original read failure if closing the file handle also fails. */ });
  }
}

/**
 * Restore a captured snapshot (by packfile + commit SHA or hidden ref) into an
 * isolated target worktree while preserving staged vs unstaged vs untracked split.
 * @param {{
 *   targetWorktreePath: string,
 *   snapshotCommitSha?: string,
 *   refName?: string,
 *   packBuffer?: Buffer,
 *   packPath?: string,
 *   expectedBundleSha256?: string,
 *   expectedFingerprint?: WorkspaceFingerprint,
 *   expectedBaseSha?: string | null,
 *   requireUntouched?: boolean,
 *   preserveStaged?: boolean,
 *   workspaceAuthority?: ReturnType<typeof loadWorkspaceAuthority>,
 * }} options
 */
async function restoreToWorktree(options) {
  const authority = resolveAuthority(options?.workspaceAuthority);
  const targetCwd = requireAuthorizedDir(authority, options?.targetWorktreePath, 'targetWorktreePath');

  let resolvedPackBuffer = options?.packBuffer;
  if (!resolvedPackBuffer && typeof options?.packPath === 'string' && options.packPath.trim()) {
    const authorizedRoots = authority.authorizedRoots();
    const safePackPath = assertSafePackFilePath(options.packPath, authorizedRoots, { mode: 'read' });
    resolvedPackBuffer = await readSafePackFile(safePackPath, authorizedRoots);
  }

  return snapshotCore.restoreToWorktreeCore({
    targetWorktreePath: targetCwd,
    snapshotCommitSha: options?.snapshotCommitSha,
    refName: options?.refName,
    packBuffer: resolvedPackBuffer,
    expectedBundleSha256: options?.expectedBundleSha256,
    expectedFingerprint: options?.expectedFingerprint,
    expectedBaseSha: options?.expectedBaseSha,
    requireUntouched: options?.requireUntouched,
    preserveStaged: options?.preserveStaged,
    gitBin: resolveDesktopGitBin(),
  });
}

/**
 * Release a captured handoff snapshot by removing its hidden ref via expected-OID CAS
 * and removing any optional serialized packfile.
 * @param {{
 *   repoPath: string,
 *   snapshotId: string,
 *   domain?: 'handoff' | 'subagent-seed',
 *   expectedOid?: string,
 *   packPath?: string,
 *   workspaceAuthority?: ReturnType<typeof loadWorkspaceAuthority>,
 * }} options
 */
async function releaseSnapshot(options) {
  const authority = resolveAuthority(options?.workspaceAuthority);
  const repoCwd = requireAuthorizedDir(authority, options?.repoPath, 'repoPath');
  const snapshotId = normalizeHandoffId(options?.snapshotId, 'snapshotId');
  let safePackToDelete = null;
  if (typeof options?.packPath === 'string' && options.packPath.trim()) {
    try {
      safePackToDelete = assertSafePackFilePath(options.packPath, authority.authorizedRoots(), { mode: 'delete' });
    } catch (error) {
      if (errorCodeOf(error) !== 'ENOENT') throw error;
    }
  }
  const result = await snapshotCore.releaseSnapshotCore({
    repoPath: repoCwd,
    snapshotId,
    domain: options?.domain || 'handoff',
    expectedOid: options?.expectedOid,
    gitBin: resolveDesktopGitBin(),
  });
  if (safePackToDelete) {
    try {
      const leafStat = await fs.promises.lstat(safePackToDelete);
      if (leafStat.isSymbolicLink() || !leafStat.isFile()) {
        throw createCloudError('WORKSPACE_UNAUTHORIZED', 'packPath must be a regular file and must not be a symlink or directory');
      }
      await fs.promises.unlink(safePackToDelete);
    } catch (error) {
      if (errorCodeOf(error) !== 'ENOENT') throw error;
    }
  }
  return result;
}

/**
 * Safely remove an isolated handoff worktree registered under `repoPath`.
 * @param {{
 *   repoPath: string,
 *   worktreePath: string,
 *   force?: boolean,
 *   workspaceAuthority?: ReturnType<typeof loadWorkspaceAuthority>,
 * }} options
 */
async function removeHandoffWorktree(options) {
  const authority = resolveAuthority(options?.workspaceAuthority);
  const repoCwd = requireAuthorizedDir(authority, options?.repoPath, 'repoPath');
  const worktreeCwd = requireAuthorizedDir(authority, options?.worktreePath, 'worktreePath');
  return snapshotCore.removeIsolatedWorktreeCore({
    repoPath: repoCwd,
    worktreePath: worktreeCwd,
    force: options?.force,
    gitBin: resolveDesktopGitBin(),
  });
}

module.exports = {
  HANDOFF_REF_PREFIX,
  captureSnapshot,
  probeUntouched,
  ensureHandoffWorktree,
  restoreToWorktree,
  releaseSnapshot,
  removeHandoffWorktree,
};
