'use strict';

const { canonicalHarnessRoot } = require('./desktop-plugin-runtime');
const { withoutDshCloudV2Aliases } = require('./dsh-cloud-v2-desktop');
const { continuousModeImplicated } = require('./dsh-continuous-mode-desktop');
const { dshImImplicated } = require('./dsh-im-desktop');
const { prepareAcpAgentsStep, recordAcpAgentsResult } = require('./dsh-acp-agents-desktop');

const PHASE_B_CONCURRENCY = 4;

/** @param {unknown} error */
function errorMessage(error) {
  if (error instanceof Error) return error.message;
  if (error && typeof error === 'object' && typeof (/** @type {any} */ (error)).message === 'string') {
    return /** @type {any} */ (error).message;
  }
  return String(error || 'Wisle 服务启动失败');
}

/** @param {unknown} error */
function isCancellation(error) {
  const code = /** @type {any} */ (error)?.code;
  return code === 'DSH_CANCELLED' || code === 'HARNESS_OPERATION_CANCELLED';
}

/**
 * Run independent startup prep tasks with bounded concurrency.
 * Stops dispatching new tasks as soon as cancellation occurs, and always
 * drains all currently in-flight tasks before rejecting.
 * @param {Array<{ key: string, run: () => Promise<any> }>} tasks
 * @param {number} concurrency
 * @param {() => void} checkCurrent
 * @returns {Promise<Record<string, any>>}
 */
async function runBoundedPrepTasks(tasks, concurrency, checkCurrent) {
  /** @type {Record<string, any>} */
  const results = {};
  let cursor = 0;
  /** @type {unknown} */
  let cancelError = null;

  const worker = async () => {
    while (cursor < tasks.length && !cancelError) {
      try {
        checkCurrent();
      } catch (error) {
        if (!cancelError) cancelError = error;
        return;
      }
      const task = tasks[cursor++];
      try {
        results[task.key] = await task.run();
      } catch (error) {
        if (isCancellation(error)) {
          if (!cancelError) cancelError = error;
          return;
        }
        results[task.key] = { __fatalError: error };
      }
    }
  };

  const count = Math.min(concurrency, tasks.length);
  await Promise.allSettled(Array.from({ length: count }, worker));
  if (cancelError) throw cancelError;
  checkCurrent();
  return results;
}

/**
 * Run an optional built-in without mutating `controller.skippedBuiltins`
 * directly so concurrent steps commit skipped entries in deterministic order.
 * @param {string} label
 * @param {() => any} ensure
 * @param {() => void} checkCurrent
 */
async function runOptionalStep(label, ensure, checkCurrent) {
  checkCurrent();
  let result;
  try {
    result = await ensure();
  } catch (error) {
    checkCurrent();
    if (isCancellation(error)) throw error;
    return { result: null, skipped: { label, reason: errorMessage(error) } };
  }
  checkCurrent();
  if (result && result.ok === false) {
    return { result: null, skipped: { label, reason: result.error || 'unknown' } };
  }
  return { result, skipped: null };
}

/**
 * Run a non-fatal logged step without emitting logs out of order.
 * @param {string} failPrefix
 * @param {() => any} ensure
 * @param {() => void} checkCurrent
 */
async function runLoggedStep(failPrefix, ensure, checkCurrent) {
  checkCurrent();
  let result;
  try {
    result = await ensure();
  } catch (error) {
    checkCurrent();
    if (isCancellation(error)) throw error;
    return { result: null, errorLog: `${failPrefix}：${errorMessage(error)}` };
  }
  checkCurrent();
  const errorLog = result && result.ok === false
    ? `${failPrefix}：${result.error || 'unknown'}`
    : null;
  return { result, errorLog };
}

/**
 * Serial `cordis.patch.yml` legacy preset cleanups run in Phase A before parallel Phase B.
 * @param {any} controller
 * @param {() => void} checkCurrent
 */
