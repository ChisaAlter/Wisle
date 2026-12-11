'use strict';

const path = require('node:path');
const { pathToFileURL } = require('node:url');
const {
  canonicalHarnessRoot,
  resolveHarnessPeerDirectories,
} = require('./desktop-plugin-runtime');
const {
  createOverlayInstaller,
  resolveProjectSourceDir,
} = require('./desktop-plugin-installer');

const DSH_PROJECT_PACKAGE = 'dsh-project';
const DSH_PROJECT_ALIASES = [DSH_PROJECT_PACKAGE];
const DSH_PROJECT_OVERLAY_FILENAME = 'desktop-project.patch.yml';
const DSH_PROJECT_ENTRIES = ['package.json', 'lib', 'icon.svg', 'cordis.patch.yml', 'README.md'];
const DSH_PROJECT_LINKED_ENTRIES = ['client', 'locale'];

/**
 * Resolve peers from the same CLI/bundle instances that compose Harness.
 * @param {string} harnessRoot
 * @param {{ peerDependencies?: Record<string, string> }} manifest
 */
function projectPeerDirectories(harnessRoot, manifest) {
  return resolveHarnessPeerDirectories(harnessRoot, manifest, { label: 'Project' });
}

// Project is on by default and can be disabled from Settings › Interface. Hidden
// means not mounted: its data on disk is kept. WHALE_PROJECT=1 mounts it for
// development regardless of the setting.
/**
 * @param {NodeJS.ProcessEnv} [env]
 * @param {{ projectEnabled?: boolean }} [config]
 */
function projectAvailable(env = process.env, config = {}) {
  return env.WHALE_PROJECT === '1' || config?.projectEnabled !== false;
}

/** @param {unknown} error */
function projectErrorMessage(error) {
  if (error instanceof Error) return error.message;
  if (error && typeof error === 'object' && typeof (/** @type {any} */ (error)).message === 'string') {
    return /** @type {any} */ (error).message;
  }
  return String(error || 'Harness 启动失败');
}

const dshProjectInstaller = createOverlayInstaller({
  packageName: DSH_PROJECT_PACKAGE,
  overlayFilename: DSH_PROJECT_OVERLAY_FILENAME,
  label: 'Project',
  resolveSourceDir: () => resolveProjectSourceDir('vendor', DSH_PROJECT_PACKAGE),
  isDisabled: (options) => options.enabled === false || options.skipUserPlugins === true,
  formatDisabledResult: ({ sourceDir }) => ({ ok: true, disabled: true, sourceDir }),
  includeAddedOnError: false,
  runtimeStaging: {
    packageName: DSH_PROJECT_PACKAGE,
    entries: DSH_PROJECT_ENTRIES,
    linkedEntries: DSH_PROJECT_LINKED_ENTRIES,
    label: 'Project',
  },
  renderOverlay: ({ runtimeDir }) => [
    '# Desktop-owned optional Project overlay.',
    '# The user cordis.patch.yml is never changed by this overlay.',
    '- insert:',
    '    - id: dsh-project',
    `      name: ${JSON.stringify(pathToFileURL(path.join(runtimeDir, 'lib', 'index.js')).href)}`,
    '',
  ].join('\n'),
  formatResult: ({ sourceDir, runtimeDir, overlayFile, existed, peersHarnessRoot }) => ({
    ok: true,
    sourceDir,
    runtimeDir,
    overlayFile,
    added: !existed,
    peersHarnessRoot,
  }),
});

/**
 * Mount Project without changing the user patch or the configured Team service.
 * Project enables the native Team on its own root; ordinary conversations retain their selection.
 * @param {{ sourceDir?: string, profileDir?: string, harnessRoot?: string, enabled?: boolean, skipUserPlugins?: boolean }} [options]
 */
async function ensureDesktopDshProject(options = {}) {
  return dshProjectInstaller.ensureAsync(options);
}

/**
 * Begin async Project staging concurrently with sibling built-ins, then reuse
 * the staged result inside `prepareProjectPlugin` whenever `harnessRoot` matches.
 * @param {any} controller
 * @param {Record<string, any>} startConfig
 * @param {boolean} skipUserPlugins
 * @param {() => void} checkCurrent
 */
function startDshProjectForStart(controller, startConfig, skipUserPlugins, checkCurrent) {
  const enabled = controller.projectAvailable(process.env, startConfig)
    && !(startConfig.disabledPlugins || []).includes('dsh-project');
  let loggedReady = false;
  /** @param {{ harnessRoot?: string }} [opts] */
  const runEnsure = async ({ harnessRoot } = {}) => {
    try {
      const project = await controller.ensureDshProjectPlugin({
        skipUserPlugins,
        enabled,
        ...(harnessRoot ? { harnessRoot } : {}),
      });
      checkCurrent();
      if (project?.ok === false) controller.dsh.log(`Project 不可用：${project.error || 'missing runtime'}`, 'app');
      if (project?.ok && !project.disabled && !loggedReady) {
        loggedReady = true;
        controller.dsh.log('桌面 Project 已就绪', 'app');
      }
      return project?.ok !== false ? project : null;
    } catch (error) {
      checkCurrent();
      const code = /** @type {any} */ (error)?.code;
      if (code === 'DSH_CANCELLED' || code === 'HARNESS_OPERATION_CANCELLED') throw error;
      controller.dsh.log(`Project 不可用：${projectErrorMessage(error)}`, 'app');
      return null;
    }
  };
  const promise = runEnsure();
  return {
    promise,
    /** @param {any} preStaged */
    makePrepare: (preStaged) => async (/** @type {{ harnessRoot?: string }} */ { harnessRoot } = {}) => {
      if (!preStaged?.ok || preStaged.disabled) return null;
      if (!harnessRoot) return preStaged;
      if (preStaged.peersHarnessRoot && preStaged.peersHarnessRoot === canonicalHarnessRoot(harnessRoot)) {
        return preStaged;
      }
      return runEnsure({ harnessRoot });
    },
  };
}

module.exports = {
  DSH_PROJECT_ALIASES,
  ensureDesktopDshProject,
  projectAvailable,
  projectPeerDirectories,
  startDshProjectForStart,
};
