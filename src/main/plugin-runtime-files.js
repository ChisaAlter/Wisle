'use strict';

const fs = require('fs');
const path = require('path');
const { atomicWriteFile, atomicWriteFileSync } = require('../shared/fs-safe');

const SKIP_EXPORT_KEYS = new Set(['types', 'typings']);
const PACKAGED_CACHE_VERSION = 1;
const PACKAGED_CACHE_FILENAME = 'runtime-files-cache.json';
/** @type {Set<string>} */
const packagedPassingCache = new Set();
/** @type {Map<string, Set<string>>} */
const loadedPersistentCaches = new Map();
/** @type {Map<string, Promise<Set<string>>>} */
const loadingPersistentCaches = new Map();
/**
 * @typedef {{
 *   cacheFile: string,
 *   appVersion: string,
 *   resourcesPath: string,
 *   key: string,
 * }} PersistCacheTarget
 * @typedef {{
 *   target: PersistCacheTarget,
 *   resolve: () => void,
 * }} PendingCacheWrite
 * @typedef {{
 *   queue: PendingCacheWrite[],
 *   running: boolean,
 * }} CacheWriteQueueState
 */
/** @type {Map<string, CacheWriteQueueState>} */
const pendingCacheWrites = new Map();

/** @param {string} cacheFile */
function normalizeCacheFileKey(cacheFile) {
  const resolved = path.resolve(cacheFile);
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}

/**
 * @typedef {{
 *   isPackaged?: boolean,
 *   appVersion?: string,
 *   resourcesPath?: string,
 *   cacheFile?: string,
 * }} PackagedCacheOptions
 */

/**
 * @param {PackagedCacheOptions | undefined} override
 * @returns {{ isPackaged: boolean, resRootRaw: string, appVersion: string, cacheFile: string } | null}
 */
function readPackagedRuntimeEnv(override) {
  if (override) {
    return {
      isPackaged: Boolean(override.isPackaged),
      resRootRaw: String(override.resourcesPath || ''),
      appVersion: String(override.appVersion || ''),
      cacheFile: String(override.cacheFile || ''),
    };
  }
  try {
    const electronApp = require('electron')?.app;
    const isPackaged = Boolean(electronApp?.isPackaged);
    const cacheFile = isPackaged && typeof electronApp?.getPath === 'function'
      ? path.join(electronApp.getPath('userData'), PACKAGED_CACHE_FILENAME)
      : '';
    return {
      isPackaged,
      resRootRaw: String(process.resourcesPath || ''),
      appVersion: typeof electronApp?.getVersion === 'function' ? String(electronApp.getVersion() || '') : '',
      cacheFile,
    };
  } catch {
    return null;
  }
}

/**
 * Resolve packaged-mode identity and optional persistent cache path.
 * @param {string} packageDir
 * @param {{ depth?: number, resolveRoot?: string, packaged?: PackagedCacheOptions }} options
 * @returns {{ key: string, appVersion: string, resourcesPath: string, resolvedDir: string, cacheFile: string } | null}
 */
function resolvePackagedCacheTarget(packageDir, options) {
  if (options.depth !== undefined || options.resolveRoot !== undefined) return null;
  const env = readPackagedRuntimeEnv(options.packaged);
  if (!env || !env.isPackaged || !env.resRootRaw) return null;
  const resRoot = path.resolve(env.resRootRaw);
  const resolvedDir = path.resolve(packageDir);
  if (resolvedDir !== resRoot && !resolvedDir.startsWith(`${resRoot}${path.sep}`)) return null;
  return {
    key: `${env.appVersion}|${resRoot}|${resolvedDir}`,
    appVersion: env.appVersion,
    resourcesPath: resRoot,
    resolvedDir,
    cacheFile: env.cacheFile,
  };
}

