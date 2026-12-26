'use strict';

const path = require('node:path');
const { pathToFileURL } = require('node:url');
const { LOCAL_MACHINE } = require('./cloud/space-workers');
const { tryGetDesktopDshHome } = require('../shared/dsh-home');
const { resolveProjectSourceDir } = require('./desktop-plugin-installer');
const { app, powerMonitor } = require('electron');
const {
  getMainWindow,
  getHarnessWebContents,
  getHarnessOrigin,
  onHarnessOriginChange,
  onMainWindowChange,
  isHarnessLoaded,
  openHarnessSession,
} = require('./window');
const { loadConfig, saveConfig } = require('./config');
const { currentVersion } = require('./update');

/**
 * Lazily create and share a single main-process SQLite `DecisionCoordinator` +
 * `DeliveryLedger` instance between `approval-monitor` and `/desktop/decision-ledger`.
 * @param {import('./app-shell-state').ShellState} state
 * @param {any} [taskProtection]
 */
function ensureDecisionLedgerService(state, taskProtection) {
  if (state.decisionLedger) return state.decisionLedger;
  const { createDecisionLedgerService } = require('./approval-monitor/decision-ledger-service');
  const dbPath = path.join(app.getPath('userData'), 'decision-ledger.sqlite');
  const service = createDecisionLedgerService({ dbPath });
  state.decisionLedger = service;
  taskProtection?.onCommitCleanup?.(() => {
    try { service.close(); } catch { /* already closed */ }
    if (state.decisionLedger === service) state.decisionLedger = null;
  });
  return service;
}

/**
 * @param {import('./app-shell-state').ShellState} state
 * @param {import('./dsh').DshManager} dsh
 * @param {any} [taskProtection]
 */
function installApprovalMonitor(state, dsh, taskProtection) {
  const { createApprovalMonitor } = require('./approval-monitor');
  const { getBaseTrayIcon, setTrayBadge } = require('./tray');
  const decisionService = ensureDecisionLedgerService(state, taskProtection);
  const monitor = createApprovalMonitor({
    getMainWindow,
    openHarnessSession,
    loadConfig,
    getBaseTrayIcon,
    setTrayBadge,
    getSessionCookie: () => dsh.sessionCookie || '',
    decisionCoordinator: decisionService.coordinator,
    deliveryLedger: decisionService.ledger,
    log: (line) => dsh.log(line, 'app'),
  });
  state.approvalMonitor = monitor;
  monitor.start();
  onHarnessOriginChange((/** @type {string} */ origin) => {
    monitor.setHarnessOrigin(origin, dsh.sessionCookie || '');
  });
  onMainWindowChange((/** @type {any} */ win) => {
    monitor.attachMainWindow(win);
  });
  const existingOrigin = getHarnessOrigin();
  if (existingOrigin) {
    monitor.setHarnessOrigin(existingOrigin, dsh.sessionCookie || '');
  }
}

/**
 * @param {import('./app-shell-state').ShellState} state
 * @param {import('./dsh').DshManager} dsh
 * @param {{ shellOverlays?: any, updateCenterWindow?: any }} deps
 */
function installStarPrompt(state, dsh, { shellOverlays, updateCenterWindow }) {
  const { createStarPromptController } = require('./star-prompt');
  const controller = createStarPromptController({
    loadConfig,
    saveConfig,
    getMainWindow,
    isHarnessLoaded,
    isOverlayBlocked: () => {
      const mainWin = getMainWindow();
      return Boolean(
        state.closingOverlayActive
        || (mainWin && shellOverlays?.input(mainWin)?.blocked)
        || updateCenterWindow?.webContents,
      );
    },
    getHarnessWebContents,
    log: (/** @type {string} */ line) => dsh.log(line, 'app'),
  });
  state.starPrompt = controller;
  onMainWindowChange((/** @type {any} */ win) => {
    if (win) controller.attachMainWindow(win);
    else controller.detachMainWindow();
  });
  const existingMainWin = getMainWindow();
  if (existingMainWin) {
    controller.attachMainWindow(existingMainWin);
  }
}

