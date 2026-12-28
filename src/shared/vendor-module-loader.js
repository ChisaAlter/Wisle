'use strict';

/**
 * Canonical vendor module path resolver, ESM/CJS bare-specifier hook (`dsh-shared/*`),
 * and packaged-layout audit/probe utilities for Electron main, launcher, unpacked
 * worker threads, and Harness child runners.
 *
 * Works across all three Wisle layouts without importing `electron`:
 * - Packaged Electron (`app.asar` + `extraResources`): `<process.resourcesPath>/vendor`
 * - Dev / plain Node tests: `<repo>/vendor`
 * - Packaged `app.asar.unpacked` workers & child runners: `<resources>/app.asar.unpacked/src/shared -> ../../../vendor`
 */

const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const { builtinModules, registerHooks } = require('node:module');
const os = require('node:os');
const path = require('node:path');
const { fileURLToPath, pathToFileURL } = require('node:url');

const DSH_SHARED_PACKAGE = 'dsh-shared';
const HOOK_STATE_SYMBOL = Symbol.for('wisle.vendorModuleHooksState');
const BUILTIN_MODULES = new Set([
  ...builtinModules,
  ...builtinModules.map((name) => `node:${name}`),
]);

/**
 * Canonical list of vendor modules loaded directly by the Electron main process
 * (and shared helpers) outside Harness plugin staging. Shared by runtime probes,
 * `scripts/after-pack.js`, and `scripts/check-regression-guards.mjs`.
 */
const MAIN_VENDOR_ENTRYPOINTS = Object.freeze([
  Object.freeze({
    pkg: 'dsh-remote',
    rel: 'lib/binding.js',
    kind: 'esm',
    requiredExports: Object.freeze(['resolveMirror', 'poolKey']),
  }),
  Object.freeze({
    pkg: 'dsh-remote',
    rel: 'lib/pool.js',
    kind: 'esm',
    requiredExports: Object.freeze(['SshPool']),
  }),
  Object.freeze({
    pkg: 'dsh-remote',
    rel: 'lib/forwards.js',
    kind: 'esm',
    requiredExports: Object.freeze(['ForwardManager']),
  }),
  Object.freeze({
    pkg: 'dsh-remote',
    rel: 'lib/registry.js',
    kind: 'esm',
    requiredExports: Object.freeze(['loadMachines']),
  }),
  Object.freeze({
    pkg: 'dsh-remote',
    rel: 'lib/credential.js',
    kind: 'esm',
    requiredExports: Object.freeze(['getSecret']),
  }),
  Object.freeze({
    pkg: 'dsh-remote',
    rel: 'lib/paths.js',
    kind: 'esm',
    requiredExports: Object.freeze(['joinRemotePath']),
  }),
  Object.freeze({
    pkg: 'dsh-shared',
    rel: 'lib/secret-redactor.cjs',
    kind: 'cjs',
    requiredExports: Object.freeze(['redactText', 'registerActiveSecret', 'unregisterActiveSecret']),
  }),
  Object.freeze({
    pkg: 'dsh-shared',
    rel: 'lib/git-snapshot-core.cjs',
    kind: 'cjs',
    requiredExports: Object.freeze(['captureSnapshotCore']),
  }),
]);

/**
 * @typedef {{
 *   vendorRoot?: string,
 *   resourcesPath?: string,
 * }} VendorResolveOptions
 */

/** @param {string} target */
function canonicalPath(target) {
  const resolved = path.resolve(target);
  try {
    return fs.realpathSync.native(resolved);
  } catch {
    // Target may not exist yet; keep normalized resolved path.
    return resolved;
  }
}

/** @param {string} p */
function comparablePath(p) {
  const normalized = path.resolve(p);
  return process.platform === 'win32' ? normalized.toLowerCase() : normalized;
}

/** @param {string} rootDir @param {string} candidate */
function isWithinDir(rootDir, candidate) {
  const rootCmp = comparablePath(rootDir);
  const candCmp = comparablePath(candidate);
  return candCmp === rootCmp || candCmp.startsWith(rootCmp + path.sep);
}

/** @param {string} dir */
function hasVendorSharedManifest(dir) {
  return Boolean(dir) && fs.existsSync(path.join(dir, DSH_SHARED_PACKAGE, 'package.json'));
}