async function runPhaseALegacyCleanups(controller, checkCurrent) {
  const dshmarket = await controller.prepareLoggedStep(
    '清理 dshmarket 预置残留失败',
    () => controller.removeDshMarketPreset(),
    checkCurrent,
  );
  if (dshmarket?.ok !== false && dshmarket?.changed) {
    controller.dsh.log('已清理 dshmarket 桌面预置残留', 'app');
  }
  const removedDshbot = await controller.prepareLoggedStep(
    '清理 dshbot 预置残留失败',
    () => controller.removeLegacyDshbotPreset(),
    checkCurrent,
  );
  if (removedDshbot?.ok !== false && removedDshbot?.changed) {
    controller.dsh.log('已清理 dshbot 旧版预置残留', 'app');
  }
  const removedDshProject = await controller.prepareLoggedStep(
    '清理 dsh-project 预置残留失败',
    () => controller.removeLegacyDshProjectPreset(),
    checkCurrent,
  );
  if (removedDshProject?.ok !== false && removedDshProject?.changed) {
    controller.dsh.log('已清理 dsh-project 旧版预置残留', 'app');
  }
}

/**
 * Phase A (serial pre-barrier): profile cleanup, dangling-bundle healing,
 * desktop install plugin, and legacy `cordis.patch.yml` preset cleanups.
 * @param {any} controller
 * @param {boolean} skipUserPlugins
 * @param {() => void} checkCurrent
 */
async function runPhaseASerialPreBarrier(controller, skipUserPlugins, checkCurrent) {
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
    const message = '所选 Codex/Claude 插件尚未安装，请安装对应插件后重试。';
    controller.dsh.log(`已保留所选 Codex/Claude 插件配置，但对应插件尚未安装。请补装后重试完整插件：${commands}`, 'app');
    if (!skipUserPlugins) {
      throw Object.assign(new Error(message), { code: 'DSH_OPTIONAL_PROVIDER_NOT_INSTALLED', detail: commands });
    }
  }
  await controller.yieldPrep(checkCurrent);
  const desktopInstall = controller.ensureDesktopInstallPlugin();
  if (desktopInstall && desktopInstall.ok === false) {
    throw Object.assign(new Error('无法写入桌面端插件配置，请重试或重新安装 Wisle。'), { detail: desktopInstall.reason || 'unknown' });
  }
  await runPhaseALegacyCleanups(controller, checkCurrent);
  return { desktopInstall };
}

/**
 * @param {any} controller
 * @param {{ result: any, skipped: { label: string, reason: string } | null }} outcome
 */
function commitOptional(controller, outcome) {
  if (outcome?.skipped) controller.skipBuiltin(outcome.skipped.label, outcome.skipped.reason);
  return outcome?.result || null;
}

/**
 * @param {any} controller
 * @param {{ result: any, errorLog: string | null }} outcome
 */
function commitLogged(controller, outcome) {
  if (outcome?.errorLog) controller.dsh.log(outcome.errorLog, 'app');
  return outcome?.result || null;
}

/** @param {any} controller @param {any} outcome */
function unwrapTaskControl(controller, outcome) {
  if (outcome?.__fatalError) {
    const err = outcome.__fatalError;
    if (err instanceof Error && err.message.startsWith('内置任务保护初始化失败')) throw err;
    controller?.dsh?.log?.(`桌面内置任务保护失败：${errorMessage(err)}`, 'app');
    throw Object.assign(new Error('内置任务保护初始化失败，请重启 Wisle 后重试。'), { detail: errorMessage(err), cause: err });
  }
  if (outcome && outcome.ok === false) {
    throw Object.assign(new Error('内置任务保护初始化失败，请重启 Wisle 后重试。'), { detail: outcome.error || 'unknown' });
  }
  return outcome;
}

/**
 * Phase B (bounded parallel built-in prep) + deterministic assembly of
 * `patchFiles`, `skippedBuiltins`, logs, and overlay preparers.
 * @param {any} controller
 * @param {Record<string, any>} startConfig
 * @param {boolean} skipUserPlugins
 * @param {() => void} checkCurrent
 * @param {any} desktopInstall
 */
