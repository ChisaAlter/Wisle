'use strict';

const path = require('node:path');
const fs = require('node:fs');
const { loadVerifiedManifestFailClosed } = require('./cloud-v2/migration/manifest-importer');
const { SWITCH_STATE_REL, BOTS_DB_REL, LEGACY_STATE_FILES } = require('./cloud-v2/migration/legacy-inventory');
const { tryGetDesktopDshHome } = require('../shared/dsh-home');
const { isPreV2MigrationEnabled, runPreV2MigrationPreflight } = require('./cloud-v2/migration');
const { createCloudV2Foundation } = require('./cloud-v2');
const { app, safeStorage } = require('electron');
const {
  getMainWindow,
  getHarnessWebContents,
  getHarnessOrigin,
  onHarnessOriginChange,
  onMainWindowChange,
  isHarnessLoaded,
  openHarnessSession,
} = require('./window');
const { onHarnessViewEvent } = require('./window-registry');
const { loadConfig, saveConfig } = require('./config');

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
 * Build lazy desktop control bridge extensions wired to the live shared
 * `DecisionCoordinator` + `DeliveryLedger` instance.
 * @param {import('./app-shell-state').ShellState} state
 * @param {any} [taskProtection]
 */
function createDesktopControlExtensions(state, taskProtection) {
  return {
    decisionLedger: (/** @type {any} */ payload) => ensureDecisionLedgerService(state, taskProtection).handleAction(payload),
  };
}

/**
 * Inventory existing cloud installations automatically. On clean installs
 * the environment flag can request a manifest. Legacy files are read-only.
 * @param {import('./dsh').DshManager | null | undefined} dsh
 * @param {import('./cloud-v2/migration').PreV2MigrationOptions & { env?: NodeJS.ProcessEnv }} [options]
 */
async function runPreV2MigrationInventoryIfNeeded(dsh, options = {}) {
  const userDataDir = options.userDataDir !== undefined ? options.userDataDir : app.getPath('userData');
  const home = options.dshHome || tryGetDesktopDshHome();
  if (!home) return { skipped: true, reason: 'no_home' };
  const verified = loadVerifiedManifestFailClosed(home);
  if (verified && !options.force) return { ok: true, status: 'already_completed' };
  const files = [SWITCH_STATE_REL, BOTS_DB_REL, ...LEGACY_STATE_FILES.map((f) => f.relPath)];
  const found = files.some((rel) => fs.existsSync(path.join(home, rel)) ||
    Boolean(userDataDir && fs.existsSync(path.join(userDataDir, rel))));
  if (!found && !isPreV2MigrationEnabled(options.env)) return { skipped: true, reason: 'clean_install' };
  return await runPreV2MigrationPreflight({
    ...options,
    userDataDir,
    log: options.log || ((line, category) => dsh?.log?.(line, category || 'app')),
  });
}

/**
 * Bind the account registry, placement bridge and transfers to the desktop.
 * Resume pending operations after the local host completes its handshake.
 * @param {import('./app-shell-state').ShellState} state
 * @param {import('./dsh').DshManager} dsh
 * @param {any} [taskProtection]
 * @param {import("./dshd-remote").DshdRemote} [remote]
 */
function installCloudV2Foundation(state, dsh, taskProtection, remote) {
  if (state.cloudV2) return state.cloudV2;
  const foundation = createCloudV2Foundation({
    userDataDir: app.getPath('userData'),
    dshHome: tryGetDesktopDshHome() || undefined,
    safeStorage,
    getDaemonBaseUrl: () => dsh.state === 'ready' && !dsh.attached ? dsh.baseUrl : null,
    getDaemonCookie: () => dsh.sessionCookie || '',
    getTrustedOrigins: () => {
      const origin = getHarnessOrigin();
      return origin ? [origin] : [];
    },
    log: (line, category) => dsh.log(line, category || 'app'),
  });
  state.cloudV2 = foundation;
  const stopReturns = remote && require('./dshd-session-returns').connectSessionReturns(foundation, remote);
  state.desktopResources?.cloudV2Ipc?.bindCloudV2?.(foundation);
  const existingHarnessWc = getHarnessWebContents(getMainWindow());
  if (existingHarnessWc) {
    state.desktopResources?.cloudV2Ipc?.bindHarnessWebContents?.(existingHarnessWc);
  }
  onHarnessViewEvent('created', (/** @type {any} */ view) => {
    if (view?.webContents) {
      state.desktopResources?.cloudV2Ipc?.bindHarnessWebContents?.(view.webContents);
    }
  });
  dsh.placementHandshake = foundation.daemonBridge.beginHostHandshake;
  const onReady = () => {
    if (dsh.state !== 'ready' || dsh.attached) return;
    void foundation.reconcileOnBoot().catch((error) => {
      dsh.log('云端交接尚未恢复，请检查本机服务和账号状态。' + (error?.code || ''), 'app');
    });
  };
  dsh.on('state', onReady);
  onReady();
  taskProtection?.onCommitCleanup?.(() => {
    stopReturns?.();
    dsh.off('state', onReady);
    dsh.placementHandshake = null;
    try { foundation.dispose(); } catch { /* already disposed */ }
    if (state.cloudV2 === foundation) state.cloudV2 = null;
  });
  return foundation;
}

/** @param {import('./app-shell-state').ShellState} state @param {import('./dsh').DshManager} dsh @param {unknown} taskProtection @param {import("./dshd-remote").DshdRemote} [remote] */
async function startCloudServices(state, dsh, taskProtection, remote) {
  try {
    const inventory = await runPreV2MigrationInventoryIfNeeded(dsh);
    if ('ok' in inventory && !inventory.ok) throw new Error('云端迁移清单校验失败');
    installCloudV2Foundation(state, dsh, taskProtection, remote);
  } catch (error) {
    // Leave the journal and connection table intact. The Host keeps enforcing
    // its existing placement records independently of desktop cloud startup.
    dsh.log('云端数据无法读取，已暂停切换并保留原文件。本机仍可使用。' +
      (error instanceof Error ? error.name : ''), 'error');
  }
}

module.exports = {
  startCloudServices,
  installApprovalMonitor,
  installStarPrompt,
  installBackgroundDesktop,
  installPluginQuiesceHandler,
  createDesktopControlExtensions,
};