/** @param {string} raw @param {string} appVersion @param {string} resourcesPath */
function parsePersistentCache(raw, appVersion, resourcesPath) {
  /** @type {Set<string>} */
  const set = new Set();
  if (!raw) return set;
  try {
    const data = JSON.parse(raw);
    if (
      data?.version !== PACKAGED_CACHE_VERSION
      || data.appVersion !== appVersion
      || data.resourcesPath !== resourcesPath
      || !data.passed
      || typeof data.passed !== 'object'
    ) {
      return set;
    }
    for (const [dir, ok] of Object.entries(data.passed)) {
      if (ok === true) set.add(`${appVersion}|${resourcesPath}|${dir}`);
    }
  } catch {
    // Corrupt or truncated cache file is safely ignored.
  }
  return set;
}

/** @param {string} cacheFile @param {string} appVersion @param {string} resourcesPath */
function cacheBucketKey(cacheFile, appVersion, resourcesPath) {
  return `${normalizeCacheFileKey(cacheFile)}|${appVersion}|${resourcesPath}`;
}

/** @param {string} cacheFile @param {string} appVersion @param {string} resourcesPath */
function loadPersistentCacheSync(cacheFile, appVersion, resourcesPath) {
  if (!cacheFile) return null;
  const bucketKey = cacheBucketKey(cacheFile, appVersion, resourcesPath);
  const cached = loadedPersistentCaches.get(bucketKey);
  if (cached) return cached;
  let raw = '';
  try { raw = fs.readFileSync(cacheFile, 'utf8'); } catch { /* absent */ }
  const parsed = parsePersistentCache(raw, appVersion, resourcesPath);
  loadedPersistentCaches.set(bucketKey, parsed);
  return parsed;
}

/** @param {string} cacheFile @param {string} appVersion @param {string} resourcesPath */
async function loadPersistentCacheAsync(cacheFile, appVersion, resourcesPath) {
  if (!cacheFile) return null;
  const bucketKey = cacheBucketKey(cacheFile, appVersion, resourcesPath);
  const cached = loadedPersistentCaches.get(bucketKey);
  if (cached) return cached;
  let pending = loadingPersistentCaches.get(bucketKey);
  if (!pending) {
    pending = fs.promises.readFile(cacheFile, 'utf8').catch(() => '').then((raw) => {
      const parsed = parsePersistentCache(raw, appVersion, resourcesPath);
      loadedPersistentCaches.set(bucketKey, parsed);
      return parsed;
    }).finally(() => {
      if (loadingPersistentCaches.get(bucketKey) === pending) loadingPersistentCaches.delete(bucketKey);
    });
    loadingPersistentCaches.set(bucketKey, pending);
  }
  return pending;
}

/** @param {Set<string>} bucket @param {string} appVersion @param {string} resourcesPath */
function serializePersistentCache(bucket, appVersion, resourcesPath) {
  const prefix = `${appVersion}|${resourcesPath}|`;
  /** @type {Record<string, boolean>} */
  const passed = {};
  for (const key of [...bucket].sort()) {
    if (key.startsWith(prefix)) passed[key.slice(prefix.length)] = true;
  }
  return `${JSON.stringify({ version: PACKAGED_CACHE_VERSION, appVersion, resourcesPath, passed }, null, 2)}\n`;
}

/** @param {PersistCacheTarget} target */
function persistPassingEntrySync(target) {
  if (!target.cacheFile) return;
  const bucket = loadPersistentCacheSync(target.cacheFile, target.appVersion, target.resourcesPath);
  if (!bucket) return;
  let raw = '';
  try { raw = fs.readFileSync(target.cacheFile, 'utf8'); } catch { /* absent */ }
  const onDisk = parsePersistentCache(raw, target.appVersion, target.resourcesPath);
  for (const key of onDisk) bucket.add(key);
  if (bucket.has(target.key) && onDisk.has(target.key)) return;
  const nextBucket = new Set(bucket);
  nextBucket.add(target.key);
  try {
    fs.mkdirSync(path.dirname(target.cacheFile), { recursive: true });
    atomicWriteFileSync(target.cacheFile, serializePersistentCache(nextBucket, target.appVersion, target.resourcesPath), {
      encoding: 'utf8',
      fsync: false,
    });
    bucket.add(target.key);
  } catch {
    // Best-effort cache write; never fail runtime verification.
  }
}

/**
 * Re-read latest on-disk cache state for one `(cacheFile, appVersion, resourcesPath)`
 * group, merge with in-memory + newly passed entries, and atomically persist once.
 * @param {PersistCacheTarget[]} targets
 */