async function runPhaseBParallelBuiltins(controller, startConfig, skipUserPlugins, checkCurrent, desktopInstall) {
  const imEnabledByConfig = startConfig.dshImEnabled !== false;
  const recoveryEvidence = [controller.pluginRecovery?.reason, ...(controller.pluginRecovery?.logTail || [])].join('\n');
  const imRecoverySkip = skipUserPlugins && imEnabledByConfig && dshImImplicated(recoveryEvidence);
  const continuousModeRecoverySkip = skipUserPlugins && continuousModeImplicated(recoveryEvidence);

  /** @type {Array<{ key: string, run: () => Promise<any> }>} */
  const tasks = [
    {
      key: 'taskControl',
      run: async () => {
        checkCurrent();
        const res = await controller.ensureTaskControlPlugin();
        checkCurrent();
        return res;
      },
    },
    {
      key: 'whale',
      run: () => runOptionalStep(
        '鲸鱼娘助理',
        () => controller.ensureDshWhalePlugin({ enabled: startConfig.whaleAssistantEnabled !== false }),
        checkCurrent,
      ),
    },
    {
      key: 'cloudV2',
      run: () => runOptionalStep(
        '云端协同',
        () => controller.ensureDshCloudV2Plugin({ enabled: true }),
        checkCurrent,
      ),
    },
    {
      key: 'engineeringPolicy',
      run: () => runOptionalStep(
        '桌面工程规范',
        () => controller.ensureEngineeringPolicyPlugin(),
        checkCurrent,
      ),
    },
    {
      key: 'continuousMode',
      run: () => runOptionalStep(
        '持续模式',
        () => controller.ensureContinuousModePlugin({ enabled: !continuousModeRecoverySkip }),
        checkCurrent,
      ),
    },
    {
      key: 'platformSession',
      run: () => runLoggedStep(
        '平台文档会话路由未接入',
        () => (typeof controller.ensureDesktopPlatformSession === 'function' ? controller.ensureDesktopPlatformSession() : null),
        checkCurrent,
      ),
    },
    {
      key: 'sidebarBrowser',
      run: () => runLoggedStep(
        '侧边栏浏览器未接入',
        () => (typeof controller.ensureDesktopSidebarBrowser === 'function' ? controller.ensureDesktopSidebarBrowser() : null),
        checkCurrent,
      ),
    },
    {
      key: 'acpAgents',
      run: () => runLoggedStep(
        '外部 ACP 智能体插件未接入',
        () => prepareAcpAgentsStep(controller, startConfig),
        checkCurrent,
      ),
    },
    {
      key: 'office',
      run: () => runOptionalStep('Office 组件', () => controller.ensureDesktopOfficeRuntime(), checkCurrent),
    },
    {
      key: 'usage',
      run: () => runOptionalStep('用量统计', () => controller.ensureDesktopUsagePanel(), checkCurrent),
    },
    ...(!skipUserPlugins ? [{
      key: 'search',
      run: () => runLoggedStep('预置会话搜索失败', () => controller.ensureSessionSearchOverlay(), checkCurrent),
    }] : []),
    {
      key: 'im',
      run: () => runOptionalStep(
        '消息渠道',
        () => controller.ensureDesktopDshIm({ enabled: imEnabledByConfig && !imRecoverySkip }),
        checkCurrent,
      ),
    },
    {
      key: 'market',
      run: () => runOptionalStep('插件市场', () => controller.ensureDesktopMarket(), checkCurrent),
    },
    {
      key: 'deepseekTools',
      run: async () => {
        checkCurrent();
        const res = await controller.ensureDeepSeekToolsPlugin();
        checkCurrent();
        return res;
      },
    },
    {
      key: 'remotePlugin',
      run: () => runOptionalStep(
        '远程工作区',
        () => controller.ensureDshRemotePlugin({ enabled: startConfig.remoteWorkspaceEnabled !== false }),
        checkCurrent,
      ),
    },
    {
      key: 'pad',
      run: () => runOptionalStep(
        '悬浮面板',
        () => controller.ensureDshPadPlugin({ skipUserPlugins, disabledPlugins: startConfig.disabledPlugins }),
        checkCurrent,
      ),
    },
  ];

  const out = await runBoundedPrepTasks(tasks, PHASE_B_CONCURRENCY, checkCurrent);
  return assemblePhaseBResults(controller, startConfig, skipUserPlugins, checkCurrent, {
    desktopInstall,
    imRecoverySkip,
    continuousModeRecoverySkip,
    out,
  });
}

