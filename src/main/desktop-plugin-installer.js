'use strict';

/**
 * Shared desktop built-in plugin installer helpers and composable overlay
 * installer factory. Centralizes source-directory fallback resolution,
 * package/runtime validation, legacy `cordis.patch.yml` block migration,
 * symlink-safe overlay removal, profile linking / runtime staging, and
 * idempotent atomic overlay writes.
 */

const fs = require('node:fs');
const path = require('node:path');
const { linkInfo, pathExists, removeLinkOrDir, linkIntoProfileModules } = require('./desktop-plugin-link');
const {
  canonicalHarnessRoot,
  isHarnessRootReady,
  stageDesktopPluginRuntime,
  stageDesktopPluginRuntimeAsync,
} = require('./desktop-plugin-runtime');
const { missingDeclaredEntries, missingRuntimeFiles, missingRuntimeFilesAsync } = require('./plugin-runtime-files');
const { webProfileDir, stripBlockFromFile, withUserPatchLock } = require('./plugins');
const { atomicWriteFileIfChanged, atomicWriteFileIfChangedSync } = require('../shared/fs-safe');

/**
 * Resolve a project-relative source directory (e.g. `vendor/<pkg>` or `dsh-acp`),
 * falling back to `__dirname/../../...segments` when `./paths` is unavailable
 * outside Electron.
 * @param {...string} segments
 * @returns {string}
 */
function resolveProjectSourceDir(...segments) {
  try {
    const { projectRoot } = require('./paths');
    return path.join(projectRoot(), ...segments);
  } catch {
    return path.join(__dirname, '..', '..', ...segments);
  }
}

/**
 * Resolve the default Harness root directory with a non-Electron fallback.
 * @returns {string}
 */
function resolveDefaultHarnessRoot() {
  try {
    return require('./paths').harnessRoot();
  } catch {
    return path.join(__dirname, '..', '..', 'vendor', 'deepseek-harness');
  }
}

/**
 * Create a disable-list filter that strips any entry matching `aliases`
 * after normalizing via `String(name || '').trim()`.
 * @param {readonly string[]} aliases
 * @returns {(list: unknown) => string[]}
 */
function createAliasFilter(aliases) {
  const blocked = new Set(aliases);
  return function filterAliases(list) {
    return (Array.isArray(list) ? list : []).filter((name) => !blocked.has(String(name || '').trim()));
  };
}

/**
 * @typedef {{
 *   requiredFiles?: readonly string[],
 *   expectedName?: string,
 *   includeParseErrorDetail?: boolean,
 *   missingPackageSourceDir?: string | null,
 *   formatMissingError?: (info: {
 *     missingEntries: string[],
 *     missingDeps: string[],
 *     missingExtra: string[],
 *   }) => string,
 * }} ValidatePluginSourceOptions
 */

/**
 * Format missing entry/dependency/extra lists into the standard `missing-source:` error.
 * @param {{ missingEntries: string[], missingDeps: string[], missingExtra: string[] }} info
 * @param {ValidatePluginSourceOptions} options
 * @returns {string}
 */
function formatValidationError(info, options) {
  if (typeof options.formatMissingError === 'function') {
    return options.formatMissingError(info);
  }
  return `missing-source:${[...info.missingEntries, ...info.missingDeps, ...info.missingExtra].join(',')}`;
}

/**
 * Validate a desktop plugin source directory: parse `package.json`, run
 * `missingDeclaredEntries` and `missingRuntimeFiles`, and apply optional extra
 * checks (`requiredFiles`, `expectedName`).
 * @param {string} sourceDir
 * @param {ValidatePluginSourceOptions} [options]
 * @returns {{ ok: true, manifest: Record<string, any> } | { ok: false, sourceDir: string | null, error: string }}
 */
