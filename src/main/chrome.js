const { BrowserWindow, ipcMain, nativeTheme, screen } = require('electron');
const fs = require('fs');
const path = require('path');
const { loadConfig } = require('./config');
const { normalizeLocale } = require('../shared/shell-i18n');
const { resolveTheme, officialShellBackground, windowBackgroundForShell } = require('../shared/themes');
const { IPC_ROLES } = require('../shared/ipc-roles');
const { assertIpcSender } = require('./ipc-authorization');
const { createRegisterIpc } = require('./ipc-register');
const { isLoopbackHttpUrl } = require('./local-url');
const {
  getMainWindow,
  getHarnessView,
  getHarnessWebContents,
  emitThemeChange,
  emitLocaleChange,
} = require('./window-registry');
const { enableNativeWindowMotion, hasNativeWindowMotion, isNativeWindowMaximized, toggleNativeMaximize } = require('./native-window-motion');
const {
  windowsAcrylicSupported,
  windowsCrystalSupported,
  isValidWindowMaterial,
  hasAcrylicMaterial,
  hasCrystalMaterial,
  rememberChromeColor,
  applyWindowMaterial,
  resetWindowMaterial,
} = require('./window-material');
const {
  canCaptureNormalBounds,
  clampRectToDisplays,
  isRectVisibleOnDisplays,
  isValidRect,
} = require('./window-geometry-guard');

const TITLEBAR_HEIGHT = 40;
const MAC_TRAFFIC_LIGHT_Y = 13;
// The inject script builds its window controls through window.whaleDom; the
// shared builder's source is concatenated ahead of it because an
// executeJavaScript payload cannot require files itself.
const injectScript = [
  '(() => {',
  fs.readFileSync(path.join(__dirname, '..', 'shared', 'dom.js'), 'utf8'),
  'return ' + fs.readFileSync(path.join(__dirname, 'harness-chrome-inject.js'), 'utf8'),
  '})()',
].join('\n');
let ipcBound = false;
/** @type {string | null} */
let cachedStarPromptInjectScript = null;
/** @type {string | null} */
let cachedHarnessInjectScript = null;

function getStarPromptInjectScript() {
  if (cachedStarPromptInjectScript !== null) {
    return cachedStarPromptInjectScript;
  }
  const injectPath = path.join(__dirname, 'star-prompt-inject.js');
  if (!fs.existsSync(injectPath)) {
    return '';
  }
  cachedStarPromptInjectScript = [
    '(() => {',
    fs.readFileSync(path.join(__dirname, '..', 'shared', 'dom.js'), 'utf8'),
    fs.readFileSync(injectPath, 'utf8'),
    '})()',
  ].join('\n');
  return cachedStarPromptInjectScript;
}

function buildHarnessInjectScript() {
  if (cachedHarnessInjectScript !== null) {
    return cachedHarnessInjectScript;
  }
  const starPrompt = getStarPromptInjectScript();
  if (!starPrompt) {
    cachedHarnessInjectScript = injectScript;
    return cachedHarnessInjectScript;
  }
  cachedHarnessInjectScript = [
    '(() => {',
    `const result = ${injectScript};`,
    `try { ${starPrompt}; } catch (error) { console.warn('[chrome] Failed to inject star prompt:', error); }`,
    'return result;',
    '})()',
  ].join('\n');
  return cachedHarnessInjectScript;
}
const chromeRoles = new WeakMap();
const transparentWindows = new WeakSet();

function markWindowTransparent(win) {
  transparentWindows.add(win);
}

function chromeBackgroundFor(win, theme = currentTheme()) {
  if (transparentWindows.has(win)) {
    return '#00000000';
  }
  const role = chromeRoles.get(win);
  let url;
  try {
    url = win.webContents.getURL();
  } catch {
    // window already gone; role from WeakMap is still enough for the launcher
  }
  return windowBackgroundForShell(theme, { role, url });
}

function currentTheme() {
  return resolveTheme(loadConfig(), {
    systemDark: Boolean(nativeTheme && nativeTheme.shouldUseDarkColors),
  });
}