/** @param {any} controller @param {string[]} patchFiles @param {Record<string, any>} out @param {boolean} continuousModeRecoverySkip */
function commitContinuousModeBuiltin(controller, patchFiles, out, continuousModeRecoverySkip) {
  const continuousMode = commitOptional(controller, out.continuousMode);
  if (continuousMode?.overlayFile) patchFiles.push(continuousMode.overlayFile);
  if (continuousModeRecoverySkip) {
    controller.skipBuiltin('持续模式', '此组件导致上次启动失败');
  } else if (continuousMode?.ok && continuousMode.overlayFile) {
    controller.dsh.log(continuousMode.added ? '已接入桌面内置持续模式' : '桌面内置持续模式已就绪', 'app');
  }
  return continuousMode;
}

/** @param {any} controller @param {string[]} patchFiles @param {Record<string, any>} out @param {any} desktopInstall @param {boolean} continuousModeRecoverySkip */
function commitCoreBuiltins(controller, patchFiles, out, desktopInstall, continuousModeRecoverySkip) {
  const taskControl = unwrapTaskControl(controller, out.taskControl);
  if (taskControl?.overlayFile) patchFiles.push(taskControl.overlayFile);
  if (taskControl?.ok) controller.dsh.log(taskControl.added ? '已接入桌面任务保护' : '桌面任务保护已就绪', 'app');

  const eng = commitOptional(controller, out.engineeringPolicy);
  if (eng?.overlayFile) patchFiles.push(eng.overlayFile);
  if (eng?.ok && eng.overlayFile) controller.dsh.log(eng.added ? '已接入桌面工程规范' : '桌面工程规范已就绪', 'app');

  const continuousMode = commitContinuousModeBuiltin(controller, patchFiles, out, continuousModeRecoverySkip);

  const platformSession = commitLogged(controller, out.platformSession);
  const sidebarBrowser = commitLogged(controller, out.sidebarBrowser);
  const acpAgents = commitLogged(controller, out.acpAgents);
  if (platformSession?.overlayFile) patchFiles.push(platformSession.overlayFile);
  if (sidebarBrowser?.overlayFile) patchFiles.push(sidebarBrowser.overlayFile);
  recordAcpAgentsResult(controller, acpAgents, patchFiles);
  if (desktopInstall?.overlayFile) patchFiles.push(desktopInstall.overlayFile);
  return { continuousMode };
}

/** @param {any} controller @param {string[]} patchFiles @param {Record<string, any>} out */
function commitOfficeAndUsage(controller, patchFiles, out) {
  const office = commitOptional(controller, out.office);
  if (office?.overlayFile) patchFiles.push(office.overlayFile);
  if (office?.ok && office.disabled) controller.dsh.log('桌面内置 Office 已按环境变量关闭', 'app');
  else if (office?.ok && office.present) controller.dsh.log(office.added ? '已接入桌面内置 Office 组件' : '桌面内置 Office 组件已就绪', 'app');
  else if (office?.warning) controller.dsh.log(office.warning, 'app');

  const usage = commitOptional(controller, out.usage);
  if (usage?.overlayFile) patchFiles.push(usage.overlayFile);
  if (usage?.ok) controller.dsh.log(usage.added ? '已接入桌面内置用量统计' : '桌面内置用量统计已就绪', 'app');
}

