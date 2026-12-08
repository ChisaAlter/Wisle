'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { isNativeWindowMaximized } = require('./native-window-motion');

// Match the page silhouette in harness-chrome-inject.js and boot.css.
const FRAME_RADIUS_DIP = 20;
const GEOMETRY_EVENTS = ['resize', 'moved', 'maximize', 'unmaximize', 'restore', 'enter-full-screen', 'leave-full-screen'];

/** @typedef {{ setVisible: (visible: boolean, tintArgb?: number) => boolean }} AcrylicBackdrop */
/** @type {WeakMap<Electron.BrowserWindow, AcrylicBackdrop>} */
const backdrops = new WeakMap();

function loadBackdropLibrary() {
  const { app } = require('electron');
  const root = app.isPackaged ? process.resourcesPath : path.join(__dirname, '..', '..', 'build');
  const file = path.join(root, 'whale-window-acrylic.dll');
  if (!fs.existsSync(file)) return null;
  const lib = require('koffi').load(file);
  let updateTint = null;
  try {
    updateTint = lib.func('long UpdateWindowAcrylicTint(void *backdrop, int visible, uint radiusDip, uint32_t tintArgb)');
  } catch {
    updateTint = null;
  }
  let isSystemTransparencyEnabledNative = null;
  try {
    isSystemTransparencyEnabledNative = lib.func('int IsSystemTransparencyEnabled()');
  } catch {
    isSystemTransparencyEnabledNative = null;
  }
  return {
    create: lib.func('long CreateWindowAcrylic(uintptr_t hwnd, _Out_ void **result)'),
    update: lib.func('long UpdateWindowAcrylic(void *backdrop, int visible, uint radiusDip)'),
    updateTint,
    isSystemTransparencyEnabled: isSystemTransparencyEnabledNative,
    destroy: lib.func('void DestroyWindowAcrylic(void *backdrop)'),
  };
}

/** @type {ReturnType<typeof loadBackdropLibrary> | undefined} */
let library;

/** @param {number} hr @param {string} operation */
function checkResult(hr, operation) {
  if (hr < 0) throw new Error(`Window acrylic ${operation} failed (0x${(hr >>> 0).toString(16)})`);
}

/**
 * Advertise the feature only after attaching a hidden composition target to
 * this window. On unsupported graphics stacks the page keeps drawing its
 * regular backdrop instead of stopping its wallpaper for a missing material.
 * @param {Electron.BrowserWindow} win
 */
function prepareWindowAcrylic(win) {
  if (backdrops.has(win)) return true;
  try {
    if (library === undefined) library = loadBackdropLibrary();
    if (!library) return false;
    const api = library;
    const handle = win.getNativeWindowHandle();
    const hwnd = handle.length === 8 ? handle.readBigUInt64LE() : BigInt(handle.readUInt32LE());
    const result = [null];
    checkResult(api.create(hwnd, result), 'initialization');
    const backdrop = result[0];
    const events = /** @type {NodeJS.EventEmitter} */ (win);
    let visible = false;
    let currentTintArgb = 0;
    const invokeUpdate = (/** @type {number} */ enabled, /** @type {number} */ radiusDip, /** @type {number} */ tintArgb) => {
      if (enabled && api.updateTint) {
        return api.updateTint(backdrop, enabled, radiusDip, tintArgb >>> 0);
      }
      return api.update(backdrop, enabled, radiusDip);
    };
    const detachListeners = () => {
      for (const event of GEOMETRY_EVENTS) events.removeListener(event, refresh);
    };
    const refresh = () => {
      if (win.isDestroyed()) {
        detachListeners();
        visible = false;
        return;
      }
      try {
        const square = win.isFullScreen() || (isNativeWindowMaximized(win) ?? win.isMaximized());
        checkResult(invokeUpdate(1, square ? 0 : FRAME_RADIUS_DIP, currentTintArgb), 'update');
      } catch (error) {
        console.warn('[window-acrylic] Failed to refresh window material:', error);
        detachListeners();
        visible = false;
      }
    };
    const state = {
      setVisible(/** @type {boolean} */ next, /** @type {number} */ tintArgb = currentTintArgb) {
        const normalizedTint = Number.isFinite(tintArgb) ? (tintArgb >>> 0) : 0;
        if (visible === next && (!next || currentTintArgb === normalizedTint)) return true;
        try {
          if (next) {
            if (win.isDestroyed()) return false;
            currentTintArgb = normalizedTint;
            const square = win.isFullScreen() || (isNativeWindowMaximized(win) ?? win.isMaximized());
            checkResult(invokeUpdate(1, square ? 0 : FRAME_RADIUS_DIP, currentTintArgb), 'update');
            if (!visible) {
              for (const event of GEOMETRY_EVENTS) events.on(event, refresh);
            }
          } else {
            detachListeners();
            checkResult(invokeUpdate(0, 0, 0), 'hide');
          }
          visible = next;
          return true;
        } catch (error) {
          console.warn('[window-acrylic] Failed to toggle window material:', error);
          detachListeners();
          visible = false;
          return false;
        }
      },
    };
    win.once('closed', () => {
      detachListeners();
      backdrops.delete(win);
      try {
        api.destroy(backdrop);
      } catch (error) {
        console.warn('[window-acrylic] Failed to destroy window material:', error);
      }
    });
    backdrops.set(win, state);
    return true;
  } catch (error) {
    console.warn('[window-acrylic] Cannot prepare window material:', error);
    return false;
  }
}

/**
 * @param {Electron.BrowserWindow} win
 * @param {boolean} visible
 * @param {{ tintArgb?: number }} [options]
 */
function setWindowAcrylic(win, visible, options = {}) {
  const backdrop = backdrops.get(win);
  if (!backdrop) return false;
  return backdrop.setVisible(visible, options.tintArgb ?? 0) !== false;
}

/**
 * Read the OS global "Transparency effects" toggle from the native DLL (Win32).
 * Returns true on non-Windows hosts or when the native bridge is unavailable so
 * caller logic never misclassifies a missing helper as disabled.
 * @returns {boolean}
 */
function isSystemTransparencyEnabled() {
  if (process.platform !== 'win32') return true;
  try {
    if (library === undefined) library = loadBackdropLibrary();
    if (!library || typeof library.isSystemTransparencyEnabled !== 'function') return true;
    return library.isSystemTransparencyEnabled() !== 0;
  } catch (error) {
    console.warn('[window-acrylic] Failed to query system transparency state:', error);
    return true;
  }
}

module.exports = { prepareWindowAcrylic, setWindowAcrylic, isSystemTransparencyEnabled };