/**
 * Lazily bind desktop `WhaleDomainCodec` (`sealBotDomainState` / `hydrateBotDomainState`)
 * via dynamic ESM import so Bot switches work in both dev and packaged builds and coordinate
 * local `bot_placement_fences` durable freeze with `fencing-guard.js`.
 * @param {import('./dsh').DshManager} [dsh]
 */
function createDesktopWhaleCodec(dsh) {
  /** @type {Promise<{ codec: any, fencing: any, dbMod: any, botsStoreMod: any }> | null} */
  let loaded = null;
  const loadModules = () => {
    if (!loaded) {
      loaded = (async () => {
        const whaleRoot = resolveProjectSourceDir('vendor', 'dsh-whale')
          || path.resolve(__dirname, '../../vendor/dsh-whale');
        const botsDir = path.join(whaleRoot, 'lib', 'bots');
        const [codec, fencing, dbMod, botsStoreMod] = await Promise.all([
          import(pathToFileURL(path.join(botsDir, 'whale-domain-codec.js')).href),
          import(pathToFileURL(path.join(botsDir, 'fencing-guard.js')).href),
          import(pathToFileURL(path.join(botsDir, 'db.js')).href),
          import(pathToFileURL(path.join(botsDir, 'db-bots-store.js')).href),
        ]);
        return { codec, fencing, dbMod, botsStoreMod };
      })().catch((err) => {
        loaded = null;
        throw err;
      });
    }
    return loaded;
  };
  /** @param {Record<string, any> | undefined} ctx */
  const resolveHome = (ctx) => (typeof ctx?.dshHome === 'string' && ctx.dshHome.trim() ? ctx.dshHome.trim() : tryGetDesktopDshHome());
  /** @param {any} db @param {any} botsStoreMod @param {string} botId @param {any} fence */
  const syncBotPlacementRecord = (db, botsStoreMod, botId, fence) => {
    if (!fence || typeof botsStoreMod?.createBotsStore !== 'function') return;
    const botsStore = botsStoreMod.createBotsStore(db);
    const bot = botsStore.getBot(botId);
    if (!bot) return;
    const hostState = fence.retired ? 'retired' : (fence.frozenOperationId ? 'frozen' : 'active');
    botsStore.updateBot(botId, {
      placement: {
        ...(bot.placement && typeof bot.placement === 'object' ? bot.placement : {}),
        activeHostKind: fence.activeHostKind,
        activeHostId: fence.activeHostId,
        targetInstanceId: fence.targetInstanceId ?? null,
        leaseEpoch: fence.leaseEpoch,
        frozenOperationId: fence.frozenOperationId ?? null,
        retired: Boolean(fence.retired),
        hostState,
        currentRootDigest: fence.currentRootDigest ?? null,
        snapshotRevision: fence.snapshotRevision,
      },
    });
  };
  /** @template T @param {Record<string, any>} ctx @param {(mods: any, db: any) => T} fn */
  const withBotsDb = async (ctx, fn) => {
    const mods = await loadModules();
    const dshHome = resolveHome(ctx);
    if (!dshHome) return null;
    const opened = mods.dbMod.openBotsDatabase({ dshHome });
    try {
      return fn(mods, opened.db);
    } finally {
      opened.close();
    }
  };
  return {
    /** @param {Record<string, any>} ctx */
    async sealBotDomainState(ctx) {
      const { codec, fencing, dbMod, botsStoreMod } = await loadModules();
      const dshHome = resolveHome(ctx);
      if (dshHome && ctx?.botId && ctx?.operationId && typeof fencing?.freezeBotForSwitch === 'function') {
        const opened = dbMod.openBotsDatabase({ dshHome });
        try {
          const fence = fencing.freezeBotForSwitch(opened.db, String(ctx.botId), String(ctx.operationId), Number(ctx.sourceEpoch || 1));
          syncBotPlacementRecord(opened.db, botsStoreMod, String(ctx.botId), fence);
        } catch (err) {
          dsh?.log?.(`bot fencing freeze warning: ${err instanceof Error ? err.message : String(err)}`, 'app');
          throw err;
        } finally {
          opened.close();
        }
      }
      return await codec.sealBotDomainState({ ...ctx, ...(dshHome ? { dshHome } : {}) });
    },
    /** @param {Record<string, any>} ctx */
    async hydrateBotDomainState(ctx) {
      const { codec } = await loadModules();
      const dshHome = resolveHome(ctx);
      return await codec.hydrateBotDomainState({ ...ctx, ...(dshHome ? { dshHome } : {}) });
    },
    /** @param {Record<string, any>} ctx */
    async activateBotPlacement(ctx) {
      if (!ctx?.botId) return null;
      return await withBotsDb(ctx, ({ fencing, botsStoreMod }, db) => {
        const fence = fencing.activateBotPlacement(db, {
          botId: String(ctx.botId),
          activeHostKind: ctx.activeHostKind || 'local',
          activeHostId: ctx.activeHostId || 'local',
          targetInstanceId: ctx.targetInstanceId ?? 'local-desktop',
          leaseEpoch: Number(ctx.leaseEpoch || 1),
          frozenOperationId: null,
          retired: false,
          currentRootDigest: ctx.rootDigest ?? null,
        });
        syncBotPlacementRecord(db, botsStoreMod, String(ctx.botId), fence);
        return fence;
      });
    },
    /** @param {Record<string, any>} ctx */
    async retireBotAfterSwitch(ctx) {
      if (!ctx?.botId || !ctx?.operationId) return null;
      return await withBotsDb(ctx, ({ fencing, botsStoreMod }, db) => {
        const fence = fencing.retireBotAfterSwitch(db, String(ctx.botId), String(ctx.operationId), Number(ctx.nextEpoch || 1), {
          activeHostKind: ctx.activeHostKind || 'cloud',
          activeHostId: ctx.activeHostId || 'cloud',
          targetInstanceId: ctx.targetInstanceId ?? null,
        });
        syncBotPlacementRecord(db, botsStoreMod, String(ctx.botId), fence);
        return fence;
      });
    },
    /** @param {Record<string, any>} ctx */
    async unfreezeBotIfAborted(ctx) {
      if (!ctx?.botId || !ctx?.operationId) return null;
      return await withBotsDb(ctx, ({ fencing, botsStoreMod }, db) => {
        const res = fencing.unfreezeBotIfAborted(db, String(ctx.botId), String(ctx.operationId), Number(ctx.sourceEpoch || 1));
        if (res?.unfrozen && res.fence) {
          syncBotPlacementRecord(db, botsStoreMod, String(ctx.botId), res.fence);
        }
        return res;
      });
    },
  };
}