/** @param {any} controller @param {string[]} patchFiles @param {Record<string, any>} out @param {boolean} skipUserPlugins @param {boolean} imRecoverySkip */
function commitServiceBuiltins(controller, patchFiles, out, skipUserPlugins, imRecoverySkip) {
  commitOfficeAndUsage(controller, patchFiles, out);

  if (!skipUserPlugins) {
    const search = commitLogged(controller, out.search);
    if (search?.ok !== false && search?.overlayFile) patchFiles.push(search.overlayFile);
  } else {
    controller.dsh.log('跳过用户插件：不预置会话搜索', 'app');
  }

  const im = commitOptional(controller, out.im);
  if (im?.overlayFile) patchFiles.push(im.overlayFile);
  if (imRecoverySkip) controller.skipBuiltin('消息渠道', '此组件导致上次启动失败');
  else if (im?.ok && im.disabled) controller.dsh.log('桌面内置 dsh-im 已按设置关闭', 'app');
  else if (im?.ok) controller.dsh.log(im.added ? '已接入桌面内置 dsh-im（消息渠道）' : '桌面内置 dsh-im 已就绪', 'app');
}

/** @param {any} controller @param {string[]} patchFiles @param {Record<string, any>} out */
function commitRemoteBuiltin(controller, patchFiles, out) {
  const remotePlugin = commitOptional(controller, out.remotePlugin);
  if (remotePlugin?.overlayFile) patchFiles.push(remotePlugin.overlayFile);
  if (remotePlugin?.ok && remotePlugin.disabled) controller.dsh.log('桌面内置 dsh-remote 已按设置关闭', 'app');
  else if (remotePlugin?.ok) controller.dsh.log(remotePlugin.added ? '已接入桌面内置 dsh-remote（远程工作区）' : '桌面内置 dsh-remote 已就绪', 'app');
}

/** @param {any} controller @param {string[]} patchFiles @param {Record<string, any>} out */
function commitCloudV2Builtin(controller, patchFiles, out) {
  const cloudV2 = commitOptional(controller, out.cloudV2);
  if (cloudV2?.overlayFile) patchFiles.push(cloudV2.overlayFile);
  if (cloudV2?.ok && !cloudV2.disabled) {
    controller.dsh.log(cloudV2.added ? '已接入桌面内置 dsh-cloud-v2（云端协同）' : '桌面内置 dsh-cloud-v2 已就绪', 'app');
  }
  return cloudV2;
}

/** @param {any} controller @param {string[]} patchFiles @param {Record<string, any>} out */
function commitFeatureBuiltins(controller, patchFiles, out) {
  const market = commitOptional(controller, out.market);
  if (market?.overlayFile) patchFiles.push(market.overlayFile);
  if (market?.ok) controller.dsh.log('桌面内置插件市场已就绪：设置 → 市场', 'app');

  const whale = commitOptional(controller, out.whale);
  if (whale?.overlayFile) patchFiles.push(whale.overlayFile);
  if (whale?.ok && whale.disabled) controller.dsh.log('桌面内置 dsh-whale 已按设置关闭', 'app');
  else if (whale?.ok) controller.dsh.log(whale.added ? '已接入桌面内置 dsh-whale（鲸鱼娘助理）' : '桌面内置 dsh-whale 已就绪', 'app');

  const cloudV2 = commitCloudV2Builtin(controller, patchFiles, out);

  const deepseekTools = out.deepseekTools;
  if (deepseekTools?.__fatalError) throw deepseekTools.__fatalError;
  if (deepseekTools?.ok === false) throw Object.assign(new Error('DeepSeek 服务接口暂不可用，请稍后重试。'), { detail: deepseekTools.error });

  commitRemoteBuiltin(controller, patchFiles, out);
  return { whale, cloudV2 };
}

/** @param {any} controller @param {Record<string, any>} out */
function commitPadBuiltin(controller, out) {
  const pad = commitOptional(controller, out.pad);
  if (pad?.userProvided) controller.dsh.log('已保留用户安装的 dsh-pad 及其配置', 'app');
  else if (pad?.disabled) controller.dsh.log('dsh-pad 已按用户设置关闭', 'app');
  else if (pad?.ok) controller.dsh.log(pad.added ? '已接入桌面内置 dsh-pad（悬浮面板）' : '桌面内置 dsh-pad 已就绪', 'app');
  return pad?.overlayFile;
}

