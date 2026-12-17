'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const path = require('node:path');
const { pathToFileURL } = require('node:url');

const acrylicPath = require.resolve('./window-acrylic');
require.cache[acrylicPath] = { id: acrylicPath, filename: acrylicPath, loaded: true, exports: {
  prepareWindowAcrylic: () => true,
  setWindowAcrylic: (win, visible, options) => win.updateAcrylic?.(visible, options) ?? false,
} };

const {
  WINDOW_MATERIAL_ARGUMENT,
  ACRYLIC_MINIMUM_WINDOWS_BUILD,
  LIGHT_ACRYLIC_LUMINOSITY_TINT,
  DARK_ACRYLIC_LUMINOSITY_TINT,
  LIGHT_CRYSTAL_FROST_TINT,
  DARK_CRYSTAL_FROST_TINT,
  deriveThemeTintArgb,
  windowsAcrylicSupported,
  isValidWindowMaterial,
  hasAcrylicMaterial,
  hasCrystalMaterial,
  rememberChromeColor,
  applyWindowMaterial,
  resetWindowMaterial,
  syncWindowMaterialForSystemTransparency,
} = require('./window-material');

function stubModule(id, exports) {
  const filename = require.resolve(id);
  const previous = require.cache[filename];
  require.cache[filename] = { id: filename, filename, loaded: true, exports };
  return { filename, previous };
}

function fakeWindow({ isDestroyed = false } = {}) {
  const calls = [];
  const win = {
    isDestroyed: () => isDestroyed,
    setBackgroundMaterial(material) { calls.push(['setBackgroundMaterial', material]); },
    setBackgroundColor(color) { calls.push(['setBackgroundColor', color]); },
    updateAcrylic(visible) { calls.push(['updateAcrylic', visible]); return true; },
  };
  return { win, calls };
}

function loadChromeHarness({
  supported = true,
  crystalSupported = supported,
  mainWindow = null,
  launcherWindow = null,
  harnessWc = null,
  harnessOrigin = 'http://127.0.0.1:41234',
} = {}) {
  const ipcListeners = new Map();
  const ipcHandlers = new Map();
  const chromePath = require.resolve('./chrome');
  const windowMaterialPath = require.resolve('./window-material');
  const authPath = require.resolve('./ipc-authorization');
  const restoreEntries = [
    stubModule('electron', {
      BrowserWindow: { getAllWindows: () => [], fromWebContents: (wc) => wc?.owner ?? null },
      ipcMain: {
        on(channel, listener) { ipcListeners.set(channel, listener); },
        handle(channel, handler) { ipcHandlers.set(channel, handler); },
      },
      nativeTheme: { shouldUseDarkColors: false, on() {}, off() {} },
      screen: { getDisplayMatching: () => ({ workArea: { x: 0, y: 0, width: 1707, height: 920 } }) },
    }),
    stubModule('./config', { loadConfig: () => ({}) }),
    stubModule('./window-registry', {
      getMainWindow: () => mainWindow,
      getLauncherWindow: () => launcherWindow,
      getHarnessView: () => null,
      getHarnessWebContents: () => harnessWc,
      getHarnessOrigin: () => harnessOrigin,
      emitThemeChange: () => {},
    }),
  ];
  const previousChrome = require.cache[chromePath];
  const previousAuth = require.cache[authPath];
  const previousMaterial = require.cache[windowMaterialPath];
  delete require.cache[chromePath];
  delete require.cache[authPath];
  delete require.cache[windowMaterialPath];
  const realMaterial = require('./window-material');
  require.cache[windowMaterialPath].exports = {
    ...realMaterial,
    windowsAcrylicSupported: () => supported,
    windowsCrystalSupported: () => crystalSupported,
  };
  const chrome = require('./chrome');
  return {
    chrome,
    ipcListeners,
    ipcHandlers,
    restore() {
      delete require.cache[chromePath];
      delete require.cache[authPath];
      delete require.cache[windowMaterialPath];
      if (previousChrome) require.cache[chromePath] = previousChrome;
      if (previousAuth) require.cache[authPath] = previousAuth;
      if (previousMaterial) require.cache[windowMaterialPath] = previousMaterial;
      for (const { filename, previous } of restoreEntries) {
        if (previous) require.cache[filename] = previous;
        else delete require.cache[filename];
      }
    },
  };
}

test('windowsAcrylicSupported requires win32 and Windows 11 22H2+ build 22621', () => {
  assert.equal(ACRYLIC_MINIMUM_WINDOWS_BUILD, 22621);
  assert.equal(windowsAcrylicSupported('win32', '10.0.22621'), true);
  assert.equal(windowsAcrylicSupported('win32', '10.0.26200'), true);
  assert.equal(windowsAcrylicSupported('win32', '10.0.22000'), false);
  assert.equal(windowsAcrylicSupported('win32', '10.0.19045'), false);
  assert.equal(windowsAcrylicSupported('win32', '10.0.'), false);
  assert.equal(windowsAcrylicSupported('win32', '10.0.22621abc'), false);
  assert.equal(windowsAcrylicSupported('win32', ''), false);
  assert.equal(windowsAcrylicSupported('darwin', '24.0.0'), false);
  assert.equal(windowsAcrylicSupported('linux', '6.8.0'), false);
});

