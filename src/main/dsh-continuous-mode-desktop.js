'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { pathToFileURL } = require('node:url');
const {
  resolveHarnessPeerDirectories,
  stageDesktopPluginRuntime,
  stageDesktopPluginRuntimeAsync,
} = require('./desktop-plugin-runtime');
const { removeLinkOrDir } = require('./desktop-plugin-link');
const { STAGE_STAMP_FILENAME } = require('./desktop-plugin-stamp');
const {
  createAliasFilter,
  createOverlayInstaller,
  resolveProjectSourceDir,
} = require('./desktop-plugin-installer');

const CONTINUOUS_MODE_PACKAGE = 'dsh-continuous-mode';
const CONTINUOUS_MODE_INSERT_ID = 'dsh-continuous-mode';
const CONTINUOUS_MODE_ENTRIES = ['package.json', 'index.js', 'client.js', 'lib', 'cordis.patch.yml'];
const CONTINUOUS_MODE_KEEP_ENTRIES = new Set([
  'runtime',
  'dsh-shared',
  'desktop-dsh-continuous-mode.patch.yml',
  STAGE_STAMP_FILENAME,
]);
const CONTINUOUS_MODE_ALIASES = [CONTINUOUS_MODE_PACKAGE, 'continuous-mode'];
const CONTINUOUS_MODE_BEGIN = '# --- dshd-gui-dsh-continuous-mode ---';
const CONTINUOUS_MODE_END = '# --- end dshd-gui-dsh-continuous-mode ---';
const CONTINUOUS_MODE_OVERLAY_FILENAME = 'desktop-dsh-continuous-mode.patch.yml';

/**
 * Remove stale top-level files left by legacy copies while keeping the
 * profile-staged `runtime/`, stamp, and overlay file.
 * @param {string} destDir
 */
function removeLegacyDesktopArtifacts(destDir) {
  let info;
  try {
    info = fs.lstatSync(destDir);
  } catch (error) {
    if (/** @type {NodeJS.ErrnoException} */ (error)?.code === 'ENOENT') return;
    throw error;
  }
  if (info.isSymbolicLink()) {
    fs.unlinkSync(destDir);
    return;
  }
  if (!info.isDirectory()) return;
  for (const name of fs.readdirSync(destDir)) {
    if (!CONTINUOUS_MODE_KEEP_ENTRIES.has(name)) {
      removeLinkOrDir(path.join(destDir, name));
    }
  }
}

/** @param {Record<string, any>} ctx */
function continuousModeStagingParams(ctx) {
  return {
    packageName: CONTINUOUS_MODE_PACKAGE,
    sourceDir: ctx.sourceDir,
    profileDir: ctx.profileDir,
    harnessRoot: ctx.resolvedHarness,
    manifest: ctx.manifest,
    entries: CONTINUOUS_MODE_ENTRIES,
    label: 'ContinuousMode',
    linkPeers: ctx.harnessReady,
  };
}

const continuousModeInstaller = createOverlayInstaller({
  packageName: CONTINUOUS_MODE_PACKAGE,
  overlayFilename: CONTINUOUS_MODE_OVERLAY_FILENAME,
  label: 'ContinuousMode',
  resolveSourceDir: () => resolveProjectSourceDir('vendor', CONTINUOUS_MODE_PACKAGE),
  legacyBlock: { begin: CONTINUOUS_MODE_BEGIN, end: CONTINUOUS_MODE_END },
  isDisabled: (options) => options.enabled === false,
  formatDisabledResult: ({ sourceDir, patchFile, patchChanged }) => ({
    ok: true,
    added: false,
    disabled: true,
    sourceDir,
    patchFile,
    patchChanged,
  }),
  runtimeStaging: {
    packageName: CONTINUOUS_MODE_PACKAGE,
    entries: CONTINUOUS_MODE_ENTRIES,
    label: 'ContinuousMode',
  },
  beforeLink: ({ destDir }) => removeLegacyDesktopArtifacts(destDir),
  stageRuntime: (ctx) => stageDesktopPluginRuntime(continuousModeStagingParams(ctx)),
  stageRuntimeAsync: (ctx) => stageDesktopPluginRuntimeAsync(continuousModeStagingParams(ctx)),
  renderOverlay: () => [
    '# Desktop-managed overlay passed to EVERY start (full and skip) via',
    '# --patch: only the built-in dsh-continuous-mode insert, never the profile user layer.',
    '# Regenerated on every start; do not edit.',
    '- insert:',
    `    - id: ${CONTINUOUS_MODE_INSERT_ID}`,
    `      name: ${JSON.stringify(CONTINUOUS_MODE_PACKAGE)}`,
    '',
  ].join('\n'),
  formatResult: ({ existed, sourceDir, runtimeDir, patchFile, overlayFile, patchChanged, peersHarnessRoot }) => ({
    ok: true,
    added: !existed,
    sourceDir,
    runtimeDir,
    href: pathToFileURL(runtimeDir).href,
    patchFile,
    overlayFile,
    patchChanged,
    peersHarnessRoot,
  }),
});