/**
 * Resolve the canonical `vendor/` root across packaged Electron (`resourcesPath/vendor`),
 * dev checkout (`<repo>/vendor`), and `app.asar.unpacked` worker layouts (`../../../vendor`).
 * @param {VendorResolveOptions} [options]
 * @returns {string}
 */
function resolveVendorRoot(options = {}) {
  if (typeof options.vendorRoot === 'string' && options.vendorRoot.trim()) {
    return canonicalPath(options.vendorRoot.trim());
  }
  if (typeof options.resourcesPath === 'string' && options.resourcesPath.trim()) {
    return canonicalPath(path.join(options.resourcesPath.trim(), 'vendor'));
  }
  const procResources = typeof process.resourcesPath === 'string' && process.resourcesPath
    ? path.join(process.resourcesPath, 'vendor')
    : '';
  const devVendor = path.join(__dirname, '..', '..', 'vendor');
  const unpackedVendor = path.join(__dirname, '..', '..', '..', 'vendor');
  for (const candidate of [procResources, devVendor, unpackedVendor]) {
    if (hasVendorSharedManifest(candidate)) return canonicalPath(candidate);
  }
  if (procResources && fs.existsSync(procResources)) return canonicalPath(procResources);
  return canonicalPath(devVendor);
}

/** @param {string} segment @param {string} label */
function assertSafePackageName(segment, label) {
  if (typeof segment !== 'string' || !segment.trim() || segment.includes('..') || path.isAbsolute(segment)) {
    throw new Error(`Invalid ${label}: ${String(segment)}`);
  }
}

/**
 * Resolve a packaged or dev vendor package directory (`<vendorRoot>/<pkgName>`).
 * @param {string} pkgName
 * @param {VendorResolveOptions} [options]
 * @returns {string}
 */
function resolveVendorDir(pkgName, options = {}) {
  assertSafePackageName(pkgName, 'vendor package name');
  const root = resolveVendorRoot(options);
  const dir = path.resolve(root, pkgName);
  if (!isWithinDir(root, dir)) {
    throw new Error(`Vendor package escapes vendor root: ${pkgName}`);
  }
  return dir;
}

/**
 * Resolve a file inside a vendor package directory, enforcing root containment.
 * @param {string} pkgName
 * @param {string | string[]} relSegments
 * @param {VendorResolveOptions} [options]
 * @returns {string}
 */
function resolveVendorFile(pkgName, relSegments, options = {}) {
  const pkgDir = resolveVendorDir(pkgName, options);
  const parts = Array.isArray(relSegments) ? relSegments : [relSegments];
  const file = path.resolve(pkgDir, ...parts);
  if (!isWithinDir(pkgDir, file)) {
    throw new Error(`Vendor file escapes package ${pkgName}: ${parts.join('/')}`);
  }
  return file;
}

/**
 * Recursively match conditional export values (`import`, `require`, `node`, `default`).
 * @param {unknown} target
 * @param {readonly string[]} conditions
 * @returns {string | null}
 */
function selectConditionalExport(target, conditions) {
  if (typeof target === 'string') return target;
  if (Array.isArray(target)) {
    for (const entry of target) {
      const resolved = selectConditionalExport(entry, conditions);
      if (resolved) return resolved;
    }
    return null;
  }
  if (!target || typeof target !== 'object') return null;
  for (const [key, val] of Object.entries(target)) {
    if (conditions.includes(key)) {
      const resolved = selectConditionalExport(val, conditions);
      if (resolved) return resolved;
    }
  }
  return null;
}

/**
 * Match a package `exports` map entry (exact key or single-`*` wildcard pattern).
 * @param {Record<string, unknown>} exportsMap
 * @param {string} subpath
 * @returns {{ value: unknown, starMatch: string | null } | null}
 */
function matchExportEntry(exportsMap, subpath) {
  if (Object.hasOwn(exportsMap, subpath)) {
    return { value: exportsMap[subpath], starMatch: null };
  }
  for (const [pattern, value] of Object.entries(exportsMap)) {
    const starIdx = pattern.indexOf('*');
    if (starIdx === -1 || pattern.indexOf('*', starIdx + 1) !== -1) continue;
    const prefix = pattern.slice(0, starIdx);
    const suffix = pattern.slice(starIdx + 1);
    if (subpath.startsWith(prefix) && subpath.endsWith(suffix) && subpath.length >= prefix.length + suffix.length) {
      return { value, starMatch: subpath.slice(prefix.length, subpath.length - suffix.length) };
    }
  }
  return null;
}