function validatePluginSource(sourceDir, options = {}) {
  const pkgFile = path.join(sourceDir, 'package.json');
  const missingPkgSourceDir = options.missingPackageSourceDir !== undefined
    ? options.missingPackageSourceDir
    : null;
  if (!fs.existsSync(pkgFile)) {
    const error = options.includeParseErrorDetail
      ? `missing-source:package.json (ENOENT: no such file or directory, open '${pkgFile}')`
      : 'missing-source:package.json';
    return { ok: false, sourceDir: missingPkgSourceDir, error };
  }

  let manifest = null;
  let parseError = null;
  try {
    manifest = JSON.parse(fs.readFileSync(pkgFile, 'utf8'));
  } catch (error) {
    parseError = error;
  }

  if (!manifest || typeof manifest !== 'object') {
    if (options.includeParseErrorDetail) {
      const detail = parseError instanceof Error ? parseError.message : String(parseError || 'invalid manifest');
      return { ok: false, sourceDir, error: `missing-source:package.json (${detail})` };
    }
    const missingDeps = missingRuntimeFiles(sourceDir);
    const error = formatValidationError({ missingEntries: ['package.json'], missingDeps, missingExtra: [] }, options);
    return { ok: false, sourceDir, error };
  }

  const missingEntries = missingDeclaredEntries(sourceDir, manifest);
  const missingDeps = missingRuntimeFiles(sourceDir);
  /** @type {string[]} */
  const missingExtra = [];
  for (const rel of options.requiredFiles || []) {
    if (!fs.existsSync(path.join(sourceDir, ...rel.split('/')))) {
      missingExtra.push(rel);
    }
  }
  if (options.expectedName && manifest.name !== options.expectedName) {
    missingExtra.push('package.json:name');
  }
  if (missingEntries.length || missingDeps.length || missingExtra.length) {
    return {
      ok: false,
      sourceDir,
      error: formatValidationError({ missingEntries, missingDeps, missingExtra }, options),
    };
  }
  return { ok: true, manifest };
}

/**
 * Read and parse `package.json` asynchronously for {@link validatePluginSourceAsync}.
 * @param {string} sourceDir
 * @param {ValidatePluginSourceOptions} options
 * @returns {Promise<{ ok: true, manifest: Record<string, any> } | { ok: false, sourceDir: string | null, error: string }>}
 */
async function readPluginManifestAsync(sourceDir, options) {
  const pkgFile = path.join(sourceDir, 'package.json');
  const missingPkgSourceDir = options.missingPackageSourceDir !== undefined
    ? options.missingPackageSourceDir
    : null;
  let rawPkg;
  try {
    rawPkg = await fs.promises.readFile(pkgFile, 'utf8');
  } catch (error) {
    const code = /** @type {NodeJS.ErrnoException} */ (error)?.code;
    const detail = code === 'ENOENT'
      ? `ENOENT: no such file or directory, open '${pkgFile}'`
      : (error instanceof Error ? error.message : String(error));
    return {
      ok: false,
      sourceDir: code === 'ENOENT' ? missingPkgSourceDir : sourceDir,
      error: options.includeParseErrorDetail ? `missing-source:package.json (${detail})` : 'missing-source:package.json',
    };
  }

  try {
    const manifest = JSON.parse(rawPkg);
    if (manifest && typeof manifest === 'object') return { ok: true, manifest };
  } catch (error) {
    if (options.includeParseErrorDetail) {
      const detail = error instanceof Error ? error.message : String(error || 'invalid manifest');
      return { ok: false, sourceDir, error: `missing-source:package.json (${detail})` };
    }
  }
  if (options.includeParseErrorDetail) {
    return { ok: false, sourceDir, error: 'missing-source:package.json (invalid manifest)' };
  }
  const missingDeps = await missingRuntimeFilesAsync(sourceDir);
  const error = formatValidationError({ missingEntries: ['package.json'], missingDeps, missingExtra: [] }, options);
  return { ok: false, sourceDir, error };
}

/**
 * Check optional `requiredFiles` and `expectedName` asynchronously.
 * @param {string} sourceDir
 * @param {Record<string, any>} manifest
 * @param {ValidatePluginSourceOptions} options
 * @returns {Promise<string[]>}
 */
async function collectMissingExtraAsync(sourceDir, manifest, options) {
  /** @type {string[]} */
  const missingExtra = [];
  for (const rel of options.requiredFiles || []) {
    try {
      await fs.promises.access(path.join(sourceDir, ...rel.split('/')));
    } catch {
      missingExtra.push(rel);
    }
  }
  if (options.expectedName && manifest.name !== options.expectedName) {
    missingExtra.push('package.json:name');
  }
  return missingExtra;
}

