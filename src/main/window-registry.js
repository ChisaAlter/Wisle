'use strict';

/**
 * Zero-dependency leaf registry for shared main-process window/view references
 * and lightweight lifecycle/theme subscriber buses.
 *
 * Kept free of Electron and `src/main/*` imports so security gates, chrome
 * helpers, and isolated Node unit tests can read window state or subscribe to
 * events without circular dependencies or Electron runtime side effects.
 */

/** @typedef {'created' | 'layout' | 'show' | 'hide'} HarnessViewLifecycleEvent */

/** @type {any} */
let mainWindow = null;
/** @type {any} */
let harnessView = null;
/** @type {string} */
let harnessOrigin = '';
/** @type {any} */
let launcherWindow = null;

/** @type {Record<HarnessViewLifecycleEvent, Set<(...args: any[]) => void>>} */
const harnessViewListeners = {
  created: new Set(),
  layout: new Set(),
  show: new Set(),
  hide: new Set(),
};

/** @type {Set<(theme: any) => void>} */
const themeListeners = new Set();
/** @type {Set<(locale: 'zh' | 'en') => void>} */
const localeListeners = new Set();

/** @returns {any} */
function getMainWindow() {
  return mainWindow && !mainWindow.isDestroyed() ? mainWindow : null;
}

/** @param {any} win */
function setMainWindow(win) {
  mainWindow = win || null;
}

/** @returns {any} */
function getHarnessView() {
  return harnessView && harnessView.webContents && !harnessView.webContents.isDestroyed() ? harnessView : null;
}

/** @param {any} view */
function setHarnessView(view) {
  harnessView = view || null;
}

/**
 * @param {any} [win]
 * @returns {any}
 */
function getHarnessWebContents(win) {
  if (!harnessView || !harnessView.webContents || harnessView.webContents.isDestroyed()) return null;
  const owner = getMainWindow();
  return win && owner && win !== owner ? null : harnessView.webContents;
}

/** @returns {string} */
function getHarnessOrigin() {
  return getHarnessWebContents() ? harnessOrigin : '';
}

/** @param {string} origin */
function setHarnessOrigin(origin) {
  harnessOrigin = typeof origin === 'string' ? origin : '';
}

/** @returns {any} */
function getLauncherWindow() {
  return launcherWindow && !launcherWindow.isDestroyed() ? launcherWindow : null;
}

/** @param {any} win */
function setLauncherWindow(win) {
  launcherWindow = win || null;
}

/**
 * Subscribe to a harness-view lifecycle hook (`created`, `layout`, `show`, `hide`).
 * @param {HarnessViewLifecycleEvent} event
 * @param {(...args: any[]) => void} listener
 * @returns {() => void}
 */
function onHarnessViewEvent(event, listener) {
  const bucket = harnessViewListeners[event];
  if (!bucket || typeof listener !== 'function') return () => {};
  bucket.add(listener);
  return () => { bucket.delete(listener); };
}

/**
 * Emit a harness-view lifecycle hook to all registered subscribers.
 * @param {HarnessViewLifecycleEvent} event
 * @param {...any} args
 */
function emitHarnessViewEvent(event, ...args) {
  const bucket = harnessViewListeners[event];
  if (!bucket) return;
  for (const listener of [...bucket]) {
    try {
      listener(...args);
    } catch {
      // Isolate subscriber failures so window lifecycle transitions complete cleanly.
    }
  }
}

/**
 * Subscribe to application theme updates published by `chrome.applyAppTheme`.
 * @param {(theme: any) => void} listener
 * @returns {() => void}
 */
function onThemeChange(listener) {
  if (typeof listener !== 'function') return () => {};
  themeListeners.add(listener);
  return () => { themeListeners.delete(listener); };
}

/**
 * Broadcast an updated theme object to all registered subscribers.
 * @param {any} theme
 */
function emitThemeChange(theme) {
  for (const listener of [...themeListeners]) {
    try {
      listener(theme);
    } catch {
      // Isolate subscriber failures so every window receives theme updates.
    }
  }
}

/**
 * Subscribe to application locale updates published by `chrome.applyAppLocale`.
 * @param {(locale: 'zh' | 'en') => void} listener
 * @returns {() => void}
 */
function onLocaleChange(listener) {
  if (typeof listener !== 'function') return () => {};
  localeListeners.add(listener);
  return () => { localeListeners.delete(listener); };
}

/**
 * Broadcast an updated UI locale to all registered subscribers.
 * @param {'zh' | 'en'} locale
 */
function emitLocaleChange(locale) {
  for (const listener of [...localeListeners]) {
    try {
      listener(locale);
    } catch {
      // Isolate subscriber failures so every window receives locale updates.
    }
  }
}

module.exports = {
  getMainWindow,
  setMainWindow,
  getHarnessView,
  setHarnessView,
  getHarnessWebContents,
  getHarnessOrigin,
  setHarnessOrigin,
  getLauncherWindow,
  setLauncherWindow,
  onHarnessViewEvent,
  emitHarnessViewEvent,
  onThemeChange,
  emitThemeChange,
  onLocaleChange,
  emitLocaleChange,
};