/**
 * Resolve a subpath against a package's `exports` map to a canonical on-disk file path.
 * @param {string} packageDir
 * @param {{ exports?: unknown, main?: unknown }} manifest
 * @param {string} subpath e.g. `'.'` or `'./git-worktree'`
 * @param {readonly string[]} [conditions]
 * @returns {string | null}
 */
function resolvePackageExportTarget(packageDir, manifest, subpath, conditions = ['node', 'import', 'default']) {
  const canonicalPkg = canonicalPath(packageDir);
  const exportsField = manifest?.exports;
  let relTarget = null;
  if (typeof exportsField === 'string') {
    relTarget = subpath === '.' ? exportsField : null;
  } else if (exportsField && typeof exportsField === 'object' && !Array.isArray(exportsField)) {
    const map = /** @type {Record<string, unknown>} */ (exportsField);
    const hasSubpathKeys = Object.keys(map).some((k) => k.startsWith('.'));
    if (!hasSubpathKeys) {
      relTarget = subpath === '.' ? selectConditionalExport(map, conditions) : null;
    } else {
      const matched = matchExportEntry(map, subpath);
      if (matched) {
        const selected = selectConditionalExport(matched.value, conditions);
        relTarget = selected && matched.starMatch !== null ? selected.replace('*', matched.starMatch) : selected;
      }
    }
  } else if (subpath === '.' && typeof manifest?.main === 'string') {
    relTarget = manifest.main;
  }
  if (!relTarget || typeof relTarget !== 'string') return null;
  const absTarget = path.resolve(canonicalPkg, relTarget);
  if (!isWithinDir(canonicalPkg, absTarget)) return null;
  if (!fs.existsSync(absTarget)) return null;
  return canonicalPath(absTarget);
}

/**
 * @typedef {{
 *   vendorRoot: string,
 *   acpRoot: string,
 *   sharedDir: string,
 *   sharedManifest: Record<string, any>,
 * }} RegisteredVendorScope
 * @typedef {{
 *   scopes: Map<string, RegisteredVendorScope>,
 *   hook: { deregister: () => void } | null,
 * }} VendorHookState
 */

/** @returns {VendorHookState} */
function getHookState() {
  const holder = /** @type {Record<symbol, VendorHookState | undefined>} */ (/** @type {unknown} */ (globalThis));
  if (!holder[HOOK_STATE_SYMBOL]) {
    holder[HOOK_STATE_SYMBOL] = { scopes: new Map(), hook: null };
  }
  return /** @type {VendorHookState} */ (holder[HOOK_STATE_SYMBOL]);
}

/** @param {string} parentURL @returns {string[]} */
function parentPathCandidates(parentURL) {
  if (!parentURL || !parentURL.startsWith('file:')) return [];
  try {
    const literal = path.resolve(fileURLToPath(parentURL));
    const real = canonicalPath(literal);
    return real === literal ? [literal] : [literal, real];
  } catch {
    // Non-file or malformed parent URL cannot belong to a local vendor tree.
    return [];
  }
}

/**
 * @param {VendorHookState} state
 * @param {string[]} parentPaths
 * @returns {RegisteredVendorScope | null}
 */
function findMatchingScope(state, parentPaths) {
  if (parentPaths.length === 0) return null;
  for (const scope of state.scopes.values()) {
    for (const candidate of parentPaths) {
      if (isWithinDir(scope.vendorRoot, candidate) || isWithinDir(scope.acpRoot, candidate)) {
        return scope;
      }
    }
  }
  return null;
}

/** @param {string} specifier @returns {string | null} */
function extractDshSharedSubpath(specifier) {
  if (specifier === DSH_SHARED_PACKAGE) return '.';
  if (specifier.startsWith(`${DSH_SHARED_PACKAGE}/`)) {
    return `./${specifier.slice(DSH_SHARED_PACKAGE.length + 1)}`;
  }
  return null;
}

