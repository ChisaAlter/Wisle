'use strict';

const fs = require('fs');
const path = require('path');
const { pathToFileURL } = require('url');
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

/** npm package name (also the profile node_modules junction name). */
const DSH_WHALE_PACKAGE = 'dsh-whale';
const DSH_WHALE_ENTRIES = ['package.json', 'lib', 'src/shared', 'cordis.patch.yml', 'README.md'];
const DSH_WHALE_LINKED_ENTRIES = ['client', 'assets', 'presets', 'stickers'];
const DSH_WHALE_KEEP_ENTRIES = new Set(['runtime', 'dsh-shared', 'desktop-dsh-whale.patch.yml', STAGE_STAMP_FILENAME]);
/** Loader insert id — matches the plugin's own cordis.patch.yml so a
 * surviving stale managed block next to the overlay is caught as a
 * double-mount by the same id. */
const DSH_WHALE_INSERT_ID = 'dsh-whale';
/** Forensics / disable-list aliases (dsh-whale is desktop built-in: the
 * aliases are stripped from the disable list, never honored). */
const DSH_WHALE_ALIASES = [DSH_WHALE_PACKAGE, 'dshwhale'];
/** Legacy managed-block markers, in case a desktop build ever upserts one. */
const DSH_WHALE_BEGIN = '# --- dshd-gui-dsh-whale ---';
const DSH_WHALE_END = '# --- end dshd-gui-dsh-whale ---';
const DSH_WHALE_OVERLAY_FILENAME = 'desktop-dsh-whale.patch.yml';

/**
 * Remove stale top-level files left by legacy desktop-plugins copies while
 * keeping the profile-staged `runtime/`, `dsh-shared/` link, and overlay file.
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
    if (!DSH_WHALE_KEEP_ENTRIES.has(name)) {
      removeLinkOrDir(path.join(destDir, name));
    }
  }
}

/**
 * @param {string} harnessRoot
 * @param {{ peerDependencies?: Record<string, string> }} manifest
 */
function whalePeerDirectories(harnessRoot, manifest) {
  return resolveHarnessPeerDirectories(harnessRoot, manifest, { label: 'Whale' });
}

/** @param {Record<string, any>} ctx */
function whaleStagingParams(ctx) {
  return {
    packageName: DSH_WHALE_PACKAGE,
    sourceDir: ctx.sourceDir,
    profileDir: ctx.profileDir,
    harnessRoot: ctx.resolvedHarness,
    manifest: ctx.manifest,
    entries: DSH_WHALE_ENTRIES,
    linkedEntries: DSH_WHALE_LINKED_ENTRIES,
    label: 'Whale',
    linkPeers: ctx.harnessReady,
  };
}

const dshWhaleInstaller = createOverlayInstaller({
  packageName: DSH_WHALE_PACKAGE,
  overlayFilename: DSH_WHALE_OVERLAY_FILENAME,
  label: 'Whale',
  resolveSourceDir: () => resolveProjectSourceDir('vendor', DSH_WHALE_PACKAGE),
  legacyBlock: { begin: DSH_WHALE_BEGIN, end: DSH_WHALE_END },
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
    packageName: DSH_WHALE_PACKAGE,
    entries: DSH_WHALE_ENTRIES,
    linkedEntries: DSH_WHALE_LINKED_ENTRIES,
    label: 'Whale',
  },
  beforeLink: ({ destDir }) => removeLegacyDesktopArtifacts(destDir),
  stageRuntime: (ctx) => stageDesktopPluginRuntime(whaleStagingParams(ctx)),
  stageRuntimeAsync: (ctx) => stageDesktopPluginRuntimeAsync(whaleStagingParams(ctx)),
  renderOverlay: () => [
    '# Desktop-managed overlay passed to EVERY start (full and skip) via',
    '# --patch: only the built-in dsh-whale insert, never the profile user layer.',
    '# Regenerated on every start; do not edit.',
    '- insert:',
    `    - id: ${DSH_WHALE_INSERT_ID}`,
    `      name: ${JSON.stringify(DSH_WHALE_PACKAGE)}`,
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
 * Wire first-party `dsh-whale` from vendor (or packaged resources): stage a
 * profile-owned runtime copy with linked Harness peers + sibling `dsh-shared`,
 * a profile `node_modules/dsh-whale` junction pointing to that runtime, and a
 * desktop-owned `--patch` overlay (`desktop-plugins/dsh-whale/
 * desktop-dsh-whale.patch.yml`) carrying the package-name insert.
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
function ensureDesktopDshWhale(options = {}) {
  return /** @type {any} */ (dshWhaleInstaller.ensure(options));
}

/**
 * Async variant of {@link ensureDesktopDshWhale} that stages the runtime files
 * off the Electron main thread during startup.
 * @param {{ sourceDir?: string, profileDir?: string, harnessRoot?: string, enabled?: boolean }} [options]
 */
async function ensureDesktopDshWhaleAsync(options = {}) {
  return /** @type {any} */ (await dshWhaleInstaller.ensureAsync(options));
}

const withoutDshWhaleAliases = createAliasFilter(DSH_WHALE_ALIASES);

/**
 * Verify packaged `resources/vendor/dsh-whale` ships its client bundle, assets
 * (when present in source), and resolves every peer inside `harnessDest`.
 * @param {{ resources: string, projectDir: string, harnessDest: string }} opts
 */
function assertPackagedDshWhale({ resources, projectDir, harnessDest }) {
  const packagedWhale = path.join(resources, 'vendor', DSH_WHALE_PACKAGE);
  if (!fs.existsSync(path.join(packagedWhale, 'client', 'client.js'))) {
    throw new Error('packaged dsh-whale is missing client/client.js');
  }
  if (fs.existsSync(path.join(projectDir, 'vendor', DSH_WHALE_PACKAGE, 'assets'))
    && !fs.existsSync(path.join(packagedWhale, 'assets'))) {
    throw new Error('packaged dsh-whale is missing assets/');
  }
  resolveHarnessPeerDirectories(
    harnessDest,
    JSON.parse(fs.readFileSync(path.join(packagedWhale, 'package.json'), 'utf8')),
    { label: 'Whale' },
  );
}

module.exports = {
  DSH_WHALE_PACKAGE,
  DSH_WHALE_INSERT_ID,
  DSH_WHALE_BEGIN,
  DSH_WHALE_END,
  DSH_WHALE_ALIASES,
  DSH_WHALE_OVERLAY_FILENAME,
  whalePeerDirectories,
  withoutDshWhaleAliases,
  ensureDesktopDshWhale,
  ensureDesktopDshWhaleAsync,
  assertPackagedDshWhale,
};
