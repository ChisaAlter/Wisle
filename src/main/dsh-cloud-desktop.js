'use strict';

/**
 * Desktop built-in Wisle Cloud (`dsh-cloud`) plugin assembler.
 *
 * Stages `vendor/dsh-cloud` via `stageDesktopPluginRuntime` /
 * `stageDesktopPluginRuntimeAsync` (never calling `fs.symlinkSync` directly)
 * and emits `desktop-plugins/dsh-cloud/desktop-dsh-cloud.patch.yml` mounted via
 * `--patch`, leaving user `cordis.patch.yml` untouched.
 */

const fs = require('node:fs');
const path = require('node:path');
const {
  stageDesktopPluginRuntime,
  stageDesktopPluginRuntimeAsync,
} = require('./desktop-plugin-runtime');
const {
  createAliasFilter,
  createOverlayInstaller,
  resolveDefaultHarnessRoot,
  resolveProjectSourceDir,
} = require('./desktop-plugin-installer');

const DSH_CLOUD_PACKAGE = 'dsh-cloud';
const DSH_CLOUD_INSERT_ID = 'dsh-cloud';
const DSH_CLOUD_OVERLAY_FILENAME = 'desktop-dsh-cloud.patch.yml';
const DSH_CLOUD_BEGIN = '# BEGIN WHISLE DSH_CLOUD';
const DSH_CLOUD_END = '# END WHISLE DSH_CLOUD';
const DSH_CLOUD_ENTRIES = ['package.json', 'cordis.patch.yml', 'lib'];
const DSH_CLOUD_LINKED_ENTRIES = ['client'];

/**
 * @typedef {object} EnsureDshCloudOptions
 * @property {string} [sourceDir]
 * @property {string} [profileDir]
 * @property {string} [harnessRoot]
 * @property {boolean} [enabled]
 * @property {boolean} [skipUserPlugins]
 * @property {string[]} [disabledPlugins]
 */

/**
 * @typedef {object} EnsureDshCloudResult
 * @property {boolean} ok
 * @property {boolean} [added]
 * @property {boolean} [disabled]
 * @property {string} [sourceDir]
 * @property {string} [runtimeDir]
 * @property {string} [overlayFile]
 * @property {string} [patchFile]
 * @property {boolean} [patchChanged]
 * @property {string} [error]
 */

/** @param {Record<string, any>} ctx */
function cloudStagingParams(ctx) {
  return {
    packageName: DSH_CLOUD_PACKAGE,
    sourceDir: ctx.sourceDir,
    profileDir: ctx.profileDir,
    harnessRoot: ctx.resolvedHarness,
    manifest: ctx.manifest,
    entries: DSH_CLOUD_ENTRIES,
    linkedEntries: DSH_CLOUD_LINKED_ENTRIES,
    label: 'Cloud',
    linkPeers: ctx.harnessReady,
  };
}

const dshCloudInstaller = createOverlayInstaller({
  packageName: DSH_CLOUD_PACKAGE,
  overlayFilename: DSH_CLOUD_OVERLAY_FILENAME,
  label: 'Cloud',
  resolveSourceDir: () => resolveProjectSourceDir('vendor', DSH_CLOUD_PACKAGE),
  legacyBlock: { begin: DSH_CLOUD_BEGIN, end: DSH_CLOUD_END },
  isDisabled: (options) => (
    options.enabled === false
    || (Array.isArray(options.disabledPlugins) && options.disabledPlugins.includes(DSH_CLOUD_PACKAGE))
  ),
  formatDisabledResult: ({ sourceDir, overlayFile, overlayRemoved }) => ({
    ok: true,
    added: false,
    disabled: true,
    sourceDir,
    patchFile: overlayFile,
    patchChanged: overlayRemoved,
  }),
  validation: {
    requiredFiles: ['cordis.patch.yml', 'client/client.js'],
    expectedName: DSH_CLOUD_PACKAGE,
    includeParseErrorDetail: true,
  },
  includeAddedOnError: false,
  runtimeStaging: {
    packageName: DSH_CLOUD_PACKAGE,
    entries: DSH_CLOUD_ENTRIES,
    linkedEntries: DSH_CLOUD_LINKED_ENTRIES,
    label: 'Cloud',
    resolveHarness: (options) => {
      const harnessRoot = options.harnessRoot || resolveDefaultHarnessRoot();
      const resolvedHarness = fs.existsSync(harnessRoot) ? harnessRoot : resolveDefaultHarnessRoot();
      const harnessReady = fs.existsSync(path.join(resolvedHarness, 'node_modules'));
      return { resolvedHarness, harnessReady, peersHarnessRoot: null };
    },
  },
  stageRuntime: (ctx) => stageDesktopPluginRuntime(cloudStagingParams(ctx)),
  stageRuntimeAsync: (ctx) => stageDesktopPluginRuntimeAsync(cloudStagingParams(ctx)),
  renderOverlay: () => [
    '# Desktop-owned Wisle Cloud plugin, mounted via --patch.',
    '# User cordis.patch.yml never stores this entry.',
    '- insert:',
    `    - id: ${DSH_CLOUD_INSERT_ID}`,
    `      name: ${JSON.stringify(DSH_CLOUD_PACKAGE)}`,
    '',
  ].join('\n'),
  formatResult: ({ existed, sourceDir, runtimeDir, overlayFile, overlayChanged }) => ({
    ok: true,
    added: !existed,
    sourceDir,
    runtimeDir,
    overlayFile,
    patchFile: overlayFile,
    patchChanged: overlayChanged,
  }),
});