/**
 * Async variant of {@link validatePluginSource} using `fs.promises.readFile`
 * and `missingRuntimeFilesAsync` so startup validation stays off the main thread.
 * @param {string} sourceDir
 * @param {ValidatePluginSourceOptions} [options]
 * @returns {Promise<{ ok: true, manifest: Record<string, any> } | { ok: false, sourceDir: string | null, error: string }>}
 */
async function validatePluginSourceAsync(sourceDir, options = {}) {
  const read = await readPluginManifestAsync(sourceDir, options);
  if (!read.ok) return read;

  const { manifest } = read;
  const missingEntries = missingDeclaredEntries(sourceDir, manifest);
  const [missingDeps, missingExtra] = await Promise.all([
    missingRuntimeFilesAsync(sourceDir),
    collectMissingExtraAsync(sourceDir, manifest, options),
  ]);
  if (missingEntries.length || missingDeps.length || missingExtra.length) {
    return {
      ok: false,
      sourceDir,
      error: formatValidationError({ missingEntries, missingDeps, missingExtra }, options),
    };
  }
  return { ok: true, manifest };
}

/**
 * Symlink-safe removal of a desktop-managed overlay file. Refuses to follow
 * a replaced `desktop-plugins` or plugin overlay directory symlink.
 * @param {string} profileDir
 * @param {string} destDir
 * @param {string} overlayFile
 * @param {string} [label]
 * @returns {boolean} true if an overlay file existed and was removed.
 */
function removeOverlayFileSafe(profileDir, destDir, overlayFile, label = 'Plugin') {
  for (const folder of [path.join(profileDir, 'desktop-plugins'), destDir]) {
    const info = linkInfo(folder);
    if (info?.isSymbolicLink()) {
      throw new Error(`${label} overlay directory was replaced: ${folder}`);
    }
  }
  const existed = pathExists(overlayFile);
  if (!existed) return false;
  removeLinkOrDir(overlayFile);
  return true;
}

/**
 * @typedef {{
 *   packageName: string,
 *   entries: readonly string[],
 *   linkedEntries?: readonly string[],
 *   label?: string,
 *   resolveHarness?: (options: Record<string, any>) => {
 *     resolvedHarness: string,
 *     harnessReady: boolean,
 *     peersHarnessRoot: string | null,
 *   },
 * }} RuntimeStagingConfig
 */

/**
 * Default Harness resolution used by runtime-staged plugins (`dsh-whale`, `dsh-project`).
 * @param {Record<string, any>} options
 * @returns {{ resolvedHarness: string, harnessReady: boolean, peersHarnessRoot: string | null }}
 */
function defaultResolveHarness(options) {
  const explicitHarness = options.harnessRoot;
  const resolvedHarness = explicitHarness || resolveDefaultHarnessRoot();
  const harnessReady = Boolean(explicitHarness || isHarnessRootReady(resolvedHarness));
  return {
    resolvedHarness,
    harnessReady,
    peersHarnessRoot: harnessReady ? canonicalHarnessRoot(resolvedHarness) : null,
  };
}

/**
 * Build staging parameters for `stageDesktopPluginRuntime` / `stageDesktopPluginRuntimeAsync`.
 * @param {RuntimeStagingConfig} staging
 * @param {Record<string, any>} ctx
 */
function buildStagingParams(staging, ctx) {
  return {
    packageName: staging.packageName,
    sourceDir: ctx.sourceDir,
    profileDir: ctx.profileDir,
    harnessRoot: ctx.resolvedHarness,
    manifest: ctx.manifest,
    entries: [...staging.entries],
    linkedEntries: staging.linkedEntries ? [...staging.linkedEntries] : undefined,
    label: staging.label,
    linkPeers: ctx.harnessReady,
  };
}