/**
 * Build post-extract peer relinker for `dsh-continuous-mode` (mirrors `prepareWhalePlugin`).
 * @param {any} controller
 * @param {any} continuousMode
 * @param {boolean} continuousModeRecoverySkip
 * @param {Record<string, any>} out
 * @param {() => void} checkCurrent
 */
function createContinuousModePreparer(controller, continuousMode, continuousModeRecoverySkip, out, checkCurrent) {
  const peerPreExtractFailure = !continuousMode?.ok
    && /^ContinuousMode peers unavailable:/i.test(String(out.continuousMode?.skipped?.reason || ''));
  /** @param {{ harnessRoot?: string }} [opts] */
  return async ({ harnessRoot } = {}) => {
    if (continuousModeRecoverySkip || !harnessRoot) return null;
    if (!continuousMode?.ok && !peerPreExtractFailure) return null;
    if (continuousMode?.ok && continuousMode.peersHarnessRoot && continuousMode.peersHarnessRoot === canonicalHarnessRoot(harnessRoot)) {
      return continuousMode;
    }
    const next = await controller.prepareOptionalBuiltin('持续模式', () => controller.ensureContinuousModePlugin({
      enabled: true,
      harnessRoot,
    }), checkCurrent);
    if (peerPreExtractFailure && next?.ok) {
      controller.skippedBuiltins = controller.skippedBuiltins.filter(
        /** @param {{ label: string }} row */ (row) => row.label !== '持续模式',
      );
      controller.dsh.log(next.added ? '已接入桌面内置持续模式' : '桌面内置持续模式已就绪', 'app');
    }
    return next;
  };
}

/**
 * Build post-extract peer relinker for `dsh-cloud-v2` (mirrors `prepareWhalePlugin`
 * and `createContinuousModePreparer`). Returns `{ ok: false, removeOverlayFile }`
 * on post-extract staging failure so `dsh.js` prunes any invalid Phase B overlay
 * and warns if locked/transferred placement rows exist.
 * @param {any} controller
 * @param {any} cloudV2
 * @param {Record<string, any>} out
 * @param {() => void} checkCurrent
 */
function createCloudV2Preparer(controller, cloudV2, out, checkCurrent) {
  const peerPreExtractFailure = !cloudV2?.ok
    && /^CloudV2 peers unavailable:/i.test(String(out.cloudV2?.skipped?.reason || ''));
  /** @param {{ harnessRoot?: string }} [opts] */
  return async ({ harnessRoot } = {}) => {
    if (!harnessRoot) return null;
    if (!cloudV2?.ok && !peerPreExtractFailure) return null;
    if (cloudV2?.ok && cloudV2.peersHarnessRoot && cloudV2.peersHarnessRoot === canonicalHarnessRoot(harnessRoot)) {
      return cloudV2;
    }
    const next = await controller.prepareOptionalBuiltin('云端协同', () => controller.ensureDshCloudV2Plugin({
      enabled: true,
      harnessRoot,
    }), checkCurrent);
    if (!next?.ok) {
      return {
        ok: false,
        removeOverlayFile: cloudV2?.overlayFile || null,
        error: next?.error || 'cloud-v2 post-extract staging failed',
      };
    }
    if (peerPreExtractFailure) {
      controller.skippedBuiltins = controller.skippedBuiltins.filter(
        /** @param {{ label: string }} row */ (row) => row.label !== '云端协同',
      );
      controller.dsh.log(next.added ? '已接入桌面内置 dsh-cloud-v2（云端协同）' : '桌面内置 dsh-cloud-v2 已就绪', 'app');
    }
    return next;
  };
}

