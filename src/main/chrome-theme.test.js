'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');
const { EventEmitter } = require('node:events');
const { pathToFileURL } = require('node:url');
const path = require('node:path');

const chromePath = require.resolve('./chrome');

function stubModule(id, exports) {
  const filename = require.resolve(id);
  const previous = require.cache[filename];
  require.cache[filename] = {
    id: filename,
    filename,
    loaded: true,
    exports,
  };
  return { filename, previous };
}

function loadChrome({ mainWindow = null, launcherWindow = null, screen: screenOverrides = null } = {}) {
  const ipcListeners = new Map();
  const ipcHandlers = new Map();
  const defaultScreen = {
    getDisplayMatching: () => ({ workArea: { x: 0, y: 0, width: 1707, height: 920 } }),
  };
  const restoreEntries = [
    stubModule('electron', {
      BrowserWindow: { getAllWindows: () => [], fromWebContents: (wc) => wc.owner },
      ipcMain: {
        on(channel, listener) { ipcListeners.set(channel, listener); },
        handle(channel, handler) { ipcHandlers.set(channel, handler); },
      },
      nativeTheme: { shouldUseDarkColors: false, on() {}, off() {} },
      screen: screenOverrides ? { ...defaultScreen, ...screenOverrides } : defaultScreen,
    }),
    stubModule('./config', { loadConfig: () => ({}) }),
    stubModule('./window-registry', {
      getMainWindow: () => mainWindow,
      getLauncherWindow: () => launcherWindow,
      getHarnessView: () => null,
      getHarnessWebContents: (win) => win?.harnessWc || null,
      getHarnessOrigin: () => 'http://127.0.0.1:3080',
      emitThemeChange: () => {},
    }),
  ];
  const authPath = require.resolve('./ipc-authorization');
  const previousChrome = require.cache[chromePath];
  const previousAuth = require.cache[authPath];
  delete require.cache[chromePath];
  delete require.cache[authPath];
  const chrome = require('./chrome');
  return {
    chrome,
    ipcListeners,
    ipcHandlers,
    restore() {
      delete require.cache[chromePath];
      delete require.cache[authPath];
      if (previousChrome) require.cache[chromePath] = previousChrome;
      if (previousAuth) require.cache[authPath] = previousAuth;
      for (const { filename, previous } of restoreEntries) {
        if (previous) require.cache[filename] = previous;
        else delete require.cache[filename];
      }
    },
  };
}

test('watchSystemTheme applies the theme on OS updates and unsubscribes cleanly', () => {
  const { chrome, restore } = loadChrome();
  try {
    const theme = new EventEmitter();
    let applied = 0;
    const unsubscribe = chrome.watchSystemTheme({ theme, apply: () => { applied += 1; } });
    theme.emit('updated');
    theme.emit('updated');
    assert.equal(applied, 2);
    unsubscribe();
    theme.emit('updated');
    assert.equal(applied, 2, 'listener must be removed after unsubscribe');
    assert.equal(theme.listenerCount('updated'), 0);
  } finally {
    restore();
  }
});

test('watchSystemTheme is a no-op without a usable nativeTheme', () => {
  const { chrome, restore } = loadChrome();
  try {
    assert.equal(typeof chrome.watchSystemTheme({ theme: null, apply: () => {} }), 'function');
    chrome.watchSystemTheme({ theme: null, apply: () => {} })();
  } finally {
    restore();
  }
});

test('isEffectivelyMaximized treats a work-area-covering transparent window as maximized', () => {
  const { chrome, restore } = loadChrome();
  try {
    const win = {
      isDestroyed: () => false,
      isMinimized: () => false,
      isMaximized: () => false,
      getBounds: () => ({ x: 0, y: 0, width: 1707, height: 920 }),
    };
    assert.equal(chrome.isEffectivelyMaximized(win), false, 'native windows must not fake maximization from bounds');
    chrome.markWindowTransparent(win);
    assert.equal(chrome.isEffectivelyMaximized(win), true);
    win.getBounds = () => ({ x: 100, y: 20, width: 1440, height: 920 });
    assert.equal(chrome.isEffectivelyMaximized(win), false);
    win.isMaximized = () => true;
    assert.equal(chrome.isEffectivelyMaximized(win), true);
    win.isMinimized = () => true;
    assert.equal(chrome.isEffectivelyMaximized(win), false);
  } finally {
    restore();
  }
});

