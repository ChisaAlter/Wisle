'use strict';

/**
 * Marketplace catalog install-spec allow list shared by mapping and `dsh plugin add`.
 * Host `installPlugin` stays github-only; `#path:` and registry npm live only here.
 */

const fs = require('fs');
const path = require('path');
const { isValidGithubSpec, isValidPackageName } = require('../host/install-dsh-plugin-client');

/** Catalog `github:owner/repo#path:/<posix>` spec. Posix safety is checked separately. */
const GITHUB_PATH_SPEC = /^github:([^/#]+)\/([^/#]+)#path:\/(.+)$/;
const GITHUB_URL_OWNER_REPO = /github\.com\/([^/#]+)\/([^/#]+)/i;

/**
 * Parse a Host-valid `github:owner/repo[#ref]` spec.
 * @param {string} spec
 * @returns {{ owner: string, repo: string, ref: string } | null}
 */
function parseGithubSpec(spec) {
  const value = String(spec || '').trim();
  if (!isValidGithubSpec(value)) {
    return null;
  }
  const match = /^github:([^/#]+)\/([^/#]+)(?:#(.+))?$/.exec(value);
  if (!match) {
    return null;
  }
  return { owner: match[1], repo: match[2], ref: match[3] || '' };
}

/**
 * Normalize a marketplace or installed dependency spec to a GitHub identity.
 * `#path:` remains part of the identity so two packages in one monorepo do
 * not match each other accidentally.
 * @param {string} spec
 * @returns {string}
 */
function githubIdentity(spec) {
  const value = String(spec || '').trim();
  const pathMatch = GITHUB_PATH_SPEC.exec(value);
  if (pathMatch) {
    return `${pathMatch[1]}/${pathMatch[2]}#path:/${pathMatch[3]}`.toLowerCase();
  }
  const parsed = parseGithubSpec(value);
  if (parsed) {
    return `${parsed.owner}/${parsed.repo}`.toLowerCase();
  }
  const url = value.match(/github\.com[:/]([^/#]+)\/([^/#]+?)(?:\.git)?(?:#path:\/([^#]+))?(?:#.*)?$/i);
  if (!url) {
    return '';
  }
  const owner = url[1];
  const repo = String(url[2]).replace(/\.git$/i, '');
  return url[3]
    ? `${owner}/${repo}#path:/${url[3]}`.toLowerCase()
    : `${owner}/${repo}`.toLowerCase();
}

/**
 * @param {unknown} url
 * @returns {{ owner: string, repo: string } | null}
 */
function githubOwnerRepoFromHomepage(url) {
  const match = String(url || '').match(GITHUB_URL_OWNER_REPO);
  if (!match) {
    return null;
  }
  return { owner: match[1], repo: String(match[2]).replace(/\.git$/i, '') };
}

/**
 * Whether owner/repo equals the GitHub repository in a homepage URL.
 * @param {string} owner
 * @param {string} repo
 * @param {string | undefined} homepage
 * @returns {boolean}
 */
function ownerRepoMatches(owner, repo, homepage) {
  const fromUrl = githubOwnerRepoFromHomepage(homepage);
  return Boolean(fromUrl && fromUrl.owner === owner && fromUrl.repo === repo);
}

/**
 * Whether a catalog `#path:` spec is a safe posix path on the row's GitHub repo.
 * @param {string} spec
 * @param {{ homepage?: string }} plugin
 * @returns {boolean}
 */
function isValidMarketplacePathSpec(spec, plugin) {
  const match = GITHUB_PATH_SPEC.exec(spec);
  if (!match) {
    return false;
  }
  const posix = match[3];
  if (!posix || posix.includes('..') || posix.includes(':') || posix.includes('\\')) {
    return false;
  }
  return ownerRepoMatches(match[1], match[2], plugin.homepage);
}

/**
 * Whether a mapped install spec may reach `dsh plugin add` from a remote
 * marketplace catalog. Always rejects `file:` and `link:` even when
 * Developer mode is enabled.
 * @param {string} spec
 * @param {{ homepage?: string, npm?: string | null }} plugin
 * @returns {boolean}
 */
function isAllowedMarketplaceSpec(spec, plugin) {
  if (!spec || spec.startsWith('file:') || spec.startsWith('link:')) {
    return false;
  }
  if (/^(?:https?:|git\+|git:)/i.test(spec)) {
    return false;
  }
  if (spec.includes('#path:')) {
    return isValidMarketplacePathSpec(spec, plugin);
  }
  if (spec.startsWith('github:')) {
    const parsed = parseGithubSpec(spec);
    return Boolean(parsed && ownerRepoMatches(parsed.owner, parsed.repo, plugin.homepage));
  }
  if (!isValidPackageName(spec)) {
    return false;
  }
  return Boolean(plugin.npm) && spec === plugin.npm;
}

/**
 * Parse a local `link:<path>` sideload spec.
 * Rejects empty paths, null bytes, and explicit `..` traversal segments.
 * @param {unknown} spec
 * @returns {{ rawPath: string, normalizedPath: string } | null}
 */
function parseLocalLinkSpec(spec) {
  const value = String(spec || '').trim();
  if (!value.startsWith('link:')) {
    return null;
  }
  const rawPath = value.slice('link:'.length).trim();
  if (!rawPath || rawPath.includes('\0')) {
    return null;
  }
  const segments = rawPath.split(/[\\/]+/);
  if (segments.includes('..')) {
    return null;
  }
  if (!path.isAbsolute(rawPath)) {
    return null;
  }
  return {
    rawPath,
    normalizedPath: path.resolve(rawPath),
  };
}

/**
 * Check whether `candidate` is equal to or strictly inside `rootDir`.
 * @param {string} rootDir
 * @param {string} candidate
 * @returns {boolean}
 */
function isWithinDirectory(rootDir, candidate) {
  const rel = path.relative(rootDir, candidate);
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
}

/**
 * Walk a local plugin directory (skipping `node_modules` and `.git`) and ensure
 * no symlink escapes the chosen folder.
 * @param {string} rootReal
 * @param {string} currentDir
 * @param {number} [depth]
 * @returns {string | null} Escaping path if found, else null.
 */
function findEscapingSymlink(rootReal, currentDir, depth = 0) {
  if (depth > 8) return null;
  let entries;
  try {
    entries = fs.readdirSync(currentDir, { withFileTypes: true });
  } catch {
    return null;
  }
  for (const entry of entries) {
    if (entry.name === 'node_modules' || entry.name === '.git') continue;
    const full = path.join(currentDir, entry.name);
    let lstat;
    try {
      lstat = fs.lstatSync(full);
    } catch (error) {
      if (error && /** @type {{ code?: string }} */ (error).code === 'ENOENT') continue;
      return full;
    }
    if (lstat.isSymbolicLink()) {
      let targetReal;
      try {
        targetReal = fs.realpathSync(full);
      } catch {
        return full;
      }
      if (!isWithinDirectory(rootReal, targetReal)) {
        return full;
      }
    } else if (lstat.isDirectory()) {
      const nested = findEscapingSymlink(rootReal, full, depth + 1);
      if (nested) return nested;
    }
  }
  return null;
}

/**
 * Validate a local directory path for Developer mode `link:` sideloading.
 * Rejects path traversal, non-directories, missing `package.json`, and
 * symlinks escaping the chosen folder.
 * @param {string} inputPath - Raw filesystem path or `link:<path>` spec.
 * @returns {{ ok: true, dir: string, spec: string } | { ok: false, error: string }}
 */
function validateLocalSideloadPath(inputPath) {
  const raw = String(inputPath || '').trim();
  const withoutScheme = raw.startsWith('link:') ? raw.slice('link:'.length).trim() : raw;
  if (!withoutScheme || withoutScheme.includes('\0')) {
    return { ok: false, error: '本地插件路径无效' };
  }
  const segments = withoutScheme.split(/[\\/]+/);
  if (segments.includes('..')) {
    return { ok: false, error: '本地插件路径不能包含目录穿越片段 (..)' };
  }
  if (!path.isAbsolute(withoutScheme)) {
    return { ok: false, error: '本地插件路径必须是绝对路径' };
  }
  const resolved = path.resolve(withoutScheme);
  let realRoot;
  try {
    realRoot = fs.realpathSync(resolved);
    if (!fs.statSync(realRoot).isDirectory()) {
      return { ok: false, error: '所选本地插件路径不是有效目录' };
    }
  } catch {
    return { ok: false, error: '所选本地插件目录不存在或无法访问' };
  }
  const pkgPath = path.join(realRoot, 'package.json');
  try {
    const pkgReal = fs.realpathSync(pkgPath);
    if (!isWithinDirectory(realRoot, pkgReal) || !fs.statSync(pkgReal).isFile()) {
      return { ok: false, error: '本地插件 package.json 超出所选目录边界' };
    }
  } catch {
    return { ok: false, error: '本地插件目录缺少有效的 package.json' };
  }
  const escaping = findEscapingSymlink(realRoot, realRoot);
  if (escaping) {
    return { ok: false, error: `检测到指向所选目录外部的符号链接：${path.relative(realRoot, escaping)}` };
  }
  return {
    ok: true,
    dir: realRoot,
    spec: `link:${realRoot}`,
  };
}

module.exports = {
  GITHUB_PATH_SPEC,
  parseGithubSpec,
  githubIdentity,
  ownerRepoMatches,
  isValidMarketplacePathSpec,
  isAllowedMarketplaceSpec,
  parseLocalLinkSpec,
  validateLocalSideloadPath,
};
