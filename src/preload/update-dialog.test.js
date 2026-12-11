'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');

function loadUpdateDialogPreload({
  isMainFrame = true,
  href = 'file:///app/src/renderer/update-dialog.html',
} = {}) {
  const electronPath = require.resolve('electron');
  const preloadPath = require.resolve('./update-dialog.js');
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
    require('./update-dialog.js');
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

test('update-dialog preload exposes expected IPC methods and cleans up listeners', async () => {
  const { exposed, ipcRenderer, invokeCalls, listeners } = loadUpdateDialogPreload({
    href: 'file:///app/src/renderer/update-dialog.html?rev=2#dialog',
  });
  assert.equal(exposed?.name, 'dshUpdateDialog');
  assert.deepEqual(
    Object.keys(exposed.api).sort(),
    ['onTheme', 'respond', 'status', 'subscribe'],
  );

  await exposed.api.status();
  await exposed.api.respond(3, 0, 'background');
  assert.deepEqual(invokeCalls, [
    ['dsh-update-dialog:status'],
    ['dsh-update-dialog:respond', 3, 0, 'background'],
  ]);

  const views = [];
  const disposeSub = exposed.api.subscribe((view) => views.push(view));
  ipcRenderer.emit('dsh-update-dialog:changed', { revision: 4 });
  assert.deepEqual(views, [{ revision: 4 }]);
  disposeSub();
  assert.equal(listeners.has('dsh-update-dialog:changed'), false);
  ipcRenderer.emit('dsh-update-dialog:changed', { revision: 5 });
  assert.deepEqual(views, [{ revision: 4 }]);

  const themes = [];
  const disposeTheme = exposed.api.onTheme((theme) => themes.push(theme));
  ipcRenderer.emit('shell:theme', { scheme: 'light' });
  assert.deepEqual(themes, [{ scheme: 'light' }]);
  disposeTheme();
  assert.equal(listeners.has('shell:theme'), false);
  ipcRenderer.emit('shell:theme', { scheme: 'dark' });
  assert.deepEqual(themes, [{ scheme: 'light' }]);
});

test('update-dialog preload refuses subframes and non-matching URLs', () => {
  assert.equal(loadUpdateDialogPreload({ isMainFrame: false }).exposed, null);
  assert.equal(
    loadUpdateDialogPreload({ href: 'https://evil.example/update-dialog.html' }).exposed,
    null,
  );
  assert.equal(
    loadUpdateDialogPreload({ href: 'file:///app/src/renderer/other.html' }).exposed,
    null,
  );
});