test('isValidWindowMaterial accepts only acrylic and none', () => {
  assert.equal(isValidWindowMaterial('acrylic'), true);
  assert.equal(isValidWindowMaterial('none'), true);
  assert.equal(isValidWindowMaterial('mica'), false);
  assert.equal(isValidWindowMaterial(''), false);
  assert.equal(isValidWindowMaterial(null), false);
  assert.equal(isValidWindowMaterial(123), false);
});

test('initial none leaves the transparent compositor surface untouched', () => {
  const { win, calls } = fakeWindow();
  assert.equal(applyWindowMaterial(win, 'none', { transparent: true }), true);
  assert.deepEqual(calls, []);
});

test('transparent shells use only the rounded composition visual', () => {
  const { win, calls } = fakeWindow();
  assert.equal(applyWindowMaterial(win, 'acrylic', { transparent: true, restoreColor: '#ffffff' }), true);
  assert.equal(hasAcrylicMaterial(win), true);
  assert.deepEqual(calls, [['updateAcrylic', true]]);

  assert.equal(applyWindowMaterial(win, 'none', { transparent: true, restoreColor: '#ffffff' }), true);
  assert.equal(hasAcrylicMaterial(win), false);
  assert.deepEqual(calls, [
    ['updateAcrylic', true],
    ['updateAcrylic', false],
  ]);
  applyWindowMaterial(win, 'none', { transparent: true });
  assert.equal(calls.length, 2);
});

test('a transparent window without a composition target never falls back to rectangular material', () => {
  const { win, calls } = fakeWindow();
  delete win.updateAcrylic;
  assert.equal(applyWindowMaterial(win, 'acrylic', { transparent: true }), false);
  assert.equal(hasAcrylicMaterial(win), false);
  assert.deepEqual(calls, []);
});

test('applyWindowMaterial clears opaque windows to transparent and restores cached chrome fill', () => {
  const { win, calls } = fakeWindow();
  rememberChromeColor(win, '#123456');
  rememberChromeColor(win, '#00000000');

  assert.equal(applyWindowMaterial(win, 'acrylic', { transparent: false, restoreColor: '#ffffff' }), true);
  assert.equal(hasAcrylicMaterial(win), true);
  assert.equal(applyWindowMaterial(win, 'none', { transparent: false, restoreColor: '#ffffff' }), true);
  assert.equal(hasAcrylicMaterial(win), false);
  assert.deepEqual(calls, [
    ['setBackgroundMaterial', 'acrylic'],
    ['setBackgroundColor', '#00000000'],
    ['setBackgroundMaterial', 'none'],
    ['setBackgroundColor', '#123456'],
  ]);

  const { win: fallbackWin, calls: fallbackCalls } = fakeWindow();
  applyWindowMaterial(fallbackWin, 'acrylic', { transparent: false });
  applyWindowMaterial(fallbackWin, 'none', { transparent: false, restoreColor: '#f9fafb' });
  assert.deepEqual(fallbackCalls, [
    ['setBackgroundMaterial', 'acrylic'],
    ['setBackgroundColor', '#00000000'],
    ['setBackgroundMaterial', 'none'],
    ['setBackgroundColor', '#f9fafb'],
  ]);
});

test('applyWindowMaterial and resetWindowMaterial reject invalid windows/materials cleanly', () => {
  const { win: destroyed, calls } = fakeWindow({ isDestroyed: true });
  assert.equal(applyWindowMaterial(destroyed, 'acrylic'), false);
  assert.equal(applyWindowMaterial(null, 'acrylic'), false);
  assert.equal(applyWindowMaterial({}, 'acrylic'), false);

  const { win: fresh, calls: freshCalls } = fakeWindow();
  assert.equal(applyWindowMaterial(fresh, 'mica'), false);
  assert.equal(resetWindowMaterial(fresh), false);
  assert.deepEqual(calls, []);
  assert.deepEqual(freshCalls, []);

  applyWindowMaterial(fresh, 'acrylic', { transparent: true });
  assert.equal(resetWindowMaterial(fresh, { transparent: true }), true);
  assert.equal(resetWindowMaterial(fresh, { transparent: true }), false);
  assert.deepEqual(freshCalls, [
    ['updateAcrylic', true],
    ['updateAcrylic', false],
  ]);
});

