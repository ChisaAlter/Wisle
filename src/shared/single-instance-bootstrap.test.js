'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const path = require('node:path');

const { bootstrapSingleInstance } = require('./single-instance-bootstrap');
const { createDeepLinkCoordinator } = require('../main/cloud/deep-link');

function createMockApp({ gotLock = true, initiallyReady = false } = {}) {
  const app = new EventEmitter();
  let ready = initiallyReady;
  let resolveReady;
  const readyPromise = initiallyReady
    ? Promise.resolve()
    : new Promise((resolve) => { resolveReady = resolve; });

  const calls = {
    lock: 0,
    quit: 0,
    protocol: [],
    whenReady: 0,
  };

  app.requestSingleInstanceLock = () => {
    calls.lock += 1;
    return gotLock;
  };
  app.quit = () => {
    calls.quit += 1;
  };
  app.isReady = () => ready;
  app.whenReady = () => {
    calls.whenReady += 1;
    return readyPromise;
  };
  app.setAsDefaultProtocolClient = (...args) => {
    calls.protocol.push(args);
    return true;
  };

  return {
    app,
    calls,
    markReady: async () => {
      ready = true;
      if (resolveReady) resolveReady();
      await readyPromise;
      await new Promise((resolve) => setImmediate(resolve));
    },
  };
}

test('lock denial logs duplicateMessage, calls app.quit(), and skips protocol/deep-links/events', () => {
  const { app, calls } = createMockApp({ gotLock: false });
  const logs = [];
  let registerCalled = 0;
  let foregroundCalled = 0;
  const deepLinks = createDeepLinkCoordinator({ isLauncherPackage: () => false });

  const result = bootstrapSingleInstance({
    app,
    processObj: { argv: ['Wisle.exe', 'wisle://cloud/callback?code=1'], execPath: '/bin/wisle', defaultApp: false },
    isLauncherPackage: () => false,
    deepLinks,
    duplicateMessage: 'Wisle is already running.',
    registerEvents: () => { registerCalled += 1; },
    showForeground: () => { foregroundCalled += 1; },
    log: (msg) => logs.push(msg),
  });

  assert.equal(result.gotLock, false);
  assert.equal(calls.lock, 1);
  assert.equal(calls.quit, 1);
  assert.equal(calls.protocol.length, 0);
  assert.equal(calls.whenReady, 0);
  assert.equal(registerCalled, 0);
  assert.equal(foregroundCalled, 0);
  assert.equal(deepLinks.pendingCount(), 0);
  assert.deepEqual(logs, ['Wisle is already running.']);
});

test('main package registers wisle protocol (defaultApp and packaged) and enqueues startup argv', () => {
  {
    const { app, calls } = createMockApp({ gotLock: true });
    const deepLinks = createDeepLinkCoordinator({ isLauncherPackage: () => false });
    const entryArg = 'src/main/index.js';
    const result = bootstrapSingleInstance({
      app,
      processObj: {
        argv: ['/usr/bin/electron', entryArg, 'wisle://cloud/callback?code=dev'],
        execPath: '/usr/bin/electron',
        defaultApp: true,
      },
      isLauncherPackage: () => false,
      deepLinks,
    });
    assert.equal(result.gotLock, true);
    assert.deepEqual(calls.protocol, [['wisle', '/usr/bin/electron', [path.resolve(entryArg)]]]);
    assert.equal(deepLinks.pendingCount(), 1);
  }
  {
    const { app, calls } = createMockApp({ gotLock: true });
    const deepLinks = createDeepLinkCoordinator({ isLauncherPackage: () => false });
    const result = bootstrapSingleInstance({
      app,
      processObj: {
        argv: ['Wisle.exe', 'wisle://cloud/callback?code=prod'],
        execPath: 'Wisle.exe',
        defaultApp: false,
      },
      isLauncherPackage: () => false,
      deepLinks,
    });
    assert.equal(result.gotLock, true);
    assert.deepEqual(calls.protocol, [['wisle']]);
    assert.equal(deepLinks.pendingCount(), 1);
  }
});

test('launcher package skips protocol registration and rejects deep links on cold start and relaunch', async () => {
  const { app, calls, markReady } = createMockApp({ gotLock: true, initiallyReady: false });
  const deepLinks = createDeepLinkCoordinator({ isLauncherPackage: () => true });
  let opened = 0;

  const result = bootstrapSingleInstance({
    app,
    processObj: {
      argv: ['WisleLauncher.exe', 'wisle://cloud/callback?code=ignored'],
      execPath: 'WisleLauncher.exe',
      defaultApp: false,
    },
    isLauncherPackage: () => true,
    deepLinks,
    showForeground: () => { opened += 1; },
  });

  assert.equal(result.gotLock, true);
  assert.equal(calls.protocol.length, 0);
  assert.equal(deepLinks.pendingCount(), 0);

  app.emit('second-instance', {}, ['WisleLauncher.exe', 'wisle://cloud/callback?code=ignored2']);
  assert.equal(deepLinks.pendingCount(), 0);
  assert.equal(opened, 0, 'pre-ready second-instance must not open launcher before app.isReady()');

  await markReady();
  assert.equal(opened, 1, 'deferred openLauncher runs once after whenReady resolves');
  assert.equal(deepLinks.pendingCount(), 0);
});

