'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { DESKTOP_DSH_HOME_DIRNAME, applyDesktopDshHome, tryGetDesktopDshHome } = require('./dsh-home');
const { applyOfficialDeepSeekSpawnEnv } = require('./official-deepseek-env');
const { prependPath } = require('./env-path');
const { resolvePluginMarketIndexUrl } = require('./marketplace-catalog-config');
const { getCachedLoginShellEnvironment } = require('./login-shell-environment');
const { safeRemove } = require('./fs-safe');
const { SECRET_KEY_NAME_RE } = require('./secret-redactor');

const COMPILE_CACHE_DIR_PARTS = ['cache', 'v8-compile-cache'];
const DISABLE_SENTINELS = new Set(['0', 'false', 'off', 'none']);
const SENSITIVE_BUILD_ENV_PREFIXES = [
  'DSH_CLOUD_',
  'WISLE_CLOUD_',
  'DSH_CAPTAIN_CLOUD_CONTROL_',
  'DSHD_TASK_CONTROL_',
  'DSHD_PLATFORM_',
  'DSH_DESKTOP_INSTALL_',
  'DEEPSEEK_',
  'OPENAI_',
  'ANTHROPIC_',
  'AWS_ACCESS_',
  'AWS_SECRET_',
  'AWS_SESSION_',
];

let cachedPackageVersion = '';

function defaultAppVersion() {
  if (cachedPackageVersion) return cachedPackageVersion;
  try {
    const pkg = require('../../package.json');
    if (typeof pkg?.version === 'string' && pkg.version.trim()) {
      cachedPackageVersion = pkg.version.trim();
      return cachedPackageVersion;
    }
  } catch {
    // Fallback when package.json cannot be resolved in an isolated fixture.
  }
  return '0.0.0';
}

/**
 * @param {unknown} version
 * @returns {string}
 */
function sanitizeCacheVersion(version) {
  const raw = typeof version === 'string' && version.trim() ? version.trim() : defaultAppVersion();
  const cleaned = raw.replace(/[^A-Za-z0-9._+-]/g, '_').replace(/^\.+/, '');
  return cleaned || '0.0.0';
}

/**
 * @param {NodeJS.ProcessEnv | null | undefined} env
 * @param {string} targetUpper
 * @returns {{ found: boolean, value: string }}
 */
function readEnvIgnoreCase(env, targetUpper) {
  if (!env || typeof env !== 'object') return { found: false, value: '' };
  if (Object.prototype.hasOwnProperty.call(env, targetUpper) && env[targetUpper] !== undefined) {
    return { found: true, value: String(env[targetUpper]) };
  }
  for (const key of Object.keys(env)) {
    if (key.toUpperCase() === targetUpper && env[key] !== undefined) {
      return { found: true, value: String(env[key]) };
    }
  }
  return { found: false, value: '' };
}

/**
 * @param {NodeJS.ProcessEnv} env
 * @param {string} targetUpper
 */
function deleteEnvIgnoreCase(env, targetUpper) {
  for (const key of Object.keys(env)) {
    if (key.toUpperCase() === targetUpper) delete env[key];
  }
}

/**
 * @param {string} value
 * @returns {boolean}
 */
function isTruthyFlag(value) {
  const normalized = value.trim().toLowerCase();
  return normalized !== '' && !DISABLE_SENTINELS.has(normalized);
}

/**
 * Resolve Node 24 native `NODE_COMPILE_CACHE` configuration for spawned child
 * processes. Explicit disable flags (`NODE_DISABLE_COMPILE_CACHE`,
 * `DSHD_DISABLE_COMPILE_CACHE`, or sentinel values on `NODE_COMPILE_CACHE`)
 * disable injection; a non-empty `NODE_COMPILE_CACHE` in `baseEnv` is preserved
 * as an explicit override without marking its parent directory for pruning.
 *
 * @param {{
 *   baseEnv?: NodeJS.ProcessEnv,
 *   dshHome?: string,
 *   userDataDir?: string,
 *   appVersion?: string,
 *   compileCacheDir?: string,
 * }} [options]
 * @returns {{
 *   enabled: boolean,
 *   dir: string | null,
 *   managedRoot: string | null,
 *   version: string,
 *   overridden: boolean,
 * }}
 */
/**
 * @param {NodeJS.ProcessEnv | null | undefined} baseEnv
 * @returns {boolean}
 */
