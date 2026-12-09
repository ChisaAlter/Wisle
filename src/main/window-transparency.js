'use strict';

const HKEY_CURRENT_USER = 0x80000001;
const RRF_RT_REG_DWORD = 0x00000010;
const ERROR_SUCCESS = 0;

/** @type {((hkey: number, subKey: string, valueName: string, flags: number, type: null, data: Uint32Array, size: Uint32Array) => number) | null | undefined} */
let regGetValueW;

function queryWindowsTransparencyRegistry() {
  if (process.platform !== 'win32') return true;
  try {
    if (regGetValueW === undefined) {
      const advapi32 = require('koffi').load('advapi32.dll');
      regGetValueW = advapi32.func(
        'long __stdcall RegGetValueW(uintptr_t hkey, const char16_t *subKey, const char16_t *value, uint32_t flags, void *type, _Out_ uint32_t *data, _Inout_ uint32_t *cbData)',
      );
    }
    if (!regGetValueW) return true;
    const data = new Uint32Array([1]);
    const size = new Uint32Array([4]);
    const status = regGetValueW(
      HKEY_CURRENT_USER,
      'Software\\Microsoft\\Windows\\CurrentVersion\\Themes\\Personalize',
      'EnableTransparency',
      RRF_RT_REG_DWORD,
      null,
      data,
      size,
    );
    if (status === ERROR_SUCCESS && data[0] === 0) return false;
    return true;
  } catch {
    return true;
  }
}

/**
 * Read whether OS-level desktop transparency effects are enabled.
 * Uses lightweight direct advapi32 registry query when no custom probe is injected,
 * avoiding loading the retired WinRT composition DLL.
 * @param {(() => boolean) | undefined} [isSystemTransparencyEnabled]
 * @returns {boolean}
 */
function readSystemTransparencyEnabled(isSystemTransparencyEnabled) {
  if (typeof isSystemTransparencyEnabled === 'function') {
    return isSystemTransparencyEnabled();
  }
  return queryWindowsTransparencyRegistry();
}

/**
 * Bind Windows system transparency listeners and sync material + renderer notifications.
 * Only reacts to WM_SETTINGCHANGE (0x001A) rather than polling the registry on every focus/show.
 * @param {{
 *   win: any,
 *   getHarnessView: () => any,
 *   isSystemTransparencyEnabled?: (() => boolean) | undefined,
 *   isTransparent?: () => boolean,
 *   getRestoreColor?: () => string,
 *   syncWindowMaterialForSystemTransparency: (win: any, enabled: boolean, opts: { transparent: boolean, crystalFrost: boolean, view?: any, restoreColor?: string }) => void,
 *   windowsAcrylicSupported: () => boolean,
 * }} opts
 * @returns {() => void} cleanup callback to run when the window closes
 */
function attachWindowTransparencySync({
  win,
  getHarnessView,
  isSystemTransparencyEnabled,
  isTransparent,
  getRestoreColor,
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
      transparent: typeof isTransparent === 'function' ? Boolean(isTransparent()) : false,
      crystalFrost: windowsAcrylicSupported(),
      view: getHarnessView?.() ?? null,
      restoreColor: typeof getRestoreColor === 'function' ? getRestoreColor() : undefined,
    });
    if (changed || forcePush) {
      pushSystemTransparency(next);
    }
  };
  win._dshSyncSystemTransparency = syncSystemTransparency;
  if (process.platform === 'win32' && typeof win.hookWindowMessage === 'function') {
    try {
      win.hookWindowMessage(0x001A, () => syncSystemTransparency(false));
    } catch { /* unsupported window stub or closing HWND */ }
  }
  return () => {
    if (process.platform === 'win32' && typeof win.unhookWindowMessage === 'function') {
      try { win.unhookWindowMessage(0x001A); } catch { /* ignore closing HWND */ }
    }
  };
}

module.exports = {
  readSystemTransparencyEnabled,
  attachWindowTransparencySync,
};