test('shell window policy keeps transparent 20px alpha framing on Windows', () => {
  const platform = Object.getOwnPropertyDescriptor(process, 'platform');
  Object.defineProperty(process, 'platform', { configurable: true, value: 'win32' });
  const { chrome, restore } = loadChrome();
  try {
    const options = chrome.shellWindowChrome({ transparent: false, thickFrame: false, roundedCorners: true, backgroundColor: '#ffffff' });
    assert.equal(options.transparent, true, 'Windows shell windows stay transparent for the CSS 20px rounded silhouette');
    assert.equal(options.thickFrame, true);
    assert.equal(options.roundedCorners, false, 'Windows shell windows opt out of the 8px DWM corner mask');
    assert.equal(options.titleBarStyle, undefined);
    assert.equal(options.backgroundColor, '#00000000');
    assert.equal(chrome.windowChrome({ transparent: true }).transparent, true, 'pet/overlay transparency stays available');
  } finally {
    restore();
    Object.defineProperty(process, 'platform', platform);
  }
});

test('macOS shell windows retain their alpha silhouette and expose native traffic lights only for shell chrome', () => {
  const platform = Object.getOwnPropertyDescriptor(process, 'platform');
  Object.defineProperty(process, 'platform', { configurable: true, value: 'darwin' });
  const { chrome, restore } = loadChrome();
  try {
    const options = chrome.shellWindowChrome();
    assert.equal(options.frame, false);
    assert.equal(options.transparent, true);
    assert.equal(options.roundedCorners, true, 'AppKit titled style must remain available for native buttons');
    assert.equal(options.titleBarStyle, 'hidden');
    assert.deepEqual(options.trafficLightPosition, { x: 16, y: 13 });
    assert.equal(chrome.windowChrome().titleBarStyle, undefined, 'pet/overlay windows must not gain native buttons');
    assert.equal(chrome.windowChrome().trafficLightPosition, undefined);
    for (const role of [undefined, 'launcher']) {
      const win = chromeTestWindow();
      chrome.attachIntegratedChrome(win, { role });
      assert.deepEqual(win.buttonPosition, { x: 16, y: role === 'launcher' ? 9 : 13 });
      assert.equal(win.buttonVisibility, true);
    }
  } finally {
    restore();
    Object.defineProperty(process, 'platform', platform);
  }
});

test('minimize, hide and restore publish window visibility to boot and harness', () => {
  const platform = Object.getOwnPropertyDescriptor(process, 'platform');
  Object.defineProperty(process, 'platform', { configurable: true, value: 'darwin' });
  const win = chromeTestWindow();
  const viewStates = [];
  win.harnessWc = { isDestroyed: () => false, send: (channel, state) => viewStates.push({ channel, state }) };
  const { chrome, restore } = loadChrome({ mainWindow: win });
  try {
    chrome.attachIntegratedChrome(win);
    win.minimized = true;
    win.emit('minimize');
    assert.equal(win.states.at(-1).state.visible, false);
    assert.equal(viewStates.at(-1).state.visible, false);
    win.minimized = false;
    win.emit('restore');
    assert.equal(viewStates.at(-1).state.visible, true);
    win.visible = false;
    win.emit('hide');
    assert.equal(viewStates.at(-1).state.visible, false);
    win.visible = true;
    win.emit('show');
    assert.equal(viewStates.at(-1).state.visible, true);
  } finally {
    restore();
    Object.defineProperty(process, 'platform', platform);
  }
});

