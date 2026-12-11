'use strict';

const fs = require('fs');
const path = require('path');
const { pathToFileURL } = require('url');
const { removeLinkOrDir, linkIntoProfileModules } = require('./desktop-plugin-link');
const {
  createAliasFilter,
  createOverlayInstaller,
  resolveProjectSourceDir,
} = require('./desktop-plugin-installer');

/** npm package name (also the profile node_modules junction name). */
const DSH_REMOTE_PACKAGE = 'dsh-remote';
/** Loader insert id — matches the plugin's own cordis.patch.yml, so a
 * surviving stale managed row next to the overlay is caught as a
 * double-mount by the same id. */
const DSH_REMOTE_INSERT_ID = 'dsh-remote';
/** Forensics / disable-list aliases (dsh-remote is desktop built-in: the
 * aliases are stripped from the disable list, never honored). The package
 * name and insert id coincide upstream, so the list dedupes. */
const DSH_REMOTE_ALIASES = [...new Set([DSH_REMOTE_PACKAGE, DSH_REMOTE_INSERT_ID])];
const DSH_REMOTE_OVERLAY_FILENAME = 'desktop-dsh-remote.patch.yml';
/** Managed-block markers reserved for forward compatibility: no desktop
 * version ever wrote this block into the user-owned cordis.patch.yml, but
 * stripping it keeps the same contract as the other built-ins if one ever
 * appears (e.g. via a hand-edited copy of an old overlay). */
const DSH_REMOTE_BEGIN = '# --- dshd-gui-dsh-remote ---';
const DSH_REMOTE_END = '# --- end dshd-gui-dsh-remote ---';

/**
 * Remove any stale copy under desktop-plugins so Loader cannot prefer an
 * old tree over vendor/dsh-remote, while retaining the current overlay file
 * so unchanged warm starts can skip rewriting and fsyncing it.
 * @param {string} profileDir
 */
function removeStaleDesktopCopy(profileDir) {
  const destDir = path.join(profileDir, 'desktop-plugins', DSH_REMOTE_PACKAGE);
  let info;
  try {
    info = fs.lstatSync(destDir);
  } catch (error) {
    if (/** @type {NodeJS.ErrnoException} */ (error)?.code === 'ENOENT') return;
    throw error;
  }
  if (info.isSymbolicLink() || !info.isDirectory()) {
    removeLinkOrDir(destDir);
    return;
  }
  for (const name of fs.readdirSync(destDir)) {
    if (name !== DSH_REMOTE_OVERLAY_FILENAME) {
      removeLinkOrDir(path.join(destDir, name));
    }
  }
}

const dshRemoteInstaller = createOverlayInstaller({
  packageName: DSH_REMOTE_PACKAGE,
  overlayFilename: DSH_REMOTE_OVERLAY_FILENAME,
  label: 'dsh-remote',
  resolveSourceDir: () => resolveProjectSourceDir('vendor', DSH_REMOTE_PACKAGE),
  legacyBlock: { begin: DSH_REMOTE_BEGIN, end: DSH_REMOTE_END },
  isDisabled: (options) => options.enabled === false,
  formatDisabledResult: ({ sourceDir, patchFile, patchChanged }) => ({
    ok: true,
    added: false,
    disabled: true,
    sourceDir,
    patchFile,
    patchChanged,
  }),
  beforeLink: ({ profileDir }) => removeStaleDesktopCopy(profileDir),
  linkProfile: (sourceDir, profileDir) => linkIntoProfileModules(sourceDir, profileDir, DSH_REMOTE_PACKAGE),
  renderOverlay: () => [
    '# Desktop-managed overlay passed to EVERY start (full and skip) via',
    '# --patch: only the built-in dsh-remote insert, never the profile user layer.',
    '# Regenerated on every start; do not edit.',
    '- insert:',
    `    - id: ${DSH_REMOTE_INSERT_ID}`,
    `      name: ${JSON.stringify(DSH_REMOTE_PACKAGE)}`,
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
 * Wire first-party `dsh-remote` from vendor (or packaged resources): a
 * desktop-owned `--patch` overlay (`desktop-plugins/dsh-remote/
 * desktop-dsh-remote.patch.yml`) carries the package-name insert, and a
 * profile node_modules junction to vendor makes the name resolvable. The
 * overlay rides every start (full and skip) while `remoteWorkspaceEnabled`
 * is on —
 * dsh-remote is desktop built-in remote workspaces, not a user plugin, so
 * the disable list never applies (config normalization strips the aliases)
 * and `stripDroppedPlugins` clears same-named manifest/bundle rows. The
 * profile's `cordis.patch.yml` is user-owned: this function only strips a
 * managed block (none exists today; kept for forward compatibility) and
 * never writes one back; the strip and the overlay write happen in the same
 * call before every spawn so no start can compose both copies (the CLI's
 * `insert` does not dedupe by id).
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
function ensureDesktopDshRemote(options = {}) {
  return /** @type {any} */ (dshRemoteInstaller.ensure(options));
}

const withoutDshRemoteAliases = createAliasFilter(DSH_REMOTE_ALIASES);

module.exports = {
  DSH_REMOTE_PACKAGE,
  DSH_REMOTE_ALIASES,
  DSH_REMOTE_INSERT_ID,
  DSH_REMOTE_OVERLAY_FILENAME,
  DSH_REMOTE_BEGIN,
  DSH_REMOTE_END,
  withoutDshRemoteAliases,
  ensureDesktopDshRemote,
};
