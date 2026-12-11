'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');

const DEFAULT_ORIGIN = 'https://platform.deepseek.com';

const DEFAULT_BOOTSTRAP = { token: 'tok-abc', origin: DEFAULT_ORIGIN, locale: 'zh_CN' };

function loadPlatformPreload(options = {}) {
  const {
    isMainFrame = true,
    origin = DEFAULT_ORIGIN,
    argv = ['electron', `--dsh-platform-origin=${DEFAULT_ORIGIN}`],
    bootstrapError = null,
  } = options;
  const bootstrapResult = Object.hasOwn(options, 'bootstrapResult')
    ? options.bootstrapResult
    : DEFAULT_BOOTSTRAP;
  const electronPath = require.resolve('electron');
  const preloadPath = require.resolve('./platform.js');
  const cachedElectron = require.cache[electronPath];
  const cachedPreload = require.cache[preloadPath];
  const prevMainFrame = Object.getOwnPropertyDescriptor(process, 'isMainFrame');
  const prevLocation = Object.getOwnPropertyDescriptor(globalThis, 'location');
  const prevArgv = Object.getOwnPropertyDescriptor(process, 'argv');
  const syncCalls = [];
  const listeners = new Map();
  let exposed = null;

  const ipcRenderer = {
    sendSync(channel, ...args) {
      syncCalls.push([channel, ...args]);
      if (bootstrapError) throw bootstrapError;
      return bootstrapResult;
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
  Object.defineProperty(globalThis, 'location', { configurable: true, value: { origin } });
  Object.defineProperty(process, 'argv', { configurable: true, value: argv });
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
    require('./platform.js');
    return { exposed, ipcRenderer, syncCalls, listeners };
  } finally {
    if (prevMainFrame) Object.defineProperty(process, 'isMainFrame', prevMainFrame);
    else delete process.isMainFrame;
    if (prevLocation) Object.defineProperty(globalThis, 'location', prevLocation);
    else delete globalThis.location;
    if (prevArgv) Object.defineProperty(process, 'argv', prevArgv);
    if (cachedElectron) require.cache[electronPath] = cachedElectron;
    else delete require.cache[electronPath];
    if (cachedPreload) require.cache[preloadPath] = cachedPreload;
    else delete require.cache[preloadPath];
  }
}

test('platform preload parses --dsh-platform-origin and bootstraps embedded bridge', () => {
  const { exposed, syncCalls } = loadPlatformPreload({
    origin: 'https://account.example.test',
    argv: ['electron', '--other=1', '--dsh-platform-origin=https://account.example.test'],
    bootstrapResult: { token: 'secret-token', origin: 'https://account.example.test', locale: 'en_US' },
  });
  assert.equal(exposed?.name, 'dsh');
  assert.deepEqual(
    Object.keys(exposed.api).sort(),
    ['displayMode', 'getAuthToken', 'getLocale', 'onLocaleChange', 'protocolVersion'],
  );
  assert.equal(exposed.api.protocolVersion, 1);
  assert.equal(exposed.api.displayMode, 'embedded');
  assert.deepEqual(syncCalls, [['dsh-platform:bootstrap']]);
  assert.equal(exposed.api.getAuthToken(), 'secret-token');
  assert.equal(exposed.api.getLocale(), 'en_US');
});

test('platform preload refuses subframes, missing origin arg, and origin mismatches', () => {
  for (const options of [
    { isMainFrame: false },
    { argv: ['electron', '--unrelated=1'] },
    { origin: 'https://evil.example' },
  ]) {
    const { exposed, syncCalls } = loadPlatformPreload(options);
    assert.equal(exposed, null);
    assert.deepEqual(syncCalls, []);
  }
});

test('platform preload retains embedded mode and throws on getters when bootstrap fails or is malformed', () => {
  const errorCase = loadPlatformPreload({ bootstrapError: new Error('ipc failed') });
  assert.equal(errorCase.exposed?.name, 'dsh');
  assert.equal(errorCase.exposed.api.displayMode, 'embedded');
  assert.throws(() => errorCase.exposed.api.getAuthToken(), /Platform initialization failed/);
  assert.throws(() => errorCase.exposed.api.getLocale(), /Platform locale initialization failed/);

  for (const bootstrapResult of [
    null,
    undefined,
    'raw-string',
    { token: '', origin: DEFAULT_ORIGIN, locale: 'en_US' },
    { token: 123, origin: DEFAULT_ORIGIN, locale: 'en_US' },
    { token: 'tok', origin: 'https://other.example', locale: 'en_US' },
    { token: 'tok', origin: DEFAULT_ORIGIN, locale: 'fr_FR' },
    { token: 'tok', origin: DEFAULT_ORIGIN },
  ]) {
    const { exposed } = loadPlatformPreload({ bootstrapResult });
    assert.equal(exposed?.name, 'dsh');
    assert.throws(() => exposed.api.getAuthToken(), /Platform initialization failed/);
    assert.throws(() => exposed.api.getLocale(), /Platform locale initialization failed/);
  }
});

test('platform preload filters locale updates, disposes listeners, and isolates listener errors', () => {
  const { exposed, ipcRenderer } = loadPlatformPreload();
  const seenA = [];
  const seenB = [];
  const disposeA = exposed.api.onLocaleChange((value) => seenA.push(value));
  const disposeThrow = exposed.api.onLocaleChange(() => {
    throw new Error('listener boom');
  });
  const disposeB = exposed.api.onLocaleChange((value) => seenB.push(value));

  // Invalid locale values must be ignored.
  for (const invalid of ['fr_FR', '', null, undefined, 42]) {
    ipcRenderer.emit('dsh-platform:locale-changed', invalid);
  }
  assert.equal(exposed.api.getLocale(), 'zh_CN');
  assert.deepEqual(seenA, []);
  assert.deepEqual(seenB, []);

  // Valid locale updates isolate throwing listeners and notify healthy ones.
  const errors = [];
  const origConsoleError = console.error;
  console.error = (...args) => errors.push(args);
  try {
    ipcRenderer.emit('dsh-platform:locale-changed', 'en_US');
  } finally {
    console.error = origConsoleError;
  }
  assert.equal(exposed.api.getLocale(), 'en_US');
  assert.deepEqual(seenA, ['en_US']);
  assert.deepEqual(seenB, ['en_US']);
  assert.equal(errors.length, 1);
  assert.equal(errors[0][0], 'Platform locale listener failed');

  // Disposers remove their listeners cleanly.
  disposeA();
  disposeThrow();
  ipcRenderer.emit('dsh-platform:locale-changed', 'zh_CN');
  assert.equal(exposed.api.getLocale(), 'zh_CN');
  assert.deepEqual(seenA, ['en_US']);
  assert.deepEqual(seenB, ['en_US', 'zh_CN']);

  disposeB();
  ipcRenderer.emit('dsh-platform:locale-changed', 'en_US');
  assert.deepEqual(seenB, ['en_US', 'zh_CN']);
});
