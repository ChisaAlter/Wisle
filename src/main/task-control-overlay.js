'use strict';

const { linkIntoProfileModules } = require('./desktop-plugin-link');
const {
  createAliasFilter,
  createOverlayInstaller,
  resolveProjectSourceDir,
} = require('./desktop-plugin-installer');

/** npm package name (also the profile node_modules junction name). */
const TASK_CONTROL_PACKAGE = 'dsh-task-control';
/** Loader insert id — matches the plugin's own cordis.patch.yml. */
const TASK_CONTROL_INSERT_ID = 'dsh-task-control';
/** Forensics / disable-list aliases (task control is desktop built-in: the
 * aliases are stripped from the disable list, never honored). */
const TASK_CONTROL_ALIASES = [TASK_CONTROL_PACKAGE, TASK_CONTROL_INSERT_ID];
const TASK_CONTROL_OVERLAY_FILENAME = 'desktop-task-control.patch.yml';

const taskControlInstaller = createOverlayInstaller({
  packageName: TASK_CONTROL_PACKAGE,
  overlayFilename: TASK_CONTROL_OVERLAY_FILENAME,
  resolveSourceDir: () => resolveProjectSourceDir('vendor', TASK_CONTROL_PACKAGE),
  linkProfile: (sourceDir, profileDir) => linkIntoProfileModules(sourceDir, profileDir, TASK_CONTROL_PACKAGE),
  renderOverlay: () => [
    '# Desktop-managed overlay passed to EVERY start (full and skip) via',
    '# --patch: the task-control insert is required for quit/update protection.',
    '# Regenerated on every start; do not edit.',
    '- insert:',
    `    - id: ${TASK_CONTROL_INSERT_ID}`,
    `      name: ${JSON.stringify(TASK_CONTROL_PACKAGE)}`,
    '',
  ].join('\n'),
});

/**
 * Wire the desktop-owned `dsh-task-control` Host plugin: a `--patch` overlay
 * (`desktop-plugins/dsh-task-control/desktop-task-control.patch.yml`) carries
 * the package-name insert, and a profile node_modules junction to vendor
 * makes the name resolvable. Task protection is required on EVERY start
 * (full and skip) because quit/update
 * admission is not a user option. Missing vendor files fail the start as
 * desktop runtime damage.
 *
 * @param {{ sourceDir?: string, profileDir?: string }} [options]
 */
function ensureDesktopTaskControl(options = {}) {
  return taskControlInstaller.ensure(options);
}

const withoutTaskControlAliases = createAliasFilter(TASK_CONTROL_ALIASES);

module.exports = {
  TASK_CONTROL_PACKAGE,
  TASK_CONTROL_INSERT_ID,
  withoutTaskControlAliases,
  ensureDesktopTaskControl,
};