test('pre-ready second-instance enqueues deep links immediately and defers foreground presentation until whenReady resolves', async () => {
  const { app, markReady } = createMockApp({ gotLock: true, initiallyReady: false });
  const deepLinks = createDeepLinkCoordinator({ isLauncherPackage: () => false });
  const dispatched = [];
  let launcherCreated = 0;

  const result = bootstrapSingleInstance({
    app,
    processObj: { argv: ['Wisle.exe'], execPath: 'Wisle.exe', defaultApp: false },
    isLauncherPackage: () => false,
    deepLinks,
    showForeground: async () => {
      assert.equal(app.isReady(), true, 'showForeground must only run once app is ready');
      launcherCreated += 1;
    },
  });

  assert.equal(result.hasPendingForeground(), false);

  app.emit('second-instance', {}, ['Wisle.exe', 'wisle://cloud/callback?code=early1']);
  app.emit('second-instance', {}, ['Wisle.exe', 'wisle://cloud/callback?code=early2']);

  assert.equal(deepLinks.pendingCount(), 2, 'wisle:// arguments must be enqueued immediately before readiness');
  assert.equal(launcherCreated, 0, 'createLauncherWindow/showForeground must not run before readiness');
  assert.equal(result.hasPendingForeground(), true);

  await markReady();
  assert.equal(launcherCreated, 1, 'multiple pre-ready second-instance events coalesce to one foreground call');
  assert.equal(result.hasPendingForeground(), false);

  // Idempotent explicit flush does not double-invoke.
  assert.equal(result.flushPendingForeground(), false);
  assert.equal(launcherCreated, 1);

  await deepLinks.flush((link) => { dispatched.push(link.rawUrl); });
  assert.deepEqual(dispatched, [
    'wisle://cloud/callback?code=early1',
    'wisle://cloud/callback?code=early2',
  ]);
});

test('--background second-instance forwards wisle:// argv while suppressing foreground presentation', async () => {
  const { app } = createMockApp({ gotLock: true, initiallyReady: true });
  const deepLinks = createDeepLinkCoordinator({ isLauncherPackage: () => false });
  let shown = 0;

  bootstrapSingleInstance({
    app,
    processObj: { argv: ['Wisle.exe'], execPath: 'Wisle.exe', defaultApp: false },
    isLauncherPackage: () => false,
    deepLinks,
    showForeground: () => { shown += 1; },
  });

  app.emit('second-instance', {}, ['Wisle.exe', '--background', 'wisle://cloud/callback?code=bg']);
  assert.equal(deepLinks.pendingCount(), 1);
  assert.equal(shown, 0);

  app.emit('second-instance', {}, ['Wisle.exe']);
  assert.equal(shown, 1);
});

test('rejected openLauncher promise from second-instance logs error with no unhandledRejection', async () => {
  const { app, markReady } = createMockApp({ gotLock: true, initiallyReady: false });
  const logs = [];
  const unhandled = [];
  const onUnhandled = (reason) => unhandled.push(reason);
  process.on('unhandledRejection', onUnhandled);

  try {
    bootstrapSingleInstance({
      app,
      processObj: { argv: ['WisleLauncher.exe'], execPath: 'WisleLauncher.exe', defaultApp: false },
      isLauncherPackage: () => true,
      showForeground: () => Promise.reject(new Error('synthetic openLauncher failure')),
      log: (msg) => logs.push(msg),
    });

    // Trigger both pre-ready deferred path and post-ready immediate path.
    app.emit('second-instance', {}, ['WisleLauncher.exe']);
    await markReady();
    app.emit('second-instance', {}, ['WisleLauncher.exe']);
    await new Promise((resolve) => setImmediate(resolve));

    assert.equal(unhandled.length, 0, 'openLauncher rejection must not leak as unhandledRejection');
    assert.equal(logs.length, 2);
    for (const entry of logs) {
      assert.match(entry, /synthetic openLauncher failure/);
    }
  } finally {
    process.off('unhandledRejection', onUnhandled);
  }
});

test('registerEvents receives gated showForeground and deep-link callbacks for open-url and second-instance', async () => {
  const { app, markReady } = createMockApp({ gotLock: true, initiallyReady: false });
  const deepLinks = createDeepLinkCoordinator({ isLauncherPackage: () => false });
  let shown = 0;

  const deepLinkResults = [];
  bootstrapSingleInstance({
    app,
    processObj: { argv: ['Wisle.exe'], execPath: 'Wisle.exe', defaultApp: false },
    isLauncherPackage: () => false,
    deepLinks,
    showForeground: () => { shown += 1; },
    registerEvents: ({ app: injectedApp, showForeground, onDeepLinkUrl, onSecondInstanceArgv }) => {
      injectedApp.on('second-instance', (_event, commandLine) => {
        onSecondInstanceArgv(commandLine);
        if (!commandLine.includes('--background')) showForeground();
      });
      injectedApp.on('open-url', (event, rawUrl) => {
        event.preventDefault();
        deepLinkResults.push(onDeepLinkUrl(rawUrl));
      });
    },
  });

  let prevented = false;
  app.emit('open-url', { preventDefault: () => { prevented = true; } }, 'wisle://cloud/callback?code=mac');
  app.emit('open-url', { preventDefault: () => {} }, 'dsh://other');
  assert.equal(prevented, true);
  assert.deepEqual(deepLinkResults, [true, false]);
  assert.equal(deepLinks.pendingCount(), 1);

  app.emit('second-instance', {}, ['Wisle.exe', 'wisle://cloud/callback?code=win']);
  assert.equal(deepLinks.pendingCount(), 2);
  assert.equal(shown, 0);

  await markReady();
  assert.equal(shown, 1);

  const flushed = [];
  await deepLinks.flush((link) => { flushed.push(link.rawUrl); });
  assert.deepEqual(flushed, [
    'wisle://cloud/callback?code=mac',
    'wisle://cloud/callback?code=win',
  ]);
});