/**
 * @typedef {{
 *   packageName: string,
 *   overlayDirName?: string,
 *   overlayFilename: string,
 *   label?: string,
 *   resolveSourceDir: (options: Record<string, any>) => string | null,
 *   allowEmptySourceDir?: boolean,
 *   legacyBlock?: { begin: string, end: string },
 *   isDisabled?: (options: Record<string, any>) => boolean,
 *   beforeValidate?: (ctx: Record<string, any>) => Record<string, any> | null | undefined,
 *   validation?: ValidatePluginSourceOptions,
 *   validateSource?: (sourceDir: string | null, options: Record<string, any>) => {
 *     ok: boolean,
 *     manifest?: Record<string, any> | null,
 *     sourceDir?: string | null,
 *     error?: string,
 *   },
 *   includeAddedOnError?: boolean,
 *   beforeLink?: (ctx: Record<string, any>) => void,
 *   linkPackagePath?: string,
 *   linkProfile?: (sourceDir: string, profileDir: string) => unknown,
 *   runtimeStaging?: RuntimeStagingConfig,
 *   stageRuntime?: (ctx: Record<string, any>) => { runtimeDir: string },
 *   stageRuntimeAsync?: (ctx: Record<string, any>) => Promise<{ runtimeDir: string }>,
 *   renderOverlay: (ctx: Record<string, any>) => string,
 *   formatDisabledResult?: (ctx: Record<string, any>) => Record<string, any>,
 *   formatResult?: (ctx: Record<string, any>) => Record<string, any>,
 * }} OverlayInstallerConfig
 */

/**
 * @typedef {{
 *   ok: boolean,
 *   added?: boolean,
 *   disabled?: boolean,
 *   userProvided?: boolean,
 *   sourceDir?: string | null,
 *   runtimeDir?: string,
 *   href?: string,
 *   overlayFile?: string,
 *   patchFile?: string,
 *   patchChanged?: boolean,
 *   peersHarnessRoot?: string | null,
 *   error?: string,
 * }} OverlayInstallResult
 */

/**
 * Resolve source directory from options and installer config.
 * @param {OverlayInstallerConfig} config
 * @param {Record<string, any>} options
 * @returns {string | null}
 */
function resolveSourceForOptions(config, options) {
  if (config.allowEmptySourceDir) {
    return options.sourceDir === undefined ? config.resolveSourceDir(options) : options.sourceDir;
  }
  return options.sourceDir || config.resolveSourceDir(options);
}

/**
 * Validate source directory according to installer config.
 * @param {OverlayInstallerConfig} config
 * @param {string | null} sourceDir
 * @param {Record<string, any>} options
 */
function runSourceValidation(config, sourceDir, options) {
  if (typeof config.validateSource === 'function') {
    return config.validateSource(sourceDir, options);
  }
  return validatePluginSource(/** @type {string} */ (sourceDir), config.validation);
}

/**
 * Async variant of {@link runSourceValidation}.
 * @param {OverlayInstallerConfig} config
 * @param {string | null} sourceDir
 * @param {Record<string, any>} options
 */
async function runSourceValidationAsync(config, sourceDir, options) {
  if (typeof config.validateSource === 'function') {
    return config.validateSource(sourceDir, options);
  }
  return validatePluginSourceAsync(/** @type {string} */ (sourceDir), config.validation);
}

/**
 * Prepare shared inputs, legacy migration, disabled early-exit, and validation
 * for both sync and async overlay installation.
 * @param {OverlayInstallerConfig} config
 * @param {Record<string, any>} options
 * @returns {{ done: true, result: OverlayInstallResult } | { done: false, ctx: Record<string, any> }}
 */
