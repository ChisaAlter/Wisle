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

function loadSlimLauncherHarness(options = {}) {
  const {
    visible = true,
    platform = process.platform,
    trayThrows = false,
    hideOnClose = false,
    gateResult = undefined,
  } = options;

  const source = fs.readFileSync(path.join(__dirname, 'index.js'), 'utf8');
  const app = new EventEmitter();
  const whenReadyDeferred = createDeferred();
  const prepareDeferred = createDeferred();
  const gateDeferred = createDeferred();

  const events = [];
  let appReady = false;
  let windowVisible = visible;
  let exitCalls = 0;
  let quitCalls = 0;
  let dialogCalls = 0;
  let prepareCalls = 0;
  let showCalls = 0;
  let ipcCalls = 0;
  let trayCalls = 0;
  let gateCalls = 0;
  let trayDestroyed = 0;
  let trayOpts = null;

  const fakeWin = Object.assign(new EventEmitter(), {
    isDestroyed: () => false,
    isVisible: () => windowVisible,
    hide() {
      windowVisible = false;
      events.push('win.hide');
    },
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
  app.quit = () => {
    quitCalls += 1;
    events.push('app.quit');
  };
  app.exit = (code) => {
    exitCalls += 1;
    events.push(`app.exit:${code}`);
  };

  const stubs = {
    electron: {
      app,
      dialog: {
        showMessageBox: async () => {
          dialogCalls += 1;
          return { response: 1 };
        },
      },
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
        windowVisible = true;
        events.push(`showLauncher:${showCalls}`);
        return fakeWin;
      },
      sendToLauncher() {},
    },
    '../main/chrome': { watchSystemTheme() {} },
    '../main/config': { loadConfig: () => ({}), saveConfig() {} },
    '../main/close-behavior': {
      hideOnClose: (_config, isQuitting = false) => (!isQuitting && Boolean(hideOnClose)),
    },
    '../main/ipc-components': { contributeStatus: () => ({ components: [] }) },
    './tray': {
      createLauncherTray: (opts) => {
        trayCalls += 1;
        trayOpts = opts;
        events.push('createLauncherTray');
        if (trayThrows) {
          throw new Error('tray unavailable');
        }
        return {
          destroy() { trayDestroyed += 1; },
          onShow: opts.onShow,
          onQuit: opts.onQuit,
        };
      },
    },
    './lifecycle': require('./lifecycle'),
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
        return gateDeferred.promise.then((result) => {
          events.push('runColdStartGate:done');
          return result !== undefined ? result : gateResult;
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
    platform,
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
    fakeWin,
    getTrayOpts: () => trayOpts,
    setVisible: (v) => { windowVisible = Boolean(v); },
    resolveWhenReady: () => {
      appReady = true;
      whenReadyDeferred.resolve();
    },
    resolvePrepare: () => prepareDeferred.resolve(),
    resolveGate: (result) => gateDeferred.resolve(result),
    stats: () => ({
      exitCalls,
      quitCalls,
      dialogCalls,
      prepareCalls,
      showCalls,
      ipcCalls,
      trayCalls,
      gateCalls,
      trayDestroyed,
    }),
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

test('slim launcher re-shows once when activate fires after window is hidden', async () => {
  const h = loadSlimLauncherHarness({ visible: false, hideOnClose: true });
  h.resolveWhenReady();
  h.resolvePrepare();
  h.resolveGate({ outcome: 'desktop' });
  await flushMicrotasks();
  assert.equal(h.stats().showCalls, 0);

  h.app.emit('activate');
  await flushMicrotasks();
  assert.equal(h.stats().showCalls, 1);

  // Hiding via close-to-tray and clicking Dock icon again reopens once.
  let prevented = false;
  h.fakeWin.emit('close', { preventDefault: () => { prevented = true; } });
  assert.equal(prevented, true);
  assert.equal(h.fakeWin.isVisible(), false);

  h.app.emit('activate');
  await flushMicrotasks();
  assert.equal(h.stats().showCalls, 2);
});

test('slim launcher coalesces multiple pre-ready and pre-gate activate events into a single show', async () => {
  const h = loadSlimLauncherHarness({ visible: false });

  h.app.emit('activate');
  h.app.emit('activate');
  await flushMicrotasks();
  assert.equal(h.stats().showCalls, 0);

  h.resolveWhenReady();
  await flushMicrotasks();
  h.app.emit('activate');
  assert.equal(h.stats().showCalls, 0);

  h.resolvePrepare();
  await flushMicrotasks();
  h.app.emit('activate');
  assert.equal(h.stats().showCalls, 0);

  h.resolveGate({ outcome: 'desktop' });
  await flushMicrotasks();
  assert.equal(h.stats().showCalls, 1);
  assert.ok(h.events.indexOf('runColdStartGate:done') < h.events.indexOf('showLauncher:1'));
});

test('slim launcher ignores activate while quitting', async () => {
  const h = loadSlimLauncherHarness({ visible: false });
  h.resolveWhenReady();
  h.resolvePrepare();
  h.resolveGate({ outcome: 'desktop' });
  await flushMicrotasks();
  assert.equal(h.stats().showCalls, 0);

  h.app.emit('before-quit');
  h.app.emit('activate');
  await flushMicrotasks();
  assert.equal(h.stats().showCalls, 0);
});

test('slim launcher falls back to showing window when tray creation fails and window is hidden', async () => {
  const h = loadSlimLauncherHarness({ visible: false, trayThrows: true });
  h.resolveWhenReady();
  h.resolvePrepare();
  h.resolveGate({ outcome: 'desktop' });
  await flushMicrotasks();

  assert.equal(h.stats().showCalls, 1);
  assert.equal(h.stats().quitCalls, 0);
  assert.equal(h.stats().exitCalls, 0);
});

test('slim launcher does not pop up an extra window when tray creation fails but gate handed off to installer', async () => {
  const h = loadSlimLauncherHarness({ visible: false, trayThrows: true });
  h.resolveWhenReady();
  h.resolvePrepare();
  h.resolveGate({ outcome: 'installer' });
  await flushMicrotasks();

  assert.equal(h.stats().showCalls, 0);
  assert.equal(h.stats().quitCalls, 0);
});

test('slim launcher stays hidden when tray is healthy and window is hidden', async () => {
  const h = loadSlimLauncherHarness({ visible: false, trayThrows: false });
  h.resolveWhenReady();
  h.resolvePrepare();
  h.resolveGate({ outcome: 'desktop' });
  await flushMicrotasks();

  assert.equal(h.stats().showCalls, 0);
});

test('slim launcher quits once on window-all-closed on Windows and Linux without tray or hideOnClose', async () => {
  for (const scenario of [
    { platform: 'win32', trayThrows: true, hideOnClose: true },
    { platform: 'linux', trayThrows: true, hideOnClose: true },
    { platform: 'win32', trayThrows: false, hideOnClose: false },
    { platform: 'linux', trayThrows: false, hideOnClose: false },
  ]) {
    const h = loadSlimLauncherHarness(scenario);
    h.resolveWhenReady();
    h.resolvePrepare();
    h.resolveGate({ outcome: 'launcher' });
    await flushMicrotasks();

    h.app.emit('window-all-closed');
    h.app.emit('window-all-closed');
    assert.equal(h.stats().quitCalls, 1, JSON.stringify(scenario));
  }
});

test('slim launcher stays alive on window-all-closed on Windows and Linux when tray and hideOnClose are active', async () => {
  for (const platform of ['win32', 'linux']) {
    const h = loadSlimLauncherHarness({ platform, trayThrows: false, hideOnClose: true });
    h.resolveWhenReady();
    h.resolvePrepare();
    h.resolveGate({ outcome: 'desktop' });
    await flushMicrotasks();

    h.app.emit('window-all-closed');
    assert.equal(h.stats().quitCalls, 0, platform);
  }
});

test('slim launcher stays resident on macOS window-all-closed and reopens on activate', async () => {
  const h = loadSlimLauncherHarness({ platform: 'darwin', visible: false, trayThrows: true, hideOnClose: false });
  h.resolveWhenReady();
  h.resolvePrepare();
  h.resolveGate({ outcome: 'installer' });
  await flushMicrotasks();

  h.app.emit('window-all-closed');
  assert.equal(h.stats().quitCalls, 0);

  h.app.emit('activate');
  await flushMicrotasks();
  assert.equal(h.stats().showCalls, 1);
});

test('slim launcher explicit quit exits directly without confirmation dialog', async () => {
  const h = loadSlimLauncherHarness({ platform: 'win32', hideOnClose: true });
  h.resolveWhenReady();
  h.resolvePrepare();
  h.resolveGate({ outcome: 'desktop' });
  await flushMicrotasks();

  const trayOpts = h.getTrayOpts();
  assert.ok(trayOpts && typeof trayOpts.onQuit === 'function');
  trayOpts.onQuit();
  await flushMicrotasks();

  assert.equal(h.stats().quitCalls, 1);
  assert.equal(h.stats().dialogCalls, 0);
});