test('macOS native fullscreen transitions publish the current state to boot and harness', () => {
  const platform = Object.getOwnPropertyDescriptor(process, 'platform');
  Object.defineProperty(process, 'platform', { configurable: true, value: 'darwin' });
  const win = chromeTestWindow();
  const viewStates = [];
  win.harnessWc = { isDestroyed: () => false, send: (channel, state) => viewStates.push({ channel, state }) };
  const { chrome, ipcHandlers, restore } = loadChrome({ mainWindow: win });
  try {
    chrome.attachIntegratedChrome(win);
    const event = { sender: win.webContents, senderFrame: win.webContents.mainFrame };
    assert.equal(ipcHandlers.get('shell:window-state')(event).fullscreen, false);
    win.fullscreen = true;
    win.emit('enter-full-screen');
    assert.equal(win.states.at(-1).state.fullscreen, true);
    assert.equal(viewStates.at(-1).state.fullscreen, true);
    assert.equal(ipcHandlers.get('shell:window-state')(event).fullscreen, true);
    win.fullscreen = false;
    win.emit('leave-full-screen');
    assert.equal(win.states.at(-1).state.fullscreen, false);
    assert.equal(viewStates.at(-1).state.fullscreen, false);
  } finally {
    restore();
    Object.defineProperty(process, 'platform', platform);
  }
});

function chromeTestWindow() {
  const win = new EventEmitter();
  const wc = new EventEmitter();
  const url = pathToFileURL(path.join(__dirname, '../renderer/boot.html')).href;
  wc.mainFrame = { url };
  wc.getURL = () => url;
  wc.isDestroyed = () => false;
  win.states = [];
  wc.send = (channel, state) => win.states.push({ channel, state });
  wc.owner = win;
  win.webContents = wc;
  win.isDestroyed = () => false;
  win.minimized = false;
  win.visible = true;
  win.isMinimized = () => win.minimized;
  win.isVisible = () => win.visible;
  win.isMaximized = () => false;
  win.fullscreen = false;
  win.isFullScreen = () => win.fullscreen;
  win.getBounds = () => ({ x: 80, y: 60, width: 1440, height: 920 });
  win.setAutoHideMenuBar = () => {};
  win.setMenuBarVisibility = () => {};
  win.setBackgroundColor = () => {};
  win.setWindowButtonPosition = (position) => { win.buttonPosition = position; };
  win.setWindowButtonVisibility = (visible) => { win.buttonVisibility = visible; };
  win.minimizable = true;
  win.maximizable = true;
  return win;
}

test('restorableNormalBounds falls back to a centered default when the tracked rect fills the work area', () => {
  const { chrome, restore } = loadChrome();
  try {
    // A window whose tracked normal bounds already cover the work area (e.g.
    // a small display) must still restore to a real windowed rect, or the
    // maximize button becomes a silent no-op.
    const win = {
      _dshNormalBounds: { x: 0, y: 0, width: 1707, height: 920 },
      getBounds: () => ({ x: 0, y: 0, width: 1707, height: 920 }),
    };
    const restored = chrome.restorableNormalBounds(win);
    assert.equal(restored.width, 1440);
    assert.equal(restored.height, 920);
    assert.equal(restored.x, Math.round((1707 - 1440) / 2));
    assert.equal(restored.y, 0);
    // A tracked rect that does not cover the work area is used as-is.
    win._dshNormalBounds = { x: 40, y: 30, width: 1200, height: 700 };
    assert.deepEqual(chrome.restorableNormalBounds(win), win._dshNormalBounds);
    // No tracked rect at all falls back to the same centered default.
    delete win._dshNormalBounds;
    assert.equal(chrome.restorableNormalBounds(win).width, 1440);
  } finally {
    restore();
  }
});

