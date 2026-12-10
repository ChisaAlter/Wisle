'use strict';

const path = require('path');
const { pathToFileURL } = require('url');
const { removeLinkOrDir, linkIntoProfileModules } = require('./desktop-plugin-link');
const {
  createAliasFilter,
  createOverlayInstaller,
  resolveProjectSourceDir,
} = require('./desktop-plugin-installer');

/** npm package name (also used for market/forensics aliases). */
const DSH_IM_PACKAGE = '@xmanrui/dsh-im';
/** Scoped path under profile node_modules / legacy desktop-plugins. */
const DSH_IM_DIR = path.join('@xmanrui', 'dsh-im');
/** Legacy managed-block markers earlier desktop versions wrote into the
 * user-owned cordis.patch.yml; ensure only strips them (migration). */
const DSH_IM_BEGIN = '# --- dshd-gui-dsh-im ---';
const DSH_IM_END = '# --- end dshd-gui-dsh-im ---';
/** Forensics / market / DROPPED aliases (dsh-im is desktop built-in: the
 * aliases are stripped from the disable list, never honored). */
const DSH_IM_ALIASES = [DSH_IM_PACKAGE, 'dsh-im', 'xmanrui-dsh-im'];
/** Loader insert id used by both the legacy managed block and the overlay. */
const DSH_IM_INSERT_ID = 'xmanrui-dsh-im';
const DSH_IM_OVERLAY_FILENAME = 'desktop-dsh-im.patch.yml';

/**
 * Remove a prior soft-preset copy under desktop-plugins so Loader cannot
 * prefer a stale incomplete tree over vendor/dsh-im.
 * @param {string} profileDir
 */
function removeLegacyDesktopCopy(profileDir) {
  removeLinkOrDir(path.join(profileDir, 'desktop-plugins', DSH_IM_DIR));
}

const dshImInstaller = createOverlayInstaller({
  packageName: DSH_IM_PACKAGE,
  overlayDirName: 'dsh-im',
  overlayFilename: DSH_IM_OVERLAY_FILENAME,
  label: 'dsh-im',
  resolveSourceDir: () => resolveProjectSourceDir('vendor', 'dsh-im'),
  legacyBlock: { begin: DSH_IM_BEGIN, end: DSH_IM_END },
  isDisabled: (options) => options.enabled === false,
  formatDisabledResult: ({ sourceDir, patchChanged }) => ({
    ok: true,
    added: false,
    disabled: true,
    sourceDir,
    patchChanged,
  }),
  validation: {
    formatMissingError: ({ missingEntries, missingDeps }) => (
      missingDeps.length
        ? `missing-source:node_modules:${[...missingDeps, ...missingEntries].join(',')}`
        : `missing-source:${missingEntries.join(',')}`
    ),
  },
  beforeLink: ({ profileDir }) => removeLegacyDesktopCopy(profileDir),
  linkProfile: (sourceDir, profileDir) => linkIntoProfileModules(sourceDir, profileDir, DSH_IM_DIR),
  renderOverlay: () => [
    '# Desktop-managed overlay passed to EVERY start (full and skip) via',
    '# --patch: only the built-in dsh-im insert, never the profile user layer.',
    '# Regenerated on every start; do not edit.',
    '- insert:',
    `    - id: ${DSH_IM_INSERT_ID}`,
    `      name: ${JSON.stringify(DSH_IM_PACKAGE)}`,
    '',
  ].join('\n'),
  formatResult: ({ existed, sourceDir, patchFile, overlayFile, patchChanged }) => ({
    ok: true,
    added: !existed,
    sourceDir,
    href: pathToFileURL(sourceDir).href,
    patchFile,
    overlayFile,
    patchChanged,
  }),
});

