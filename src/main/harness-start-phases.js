'use strict';

/**
 * Focused startup phases for {@link HarnessController.performStartOnce}:
 * 1. Config snapshot & launch target resolution (`resolveStartConfigPhase`)
 * 2. Built-in overlay & plugin preparation (`prepareBuiltinOverlaysPhase`)
 * 3. Host launch (`launchHostPhase`)
 * 4. Post-start workspace registration, reveal, and remote sync (`postStartRegistrationPhase`)
 */

const { canonicalHarnessRoot } = require('./desktop-plugin-runtime');
const { prepareDshImForStart } = require('./dsh-im-desktop');
const { prepareDshCloudForStart } = require('./dsh-cloud-desktop');
const { startDshProjectForStart } = require('./dsh-project-desktop');
const { prepareAcpAgentsStep, recordAcpAgentsResult } = require('./dsh-acp-agents-desktop');
const { prepareEngineeringPolicyForStart } = require('./dsh-engineering-policy-desktop');
const { invalidateWorkspaceAuthorities } = require('./workspace-authority');

/** @param {unknown} error */
function errorMessage(error) {
  if (error instanceof Error) return error.message;
  if (error && typeof error === 'object' && typeof /** @type {any} */ (error).message === 'string') {
    return /** @type {any} */ (error).message;
  }
  return String(error || 'Harness 启动失败');
}