test('shell:window-material IPC accepts only validated harness loopback senders on supported Windows', () => {
  const harnessOrigin = 'http://127.0.0.1:41234';
  const harnessWc = {
    isDestroyed: () => false,
    mainFrame: { url: `${harnessOrigin}/app` },
    getURL: () => `${harnessOrigin}/app`,
    send() {},
  };
  const { win, calls } = fakeWindow();
  win.webContents = {
    isDestroyed: () => false,
    mainFrame: { url: pathToFileURL(path.join(__dirname, '../renderer/boot.html')).href },
    getURL: () => pathToFileURL(path.join(__dirname, '../renderer/boot.html')).href,
    send() {},
  };
  const { chrome, ipcListeners, restore } = loadChromeHarness({
    supported: true,
    mainWindow: win,
    harnessWc,
    harnessOrigin,
  });
  try {
    chrome.markWindowTransparent(win);
    chrome.bindChromeIpc();
    const listener = ipcListeners.get('shell:window-material');
    assert.equal(typeof listener, 'function');

    listener({ sender: harnessWc, senderFrame: harnessWc.mainFrame }, 'none');
    listener({ sender: harnessWc, senderFrame: harnessWc.mainFrame }, 'acrylic');
    listener({ sender: harnessWc, senderFrame: harnessWc.mainFrame }, 'none');
    // Spoofed boot / wrong frame / cross-origin / invalid payload must be ignored.
    listener({ sender: win.webContents, senderFrame: win.webContents.mainFrame }, 'acrylic');
    listener({ sender: harnessWc, senderFrame: { url: 'http://127.0.0.1:41234/sub' } }, 'acrylic');
    listener({ sender: harnessWc, senderFrame: { url: 'http://127.0.0.1:9999/app' } }, 'acrylic');
    listener({ sender: harnessWc, senderFrame: harnessWc.mainFrame }, 'mica');
    listener({ sender: harnessWc, senderFrame: harnessWc.mainFrame }, 42);

    assert.deepEqual(calls, [
      ['updateAcrylic', true],
      ['updateAcrylic', false],
    ]);
  } finally {
    restore();
  }
});

test('shell:window-material rejects toggles when windowsAcrylicSupported and windowsCrystalSupported are false', () => {
  const harnessOrigin = 'http://127.0.0.1:41234';
  const harnessWc = {
    isDestroyed: () => false,
    mainFrame: { url: `${harnessOrigin}/app` },
    getURL: () => `${harnessOrigin}/app`,
  };
  const { win, calls } = fakeWindow();
  const { chrome, ipcListeners, restore } = loadChromeHarness({
    supported: false,
    crystalSupported: false,
    mainWindow: win,
    harnessWc,
    harnessOrigin,
  });
  try {
    chrome.markWindowTransparent(win);
    chrome.bindChromeIpc();
    const listener = ipcListeners.get('shell:window-material');
    listener({ sender: harnessWc, senderFrame: harnessWc.mainFrame }, 'acrylic');
    listener({ sender: harnessWc, senderFrame: harnessWc.mainFrame }, 'crystal');
    assert.deepEqual(calls, []);
  } finally {
    restore();
  }
});

test('shell:window-material allows Win10 crystal while rejecting unsupported acrylic', () => {
  const harnessOrigin = 'http://127.0.0.1:41234';
  const harnessWc = {
    isDestroyed: () => false,
    mainFrame: { url: `${harnessOrigin}/app` },
    getURL: () => `${harnessOrigin}/app`,
  };
  const { win, calls } = fakeWindow();
  const { chrome, ipcListeners, restore } = loadChromeHarness({
    supported: false,
    crystalSupported: true,
    mainWindow: win,
    harnessWc,
    harnessOrigin,
  });
  try {
    chrome.markWindowTransparent(win);
    chrome.bindChromeIpc();
    const listener = ipcListeners.get('shell:window-material');
    listener({ sender: harnessWc, senderFrame: harnessWc.mainFrame }, 'acrylic');
    assert.deepEqual(calls, []);
    listener({ sender: harnessWc, senderFrame: harnessWc.mainFrame }, 'crystal');
    listener({ sender: harnessWc, senderFrame: harnessWc.mainFrame }, 'none');
    assert.deepEqual(calls, []);
  } finally {
    restore();
  }
});

test('chrome paintBackground skips opaque fills while acrylic is active and restores on off or reset', () => {
  const harnessOrigin = 'http://127.0.0.1:41234';
  const harnessWc = {
    isDestroyed: () => false,
    mainFrame: { url: `${harnessOrigin}/app` },
    getURL: () => `${harnessOrigin}/app`,
  };
  const { win, calls } = fakeWindow();
  win.webContents = { isDestroyed: () => false, getURL: () => 'about:blank' };
  const { chrome, ipcListeners, restore } = loadChromeHarness({
    supported: true,
    mainWindow: win,
    harnessWc,
    harnessOrigin,
  });
  try {
    chrome.bindChromeIpc();
    chrome.paintBackground(win, '#222429');
    const listener = ipcListeners.get('shell:window-material');
    listener({ sender: harnessWc, senderFrame: harnessWc.mainFrame }, 'acrylic');
    chrome.paintBackground(win, '#191b1f');
    assert.equal(chrome.resetWindowMaterial(win), true);
    assert.equal(chrome.resetWindowMaterial(win), false);
    assert.deepEqual(calls, [
      ['setBackgroundColor', '#222429'],
      ['setBackgroundMaterial', 'acrylic'],
      ['setBackgroundColor', '#00000000'],
      ['setBackgroundMaterial', 'none'],
      ['setBackgroundColor', '#191b1f'],
    ]);
  } finally {
    restore();
  }
});

