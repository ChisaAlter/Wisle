'use strict';

const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const {
  directoryLinkMatches,
  directoryLinkMatchesAsync,
  linkInfo,
  linkInfoAsync,
} = require('./desktop-plugin-link');
const { atomicWriteFile, atomicWriteFileSync } = require('../shared/fs-safe');

const STAGE_STAMP_VERSION = 1;
const STAGE_STAMP_FILENAME = '.stage-stamp.json';

/**
 * @typedef {{
 *   isPackaged?: boolean,
 *   appVersion?: string,
 *   resourcesPath?: string,
 * }} PackagedRuntimeInfo
 *
 * @typedef {{
 *   version: number,
 *   mode: 'packaged' | 'dev',
 *   appVersion: string | null,
 *   resourcesPath: string | null,
 *   sourceDir: string,
 *   entries: string[],
 *   linkedEntries: string[],
 *   sourcePkgStatKey: string,
 *   sourceTreeDigest: string | null,
 *   sharedTarget: string | null,
 *   peers: Record<string, string>,
 * }} StageStamp
 */

/** @param {string} target */
function canonicalPathSync(target) {
  try { return fs.realpathSync.native(path.resolve(target)); }
  catch { return path.resolve(target); }
}

/** @param {string} target */
async function canonicalPathAsync(target) {
  try { return await fs.promises.realpath(path.resolve(target)); }
  catch { return path.resolve(target); }
}

/** @param {string} root @param {string} candidate */
function isWithinPath(root, candidate) {
  const rel = path.relative(root, candidate);
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
}

/**
 * Detect whether `canonicalSourceDir` resides under packaged read-only app resources.
 * @param {string} canonicalSourceDir
 * @param {PackagedRuntimeInfo | undefined} [override]
 * @returns {{ appVersion: string, resourcesPath: string } | null}
 */
function resolvePackagedContext(canonicalSourceDir, override) {
  let isPackaged = false;
  let resourcesPath = '';
  let appVersion = '';
  if (override) {
    isPackaged = Boolean(override.isPackaged);
    resourcesPath = String(override.resourcesPath || '');
    appVersion = String(override.appVersion || '');
  } else {
    try {
      const electronApp = require('electron')?.app;
      isPackaged = Boolean(electronApp?.isPackaged);
      resourcesPath = String(process.resourcesPath || '');
      appVersion = typeof electronApp?.getVersion === 'function' ? String(electronApp.getVersion() || '') : '';
    } catch {
      return null;
    }
  }
  if (!isPackaged || !resourcesPath) return null;
  const canonicalResources = canonicalPathSync(resourcesPath);
  if (!isWithinPath(canonicalResources, canonicalSourceDir)) return null;
  return { appVersion, resourcesPath: canonicalResources };
}

/** @param {string} file */
function pkgStatKeySync(file) {
  try {
    const stat = fs.statSync(file, { bigint: true });
    return `${stat.dev}:${stat.ino}:${stat.size}:${stat.mtimeNs}`;
  } catch {
    return null;
  }
}

/** @param {string} file */
async function pkgStatKeyAsync(file) {
  try {
    const stat = await fs.promises.stat(file, { bigint: true });
    return `${stat.dev}:${stat.ino}:${stat.size}:${stat.mtimeNs}`;
  } catch {
    return null;
  }
}

/**
 * Compute a deterministic digest over all files/directories in `entries` under
 * `sourceDir` for unpackaged development mode so local edits in `lib/` always
 * invalidate the stamp. Returns `null` if any source entry is a symlink (defer
 * to `copyRuntime` to throw the canonical link error).
 * @param {string} sourceDir
 * @param {string[]} entries
 * @returns {string | null}
 */
function computeSourceTreeDigestSync(sourceDir, entries) {
  const hash = crypto.createHash('sha256');
  /** @param {string} current @param {string} rel */
  const walk = (current, rel) => {
    let info;
    try { info = fs.lstatSync(current, { bigint: true }); }
    catch (error) {
      if (/** @type {NodeJS.ErrnoException} */ (error).code === 'ENOENT') {
        hash.update(`M:${rel}\n`);
        return true;
      }
      throw error;
    }
    if (info.isSymbolicLink()) return false;
    if (info.isDirectory()) {
      hash.update(`D:${rel}\n`);
      const names = fs.readdirSync(current).sort();
      for (const name of names) {
        if (!walk(path.join(current, name), `${rel}/${name}`)) return false;
      }
      return true;
    }
    hash.update(`F:${rel}:${info.size}:${info.mtimeNs}\n`);
    return true;
  };
  for (const name of entries) {
    if (!walk(path.join(sourceDir, name), name)) return null;
  }
  return hash.digest('hex');
}

