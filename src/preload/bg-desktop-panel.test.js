'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');
const Module = require('node:module');

function loadBgDesktopPanelPreload({
  isMainFrame = true,
  href = 'file:///app/src/renderer/bg-desktop-panel.html',
} = {}) {
  const electronPath = '/virtual/electron';
  const preloadPath = require.resolve('./bg-desktop-panel.js');
  const originalLoad = Module._load;
  Module._load = function (request, parent, isMain) {
    if (request === 'electron' && parent?.filename === preloadPath) {
      return require.cache[electronPath]?.exports;
    }
    return originalLoad.call(this, request, parent, isMain);
  };
  const cachedElectron = require.cache[electronPath];
  const cachedPreload = require.cache[preloadPath];
  const prevMainFrame = Object.getOwnPropertyDescriptor(process, 'isMainFrame');
  const prevLocation = Object.getOwnPropertyDescriptor(globalThis, 'location');
  const invokeCalls = [];
  const sendCalls = [];
  const listeners = new Map();
  let exposed = null;

  const ipcRenderer = {
    invoke: async (channel, ...args) => {
      invokeCalls.push([channel, ...args]);
      return { channel, args };
    },
    send(channel, ...args) {
      sendCalls.push([channel, ...args]);
    },
    on(channel, listener) {
      listeners.set(channel, listener);
    },
    removeListener(channel, listener) {
      if (listeners.get(channel) === listener) listeners.delete(channel);
    },
    emit(channel, payload) {
      listeners.get(channel)?.({}, payload);
    },
  };

  Object.defineProperty(process, 'isMainFrame', { configurable: true, value: isMainFrame });
  Object.defineProperty(globalThis, 'location', { configurable: true, value: { href } });
  require.cache[electronPath] = {
    id: electronPath,
    filename: electronPath,
    loaded: true,
    exports: {
      contextBridge: { exposeInMainWorld(name, api) { exposed = { name, api }; } },
      ipcRenderer,
    },
  };
  delete require.cache[preloadPath];

  try {
    require('./bg-desktop-panel.js');
    return { exposed, ipcRenderer, invokeCalls, sendCalls, listeners };
  } finally {
    if (prevMainFrame) Object.defineProperty(process, 'isMainFrame', prevMainFrame);
    else delete process.isMainFrame;
    if (prevLocation) Object.defineProperty(globalThis, 'location', prevLocation);
    else delete globalThis.location;
    if (cachedElectron) require.cache[electronPath] = cachedElectron;
    else delete require.cache[electronPath];
    if (cachedPreload) require.cache[preloadPath] = cachedPreload;
    else delete require.cache[preloadPath];
    Module._load = originalLoad;
  }
}

test('bg-desktop-panel preload exposes expected IPC methods and cleans up listeners', async () => {
  const { exposed, ipcRenderer, invokeCalls, sendCalls, listeners } = loadBgDesktopPanelPreload({
    href: 'file:///app/src/renderer/bg-desktop-panel.html?mode=compact#panel',
  });
  assert.equal(exposed?.name, 'dshBgDesktopPanel');
  assert.deepEqual(
    Object.keys(exposed.api).sort(),
    ['close', 'getState', 'onLocale', 'onState', 'onTheme', 'sendCommand'],
  );

  await exposed.api.getState();
  await exposed.api.sendCommand({ action: 'focus', id: 'desk-1' });
  assert.deepEqual(invokeCalls, [
    ['shell:bg-desktop-panel-state'],
    ['shell:bg-desktop-panel-command', { action: 'focus', id: 'desk-1' }],
  ]);

  exposed.api.close();
  assert.deepEqual(sendCalls, [['shell:bg-desktop-panel-close']]);

  const snapshots = [];
  const disposeState = exposed.api.onState((snapshot) => snapshots.push(snapshot));
  ipcRenderer.emit('shell:bg-desktop-panel-changed', { active: true });
  assert.deepEqual(snapshots, [{ active: true }]);
  disposeState();
  assert.equal(listeners.has('shell:bg-desktop-panel-changed'), false);
  ipcRenderer.emit('shell:bg-desktop-panel-changed', { active: false });
  assert.deepEqual(snapshots, [{ active: true }]);

  const themes = [];
  const disposeTheme = exposed.api.onTheme((theme) => themes.push(theme));
  ipcRenderer.emit('shell:theme', { scheme: 'light' });
  assert.deepEqual(themes, [{ scheme: 'light' }]);
  disposeTheme();
  assert.equal(listeners.has('shell:theme'), false);
  ipcRenderer.emit('shell:theme', { scheme: 'dark' });
  assert.deepEqual(themes, [{ scheme: 'light' }]);

  const locales = [];
  const disposeLocale = exposed.api.onLocale((locale) => locales.push(locale));
  ipcRenderer.emit('shell:locale', 'en');
  assert.deepEqual(locales, ['en']);
  disposeLocale();
  assert.equal(listeners.has('shell:locale'), false);
  ipcRenderer.emit('shell:locale', 'zh');
  assert.deepEqual(locales, ['en']);
});

test('bg-desktop-panel preload refuses subframes and non-matching URLs', () => {
  assert.equal(loadBgDesktopPanelPreload({ isMainFrame: false }).exposed, null);
  assert.equal(
    loadBgDesktopPanelPreload({ href: 'https://evil.example/bg-desktop-panel.html' }).exposed,
    null,
  );
  assert.equal(
    loadBgDesktopPanelPreload({ href: 'file:///app/src/renderer/other.html' }).exposed,
    null,
  );
});