/**
 * Wire first-party `@xmanrui/dsh-im` from vendor (or packaged resources):
 * a desktop-owned `--patch` overlay (`desktop-plugins/dsh-im/
 * desktop-dsh-im.patch.yml`) carries the package-name insert, and a profile
 * node_modules junction to vendor makes the name resolvable. The overlay
 * rides starts while enabled, except recovery implicating dsh-im — this is built-in Remote
 * channels, not a user plugin, so the disable list never applies (config
 * normalization strips the aliases). The profile's `cordis.patch.yml` is
 * user-owned: this function only strips the managed block earlier desktop
 * versions wrote there and never writes one back; the strip and the overlay
 * write happen in the same call before every spawn so no start can compose
 * both copies (the CLI's `insert` does not dedupe by id).
 *
 * `options.enabled === false` skips the mount entirely (the built-in
 * 内置功能 toggle or a recovery start whose recorded failure names dsh-im):
 * the overlay file is removed so a stale copy cannot compose, no junction
 * is created, and vendor source checks do not run. Previously created
 * profile state — the node_modules junction and dsh-im's own data — is
 * left untouched; disabling never deletes user data.
 *
 * @param {{ sourceDir?: string, profileDir?: string, enabled?: boolean }} [options]
 * @returns {{
 *   ok: boolean,
 *   added?: boolean,
 *   disabled?: boolean,
 *   sourceDir?: string|null,
 *   href?: string,
 *   patchFile?: string,
 *   overlayFile?: string,
 *   patchChanged?: boolean,
 *   error?: string,
 * }}
 */
function ensureDesktopDshIm(options = {}) {
  return /** @type {any} */ (dshImInstaller.ensure(options));
}

/**
 * @deprecated Use ensureDesktopDshIm — kept as alias for harness wiring.
 * @param {Parameters<typeof ensureDesktopDshIm>[0]} options
 */
function ensureDshImPlugin(options) {
  return ensureDesktopDshIm(options);
}

const withoutDshImAliases = createAliasFilter(DSH_IM_ALIASES);

/**
 * Whether recorded failure evidence — a recovery start's reason plus kernel
 * log tail — names dsh-im. This is the signal that lets a skip-user-plugins
 * start drop the built-in mount; without it the recovery path can never
 * exclude a broken dsh-im. A suspect matches by alias (`@xmanrui/dsh-im`,
 * `dsh-im`, `xmanrui-dsh-im`) or by carrying a `dsh-im` path segment
 * (overlay and vendor paths do).
 * @param {unknown} text
 * @returns {boolean}
 */
function dshImImplicated(text) {
  // Share the structured failure parser used by the launcher diagnostics.
  const { extractSuspectNames } = require('./plugin-forensics');
  return extractSuspectNames(String(text || ''))
    .some((name) => DSH_IM_ALIASES.includes(name) || name.split(/[\\/]+/).includes('dsh-im'));
}

// dsh-im follows its feature switch; recovery skips it only when this
// startup's saved evidence names it. Full retry restores normal mounting.
/**
 * @param {import('./harness-controller').HarnessController} controller
 * @param {{dshImEnabled?: boolean}} startConfig
 * @param {boolean} skipUserPlugins
 * @param {() => void} checkCurrent
 * @param {string[]} patchFiles
 */
async function prepareDshImForStart(controller, startConfig, skipUserPlugins, checkCurrent, patchFiles) {
  const imEnabledByConfig = startConfig.dshImEnabled !== false;
  const imRecoverySkip = skipUserPlugins && imEnabledByConfig && dshImImplicated(
    [controller.pluginRecovery?.reason, ...(controller.pluginRecovery?.logTail || [])].join('\n'));
  const im = await controller.prepareOptionalBuiltin('消息渠道（dsh-im）', () => controller.ensureDshImPlugin({
    enabled: imEnabledByConfig && !imRecoverySkip,
  }), checkCurrent);
  if (im?.overlayFile) {
    patchFiles.push(im.overlayFile);
  }
  if (imRecoverySkip) {
    // Same 启动诊断 entry as a broken built-in so the skip is visible.
    controller.skipBuiltin('消息渠道（dsh-im）', '启动失败证据指向 dsh-im');
  } else if (im && im.ok && im.disabled) {
    controller.dsh.log('桌面内置 dsh-im 已按设置关闭', 'app');
  } else if (im && im.ok) {
    controller.dsh.log(im.added ? '已接入桌面内置 dsh-im（消息渠道）' : '桌面内置 dsh-im 已就绪', 'app');
  }
}

module.exports = {
  prepareDshImForStart,
  DSH_IM_PACKAGE,
  DSH_IM_BEGIN,
  DSH_IM_END,
  DSH_IM_ALIASES,
  DSH_IM_INSERT_ID,
  DSH_IM_OVERLAY_FILENAME,
  withoutDshImAliases,
  dshImImplicated,
  ensureDesktopDshIm,
  ensureDshImPlugin,
};