/**
 * Wire first-party `dsh-continuous-mode` from vendor (or packaged resources):
 * stage a profile-owned runtime copy with linked Harness peers (including
 * `@deepseek-ai/schemastery`), a profile `node_modules/dsh-continuous-mode`
 * junction pointing to that runtime, and a desktop-owned `--patch` overlay.
 *
 * @param {{ sourceDir?: string, profileDir?: string, harnessRoot?: string, enabled?: boolean }} [options]
 * @returns {{
 *   ok: boolean,
 *   added?: boolean,
 *   disabled?: boolean,
 *   sourceDir?: string|null,
 *   runtimeDir?: string,
 *   href?: string,
 *   patchFile?: string,
 *   overlayFile?: string,
 *   patchChanged?: boolean,
 *   peersHarnessRoot?: string|null,
 *   error?: string,
 * }}
 */
function ensureDesktopContinuousMode(options = {}) {
  return /** @type {any} */ (continuousModeInstaller.ensure(options));
}

/**
 * Async variant of {@link ensureDesktopContinuousMode} for startup Phase B.
 * @param {{ sourceDir?: string, profileDir?: string, harnessRoot?: string, enabled?: boolean }} [options]
 */
async function ensureDesktopContinuousModeAsync(options = {}) {
  return /** @type {any} */ (await continuousModeInstaller.ensureAsync(options));
}

const withoutContinuousModeAliases = createAliasFilter(CONTINUOUS_MODE_ALIASES);

/**
 * Whether recorded startup failure evidence names `dsh-continuous-mode`.
 * @param {unknown} text
 * @returns {boolean}
 */
function continuousModeImplicated(text) {
  const { extractSuspectNames } = require('./plugin-forensics');
  return extractSuspectNames(String(text || ''))
    .some((name) => CONTINUOUS_MODE_ALIASES.includes(name) || name.split(/[\\/]+/).includes(CONTINUOUS_MODE_PACKAGE));
}

/**
 * Verify packaged `resources/vendor/dsh-continuous-mode` ships its server &
 * client entries and resolves every peer inside `harnessDest`.
 * @param {{ resources: string, harnessDest: string }} opts
 */
function assertPackagedContinuousMode({ resources, harnessDest }) {
  const packagedDir = path.join(resources, 'vendor', CONTINUOUS_MODE_PACKAGE);
  for (const rel of ['package.json', 'index.js', 'client.js', 'cordis.patch.yml']) {
    if (!fs.existsSync(path.join(packagedDir, rel))) {
      throw new Error(`packaged ${CONTINUOUS_MODE_PACKAGE} is missing ${rel}`);
    }
  }
  resolveHarnessPeerDirectories(
    harnessDest,
    JSON.parse(fs.readFileSync(path.join(packagedDir, 'package.json'), 'utf8')),
    { label: 'ContinuousMode' },
  );
}

module.exports = {
  CONTINUOUS_MODE_PACKAGE,
  CONTINUOUS_MODE_INSERT_ID,
  CONTINUOUS_MODE_BEGIN,
  CONTINUOUS_MODE_END,
  CONTINUOUS_MODE_ALIASES,
  CONTINUOUS_MODE_OVERLAY_FILENAME,
  withoutContinuousModeAliases,
  continuousModeImplicated,
  ensureDesktopContinuousMode,
  ensureDesktopContinuousModeAsync,
  assertPackagedContinuousMode,
};
