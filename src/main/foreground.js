'use strict';

// A window that becomes ready long after the user started us (the first start
// extracts the runtime and can take minutes) must not take the foreground from
// an app they switched to meanwhile: it appears without activation and flashes
// in the taskbar instead. Explicit requests (tray, second launch, menus) still
// activate through their own show/focus calls.

/**
 * @param {{ app?: { on?: Function } | null,
 *            BrowserWindow?: { getFocusedWindow?: () => Electron.BrowserWindow | null,
 *                              getAllWindows?: () => Electron.BrowserWindow[] } | null,
 *            defer?: (callback: () => void) => void }} options
 */
function createForegroundPolicy({ app, BrowserWindow, defer = setImmediate }) {
  const focused = () => (typeof BrowserWindow?.getFocusedWindow === 'function' ? BrowserWindow.getFocusedWindow() : null);
  const windows = () => (typeof BrowserWindow?.getAllWindows === 'function' ? BrowserWindow.getAllWindows() : []);
  // Visible windows of ours but none focused: the user is already elsewhere.
  let away = windows().some((win) => !win.isDestroyed() && win.isVisible()) && !focused();
  app?.on?.('browser-window-focus', () => { away = false; });
  // Focus moving between our own windows blurs one before focusing the next.
  app?.on?.('browser-window-blur', () => defer(() => { away = !focused(); }));
  return {
    isAway: () => away,
    /**
     * Show `win`, activating it only while the user is still with us.
     * @param {Electron.BrowserWindow} win
     * @param {boolean} [activate]
     */
    present(win, activate = true) {
      if (activate && !away) {
        win.show();
        return 'activated';
      }
      win.showInactive();
      if (activate && typeof win.flashFrame === 'function') win.flashFrame(true);
      return 'inactive';
    },
  };
}

/**
 * @param {any} win
 * @param {any} harnessView
 * @returns {boolean}
 */
function hasFocusedSiblingView(win, harnessView) {
  const children = win.contentView?.children;
  if (!Array.isArray(children)) return false;
  return children.some((child) => {
    const wc = child?.webContents;
    return child !== harnessView && Boolean(wc) && !wc.isDestroyed() && wc.isFocused?.() === true;
  });
}

/**
 * Hand keyboard/DOM focus from the covered boot `webContents` to `harnessView`
 * so `document.hasFocus()` stays true on reveal and on OS focus returns without
 * stealing focus from another focused child `WebContentsView`.
 * @param {any} win
 * @param {any} harnessView
 * @param {boolean} revealed
 * @returns {boolean}
 */
function focusHarnessView(win, harnessView, revealed) {
  if (!revealed || !harnessView || !win || win.isDestroyed()) return false;
  const wc = harnessView.webContents;
  if (!wc || wc.isDestroyed()) return false;
  if (typeof win.isFocused === 'function' && !win.isFocused()) return false;
  if (hasFocusedSiblingView(win, harnessView) || wc.isFocused?.() === true) return false;
  try {
    wc.focus?.();
    return true;
  } catch {
    return false;
  }
}

/**
 * Keep focus routed to the revealed Harness `WebContentsView` whenever the
 * window or its covered boot `webContents` regains focus.
 * @param {any} win
 * @param {() => { view: any, revealed: boolean }} getState
 * @returns {() => void}
 */
function bindHarnessFocusHandoff(win, getState) {
  const handOff = () => {
    const { view, revealed } = getState();
    focusHarnessView(win, view, revealed);
  };
  win.on('focus', handOff);
  win.webContents?.on?.('focus', handOff);
  win.webContents?.on?.('did-finish-load', handOff);
  return () => {
    if (!win.isDestroyed?.()) {
      win.removeListener?.('focus', handOff);
    }
    if (!win.isDestroyed?.() && win.webContents && !win.webContents.isDestroyed?.()) {
      win.webContents.removeListener?.('focus', handOff);
      win.webContents.removeListener?.('did-finish-load', handOff);
    }
  };
}

module.exports = { createForegroundPolicy, focusHarnessView, bindHarnessFocusHandoff };