/** @param {VendorHookState} state */
function ensureGlobalHookInstalled(state) {
  if (state.hook) return;
  state.hook = registerHooks({
    resolve(specifier, context, nextResolve) {
      const subpath = extractDshSharedSubpath(specifier);
      if (subpath !== null && context.parentURL) {
        const scope = findMatchingScope(state, parentPathCandidates(context.parentURL));
        if (scope) {
          const conditions = Array.isArray(context.conditions) && context.conditions.length > 0
            ? context.conditions
            : ['node', 'import', 'default'];
          const target = resolvePackageExportTarget(scope.sharedDir, scope.sharedManifest, subpath, conditions);
          if (target) {
            return { url: pathToFileURL(target).href, shortCircuit: true };
          }
        }
      }
      return nextResolve(specifier, context);
    },
  });
}

/**
 * Idempotently install Node 24's synchronous `module.registerHooks` resolver so
 * any ESM/CJS module under `<vendorRoot>/` (and sibling `dsh-acp/`) resolves
 * `dsh-shared` and `dsh-shared/*` directly to `<vendorRoot>/dsh-shared/...`
 * without requiring `node_modules/dsh-shared` or symlinks inside packaged resources.
 *
 * @param {VendorResolveOptions} [options]
 * @returns {{ installed: boolean, vendorRoot: string, deregister: () => void }}
 */
function installVendorModuleHooks(options = {}) {
  const vendorRoot = resolveVendorRoot(options);
  const sharedDir = path.join(vendorRoot, DSH_SHARED_PACKAGE);
  const sharedManifestPath = path.join(sharedDir, 'package.json');
  if (!fs.existsSync(sharedManifestPath)) {
    return { installed: false, vendorRoot, deregister: () => {} };
  }
  const sharedManifest = JSON.parse(fs.readFileSync(sharedManifestPath, 'utf8'));
  const acpRoot = canonicalPath(path.join(path.dirname(vendorRoot), 'dsh-acp'));
  const scopeKey = comparablePath(vendorRoot);
  const state = getHookState();
  const existed = state.scopes.has(scopeKey);
  state.scopes.set(scopeKey, { vendorRoot, acpRoot, sharedDir: canonicalPath(sharedDir), sharedManifest });
  ensureGlobalHookInstalled(state);
  return {
    installed: !existed,
    vendorRoot,
    deregister() {
      state.scopes.delete(scopeKey);
      if (state.scopes.size === 0 && state.hook) {
        state.hook.deregister();
        state.hook = null;
      }
    },
  };
}

/**
 * Dynamically import an ESM module inside a vendor package directory after
 * ensuring the `dsh-shared` resolver hook is active for that vendor tree.
 * @param {string} packageDir
 * @param {string | string[]} relSegments
 * @param {VendorResolveOptions} [options]
 * @returns {Promise<any>}
 */
async function importVendorModuleFromDir(packageDir, relSegments, options = {}) {
  const canonicalPkgDir = canonicalPath(packageDir);
  const siblingShared = path.join(path.dirname(canonicalPkgDir), DSH_SHARED_PACKAGE, 'package.json');
  if (!options.vendorRoot && !options.resourcesPath && fs.existsSync(siblingShared)) {
    installVendorModuleHooks({ vendorRoot: path.dirname(canonicalPkgDir) });
  } else {
    installVendorModuleHooks(options);
  }
  const parts = Array.isArray(relSegments) ? relSegments : [relSegments];
  const file = path.resolve(canonicalPkgDir, ...parts);
  if (!isWithinDir(canonicalPkgDir, file)) {
    throw new Error(`Vendor file escapes package dir ${canonicalPkgDir}: ${parts.join('/')}`);
  }
  return await import(pathToFileURL(file).href);
}

/**
 * Canonical main-process dynamic ESM loader for `vendor/<pkgName>/<relSegments>`.
 * Auto-installs `installVendorModuleHooks()` so `dsh-shared/*` bare imports
 * resolve identically in dev, packaged macOS/Windows builds, and isolated tests.
 * @param {string} pkgName
 * @param {string | string[]} relSegments
 * @param {VendorResolveOptions} [options]
 * @returns {Promise<any>}
 */
