'use strict';

const fs = require('fs');
const path = require('path');
const { stageDesktopPluginRuntime, stageDesktopPluginRuntimeAsync } = require('./desktop-plugin-runtime');
const { missingDeclaredEntries, missingRuntimeFiles, missingRuntimeFilesAsync } = require('./plugin-runtime-files');
const { webProfileDir } = require('./plugins');
const { atomicWriteFileIfChanged, atomicWriteFileIfChangedSync } = require('../shared/fs-safe');

/** npm package name (also the profile node_modules junction name). */
const TASK_CONTROL_PACKAGE = 'dsh-task-control';
/** Loader insert id — matches the plugin's own cordis.patch.yml. */
const TASK_CONTROL_INSERT_ID = 'dsh-task-control';
/** Forensics / disable-list aliases (task control is desktop built-in: the
 * aliases are stripped from the disable list, never honored). */
const TASK_CONTROL_ALIASES = [TASK_CONTROL_PACKAGE, TASK_CONTROL_INSERT_ID];
const TASK_CONTROL_OVERLAY_FILENAME = 'desktop-task-control.patch.yml';
const TASK_CONTROL_ENTRIES = ['package.json', 'lib', 'cordis.patch.yml'];

function defaultSourceDir() {
  try {
    const { projectRoot } = require('./paths');
    return path.join(projectRoot(), 'vendor', 'dsh-task-control');
  } catch {
    return path.join(__dirname, '..', '..', 'vendor', 'dsh-task-control');
  }
}

function taskControlOverlayContents() {
  return [
    '# Desktop-managed overlay passed to EVERY start (full and skip) via',
    '# --patch: the task-control insert is required for quit/update protection.',
    '# Regenerated on every start; do not edit.',
    '- insert:',
    `    - id: ${TASK_CONTROL_INSERT_ID}`,
    `      name: ${JSON.stringify(TASK_CONTROL_PACKAGE)}`,
    '',
  ].join('\n');
}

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
  const sourceDir = options.sourceDir || defaultSourceDir();
  const profileDir = options.profileDir || webProfileDir();
  const pkgFile = path.join(sourceDir, 'package.json');
  if (!fs.existsSync(pkgFile)) {
    return { ok: false, added: false, sourceDir: null, error: 'missing-source:package.json' };
  }

  let manifest = null;
  try {
    manifest = JSON.parse(fs.readFileSync(pkgFile, 'utf8'));
  } catch {
    // An unreadable manifest cannot declare entries; reported below.
  }
  const missingEntries = manifest ? missingDeclaredEntries(sourceDir, manifest) : ['package.json'];
  const missingDeps = missingRuntimeFiles(sourceDir);
  if (missingEntries.length || missingDeps.length) {
    return {
      ok: false,
      added: false,
      sourceDir,
      error: `missing-source:${[...missingEntries, ...missingDeps].join(',')}`,
    };
  }

  const destDir = path.join(profileDir, 'desktop-plugins', 'dsh-task-control');
  const overlayFile = path.join(destDir, TASK_CONTROL_OVERLAY_FILENAME);
  const existed = fs.existsSync(overlayFile);

  const { runtimeDir } = stageDesktopPluginRuntime({
    packageName: TASK_CONTROL_PACKAGE,
    sourceDir,
    profileDir,
    manifest,
    entries: TASK_CONTROL_ENTRIES,
    label: 'Task Control',
    linkPeers: false,
  });

  fs.mkdirSync(destDir, { recursive: true });
  atomicWriteFileIfChangedSync(overlayFile, taskControlOverlayContents(), { encoding: 'utf8' });
  return {
    ok: true,
    added: !existed,
    sourceDir,
    runtimeDir,
    overlayFile,
  };
}

/**
 * Async variant of {@link ensureDesktopTaskControl} used on the Electron
 * startup path so runtime staging and overlay writes stay off the main thread.
 * @param {{ sourceDir?: string, profileDir?: string }} [options]
 */
async function ensureDesktopTaskControlAsync(options = {}) {
  const sourceDir = options.sourceDir || defaultSourceDir();
  const profileDir = options.profileDir || webProfileDir();
  const pkgFile = path.join(sourceDir, 'package.json');
  let rawPkg;
  try {
    rawPkg = await fs.promises.readFile(pkgFile, 'utf8');
  } catch {
    return { ok: false, added: false, sourceDir: null, error: 'missing-source:package.json' };
  }

  let manifest = null;
  try {
    manifest = JSON.parse(rawPkg);
  } catch {
    // An unreadable manifest cannot declare entries; reported below.
  }
  const missingEntries = manifest ? missingDeclaredEntries(sourceDir, manifest) : ['package.json'];
  const missingDeps = await missingRuntimeFilesAsync(sourceDir);
  if (missingEntries.length || missingDeps.length) {
    return {
      ok: false,
      added: false,
      sourceDir,
      error: `missing-source:${[...missingEntries, ...missingDeps].join(',')}`,
    };
  }

  const destDir = path.join(profileDir, 'desktop-plugins', 'dsh-task-control');
  const overlayFile = path.join(destDir, TASK_CONTROL_OVERLAY_FILENAME);
  let existed = false;
  try { await fs.promises.access(overlayFile); existed = true; } catch { existed = false; }

  const { runtimeDir } = await stageDesktopPluginRuntimeAsync({
    packageName: TASK_CONTROL_PACKAGE,
    sourceDir,
    profileDir,
    manifest,
    entries: TASK_CONTROL_ENTRIES,
    label: 'Task Control',
    linkPeers: false,
  });

  await fs.promises.mkdir(destDir, { recursive: true });
  await atomicWriteFileIfChanged(overlayFile, taskControlOverlayContents(), { encoding: 'utf8' });
  return {
    ok: true,
    added: !existed,
    sourceDir,
    runtimeDir,
    overlayFile,
  };
}

/** @param {unknown} list */
function withoutTaskControlAliases(list) {
  const blocked = new Set(TASK_CONTROL_ALIASES);
  return (Array.isArray(list) ? list : []).filter((name) => !blocked.has(String(name || '').trim()));
}

module.exports = {
  TASK_CONTROL_PACKAGE,
  TASK_CONTROL_INSERT_ID,
  withoutTaskControlAliases,
  ensureDesktopTaskControl,
  ensureDesktopTaskControlAsync,
};
