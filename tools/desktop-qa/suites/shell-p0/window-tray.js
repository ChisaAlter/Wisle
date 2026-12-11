'use strict';

const {
  sleep,
  waitUntil,
  pageEvalHelpers,
} = require('../../core');
const { settingsOpen, marketNavCurrent } = require('./shortcuts');
/** @import { QaRecorder, QaWebContents } from '../../core/page-globals' */

/**
 * Verify window control plate, maximize/restore, and minimize/restore behavior.
 * @param {any} win
 * @param {QaWebContents} wc
 * @param {QaRecorder} rec
 */
async function runWindowControlChecks(win, wc, rec) {
  const controls = await pageEvalHelpers(wc, () => {
    const host = document.getElementById('dshd-shell-controls');
    if (!host) return null;
    return {
      min: Boolean(host.querySelector('[data-act="minimize"]')),
      max: Boolean(host.querySelector('[data-act="maximize"]')),
      close: Boolean(host.querySelector('[data-act="close"]')),
    };
  });
  rec(
    'shell.window.controlsClickable',
    Boolean(controls?.min && controls?.max && controls?.close),
    controls ? '' : 'window-control plate missing',
  );

  if (win && !win.isDestroyed() && win.maximizable) {
    const wasMax = win.isMaximized();
    if (wasMax) win.unmaximize();
    else win.maximize();
    await sleep(400);
    const flipped = win.isMaximized() !== wasMax;
    if (win.isMaximized()) win.unmaximize();
    else if (wasMax) win.maximize();
    await sleep(200);
    rec('shell.window.maximizeRestore', flipped, `wasMax=${wasMax}`);
  } else {
    rec('shell.window.maximizeRestore', false, 'window missing or not maximizable');
  }

  if (win && !win.isDestroyed() && win.minimizable) {
    win.minimize();
    await sleep(500);
    const minimized = win.isMinimized();
    if (minimized) win.restore();
    else win.show();
    await sleep(200);
    rec('shell.window.minimizeRestore', minimized, minimized ? 'minimized then restored' : 'minimize did not stick');
  } else {
    rec('shell.window.minimizeRestore', false, 'window missing or not minimizable');
  }
}

/**
 * Verify close-to-tray hides the window while keeping the harness alive, and tray Show restores it.
 * @param {any} win
 * @param {any} helpers
 * @param {QaRecorder} rec
 */
async function checkCloseAndShowFromTray(win, helpers, rec) {
  helpers.saveConfig({ closeToTray: true });
  if (typeof helpers.resetQuitIntercepted === 'function') helpers.resetQuitIntercepted();
  const visibleBeforeClose = Boolean(win && !win.isDestroyed() && win.isVisible());
  if (win && !win.isDestroyed()) win.close();
  await sleep(400);
  const hiddenAlive = Boolean(
    win && !win.isDestroyed() && win.isVisible() === false && helpers.dsh.snapshot().state === 'ready',
  );
  rec(
    'shell.desk.closeToTray',
    visibleBeforeClose && hiddenAlive,
    `visibleBefore=${visibleBeforeClose}; destroyed=${!win || win.isDestroyed()}; harness=${helpers.dsh.snapshot().state}`,
  );

  helpers.invokeTrayAction('show');
  await sleep(300);
  const shown = Boolean(win && !win.isDestroyed() && win.isVisible());
  rec('shell.desk.trayShow', shown, shown ? 'showMain from tray' : 'window stayed hidden');
}

/**
 * Verify close-to-tray and every tray menu callback.
 * @param {any} win
 * @param {QaWebContents} wc
 * @param {any} helpers
 * @param {number} windowCountAtStart
 * @param {() => Promise<void>} dismiss
 * @param {QaRecorder} rec
 */
async function runTrayChecks(win, wc, helpers, windowCountAtStart, dismiss, rec) {
  const { BrowserWindow } = require('electron');
  await checkCloseAndShowFromTray(win, helpers, rec);

  helpers.invokeTrayAction('openLauncher');
  await sleep(500);
  const { getLauncherWindow } = require('../../../../src/main/window');
  const launcherWin = getLauncherWindow();
  const launcherUp = Boolean(launcherWin && !launcherWin.isDestroyed());
  rec(
    'shell.desk.trayOpenLauncher',
    launcherUp,
    launcherUp ? 'tray 打开启动器 raised launcher window' : 'tray 打开启动器 did not open launcher',
  );
  if (launcherUp && launcherWin) {
    launcherWin.close();
    await sleep(300);
  }

  helpers.invokeTrayAction('settings');
  const traySettings = await waitUntil(() => settingsOpen(wc).then((open) => (open ? true : null)), 8_000);
  rec('shell.desk.traySettings', Boolean(traySettings), traySettings ? 'settings from tray' : 'tray 设置 did not open settings');
  await dismiss();

  helpers.invokeTrayAction('marketplace');
  const trayMarket = await waitUntil(() => marketNavCurrent(wc).then((open) => (open ? true : null)), 8_000);
  const extraWindows = BrowserWindow.getAllWindows().length > windowCountAtStart;
  rec('shell.desk.trayMarketplace', Boolean(trayMarket) && !extraWindows, trayMarket ? 'market section' : 'tray 插件市场 did not open market');
  rec(
    'shell.desk.noExtraWindow',
    !extraWindows,
    `windows=${BrowserWindow.getAllWindows().length} start=${windowCountAtStart}`,
  );
  await dismiss();
}

/**
 * Verify close-without-tray quit interception and writing persistent config markers.
 * @param {any} win
 * @param {any} helpers
 * @param {QaRecorder} rec
 */
async function runCloseQuitAndPersistWrite(win, helpers, rec) {
  helpers.saveConfig({ closeToTray: false });
  if (typeof helpers.resetQuitIntercepted === 'function') helpers.resetQuitIntercepted();
  if (win && !win.isDestroyed()) {
    if (!win.isVisible()) win.show();
    win.close();
  }
  await sleep(400);
  const intercepted = typeof helpers.getQuitIntercepted === 'function' && helpers.getQuitIntercepted();
  const stillAlive = Boolean(win && !win.isDestroyed());
  rec(
    'shell.desk.closeWouldQuit',
    intercepted && stillAlive,
    `intercepted=${intercepted}; destroyed=${!stillAlive}`,
  );
  helpers.saveConfig({ closeToTray: true, theme: 'midnight' });
  if (win && !win.isDestroyed() && !win.isVisible()) {
    helpers.showMain();
  }

  const written = helpers.loadConfig();
  rec(
    'shell.persist.write',
    written.closeToTray === true && written.theme === 'midnight',
    `closeToTray=${written.closeToTray}; theme=${written.theme}`,
  );
}

module.exports = {
  runWindowControlChecks,
  runTrayChecks,
  runCloseQuitAndPersistWrite,
};