function windowChrome(overrides = {}) {
  const theme = currentTheme();
  return {
    frame: false,
    // Transparent windows paint their own silhouette — Windows 11's DWM
    // corner mask (~8px) would clip the larger page-drawn arc as a
    // stair-stepped edge. Opaque chrome windows keep the OS rounding.
    roundedCorners: !overrides.transparent,
    backgroundColor: theme.bg,
    autoHideMenuBar: true,
    ...overrides,
  };
}

// Windows uses opaque native DWM framing (roundedCorners: true + titleBarStyle: 'hidden'
// with titleBarOverlay: false) so DirectFlip, native 8px anti-aliased corners, native shadows,
// and lightweight Win11 setBackgroundMaterial('acrylic' | 'mica') all work natively without
// transparent-window hacks. macOS keeps transparent: true + #00000000 for its CSS 20px rounded
// silhouette (no native AppKit vibrancy) and native traffic lights.
/**
 * @param {Electron.BrowserWindowConstructorOptions & { trafficLightPosition?: Electron.Point }} [overrides]
 * @returns {Electron.BrowserWindowConstructorOptions}
 */
function shellWindowChrome(overrides = {}) {
  if (process.platform === 'win32') {
    const theme = currentTheme();
    return {
      autoHideMenuBar: true,
      ...overrides,
      transparent: false,
      thickFrame: true,
      roundedCorners: true,
      titleBarStyle: 'hidden',
      titleBarOverlay: false,
      backgroundColor: theme.bg,
    };
  }
  return windowChrome({
    ...overrides,
    transparent: true,
    thickFrame: true,
    roundedCorners: false,
    backgroundColor: '#00000000',
    ...(process.platform === 'darwin' ? {
      // AppKit needs its titled style for standard buttons. Disabling native
      // corners makes Electron remove that style before creating the buttons.
      roundedCorners: true,
      titleBarStyle: /** @type {'hidden'} */ ('hidden'),
      trafficLightPosition: overrides.trafficLightPosition || { x: 16, y: MAC_TRAFFIC_LIGHT_Y },
    } : {}),
  });
}

/**
 * @param {Electron.BrowserWindow | null | undefined} win
 * @param {boolean} [_desktopTabs]
 */
function syncMacTrafficLights(win, _desktopTabs) {
  if (
    process.platform === 'darwin'
    && win
    && !win.isDestroyed()
    && typeof win.setWindowButtonPosition === 'function'
  ) {
    win.setWindowButtonPosition({
      x: 16,
      y: MAC_TRAFFIC_LIGHT_Y,
    });
  }
}

function hideNativeMenu(win) {
  if (!win || win.isDestroyed()) {
    return;
  }
  win.setAutoHideMenuBar(true);
  win.setMenuBarVisibility(false);
}

function isHarnessUrl(url) {
  return isLoopbackHttpUrl(url);
}

/** @param {any} win */
function getOwnedHarnessView(win) {
  const owner = getMainWindow();
  if (win && owner && win !== owner) return null;
  const view = getHarnessView();
  if (!view || view.webContents?.isDestroyed?.()) return null;
  return view;
}

function paintBackground(win, color) {
  if (!win || win.isDestroyed() || !color) {
    return;
  }
  rememberChromeColor(win, color);
  if (transparentWindows.has(win) || hasAcrylicMaterial(win) || hasCrystalMaterial(win)) {
    return;
  }
  win.setBackgroundColor(color);
  const view = getOwnedHarnessView(win);
  if (view && typeof view.setBackgroundColor === 'function') {
    view.setBackgroundColor(color);
  }
}

const WINDOW_ROLES = [IPC_ROLES.BOOT, IPC_ROLES.HARNESS, IPC_ROLES.LAUNCHER];

function authorizedRole(event, roles) {
  try {
    return assertIpcSender(event, roles);
  } catch {
    return null;
  }
}

function windowFromEvent(event, role) {
  if (role === IPC_ROLES.HARNESS) {
    return getMainWindow();
  }
  return BrowserWindow.fromWebContents(event.sender);
}