async function flushCacheWriteGroup(targets) {
  const first = targets[0];
  const bucket = await loadPersistentCacheAsync(first.cacheFile, first.appVersion, first.resourcesPath);
  if (!bucket) return;
  const raw = await fs.promises.readFile(first.cacheFile, 'utf8').catch(() => '');
  const onDisk = parsePersistentCache(raw, first.appVersion, first.resourcesPath);
  const nextBucket = new Set(bucket);
  for (const key of onDisk) nextBucket.add(key);
  for (const target of targets) nextBucket.add(target.key);
  let dirty = false;
  for (const key of nextBucket) {
    if (!onDisk.has(key)) { dirty = true; break; }
  }
  if (dirty) {
    await fs.promises.mkdir(path.dirname(first.cacheFile), { recursive: true });
    await atomicWriteFile(
      first.cacheFile,
      serializePersistentCache(nextBucket, first.appVersion, first.resourcesPath),
      { encoding: 'utf8', fsync: false },
    );
  }
  for (const key of nextBucket) bucket.add(key);
}

/**
 * Drain queued async cache writes for a single normalized `cacheFile` path serially,
 * coalescing concurrent arrivals into one atomic write per flush pass.
 * @param {string} fileKey
 * @param {CacheWriteQueueState} state
 */
async function drainCacheWriteQueue(fileKey, state) {
  state.running = true;
  try {
    while (state.queue.length > 0) {
      const batch = state.queue.splice(0);
      /** @type {Map<string, PersistCacheTarget[]>} */
      const groups = new Map();
      for (const item of batch) {
        const groupKey = cacheBucketKey(item.target.cacheFile, item.target.appVersion, item.target.resourcesPath);
        let list = groups.get(groupKey);
        if (!list) {
          list = [];
          groups.set(groupKey, list);
        }
        list.push(item.target);
      }
      try {
        for (const targets of groups.values()) {
          try {
            await flushCacheWriteGroup(targets);
          } catch {
            // Best-effort cache write; never fail runtime verification.
          }
        }
      } finally {
        for (const item of batch) item.resolve();
      }
    }
  } finally {
    state.running = false;
    if (state.queue.length === 0 && pendingCacheWrites.get(fileKey) === state) {
      pendingCacheWrites.delete(fileKey);
    }
  }
}

/** @param {PersistCacheTarget} target */
async function persistPassingEntryAsync(target) {
  if (!target.cacheFile) return;
  const bucket = await loadPersistentCacheAsync(target.cacheFile, target.appVersion, target.resourcesPath);
  if (!bucket || bucket.has(target.key)) return;
  const fileKey = normalizeCacheFileKey(target.cacheFile);
  let state = pendingCacheWrites.get(fileKey);
  if (!state) {
    state = { queue: [], running: false };
    pendingCacheWrites.set(fileKey, state);
  }
  const activeState = state;
  await new Promise((resolve) => {
    activeState.queue.push({ target, resolve: () => resolve(undefined) });
    if (!activeState.running) {
      void drainCacheWriteQueue(fileKey, activeState);
    }
  });
}

function resolveDependencyDir(fromDir, name, resolveRoot) {
  const segments = String(name).split('/');
  let current = path.resolve(fromDir);
  const stop = path.resolve(resolveRoot);
  while (true) {
    const candidate = path.join(current, 'node_modules', ...segments);
    if (fs.existsSync(path.join(candidate, 'package.json'))) {
      return candidate;
    }
    if (current === stop) {
      return null;
    }
    const parent = path.dirname(current);
    if (parent === current) {
      return null;
    }
    current = parent;
  }
}