test('window advertises native DWM material only with OS support and non-software GPU', async () => {
  for (const [supported, softwareRenderer] of [[true, false], [true, true], [false, false]]) {
    const windowPath = require.resolve('./window');
    const materialPath = require.resolve('./window-material');
    const electronPath = require.resolve('electron');
    const chromePath = require.resolve('./chrome');
    const pathsPath = require.resolve('./paths');
    const shortcutsPath = require.resolve('./shortcuts');
    const guestsPath = require.resolve('./browser-guests');
    const authPath = require.resolve('./ipc-authorization');
    const restoreList = [
      [electronPath, require.cache[electronPath]],
      [chromePath, require.cache[chromePath]],
      [pathsPath, require.cache[pathsPath]],
      [shortcutsPath, require.cache[shortcutsPath]],
      [guestsPath, require.cache[guestsPath]],
      [authPath, require.cache[authPath]],
      [materialPath, require.cache[materialPath]],
      [windowPath, require.cache[windowPath]],
    ];
    let createdViewOptions = null;
    const viewBgCalls = [];
    const resetCalls = [];
    class FakeWebContents extends EventEmitter {
      constructor() {
        super();
        this.session = {
          setPermissionRequestHandler() {},
          on() {},
          webRequest: { onHeadersReceived() {} },
        };
        this.destroyed = false;
        this.url = '';
      }
      isDestroyed() { return this.destroyed; }
      getURL() { return this.url; }
      setWindowOpenHandler() {}
      setZoomFactor() {}
      send() {}
      loadURL(url) { this.url = url; return Promise.resolve(); }
      executeJavaScript() {
        return Promise.resolve({ pending: false, ready: 1, total: 1, failed: false, hasApp: true, error: '' });
      }
      close() { this.destroyed = true; }
    }
    class FakeWebContentsView {
      constructor(options) { createdViewOptions = options; this.webContents = new FakeWebContents(); }
      setBounds() {}
      setBackgroundColor(c) { viewBgCalls.push(c); }
    }
    class FakeBrowserWindow extends EventEmitter {
      constructor() {
        super();
        this.webContents = new FakeWebContents();
        this.views = [];
        this.contentView = {
          children: this.views,
          addChildView: (view) => {
            const idx = this.views.indexOf(view);
            if (idx !== -1) this.views.splice(idx, 1);
            this.views.push(view);
          },
          removeChildView: (view) => {
            const idx = this.views.indexOf(view);
            if (idx !== -1) this.views.splice(idx, 1);
          },
        };
      }
      isDestroyed() { return false; }
      isMinimized() { return false; }
      isVisible() { return true; }
      show() {}
      focus() {}
      setAppDetails() {}
      setBackgroundColor() {}
      getContentBounds() { return { width: 1280, height: 800 }; }
      loadFile(file) {
        this.webContents.url = pathToFileURL(file).href;
        return Promise.resolve();
      }
    }
    try {
      require.cache[electronPath] = {
        id: electronPath,
        filename: electronPath,
        loaded: true,
        exports: {
          app: { isPackaged: false, getAppPath: () => 'C:/app' },
          WebContentsView: FakeWebContentsView,
          BrowserWindow: FakeBrowserWindow,
          nativeImage: { createFromPath: () => ({ isEmpty: () => true }) },
          screen: {},
        },
      };
      require.cache[chromePath] = {
        id: chromePath,
        filename: chromePath,
        loaded: true,
        exports: {
          shellWindowChrome: (o) => o,
          attachIntegratedChrome() {},
          hideNativeMenu() {},
          prepareHarnessChrome() {},
          syncHarnessChrome() {},
          reassertHarnessChrome() {},
          currentTheme: () => ({ bg: '#ffffff' }),
          markWindowTransparent() {},
          paintBackground() {},
          resetWindowMaterial(win) { resetCalls.push(win); return true; },
        },
      };
      require.cache[pathsPath] = {
        id: pathsPath,
        filename: pathsPath,
        loaded: true,
        exports: {
          rendererFile: (f) => path.join(__dirname, '..', 'renderer', f),
          assetFile: (f) => path.join(__dirname, '..', '..', 'assets', f),
          preloadFile: () => path.join(__dirname, '..', 'preload', 'index.js'),
        },
      };
      require.cache[shortcutsPath] = { id: shortcutsPath, filename: shortcutsPath, loaded: true, exports: { getShortcutService: () => null } };
      require.cache[guestsPath] = { id: guestsPath, filename: guestsPath, loaded: true, exports: { getBrowserGuests: () => null } };
      require.cache[authPath] = { id: authPath, filename: authPath, loaded: true, exports: { registerPrivilegedSurfaces() {} } };
      delete require.cache[materialPath];
      const realMaterial = require('./window-material');
      require.cache[materialPath].exports = {
        ...realMaterial,
        windowsAcrylicSupported: () => supported,
        windowsCrystalSupported: () => supported,
      };
      delete require.cache[windowPath];
      const winMod = require('./window');
      winMod.setRenderHintsSource(Promise.resolve({
        lowPower: softwareRenderer,
        reason: softwareRenderer ? 'software-compositing' : 'discrete',
        device: '',
      }));
      await winMod.showHarness('http://127.0.0.1:41234/app');
      assert.equal(
        createdViewOptions.webPreferences.additionalArguments.includes(WINDOW_MATERIAL_ARGUMENT),
        supported && !softwareRenderer,
      );
      if (process.platform === 'win32') {
        assert.equal(viewBgCalls[0], '#ffffff', 'Windows WebContentsView starts opaque to unlock DirectFlip');
      }
      const owner = winMod.getMainWindow();
      winMod.hideHarnessView(owner);
      assert.equal(resetCalls.includes(owner), true);
    } finally {
      for (const [id, entry] of restoreList) {
        if (entry) require.cache[id] = entry;
        else delete require.cache[id];
      }
    }
  }
});