function prepareOverlayInstall(config, options) {
  const sourceDir = resolveSourceForOptions(config, options);
  const profileDir = options.profileDir || webProfileDir();
  const destDir = path.join(profileDir, 'desktop-plugins', config.overlayDirName || config.packageName);
  const overlayFile = path.join(destDir, config.overlayFilename);
  const patchFile = path.join(profileDir, 'cordis.patch.yml');
  const patchChanged = config.legacyBlock
    ? stripBlockFromFile(patchFile, config.legacyBlock.begin, config.legacyBlock.end)
    : false;

  const ctx = {
    options,
    sourceDir,
    profileDir,
    destDir,
    overlayFile,
    patchFile,
    patchChanged,
    manifest: /** @type {Record<string, any> | null} */ (null),
    existed: false,
    resolvedHarness: /** @type {string | null} */ (null),
    harnessReady: false,
    peersHarnessRoot: /** @type {string | null} */ (null),
    runtimeDir: /** @type {string | undefined} */ (undefined),
    overlayChanged: false,
  };

  if (typeof config.beforeValidate === 'function') {
    const early = config.beforeValidate(ctx);
    if (early) return { done: true, result: /** @type {OverlayInstallResult} */ (early) };
  }

  if (typeof config.isDisabled === 'function' && config.isDisabled(options)) {
    const overlayRemoved = removeOverlayFileSafe(profileDir, destDir, overlayFile, config.label || config.packageName);
    const disabledResult = typeof config.formatDisabledResult === 'function'
      ? config.formatDisabledResult({ ...ctx, overlayRemoved })
      : { ok: true, added: false, disabled: true, sourceDir };
    return { done: true, result: /** @type {OverlayInstallResult} */ (disabledResult) };
  }

  const check = runSourceValidation(config, sourceDir, options);
  if (!check.ok) {
    return {
      done: true,
      result: {
        ok: false,
        ...(config.includeAddedOnError !== false ? { added: false } : {}),
        sourceDir: check.sourceDir !== undefined ? check.sourceDir : sourceDir,
        error: check.error,
      },
    };
  }

  ctx.manifest = check.manifest || null;
  ctx.existed = fs.existsSync(overlayFile);
  if (config.runtimeStaging) {
    const harnessInfo = typeof config.runtimeStaging.resolveHarness === 'function'
      ? config.runtimeStaging.resolveHarness(options)
      : defaultResolveHarness(options);
    Object.assign(ctx, harnessInfo);
  }
  if (typeof config.beforeLink === 'function') {
    config.beforeLink(ctx);
  }
  return { done: false, ctx };
}

/**
 * Async variant of {@link prepareOverlayInstall} that serializes legacy
 * `cordis.patch.yml` migration via `withUserPatchLock` and validates sources
 * off the main thread via `validatePluginSourceAsync`.
 * @param {OverlayInstallerConfig} config
 * @param {Record<string, any>} options
 * @returns {Promise<{ done: true, result: OverlayInstallResult } | { done: false, ctx: Record<string, any> }>}
 */
async function prepareOverlayInstallAsync(config, options) {
  const sourceDir = resolveSourceForOptions(config, options);
  const profileDir = options.profileDir || webProfileDir();
  const destDir = path.join(profileDir, 'desktop-plugins', config.overlayDirName || config.packageName);
  const overlayFile = path.join(destDir, config.overlayFilename);
  const patchFile = path.join(profileDir, 'cordis.patch.yml');
  const { legacyBlock } = config;
  const patchChanged = legacyBlock
    ? await withUserPatchLock(
      profileDir,
      () => stripBlockFromFile(patchFile, legacyBlock.begin, legacyBlock.end),
    )
    : false;

  const ctx = {
    options,
    sourceDir,
    profileDir,
    destDir,
    overlayFile,
    patchFile,
    patchChanged,
    manifest: /** @type {Record<string, any> | null} */ (null),
    existed: false,
    resolvedHarness: /** @type {string | null} */ (null),
    harnessReady: false,
    peersHarnessRoot: /** @type {string | null} */ (null),
    runtimeDir: /** @type {string | undefined} */ (undefined),
    overlayChanged: false,
  };

  if (typeof config.beforeValidate === 'function') {
    const early = config.beforeValidate(ctx);
    if (early) return { done: true, result: /** @type {OverlayInstallResult} */ (early) };
  }

  if (typeof config.isDisabled === 'function' && config.isDisabled(options)) {
    const overlayRemoved = removeOverlayFileSafe(profileDir, destDir, overlayFile, config.label || config.packageName);
    const disabledResult = typeof config.formatDisabledResult === 'function'
      ? config.formatDisabledResult({ ...ctx, overlayRemoved })
      : { ok: true, added: false, disabled: true, sourceDir };
    return { done: true, result: /** @type {OverlayInstallResult} */ (disabledResult) };
  }

  const check = await runSourceValidationAsync(config, sourceDir, options);
  if (!check.ok) {
    return {
      done: true,
      result: {
        ok: false,
        ...(config.includeAddedOnError !== false ? { added: false } : {}),
        sourceDir: check.sourceDir !== undefined ? check.sourceDir : sourceDir,
        error: check.error,
      },
    };
  }

  ctx.manifest = check.manifest || null;
  ctx.existed = await fs.promises.access(overlayFile).then(() => true, () => false);
  if (config.runtimeStaging) {
    const harnessInfo = typeof config.runtimeStaging.resolveHarness === 'function'
      ? config.runtimeStaging.resolveHarness(options)
      : defaultResolveHarness(options);
    Object.assign(ctx, harnessInfo);
  }
  if (typeof config.beforeLink === 'function') {
    config.beforeLink(ctx);
  }
  return { done: false, ctx };
}