test('syncHarnessChrome retries the inject after a transient eval rejection', async () => {
  const { chrome, restore } = loadChrome();
  try {
    let calls = 0;
    const win = { isDestroyed: () => false, setBackgroundColor() {} };
    const wc = {
      isDestroyed: () => false,
      getURL: () => 'http://127.0.0.1:3080/',
      executeJavaScript: () => {
        calls += 1;
        return calls === 1
          ? Promise.reject(new Error('main frame was swapped'))
          : Promise.resolve({ bg: '#112233' });
      },
    };
    await chrome.syncHarnessChrome(win, wc);
    assert.equal(calls, 2, 'one transient rejection must trigger a retry');
  } finally {
    restore();
  }
});

test('reassertHarnessChrome skips full ~50KB injection when chrome controls are already mounted', async () => {
  const { chrome, restore } = loadChrome();
  try {
    const scripts = [];
    const win = { isDestroyed: () => false, setBackgroundColor() {} };
    const wc = {
      isDestroyed: () => false,
      getURL: () => 'http://127.0.0.1:3080/',
      executeJavaScript: (script) => {
        scripts.push(script);
        return Promise.resolve(true);
      },
    };
    await chrome.reassertHarnessChrome(win, wc);
    assert.equal(scripts.length, 1);
    assert.ok(scripts[0].length < 200, 'healthy focus return must run only the 1-line probe');
  } finally {
    restore();
  }
});

test('syncHarnessChrome stops retrying once the view leaves the harness origin', async () => {
  const { chrome, restore } = loadChrome();
  try {
    let calls = 0;
    const win = { isDestroyed: () => false, setBackgroundColor() {} };
    const wc = {
      isDestroyed: () => false,
      getURL: () => (calls === 0 ? 'http://127.0.0.1:3080/' : 'chrome-error://dead/'),
      executeJavaScript: () => {
        calls += 1;
        return Promise.reject(new Error('frame gone'));
      },
    };
    await chrome.syncHarnessChrome(win, wc);
    assert.equal(calls, 1, 'a non-harness retry target must abort the retry loop');
  } finally {
    restore();
  }
});

test('restorableNormalBounds clamps or centers _dshNormalBounds when its original display is removed from screen.getAllDisplays()', () => {
  const activeWorkArea = { x: 0, y: 0, width: 1707, height: 920 };
  const { chrome, restore } = loadChrome({
    screen: {
      getAllDisplays: () => [{ workArea: activeWorkArea }],
      getPrimaryDisplay: () => ({ workArea: activeWorkArea }),
      getDisplayMatching: () => ({ workArea: activeWorkArea }),
    },
  });
  try {
    // Off-screen normal bounds from an unplugged external monitor clamp into the remaining active display
    const win = {
      _dshNormalBounds: { x: 2400, y: 80, width: 1200, height: 700 },
      getBounds: () => ({ x: 0, y: 0, width: 1707, height: 920 }),
    };
    assert.deepEqual(chrome.restorableNormalBounds(win), {
      x: 1707 - 1200,
      y: 80,
      width: 1200,
      height: 700,
    });

    // Off-screen normal bounds larger than the remaining display fall back to centered DEFAULT_NORMAL_SIZE
    win._dshNormalBounds = { x: 2400, y: 80, width: 2560, height: 1440 };
    assert.deepEqual(chrome.restorableNormalBounds(win), {
      x: Math.round((1707 - 1440) / 2),
      y: 0,
      width: 1440,
      height: 920,
    });

    // Invalid normal bounds fall back to centered DEFAULT_NORMAL_SIZE
    win._dshNormalBounds = { x: Number.NaN, y: 0, width: 0, height: -100 };
    assert.deepEqual(chrome.restorableNormalBounds(win), {
      x: Math.round((1707 - 1440) / 2),
      y: 0,
      width: 1440,
      height: 920,
    });
  } finally {
    restore();
  }
});