/**
 * Commit Phase B results into `patchFiles`, `skippedBuiltins`, and `dsh.log`
 * in the exact canonical startup order.
 * @param {any} controller
 * @param {Record<string, any>} startConfig
 * @param {boolean} skipUserPlugins
 * @param {() => void} checkCurrent
 * @param {{ desktopInstall: any, imRecoverySkip: boolean, continuousModeRecoverySkip: boolean, out: Record<string, any> }} ctx
 */
function assemblePhaseBResults(controller, startConfig, skipUserPlugins, checkCurrent, { desktopInstall, imRecoverySkip, continuousModeRecoverySkip, out }) {
  /** @type {string[]} */
  const patchFiles = [];
  const { continuousMode } = commitCoreBuiltins(controller, patchFiles, out, desktopInstall, continuousModeRecoverySkip);
  commitServiceBuiltins(controller, patchFiles, out, skipUserPlugins, imRecoverySkip);
  const { whale, cloudV2 } = commitFeatureBuiltins(controller, patchFiles, out);
  const defaultPatchFile = commitPadBuiltin(controller, out);

  const whalePeerPreExtractFailure = !whale?.ok
    && /^Whale peers unavailable:/i.test(String(out.whale?.skipped?.reason || ''));
  /** @param {{ harnessRoot?: string }} [opts] */
  const prepareWhalePlugin = async ({ harnessRoot } = {}) => {
    if (startConfig.whaleAssistantEnabled === false || !harnessRoot) return null;
    if (!whale?.ok && !whalePeerPreExtractFailure) return null;
    if (whale?.ok && whale.peersHarnessRoot && whale.peersHarnessRoot === canonicalHarnessRoot(harnessRoot)) return whale;
    const next = await controller.prepareOptionalBuiltin('鲸鱼娘助理', () => controller.ensureDshWhalePlugin({
      enabled: true,
      harnessRoot,
    }), checkCurrent);
    if (whalePeerPreExtractFailure && next?.ok) {
      controller.skippedBuiltins = controller.skippedBuiltins.filter(
        /** @param {{ label: string }} row */ (row) => row.label !== '鲸鱼娘助理',
      );
      controller.dsh.log(next.added ? '已接入桌面内置 dsh-whale（鲸鱼娘助理）' : '桌面内置 dsh-whale 已就绪', 'app');
    }
    return next;
  };

  const prepareContinuousModePlugin = createContinuousModePreparer(
    controller,
    continuousMode,
    continuousModeRecoverySkip,
    out,
    checkCurrent,
  );
  const prepareCloudV2Plugin = createCloudV2Preparer(controller, cloudV2, out, checkCurrent);

  return { patchFiles, defaultPatchFile, prepareWhalePlugin, prepareContinuousModePlugin, prepareCloudV2Plugin };
}

/**
 * Phase C (serial post-barrier): apply disabled bundle selections before `dsh.start`.
 * @param {any} controller
 * @param {Record<string, any>} startConfig
 * @param {() => void} checkCurrent
 */
function runPhaseCSerialPostBarrier(controller, startConfig, checkCurrent) {
  try {
    // Built-in dsh-cloud-v2 owns placement write protection and must never be disabled by user lists.
    const disabled = controller.applyDisabledBundles(withoutDshCloudV2Aliases(startConfig.disabledPlugins));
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
 * Execute all three startup preparation phases (Phase A serial pre-barrier,
 * Phase B bounded-parallel built-ins, Phase C serial post-barrier).
 * @param {any} controller
 * @param {Record<string, any>} startConfig
 * @param {boolean} skipUserPlugins
 * @param {() => void} checkCurrent
 */
async function prepareStartupPlugins(controller, startConfig, skipUserPlugins, checkCurrent) {
  const { desktopInstall } = await runPhaseASerialPreBarrier(controller, skipUserPlugins, checkCurrent);
  const builtIns = await runPhaseBParallelBuiltins(controller, startConfig, skipUserPlugins, checkCurrent, desktopInstall);
  runPhaseCSerialPostBarrier(controller, startConfig, checkCurrent);
  return builtIns;
}

module.exports = {
  prepareStartupPlugins,
};
