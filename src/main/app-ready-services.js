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
  onPowerRecovery,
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
 * Select a single scoped connection matching the legacy operation's origin/space/user.
 * @param {import('./cloud-v2/auth/multi-origin-store').OriginConnectionRecord[]} connections
 * @param {string | null} selectedId
 * @param {Record<string, unknown>} op
 */
function matchScopedConnection(connections, selectedId, op) {
  const opSpaceId = typeof op.spaceId === 'string' ? op.spaceId.trim() : '';
  const opOrigin = typeof op.serverOrigin === 'string' ? op.serverOrigin.trim().replace(/\/+$/, '') : '';
  const opUserId = typeof op.userId === 'string' ? op.userId.trim() : '';
  const matches = connections.filter((conn) => {
    if (opOrigin && conn.origin !== opOrigin) return false;
    if (opSpaceId && conn.spaceId && conn.spaceId !== opSpaceId) return false;
    if (opUserId && conn.userId !== opUserId) return false;
    return true;
  });
  return matches.find((c) => c.connectionId === selectedId) || (matches.length === 1 ? matches[0] : null);
}

/**
 * Lazy read-only auth provider for pre-v2 reconciliation. Reads stored tokens
 * strictly scoped to each operation without network refreshes or disk writes,
 * keeping startup inert on boot.
 * @param {string | null | undefined} userDataDir
 * @param {any} safeStorageImpl
 */
function createScopedMigrationAuthProvider(userDataDir, safeStorageImpl) {
  /** @type {ReturnType<typeof import('./cloud-v2/security/keychain-vault').createKeychainVault> | null} */
  let vault = null;
  /** @type {ReturnType<typeof import('./cloud-v2/auth/multi-origin-store').createMultiOriginStore> | null} */
  let store = null;
  /** @param {Record<string, unknown>} op */
  const authProvider = (op) => {
    try {
      if (!userDataDir) return null;
      if (!store) {
        const { createKeychainVault } = require('./cloud-v2/security/keychain-vault');
        const { createMultiOriginStore } = require('./cloud-v2/auth/multi-origin-store');
        vault = createKeychainVault({ userDataDir, safeStorage: safeStorageImpl });
        store = createMultiOriginStore({ userDataDir, vault });
      }
      const candidate = matchScopedConnection(store.listConnections(), store.getSelectedConnectionId(), op);
      if (!candidate) return null;
      const creds = store.getCredentials(candidate.connectionId);
      if (!creds?.accessToken) return null;
      if (typeof creds.expiresAtMs === 'number' && creds.expiresAtMs <= Date.now()) return null;
      return { serverOrigin: candidate.origin, accessToken: creds.accessToken, userId: candidate.userId };
    } catch {
      return null;
    }
  };
  return {
    authProvider,
    dispose: () => { vault?.zeroizeMemoryCache(); },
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
  const scopedAuth = options.authProvider ? null : createScopedMigrationAuthProvider(userDataDir, safeStorage);
  try {
    return await runPreV2MigrationPreflight({
      ...options,
      userDataDir,
      authProvider: options.authProvider || scopedAuth?.authProvider,
      log: options.log || ((line, category) => dsh?.log?.(line, category || 'app')),
    });
  } finally {
    scopedAuth?.dispose();
  }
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
    enableDeviceTunnel: true,
    getDaemonBaseUrl: () => dsh.state === 'ready' && !dsh.attached ? dsh.baseUrl : null,
    getDaemonCookie: () => dsh.sessionCookie || '',
    getTrustedOrigins: () => {
      const origin = getHarnessOrigin();
      return origin ? [origin] : [];
    },
    onFocusMainWindow: () => {
      const win = getMainWindow();
      if (!win || win.isDestroyed?.()) return;
      if (win.isMinimized?.()) win.restore?.();
      win.show?.();
      win.focus?.();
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
    foundation.liveShare?.harnessChanged();
    if (dsh.state !== 'ready' || dsh.attached) return;
    void foundation.reconcileOnBoot().catch((error) => {
      dsh.log('云端交接尚未恢复，请检查本机服务和账号状态。' + (error?.code || ''), 'app');
    });
  };
  dsh.on('state', onReady);
  onReady();
  const stopPowerRecovery = typeof onPowerRecovery === 'function'
    ? onPowerRecovery((eventName) => {
      void foundation.accounts.notifyPowerRecovery?.(eventName)?.catch?.((error) => {
        dsh.log('云端唤醒恢复失败：' + (error instanceof Error ? error.message : String(error)), 'app');
      });
    })
    : null;
  taskProtection?.onCommitCleanup?.(() => {
    stopPowerRecovery?.();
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
    if ('ok' in inventory && !inventory.ok) {
      const code = 'errorCode' in inventory ? inventory.errorCode : inventory.status;
      dsh.log(`云端迁移预检未完成（${code || 'unknown'}），已保留原文件并继续初始化云端基础服务。`, 'app');
    }
  } catch (error) {
    dsh.log('云端迁移预检异常，已保留原文件并继续初始化云端基础服务：' +
      (error instanceof Error ? error.name : ''), 'error');
  }
  try {
    installCloudV2Foundation(state, dsh, taskProtection, remote);
  } catch (error) {
    // Leave the journal and connection table intact. The Host keeps enforcing
    // its existing placement records independently of desktop cloud startup.
    dsh.log('云端数据无法读取，已暂停切换并保留原文件。本机仍可使用。' +
      (error instanceof Error ? error.name : ''), 'error');
  }
}

/**
 * Flush queued `wisle://` deep links into Cloud V2 OAuth callback handling.
 * @param {import('./app-shell-state').ShellState} state
 * @param {{ flush: (handler: (link: import('./deep-link').ParsedWisleDeepLink) => unknown) => Promise<unknown> } | null | undefined} deepLinks
 * @param {import('./dsh').DshManager | null | undefined} [dsh]
 */
function bindCloudDeepLinks(state, deepLinks, dsh) {
  if (!deepLinks) return Promise.resolve([]);
  return deepLinks.flush((link) => {
    if (link.route !== 'auth/callback' || !state.cloudV2?.browserOAuth) return;
    try {
      state.cloudV2.browserOAuth.consumeDeepLink(link.rawUrl);
    } catch (err) {
      dsh?.log?.('云端授权回调无效：' + (err && typeof err === 'object' && 'code' in err ? String(err.code) : ''), 'app');
    }
  });
}

module.exports = {
  startCloudServices,
  bindCloudDeepLinks,
  installApprovalMonitor,
  installStarPrompt,
  installBackgroundDesktop,
  installPluginQuiesceHandler,
  createDesktopControlExtensions,
};