/**
 * Geometry-backed maximize check. Transparent frameless windows maximize by
 * bounds on Windows — isMaximized() stays false and unmaximize/restore are
 * no-ops — so the effective state is "covers the display work area".
 * @param {Electron.BrowserWindow} win
 */
function isEffectivelyMaximized(win) {
  const nativeMaximized = isNativeWindowMaximized(win);
  if (typeof nativeMaximized === 'boolean') return nativeMaximized;
  if (!win || win.isDestroyed() || win.isMinimized()) {
    return false;
  }
  if (win.isMaximized()) {
    return true;
  }
  // An opaque native window can fill the work area without being maximized.
  if (!transparentWindows.has(win) || hasNativeWindowMotion(win)) return false;
  const bounds = win.getBounds();
  const area = screen.getDisplayMatching(bounds).workArea;
  return coversWorkArea(bounds, area);
}

function coversWorkArea(bounds, area) {
  return Boolean(bounds) && bounds.x <= area.x && bounds.y <= area.y
    && bounds.width >= area.width && bounds.height >= area.height;
}

const DEFAULT_NORMAL_SIZE = { width: 1440, height: 920 };

/**
 * The rect a fake-maximized window should restore to. `_dshNormalBounds` is
 * tracked from real geometry, but it can be missing or itself cover the work
 * area (e.g. a small display where the normal size already fills it) — in
 * that case restoring must still land on a real windowed rect, centered at
 * the default size, or the maximize button is a silent no-op.
 */
function restorableNormalBounds(win) {
  const bounds = win.getBounds();
  const area = screen.getDisplayMatching?.(bounds)?.workArea
    || screen.getPrimaryDisplay?.()?.workArea
    || { x: 0, y: 0, width: DEFAULT_NORMAL_SIZE.width, height: DEFAULT_NORMAL_SIZE.height };
  const normal = win._dshNormalBounds;
  if (isValidRect(normal)) {
    if (isRectVisibleOnDisplays(normal, screen)) {
      const normalArea = screen.getDisplayMatching?.(normal)?.workArea || area;
      if (!coversWorkArea(normal, normalArea)) {
        return normal;
      }
    } else {
      const clamped = clampRectToDisplays(normal, screen, { fallbackWorkArea: area });
      if (clamped && !coversWorkArea(clamped, area)) {
        return clamped;
      }
    }
  }
  const width = Math.min(DEFAULT_NORMAL_SIZE.width, area.width);
  const height = Math.min(DEFAULT_NORMAL_SIZE.height, area.height);
  return {
    x: area.x + Math.round((area.width - width) / 2),
    y: area.y + Math.round((area.height - height) / 2),
    width,
    height,
  };
}

function sendWindowState(win) {
  if (!win || win.isDestroyed()) {
    return;
  }
  const payload = {
    maximized: isEffectivelyMaximized(win),
    fullscreen: win.isFullScreen(),
    minimizable: win.minimizable,
    maximizable: win.maximizable,
    // The Harness view keeps backgroundThrottling off (minimize blank-flash),
    // so its page cannot see that the window left the screen.
    visible: win.isVisible() && !win.isMinimized(),
  };
  if (!win.webContents.isDestroyed()) {
    win.webContents.send('shell:window-state', payload);
  }
  const harnessWc = getHarnessWebContents(win);
  if (harnessWc && !harnessWc.isDestroyed()) {
    harnessWc.send('shell:window-state', payload);
  }
}