test('opaque window material maps crystal to native mica and syncs WebContentsView backgroundColor for DirectFlip', () => {
  const { win, calls } = fakeWindow();
  const viewBg = [];
  const view = { setBackgroundColor: (c) => viewBg.push(c) };
  assert.equal(applyWindowMaterial(win, 'crystal', { transparent: false, restoreColor: '#181a1f', view, systemTransparencyEnabled: true }), true);
  assert.equal(hasCrystalMaterial(win), true);
  assert.deepEqual(calls, [
    ['setBackgroundMaterial', 'mica'],
    ['setBackgroundColor', '#00000000'],
  ]);
  assert.deepEqual(viewBg, ['#00000000']);
  assert.equal(applyWindowMaterial(win, 'none', { transparent: false, restoreColor: '#181a1f', view, systemTransparencyEnabled: true }), true);
  assert.equal(hasCrystalMaterial(win), false);
  assert.deepEqual(calls.slice(2), [
    ['setBackgroundMaterial', 'none'],
    ['setBackgroundColor', '#181a1f'],
  ]);
  assert.deepEqual(viewBg, ['#00000000', '#181a1f']);
});

test('window-material catches native DWM errors from setBackgroundMaterial and setBackgroundColor', () => {
  const failingMaterialWin = {
    isDestroyed: () => false,
    setBackgroundMaterial() { throw new Error('DWM error'); },
    setBackgroundColor() {},
  };
  let colorThrows = false;
  const failingColorWin = {
    isDestroyed: () => false,
    setBackgroundMaterial() {},
    setBackgroundColor() {
      if (colorThrows) throw new Error('color error');
    },
  };
  const warned = [];
  const prevWarn = console.warn;
  console.warn = (...args) => warned.push(args.map(String).join(' '));
  try {
    assert.equal(applyWindowMaterial(failingMaterialWin, 'acrylic', { platform: 'win32', release: '10.0.22621', isAcrylicReady: true }), false);
    assert.equal(applyWindowMaterial(failingColorWin, 'acrylic', { platform: 'win32', release: '10.0.22621', isAcrylicReady: true }), true);
    colorThrows = true;
    assert.equal(resetWindowMaterial(failingColorWin, { transparent: false, restoreColor: '#111111' }), false);
    assert.equal(warned.length, 2);
  } finally {
    console.warn = prevWarn;
  }
});

test('transparent acrylic skips HostBackdropBrush and unmounts active acrylic when OS transparency is disabled', () => {
  const { win, calls } = fakeWindow();
  assert.equal(applyWindowMaterial(win, 'acrylic', { transparent: true, systemTransparencyEnabled: false }), true);
  assert.equal(hasAcrylicMaterial(win), false);
  assert.deepEqual(calls, []);

  assert.equal(applyWindowMaterial(win, 'acrylic', { transparent: true, systemTransparencyEnabled: true }), true);
  assert.equal(hasAcrylicMaterial(win), true);
  assert.equal(applyWindowMaterial(win, 'acrylic', { transparent: true, systemTransparencyEnabled: false }), true);
  assert.equal(hasAcrylicMaterial(win), false);
  assert.deepEqual(calls, [
    ['updateAcrylic', true],
    ['updateAcrylic', false],
  ]);
});