function addRelativeFile(files, spec) {
  if (typeof spec !== 'string' || spec.length === 0 || spec.includes('*')) {
    return;
  }
  const rel = spec.startsWith('./') ? spec.slice(2) : spec.replace(/^\//, '');
  if (!rel || rel.startsWith('node:')) {
    return;
  }
  files.add(rel);
}

function walkExportValue(files, value) {
  if (typeof value === 'string') {
    addRelativeFile(files, value);
    return;
  }
  if (Array.isArray(value)) {
    for (const item of value) {
      walkExportValue(files, item);
    }
    return;
  }
  if (!value || typeof value !== 'object') {
    return;
  }
  for (const [key, item] of Object.entries(value)) {
    if (SKIP_EXPORT_KEYS.has(key)) {
      continue;
    }
    walkExportValue(files, item);
  }
}

function declaredEntryRelatives(pkg) {
  const files = new Set();
  // Prefer package exports when present: many modern packages declare a stale
  // `main` (e.g. dist/index.js) while only shipping .cjs/.mjs via exports.
  if (pkg.exports !== undefined) {
    walkExportValue(files, pkg.exports);
    if (files.size > 0) {
      return [...files];
    }
  }
  addRelativeFile(files, pkg.module);
  addRelativeFile(files, pkg.main);
  return [...files];
}

/**
 * @param {string} depDir
 * @param {string} rel
 */
function resolveEntryPath(depDir, rel) {
  const base = path.join(depDir, rel);
  if (fs.existsSync(base)) {
    return base;
  }
  for (const ext of ['.js', '.mjs', '.cjs', '.json', '.node']) {
    if (fs.existsSync(base + ext)) {
      return base + ext;
    }
  }
  return null;
}

function entryExists(depDir, rel) {
  return resolveEntryPath(depDir, rel) !== null;
}

/**
 * Inspect declared runtime entries and return both missing relative paths and
 * concrete existing entry paths on disk for cache revalidation.
 * @param {string} dir - the installed package directory.
 * @param {object} pkg - the parsed package.json of that directory.
 * @returns {{ missing: string[], resolvedPaths: string[] }}
 */
function inspectDeclaredEntries(dir, pkg) {
  const missing = [];
  const resolvedPaths = [];
  for (const rel of declaredEntryRelatives(pkg)) {
    if (rel.endsWith('.ts') || rel === 'package.json') {
      continue;
    }
    const resolved = resolveEntryPath(dir, rel);
    if (resolved) resolvedPaths.push(resolved);
    else missing.push(rel);
  }
  return { missing, resolvedPaths };
}

/**
 * Declared runtime entry files (main/module/exports, excluding type
 * declarations and the manifest itself) missing from an installed package
 * directory. Shared by the packaging gate and the launch pre-flight so both
 * reject the same partially built package: a resolvable manifest whose lib
 * entries were never built dies in Node's ESM loader exactly like an absent
 * package.
 * @param {string} dir - the installed package directory.
 * @param {object} pkg - the parsed package.json of that directory.
 * @returns {string[]} missing entry paths relative to dir.
 */
function missingDeclaredEntries(dir, pkg) {
  return inspectDeclaredEntries(dir, pkg).missing;
}

function readPackageJson(file) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    return null;
  }
}

function posixJoin(...parts) {
  return parts.join('/');
}

/** @param {{ key: string, cacheFile: string, appVersion: string, resourcesPath: string } | null} target */
function isPackagedCacheHitSync(target) {
  if (!target) return false;
  if (packagedPassingCache.has(target.key)) return true;
  const persisted = loadPersistentCacheSync(target.cacheFile, target.appVersion, target.resourcesPath);
  if (persisted?.has(target.key)) {
    packagedPassingCache.add(target.key);
    return true;
  }
  return false;
}

/**
 * Declared production dependencies whose package.json or runtime entry file
 * is missing. Walks one level of nested dependencies so a hole like
 * js-yaml → argparse is visible.
 * @param {string} packageDir
 * @param {{ depth?: number, resolveRoot?: string, packaged?: PackagedCacheOptions }} [options]
 * @returns {string[]}
 */