function bindChromeIpc() {
  if (ipcBound) {
    return;
  }
  ipcBound = true;

  const register = createRegisterIpc(ipcMain);

  // Fire-and-forget window controls: the legacy contract silently ignores an
  // unauthorized sender, so `authorizedRole` (null on failure) is the
  // authorize result and the handler no-ops on it.
  register({
    channel: 'shell:window',
    authorize: (event) => authorizedRole(event, WINDOW_ROLES),
    handler: (event, role, action) => {
    if (!role) return;
    const win = windowFromEvent(event, role);
    if (!win || win.isDestroyed()) {
      return;
    }
    if (action === 'minimize' && win.minimizable) {
      // After a caption-classified mousedown, Windows ignores minimize/maximize
      // in the same turn; run on the next tick.
      setImmediate(() => {
        if (!win.isDestroyed() && win.minimizable) {
          win.minimize();
        }
      });
    } else if (action === 'maximize' && win.maximizable) {
      setImmediate(() => {
        if (win.isDestroyed() || !win.maximizable) {
          return;
        }
        if (toggleNativeMaximize(win)) return;
        if (win.isMaximized()) {
          win.unmaximize();
        } else if (isEffectivelyMaximized(win)) {
          // Fake-maximized transparent window: native unmaximize is a no-op,
          // snap back to a real windowed rect (tracked normal bounds, or a
          // centered default when the tracked rect itself fills the work area).
          win.setBounds(restorableNormalBounds(win));
        } else {
          win._dshNormalBounds = win.getBounds();
          win.maximize();
        }
      });
    } else if (action === 'close') {
      win.close();
    }
    },
  });

  register({
    channel: 'shell:window-state',
    authorize: (event) => assertIpcSender(event, WINDOW_ROLES),
    handler: (event, role) => {
    const win = windowFromEvent(event, role);
    if (!win || win.isDestroyed()) {
      return { maximized: false, fullscreen: false, minimizable: true, maximizable: true };
    }
    return {
      maximized: isEffectivelyMaximized(win),
      fullscreen: win.isFullScreen(),
      minimizable: win.minimizable,
      maximizable: win.maximizable,
    };
    },
  });

  register({
    channel: 'shell:chrome-metrics',
    authorize: (event) => authorizedRole(event, [IPC_ROLES.HARNESS]),
    handler: (event, role, metrics) => {
    if (!role) return;
    const win = windowFromEvent(event, role);
    if (win && metrics?.bg) {
      paintBackground(win, metrics.bg);
    }
    if (win && typeof metrics?.desktopTabs === 'boolean') {
      syncMacTrafficLights(win, metrics.desktopTabs);
    }
    },
  });

  // Only the owned harness view may swap the main window's frame material:
  // acrylic requires Windows 11 22H2+ DWM, while crystal works on Windows 10/11.
  register({
    channel: 'shell:window-material',
    authorize: (/** @type {Electron.IpcMainEvent} */ event) => authorizedRole(event, [IPC_ROLES.HARNESS]),
    handler: (
      /** @type {Electron.IpcMainEvent} */ event,
      /** @type {string | null} */ role,
      /** @type {unknown} */ material,
    ) => {
      if (!role || !isValidWindowMaterial(material)) return;
      if (material === 'acrylic' && !windowsAcrylicSupported()) return;
      if (material === 'crystal' && !windowsCrystalSupported()) return;
      if (!windowsCrystalSupported() && !windowsAcrylicSupported()) return;
      const win = windowFromEvent(event, role);
      if (!win || win.isDestroyed()) return;
      try {
        const isTransparent = transparentWindows.has(win);
        const applied = applyWindowMaterial(win, material, {
          transparent: isTransparent,
          restoreColor: isTransparent ? currentTheme().bg : chromeBackgroundFor(win),
          crystalFrost: windowsAcrylicSupported(),
          view: getOwnedHarnessView(win),
        });
        if (!applied) {
          console.warn('[chrome] Failed to apply native window material:', material);
        }
      } catch (error) {
        console.warn('[chrome] Failed to apply window material:', error);
      }
    },
  });
}

// Transient rejections happen when the eval races a navigation frame swap —
// without a retry the window keeps the page but loses controls and the
// rounded silhouette until the next navigation event happens to land.
const CHROME_INJECT_RETRY_MS = [250, 700, 1500, 3000];
// Overlapping callers (nav events, focus/show re-asserts) must not stack
// retry loops — one in-flight loop per WebContents already re-gates on the
// current URL each attempt, so a second caller adds nothing.
const injectInflight = new WeakSet();