test('window-acrylic catches native acrylic helper throws without crashing', () => {
  delete require.cache[acrylicPath];
  const fs = require('node:fs');
  const electronPath = require.resolve('electron');
  const prevElectron = require.cache[electronPath];
  const koffiPath = require.resolve('koffi');
  const prevKoffi = require.cache[koffiPath];
  const prevExists = fs.existsSync;

  let mode = 'ok';
  fs.existsSync = (p) => (String(p).endsWith('whale-window-acrylic.dll') ? true : prevExists.call(fs, p));
  require.cache[electronPath] = {
    id: electronPath, filename: electronPath, loaded: true,
    exports: { app: { isPackaged: false } },
  };
  require.cache[koffiPath] = {
    id: koffiPath, filename: koffiPath, loaded: true,
    exports: {
      load: () => ({
        func(sig) {
          if (sig.includes('CreateWindowAcrylic')) return (_hwnd, out) => { out[0] = {}; return 0; };
          if (sig.includes('UpdateWindowAcrylic')) return () => (mode === 'fail' ? -1 : 0);
          return () => { throw new Error('destroy error'); };
        },
      }),
    },
  };
  const warned = [];
  const prevWarn = console.warn;
  console.warn = (...args) => warned.push(args.map(String).join(' '));
  try {
    const realAcrylic = require('./window-acrylic');
    const listeners = new Map();
    const fakeWin = {
      isDestroyed: () => false,
      isFullScreen: () => false,
      isMaximized: () => false,
      getNativeWindowHandle: () => Buffer.alloc(8),
      on(ev, fn) { listeners.set(ev, fn); },
      once(ev, fn) { listeners.set(ev, fn); },
      removeListener(ev) { listeners.delete(ev); },
    };
    assert.equal(realAcrylic.prepareWindowAcrylic(fakeWin), true);
    mode = 'fail';
    assert.equal(realAcrylic.setWindowAcrylic(fakeWin, true), false);
    mode = 'ok';
    assert.equal(realAcrylic.setWindowAcrylic(fakeWin, true), true);
    mode = 'fail';
    listeners.get('resize')?.();
    listeners.get('closed')?.();
    assert.ok(warned.length >= 3);
    } finally {
    console.warn = prevWarn;
    fs.existsSync = prevExists;
    if (prevElectron) require.cache[electronPath] = prevElectron;
    else delete require.cache[electronPath];
    if (prevKoffi) require.cache[koffiPath] = prevKoffi;
    else delete require.cache[koffiPath];
    delete require.cache[acrylicPath];
    require.cache[acrylicPath] = { id: acrylicPath, filename: acrylicPath, loaded: true, exports: {
      prepareWindowAcrylic: () => true,
      setWindowAcrylic: (win, visible, options) => win.updateAcrylic?.(visible, options) ?? false,
    } };
  }
});

test('deriveThemeTintArgb preserves theme hue at restrained saturation and falls back to neutral defaults when absent', () => {
  const amberDark = deriveThemeTintArgb('#14100b', LIGHT_ACRYLIC_LUMINOSITY_TINT, DARK_ACRYLIC_LUMINOSITY_TINT);
  const celadonDark = deriveThemeTintArgb('#071411', LIGHT_ACRYLIC_LUMINOSITY_TINT, DARK_ACRYLIC_LUMINOSITY_TINT);
  const amberLight = deriveThemeTintArgb('#fbf6ee', LIGHT_ACRYLIC_LUMINOSITY_TINT, DARK_ACRYLIC_LUMINOSITY_TINT);
  const celadonLight = deriveThemeTintArgb('#f3faf7', LIGHT_ACRYLIC_LUMINOSITY_TINT, DARK_ACRYLIC_LUMINOSITY_TINT);
  const vividCustomLight = deriveThemeTintArgb('#ff6600', LIGHT_ACRYLIC_LUMINOSITY_TINT, DARK_ACRYLIC_LUMINOSITY_TINT);

  assert.equal(amberDark, 0x1414100B);
  assert.equal(celadonDark, 0x14071411);
  assert.notEqual(amberDark, celadonDark);
  assert.equal(amberLight, 0x12FBF6EE);
  assert.equal(celadonLight, 0x12F3FAF7);
  assert.notEqual(amberLight, celadonLight);

  // Vivid custom light theme keeps warm hue (R > G > B) with capped chroma and light acrylic alpha (0x12).
  assert.equal((vividCustomLight >>> 24) & 0xff, 0x12);
  const vr = (vividCustomLight >>> 16) & 0xff;
  const vg = (vividCustomLight >>> 8) & 0xff;
  const vb = vividCustomLight & 0xff;
  assert.ok(vr > vg && vg > vb, 'vivid orange must preserve warm hue ordering');
  assert.ok(vr - vb <= 56, 'vivid theme chroma must be restrained for frosted glass');
  assert.equal(deriveThemeTintArgb('#00000000', LIGHT_ACRYLIC_LUMINOSITY_TINT, DARK_ACRYLIC_LUMINOSITY_TINT), null);
  assert.equal(deriveThemeTintArgb('', LIGHT_ACRYLIC_LUMINOSITY_TINT, DARK_ACRYLIC_LUMINOSITY_TINT), null);
});

