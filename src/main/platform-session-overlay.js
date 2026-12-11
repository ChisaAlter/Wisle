'use strict';

/**
 * Wire the desktop-owned `dsh-platform-session` Host plugin + the
 * `desktopPlatform: 'win32'` identity override on the mounted
 * deepseek-account row — mirrors ensureDesktopTaskControl: a `--patch`
 * overlay carries both rows on every start (full and skip), and a profile
 * node_modules junction makes the package name resolvable.
 */

const { linkIntoProfileModules } = require('./desktop-plugin-link');
const { createOverlayInstaller, resolveProjectSourceDir } = require('./desktop-plugin-installer');

const PLATFORM_PACKAGE = 'dsh-platform-session';
const PLATFORM_INSERT_ID = 'dsh-platform-session';
const PLATFORM_OVERLAY_FILENAME = 'desktop-platform-session.patch.yml';

const platformSessionInstaller = createOverlayInstaller({
  packageName: PLATFORM_PACKAGE,
  overlayFilename: PLATFORM_OVERLAY_FILENAME,
  resolveSourceDir: () => resolveProjectSourceDir('vendor', PLATFORM_PACKAGE),
  linkProfile: (sourceDir, profileDir) => linkIntoProfileModules(sourceDir, profileDir, PLATFORM_PACKAGE),
  renderOverlay: () => [
    '# Desktop-managed overlay passed to EVERY start (full and skip) via',
    '# --patch: embedded Platform documents (usage/top-up) need both the',
    '# desktopPlatform identity on the account row and the session route.',
    '# Regenerated on every start; do not edit.',
    '- id: deepseek-account',
    '  config:',
    "    desktopPlatform: 'win32'",
    '',
    '- insert:',
    `    - id: ${PLATFORM_INSERT_ID}`,
    `      name: ${JSON.stringify(PLATFORM_PACKAGE)}`,
    '',
  ].join('\n'),
});

/** @param {{ sourceDir?: string, profileDir?: string }} [options] */
function ensureDesktopPlatformSession(options = {}) {
  return platformSessionInstaller.ensure(options);
}

module.exports = {
  ensureDesktopPlatformSession,
};