/** @param {string} [message] */
function operationCancelled(message = 'Harness 启动已取消') {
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

/** @param {any} controller @param {boolean} skipUserPlugins @param {() => void} checkCurrent */
function cleanupProfilePlugins(controller, skipUserPlugins, checkCurrent) {
  try {
    controller.stripDroppedPlugins();
  } catch (error) {
    checkCurrent();
    controller.dsh.log(`插件清理失败：${errorMessage(error)}`, 'app');
  }
  let healed;
  try {
    healed = controller.healDanglingBundles();
    if (healed?.removed?.length) {
      controller.dsh.log(`已修复悬挂插件 bundle：${healed.removed.join(', ')}`, 'app');
    }
  } catch (error) {
    checkCurrent();
    controller.dsh.log(`插件 bundle 修复失败：${errorMessage(error)}`, 'app');
  }
  if (healed?.requiresInstall?.length) {
    const commands = healed.requiresInstall.map((/** @type {string} */ name) => `dsh plugin --profile web add ${name}`).join('；');
    const message = `已保留所选 Codex/Claude 插件配置，但对应插件尚未安装。请补装后重试完整插件：${commands}`;
    controller.dsh.log(message, 'app');
    if (!skipUserPlugins) {
      throw Object.assign(new Error(message), { code: 'DSH_OPTIONAL_PROVIDER_NOT_INSTALLED' });
    }
  }
}

/** @param {any} controller @param {() => void} checkCurrent @param {string[]} patchFiles */
async function prepareTaskControlOverlay(controller, checkCurrent, patchFiles) {
  try {
    await controller.yieldPrep(checkCurrent);
    const taskControl = await controller.ensureTaskControlPlugin();
    checkCurrent();
    if (taskControl && taskControl.ok === false) {
      throw new Error(`桌面内置任务保护失败：${taskControl.error || 'unknown'}`);
    }
    if (taskControl?.overlayFile) patchFiles.push(taskControl.overlayFile);
    if (taskControl && taskControl.ok) {
      controller.dsh.log(taskControl.added ? '已接入桌面任务保护' : '桌面任务保护已就绪', 'app');
    }
  } catch (error) {
    checkCurrent();
    if (isCancellation(error)) throw error;
    if (error instanceof Error && error.message.startsWith('桌面内置任务保护失败：')) {
      throw error;
    }
    throw new Error(`桌面内置任务保护失败：${errorMessage(error)}`);
  }
}

/** @param {any} controller @param {any} office @param {string[]} patchFiles */
function recordOfficeRuntimeResult(controller, office, patchFiles) {
  if (office?.overlayFile) patchFiles.push(office.overlayFile);
  if (office && office.ok && office.disabled) {
    controller.dsh.log('桌面内置 Office 已按环境变量关闭', 'app');
  } else if (office && office.ok && office.present) {
    controller.dsh.log(office.added ? '已接入桌面内置 Office 运行时' : '桌面内置 Office 运行时已就绪', 'app');
  } else if (office && office.warning) {
    controller.dsh.log(office.warning, 'app');
  }
}

/** @param {any} controller @param {boolean} skipUserPlugins @param {() => void} checkCurrent @param {string[]} patchFiles */
async function prepareAuxiliaryCoreOverlays(controller, skipUserPlugins, checkCurrent, patchFiles) {
  const dshmarket = await controller.prepareLoggedStep('清理 dshmarket 预置残留失败', () => controller.removeDshMarketPreset(), checkCurrent);
  if (dshmarket?.ok !== false && dshmarket?.changed) controller.dsh.log('已清理 dshmarket 桌面预置残留', 'app');

  const usage = await controller.prepareOptionalBuiltin('用量统计', () => controller.ensureDesktopUsagePanel(), checkCurrent);
  if (usage?.overlayFile) patchFiles.push(usage.overlayFile);
  if (usage && usage.ok) controller.dsh.log(usage.added ? '已接入桌面内置用量统计' : '桌面内置用量统计已就绪', 'app');

  if (!skipUserPlugins) {
    const search = await controller.prepareLoggedStep('预置会话搜索失败', () => controller.ensureSessionSearchOverlay(), checkCurrent);
    if (search?.ok !== false && search?.overlayFile) patchFiles.push(search.overlayFile);
  } else {
    controller.dsh.log('跳过用户插件：不预置会话搜索', 'app');
  }
}

/** @param {any} controller @param {any} startConfig @param {boolean} skipUserPlugins @param {() => void} checkCurrent @param {string[]} patchFiles */
async function prepareCoreBuiltinOverlays(controller, startConfig, skipUserPlugins, checkCurrent, patchFiles) {
  await controller.yieldPrep(checkCurrent);
  const desktopInstall = controller.ensureDesktopInstallPlugin();
  if (desktopInstall && desktopInstall.ok === false) {
    throw new Error(`桌面安装插件写入失败：${desktopInstall.reason || 'unknown'}`);
  }
  await prepareTaskControlOverlay(controller, checkCurrent, patchFiles);
  await prepareEngineeringPolicyForStart(controller, checkCurrent, patchFiles);

  const [platformSession, sidebarBrowser, acpAgents, office] = await controller.runYieldedPrepBatch([
    () => controller.prepareLoggedStep(
      '平台文档会话路由未接入',
      () => (typeof controller.ensureDesktopPlatformSession === 'function' ? controller.ensureDesktopPlatformSession() : null),
      checkCurrent,
    ),
    () => controller.prepareLoggedStep(
      '侧边栏浏览器未接入',
      () => (typeof controller.ensureDesktopSidebarBrowser === 'function' ? controller.ensureDesktopSidebarBrowser() : null),
      checkCurrent,
    ),
    () => controller.prepareLoggedStep('外部 ACP 智能体插件未接入', () => prepareAcpAgentsStep(controller, startConfig), checkCurrent),
    () => controller.prepareOptionalBuiltin('Office 运行时', () => controller.ensureDesktopOfficeRuntime(), checkCurrent),
  ], checkCurrent);
  checkCurrent();
  for (const res of [platformSession, sidebarBrowser]) { if (res?.overlayFile) patchFiles.push(res.overlayFile); }
  recordAcpAgentsResult(controller, acpAgents, patchFiles);
  if (desktopInstall?.overlayFile) patchFiles.push(desktopInstall.overlayFile);
  recordOfficeRuntimeResult(controller, office, patchFiles);

  await prepareAuxiliaryCoreOverlays(controller, skipUserPlugins, checkCurrent, patchFiles);
  await prepareDshImForStart(controller, startConfig, skipUserPlugins, checkCurrent, patchFiles);
  await prepareDshCloudForStart(controller, startConfig, skipUserPlugins, checkCurrent, patchFiles);
}

/** @param {any} controller @param {any} startConfig @param {any} whale @param {() => void} checkCurrent */
function createPrepareWhalePlugin(controller, startConfig, whale, checkCurrent) {
  /** @param {{ harnessRoot?: string }} [opts] */
  return async ({ harnessRoot } = {}) => {
    if (startConfig.whaleAssistantEnabled === false || !whale?.ok || !harnessRoot) return null;
    if (whale.peersHarnessRoot && whale.peersHarnessRoot === canonicalHarnessRoot(harnessRoot)) return whale;
    return controller.prepareOptionalBuiltin('鲸鱼娘助理（dsh-whale）', () => controller.ensureDshWhalePlugin({
      enabled: true,
      harnessRoot,
    }), checkCurrent);
  };
}

/** @param {any} controller @param {any} pad */
function logPadResult(controller, pad) {
  if (pad?.userProvided) controller.dsh.log('已保留用户安装的 dsh-pad 及其配置', 'app');
  else if (pad?.disabled) controller.dsh.log('dsh-pad 已按用户设置关闭', 'app');
  else if (pad?.ok) controller.dsh.log(pad.added ? '已接入桌面内置 dsh-pad（悬浮面板）' : '桌面内置 dsh-pad 已就绪', 'app');
}

/** @param {any} controller @param {any} plugin @param {string} name @param {string[]} patchFiles */
function recordToggleableOverlay(controller, plugin, name, patchFiles) {
  if (plugin?.overlayFile) patchFiles.push(plugin.overlayFile);
  if (plugin?.ok && plugin.disabled) controller.dsh.log(`桌面内置 ${name} 已按设置关闭`, 'app');
  else if (plugin?.ok) {
    const label = name === 'dsh-whale' ? 'dsh-whale（鲸鱼娘助理）' : 'dsh-remote（远程工作区）';
    controller.dsh.log(plugin.added ? `已接入桌面内置 ${label}` : `桌面内置 ${label} 已就绪`, 'app');
  }
}

/** @param {any} controller @param {any} startConfig @param {boolean} skipUserPlugins @param {() => void} checkCurrent @param {string[]} patchFiles */
async function prepareWorkspaceBuiltinOverlays(controller, startConfig, skipUserPlugins, checkCurrent, patchFiles) {
  await controller.yieldPrep(checkCurrent);
  const projectStart = startDshProjectForStart(controller, startConfig, skipUserPlugins, checkCurrent);
  projectStart.promise.catch(() => { /* Drained below; prevent unhandled rejection if an earlier step throws. */ });
  /** @type {Promise<any> | null} */
  let whalePromise = null;
  let batchResults;
  let whale;
  let preStagedProject;
  try {
    await controller.yieldPrep(checkCurrent);
    const activeWhalePromise = controller.prepareOptionalBuiltin('鲸鱼娘助理（dsh-whale）', () => controller.ensureDshWhalePlugin({
      enabled: startConfig.whaleAssistantEnabled !== false,
    }), checkCurrent);
    whalePromise = activeWhalePromise;
    activeWhalePromise.catch(() => { /* Drained below; prevent unhandled rejection if the batch throws first. */ });
    batchResults = await controller.runYieldedPrepBatch([
      () => controller.prepareOptionalBuiltin('插件市场', () => controller.ensureDesktopMarket(), checkCurrent),
      () => controller.prepareLoggedStep('清理 dshbot 预置残留失败', () => controller.removeLegacyDshbotPreset(), checkCurrent),
      async () => { checkCurrent(); const res = await controller.ensureDeepSeekToolsPlugin(); checkCurrent(); return res; },
      () => controller.prepareOptionalBuiltin('远程工作区（dsh-remote）', () => controller.ensureDshRemotePlugin({
        enabled: startConfig.remoteWorkspaceEnabled !== false,
      }), checkCurrent),
      () => controller.prepareOptionalBuiltin('悬浮面板（dsh-pad）',
        () => controller.ensureDshPadPlugin({ skipUserPlugins, disabledPlugins: startConfig.disabledPlugins }), checkCurrent),
    ], checkCurrent);
    [whale, preStagedProject] = await Promise.all([activeWhalePromise, projectStart.promise]);
    checkCurrent();
  } catch (error) {
    await Promise.allSettled(whalePromise ? [whalePromise, projectStart.promise] : [projectStart.promise]);
    throw error;
  }

  const [market, removedDshbot, deepseekTools, remotePlugin, pad] = batchResults;
  if (market?.overlayFile) patchFiles.push(market.overlayFile);
  if (market?.ok) controller.dsh.log('桌面内置插件市场已就绪：设置 → 市场', 'app');
  if (removedDshbot?.ok !== false && removedDshbot?.changed) controller.dsh.log('已清理 dshbot 旧版预置残留', 'app');
  recordToggleableOverlay(controller, whale, 'dsh-whale', patchFiles);
  if (deepseekTools?.ok === false) throw new Error(`DeepSeek 应用接口不可用：${deepseekTools.error}`);
  recordToggleableOverlay(controller, remotePlugin, 'dsh-remote', patchFiles);
  logPadResult(controller, pad);

  return {
    defaultPatchFile: pad?.overlayFile,
    prepareProjectPlugin: projectStart.makePrepare(preStagedProject),
    prepareWhalePlugin: createPrepareWhalePlugin(controller, startConfig, whale, checkCurrent),
  };
}

/** @param {any} controller @param {unknown} disabledPlugins @param {() => void} checkCurrent */
function applyDisabledPluginsStep(controller, disabledPlugins, checkCurrent) {
  try {
    const disabled = controller.applyDisabledBundles(disabledPlugins);
    if (disabled && disabled.changed) {
      controller.dsh.log('已按启动器禁用名单更新插件 bundles', 'app');
    } else if (disabled && disabled.ok === false && disabled.reason) {
      controller.dsh.log(`应用插件禁用名单跳过：${disabled.reason}`, 'app');
    }
  } catch (error) {
    checkCurrent();
    controller.dsh.log(`应用插件禁用名单失败：${errorMessage(error)}`, 'app');
  }
}

/**
 * Phase 2: Clean profile state and prepare all built-in overlays and deferred plugin stagers.
 * @param {any} controller
 * @param {any} startConfig
 * @param {boolean} skipUserPlugins
 * @param {() => void} checkCurrent
 */
async function prepareBuiltinOverlaysPhase(controller, startConfig, skipUserPlugins, checkCurrent) {
  controller._prepYieldAt = Date.now();
  cleanupProfilePlugins(controller, skipUserPlugins, checkCurrent);
  /** @type {string[]} */
  const patchFiles = [];
  await prepareCoreBuiltinOverlays(controller, startConfig, skipUserPlugins, checkCurrent, patchFiles);
  const workspaceOverlays = await prepareWorkspaceBuiltinOverlays(controller, startConfig, skipUserPlugins, checkCurrent, patchFiles);
  applyDisabledPluginsStep(controller, startConfig.disabledPlugins, checkCurrent);
  return { patchFiles, ...workspaceOverlays };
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
    prepareProjectPlugin: prepared.prepareProjectPlugin,
    prepareWhalePlugin: prepared.prepareWhalePlugin,
  };
  checkCurrent();
  const url = await controller.dsh.start(startOptions);
  checkCurrent();
  if (controller.dsh.state !== 'ready') {
    throw operationCancelled('Harness 在打开界面前已停止');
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
      throw operationCancelled('Harness 在界面加载期间已停止');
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
        : operationCancelled('Harness 在界面加载期间已停止');
    }
    await controller.dsh.stop();
    checkCurrent();
    throw new Error(`Web UI 加载失败：${errorMessage(error)}`);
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
