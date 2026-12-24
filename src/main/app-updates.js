'use strict';

const { app } = require('electron');
const { pathToFileURL } = require('node:url');
const { loadConfig } = require('./config');
const { checkUpdate, updateDownloadMethods, currentVersion } = require('./update');
const { plainReleaseNotes, releaseNotesTabs } = require('../shared/release-notes');
const { normalizeLocale, t } = require('../shared/shell-i18n');
const { isLauncherPackage } = require('../launcher/product');
const { checkDesktopUpdate, startExternalDesktop } = require('../launcher/runtime-install');
const {
  runColdStartGate: runLauncherColdStartGate,
  createParkedUpdateDrainer,
  presentUpdateAsk,
} = require('./launcher-gate');
const { recoverInterruptedImport, readImportJournal, journalIsBlocked } = require('./data-import');
const { UpdateAttention } = require('./update-attention');
const { UpdateCenterWindow } = require('./update-center/ipc');
const { currentTheme } = require('./chrome');
const { rendererFile } = require('./paths');
const { getMainWindow, getLauncherWindow, sendToLauncher } = require('./window');

/**
 * @param {object} deps
 * @param {import('./app-shell-state').ShellState} deps.state
 * @param {{ log: (line: string, level?: string) => void }} deps.dsh
 * @param {import('./update-overlay').UpdateOverlays} deps.shellOverlays
 * @param {() => import('./update-dialog').ShellConfirmDialog} deps.shellConfirm
 * @param {(parent: any, options: Record<string, any>) => Promise<any>} deps.confirmDialog
 * @param {(options?: Record<string, any>) => Promise<any>} deps.openLauncher
 * @param {() => void} deps.showForeground
 * @param {(options?: Record<string, any>) => Promise<any>} deps.startDesktopFromLauncher
 */