test('syncMaximizedState preserves _dshNormalBounds during minimize, hide, fullscreen, and destroyed transitions', () => {
  const platform = Object.getOwnPropertyDescriptor(process, 'platform');
  Object.defineProperty(process, 'platform', { configurable: true, value: 'darwin' });
  const win = chromeTestWindow();
  let currentBounds = { x: 80, y: 60, width: 1200, height: 760 };
  let destroyed = false;
  win.getBounds = () => ({ ...currentBounds });
  win.isDestroyed = () => destroyed;
  const { chrome, restore } = loadChrome({ mainWindow: win });
  try {
    chrome.markWindowTransparent(win);
    chrome.attachIntegratedChrome(win);
    assert.deepEqual(win._dshNormalBounds, { x: 80, y: 60, width: 1200, height: 760 });

    // Minimize with bogus OS minimized bounds must NOT overwrite _dshNormalBounds
    win.minimized = true;
    currentBounds = { x: -32000, y: -32000, width: 160, height: 28 };
    win.emit('moved');
    win.emit('resize');
    assert.deepEqual(win._dshNormalBounds, { x: 80, y: 60, width: 1200, height: 760 });

    // Hidden window must NOT overwrite _dshNormalBounds
    win.minimized = false;
    win.visible = false;
    currentBounds = { x: 0, y: 0, width: 400, height: 300 };
    win.emit('moved');
    win.emit('resize');
    assert.deepEqual(win._dshNormalBounds, { x: 80, y: 60, width: 1200, height: 760 });

    // Fullscreen window must NOT overwrite _dshNormalBounds
    win.visible = true;
    win.fullscreen = true;
    currentBounds = { x: 0, y: 0, width: 1707, height: 960 };
    win.emit('resize');
    assert.deepEqual(win._dshNormalBounds, { x: 80, y: 60, width: 1200, height: 760 });

    // Normal visible window updates _dshNormalBounds
    win.fullscreen = false;
    currentBounds = { x: 120, y: 90, width: 1100, height: 720 };
    win.emit('moved');
    assert.deepEqual(win._dshNormalBounds, { x: 120, y: 90, width: 1100, height: 720 });

    // Destroyed window skips saving _dshNormalBounds
    destroyed = true;
    currentBounds = { x: 0, y: 0, width: 100, height: 100 };
    win.emit('resize');
    assert.deepEqual(win._dshNormalBounds, { x: 120, y: 90, width: 1100, height: 720 });
  } finally {
    restore();
    Object.defineProperty(process, 'platform', platform);
  }
});

test('non-transparent windows skip resize geometry sync while transparent windows still track bounds', () => {
  const win = chromeTestWindow();
  let getBoundsCalls = 0;
  let bounds = { x: 80, y: 60, width: 1200, height: 800 };
  win.getBounds = () => {
    getBoundsCalls += 1;
    return bounds;
  };
  const { chrome, restore } = loadChrome({ mainWindow: win });
  try {
    chrome.attachIntegratedChrome(win);
    const baselineBoundsCalls = getBoundsCalls;
    win.states.length = 0;

    bounds = { x: 0, y: 0, width: 1707, height: 920 };
    win.emit('resize');
    assert.equal(getBoundsCalls, baselineBoundsCalls, 'opaque resize must skip syncMaximizedState geometry reads');
    assert.equal(win.states.length, 0, 'opaque resize must not push fake-maximized state');

    chrome.markWindowTransparent(win);
    win.emit('resize');
    assert.ok(getBoundsCalls > baselineBoundsCalls, 'transparent window resize must evaluate bounds');
    assert.equal(win.states.at(-1).state.maximized, true);
  } finally {
    restore();
  }
});

test('did-navigate-in-page on harness window uses lightweight alive probe instead of full reinjection', async () => {
  const win = chromeTestWindow();
  const harnessUrl = 'http://127.0.0.1:3080/chat/123';
  win.webContents.getURL = () => harnessUrl;
  const scripts = [];
  win.webContents.executeJavaScript = (script) => {
    scripts.push(script);
    return Promise.resolve(true);
  };
  const { chrome, restore } = loadChrome({ mainWindow: win });
  try {
    chrome.attachIntegratedChrome(win);
    win.webContents.emit('did-navigate-in-page');
    await Promise.resolve();
    assert.equal(scripts.length, 1);
    assert.ok(scripts[0].length < 200, 'in-page navigation must run only the 1-line alive probe');
  } finally {
    restore();
  }
});

