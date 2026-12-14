'use strict';

const path = require('node:path');
const { LOCAL_MACHINE } = require('./cloud/space-workers');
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
 * Create main-package Wisle Cloud runtime and bind graceful shutdown on quit commit.
 * @param {import('./app-shell-state').ShellState} state
 * @param {import('./dsh').DshManager} dsh
 * @param {{ taskProtection: any, presentNativeMessageBox?: (options: Record<string, any>) => Promise<any>, deepLinks?: any, isLauncherPackage?: () => boolean }} deps
 */
function installDesktopCloudRuntime(state, dsh, { taskProtection, presentNativeMessageBox, deepLinks, isLauncherPackage }) {
  const { createCloudRuntime } = require('./cloud/cloud-runtime');
  state.cloudRuntime = createCloudRuntime({
    userDataDir: app.getPath('userData'),
    clientVersion: currentVersion(),
    presentNativeMessageBox,
    getAllowedProxyOrigin: () => getHarnessOrigin() || null,
    isLauncherPackage,
    deepLinkCoordinator: deepLinks,
    log: (/** @type {string} */ line) => dsh.log(line, 'app'),
  });
  const onSystemResume = () => {
    void state.cloudRuntime?.handleSystemResume?.().catch((/** @type {any} */ error) => {
      dsh.log(`云账号休眠唤醒恢复失败：${error?.message || String(error)}`, 'app');
    });
  };
  if (powerMonitor && typeof powerMonitor.on === 'function') {
    powerMonitor.on('resume', onSystemResume);
    powerMonitor.on('unlock-screen', onSystemResume);
  }
  taskProtection.onCommitCleanup(() => {
    if (powerMonitor && typeof powerMonitor.removeListener === 'function') {
      powerMonitor.removeListener('resume', onSystemResume);
      powerMonitor.removeListener('unlock-screen', onSystemResume);
    }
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
      state.cloudRuntime?.cloudSpaceSession?.(payload) ?? { ok: false, offline: true, code: 'NOT_SIGNED_IN', error: '云端未连接。' },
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