async function importVendorModule(pkgName, relSegments, options = {}) {
  installVendorModuleHooks(options);
  const file = resolveVendorFile(pkgName, relSegments, options);
  return await import(pathToFileURL(file).href);
}

// ---------------------------------------------------------------------------
// Static & Packaging Guardrails (SSOT shared by check-regression-guards & after-pack)
// ---------------------------------------------------------------------------

/** @param {string} src */
function stripJsComments(src) {
  return src
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/(^|[^:\\])\/\/[^\n]*/g, '$1');
}

/** @param {string} src @returns {string[]} */
function extractModuleSpecifiers(src) {
  const clean = stripJsComments(src);
  /** @type {Set<string>} */
  const specs = new Set();
  const patterns = [
    /\bimport\s+(?:[^"';]*?\s+from\s+)?["']([^"']+)["']/g,
    /\bexport\s+[^"';]*?\s+from\s+["']([^"']+)["']/g,
    /\bimport\s*\(\s*["']([^"']+)["']\s*\)/g,
    /\brequire\s*\(\s*["']([^"']+)["']\s*\)/g,
  ];
  for (const re of patterns) {
    let m;
    while ((m = re.exec(clean)) !== null) specs.add(m[1]);
  }
  return [...specs];
}

/** @param {string} specifier */
function barePackageRoot(specifier) {
  if (specifier.startsWith('@')) {
    const parts = specifier.split('/');
    return parts.length >= 2 ? `${parts[0]}/${parts[1]}` : specifier;
  }
  return specifier.split('/')[0];
}

/** @param {string} dir @returns {string[]} */
function walkJsFiles(dir) {
  if (!fs.existsSync(dir)) return [];
  /** @type {string[]} */
  const out = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (entry.name === 'node_modules' || entry.name === 'test-fixtures') continue;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) out.push(...walkJsFiles(full));
    else if (/\.(?:js|mjs|cjs)$/.test(entry.name) && !/\.test\.(?:js|mjs|cjs)$/.test(entry.name)) out.push(full);
  }
  return out;
}

/** @param {string} base @returns {string | null} */
function resolveRelativeJsFile(base) {
  for (const candidate of [base, `${base}.js`, `${base}.mjs`, `${base}.cjs`, path.join(base, 'index.js')]) {
    if (fs.existsSync(candidate) && fs.statSync(candidate).isFile()) return candidate;
  }
  return null;
}

/**
 * Audit transitive bare specifiers of one entrypoint under `vendor/<pkg>/`.
 * @param {string} repoRoot
 * @param {string} pkg
 * @param {string} relEntry
 * @param {string} sharedDir
 * @param {Record<string, any>} sharedManifest
 * @param {string[]} violations
 */
function auditEntrypointClosure(repoRoot, pkg, relEntry, sharedDir, sharedManifest, violations) {
  const pkgDir = path.join(repoRoot, 'vendor', pkg);
  const entryAbs = path.join(pkgDir, ...relEntry.split('/'));
  if (!fs.existsSync(entryAbs)) {
    violations.push(`vendor/${pkg}/${relEntry}: missing main-process vendor entrypoint`);
    return;
  }
  const pkgManifestPath = path.join(pkgDir, 'package.json');
  const pkgManifest = fs.existsSync(pkgManifestPath) ? JSON.parse(fs.readFileSync(pkgManifestPath, 'utf8')) : {};
  const declaredDeps = new Set(Object.keys(pkgManifest.dependencies || {}));
  const visited = new Set();
  const queue = [entryAbs];
  while (queue.length > 0) {
    const file = /** @type {string} */ (queue.shift());
    if (visited.has(file)) continue;
    visited.add(file);
    const fileRel = path.relative(repoRoot, file).replace(/\\/g, '/');
    for (const spec of extractModuleSpecifiers(fs.readFileSync(file, 'utf8'))) {
      if (BUILTIN_MODULES.has(spec) || spec.startsWith('node:')) continue;
      if (spec.startsWith('.')) {
        const resolved = resolveRelativeJsFile(path.resolve(path.dirname(file), spec));
        if (resolved) queue.push(resolved);
        continue;
      }
      const sharedSub = extractDshSharedSubpath(spec);
      if (sharedSub !== null) {
        if (!resolvePackageExportTarget(sharedDir, sharedManifest, sharedSub)) {
          violations.push(`${fileRel}: bare import "${spec}" is not exported by vendor/dsh-shared/package.json`);
        }
        continue;
      }
      const rootPkg = barePackageRoot(spec);
      if (!declaredDeps.has(rootPkg)) {
        violations.push(
          `${fileRel}: bare import "${spec}" reachable from main-process vendor entrypoint vendor/${pkg}/${relEntry} is neither dsh-shared nor declared in vendor/${pkg}/package.json#dependencies`,
        );
      }
    }
  }
}