function isCompileCacheDisabled(baseEnv) {
  const nodeDisabled = readEnvIgnoreCase(baseEnv, 'NODE_DISABLE_COMPILE_CACHE');
  if (nodeDisabled.found && isTruthyFlag(nodeDisabled.value)) return true;
  const dshdDisabled = readEnvIgnoreCase(baseEnv, 'DSHD_DISABLE_COMPILE_CACHE');
  return dshdDisabled.found && isTruthyFlag(dshdDisabled.value);
}

/**
 * @param {unknown} userDataDir
 * @param {unknown} dshHome
 * @returns {string}
 */
function resolveManagedCacheBase(userDataDir, dshHome) {
  if (typeof userDataDir === 'string' && userDataDir.trim()) {
    return path.resolve(userDataDir.trim());
  }
  if (typeof dshHome === 'string' && dshHome.trim()) {
    const resolvedHome = path.resolve(dshHome.trim());
    return path.basename(resolvedHome) === DESKTOP_DSH_HOME_DIRNAME
      ? path.dirname(resolvedHome)
      : resolvedHome;
  }
  return '';
}

function resolveCompileCacheConfig({
  baseEnv = process.env,
  dshHome = '',
  userDataDir = '',
  appVersion = '',
  compileCacheDir = '',
} = {}) {
  const version = sanitizeCacheVersion(appVersion);
  const disabled = { enabled: false, dir: null, managedRoot: null, version, overridden: false };
  if (isCompileCacheDisabled(baseEnv)) return disabled;

  const inherited = readEnvIgnoreCase(baseEnv, 'NODE_COMPILE_CACHE');
  if (inherited.found) {
    const trimmed = inherited.value.trim();
    if (!trimmed || DISABLE_SENTINELS.has(trimmed.toLowerCase())) return disabled;
    return { enabled: true, dir: trimmed, managedRoot: null, version, overridden: true };
  }

  if (typeof compileCacheDir === 'string' && compileCacheDir.trim()) {
    return { enabled: true, dir: path.resolve(compileCacheDir.trim()), managedRoot: null, version, overridden: false };
  }

  const cacheBase = resolveManagedCacheBase(userDataDir, dshHome);
  if (!cacheBase) return disabled;
  const managedRoot = path.join(cacheBase, ...COMPILE_CACHE_DIR_PARTS);
  return { enabled: true, dir: path.join(managedRoot, version), managedRoot, version, overridden: false };
}

/**
 * Remove stale version subdirectories under the managed compile-cache root,
 * keeping `keepVersion` intact. Never throws and never follows symlinks.
 *
 * @param {string | null | undefined} managedRoot
 * @param {string | null | undefined} keepVersion
 * @param {{ log?: (target: import('node:fs').PathLike, error: unknown) => void }} [options]
 * @returns {Promise<{ removed: string[], failed: string[] }>}
 */
async function pruneStaleCompileCaches(managedRoot, keepVersion, options = {}) {
  /** @type {string[]} */
  const removed = [];
  /** @type {string[]} */
  const failed = [];
  if (typeof managedRoot !== 'string' || !managedRoot.trim()) return { removed, failed };
  if (typeof keepVersion !== 'string' || !keepVersion.trim()) return { removed, failed };
  const resolvedRoot = path.resolve(managedRoot.trim());
  const keep = keepVersion.trim();
  let entries;
  try {
    entries = await fs.promises.readdir(resolvedRoot, { withFileTypes: true });
  } catch {
    return { removed, failed };
  }
  for (const entry of entries) {
    if (entry.name === keep || entry.isSymbolicLink()) continue;
    const target = path.join(resolvedRoot, entry.name);
    if (path.dirname(target) !== resolvedRoot) continue;
    const result = await safeRemove(target, { log: options.log });
    if (result.ok) removed.push(entry.name);
    else failed.push(entry.name);
  }
  return { removed, failed };
}

