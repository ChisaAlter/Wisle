'use strict';

require('../shared/vendor-module-loader').installVendorModuleHooks();

// Slim launcher package entry. This process never loads the harness/vendor
// runtime: the desktop app is a separately installed product this launcher
// downloads, installs, updates, starts, and probes. Only the launcher window
// and the launcher IPC surface exist here.

const { app, dialog, Notification } = require('electron');
// Respect OS GPU power policy by default; opt in to discrete GPU only when explicitly requested.
if (process.env.DSHD_FORCE_HIGH_PERF_GPU === '1') {
  app.commandLine.appendSwitch('force_high_performance_gpu');
}
const { systemNotificationsSupported } = require('../main/system-notifications');
const { LAUNCHER_NAME, LEGACY_LAUNCHER_USER_DATA, preserveUserDataPath } = require('../shared/product-identity');
const { plainReleaseNotes } = require('../shared/release-notes');
preserveUserDataPath(app, LEGACY_LAUNCHER_USER_DATA);
app.setName(LAUNCHER_NAME);

const fs = require('fs');
const path = require('path');

// Packaged GUI processes have no console: fatal failures must leave a trace.
/** @type {(line: string) => void} */
let trace = () => {};
// A fatal failure is answered with a crash report and an exit, never an error box.
/** @type {(error: unknown) => void} */
let exitAfterReport = () => app.exit(1);
try {
  const logDir = path.join(app.getPath('userData'), 'logs');
  fs.mkdirSync(logDir, { recursive: true });
  const logFile = path.join(logDir, 'main.log');
  const write = (/** @type {string} */ line) => {
    try { fs.appendFileSync(logFile, `${new Date().toISOString()} ${line}\n`); } catch { /* The emergency logger cannot report its own disk failure recursively. */ }
  };
  trace = write;
  const { createMainFailureReporter } = require('../main/crash-report');
  const reportFailure = createMainFailureReporter({
    directory: () => path.join(app.getPath('logs'), 'crash'),
    isReady: () => app.isReady(),
    describeApp: () => ({
      name: LAUNCHER_NAME,
      version: app.getVersion(),
      platform: process.platform,
      arch: process.arch,
      electron: process.versions.electron || '',
      node: process.versions.node || '',
      locale: app.isReady() ? app.getLocale() : '',
    }),
  });
  exitAfterReport = (error) => {
    const timer = setTimeout(() => app.exit(1), 3000);
    void Promise.resolve(reportFailure(error)).finally(() => {
      clearTimeout(timer);
      app.exit(1);
    });
  };
  let fatalReported = false;
  process.on('uncaughtException', (error) => {
    write(`uncaughtException: ${error && error.stack ? error.stack : error}`);
    // A log-only handler would leave a window-less zombie: fail visible.
    if (fatalReported) {
      app.exit(1);
      return;
    }
    fatalReported = true;
    exitAfterReport(error);
  });
  process.on('unhandledRejection', (reason) => {
    write(`unhandledRejection: ${reason instanceof Error && reason.stack ? reason.stack : reason}`);
  });
} catch { /* Logging initialization must not prevent the launcher from showing its diagnostics UI. */ }
const { applyDevDockIcon, getLauncherWindow, prepareLauncher, showLauncher, sendToLauncher } = require('../main/window');
const { watchSystemTheme } = require('../main/chrome');
const { loadConfig, saveConfig } = require('../main/config');
const { hideOnClose } = require('../main/close-behavior');
const ipcComponents = require('../main/ipc-components');
const { createLauncherTray } = require('./tray');
const { desktopStateDir } = require('../launcher/product');
const {
  setDesktopDshHome,
  sanitizePackagedDshHomeEnv,
} = require('../shared/dsh-home');
const {
  recoverInterruptedImport,
  readImportJournal,
  journalIsBlocked,
} = require('../main/data-import');
const importGuard = require('../main/import-guard');
const { recoverPendingDeltas, DeltaApplyError } = require('../launcher/delta/apply');
const {
  installedInfo,
  checkDesktopUpdate,
  installRuntime,
  startExternalDesktop,
} = require('../launcher/runtime-install');
const {
  runColdStartGate,
  createParkedUpdateDrainer,
  presentUpdateAsk,
} = require('../main/launcher-gate');
const { registerSlimIpc } = require('./ipc');
const {
  createLauncherEvents,
  shouldQuitWithoutWindows,
  needsWindowFallback,
} = require('./lifecycle');
const { createLauncherConfirm } = require('../launcher/launcher-confirm');

