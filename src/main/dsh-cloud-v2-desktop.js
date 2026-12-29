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

const DSH_CLOUD_V2_PACKAGE = 'dsh-cloud-v2';
const DSH_CLOUD_V2_ENTRIES = ['package.json', 'lib', 'cordis.patch.yml', 'README.md'];
const DSH_CLOUD_V2_LINKED_ENTRIES = ['client'];
const DSH_CLOUD_V2_KEEP_ENTRIES = new Set([
  'runtime',
  'desktop-dsh-cloud-v2.patch.yml',
  STAGE_STAMP_FILENAME,
]);
const DSH_CLOUD_V2_INSERT_ID = 'dsh-cloud-v2';
const DSH_CLOUD_V2_ALIASES = [DSH_CLOUD_V2_PACKAGE, 'dshcloudv2'];
const DSH_CLOUD_V2_BEGIN = '# --- dshd-gui-dsh-cloud-v2 ---';
const DSH_CLOUD_V2_END = '# --- end dshd-gui-dsh-cloud-v2 ---';
const DSH_CLOUD_V2_OVERLAY_FILENAME = 'desktop-dsh-cloud-v2.patch.yml';

/** @param {string} destDir */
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
    if (!DSH_CLOUD_V2_KEEP_ENTRIES.has(name)) {
      removeLinkOrDir(path.join(destDir, name));
    }
  }
}

/** @param {Record<string, any>} ctx */
function cloudV2StagingParams(ctx) {
  return {
    packageName: DSH_CLOUD_V2_PACKAGE,
    sourceDir: ctx.sourceDir,
    profileDir: ctx.profileDir,
    harnessRoot: ctx.resolvedHarness,
    manifest: ctx.manifest,
    entries: DSH_CLOUD_V2_ENTRIES,
    linkedEntries: DSH_CLOUD_V2_LINKED_ENTRIES,
    label: 'CloudV2',
    linkPeers: ctx.harnessReady,
  };
}

const dshCloudV2Installer = createOverlayInstaller({
  packageName: DSH_CLOUD_V2_PACKAGE,
  overlayFilename: DSH_CLOUD_V2_OVERLAY_FILENAME,
  label: 'CloudV2',
  resolveSourceDir: () => resolveProjectSourceDir('vendor', DSH_CLOUD_V2_PACKAGE),
  legacyBlock: { begin: DSH_CLOUD_V2_BEGIN, end: DSH_CLOUD_V2_END },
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
    packageName: DSH_CLOUD_V2_PACKAGE,
    entries: DSH_CLOUD_V2_ENTRIES,
    linkedEntries: DSH_CLOUD_V2_LINKED_ENTRIES,
    label: 'CloudV2',
  },
  beforeLink: ({ destDir }) => removeLegacyDesktopArtifacts(destDir),
  stageRuntime: (ctx) => stageDesktopPluginRuntime(cloudV2StagingParams(ctx)),
  stageRuntimeAsync: (ctx) => stageDesktopPluginRuntimeAsync(cloudV2StagingParams(ctx)),
  renderOverlay: () => [
    '# Desktop-managed overlay passed to EVERY start (full and skip) via',
    '# --patch: only the built-in dsh-cloud-v2 insert, never the profile user layer.',
    '# Regenerated on every start; do not edit.',
    '- insert:',
    `    - id: ${DSH_CLOUD_V2_INSERT_ID}`,
    `      name: ${JSON.stringify(DSH_CLOUD_V2_PACKAGE)}`,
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
 * @param {{ sourceDir?: string, profileDir?: string, harnessRoot?: string, enabled?: boolean }} [options]
 */
function ensureDesktopDshCloudV2(options = {}) {
  return /** @type {any} */ (dshCloudV2Installer.ensure(options));
}

/**
 * @param {{ sourceDir?: string, profileDir?: string, harnessRoot?: string, enabled?: boolean }} [options]
 */
async function ensureDesktopDshCloudV2Async(options = {}) {
  return /** @type {any} */ (await dshCloudV2Installer.ensureAsync(options));
}

const withoutDshCloudV2Aliases = createAliasFilter(DSH_CLOUD_V2_ALIASES);

/**
 * Verify packaged `resources/vendor/dsh-cloud-v2` ships its client bundle
 * and resolves every peer inside `harnessDest`.
 * @param {{ resources: string, harnessDest: string }} opts
 */
function assertPackagedDshCloudV2({ resources, harnessDest }) {
  const packagedCloudV2 = path.join(resources, 'vendor', DSH_CLOUD_V2_PACKAGE);
  if (!fs.existsSync(path.join(packagedCloudV2, 'client', 'client.js'))) {
    throw new Error('packaged dsh-cloud-v2 is missing client/client.js');
  }
  resolveHarnessPeerDirectories(
    harnessDest,
    JSON.parse(fs.readFileSync(path.join(packagedCloudV2, 'package.json'), 'utf8')),
    { label: 'CloudV2' },
  );
}

module.exports = {
  DSH_CLOUD_V2_PACKAGE,
  DSH_CLOUD_V2_INSERT_ID,
  DSH_CLOUD_V2_BEGIN,
  DSH_CLOUD_V2_END,
  DSH_CLOUD_V2_ALIASES,
  DSH_CLOUD_V2_OVERLAY_FILENAME,
  withoutDshCloudV2Aliases,
  ensureDesktopDshCloudV2,
  ensureDesktopDshCloudV2Async,
  assertPackagedDshCloudV2,
};