/**
 * Shared base environment for every child process the desktop spawns to run
 * harness code (`dsh web` in dsh.js, plugin installs in
 * marketplace-install.js). One implementation keeps the dsh-home invariants
 * in a single place:
 *
 * - `DSH_HOME` is overwritten with the desktop home (never the official
 *   `~/.dsh`), dropping inherited case variants;
 * - Electron launcher variables are removed so `node`/`npx` children do not
 *   re-enter Electron;
 * - `DEEPSEEK_API_KEY` / `DEEPSEEK_BASE_URL` are only written when the shell
 *   gateway is empty or the official https endpoint;
 * - npm update notifications are silenced;
 * - desktop market defaults are supplied beneath the editable profile layer;
 * - Node 24 native `NODE_COMPILE_CACHE` points to a versioned cache folder
 *   unless explicitly overridden or disabled by environment variables;
 * - callers pass their own PATH `extras` (order defines precedence) and add
 *   caller-specific entries on the returned object.
 *
 * @param {object} config - desktop config (apiKey / baseUrl gating).
 * @param {{
 *   extras?: string[],
 *   baseEnv?: NodeJS.ProcessEnv,
 *   userDataDir?: string,
 *   appVersion?: string,
 *   compileCacheDir?: string,
 * }} [options]
 * @returns {NodeJS.ProcessEnv} a fresh env object; baseEnv is not mutated.
 */
function childSpawnEnv(config, {
  extras = [],
  baseEnv = getCachedLoginShellEnvironment(),
  userDataDir,
  appVersion,
  compileCacheDir,
} = {}) {
  const env = applyDesktopDshHome({ ...baseEnv });
  delete env.ELECTRON_RUN_AS_NODE;
  delete env.ELECTRON_NO_ASAR;
  deleteEnvIgnoreCase(env, 'DSH_CAPTAIN_CLOUD_CONTROL_TOKEN');
  deleteEnvIgnoreCase(env, 'DSH_CLOUD_PLACEMENT_HANDSHAKE');
  deleteEnvIgnoreCase(env, 'DSH_CAPTAIN_CLOUD_CONTROL_ORIGIN');
  applyOfficialDeepSeekSpawnEnv(env, config);
  env.npm_config_update_notifier = 'false';
  env.DSHD_PLUGIN_MARKET_INDEX = resolvePluginMarketIndexUrl(env);
  const cache = resolveCompileCacheConfig({
    baseEnv,
    dshHome: env.DSH_HOME,
    userDataDir,
    appVersion,
    compileCacheDir,
  });
  deleteEnvIgnoreCase(env, 'NODE_COMPILE_CACHE');
  if (cache.enabled && cache.dir) {
    env.NODE_COMPILE_CACHE = cache.dir;
  }
  prependPath(env, extras);
  return env;
}

/**
 * Return true when an environment variable name looks like a secret, token,
 * cloud credential, or provider API key that should not leak to build children.
 * @param {string} key
 * @returns {boolean}
 */
function isSensitiveBuildEnvKey(key) {
  const upper = key.toUpperCase();
  if (SECRET_KEY_NAME_RE.test(key)) return true;
  return SENSITIVE_BUILD_ENV_PREFIXES.some((prefix) => upper.startsWith(prefix));
}

/**
 * Build a scrubbed environment for untrusted/handoff local build subprocesses:
 * starts from `childSpawnEnv({}, options)` (desktop DSH_HOME, no Electron
 * launcher flags, no injected API key) and removes host/cloud secret variables.
 *
 * @param {{
 *   extras?: string[],
 *   baseEnv?: NodeJS.ProcessEnv,
 *   userDataDir?: string,
 *   appVersion?: string,
 *   compileCacheDir?: string,
 * }} [options]
 * @returns {NodeJS.ProcessEnv}
 */
function scrubBuildChildEnv(options = {}) {
  const baseEnv = options.baseEnv ?? getCachedLoginShellEnvironment();
  let env;
  if (tryGetDesktopDshHome()) {
    env = childSpawnEnv({}, options);
  } else {
    env = { ...baseEnv };
    deleteEnvIgnoreCase(env, 'ELECTRON_RUN_AS_NODE');
    deleteEnvIgnoreCase(env, 'ELECTRON_NO_ASAR');
    env.npm_config_update_notifier = 'false';
    if (Array.isArray(options.extras) && options.extras.length > 0) {
      prependPath(env, options.extras);
    }
  }
  for (const key of Object.keys(env)) {
    if (isSensitiveBuildEnvKey(key)) {
      delete env[key];
    }
  }
  return env;
}

module.exports = {
  childSpawnEnv,
  scrubBuildChildEnv,
  resolveCompileCacheConfig,
  pruneStaleCompileCaches,
};