/**
 * Format the final success result from the installer context.
 * @param {OverlayInstallerConfig} config
 * @param {Record<string, any>} ctx
 * @returns {OverlayInstallResult}
 */
function finalizeResult(config, ctx) {
  if (typeof config.formatResult === 'function') {
    return /** @type {OverlayInstallResult} */ (config.formatResult(ctx));
  }
  return {
    ok: true,
    added: !ctx.existed,
    sourceDir: ctx.sourceDir,
    overlayFile: ctx.overlayFile,
  };
}

/**
 * Link profile `node_modules` when configured (for non-staged plugins).
 * @param {OverlayInstallerConfig} config
 * @param {Record<string, any>} ctx
 */
function linkProfileIfConfigured(config, ctx) {
  if (typeof config.linkProfile === 'function') {
    config.linkProfile(ctx.sourceDir, ctx.profileDir);
  } else if (config.linkPackagePath) {
    linkIntoProfileModules(ctx.sourceDir, ctx.profileDir, config.linkPackagePath);
  }
}

/**
 * Create a composable desktop plugin overlay installer exposing both
 * synchronous (`ensure`) and asynchronous (`ensureAsync`) entry points.
 * @param {OverlayInstallerConfig} config
 */
function createOverlayInstaller(config) {
  /**
   * @param {Record<string, any>} [options]
   * @returns {OverlayInstallResult}
   */
  function ensure(options = {}) {
    const prep = prepareOverlayInstall(config, options);
    if (prep.done) return prep.result;
    const { ctx } = prep;

    if (typeof config.stageRuntime === 'function') {
      ctx.runtimeDir = config.stageRuntime(ctx).runtimeDir;
    } else if (config.runtimeStaging) {
      ctx.runtimeDir = stageDesktopPluginRuntime(buildStagingParams(config.runtimeStaging, ctx)).runtimeDir;
    } else {
      linkProfileIfConfigured(config, ctx);
    }

    const overlayContents = config.renderOverlay(ctx);
    fs.mkdirSync(ctx.destDir, { recursive: true });
    ctx.overlayChanged = atomicWriteFileIfChangedSync(ctx.overlayFile, overlayContents, { encoding: 'utf8' });
    return finalizeResult(config, ctx);
  }

  /**
   * @param {Record<string, any>} [options]
   * @returns {Promise<OverlayInstallResult>}
   */
  async function ensureAsync(options = {}) {
    const prep = await prepareOverlayInstallAsync(config, options);
    if (prep.done) return prep.result;
    const { ctx } = prep;

    if (typeof config.stageRuntimeAsync === 'function') {
      ctx.runtimeDir = (await config.stageRuntimeAsync(ctx)).runtimeDir;
    } else if (config.runtimeStaging) {
      ctx.runtimeDir = (await stageDesktopPluginRuntimeAsync(buildStagingParams(config.runtimeStaging, ctx))).runtimeDir;
    } else {
      linkProfileIfConfigured(config, ctx);
    }

    const overlayContents = config.renderOverlay(ctx);
    await fs.promises.mkdir(ctx.destDir, { recursive: true });
    ctx.overlayChanged = await atomicWriteFileIfChanged(ctx.overlayFile, overlayContents, { encoding: 'utf8' });
    return finalizeResult(config, ctx);
  }

  return { ensure, ensureAsync };
}

module.exports = {
  resolveProjectSourceDir,
  resolveDefaultHarnessRoot,
  createAliasFilter,
  validatePluginSource,
  createOverlayInstaller,
};