let quitting = false;
let launcherReady = false;
let pendingOpenLauncher = false;
/** @type {import('electron').Tray | null} */
let tray = null;
/**
 * @type {{
 *   rollbackIncomplete: boolean,
 *   installPath: string,
 *   code: string,
 *   message: string,
 *   stagingDirs: string[],
 *   failed: Array<{ stagingDir: string, errors: Array<{ path: string, step: string, error: string }> }>,
 * } | null}
 */
let deltaRecoveryState = null;

function contributeDeltaRecoveryStatus() {
  return deltaRecoveryState ? { deltaRecovery: deltaRecoveryState } : null;
}

function blockedStartError() {
  if (typeof readImportJournal !== 'function') {
    return null;
  }
  try {
    const journal = readImportJournal(desktopStateDir(app));
    if (journalIsBlocked(journal)) {
      return { ok: false, error: 'import-recovery-blocked', pendingTxns: journal.pendingTxns || [] };
    }
  } catch {
    return { ok: false, error: 'import-recovery-blocked' };
  }
  return null;
}

// Launcher-owned confirmations (update ask, unverified installer) render as
// the renderer's app-confirm card via this bridge; a null answer falls back
// to the native messagebox so a dead window can never silently authorize.
const launcherConfirm = createLauncherConfirm({ getWindow: getLauncherWindow });

function quitApp() {
  quitting = true;
  app.quit();
}

// Close hides to the tray (A5): supervised components keep running while the
// window is hidden, and before-quit is still what tears them down on a real
// quit. If the tray could not be created we must not strand a windowless
// process — fall through to the default close.
function isEnLocale() {
  return String(loadConfig().locale || '').toLowerCase().startsWith('en');
}

function supervisedComponentsLabel(locale = loadConfig().locale) {
  try {
    const snap = ipcComponents.contributeStatus()?.components;
    const { isPidAlive } = require('../launcher/components/lifecycle');
    const running = Array.isArray(snap) ? snap.filter((c) => {
      if (!c) return false;
      if (c.ownership === 'external') return false;
      if (c.ownership === 'external-ui-companion') {
        return Boolean(c.companionPid && isPidAlive(c.companionPid));
      }
      if (c.ownership === 'managed' || c.ownership === 'managed-shared-config') {
        return c.state === 'running' && (!c.pid || isPidAlive(c.pid));
      }
      return c.state === 'running' && (!c.pid || isPidAlive(c.pid));
    }).length : 0;
    if (String(locale || '').toLowerCase().startsWith('en')) {
      return running > 0 ? `Components running: ${running}` : 'No components running';
    }
    return running > 0 ? `运行中的组件：${running} 个` : '暂无运行中的组件';
  } catch {
    return undefined;
  }
}

/** @param {import('electron').BrowserWindow} win */
function bindLauncherClose(win) {
  win.on('close', (event) => {
    if (quitting || !tray || !hideOnClose(loadConfig(), quitting)) {
      return;
    }
    event.preventDefault();
    win.hide();
    // First hide only: explain where the window went. Persisted under the
    // launcher config; written via saveConfig (not the renderer whitelist).
    try {
      if (!loadConfig().trayHintShown && systemNotificationsSupported(Notification)) {
        const isMac = typeof process !== 'undefined' && process.platform === 'darwin';
        const isEn = String(loadConfig()?.locale || '').toLowerCase().startsWith('en');
        new Notification({
          title: isEn
            ? (isMac ? 'Minimized to menu bar' : 'Minimized to system tray')
            : (isMac ? '已最小化到菜单栏' : '已最小化到系统托盘'),
          body: isEn
            ? (isMac
              ? 'Click the menu bar icon to reopen the launcher, or quit from its menu.'
              : 'Click the system tray icon to reopen the launcher, or right-click to quit.')
            : (isMac
              ? '点击菜单栏图标可重新打开，在其菜单中可完全退出。'
              : '点击托盘图标可重新打开启动器，右键可完全退出。'),
        }).show();
        saveConfig({ trayHintShown: true });
      }
    } catch (error) {
      trace(`tray hint failed: ${error instanceof Error && error.message ? error.message : String(error)}`);
    }
  });
}