function missingRuntimeFiles(packageDir, options = {}) {
  const target = resolvePackagedCacheTarget(packageDir, options);
  if (isPackagedCacheHitSync(target)) return [];
  const depth = options.depth === undefined ? 1 : options.depth;
  const resolveRoot = options.resolveRoot || packageDir;
  const pkgFile = path.join(packageDir, 'package.json');
  if (!fs.existsSync(pkgFile)) {
    return ['package.json'];
  }
  const pkg = readPackageJson(pkgFile);
  if (!pkg) {
    return ['package.json'];
  }
  const deps = pkg.dependencies && typeof pkg.dependencies === 'object'
    ? Object.keys(pkg.dependencies)
    : [];
  const missing = [];
  for (const name of deps) {
    const depDir = resolveDependencyDir(packageDir, name, resolveRoot);
    if (!depDir) {
      missing.push(name);
      continue;
    }
    const depPkg = readPackageJson(path.join(depDir, 'package.json'));
    if (!depPkg) {
      missing.push(name);
      continue;
    }
    for (const rel of declaredEntryRelatives(depPkg)) {
      if (rel.endsWith('.ts')) {
        continue;
      }
      if (!entryExists(depDir, rel)) {
        missing.push(posixJoin(name, rel.split(path.sep).join('/')));
      }
    }
    if (depth > 0) {
      for (const nested of missingRuntimeFiles(depDir, { depth: depth - 1, resolveRoot })) {
        missing.push(posixJoin(name, nested));
      }
    }
  }
  if (target && missing.length === 0) {
    packagedPassingCache.add(target.key);
    persistPassingEntrySync(target);
  }
  return missing;
}

/** @param {string} file */
async function fileExistsAsync(file) {
  try { await fs.promises.access(file); return true; }
  catch { return false; }
}

/** @param {string} file */
async function readPackageJsonAsync(file) {
  try { return JSON.parse(await fs.promises.readFile(file, 'utf8')); }
  catch { return null; }
}

/** @param {string} fromDir @param {string} name @param {string} resolveRoot */
async function resolveDependencyDirAsync(fromDir, name, resolveRoot) {
  const segments = String(name).split('/');
  let current = path.resolve(fromDir);
  const stop = path.resolve(resolveRoot);
  while (true) {
    const candidate = path.join(current, 'node_modules', ...segments);
    if (await fileExistsAsync(path.join(candidate, 'package.json'))) return candidate;
    if (current === stop) return null;
    const parent = path.dirname(current);
    if (parent === current) return null;
    current = parent;
  }
}

/** @param {string} depDir @param {string} rel */
async function entryExistsAsync(depDir, rel) {
  const base = path.join(depDir, rel);
  if (await fileExistsAsync(base)) return true;
  for (const ext of ['.js', '.mjs', '.cjs', '.json', '.node']) {
    if (await fileExistsAsync(base + ext)) return true;
  }
  return false;
}

/**
 * Async equivalent of {@link missingRuntimeFiles} with packaged persistent
 * passing cache so cold startup avoids main-thread sync FS walks.
 * @param {string} packageDir
 * @param {{ depth?: number, resolveRoot?: string, packaged?: PackagedCacheOptions }} [options]
 * @returns {Promise<string[]>}
 */
async function missingRuntimeFilesAsync(packageDir, options = {}) {
  const target = resolvePackagedCacheTarget(packageDir, options);
  if (target) {
    if (packagedPassingCache.has(target.key)) return [];
    const persisted = await loadPersistentCacheAsync(target.cacheFile, target.appVersion, target.resourcesPath);
    if (persisted?.has(target.key)) {
      packagedPassingCache.add(target.key);
      return [];
    }
  }
  const depth = options.depth === undefined ? 1 : options.depth;
  const resolveRoot = options.resolveRoot || packageDir;
  const pkg = await readPackageJsonAsync(path.join(packageDir, 'package.json'));
  if (!pkg) return ['package.json'];
  const deps = pkg.dependencies && typeof pkg.dependencies === 'object'
    ? Object.keys(pkg.dependencies)
    : [];
  const perDep = await Promise.all(deps.map(async (name) => {
    const depDir = await resolveDependencyDirAsync(packageDir, name, resolveRoot);
    if (!depDir) return [name];
    const depPkg = await readPackageJsonAsync(path.join(depDir, 'package.json'));
    if (!depPkg) return [name];
    const entries = declaredEntryRelatives(depPkg).filter((rel) => !rel.endsWith('.ts'));
    const [entryFlags, nested] = await Promise.all([
      Promise.all(entries.map((rel) => entryExistsAsync(depDir, rel))),
      depth > 0 ? missingRuntimeFilesAsync(depDir, { depth: depth - 1, resolveRoot }) : Promise.resolve([]),
    ]);
    /** @type {string[]} */
    const out = [];
    for (let i = 0; i < entries.length; i += 1) {
      if (!entryFlags[i]) out.push(posixJoin(name, entries[i].split(path.sep).join('/')));
    }
    for (const item of nested) out.push(posixJoin(name, item));
    return out;
  }));
  const missing = perDep.flat();
  if (target && missing.length === 0) {
    packagedPassingCache.add(target.key);
    await persistPassingEntryAsync(target);
  }
  return missing;
}