/**
 * Strip `dsh-cloud` from a disabled-bundle list so built-in desktop cloud stays recoverable.
 */
const withoutDshCloudAliases = createAliasFilter([DSH_CLOUD_PACKAGE]);

/**
 * Synchronously stage `vendor/dsh-cloud` and write its desktop `--patch` overlay.
 * @param {EnsureDshCloudOptions} [options]
 * @returns {EnsureDshCloudResult}
 */
function ensureDesktopDshCloud(options = {}) {
  return /** @type {EnsureDshCloudResult} */ (dshCloudInstaller.ensure(options));
}

/**
 * Asynchronously stage `vendor/dsh-cloud` and write its desktop `--patch` overlay.
 * @param {EnsureDshCloudOptions} [options]
 * @returns {Promise<EnsureDshCloudResult>}
 */
async function ensureDesktopDshCloudAsync(options = {}) {
  return /** @type {EnsureDshCloudResult} */ (await dshCloudInstaller.ensureAsync(options));
}

/**
 * Resolve optional `ensureDshCloudPlugin` hook outside `HarnessController` constructor
 * so constructor cyclomatic complexity stays unchanged.
 * @param {{ ensureDshCloudPlugin?: (opts?: EnsureDshCloudOptions) => Promise<EnsureDshCloudResult> }} [options]
 * @returns {(opts?: EnsureDshCloudOptions) => Promise<EnsureDshCloudResult>}
 */
function resolveDshCloudEnsure(options) {
  return options?.ensureDshCloudPlugin || (async () => ({ ok: true, added: false }));
}

/**
 * Prepare desktop built-in `dsh-cloud` during `HarnessController.performStartOnce`
 * on both full and `--skip-user-plugins` starts, appending its `--patch` overlay.
 * @param {any} controller
 * @param {{ disabledPlugins?: string[] }} startConfig
 * @param {boolean} skipUserPlugins
 * @param {() => void} checkCurrent
 * @param {string[]} patchFiles
 */
async function prepareDshCloudForStart(controller, startConfig, skipUserPlugins, checkCurrent, patchFiles) {
  const cloud = await controller.prepareOptionalBuiltin(
    '云端工作台（dsh-cloud）',
    () => controller.ensureDshCloudPlugin({
      skipUserPlugins,
      disabledPlugins: startConfig.disabledPlugins,
    }),
    checkCurrent,
  );
  if (cloud?.overlayFile) {
    patchFiles.push(cloud.overlayFile);
  }
  return cloud;
}

module.exports = {
  DSH_CLOUD_PACKAGE,
  DSH_CLOUD_INSERT_ID,
  DSH_CLOUD_OVERLAY_FILENAME,
  DSH_CLOUD_BEGIN,
  DSH_CLOUD_END,
  ensureDesktopDshCloud,
  ensureDesktopDshCloudAsync,
  prepareDshCloudForStart,
  resolveDshCloudEnsure,
  withoutDshCloudAliases,
};