/**
 * Create main-package Wisle Cloud runtime and bind graceful shutdown on quit commit.
 * @param {import('./app-shell-state').ShellState} state
 * @param {import('./dsh').DshManager} dsh
 * @param {{ remote?: any, taskProtection: any, presentNativeMessageBox?: (options: Record<string, any>) => Promise<any>, deepLinks?: any, isLauncherPackage?: () => boolean }} deps
 */
function installDesktopCloudRuntime(state, dsh, { remote, taskProtection, presentNativeMessageBox, deepLinks, isLauncherPackage }) {
  const { createCloudRuntime } = require('./cloud/cloud-runtime');
  const accountRemote = remote?.on && require('./cloud/account-remote').createAccountRemote({
    remote, getCloud: () => state.cloudRuntime, loadConfig, saveConfig,
  });
  state.cloudRuntime = createCloudRuntime({
    accountRemote,
    userDataDir: app.getPath('userData'),
    clientVersion: currentVersion(),
    presentNativeMessageBox,
    getAllowedProxyOrigin: () => getHarnessOrigin() || null,
    getHarnessOrigin: () => getHarnessOrigin() || null,
    getHarnessCookie: () => dsh.sessionCookie || '',
    isLauncherPackage,
    deepLinkCoordinator: deepLinks,
    whaleCodec: createDesktopWhaleCodec(dsh),
    log: (/** @type {string} */ line) => dsh.log(line, 'app'),
  });
  const stopRemote = accountRemote?.start();
  const onSystemResume = () => {
    void state.cloudRuntime?.handleSystemResume?.().catch((/** @type {any} */ error) => {
      dsh.log(`云账号休眠唤醒恢复失败：${error?.message || String(error)}`, 'app');
    });
  };
  const onSystemSuspend = () => {
    void state.cloudRuntime?.handleSystemSuspend?.().catch((/** @type {any} */ error) => {
      dsh.log(`云账号休眠下线通知失败：${error?.message || String(error)}`, 'app');
    });
  };
  if (powerMonitor && typeof powerMonitor.on === 'function') {
    powerMonitor.on('resume', onSystemResume);
    powerMonitor.on('unlock-screen', onSystemResume);
    powerMonitor.on('suspend', onSystemSuspend);
  }
  const disposeHarnessOriginChange = onHarnessOriginChange((/** @type {string} */ origin) => {
    void state.cloudRuntime?.handleHarnessOriginChange?.(origin)?.catch((/** @type {any} */ error) => {
      dsh.log(`云端共享同步 Harness 地址失败：${error?.message || String(error)}`, 'app');
    });
  });
  taskProtection.onCommitCleanup(() => {
    if (powerMonitor && typeof powerMonitor.removeListener === 'function') {
      powerMonitor.removeListener('resume', onSystemResume);
      powerMonitor.removeListener('unlock-screen', onSystemResume);
      powerMonitor.removeListener('suspend', onSystemSuspend);
    }
    if (typeof disposeHarnessOriginChange === 'function') disposeHarnessOriginChange();
    stopRemote?.();
    return state.cloudRuntime?.stop();
  });
}