test('shell:chrome-metrics keeps macOS traffic light position unified at y=13 across desktopTabs true/false', () => {
  const platform = Object.getOwnPropertyDescriptor(process, 'platform');
  Object.defineProperty(process, 'platform', { configurable: true, value: 'darwin' });
  const win = chromeTestWindow();
  const harnessUrl = 'http://127.0.0.1:3080/';
  win.harnessWc = {
    mainFrame: { url: harnessUrl },
    isDestroyed: () => false,
    getURL: () => harnessUrl,
  };
  const { chrome, ipcListeners, restore } = loadChrome({ mainWindow: win });
  try {
    chrome.attachIntegratedChrome(win);
    assert.deepEqual(win.buttonPosition, { x: 16, y: 13 });

    const listener = ipcListeners.get('shell:chrome-metrics');
    assert.equal(typeof listener, 'function');
    const event = { sender: win.harnessWc, senderFrame: win.harnessWc.mainFrame };

    listener(event, { bg: '#181a1f', desktopTabs: true });
    assert.deepEqual(win.buttonPosition, { x: 16, y: 13 });

    listener(event, { desktopTabs: false });
    assert.deepEqual(win.buttonPosition, { x: 16, y: 13 });
  } finally {
    restore();
    Object.defineProperty(process, 'platform', platform);
  }
});

test('shell:chrome-metrics live-refreshes active acrylic/crystal tint on theme switches instead of sticking to neutral tint', () => {
  const win = chromeTestWindow();
  const harnessUrl = 'http://127.0.0.1:3080/';
  win.harnessWc = {
    mainFrame: { url: harnessUrl },
    isDestroyed: () => false,
    getURL: () => harnessUrl,
  };
  const acrylicEvents = [];
  const acrylicPath = require.resolve('./window-acrylic');
  const prevAcrylic = require.cache[acrylicPath];
  const materialPath = require.resolve('./window-material');
  const prevMaterial = require.cache[materialPath];
  const transparencyPath = require.resolve('./window-transparency');
  const prevTransparency = require.cache[transparencyPath];
  require.cache[acrylicPath] = {
    id: acrylicPath,
    filename: acrylicPath,
    loaded: true,
    exports: {
      prepareWindowAcrylic: () => true,
      setWindowAcrylic: (_w, visible, options) => {
        acrylicEvents.push([visible, options?.tintArgb ?? null]);
        return true;
      },
    },
  };
  require.cache[transparencyPath] = {
    id: transparencyPath,
    filename: transparencyPath,
    loaded: true,
    exports: {
      readSystemTransparencyEnabled: () => true,
      attachWindowTransparencySync: () => () => {},
    },
  };
  delete require.cache[materialPath];
  const realMaterial = require('./window-material');
  require.cache[materialPath].exports = {
    ...realMaterial,
    windowsAcrylicSupported: () => true,
    windowsCrystalSupported: () => true,
  };
  const { chrome, ipcListeners, restore } = loadChrome({ mainWindow: win });
  try {
    chrome.markWindowTransparent(win);
    chrome.bindChromeIpc();
    const materialListener = ipcListeners.get('shell:window-material');
    const metricsListener = ipcListeners.get('shell:chrome-metrics');
    const event = { sender: win.harnessWc, senderFrame: win.harnessWc.mainFrame };

    // Initial activation on transparent window receives currentTheme().bg (not #00000000).
    materialListener(event, 'acrylic');
    assert.equal(acrylicEvents.length, 1);
    assert.equal(acrylicEvents[0][0], true);
    assert.equal(
      acrylicEvents[0][1],
      realMaterial.deriveThemeTintArgb(chrome.currentTheme().bg, realMaterial.LIGHT_ACRYLIC_LUMINOSITY_TINT, realMaterial.DARK_ACRYLIC_LUMINOSITY_TINT),
    );

    // Switching themes via shell:chrome-metrics updates the active acrylic tint in place.
    metricsListener(event, { bg: '#14100b', desktopTabs: true });
    assert.deepEqual(acrylicEvents.at(-1), [true, 0x1414100B]);

    metricsListener(event, { bg: '#071411', desktopTabs: true });
    assert.deepEqual(acrylicEvents.at(-1), [true, 0x14071411]);

    // Switching to crystal preserves the latest theme color tint with crystal frost alpha.
    materialListener(event, 'crystal');
    assert.deepEqual(acrylicEvents.at(-1), [true, 0x08071411]);

    metricsListener(event, { bg: '#fbf6ee', desktopTabs: true });
    assert.deepEqual(acrylicEvents.at(-1), [true, 0x08FBF6EE]);
  } finally {
    restore();
    if (prevAcrylic) require.cache[acrylicPath] = prevAcrylic;
    else delete require.cache[acrylicPath];
    if (prevMaterial) require.cache[materialPath] = prevMaterial;
    else delete require.cache[materialPath];
    if (prevTransparency) require.cache[transparencyPath] = prevTransparency;
    else delete require.cache[transparencyPath];
  }
});