async function syncHarnessChrome(win, webContents = win.webContents) {
  if (!webContents || injectInflight.has(webContents)) {
    return;
  }
  injectInflight.add(webContents);
  try {
    for (let attempt = 0; ; attempt += 1) {
      if (win.isDestroyed() || webContents.isDestroyed() || !isHarnessUrl(webContents.getURL())) {
        return;
      }
      try {
        const sample = await webContents.executeJavaScript(buildHarnessInjectScript());
        if (sample?.bg) {
          paintBackground(win, sample.bg);
        }
        if (typeof sample?.desktopTabs === 'boolean') {
          syncMacTrafficLights(win, sample.desktopTabs);
        }
        return;
      } catch {
        const delay = CHROME_INJECT_RETRY_MS[attempt];
        if (delay === undefined) {
          paintBackground(win, currentTheme().bg);
          return;
        }
        await new Promise((resolve) => setTimeout(resolve, delay));
      }
    }
  } finally {
    injectInflight.delete(webContents);
  }
}

const CHROME_ALIVE_PROBE = 'Boolean(window.__dshShellChromeBound && document.getElementById("dshd-shell-controls"))';

/**
 * Lightweight focus/show check: avoid shipping and re-compiling ~50KB of injected
 * chrome + star-prompt scripts across IPC when the injected nodes are already mounted.
 * @param {Electron.BrowserWindow} win
 * @param {Electron.WebContents} [webContents]
 */
async function reassertHarnessChrome(win, webContents = win.webContents) {
  if (!win || win.isDestroyed() || !webContents || webContents.isDestroyed() || injectInflight.has(webContents)) {
    return;
  }
  if (!isHarnessUrl(webContents.getURL())) {
    return;
  }
  try {
    const alive = await webContents.executeJavaScript(CHROME_ALIVE_PROBE);
    if (alive === true) {
      return;
    }
  } catch {
    // Fall through to full sync if the probe raced a frame swap.
  }
  await syncHarnessChrome(win, webContents);
}

function prepareHarnessChrome(win) {
  paintBackground(win, currentTheme().bg);
}

function applyAppTheme() {
  const theme = currentTheme();
  emitThemeChange(theme);
  for (const win of BrowserWindow.getAllWindows()) {
    const harnessWc = getHarnessWebContents(win);
    if (harnessWc && isHarnessUrl(harnessWc.getURL())) {
      syncHarnessChrome(win, harnessWc);
    } else if (isHarnessUrl(win.webContents.getURL())) {
      syncHarnessChrome(win);
    } else {
      paintBackground(win, chromeBackgroundFor(win, theme));
      win.webContents.send('shell:theme', theme);
    }
    sendWindowState(win);
  }
  return theme;
}

/**
 * Broadcast the active UI locale (`en` or `zh`) to every open desktop
 * lifecycle window so open Boot, Launcher, Update Center, and Magpie windows
 * update immediately without reloading.
 * @param {unknown} [explicitLocale]
 * @returns {'zh' | 'en'}
 */