function createUpdateFlow({
  state,
  dsh,
  shellOverlays,
  shellConfirm,
  confirmDialog,
  openLauncher,
  showForeground,
  startDesktopFromLauncher,
}) {
  const currentLocale = () => normalizeLocale(loadConfig()?.locale);

  const updateAttention = new UpdateAttention(() => (
    typeof currentLocale === 'function' && typeof t === 'function'
      ? {
          title: t('main.update.availableTitle', undefined, currentLocale()),
          body: t('main.update.availableBody', undefined, currentLocale()),
        }
      : { title: '发现新版本', body: '回到窗口查看新版本更新说明。' }
  ));

  /**
   * @param {any} win
   */
  function returnToUpdateConfirmation(win) {
    if (win.isDestroyed()) return;
    if (win.isMinimized()) win.restore();
    win.show();
    win.focus();
    shellConfirm().focus();
  }

  const updateReadyAttention = new UpdateAttention(() => (
    typeof currentLocale === 'function' && typeof t === 'function'
      ? {
          title: t('main.update.readyTitle', undefined, currentLocale()),
          body: t('main.update.readyBody', undefined, currentLocale()),
        }
      : { title: '更新已就绪', body: '下载完成，回到窗口点击安装。' }
  ));
  const updateCenterWindow = new UpdateCenterWindow({
    overlays: shellOverlays,
    preload: require('node:path').join(__dirname, '..', 'preload', 'update-center.js'),
    page: pathToFileURL(rendererFile('update-center.html')).href,
    theme: () => currentTheme(),
    locale: currentLocale,
    isMaximized: (win) => require('./chrome').isEffectivelyMaximized(win),
  });

  const MAX_OPEN_UPDATE_CENTER_ATTEMPTS = 20;

  /**
   * Open the update center over `parent`, or the first visible shell window.
   * @param {any} [parent]
   * @param {number} [attempts]
   */
  function openUpdateCenter(parent, attempts = 0) {
    if (state.quitting || state.stoppingForQuit) return;
    const target = [parent, getMainWindow(), getLauncherWindow()]
      .find((win) => win && !win.isDestroyed() && win.isVisible());
    if (!target) {
      if (attempts >= MAX_OPEN_UPDATE_CENTER_ATTEMPTS) return;
      showForeground();
      const timer = setTimeout(() => openUpdateCenter(undefined, attempts + 1), 300);
      timer.unref?.();
      return;
    }
    updateCenterWindow.open(target);
  }

  // Keep the full release notes in the update dialog's reading region.
  /**
   * @param {Record<string, any>} check
   */
  function updateAskDetail(check) {
    return plainReleaseNotes(check?.notes) || t('main.update.noNotes', undefined, currentLocale());
  }

  /**
   * @param {Record<string, any>} check
   */
  async function updateAskOptions(check) {
    const loc = typeof currentLocale === 'function' ? currentLocale() : 'zh-CN';
    const isEn = loc === 'en';
    const downloadMethods = await updateDownloadMethods(check);
    if (isLauncherPackage()) {
      downloadMethods[0].disabledReason = isEn
        ? 'Use incremental updates from the installed Desktop app.'
        : '请在已安装的桌面端中使用增量更新。';
    }
    const latest = check.latest || check.version || '';
    const current = check.current || currentVersion();
    return {
      type: 'question',
      buttons: isEn ? ['Download & Update', 'Later'] : ['下载并更新', '稍后'],
      defaultId: 0,
      cancelId: 1,
      title: isEn ? 'New version available' : '发现新版本',
      message: isEn ? `Update to v${latest}` : `更新到 v${latest}`,
      kind: 'update',
      locale: loc,
      context: isEn ? `Current version v${current} → v${latest}` : `当前版本 v${current} → v${latest}`,
      detail: updateAskDetail(check),
      detailTabs: releaseNotesTabs(check?.notes),
      downloadMethods,
      noLink: true,
    };
  }

  // Slim-package cold start talks to the managed runtime: route-aware checks,
  // installs that keep the launcher alive, and external process start.
  /**
   * @param {any} onProgress
   * @param {Record<string, any>} check
   */
  async function gateInstallUpdate(onProgress, check) {
    await state.commandManager?.idle?.();
    state.updateInstalling = true;
    try {
      return await state.desktopResources.launcher.installUpdate(onProgress, {
        confirmUnverified: confirmUnverifiedColdStart,
        expectedCheck: check,
        downloadMode: check?.downloadMode,
      });
    } finally {
      state.updateInstalling = false;
    }
  }

  /**
   * Cold-start twin of the ipc.js unverified-install confirmation.
   * @param {any} info
   * @param {any} [parent]
   */
  async function confirmUnverifiedColdStart(info, parent = getLauncherWindow()) {
    const loc = currentLocale();
    const isEn = loc === 'en';
    const ver = info?.tag || info?.latest || '';
    const result = await confirmDialog(parent, {
      type: 'warning',
      buttons: isEn ? ['Install anyway', 'Cancel'] : ['仍要安装', '取消'],
      defaultId: 1,
      cancelId: 1,
      dangerIds: [0],
      locale: loc,
      title: isEn ? 'Unverified installer' : '安装包无法验证',
      message: isEn
        ? `Version ${ver} has no checksum file, so its integrity can’t be verified. Install anyway?`
        : `版本 ${ver} 缺少验证文件，无法确认安装包安全。仍要安装吗？`,
      noLink: true,
    });
    return result.response === 0;
  }

  /**
   * @param {Record<string, any>} [options]
   */
  function runColdStartGate(options = {}) {
    const userDataDir = app.getPath('userData');
    const launcherPackage = isLauncherPackage();
    return runLauncherColdStartGate({
      config: loadConfig(),
      userDataDir,
      isPackaged: app.isPackaged,
      // The update center checks and downloads in the background; the cold
      // start never waits for or asks about updates in the desktop package.
      checkUpdate: launcherPackage
        ? () => checkDesktopUpdate()
        : async () => ({ status: 'none' }),
      installUpdate: gateInstallUpdate,
      confirmUpdate: async (/** @type {any} */ check) => {
        const win = getLauncherWindow();
        if (win && !win.isDestroyed() && !win.isFocused()) {
          updateAttention.ready(String(check.latest || check.version || 'update'), win, shellConfirm().window,
            () => returnToUpdateConfirmation(win));
        }
        const result = await confirmDialog(win, await updateAskOptions(check));
        updateAttention.clear();
        if (result.response === 0) check.downloadMode = result.downloadMode;
        return result.response === 0;
      },
      openLauncher: () => openLauncher(options),
      sendToLauncher,
      recoverInterruptedImport: () => recoverInterruptedImport({ userDataDir }),
      readImportJournal,
      journalIsBlocked,
      startDesktop: launcherPackage
        ? () => startExternalDesktop()
        : () => startDesktopFromLauncher(options),
      log: /** @type {any} */ ((/** @type {any} */ line, /** @type {any} */ level) => dsh.log(line, level)),
    });
  }

  /**
   * Turn a parked late update check into an ask, but only while the launcher is
   * genuinely on screen. `shell:launcher-status` runs from a pre-created hidden
   * window, so consuming the parked check there lost it before the user ever saw
   * it. The window-identity guard abandons an in-flight ask if that window goes
   * away (or the app is quitting / already installing).
   */
  const drainParkedUpdateCheck = createParkedUpdateDrainer({
    readConfig: () => loadConfig(),
    isVisible: () => {
      const win = getLauncherWindow();
      return Boolean(win && !win.isDestroyed() && win.isVisible());
    },
    isQuitting: () => state.quitting || state.stoppingForQuit,
    isCurrentGeneration: (generation) => {
      if (generation === undefined) return true;
      const win = getLauncherWindow();
      return Boolean(win && win === generation && win.isVisible());
    },
    log: (message) => dsh.log(message, 'error'),
    present: (check, { generation }) => presentUpdateAsk({
      config: loadConfig(),
      isPackaged: app.isPackaged,
      check,
      confirmUpdate: async (/** @type {any} */ pending) => {
        const win = getLauncherWindow();
        if (win && !win.isDestroyed() && !win.isFocused()) {
          updateAttention.ready(String(pending.latest || pending.version || 'update'), win, shellConfirm().window,
            () => returnToUpdateConfirmation(win));
        }
        const result = await confirmDialog(win, await updateAskOptions(pending));
        updateAttention.clear();
        if (result.response === 0) pending.downloadMode = result.downloadMode;
        return result.response === 0;
      },
      installUpdate: gateInstallUpdate,
      openLauncher,
      sendToLauncher,
      alreadyVisible: true,
      // `presentUpdateAsk` re-checks this after its awaits.
      shouldContinue: () => {
        if (state.quitting || state.stoppingForQuit) return false;
        const win = getLauncherWindow();
        return Boolean(win && win.isVisible() && (generation === undefined || generation === win));
      },
    }),
  });

  /**
   * `dshDesktop.updates.open()`: the update center over the main window. The
   * slim launcher package keeps the legacy check→confirm→install flow.
   */
  async function openDesktopUpdate() {
    if (state.updateCenter) {
      openUpdateCenter(getMainWindow());
      return;
    }
    const win = getMainWindow();
    const info = await checkUpdate();
    if (info.status === 'available') {
      const ask = await confirmDialog(win, await updateAskOptions(info));
      if (ask.response !== 0) return;
      await state.commandManager?.idle?.();
      state.updateInstalling = true;
      let result;
      try {
        result = await state.desktopResources.launcher.installUpdate(() => {}, {
          confirmUnverified: (/** @type {any} */ unverified) => confirmUnverifiedColdStart(unverified, win),
          expectedCheck: info,
          downloadMode: ask.downloadMode,
        });
      } finally {
        state.updateInstalling = false;
      }
      if (result.launched || result.declined || (result.cancelled && result.code === 'cancelled')) return;
      await confirmDialog(win, installOutcomeDialogOptions(result));
      return;
    }
    if (info.status === 'error') {
      await confirmDialog(win, checkErrorDialogOptions(info)).then((r) => (r.response === 0 ? openDesktopUpdate() : undefined));
      return;
    }
    await confirmDialog(win, upToDateDialogOptions());
  }

  /** @param {any} result */
  function installOutcomeDialogOptions(result) {
    const loc = typeof currentLocale === 'function' ? currentLocale() : 'zh-CN';
    const isEn = loc === 'en';
    const message = result.manualInstall
      ? (isEn ? 'Complete the update in the opened disk image.' : '请在打开的安装映像中完成更新步骤')
      : result.openedPage
        ? (isEn ? 'No installer is available for this release; opened the release page.' : '此版本没有适用的安装包，已打开发布页面。')
        : result.cancelled
          ? (isEn ? 'Couldn’t stop running tasks before updating. Stop them manually and try again.' : '更新前未能停止运行中的任务，请手动停止后重试。')
          : (isEn ? 'Couldn’t install the update. Try again later.' : '未能安装更新，请稍后重试。');
    return {
      type: result.manualInstall || result.openedPage ? 'info' : 'error',
      buttons: [isEn ? 'OK' : '确定'],
      defaultId: 0,
      cancelId: 0,
      locale: loc,
      title: isEn ? 'Install update' : '安装更新',
      message,
      detail: result.message || result.error || result.code || '',
      noLink: true,
    };
  }

  /** @param {any} info */
  function checkErrorDialogOptions(info) {
    const loc = typeof currentLocale === 'function' ? currentLocale() : 'zh-CN';
    const isEn = loc === 'en';
    return {
      type: 'error',
      buttons: isEn ? ['Retry', 'Cancel'] : ['重试', '取消'],
      defaultId: 0,
      cancelId: 1,
      locale: loc,
      title: isEn ? 'Update check failed' : '检查更新失败',
      message: isEn ? 'Couldn’t reach the update service. Try again later.' : '无法连接更新服务，请稍后重试。',
      detail: String(info.message || '').slice(0, 600),
      noLink: true,
    };
  }

  function upToDateDialogOptions() {
    const loc = typeof currentLocale === 'function' ? currentLocale() : 'zh-CN';
    const isEn = loc === 'en';
    return {
      type: 'info',
      buttons: [isEn ? 'OK' : '确定'],
      defaultId: 0,
      cancelId: 0,
      locale: loc,
      title: isEn ? 'Check for updates' : '检查更新',
      message: isEn ? `You are up to date (v${currentVersion()}).` : `当前已是最新版本 v${currentVersion()}`,
      noLink: true,
    };
  }

  return {
    updateAttention,
    updateReadyAttention,
    updateCenterWindow,
    openUpdateCenter,
    updateAskOptions,
    gateInstallUpdate,
    confirmUnverifiedColdStart,
    runColdStartGate,
    drainParkedUpdateCheck,
    openDesktopUpdate,
  };
}

module.exports = { createUpdateFlow };
