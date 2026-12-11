'use strict';

const {
  stageDesktopPluginRuntime,
  stageDesktopPluginRuntimeAsync,
} = require('./desktop-plugin-runtime');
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
const TASK_CONTROL_ENTRIES = ['package.json', 'lib', 'cordis.patch.yml'];

const taskControlInstaller = createOverlayInstaller({
  packageName: TASK_CONTROL_PACKAGE,
  overlayFilename: TASK_CONTROL_OVERLAY_FILENAME,
  resolveSourceDir: () => resolveProjectSourceDir('vendor', TASK_CONTROL_PACKAGE),
  stageRuntime: ({ sourceDir, profileDir, manifest }) => stageDesktopPluginRuntime({
    packageName: TASK_CONTROL_PACKAGE,
    sourceDir,
    profileDir,
    manifest,
    entries: TASK_CONTROL_ENTRIES,
    label: 'Task Control',
    linkPeers: false,
  }),
  stageRuntimeAsync: ({ sourceDir, profileDir, manifest }) => stageDesktopPluginRuntimeAsync({
    packageName: TASK_CONTROL_PACKAGE,
    sourceDir,
    profileDir,
    manifest,
    entries: TASK_CONTROL_ENTRIES,
    label: 'Task Control',
    linkPeers: false,
  }),
  renderOverlay: () => [
    '# Desktop-managed overlay passed to EVERY start (full and skip) via',
    '# --patch: the task-control insert is required for quit/update protection.',
    '# Regenerated on every start; do not edit.',
    '- insert:',
    `    - id: ${TASK_CONTROL_INSERT_ID}`,
    `      name: ${JSON.stringify(TASK_CONTROL_PACKAGE)}`,
    '',
  ].join('\n'),
  formatResult: ({ existed, sourceDir, runtimeDir, overlayFile }) => ({
    ok: true,
    added: !existed,
    sourceDir,
    runtimeDir,
    overlayFile,
  }),
});

/**
 * Wire the desktop-owned `dsh-task-control` Host plugin: stage its runtime
 * via `stageDesktopPluginRuntime` (providing `<runtimeDir>/node_modules/dsh-shared`
 * even under read-only packaged `resources/vendor/`), link `<profile>/node_modules/dsh-task-control`
 * to that runtime, and write the `--patch` overlay (`desktop-task-control.patch.yml`).
 * Task protection is required on EVERY start (full and skip) because quit/update
 * admission is not a user option. Missing vendor files fail the start as
 * desktop runtime damage.
 *
 * @param {{ sourceDir?: string, profileDir?: string }} [options]
 */
function ensureDesktopTaskControl(options = {}) {
  return taskControlInstaller.ensure(options);
}

/**
 * Async variant of {@link ensureDesktopTaskControl} used on the Electron
 * startup path so runtime staging and overlay writes stay off the main thread.
 * @param {{ sourceDir?: string, profileDir?: string }} [options]
 */
async function ensureDesktopTaskControlAsync(options = {}) {
  return taskControlInstaller.ensureAsync(options);
}

const withoutTaskControlAliases = createAliasFilter(TASK_CONTROL_ALIASES);

module.exports = {
  TASK_CONTROL_PACKAGE,
  TASK_CONTROL_INSERT_ID,
  withoutTaskControlAliases,
  ensureDesktopTaskControl,
  ensureDesktopTaskControlAsync,
};