/**
 * Async equivalent of {@link computeSourceTreeDigestSync} for unpackaged dev mode.
 * @param {string} sourceDir
 * @param {string[]} entries
 * @returns {Promise<string | null>}
 */
async function computeSourceTreeDigestAsync(sourceDir, entries) {
  const hash = crypto.createHash('sha256');
  /** @param {string} current @param {string} rel @returns {Promise<boolean>} */
  const walk = async (current, rel) => {
    let info;
    try { info = await fs.promises.lstat(current, { bigint: true }); }
    catch (error) {
      if (/** @type {NodeJS.ErrnoException} */ (error).code === 'ENOENT') {
        hash.update(`M:${rel}\n`);
        return true;
      }
      throw error;
    }
    if (info.isSymbolicLink()) return false;
    if (info.isDirectory()) {
      hash.update(`D:${rel}\n`);
      const names = (await fs.promises.readdir(current)).sort();
      for (const name of names) {
        if (!await walk(path.join(current, name), `${rel}/${name}`)) return false;
      }
      return true;
    }
    hash.update(`F:${rel}:${info.size}:${info.mtimeNs}\n`);
    return true;
  };
  for (const name of entries) {
    if (!await walk(path.join(sourceDir, name), name)) return null;
  }
  return hash.digest('hex');
}

/** @param {Map<string, string>} peers */
function normalizePeersRecord(peers) {
  /** @type {Record<string, string>} */
  const out = {};
  for (const name of [...peers.keys()].sort()) {
    const dir = peers.get(name);
    if (dir) out[name] = dir;
  }
  return out;
}

/** @param {string[]} a @param {unknown} b */
function stringArraysEqual(a, b) {
  return Array.isArray(b) && a.length === b.length && a.every((v, i) => b[i] === v);
}

/** @param {Record<string, string>} a @param {unknown} b */
function stringRecordsEqual(a, b) {
  if (!b || typeof b !== 'object' || Array.isArray(b)) return false;
  const rec = /** @type {Record<string, unknown>} */ (b);
  const aKeys = Object.keys(a);
  const bKeys = Object.keys(rec);
  return aKeys.length === bKeys.length && aKeys.every((k) => rec[k] === a[k]);
}

/**
 * @param {unknown} parsed
 * @param {StageStamp} expected
 */
function stageStampMatches(parsed, expected) {
  if (!parsed || typeof parsed !== 'object') return false;
  const s = /** @type {Record<string, unknown>} */ (parsed);
  return s.version === STAGE_STAMP_VERSION
    && s.mode === expected.mode
    && s.appVersion === expected.appVersion
    && s.resourcesPath === expected.resourcesPath
    && s.sourceDir === expected.sourceDir
    && s.sourcePkgStatKey === expected.sourcePkgStatKey
    && s.sourceTreeDigest === expected.sourceTreeDigest
    && s.sharedTarget === expected.sharedTarget
    && stringArraysEqual(expected.entries, s.entries)
    && stringArraysEqual(expected.linkedEntries, s.linkedEntries)
    && stringRecordsEqual(expected.peers, s.peers);
}

/**
 * @param {{
 *   sourceDir: string,
 *   entries: string[],
 *   linkedEntries: string[],
 *   peers: Map<string, string>,
 *   packagedRuntime?: PackagedRuntimeInfo,
 * }} opts
 * @returns {StageStamp | null}
 */
function buildExpectedStampSync({ sourceDir, entries, linkedEntries, peers, packagedRuntime }) {
  const sourcePkgStatKey = pkgStatKeySync(path.join(sourceDir, 'package.json'));
  if (!sourcePkgStatKey) return null;
  const canonicalSource = canonicalPathSync(sourceDir);
  const packaged = resolvePackagedContext(canonicalSource, packagedRuntime);
  const sourceTreeDigest = packaged ? null : computeSourceTreeDigestSync(sourceDir, entries);
  if (!packaged && !sourceTreeDigest) return null;
  const sharedSrc = path.join(path.dirname(path.resolve(sourceDir)), 'dsh-shared');
  const sharedTarget = fs.existsSync(path.join(sharedSrc, 'lib')) ? canonicalPathSync(sharedSrc) : null;
  return {
    version: STAGE_STAMP_VERSION,
    mode: packaged ? 'packaged' : 'dev',
    appVersion: packaged ? packaged.appVersion : null,
    resourcesPath: packaged ? packaged.resourcesPath : null,
    sourceDir: canonicalSource,
    entries: [...entries],
    linkedEntries: [...linkedEntries],
    sourcePkgStatKey,
    sourceTreeDigest,
    sharedTarget,
    peers: normalizePeersRecord(peers),
  };
}

