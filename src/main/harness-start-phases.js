'use strict';

/**
 * Focused startup phases for {@link HarnessController.performStartOnce}:
 * 1. Config snapshot & launch target resolution (`resolveStartConfigPhase`)
 * 2. Built-in overlay & plugin preparation (`prepareBuiltinOverlaysPhase`)
 * 3. Host launch (`launchHostPhase`)
 * 4. Post-start workspace registration, reveal, and remote sync (`postStartRegistrationPhase`)
 */

const { prepareStartupPlugins } = require('./harness-startup-prep');
const { invalidateWorkspaceAuthorities } = require('./workspace-authority');

/** @param {unknown} error */
function errorMessage(error) {
  if (error instanceof Error) return error.message;
  if (error && typeof error === 'object' && typeof /** @type {any} */ (error).message === 'string') {
    return /** @type {any} */ (error).message;
  }
  return String(error || 'Wisle 服务启动失败');
}

/** @param {string} [message] */
function operationCancelled(message = 'Wisle 服务启动已取消') {
  const error = new Error(message);
  /** @type {any} */ (error).code = 'HARNESS_OPERATION_CANCELLED';
  return error;
}

/** @param {any} error */
function isCancellation(error) {
  return error?.code === 'DSH_CANCELLED' || error?.code === 'HARNESS_OPERATION_CANCELLED';
}

/**
 * Phase 1: Capture a consistent config snapshot and resolved launch target,
 * retrying if a Settings save lands mid-resolution.
 * @param {any} controller
 * @param {() => void} checkCurrent
 */
async function resolveStartConfigPhase(controller, checkCurrent) {
  let snapshot = controller.readConfigSnapshot();
  let startConfig = snapshot?.config || controller.loadConfig();
  let target = await controller.resolveLaunchTarget(snapshot);
  for (let attempt = 0; attempt < 3; attempt += 1) {
    checkCurrent();
    const revision = snapshot?.revision;
    if (typeof revision !== 'number' || controller.currentConfigRevision?.() === revision) break;
    snapshot = controller.readConfigSnapshot();
    startConfig = snapshot?.config || controller.loadConfig();
    target = await controller.resolveLaunchTarget(snapshot);
  }
  checkCurrent();
  return { startConfig, target };
}

/**
 * Phase 2: Clean profile state and prepare all built-in overlays and deferred plugin stagers
 * via the 3-phase bounded-parallel startup pipeline (`harness-startup-prep.js`).
 * @param {any} controller
 * @param {any} startConfig
 * @param {boolean} skipUserPlugins
 * @param {() => void} checkCurrent
 */
async function prepareBuiltinOverlaysPhase(controller, startConfig, skipUserPlugins, checkCurrent) {
  controller._prepYieldAt = Date.now();
  return prepareStartupPlugins(controller, startConfig, skipUserPlugins, checkCurrent);
}

/**
 * Phase 3: Launch DSH host with the assembled config snapshot and overlays.
 * @param {any} controller
 * @param {{ target: any, startConfig: any, skipUserPlugins: boolean, prepared: any, checkCurrent: () => void }} params
 */
async function launchHostPhase(controller, { target, startConfig, skipUserPlugins, prepared, checkCurrent }) {
  const startOptions = {
    ...target,
    configSnapshot: startConfig,
    skipUserPlugins,
    patchFiles: prepared.patchFiles,
    defaultPatchFile: prepared.defaultPatchFile,
    prepareWhalePlugin: prepared.prepareWhalePlugin,
    prepareContinuousModePlugin: prepared.prepareContinuousModePlugin,
    prepareCloudV2Plugin: prepared.prepareCloudV2Plugin,
  };
  checkCurrent();
  const url = await controller.dsh.start(startOptions);
  checkCurrent();
  if (controller.dsh.state !== 'ready') {
    throw operationCancelled('Wisle 服务在打开界面前已停止');
  }
  return url;
}

/**
 * Phase 4: Register workspace concurrently with revealing Harness, sync remote, and open DevTools if enabled.
 * @param {any} controller
 * @param {{ win: any, url: string, startConfig: any, checkCurrent: () => void }} params
 */
async function postStartRegistrationPhase(controller, { win, url, startConfig, checkCurrent }) {
  const { workspace } = startConfig;
  const workspaceTask = (async () => {
    try {
      await controller.ensureWorkspace(url, workspace);
      invalidateWorkspaceAuthorities?.();
      checkCurrent();
      controller.dsh.log(`已注册工作区 ${workspace}`);
    } catch (error) {
      invalidateWorkspaceAuthorities?.();
      if (isCancellation(error)) throw error;
      checkCurrent();
      controller.dsh.log(`工作区自动注册跳过：${errorMessage(error)}`, 'app');
    }
  })();

  try {
    await controller.showHarness(url);
    checkCurrent();
    if (controller.dsh.state !== 'ready') {
      throw operationCancelled('Wisle 服务在界面加载期间已停止');
    }
  } catch (error) {
    workspaceTask.catch(() => { /* The harness load failure or cancellation owns this start's rejection. */ });
    checkCurrent();
    if (isCancellation(error) || controller.dsh.failure?.phase === 'runtime') {
      await controller.ensureBootVisible(checkCurrent).catch(() => {
        /* Preserve the original cancellation or runtime failure if boot navigation also fails. */
      });
      throw isCancellation(error)
        ? error
        : operationCancelled('Wisle 服务在界面加载期间已停止');
    }
    await controller.dsh.stop();
    checkCurrent();
    throw Object.assign(new Error('界面加载失败，请重试或重启 Wisle。'), { detail: errorMessage(error), cause: error });
  }

  await workspaceTask;
  checkCurrent();
  await controller.syncRemoteLogged();
  checkCurrent();
  if (controller.loadConfig().openDevTools) {
    const harnessWc = controller.getHarnessWebContents(win);
    (harnessWc || win.webContents).openDevTools({ mode: 'detach' });
  }
  return url;
}

module.exports = {
  resolveStartConfigPhase,
  prepareBuiltinOverlaysPhase,
  launchHostPhase,
  postStartRegistrationPhase,
};
