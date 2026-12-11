'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');

function loadApprovalPopupPreload({
  isMainFrame = true,
  href = 'file:///app/src/renderer/approval-popup.html',
} = {}) {
  const electronPath = require.resolve('electron');
  const preloadPath = require.resolve('./approval-popup.js');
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
    require('./approval-popup.js');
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

test('approval-popup preload exposes expected IPC methods and cleans up listeners', async () => {
  const { exposed, ipcRenderer, invokeCalls, sendCalls, listeners } = loadApprovalPopupPreload({
    href: 'file:///app/src/renderer/approval-popup.html?session=1#top',
  });
  assert.equal(exposed?.name, 'dshApprovalPopup');
  assert.deepEqual(
    Object.keys(exposed.api).sort(),
    ['decide', 'dismiss', 'getState', 'onState', 'onTheme', 'openSession', 'select'],
  );

  await exposed.api.getState();
  await exposed.api.decide('evt-1', 'approve');
  await exposed.api.openSession('sess-9');
  assert.deepEqual(invokeCalls, [
    ['shell:approval-popup-state'],
    ['shell:approval-popup-decide', { eventId: 'evt-1', action: 'approve' }],
    ['shell:approval-popup-open-session', { sessionId: 'sess-9' }],
  ]);

  exposed.api.select('evt-2');
  exposed.api.dismiss();
  assert.deepEqual(sendCalls, [
    ['shell:approval-popup-select', { eventId: 'evt-2' }],
    ['shell:approval-popup-dismiss'],
  ]);

  const states = [];
  const disposeState = exposed.api.onState((view) => states.push(view));
  ipcRenderer.emit('shell:approval-popup-changed', { count: 2 });
  assert.deepEqual(states, [{ count: 2 }]);
  disposeState();
  assert.equal(listeners.has('shell:approval-popup-changed'), false);
  ipcRenderer.emit('shell:approval-popup-changed', { count: 3 });
  assert.deepEqual(states, [{ count: 2 }]);

  const themes = [];
  const disposeTheme = exposed.api.onTheme((theme) => themes.push(theme));
  ipcRenderer.emit('shell:theme', { scheme: 'dark' });
  assert.deepEqual(themes, [{ scheme: 'dark' }]);
  disposeTheme();
  assert.equal(listeners.has('shell:theme'), false);
  ipcRenderer.emit('shell:theme', { scheme: 'light' });
  assert.deepEqual(themes, [{ scheme: 'dark' }]);
});

test('approval-popup preload refuses subframes and non-matching URLs', () => {
  assert.equal(loadApprovalPopupPreload({ isMainFrame: false }).exposed, null);
  assert.equal(
    loadApprovalPopupPreload({ href: 'https://evil.example/approval-popup.html' }).exposed,
    null,
  );
  assert.equal(
    loadApprovalPopupPreload({ href: 'file:///app/src/renderer/other.html' }).exposed,
    null,
  );
});