/**
 * @param {{
 *   sourceDir: string,
 *   entries: string[],
 *   linkedEntries: string[],
 *   peers: Map<string, string>,
 *   packagedRuntime?: PackagedRuntimeInfo,
 * }} opts
 * @returns {Promise<StageStamp | null>}
 */
async function buildExpectedStampAsync({ sourceDir, entries, linkedEntries, peers, packagedRuntime }) {
  const [sourcePkgStatKey, canonicalSource] = await Promise.all([
    pkgStatKeyAsync(path.join(sourceDir, 'package.json')),
    canonicalPathAsync(sourceDir),
  ]);
  if (!sourcePkgStatKey) return null;
  const packaged = resolvePackagedContext(canonicalSource, packagedRuntime);
  const sourceTreeDigest = packaged ? null : await computeSourceTreeDigestAsync(sourceDir, entries);
  if (!packaged && !sourceTreeDigest) return null;
  const sharedSrc = path.join(path.dirname(path.resolve(sourceDir)), 'dsh-shared');
  let sharedTarget = null;
  try {
    await fs.promises.access(path.join(sharedSrc, 'lib'));
    sharedTarget = await canonicalPathAsync(sharedSrc);
  } catch {
    sharedTarget = null;
  }
  return {
    version: STAGE_STAMP_VERSION,
    mode: packaged ? 'packaged' : 'dev',
    appVersion: packaged ? packaged.appVersion : null,
    resourcesPath: packaged ? packaged.resourcesPath : null,
    sourceDir: canonicalSource,
    entries: [...entries],
    linkedEntries: [...linkedEntries],
    sourcePkgStatKey,
    sourceTreeDigest,
    sharedTarget,
    peers: normalizePeersRecord(peers),
  };
}

/**
 * @param {{
 *   sourceDir: string,
 *   runtimeDir: string,
 *   profileDir: string,
 *   packageName: string,
 *   linkedEntries: string[],
 *   sharedTarget: string | null,
 *   peers: Map<string, string>,
 * }} opts
 */
function verifyRuntimeLinksSync({ sourceDir, runtimeDir, profileDir, packageName, linkedEntries, sharedTarget, peers }) {
  const modules = path.join(runtimeDir, 'node_modules');
  const modulesInfo = linkInfo(modules);
  if (!modulesInfo || modulesInfo.isSymbolicLink() || !modulesInfo.isDirectory()) return false;
  for (const name of linkedEntries) {
    const src = path.join(sourceDir, name);
    const dst = path.join(runtimeDir, name);
    if (fs.existsSync(src)) {
      if (!directoryLinkMatches(src, dst)) return false;
    } else if (linkInfo(dst) !== null) {
      return false;
    }
  }
  if (sharedTarget && !directoryLinkMatches(sharedTarget, path.join(modules, 'dsh-shared'))) return false;
  for (const [name, dir] of peers) {
    if (!directoryLinkMatches(dir, path.join(modules, name))) return false;
  }
  return directoryLinkMatches(runtimeDir, path.join(profileDir, 'node_modules', packageName));
}

/**
 * @param {{
 *   sourceDir: string,
 *   runtimeDir: string,
 *   profileDir: string,
 *   packageName: string,
 *   linkedEntries: string[],
 *   sharedTarget: string | null,
 *   peers: Map<string, string>,
 * }} opts
 */
async function verifyRuntimeLinksAsync({ sourceDir, runtimeDir, profileDir, packageName, linkedEntries, sharedTarget, peers }) {
  const modules = path.join(runtimeDir, 'node_modules');
  const modulesInfo = await linkInfoAsync(modules);
  if (!modulesInfo || modulesInfo.isSymbolicLink() || !modulesInfo.isDirectory()) return false;
  const checks = [];
  for (const name of linkedEntries) {
    const src = path.join(sourceDir, name);
    const dst = path.join(runtimeDir, name);
    checks.push((async () => {
      try {
        await fs.promises.access(src);
        return directoryLinkMatchesAsync(src, dst);
      } catch {
        return (await linkInfoAsync(dst)) === null;
      }
    })());
  }
  if (sharedTarget) checks.push(directoryLinkMatchesAsync(sharedTarget, path.join(modules, 'dsh-shared')));
  for (const [name, dir] of peers) {
    checks.push(directoryLinkMatchesAsync(dir, path.join(modules, name)));
  }
  checks.push(directoryLinkMatchesAsync(runtimeDir, path.join(profileDir, 'node_modules', packageName)));
  const results = await Promise.all(checks);
  return results.every(Boolean);
}