function applyAppLocale(explicitLocale) {
  const locale = normalizeLocale(explicitLocale !== undefined ? explicitLocale : loadConfig().locale);
  emitLocaleChange(locale);
  for (const win of BrowserWindow.getAllWindows()) {
    if (!win || win.isDestroyed() || !win.webContents || win.webContents.isDestroyed()) continue;
    const harnessWc = getHarnessWebContents(win);
    if (harnessWc && isHarnessUrl(harnessWc.getURL())) {
      continue;
    }
    if (isHarnessUrl(win.webContents.getURL())) {
      continue;
    }
    try {
      const url = win.webContents.getURL() || '';
      if (/update-center\.html(?:[?#].*)?$/u.test(url)) {
        win.setTitle(locale === 'en' ? 'Updates' : '更新');
      }
      win.webContents.send('shell:locale', locale);
    } catch {
      // Ignore windows mid-teardown.
    }
  }
  return locale;
}

/**
 * Repaint every window when the OS light/dark preference flips so themes
 * that follow the system table stay current without a restart.
 * Injectable for tests; returns an unsubscribe.
 */
function watchSystemTheme({ theme = nativeTheme, apply = applyAppTheme } = {}) {
  if (!theme || typeof theme.on !== 'function') {
    return () => {};
  }
  const listener = () => apply();
  theme.on('updated', listener);
  return () => {
    if (typeof theme.off === 'function') {
      theme.off('updated', listener);
    } else if (typeof theme.removeListener === 'function') {
      theme.removeListener('updated', listener);
    }
  };
}

function attachIntegratedChrome(win, options = {}) {
  // Only transparent frameless Windows windows need the Win32 style + DWMNCRP_DISABLED
  // shim; opaque native-frame windows already get DWM animations, corners, and shadows.
  if (transparentWindows.has(win)) {
    enableNativeWindowMotion(win);
  }
  if (process.platform === 'darwin') {
    win.setWindowButtonPosition({ x: 16, y: options.role === 'launcher' ? 9 : MAC_TRAFFIC_LIGHT_Y });
    win.setWindowButtonVisibility(true);
  }
  if (options.role) {
    chromeRoles.set(win, options.role);
  }
  bindChromeIpc();
  hideNativeMenu(win);
  paintBackground(win, chromeBackgroundFor(win));

  const apply = () => {
    if (win.isDestroyed()) {
      return;
    }
    hideNativeMenu(win);
    sendWindowState(win);
    if (isHarnessUrl(win.webContents.getURL())) {
      prepareHarnessChrome(win);
      syncHarnessChrome(win);
      return;
    }
    if (/** @type {{ role?: string }} */ (options).role !== 'launcher') {
      syncMacTrafficLights(win, false);
    }
    paintBackground(win, chromeBackgroundFor(win));
  };

  // Fake-maximized transparent windows never flip isMaximized(), so the
  // effective state is tracked from geometry: push on every transition and
  // keep the last normal rect for the restore path in 'shell:window'.
  win._dshNormalBounds = win.getBounds();
  let lastMaximized = null;
  const syncMaximizedState = () => {
    if (win.isDestroyed() || !transparentWindows.has(win)) {
      return;
    }
    const maximized = isEffectivelyMaximized(win);
    if (maximized !== lastMaximized) {
      lastMaximized = maximized;
      sendWindowState(win);
    }
    if (!maximized && canCaptureNormalBounds(win)) {
      const nextBounds = win.getBounds();
      if (isValidRect(nextBounds)) {
        win._dshNormalBounds = nextBounds;
      }
    }
  };
  win.on('resize', syncMaximizedState);
  win.on('moved', syncMaximizedState);
  win.on('maximize', () => sendWindowState(win));
  win.on('unmaximize', () => sendWindowState(win));
  win.on('enter-full-screen', () => sendWindowState(win));
  win.on('leave-full-screen', () => sendWindowState(win));
  for (const event of ['minimize', 'restore', 'hide', 'show']) win.on(event, () => sendWindowState(win));
  const reassertInPage = () => {
    if (win.isDestroyed()) {
      return;
    }
    if (isHarnessUrl(win.webContents.getURL())) {
      void reassertHarnessChrome(win);
      return;
    }
    sendWindowState(win);
  };
  win.webContents.on('did-finish-load', apply);
  win.webContents.on('dom-ready', apply);
  win.webContents.on('did-navigate-in-page', reassertInPage);
}

/**
 * Reset native window acrylic when detaching the harness view back to boot or closing.
 * @param {Electron.BrowserWindow | null | undefined} win
 * @returns {boolean}
 */
function clearWindowMaterial(win) {
  if (!win || win.isDestroyed()) {
    return false;
  }
  return resetWindowMaterial(win, {
    transparent: transparentWindows.has(win),
    restoreColor: chromeBackgroundFor(win),
    view: getOwnedHarnessView(win),
  });
}

module.exports = {
  TITLEBAR_HEIGHT,
  bindChromeIpc,
  windowChrome,
  shellWindowChrome,
  hideNativeMenu,
  attachIntegratedChrome,
  applyAppTheme,
  applyAppLocale,
  watchSystemTheme,
  prepareHarnessChrome,
  syncHarnessChrome,
  reassertHarnessChrome,
  isEffectivelyMaximized,
  restorableNormalBounds,
  currentTheme,
  isHarnessUrl,
  markWindowTransparent,
  paintBackground,
  officialShellBackground,
  resetWindowMaterial: clearWindowMaterial,
};
