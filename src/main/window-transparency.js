'use strict';

/**
 * Read whether OS-level desktop transparency effects are enabled.
 * @param {(() => boolean) | undefined} isSystemTransparencyEnabled
 * @returns {boolean}
 */
function readSystemTransparencyEnabled(isSystemTransparencyEnabled) {
  return typeof isSystemTransparencyEnabled === 'function' ? isSystemTransparencyEnabled() : true;
}

/**
 * Bind Windows system transparency listeners and sync material + renderer notifications.
 * @param {{
 *   win: any,
 *   getHarnessView: () => any,
 *   isSystemTransparencyEnabled: (() => boolean) | undefined,
 *   syncWindowMaterialForSystemTransparency: (win: any, enabled: boolean, opts: { transparent: boolean, crystalFrost: boolean }) => void,
 *   windowsAcrylicSupported: () => boolean,
 * }} opts
 * @returns {() => void} cleanup callback to run when the window closes
 */
function attachWindowTransparencySync({
  win,
  getHarnessView,
  isSystemTransparencyEnabled,
  syncWindowMaterialForSystemTransparency,
  windowsAcrylicSupported,
}) {
  let lastSystemTransparency = readSystemTransparencyEnabled(isSystemTransparencyEnabled);
  /** @param {boolean} enabled */
  const pushSystemTransparency = (enabled) => {
    try {
      const view = getHarnessView();
      if (view && !view.webContents.isDestroyed()) {
        view.webContents.send('shell:window-transparency', enabled);
      }
    } catch { /* ignore closed webContents during teardown */ }
  };
  const syncSystemTransparency = (forcePush = false) => {
    if (win.isDestroyed()) return;
    const next = readSystemTransparencyEnabled(isSystemTransparencyEnabled);
    const changed = next !== lastSystemTransparency;
    lastSystemTransparency = next;
    syncWindowMaterialForSystemTransparency(win, next, {
      transparent: true,
      crystalFrost: windowsAcrylicSupported(),
    });
    if (changed || forcePush) {
      pushSystemTransparency(next);
    }
  };
  win._dshSyncSystemTransparency = syncSystemTransparency;
  const onFocusOrShowTransparency = () => syncSystemTransparency(false);
  if (process.platform === 'win32') {
    win.on('focus', onFocusOrShowTransparency);
    win.on('show', onFocusOrShowTransparency);
    if (typeof win.hookWindowMessage === 'function') {
      try {
        win.hookWindowMessage(0x001A, () => syncSystemTransparency(false));
      } catch { /* unsupported window stub or closing HWND */ }
    }
  }
  return () => {
    if (process.platform === 'win32') {
      win.removeListener?.('focus', onFocusOrShowTransparency);
      win.removeListener?.('show', onFocusOrShowTransparency);
      if (typeof win.unhookWindowMessage === 'function') {
        try { win.unhookWindowMessage(0x001A); } catch { /* ignore closing HWND */ }
      }
    }
  };
}

module.exports = {
  readSystemTransparencyEnabled,
  attachWindowTransparencySync,
};