test('transparent acrylic and crystal derive theme-tinted tintArgb and live-refresh across theme switches', () => {
  const events = [];
  const win = {
    isDestroyed: () => false,
    updateAcrylic(visible, options) {
      events.push([visible, options?.tintArgb ?? null]);
      return true;
    },
  };
  // Without any theme color, falls back to neutral default constants.
  const fallbackEvents = [];
  const fallbackWin = {
    isDestroyed: () => false,
    updateAcrylic(visible, options) {
      fallbackEvents.push([visible, options?.tintArgb ?? null]);
      return true;
    },
  };
  assert.equal(applyWindowMaterial(fallbackWin, 'acrylic', { transparent: true, systemTransparencyEnabled: true }), true);
  assert.ok(
    fallbackEvents.at(-1)[1] === LIGHT_ACRYLIC_LUMINOSITY_TINT || fallbackEvents.at(-1)[1] === DARK_ACRYLIC_LUMINOSITY_TINT,
    'missing theme color falls back to neutral preset tint',
  );

  // With theme colors, derives hue-preserving ARGB veil and refreshes live even within dark mode.
  assert.equal(applyWindowMaterial(win, 'acrylic', { transparent: true, systemTransparencyEnabled: true, restoreColor: '#181a1f' }), true);
  assert.deepEqual(events.at(-1), [true, deriveThemeTintArgb('#181a1f', LIGHT_ACRYLIC_LUMINOSITY_TINT, DARK_ACRYLIC_LUMINOSITY_TINT)]);

  rememberChromeColor(win, '#14100b');
  assert.deepEqual(events.at(-1), [true, 0x1414100B]);
  const callsAfterAmber = events.length;
  rememberChromeColor(win, '#14100b');
  assert.equal(events.length, callsAfterAmber, 'unchanged chrome color must not trigger redundant acrylic update');

  rememberChromeColor(win, '#071411');
  assert.deepEqual(events.at(-1), [true, 0x14071411]);

  rememberChromeColor(win, '#fbf6ee');
  assert.deepEqual(events.at(-1), [true, 0x12FBF6EE]);

  assert.equal(applyWindowMaterial(win, 'crystal', { transparent: true, crystalFrost: true, systemTransparencyEnabled: true }), true);
  assert.equal(hasCrystalMaterial(win), true);
  assert.deepEqual(events.at(-1), [true, 0x08FBF6EE]);

  rememberChromeColor(win, '#111215');
  assert.deepEqual(events.at(-1), [true, deriveThemeTintArgb('#111215', LIGHT_CRYSTAL_FROST_TINT, DARK_CRYSTAL_FROST_TINT)]);

  assert.equal(resetWindowMaterial(win, { transparent: true }), true);
  assert.deepEqual(events.at(-1), [false, null]);

  const noBackdropWin = {
    isDestroyed: () => false,
    updateAcrylic() { return false; },
  };
  assert.equal(applyWindowMaterial(noBackdropWin, 'crystal', { transparent: true, crystalFrost: true, systemTransparencyEnabled: true }), true);
  assert.equal(hasCrystalMaterial(noBackdropWin), true);
});

test('crystal skips HostBackdropBrush when OS transparency is disabled and syncs live toggles', () => {
  const events = [];
  const win = {
    isDestroyed: () => false,
    updateAcrylic(visible, options) {
      events.push([visible, options?.tintArgb ?? null]);
      return true;
    },
  };
  assert.equal(applyWindowMaterial(win, 'crystal', {
    transparent: true,
    crystalFrost: true,
    systemTransparencyEnabled: false,
    restoreColor: '#111215',
  }), true);
  assert.equal(hasCrystalMaterial(win), true);
  assert.deepEqual(events, []);

  rememberChromeColor(win, '#111215');
  assert.equal(syncWindowMaterialForSystemTransparency(win, true, { transparent: true, crystalFrost: true }), true);
  assert.deepEqual(events.at(-1), [true, deriveThemeTintArgb('#111215', LIGHT_CRYSTAL_FROST_TINT, DARK_CRYSTAL_FROST_TINT)]);
  assert.equal(hasCrystalMaterial(win), true);

  assert.equal(syncWindowMaterialForSystemTransparency(win, false, { transparent: true, crystalFrost: true }), true);
  assert.deepEqual(events.at(-1), [false, null]);
  assert.equal(hasCrystalMaterial(win), true);
});

