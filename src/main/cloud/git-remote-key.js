'use strict';

/**
 * Fast, read-only, zero-subprocess `.git/config` remote key resolver for Electron Main.
 * Supports normal repositories (`.git/config`), linked git worktrees and submodules
 * (`.git` file with `gitdir:` pointer + optional `commondir`), and caches results by
 * `(dirPath, configPath, mtimeMs, size)`.
 */

const fs = require('node:fs');
const path = require('node:path');
const {
  extractGitRemoteUrlFromConfigText,
  normalizeGitRemoteUrl,
} = require('../../shared/cloud-multiplexer/repo-grouping');

const MAX_GIT_POINTER_BYTES = 4096;
const MAX_GIT_CONFIG_BYTES = 256 * 1024;
const MAX_CACHE_ENTRIES = 512;
const MAX_BATCH_PATHS = 256;

/** @type {Map<string, { configPath: string, mtimeMs: number, size: number, gitRemoteKey: string | null }>} */
const gitRemoteKeyCache = new Map();

/** @param {string} filePath @returns {fs.Stats | null} */
function safeLstat(filePath) {
  try {
    return fs.lstatSync(filePath);
  } catch (err) {
    const code = err && typeof err === 'object' ? /** @type {{ code?: unknown }} */ (err).code : undefined;
    if (code === 'ENOENT' || code === 'ENOTDIR' || code === 'EINVAL' || code === 'EACCES' || code === 'EPERM') {
      return null;
    }
    return null;
  }
}

/** @param {string} filePath @param {number} maxBytes @returns {string | null} */
function readSmallRegularFileSync(filePath, maxBytes) {
  const stat = safeLstat(filePath);
  if (!stat || stat.isSymbolicLink() || !stat.isFile() || stat.size > maxBytes) return null;
  try {
    return fs.readFileSync(filePath, 'utf8');
  } catch (err) {
    if (err) return null;
    return null;
  }
}

/**
 * Resolve the `.git/config` file path for a working directory (supporting worktree `.git` gitdir files).
 * @param {string} dirPath
 * @returns {string | null}
 */
function resolveGitConfigPathSync(dirPath) {
  const dotGitPath = path.join(dirPath, '.git');
  const dotGitStat = safeLstat(dotGitPath);
  if (!dotGitStat || dotGitStat.isSymbolicLink()) return null;

  if (dotGitStat.isDirectory()) {
    return path.join(dotGitPath, 'config');
  }
  if (!dotGitStat.isFile()) return null;

  const pointerText = readSmallRegularFileSync(dotGitPath, MAX_GIT_POINTER_BYTES);
  if (!pointerText) return null;
  const match = pointerText.match(/^\s*gitdir:\s*(.+?)\s*$/mi);
  if (!match || !match[1]) return null;
  const gitDir = path.resolve(dirPath, match[1].trim());
  const gitDirStat = safeLstat(gitDir);
  if (!gitDirStat || gitDirStat.isSymbolicLink() || !gitDirStat.isDirectory()) return null;

  // Linked worktrees store shared remote config in `<commondir>/config`.
  const commondirText = readSmallRegularFileSync(path.join(gitDir, 'commondir'), MAX_GIT_POINTER_BYTES);
  if (commondirText && commondirText.trim()) {
    const commonDir = path.resolve(gitDir, commondirText.trim());
    const commonConfig = path.join(commonDir, 'config');
    const commonStat = safeLstat(commonConfig);
    if (commonStat && !commonStat.isSymbolicLink() && commonStat.isFile()) {
      return commonConfig;
    }
  }
  return path.join(gitDir, 'config');
}

/** @param {string} key @param {{ configPath: string, mtimeMs: number, size: number, gitRemoteKey: string | null }} entry */
function storeCacheEntry(key, entry) {
  if (gitRemoteKeyCache.has(key)) gitRemoteKeyCache.delete(key);
  if (gitRemoteKeyCache.size >= MAX_CACHE_ENTRIES) {
    const oldest = gitRemoteKeyCache.keys().next().value;
    if (oldest !== undefined) gitRemoteKeyCache.delete(oldest);
  }
  gitRemoteKeyCache.set(key, entry);
}

/**
 * Resolve canonical `gitRemoteKey` (e.g. `'github.com/owner/repo'`) for a local workspace directory.
 * Returns `null` when `dirPath` is not a Git repository, has no valid remote, or cannot be read.
 * Cached by `(dirPath, configPath, mtimeMs, size)`.
 * @param {unknown} rawDirPath
 * @returns {string | null}
 */
function resolveGitRemoteKeyForDir(rawDirPath) {
  if (typeof rawDirPath !== 'string' || !rawDirPath.trim()) return null;
  const dirPath = rawDirPath.trim();
  const configPath = resolveGitConfigPathSync(dirPath);
  if (!configPath) {
    gitRemoteKeyCache.delete(dirPath);
    return null;
  }
  const configStat = safeLstat(configPath);
  if (!configStat || configStat.isSymbolicLink() || !configStat.isFile() || configStat.size > MAX_GIT_CONFIG_BYTES) {
    gitRemoteKeyCache.delete(dirPath);
    return null;
  }
  const cached = gitRemoteKeyCache.get(dirPath);
  if (
    cached
    && cached.configPath === configPath
    && cached.mtimeMs === configStat.mtimeMs
    && cached.size === configStat.size
  ) {
    return cached.gitRemoteKey;
  }
  let configText = '';
  try {
    configText = fs.readFileSync(configPath, 'utf8');
  } catch (err) {
    if (err) return null;
    return null;
  }
  const rawUrl = extractGitRemoteUrlFromConfigText(configText);
  const normalized = normalizeGitRemoteUrl(rawUrl) || null;
  storeCacheEntry(dirPath, {
    configPath,
    mtimeMs: configStat.mtimeMs,
    size: configStat.size,
    gitRemoteKey: normalized,
  });
  return normalized;
}

/**
 * Batch-resolve `gitRemoteKey` values for local workspace directory paths.
 * Accepts either `{ paths: string[] }` (IPC payload) or a bare `string[]`.
 * @param {unknown} input
 * @returns {{ ok: true, remotes: Record<string, string | null> }}
 */
function resolveWorkspaceGitRemotes(input) {
  const rawPaths = Array.isArray(input)
    ? input
    : (input && typeof input === 'object' && Array.isArray(/** @type {{ paths?: unknown }} */ (input).paths)
      ? /** @type {{ paths: unknown[] }} */ (input).paths
      : []);
  /** @type {Record<string, string | null>} */
  const remotes = {};
  let count = 0;
  for (const item of rawPaths) {
    if (count >= MAX_BATCH_PATHS) break;
    if (typeof item !== 'string') continue;
    const trimmed = item.trim();
    if (!trimmed || Object.prototype.hasOwnProperty.call(remotes, trimmed)) continue;
    remotes[trimmed] = resolveGitRemoteKeyForDir(trimmed);
    count += 1;
  }
  return { ok: true, remotes };
}

function clearGitRemoteKeyCache() {
  gitRemoteKeyCache.clear();
}

module.exports = {
  resolveGitRemoteKeyForDir,
  resolveWorkspaceGitRemotes,
  clearGitRemoteKeyCache,
};