/** @param {{tag?: string, latest?: string} | null | undefined} info */
async function confirmUnverified(info) {
  const isEn = isEnLocale();
  const ver = info?.tag || info?.latest || '';
  const title = isEn ? 'Unverified installer' : '安装包无法验证';
  const message = isEn
    ? `Release ${ver} has no checksum file, so integrity can’t be verified and installing carries security risks.`
    : `版本 ${ver} 缺少验证文件，无法验证完整性，安装存在风险。`;
  const confirmText = isEn ? 'Install anyway' : '仍要安装';
  const cancelText = isEn ? 'Cancel' : '取消';
  const bridged = await launcherConfirm.ask({
    title,
    body: message,
    confirmText,
    cancelText,
    danger: true,
  });
  if (bridged !== null) {
    return bridged;
  }
  const result = await dialog.showMessageBox(getLauncherWindow() || undefined, {
    type: 'warning',
    buttons: [confirmText, cancelText],
    defaultId: 1,
    cancelId: 1,
    title,
    message,
    noLink: true,
  });
  return result.response === 0;
}

/** @param {{latest?: string, version?: string, notes?: unknown}} check */
async function confirmUpdateAsk(check) {
  const isEn = isEnLocale();
  const notes = plainReleaseNotes(check?.notes);
  const ver = check.latest || check.version || '';
  const title = isEn ? 'Update available' : '发现新版本';
  const question = isEn ? `Update to ${ver}?` : `更新到 ${ver}？`;
  const body = question
    + (isEn
      ? '\nThe launcher will download the full installer. Incremental updates are available inside the installed desktop app.'
      : '\n启动器将下载完整安装包。增量更新可在已安装的桌面端中选择。')
    + (notes ? `\n\n${notes}` : '');
  const confirmText = isEn ? 'Full download' : '完整下载';
  const cancelText = isEn ? 'Later' : '稍后';
  const bridged = await launcherConfirm.ask({
    title,
    body,
    confirmText,
    cancelText,
  });
  if (bridged !== null) {
    return bridged;
  }
  const result = await dialog.showMessageBox(getLauncherWindow() || undefined, {
    type: 'question',
    buttons: [confirmText, cancelText],
    defaultId: 0,
    cancelId: 1,
    title,
    message: question,
    detail: notes || undefined,
    noLink: true,
  });
  return result.response === 0;
}

// The cold-start install path is the runtime install lane: the launcher
// stays alive, the installer runs elevated, and the registration settles by
// polling rather than by this process quitting.
/**
 * @param {(payload: unknown) => void} onProgress
 * @param {{tag?: string, route?: string} | undefined} check
 */
async function gateInstallUpdate(onProgress, check) {
  const blocked = blockedStartError();
  if (blocked) {
    return {
      ok: false,
      status: 'error',
      error: blocked.error,
      message: '存在尚未恢复的数据导入任务，已阻止安装。请先完成数据导入恢复。',
      pendingTxns: blocked.pendingTxns,
    };
  }
  const guard = importGuard.acquireMaintenance('install');
  if (!guard) {
    return {
      ok: false,
      error: 'operation-in-progress',
      status: 'error',
      message: '已有其他任务正在进行，请等待完成后再试。',
    };
  }
  try {
    return await installRuntime(
      check ? { tag: check.tag, route: check.route } : {},
      onProgress,
      { confirmUnverified, expectedCheck: check },
    );
  } finally {
    importGuard.releaseMaintenance(guard);
  }
}

/**
 * @param {unknown} error
 * @param {string} installPath
 */