test('attachWindowTransparencySync pushes live state on force sync and shell:get-window-transparency returns live OS setting', () => {
  const { attachWindowTransparencySync } = require('./window-transparency');
  let osTransparency = true;
  const pushed = [];
  const win = {
    isDestroyed: () => false,
    on() {},
    removeListener() {},
  };
  const view = {
    webContents: {
      isDestroyed: () => false,
      send(ch, val) { pushed.push([ch, val]); },
    },
  };
  attachWindowTransparencySync({
    win,
    getHarnessView: () => view,
    isSystemTransparencyEnabled: () => osTransparency,
    syncWindowMaterialForSystemTransparency: () => {},
    windowsAcrylicSupported: () => true,
  });

  // Normal sync does not push without delta, whereas reload forceSync (true) always pushes.
  win._dshSyncSystemTransparency(false);
  assert.deepEqual(pushed, []);
  win._dshSyncSystemTransparency(true);
  assert.deepEqual(pushed, [['shell:window-transparency', true]]);

  osTransparency = false;
  win._dshSyncSystemTransparency(true);
  assert.deepEqual(pushed.at(-1), ['shell:window-transparency', false]);
  // Subsequent force sync (e.g., page reload while unchanged at false) still pushes false.
  win._dshSyncSystemTransparency(true);
  assert.equal(pushed.length, 3);
  assert.deepEqual(pushed.at(-1), ['shell:window-transparency', false]);
});

test('window-acrylic and window-material read OS transparency instead of failing true without retired DLL', () => {
  const fs = require('node:fs');
  const prevExists = fs.existsSync;
  const transparencyStub = stubModule('./window-transparency', {
    readSystemTransparencyEnabled: () => false,
    attachWindowTransparencySync: () => () => {},
  });
  const materialPath = require.resolve('./window-material');
  const prevMaterial = require.cache[materialPath];
  const prevAcrylic = require.cache[acrylicPath];
  fs.existsSync = (p) => (String(p).endsWith('whale-window-acrylic.dll') ? false : prevExists.call(fs, p));
  delete require.cache[acrylicPath];
  delete require.cache[materialPath];
  try {
    const freshAcrylic = require('./window-acrylic');
    const freshMaterial = require('./window-material');
    assert.equal(freshAcrylic.isSystemTransparencyEnabled(), false);

    const calls = [];
    const win = {
      isDestroyed: () => false,
      setBackgroundMaterial(m) { calls.push(['setBackgroundMaterial', m]); },
      setBackgroundColor(c) { calls.push(['setBackgroundColor', c]); },
      updateAcrylic(v) { calls.push(['updateAcrylic', v]); return true; },
    };
    assert.equal(freshMaterial.applyWindowMaterial(win, 'acrylic', { transparent: false, restoreColor: '#111111' }), true);
    assert.equal(freshMaterial.hasAcrylicMaterial(win), false);
    assert.deepEqual(calls, []);

    assert.equal(freshMaterial.applyWindowMaterial(win, 'acrylic', { transparent: false, systemTransparencyEnabled: true }), true);
    assert.equal(freshMaterial.hasAcrylicMaterial(win), true);
    calls.length = 0;

    assert.equal(freshMaterial.applyWindowMaterial(win, 'acrylic', { transparent: false, restoreColor: '#111111' }), true);
    assert.equal(freshMaterial.hasAcrylicMaterial(win), false);
    assert.deepEqual(calls, [['setBackgroundMaterial', 'none'], ['setBackgroundColor', '#111111']]);
  } finally {
    fs.existsSync = prevExists;
    if (transparencyStub.previous) require.cache[transparencyStub.filename] = transparencyStub.previous;
    else delete require.cache[transparencyStub.filename];
    if (prevAcrylic) require.cache[acrylicPath] = prevAcrylic;
    else delete require.cache[acrylicPath];
    if (prevMaterial) require.cache[materialPath] = prevMaterial;
    else delete require.cache[materialPath];
  }
});

test('applyWindowMaterial("none") skips querying OS transparency', () => {
  let transparencyReads = 0;
  const transparencyStub = stubModule('./window-transparency', {
    readSystemTransparencyEnabled: () => { transparencyReads += 1; return true; },
    attachWindowTransparencySync: () => () => {},
  });
  const materialPath = require.resolve('./window-material');
  const prevMaterial = require.cache[materialPath];
  delete require.cache[materialPath];
  try {
    const freshMaterial = require('./window-material');
    const { win, calls } = fakeWindow();
    assert.equal(freshMaterial.applyWindowMaterial(win, 'none', { restoreColor: '#222222' }), true);
    assert.equal(transparencyReads, 0);
    assert.deepEqual(calls, []);

    assert.equal(freshMaterial.applyWindowMaterial(win, 'acrylic', { transparent: true }), true);
    assert.equal(transparencyReads, 1);
    assert.equal(freshMaterial.applyWindowMaterial(win, 'none', { transparent: true }), true);
    assert.equal(transparencyReads, 1);
  } finally {
    if (transparencyStub.previous) require.cache[transparencyStub.filename] = transparencyStub.previous;
    else delete require.cache[transparencyStub.filename];
    if (prevMaterial) require.cache[materialPath] = prevMaterial;
    else delete require.cache[materialPath];
  }
});