/**
 * Start Wisle Cloud runtime asynchronously after the startup windows prepare.
 * @param {import('./app-shell-state').ShellState} state
 * @param {import('./dsh').DshManager} dsh
 */
function startDesktopCloudRuntime(state, dsh) {
  if (!state.cloudRuntime || typeof state.cloudRuntime.start !== 'function') return;
  void state.cloudRuntime.start().catch((/** @type {any} */ error) => {
    dsh.log(`云账号运行时启动失败：${error?.message || String(error)}`, 'error');
  });
}

/**
 * @param {import('./app-shell-state').ShellState} state
 * @param {import('./dsh').DshManager} dsh
 * @param {any} taskProtection
 */
function installBackgroundDesktop(state, dsh, taskProtection) {
  const { createBackgroundDesktopManager } = require('./bg-desktop');
  const manager = createBackgroundDesktopManager({
    loadConfig,
    getUserDataDir: () => app.getPath('userData'),
    getMainWindow,
    getHarnessWebContents: () => getHarnessWebContents(getMainWindow()),
    isPackaged: app.isPackaged,
    resourcesPath: process.resourcesPath,
    log: (/** @type {string} */ line) => dsh.log(line, 'app'),
  });
  state.bgDesktop = manager;
  taskProtection?.onCommitCleanup?.(() => manager.dispose());
  return process.platform === 'win32' ? () => manager.openPanel() : undefined;
}

/**
 * Bind Windows file-handle quiesce callback so plugin uninstall/rollback retries
 * can gracefully stop the running Harness Host before renaming locked modules.
 * @param {import('./dsh').DshManager} dsh
 * @param {any} taskProtection
 */