function extractDeltaRecoveryFailure(error, installPath) {
  if (!(error instanceof DeltaApplyError)) {
    return null;
  }
  const detail = error.detail && typeof error.detail === 'object' ? error.detail : {};
  if (error.rollbackIncomplete !== true && detail.rollbackIncomplete !== true) {
    return null;
  }
  const failed = Array.isArray(detail.failed) ? detail.failed : [];
  /** @type {string[]} */
  const stagingDirs = failed
    .map((/** @type {{ stagingDir?: unknown }} */ item) => item?.stagingDir)
    .filter((/** @type {unknown} */ dir) => typeof dir === 'string' && Boolean(dir));
  if (stagingDirs.length === 0 && typeof detail.stagingDir === 'string' && detail.stagingDir) {
    stagingDirs.push(detail.stagingDir);
  }
  return {
    rollbackIncomplete: true,
    installPath,
    code: error.code || 'apply-failed',
    message: error.message || String(error),
    stagingDirs,
    failed,
  };
}

function runStartupDeltaRecovery() {
  /** @type {{ installPath?: string } | null | undefined} */
  let installed = null;
  try {
    installed = installedInfo({ fresh: true });
    if (installed?.installPath) {
      const res = recoverPendingDeltas(installed.installPath);
      deltaRecoveryState = null;
      if (res.recovered > 0) {
        trace(`delta-recover restored ${res.recovered} interrupted transaction(s)`);
      }
    }
  } catch (error) {
    const failure = extractDeltaRecoveryFailure(error, installed?.installPath || '');
    if (failure) {
      deltaRecoveryState = failure;
      const dirsLabel = failure.stagingDirs.length > 0 ? ` retained=[${failure.stagingDirs.join(', ')}]` : '';
      const line = `delta-recover rollbackIncomplete: ${failure.message}${dirsLabel}`;
      trace(line);
      console.error(`[launcher] ${line}`);
      return;
    }
    trace(`delta-recover failed: ${error instanceof Error ? error.message : String(error)}`);
  }
}

function launcherVisible() {
  const win = getLauncherWindow();
  return Boolean(win && !win.isDestroyed() && win.isVisible());
}

const boundLauncherWindows = new WeakSet();

/**
 * Attach close-to-tray and show listeners once per created launcher BrowserWindow.
 * @param {import('electron').BrowserWindow | null | undefined} win
 */
function attachLauncherWindowListeners(win) {
  if (!win || win.isDestroyed() || boundLauncherWindows.has(win)) {
    return;
  }
  boundLauncherWindows.add(win);
  bindLauncherClose(win);
  // A visible launcher is the only surface allowed to consume a parked
  // late update check.
  win.on('show', () => {
    void drainParkedUpdateCheck.drain({ generation: win });
  });
}

async function openLauncher() {
  const prepared = await prepareLauncher();
  attachLauncherWindowListeners(prepared);
  const win = await showLauncher();
  attachLauncherWindowListeners(win);
  void drainParkedUpdateCheck.drain({ generation: win });
  return win;
}

function requestOpenLauncher() {
  if (quitting) return;
  if (!launcherReady) {
    pendingOpenLauncher = true;
    return;
  }
  void openLauncher().catch((error) => {
    trace(`openLauncher failed: ${error instanceof Error ? error.message : String(error)}`);
  });
}

const drainParkedUpdateCheck = createParkedUpdateDrainer({
  readConfig: () => loadConfig(),
  isVisible: launcherVisible,
  isQuitting: () => quitting,
  isCurrentGeneration: (generation) => (
    generation === undefined || (getLauncherWindow() === generation && launcherVisible())
  ),
  log: (message) => console.error(`[launcher] ${message}`),
  present: (check, { generation }) => presentUpdateAsk({
    config: loadConfig(),
    isPackaged: app.isPackaged,
    check,
    confirmUpdate: confirmUpdateAsk,
    installUpdate: gateInstallUpdate,
    openLauncher,
    sendToLauncher,
    alreadyVisible: true,
    shouldContinue: () => {
      if (quitting) return false;
      const win = getLauncherWindow();
      return Boolean(win && win.isVisible() && (generation === undefined || generation === win));
    },
  }),
});

