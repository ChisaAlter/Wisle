'use strict';

const path = require('node:path');
const { BrowserWindow } = require('electron');
const { currentTheme } = require('../chrome');
const { rendererFile } = require('../paths');
const { isPackagedRendererFileUrl } = require('../local-url');
const { isWindowMainFrameSender } = require('../ipc-authorization');

const PANEL_WIDTH = 520;
const PANEL_HEIGHT = 640;

const BG_DESKTOP_PANEL_IPC = Object.freeze({
  state: 'shell:bg-desktop-panel-state',
  command: 'shell:bg-desktop-panel-command',
  close: 'shell:bg-desktop-panel-close',
  changed: 'shell:bg-desktop-panel-changed',
});

/**
 * Sandboxed control panel window for managing the Windows background desktop.
 * @param {object} [deps]
 * @param {typeof BrowserWindow} [deps.BrowserWindowImpl]
 * @param {() => any} [deps.getMainWindow]
 * @param {string} [deps.preloadPath]
 * @param {string} [deps.htmlPath]
 * @param {() => Record<string, any>} [deps.getTheme]
 * @param {() => string} [deps.getLocale]
 * @param {(message: string) => void} [deps.log]
 */
function createBgDesktopPanelController(deps = {}) {
  const BrowserWindowCtor = deps.BrowserWindowImpl || BrowserWindow;
  const getMainWindow = deps.getMainWindow || (() => null);
  const preloadPath = deps.preloadPath || path.join(__dirname, '..', '..', 'preload', 'bg-desktop-panel.js');
  const htmlPath = deps.htmlPath || rendererFile('bg-desktop-panel.html');
  const readTheme = deps.getTheme || currentTheme;
  const getLocale = deps.getLocale || (() => 'zh');
  const log = typeof deps.log === 'function' ? deps.log : () => {};

  /** @type {any} */
  let win = null;
  let loaded = false;
  let disposed = false;
  /** @type {Record<string, any> | null} */
  let latestSnapshot = null;

  function pushSnapshot() {
    if (!win || win.isDestroyed() || !loaded || !latestSnapshot) return;
    if (win.webContents && !win.webContents.isDestroyed()) {
      win.webContents.send(BG_DESKTOP_PANEL_IPC.changed, latestSnapshot);
    }
  }

  function pushTheme() {
    if (!win || win.isDestroyed() || !loaded) return;
    if (win.webContents && !win.webContents.isDestroyed()) {
      win.webContents.send('shell:theme', readTheme());
    }
  }

  function ensureWindow() {
    if (disposed) return null;
    if (win && !win.isDestroyed()) return win;

    loaded = false;
    const parent = getMainWindow();
    const initialBg = readTheme()?.bg;
    const created = new BrowserWindowCtor({
      width: PANEL_WIDTH,
      height: PANEL_HEIGHT,
      minWidth: 460,
      minHeight: 520,
      resizable: true,
      minimizable: true,
      maximizable: false,
      title: '后台桌面控制台',
      autoHideMenuBar: true,
      show: false,
      ...(initialBg ? { backgroundColor: initialBg } : {}),
      ...(parent && !parent.isDestroyed() ? { parent } : {}),
      webPreferences: {
        preload: preloadPath,
        contextIsolation: true,
        nodeIntegration: false,
        sandbox: true,
        spellcheck: false,
      },
    });
    win = created;

    const wc = created.webContents;
    wc.setWindowOpenHandler?.(() => ({ action: 'deny' }));
    wc.on?.('will-navigate', (/** @type {any} */ event, /** @type {string} */ url) => {
      if (!isPackagedRendererFileUrl(url, 'bg-desktop-panel.html', { resolvePath: () => htmlPath })) {
        event.preventDefault();
      }
    });
    wc.on?.('did-finish-load', () => {
      if (win !== created || created.isDestroyed()) return;
      loaded = true;
      pushTheme();
      pushSnapshot();
    });
    created.on('closed', () => {
      if (win === created) {
        win = null;
        loaded = false;
      }
    });

    const locale = String(getLocale() || '').toLowerCase().startsWith('en') ? 'en' : 'zh';
    void created.loadFile(htmlPath, { query: { locale } }).catch((/** @type {unknown} */ err) => {
      log(`[bg-desktop] panel loadFile failed: ${err instanceof Error ? err.message : String(err)}`);
    });
    return created;
  }

  /** @param {Record<string, any> | null} snapshot */
  function open(snapshot = null) {
    if (snapshot) latestSnapshot = snapshot;
    const target = ensureWindow();
    if (!target || target.isDestroyed()) return false;
    if (target.isMinimized?.()) target.restore();
    target.show();
    target.focus?.();
    if (loaded) {
      pushTheme();
      pushSnapshot();
    }
    return true;
  }

  function close() {
    if (!win || win.isDestroyed()) return;
    win.close();
  }

  /** @param {Record<string, any>} snapshot */
  function sync(snapshot) {
    latestSnapshot = snapshot;
    pushSnapshot();
  }

  /** @param {any} event @returns {boolean} */
  function ownsEvent(event) {
    return isWindowMainFrameSender(
      event,
      win,
      (url) => isPackagedRendererFileUrl(url, 'bg-desktop-panel.html', { resolvePath: () => htmlPath }),
    );
  }

  function dispose() {
    disposed = true;
    const current = win;
    win = null;
    loaded = false;
    if (current && !current.isDestroyed()) {
      current.destroy();
    }
  }

  return {
    open,
    close,
    sync,
    ownsEvent,
    dispose,
    getWindow: () => (win && !win.isDestroyed() ? win : null),
  };
}

module.exports = {
  BG_DESKTOP_PANEL_IPC,
  createBgDesktopPanelController,
};