/**
 * @param {string} owned
 * @param {{
 *   sourceDir: string,
 *   runtimeDir: string,
 *   profileDir: string,
 *   packageName: string,
 *   entries: string[],
 *   linkedEntries: string[],
 *   peers: Map<string, string>,
 *   packagedRuntime?: PackagedRuntimeInfo,
 * }} opts
 * @returns {{ matched: boolean, expected: StageStamp | null }}
 */
function tryMatchStageStampSync(owned, opts) {
  const expected = buildExpectedStampSync(opts);
  if (!expected) return { matched: false, expected: null };
  let parsed;
  try {
    parsed = JSON.parse(fs.readFileSync(path.join(owned, STAGE_STAMP_FILENAME), 'utf8'));
  } catch {
    return { matched: false, expected };
  }
  if (!stageStampMatches(parsed, expected)) return { matched: false, expected };
  if (expected.mode === 'dev') {
    const runtimeDigest = computeSourceTreeDigestSync(opts.runtimeDir, opts.entries);
    if (!runtimeDigest) return { matched: false, expected };
  }
  const linksOk = verifyRuntimeLinksSync({
    sourceDir: opts.sourceDir,
    runtimeDir: opts.runtimeDir,
    profileDir: opts.profileDir,
    packageName: opts.packageName,
    linkedEntries: opts.linkedEntries,
    sharedTarget: expected.sharedTarget,
    peers: opts.peers,
  });
  return { matched: linksOk, expected };
}

/**
 * @param {string} owned
 * @param {{
 *   sourceDir: string,
 *   runtimeDir: string,
 *   profileDir: string,
 *   packageName: string,
 *   entries: string[],
 *   linkedEntries: string[],
 *   peers: Map<string, string>,
 *   packagedRuntime?: PackagedRuntimeInfo,
 * }} opts
 * @returns {Promise<{ matched: boolean, expected: StageStamp | null }>}
 */
async function tryMatchStageStampAsync(owned, opts) {
  const [expected, raw] = await Promise.all([
    buildExpectedStampAsync(opts),
    fs.promises.readFile(path.join(owned, STAGE_STAMP_FILENAME), 'utf8').catch(() => ''),
  ]);
  if (!expected || !raw) return { matched: false, expected };
  let parsed;
  try { parsed = JSON.parse(raw); } catch { return { matched: false, expected }; }
  if (!stageStampMatches(parsed, expected)) return { matched: false, expected };
  if (expected.mode === 'dev') {
    const runtimeDigest = await computeSourceTreeDigestAsync(opts.runtimeDir, opts.entries);
    if (!runtimeDigest) return { matched: false, expected };
  }
  const linksOk = await verifyRuntimeLinksAsync({
    sourceDir: opts.sourceDir,
    runtimeDir: opts.runtimeDir,
    profileDir: opts.profileDir,
    packageName: opts.packageName,
    linkedEntries: opts.linkedEntries,
    sharedTarget: expected.sharedTarget,
    peers: opts.peers,
  });
  return { matched: linksOk, expected };
}

/** @param {string} owned */
function removeStageStampSync(owned) {
  try { fs.unlinkSync(path.join(owned, STAGE_STAMP_FILENAME)); }
  catch { /* absent or already removed */ }
}

/** @param {string} owned */
async function removeStageStampAsync(owned) {
  try { await fs.promises.unlink(path.join(owned, STAGE_STAMP_FILENAME)); }
  catch { /* absent or already removed */ }
}

/** @param {string} owned @param {StageStamp | null} stamp */
function writeStageStampSync(owned, stamp) {
  if (!stamp) return;
  try {
    atomicWriteFileSync(path.join(owned, STAGE_STAMP_FILENAME), `${JSON.stringify(stamp, null, 2)}\n`, {
      encoding: 'utf8',
      fsync: false,
    });
  } catch {
    // Best-effort stamp: failure simply falls back to full copy on the next start.
  }
}

/** @param {string} owned @param {StageStamp | null} stamp */
async function writeStageStampAsync(owned, stamp) {
  if (!stamp) return;
  try {
    await atomicWriteFile(path.join(owned, STAGE_STAMP_FILENAME), `${JSON.stringify(stamp, null, 2)}\n`, {
      encoding: 'utf8',
      fsync: false,
    });
  } catch {
    // Best-effort stamp: failure simply falls back to full copy on the next start.
  }
}

module.exports = {
  STAGE_STAMP_FILENAME,
  tryMatchStageStampSync,
  tryMatchStageStampAsync,
  removeStageStampSync,
  removeStageStampAsync,
  writeStageStampSync,
  writeStageStampAsync,
};
