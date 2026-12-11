'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');

function loadMagpieShellPreload({
  isMainFrame = true,
  href = 'file:///app/src/renderer/magpie-shell.html',
} = {}) {
  const electronPath = require.resolve('electron');
  const preloadPath = require.resolve('./magpie-shell.js');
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
    require('./magpie-shell.js');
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
  }
}

test('magpie-shell preload exposes expected IPC methods and cleans up listeners', async () => {
  const { exposed, ipcRenderer, invokeCalls, sendCalls, listeners } = loadMagpieShellPreload({
    href: 'file:///app/src/renderer/magpie-shell.html?tab=1#main',
  });
  assert.equal(exposed?.name, 'shell');
  assert.deepEqual(
    Object.keys(exposed.api).sort(),
    ['getMeta', 'getWindowState', 'onLocale', 'onMeta', 'onWindowState', 'platform', 'reloadPage', 'windowAction'],
  );
  assert.equal(exposed.api.platform, process.platform);

  await exposed.api.getWindowState();
  await exposed.api.getMeta();
  assert.deepEqual(invokeCalls, [
    ['magpie:window-state'],
    ['magpie:shell-meta'],
  ]);

  exposed.api.windowAction('minimize');
  exposed.api.reloadPage();
  assert.deepEqual(sendCalls, [
    ['magpie:window', 'minimize'],
    ['magpie:reload'],
  ]);

  const states = [];
  const disposeState = exposed.api.onWindowState((state) => states.push(state));
  ipcRenderer.emit('magpie:window-state', { maximized: true });
  assert.deepEqual(states, [{ maximized: true }]);
  disposeState();
  assert.equal(listeners.has('magpie:window-state'), false);
  ipcRenderer.emit('magpie:window-state', { maximized: false });
  assert.deepEqual(states, [{ maximized: true }]);

  const metas = [];
  const disposeMeta = exposed.api.onMeta((meta) => metas.push(meta));
  ipcRenderer.emit('magpie:shell-meta', { title: 'Magpie' });
  assert.deepEqual(metas, [{ title: 'Magpie' }]);
  disposeMeta();
  assert.equal(listeners.has('magpie:shell-meta'), false);
  ipcRenderer.emit('magpie:shell-meta', { title: 'Updated' });
  assert.deepEqual(metas, [{ title: 'Magpie' }]);

  const locales = [];
  const disposeLocale = exposed.api.onLocale((locale) => locales.push(locale));
  ipcRenderer.emit('shell:locale', 'en');
  assert.deepEqual(locales, ['en']);
  disposeLocale();
  assert.equal(listeners.has('shell:locale'), false);
  ipcRenderer.emit('shell:locale', 'zh');
  assert.deepEqual(locales, ['en']);
});

test('magpie-shell preload refuses subframes and non-matching URLs', () => {
  assert.equal(loadMagpieShellPreload({ isMainFrame: false }).exposed, null);
  assert.equal(
    loadMagpieShellPreload({ href: 'https://evil.example/magpie-shell.html' }).exposed,
    null,
  );
  assert.equal(
    loadMagpieShellPreload({ href: 'file:///app/src/renderer/other.html' }).exposed,
    null,
  );
});