const DIRECT_VENDOR_IMPORT_ALLOWLIST = new Set([
  'src/shared/vendor-module-loader.js',
  'src/main/dshd-remote-helpers.js',
]);

/**
 * Audit `src/` for forbidden direct `vendor/dsh-*` dynamic imports bypassing
 * `vendor-module-loader.js`, verify `vendor/dsh-shared` stays a pure leaf with
 * valid `exports`, and audit transitive bare specifiers for all main-process
 * vendor entrypoints.
 * @param {string} repoRoot
 * @returns {string[]} violation descriptions (empty when healthy)
 */
function auditMainVendorImports(repoRoot) {
  /** @type {string[]} */
  const violations = [];
  for (const sub of ['src/main', 'src/main-launcher', 'src/shared', 'src/preload', 'src/launcher']) {
    for (const file of walkJsFiles(path.join(repoRoot, sub))) {
      const relPath = path.relative(repoRoot, file).replace(/\\/g, '/');
      if (DIRECT_VENDOR_IMPORT_ALLOWLIST.has(relPath)) continue;
      const code = stripJsComments(fs.readFileSync(file, 'utf8'));
      const hasDynamicImport = /\bimport\s*\(/.test(code);
      if (hasDynamicImport && /__dirname[^;\n]*['"]vendor['"]|['"]vendor['"][^;\n]*dsh-/.test(code)) {
        violations.push(`${relPath}: direct dynamic import from vendor/ must use src/shared/vendor-module-loader.js`);
      }
    }
  }
  const sharedDir = path.join(repoRoot, 'vendor', DSH_SHARED_PACKAGE);
  const sharedManifestPath = path.join(sharedDir, 'package.json');
  if (!fs.existsSync(sharedManifestPath)) return violations;
  const sharedManifest = JSON.parse(fs.readFileSync(sharedManifestPath, 'utf8'));
  for (const key of Object.keys(sharedManifest.exports || {})) {
    const conds = key.endsWith('.cjs') ? ['node', 'require', 'default'] : ['node', 'import', 'default'];
    if (!resolvePackageExportTarget(sharedDir, sharedManifest, key, conds)) {
      violations.push(`vendor/dsh-shared/package.json: export "${key}" does not resolve to an existing file`);
    }
  }
  for (const file of walkJsFiles(path.join(sharedDir, 'lib'))) {
    const relPath = path.relative(repoRoot, file).replace(/\\/g, '/');
    for (const spec of extractModuleSpecifiers(fs.readFileSync(file, 'utf8'))) {
      if (!BUILTIN_MODULES.has(spec) && !spec.startsWith('node:') && !spec.startsWith('.')) {
        violations.push(`${relPath}: vendor/dsh-shared must stay a pure leaf (found bare import "${spec}")`);
      }
    }
  }
  for (const entry of MAIN_VENDOR_ENTRYPOINTS) {
    auditEntrypointClosure(repoRoot, entry.pkg, entry.rel, sharedDir, sharedManifest, violations);
  }
  return violations;
}

const PACKAGED_VENDOR_LOAD_PROBE = `
const path = require('node:path');
const fs = require('node:fs');
const [resourcesDir, loaderFile] = process.argv.slice(1);
const loader = require(loaderFile);
loader.installVendorModuleHooks({ resourcesPath: resourcesDir });
(async () => {
  for (const entry of loader.MAIN_VENDOR_ENTRYPOINTS) {
    const mod = entry.kind === 'cjs'
      ? require(loader.resolveVendorFile(entry.pkg, entry.rel, { resourcesPath: resourcesDir }))
      : await loader.importVendorModule(entry.pkg, entry.rel, { resourcesPath: resourcesDir });
    for (const name of entry.requiredExports || []) {
      if (typeof mod[name] !== 'function') {
        throw new Error('Missing export ' + name + ' in vendor/' + entry.pkg + '/' + entry.rel);
      }
    }
  }
  // Verify dsh-shared/secret resolves app.asar.unpacked/src/shared/secret.js from canonical vendor/dsh-shared
  const unpackedSecret = path.join(resourcesDir, 'app.asar.unpacked', 'src', 'shared', 'secret.js');
  if (fs.existsSync(unpackedSecret)) {
    const secretMod = await loader.importVendorModule('dsh-shared', 'lib/secret.mjs', { resourcesPath: resourcesDir });
    if (typeof secretMod.constantTimeEqual !== 'function') {
      throw new Error('vendor/dsh-shared/lib/secret.mjs missing constantTimeEqual');
    }
  }
  // Verify singleton parity between CJS secret-redactor facade and ESM dsh-shared/secret-redactor
  const cjsRedactor = require(loader.resolveVendorFile('dsh-shared', 'lib/secret-redactor.cjs', { resourcesPath: resourcesDir }));
  const esmRedactor = await loader.importVendorModule('dsh-shared', 'lib/secret-redactor.mjs', { resourcesPath: resourcesDir });
  const canary = 'wisle_probe_secret_9a8b7c6d5e4f3a2b1c';
  cjsRedactor.registerActiveSecret(canary);
  try {
    const res = esmRedactor.redactText('token=' + canary);
    if (!res.redacted || res.text.includes(canary)) {
      throw new Error('secret-redactor singleton split between CJS and ESM in packaged resources');
    }
  } finally {
    cjsRedactor.unregisterActiveSecret(canary);
  }
})().catch((err) => {
  console.error(err && err.stack ? err.stack : err);
  process.exit(1);
});
`;

/**
 * Spawn the packaged Electron binary (`ELECTRON_RUN_AS_NODE=1`) from an isolated
 * `os.tmpdir()` working directory (outside the repo, so repo-root `node_modules`
 * cannot mask missing packaged dependencies) and verify every main-process vendor
 * entrypoint loads through `vendor-module-loader.js`.
 *
 * @param {string} resourcesDir
 * @param {string} productExe
 * @param {{ platform?: string, arch?: string }} [target]
 * @param {{ spawnSync?: typeof spawnSync, loaderPath?: string, env?: Record<string, string | undefined> }} [options]
 */
function assertPackagedVendorModulesLoad(resourcesDir, productExe, target = {}, options = {}) {
  if ((target?.platform && target.platform !== process.platform)
    || (target?.arch && target.arch !== process.arch)) {
    throw new Error('packaged vendor module load verification requires a native runner matching the desktop target');
  }
  const unpackedLoader = path.join(resourcesDir, 'app.asar.unpacked', 'src', 'shared', 'vendor-module-loader.js');
  const loaderPath = options.loaderPath || (fs.existsSync(unpackedLoader) ? unpackedLoader : __filename);
  const run = options.spawnSync || spawnSync;
  const result = run(productExe, ['-e', PACKAGED_VENDOR_LOAD_PROBE, resourcesDir, loaderPath], {
    cwd: os.tmpdir(),
    encoding: 'utf8',
    stdio: 'pipe',
    windowsHide: true,
    timeout: 30_000,
    env: { ...process.env, ...(options.env || {}), ELECTRON_RUN_AS_NODE: '1' },
  });
  if (result.error || result.status !== 0) {
    const detail = [
      result.error ? String(result.error.message || result.error) : '',
      String(result.stderr || '').trim(),
      String(result.stdout || '').trim(),
    ].filter(Boolean).join('\n');
    throw new Error(`packaged vendor module load probe failed (status=${result.status}): ${detail}`);
  }
}

module.exports = {
  DSH_SHARED_PACKAGE,
  MAIN_VENDOR_ENTRYPOINTS,
  resolveVendorRoot,
  resolveVendorDir,
  resolveVendorFile,
  resolvePackageExportTarget,
  installVendorModuleHooks,
  importVendorModule,
  importVendorModuleFromDir,
  auditMainVendorImports,
  assertPackagedVendorModulesLoad,
};
