'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

function createDeferred() {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

async function flushMicrotasks() {
  for (let i = 0; i < 6; i += 1) {
    await new Promise((resolve) => setImmediate(resolve));
  }
}

function loadSlimLauncherHarness() {
  const source = fs.readFileSync(path.join(__dirname, 'index.js'), 'utf8');
  const app = new EventEmitter();
  const whenReadyDeferred = createDeferred();
  const prepareDeferred = createDeferred();
  const gateDeferred = createDeferred();

  const events = [];
  let appReady = false;
  let exitCalls = 0;
  let prepareCalls = 0;
  let showCalls = 0;
  let ipcCalls = 0;
  let trayCalls = 0;
  let gateCalls = 0;
  let trayDestroyed = 0;

  const fakeWin = Object.assign(new EventEmitter(), {
    isDestroyed: () => false,
    isVisible: () => true,
    hide() {},
  });

  app.commandLine = { appendSwitch() {} };
  app.setName = () => {};
  app.getPath = () => '/tmp/wisle-slim-launcher-test';
  app.getVersion = () => '0.0.0-test';
  app.getLocale = () => 'en-US';
  app.isPackaged = false;
  app.isReady = () => appReady;
  app.requestSingleInstanceLock = () => true;
  app.whenReady = () => whenReadyDeferred.promise;
  app.quit = () => { events.push('app.quit'); };
  app.exit = (code) => {
    exitCalls += 1;
    events.push(`app.exit:${code}`);
  };

  const stubs = {
    electron: {
      app,
      dialog: { showMessageBox: async () => ({ response: 1 }) },
      Notification: class {},
    },
    fs: {
      mkdirSync() {},
      appendFileSync() {},
    },
    path,
    '../main/system-notifications': { systemNotificationsSupported: () => false },
    '../shared/product-identity': {
      LAUNCHER_NAME: 'Wisle Launcher',
      LEGACY_LAUNCHER_USER_DATA: 'legacy',
      preserveUserDataPath() {},
    },
    '../shared/release-notes': { plainReleaseNotes: () => '' },
    '../main/crash-report': { createMainFailureReporter: () => async () => {} },
    '../main/window': {
      getLauncherWindow: () => (prepareCalls > 0 ? fakeWin : null),
      prepareLauncher: () => {
        if (!appReady) {
          throw new Error('createLauncherWindow() cannot be called before Electron app is ready');
        }
        prepareCalls += 1;
        events.push(`prepareLauncher:${prepareCalls}`);
        return prepareCalls === 1 ? prepareDeferred.promise.then(() => fakeWin) : Promise.resolve(fakeWin);
      },
      showLauncher: async () => {
        showCalls += 1;
        events.push(`showLauncher:${showCalls}`);
        return fakeWin;
      },
      sendToLauncher() {},
    },
    '../main/chrome': { watchSystemTheme() {} },
    '../main/config': { loadConfig: () => ({}), saveConfig() {} },
    '../main/close-behavior': { hideOnClose: () => false },
    '../main/ipc-components': { contributeStatus: () => ({ components: [] }) },
    './tray': {
      createLauncherTray: (opts) => {
        trayCalls += 1;
        events.push('createLauncherTray');
        return {
          destroy() { trayDestroyed += 1; },
          onShow: opts.onShow,
        };
      },
    },
    '../launcher/product': { desktopStateDir: () => '/tmp/wisle-slim-launcher-desktop' },
    '../shared/dsh-home': {
      setDesktopDshHome: (dir) => dir,
      sanitizePackagedDshHomeEnv: () => ({ dropped: false, value: '' }),
    },
    '../main/data-import': {
      recoverInterruptedImport: async () => ({}),
      readImportJournal: () => null,
      journalIsBlocked: () => false,
    },
    '../main/import-guard': {
      ensureCanInstallOrUpdate: () => {},
    },
    '../launcher/delta/apply': {
      recoverPendingDeltas: () => ({ recovered: 0 }),
      DeltaApplyError: class DeltaApplyError extends Error {},
    },
    '../shared/single-instance-bootstrap': require('../shared/single-instance-bootstrap'),
    '../launcher/runtime-install': {
      installedInfo: () => null,
      checkDesktopUpdate: async () => ({ status: 'none' }),
      installRuntime: async () => ({}),
      startExternalDesktop: async () => ({}),
    },
    '../main/launcher-gate': {
      runColdStartGate: () => {
        gateCalls += 1;
        events.push('runColdStartGate:start');
        return gateDeferred.promise.then(() => {
          events.push('runColdStartGate:done');
        });
      },
      createParkedUpdateDrainer: () => ({ drain: async () => {} }),
      presentUpdateAsk: async () => {},
    },
    './ipc': {
      registerSlimIpc: () => {
        ipcCalls += 1;
        events.push('registerSlimIpc');
      },
    },
    '../launcher/launcher-confirm': {
      createLauncherConfirm: () => ({ ask: async () => null }),
    },
    '../shared/vendor-module-loader': {
      installVendorModuleHooks: () => ({ installed: true }),
    },
  };

  const fakeProcess = Object.assign(new EventEmitter(), {
    env: {},
    platform: process.platform,
    arch: process.arch,
    versions: process.versions,
  });

  vm.runInNewContext(source, {
    require: (id) => {
      if (Object.prototype.hasOwnProperty.call(stubs, id)) return stubs[id];
      throw new Error(`Unexpected require in slim launcher test: ${id}`);
    },
    module: { exports: {} },
    process: fakeProcess,
    console,
    setTimeout,
    clearTimeout,
    WeakSet,
  });

  return {
    app,
    events,
    resolveWhenReady: () => {
      appReady = true;
      whenReadyDeferred.resolve();
    },
    resolvePrepare: () => prepareDeferred.resolve(),
    resolveGate: () => gateDeferred.resolve(),
    stats: () => ({ exitCalls, prepareCalls, showCalls, ipcCalls, trayCalls, gateCalls, trayDestroyed }),
  };
}

test('slim launcher queues pre-ready and pre-IPC second-instance events and flushes once after gate settles', async () => {
  const h = loadSlimLauncherHarness();

  // Trigger second-instance BEFORE app.whenReady() resolves.
  h.app.emit('second-instance', {}, ['wisle-launcher.exe']);
  await flushMicrotasks();
  assert.equal(h.stats().exitCalls, 0);
  assert.equal(h.stats().prepareCalls, 0);
  assert.equal(h.stats().showCalls, 0);

  // Resolve whenReady -> registerSlimIpc runs, then prepareLauncher awaits.
  h.resolveWhenReady();
  await flushMicrotasks();
  assert.equal(h.stats().ipcCalls, 1);
  assert.equal(h.stats().trayCalls, 0);
  assert.equal(h.stats().showCalls, 0);

  // Another second-instance before tray creation must coalesce without calling showLauncher.
  h.app.emit('second-instance', {}, ['wisle-launcher.exe']);
  await flushMicrotasks();
  assert.equal(h.stats().showCalls, 0);

  // Finish prepareLauncher -> tray created -> runColdStartGate awaits.
  h.resolvePrepare();
  await flushMicrotasks();
  assert.equal(h.stats().trayCalls, 1);
  assert.equal(h.stats().gateCalls, 1);
  assert.equal(h.stats().showCalls, 0);

  // Another second-instance during runColdStartGate must coalesce without racing the gate.
  h.app.emit('second-instance', {}, ['wisle-launcher.exe']);
  await flushMicrotasks();
  assert.equal(h.stats().showCalls, 0);

  // Settle runColdStartGate -> queued request flushes exactly once after IPC, tray, and gate finish.
  h.resolveGate();
  await flushMicrotasks();
  assert.equal(h.stats().showCalls, 1);
  assert.equal(h.stats().exitCalls, 0);
  assert.ok(h.events.indexOf('registerSlimIpc') < h.events.indexOf('showLauncher:1'));
  assert.ok(h.events.indexOf('createLauncherTray') < h.events.indexOf('showLauncher:1'));
  assert.ok(h.events.indexOf('runColdStartGate:done') < h.events.indexOf('showLauncher:1'));

  // Subsequent second-instance opens immediately once ready.
  h.app.emit('second-instance', {}, ['wisle-launcher.exe']);
  await flushMicrotasks();
  assert.equal(h.stats().showCalls, 2);
});

test('slim launcher suppresses second-instance with --background before and after readiness', async () => {
  const h = loadSlimLauncherHarness();

  h.app.emit('second-instance', {}, ['wisle-launcher.exe', '--background']);
  h.resolveWhenReady();
  h.resolvePrepare();
  h.resolveGate();
  await flushMicrotasks();
  assert.equal(h.stats().showCalls, 0);

  h.app.emit('second-instance', {}, ['wisle-launcher.exe', '--background']);
  await flushMicrotasks();
  assert.equal(h.stats().showCalls, 0);
});

test('slim launcher does not open launcher when quitting is already true', async () => {
  const h = loadSlimLauncherHarness();

  h.app.emit('second-instance', {}, ['wisle-launcher.exe']);
  h.app.emit('before-quit');
  h.resolveWhenReady();
  h.resolvePrepare();
  h.resolveGate();
  await flushMicrotasks();
  assert.equal(h.stats().showCalls, 0);

  h.app.emit('second-instance', {}, ['wisle-launcher.exe']);
  await flushMicrotasks();
  assert.equal(h.stats().showCalls, 0);
});