const { bootstrapSingleInstance } = require('../shared/single-instance-bootstrap');
const { gotLock } = bootstrapSingleInstance({
  app,
  processObj: process,
  isLauncherPackage: () => true,
  registerEvents: createLauncherEvents({ isQuitting: () => quitting }),
  showForeground: requestOpenLauncher,
  log: (message) => trace(message),
});
if (gotLock) {

  app.on('before-quit', () => {
    quitting = true;
    if (tray) {
      tray.destroy();
      tray = null;
    }
  });

  app.on('window-all-closed', () => {
    if (shouldQuitWithoutWindows({
      platform: process.platform,
      quitting,
      hasTray: Boolean(tray),
      hideOnClose: hideOnClose(loadConfig(), quitting),
    })) {
      quitApp();
    }
  });

  app.whenReady().then(async () => {
    trace('whenReady');
    applyDevDockIcon?.(app);
    const homeEnv = sanitizePackagedDshHomeEnv({ isPackaged: app.isPackaged });
    if (homeEnv.dropped) {
      console.error(`[launcher] 忽略继承的 DSHD_HOME=${homeEnv.value}（packaged 下需要 DSHD_ALLOW_ENV_HOME=1）`);
    }
    // The launcher keeps its own userData (own config + own single-instance
    // lock); dsh-home, the plugin profiles and the import/last-start journal
    // are the runtime's state, so they point at the desktop home explicitly.
    const desktopDir = desktopStateDir(app);
    fs.mkdirSync(setDesktopDshHome(path.join(desktopDir, 'dsh-home')), { recursive: true });

    trace(`dsh-home=${path.join(desktopDir, 'dsh-home')}`);

    // Window chrome IPC binds inside attachIntegratedChrome on window create.
    watchSystemTheme({});
    registerSlimIpc({
      launcherConfirm,
      statusContributors: [contributeDeltaRecoveryStatus],
    });
    trace('ipc-registered');

    const win = await prepareLauncher();
    trace('launcher-prepared');
    try {
      tray = createLauncherTray({
        onShow: () => requestOpenLauncher(),
        onQuit: quitApp,
        toolTip: LAUNCHER_NAME,
        statusLabel: supervisedComponentsLabel,
        locale: () => loadConfig().locale,
      });
    } catch (error) {
      trace(`tray create failed: ${error instanceof Error && error.stack ? error.stack : String(error)}`);
    }
    attachLauncherWindowListeners(win);

    runStartupDeltaRecovery();

    let shouldOpenLauncher = false;
    /** @type {{ outcome?: string } | null | undefined} */
    let gateResult;
    try {
      gateResult = await runColdStartGate({
        config: loadConfig(),
        userDataDir: desktopDir,
        isPackaged: app.isPackaged,
        checkUpdate: () => checkDesktopUpdate(),
        confirmUpdate: confirmUpdateAsk,
        installUpdate: gateInstallUpdate,
        openLauncher,
        sendToLauncher,
        recoverInterruptedImport: () => recoverInterruptedImport({ userDataDir: desktopDir }),
        startDesktop: () => startExternalDesktop(),
        log: /** @type {(line: string, level?: string) => void} */ ((line, level) => {
          trace(`gate:${line}`);
          (level === 'error' ? console.error : console.log)(`[launcher] ${line}`);
        }),
      });
      trace('gate-done');
    } finally {
      launcherReady = true;
      shouldOpenLauncher = pendingOpenLauncher;
      pendingOpenLauncher = false;
    }
    const fallbackOpen = needsWindowFallback({
      quitting,
      hasTray: Boolean(tray),
      visible: launcherVisible(),
      outcome: gateResult?.outcome,
    });
    if ((shouldOpenLauncher || fallbackOpen) && !quitting) {
      await openLauncher();
    }
  }).catch((error) => {
    trace(`whenReady chain failed: ${error instanceof Error && error.stack ? error.stack : String(error)}`);
    // Never strand a hidden window-less process: leave a crash report and exit.
    exitAfterReport(error);
  });
}

module.exports = {
  gateInstallUpdate,
  confirmUpdateAsk,
  confirmUnverified,
  runStartupDeltaRecovery,
  contributeDeltaRecoveryStatus,
  supervisedComponentsLabel,
};
