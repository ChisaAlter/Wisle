'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');

function loadUpdateCenterPreload({
  isMainFrame = true,
  href = 'file:///app/src/renderer/update-center.html',
} = {}) {
  const electronPath = require.resolve('electron');
  const preloadPath = require.resolve('./update-center.js');
  const cachedElectron = require.cache[electronPath];
  const cachedPreload = require.cache[preloadPath];
  const prevMainFrame = Object.getOwnPropertyDescriptor(process, 'isMainFrame');
  const prevLocation = Object.getOwnPropertyDescriptor(globalThis, 'location');
  const invokeCalls = [];
  const listeners = new Map();
  let exposed = null;

  const ipcRenderer = {
    invoke: async (channel, ...args) => {
      invokeCalls.push([channel, ...args]);
      return { channel, args };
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
    require('./update-center.js');
    return { exposed, ipcRenderer, invokeCalls, listeners };
  } finally {
    if (prevMainFrame) Object.defineProperty(process, 'isMainFrame', prevMainFrame);
    else delete process.isMainFrame;
    if (prevLocation) Object.defineProperty(globalThis, 'location', prevLocation);
    else delete globalThis.location;
    if (cachedElectron) require.cache[electronPath] = cachedElectron;
    else delete require.cache[electronPath];
    if (cachedPreload) require.cache[preloadPath] = cachedPreload;
    else delete require.cache[preloadPath];
  }
}

test('update-center preload exposes expected IPC methods and cleans up listeners', async () => {
  const { exposed, ipcRenderer, invokeCalls, listeners } = loadUpdateCenterPreload({
    href: 'file:///app/src/renderer/update-center.html?source=menu#updates',
  });
  assert.equal(exposed?.name, 'whaleUpdateCenter');
  assert.deepEqual(
    Object.keys(exposed.api).sort(),
    ['close', 'command', 'onLocale', 'onTheme', 'onWindowState', 'state', 'subscribe'],
  );

  await exposed.api.state();
  await exposed.api.command('download', { channel: 'stable' });
  await exposed.api.close();
  assert.deepEqual(invokeCalls, [
    ['shell:update-center-state'],
    ['shell:update-center-command', 'download', { channel: 'stable' }],
    ['shell:update-center-close'],
  ]);

  const views = [];
  const disposeSub = exposed.api.subscribe((view) => views.push(view));
  ipcRenderer.emit('shell:update-center', { status: 'available' });
  assert.deepEqual(views, [{ status: 'available' }]);
  disposeSub();
  assert.equal(listeners.has('shell:update-center'), false);
  ipcRenderer.emit('shell:update-center', { status: 'downloaded' });
  assert.deepEqual(views, [{ status: 'available' }]);

  const themes = [];
  const disposeTheme = exposed.api.onTheme((theme) => themes.push(theme));
  ipcRenderer.emit('shell:theme', { scheme: 'dark' });
  assert.deepEqual(themes, [{ scheme: 'dark' }]);
  disposeTheme();
  assert.equal(listeners.has('shell:theme'), false);
  ipcRenderer.emit('shell:theme', { scheme: 'light' });
  assert.deepEqual(themes, [{ scheme: 'dark' }]);

  const locales = [];
  const disposeLocale = exposed.api.onLocale((locale) => locales.push(locale));
  ipcRenderer.emit('shell:locale', 'en');
  assert.deepEqual(locales, ['en']);
  disposeLocale();
  assert.equal(listeners.has('shell:locale'), false);
  ipcRenderer.emit('shell:locale', 'zh');
  assert.deepEqual(locales, ['en']);

  const windowStates = [];
  const disposeWin = exposed.api.onWindowState((state) => windowStates.push(state));
  ipcRenderer.emit('shell:window-state', { focused: true });
  assert.deepEqual(windowStates, [{ focused: true }]);
  disposeWin();
  assert.equal(listeners.has('shell:window-state'), false);
  ipcRenderer.emit('shell:window-state', { focused: false });
  assert.deepEqual(windowStates, [{ focused: true }]);
});

test('update-center preload refuses subframes and non-matching URLs', () => {
  assert.equal(loadUpdateCenterPreload({ isMainFrame: false }).exposed, null);
  assert.equal(
    loadUpdateCenterPreload({ href: 'https://evil.example/update-center.html' }).exposed,
    null,
  );
  assert.equal(
    loadUpdateCenterPreload({ href: 'file:///app/src/renderer/other.html' }).exposed,
    null,
  );
});