test('shell:window minimize leaves native fullscreen before minimizing and coalesces repeats', async () => {
  const win = chromeTestWindow();
  let minimizeCalls = 0;
  const setFullScreenCalls = [];
  win.minimize = () => { minimizeCalls += 1; };
  win.setFullScreen = (flag) => { setFullScreenCalls.push(flag); };
  const originalPlatformDescriptor = Object.getOwnPropertyDescriptor(process, 'platform');
  const { chrome, ipcListeners, restore } = loadChrome({ mainWindow: win });
  try {
    chrome.bindChromeIpc();
    const listener = ipcListeners.get('shell:window');
    assert.equal(typeof listener, 'function');
    const event = { sender: win.webContents, senderFrame: win.webContents.mainFrame };
    Object.defineProperty(process, 'platform', { configurable: true, value: 'darwin' });

    // Non-fullscreen keeps original setImmediate semantics.
    listener(event, 'minimize');
    assert.equal(minimizeCalls, 0);
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(minimizeCalls, 1);
    assert.deepEqual(setFullScreenCalls, []);

    // macOS fullscreen exits fullscreen once, minimizes on leave-full-screen.
    win.fullscreen = true;
    listener(event, 'minimize');
    listener(event, 'minimize');
    assert.deepEqual(setFullScreenCalls, [false]);
    assert.equal(minimizeCalls, 1);
    win.fullscreen = false;
    win.emit('leave-full-screen');
    assert.equal(minimizeCalls, 2);

    // Windows fullscreen keeps direct deferred minimize (no setFullScreen(false)).
    Object.defineProperty(process, 'platform', { configurable: true, value: 'win32' });
    win.fullscreen = true;
    listener(event, 'minimize');
    await new Promise((resolve) => setImmediate(resolve));
    assert.deepEqual(setFullScreenCalls, [false]);
    assert.equal(minimizeCalls, 3);

    // minimizable:false and destroyed windows are skipped safely.
    Object.defineProperty(process, 'platform', { configurable: true, value: 'darwin' });
    win.minimizable = false;
    win.fullscreen = true;
    listener(event, 'minimize');
    win.emit('leave-full-screen');
    await new Promise((resolve) => setImmediate(resolve));
    assert.deepEqual(setFullScreenCalls, [false]);
    assert.equal(minimizeCalls, 3);

    win.minimizable = true;
    win.fullscreen = false;
    win.isDestroyed = () => true;
    listener(event, 'minimize');
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(minimizeCalls, 3);
  } finally {
    Object.defineProperty(process, 'platform', originalPlatformDescriptor);
    restore();
  }
});