/** Default node budget for {@link auditRuntimeClosure}. */
const CLOSURE_MAX_PACKAGES = 20_000;

/**
 * Walk the whole production dependency closure the way Node resolves it.
 *
 * `missingRuntimeFiles` is depth-bounded: it can prove a tree broken, never
 * that it is complete. A fixed depth (the previous `DEFAULT_CLOSURE_DEPTH = 3`)
 * silently declared deeper trees healthy, so a half-repaired install was
 * reused and only failed at runtime. This walk follows the real resolution
 * position of every dependency, dedupes by canonical path so symlink loops and
 * repeated packages terminate, and reports `complete: false` when the node
 * budget runs out instead of guessing that the remainder is fine.
 *
 * Cycles are safe by construction: a package that has already been visited is
 * not re-expanded, and its own entries were checked the first time.
 *
 * @param {string} packageDir root package directory.
 * @param {{ resolveRoot?: string, maxPackages?: number }} [options]
 * @returns {{ missing: string[], complete: boolean, visited: number }}
 */
function auditRuntimeClosure(packageDir, options = {}) {
  const resolveRoot = options.resolveRoot || packageDir;
  const maxPackages = Number.isInteger(options.maxPackages) && options.maxPackages > 0
    ? options.maxPackages
    : CLOSURE_MAX_PACKAGES;
  /** @type {string[]} */
  const missing = [];
  /** @type {Set<string>} */
  const visited = new Set();
  /** @type {Set<string>} */
  const queued = new Set();
  let incomplete = false;
  /** @type {{ dir: string, prefix: string }[]} */
  const queue = [{ dir: packageDir, prefix: '' }];

  const canonicalOf = (dir) => {
    try {
      return fs.realpathSync(dir);
    } catch {
      return path.resolve(dir);
    }
  };

  while (queue.length > 0) {
    const current = queue.shift();
    const canonical = canonicalOf(current.dir);
    if (visited.has(canonical)) {
      // Already expanded: a second path to the same canonical package (pnpm
      // symlink, hoist, or dependency cycle) must not duplicate its entries.
      continue;
    }
    if (visited.size >= maxPackages) {
      incomplete = true;
      break;
    }
    visited.add(canonical);

    const pkg = readPackageJson(path.join(current.dir, 'package.json'));
    if (!pkg) {
      missing.push(posixJoin(current.prefix, 'package.json'));
      continue;
    }

    for (const rel of missingDeclaredEntries(current.dir, pkg)) {
      missing.push(posixJoin(current.prefix, rel.split(path.sep).join('/')));
    }

    const deps = pkg.dependencies && typeof pkg.dependencies === 'object'
      ? Object.keys(pkg.dependencies)
      : [];
    for (const name of deps) {
      const depDir = resolveDependencyDir(current.dir, name, resolveRoot);
      if (!depDir) {
        missing.push(posixJoin(current.prefix, name));
        continue;
      }
      const depCanonical = canonicalOf(depDir);
      if (visited.has(depCanonical) || queued.has(depCanonical)) {
        // A cycle or a repeated hoisted package: expanding it again would
        // loop forever and cannot reveal a new missing entry.
        continue;
      }
      queued.add(depCanonical);
      queue.push({ dir: depDir, prefix: posixJoin(current.prefix, name) });
    }
  }

  return { missing: [...new Set(missing)], complete: !incomplete, visited: visited.size };
}

module.exports = {
  inspectDeclaredEntries,
  missingDeclaredEntries,
  missingRuntimeFiles,
  missingRuntimeFilesAsync,
  auditRuntimeClosure,
};
