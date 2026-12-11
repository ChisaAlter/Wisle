'use strict';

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
const { isLauncherPackage } = require('../launcher/product');

/**
 * @param {import('./app-shell-state').ShellState} state
 * @param {import('./dsh').DshManager} dsh
 */
function installApprovalMonitor(state, dsh) {
  const { createApprovalMonitor } = require('./approval-monitor');
  const { getBaseTrayIcon, setTrayBadge } = require('./tray');
  const monitor = createApprovalMonitor({
    getMainWindow,
    openHarnessSession,
    loadConfig,
    getBaseTrayIcon,
    setTrayBadge,
    getSessionCookie: () => dsh.sessionCookie || '',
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
 * @param {{ taskProtection: any, presentNativeMessageBox?: (options: Record<string, any>) => Promise<any>, deepLinks?: any }} deps
 */
function installDesktopCloudRuntime(state, dsh, { taskProtection, presentNativeMessageBox, deepLinks }) {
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

module.exports = {
  installApprovalMonitor,
  installStarPrompt,
  installDesktopCloudRuntime,
  startDesktopCloudRuntime,
  installBackgroundDesktop,
  installPluginQuiesceHandler,
  resolveDesktopCloudCredentials,
  readDesktopCloudStatus,
};