function installPluginQuiesceHandler(dsh, taskProtection) {
  const { registerHostQuiesceHandler } = require('./marketplace-install');
  registerHostQuiesceHandler(async ({ reason }) => {
    dsh.log(`释放插件文件句柄，准备${reason === 'uninstall-lock' ? '卸载' : '回滚'}前停机…`, 'app');
    await dsh.stop();
  });
  taskProtection?.onCommitCleanup?.(() => registerHostQuiesceHandler(null));
}

/**
 * Lazily forward Mode A host credential resolution to `state.cloudRuntime`.
 * @param {any} state
 * @param {any} payload
 */
async function resolveDesktopCloudCredentials(state, payload) {
  const runtime = state?.cloudRuntime;
  if (!runtime || typeof runtime.handleDesktopCredentialRequest !== 'function') {
    return { ok: true, hit: false };
  }
  return await runtime.handleDesktopCredentialRequest(payload);
}

/**
 * Lazily read current Wisle Cloud sign-in/space/device status from `state.cloudRuntime`.
 * @param {any} state
 */
function readDesktopCloudStatus(state) {
  const runtime = state?.cloudRuntime;
  if (!runtime || typeof runtime.getDesktopCloudStatus !== 'function') {
    return { ok: true, signedIn: false, serverOrigin: null, activeSpaceId: null, deviceId: null };
  }
  return runtime.getDesktopCloudStatus();
}

/**
 * Build lazy desktop control bridge extensions wired to the live shared
 * `DecisionCoordinator` + `DeliveryLedger` and `cloudRuntime` instances.
 * @param {import('./app-shell-state').ShellState} state
 * @param {any} [taskProtection]
 */
function createDesktopControlExtensions(state, taskProtection) {
  return {
    decisionLedger: (/** @type {any} */ payload) => ensureDecisionLedgerService(state, taskProtection).handleAction(payload),
    cloudMachines: (/** @type {any} */ payload) =>
      state.cloudRuntime?.cloudMachines?.(payload) ?? [LOCAL_MACHINE],
    cloudSpaceSession: (/** @type {any} */ payload) =>
      state.cloudRuntime?.cloudSpaceSession?.(payload) ?? { ok: false, offline: true, code: 'NOT_SIGNED_IN', error: '云端未连接，请检查网络或重新登录。' },
    cloudWorkspaceMove: async (/** @type {any} */ payload) => {
      if (!state.cloudRuntime?.moveWorkspace) {
        return { ok: false, code: 'CLOUD_WORKSPACE_MOVE_UNAVAILABLE', error: 'cloudRuntime is unavailable' };
      }
      return await state.cloudRuntime.moveWorkspace(payload);
    },
    cloudBilling: (/** @type {any} */ payload) => {
      if (!state.cloudRuntime?.handleCloudBilling) {
        return { ok: false, code: 'CLOUD_BILLING_UNAVAILABLE', error: 'cloudRuntime is unavailable' };
      }
      const res = state.cloudRuntime.handleCloudBilling(payload);
      if (payload?.action === 'reserve' && res?.ok && res?.reservation && state.cloudRuntime.workerMetering?.trackRun) {
        state.cloudRuntime.workerMetering.trackRun({
          dispatchId: res.reservation.dispatchId,
          hardCapUsd: res.reservation.estimatedUsd,
          reservationId: res.reservation.reservationId,
        });
      }
      return res;
    },
    cloudWorkerMetering: async (/** @type {any} */ payload) => {
      if (!state.cloudRuntime?.workerMetering) {
        return { ok: false, code: 'CLOUD_METERING_UNAVAILABLE', error: 'cloudRuntime workerMetering is unavailable' };
      }
      return await state.cloudRuntime.workerMetering.ingestMeteringEvent(payload);
    },
  };
}

module.exports = {
  installApprovalMonitor,
  installStarPrompt,
  installDesktopCloudRuntime,
  startDesktopCloudRuntime,
  installBackgroundDesktop,
  installPluginQuiesceHandler,
  resolveDesktopCloudCredentials,
  readDesktopCloudStatus,
  createDesktopControlExtensions,
};
