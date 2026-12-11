'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const fs = require('node:fs');
const vm = require('node:vm');
const path = require('node:path');
const { createDeepLinkCoordinator } = require('./cloud/deep-link');

function loadAppEvents({ app, live2dPet } = {}) {
  const module = { exports: {} };
  const stubs = {
    electron: { app },
    './config': { loadConfig: () => ({}) },
    './window': {},
    './devtools-shortcut': { devToolsShortcutAllowed: () => false, attachDevToolsShortcut: () => {} },
    './desktop-live2d': { getLive2dPet: () => live2dPet || null },
  };
  vm.runInNewContext(fs.readFileSync(path.join(__dirname, 'app-events.js'), 'utf8'), {
    require: id => stubs[id], module,
  });
  return module.exports.registerAppEvents;
}

test('GPU recovery failures reach the existing app log without crashing the event handler', () => {
  const app = new EventEmitter();
  const logs = [];
  const registerAppEvents = loadAppEvents({
    app,
    live2dPet: { recreateWindow() { throw new Error('synthetic recovery failure'); } },
  });
  registerAppEvents({ state: {}, showForeground() {}, log: text => logs.push(text) });
  app.emit('child-process-gone', {}, { type: 'Utility' });
  assert.equal(logs.length, 0);
  app.emit('child-process-gone', {}, { type: 'GPU' });
  assert.equal(logs.length, 1);
  assert.match(logs[0], /synthetic recovery failure/);
  assert.match(logs[0], /关闭再启用桌宠/);
});

test('second-instance forwards wisle:// argv and suppresses showForeground when --background is present', async () => {
  const app = new EventEmitter();
  const registerAppEvents = loadAppEvents({ app });
  const deepLinks = createDeepLinkCoordinator({ isLauncherPackage: () => false });
  let foregroundCalls = 0;

  registerAppEvents({
    state: { shellReady: true },
    showForeground: () => { foregroundCalls += 1; },
    log: () => {},
    onSecondInstanceArgv: (argv) => deepLinks.enqueueArgv(argv),
  });

  app.emit('second-instance', {}, ['Wisle.exe', '--background', 'wisle://cloud/callback?code=bg1']);
  assert.equal(foregroundCalls, 0, '--background must not raise foreground window');
  assert.equal(deepLinks.pendingCount(), 1, 'wisle:// args must still be forwarded on --background relaunch');

  app.emit('second-instance', {}, ['Wisle.exe', 'wisle://cloud/callback?code=fg1']);
  assert.equal(foregroundCalls, 1, 'ordinary second-instance must raise foreground window');
  assert.equal(deepLinks.pendingCount(), 2);

  const received = [];
  await deepLinks.flush((link) => { received.push(link.rawUrl); });
  assert.deepEqual(received, [
    'wisle://cloud/callback?code=bg1',
    'wisle://cloud/callback?code=fg1',
  ]);
});

test('open-url calls event.preventDefault() and buffers wisle:// URLs in createDeepLinkCoordinator', async () => {
  const app = new EventEmitter();
  const registerAppEvents = loadAppEvents({ app });
  const deepLinks = createDeepLinkCoordinator({ isLauncherPackage: () => false });

  registerAppEvents({
    state: { shellReady: true },
    showForeground: () => {},
    log: () => {},
    onDeepLinkUrl: (rawUrl) => deepLinks.enqueueUrl(rawUrl),
  });

  let prevented = false;
  app.emit('open-url', { preventDefault: () => { prevented = true; } }, 'wisle://cloud/handoff?token=abc');
  assert.equal(prevented, true);
  assert.equal(deepLinks.pendingCount(), 1);

  const received = [];
  await deepLinks.flush((link) => { received.push(link.rawUrl); });
  assert.deepEqual(received, ['wisle://cloud/handoff?token=abc']);
});

test('open-url still prevents default while launcher-package deepLinks discards wisle:// URLs', () => {
  const app = new EventEmitter();
  const registerAppEvents = loadAppEvents({ app });
  const deepLinks = createDeepLinkCoordinator({ isLauncherPackage: () => true });

  registerAppEvents({
    state: { shellReady: true },
    showForeground: () => {},
    log: () => {},
    onDeepLinkUrl: (rawUrl) => deepLinks.enqueueUrl(rawUrl),
  });

  let prevented = false;
  app.emit('open-url', { preventDefault: () => { prevented = true; } }, 'wisle://cloud/handoff?token=ignored');
  assert.equal(prevented, true);
  assert.equal(deepLinks.pendingCount(), 0);
});

function loadAppEventsHarness(overrides = {}) {
  const app = new EventEmitter();
  const logs = [];
  const foregroundCalls = [];
  const deepLinks = [];
  const secondInstanceArgvs = [];
  const openedTabs = [];
  const state = {
    quitting: false,
    backgroundStartup: false,
    shellReady: false,
    pendingForegroundActivation: false,
    pendingLauncherTab: null,
    ...overrides.state,
  };
  const registerAppEvents = loadAppEvents({ app });
  registerAppEvents({
    state,
    showForeground: () => foregroundCalls.push(Date.now()),
    log: text => logs.push(text),
    onDeepLinkUrl: rawUrl => deepLinks.push(rawUrl),
    onSecondInstanceArgv: argv => secondInstanceArgvs.push(argv),
    openLauncherTab: tab => openedTabs.push(tab),
  });
  return { app, state, logs, foregroundCalls, deepLinks, secondInstanceArgvs, openedTabs };
}

test('pre-ready second-instance and activate queue pendingForegroundActivation instead of calling showForeground', () => {
  const { app, state, foregroundCalls, secondInstanceArgvs } = loadAppEventsHarness();

  app.emit('second-instance', {}, ['wisle.exe']);
  app.emit('second-instance', {}, ['wisle.exe', 'wisle://cloud/device']);
  app.emit('activate');

  assert.equal(foregroundCalls.length, 0);
  assert.equal(state.pendingForegroundActivation, true);
  assert.equal(secondInstanceArgvs.length, 2);

  state.shellReady = true;
  state.pendingForegroundActivation = false;
  app.emit('second-instance', {}, ['wisle.exe']);
  app.emit('activate');
  assert.equal(foregroundCalls.length, 2);
});

test('second-instance with --background stays silent before and after shellReady', () => {
  const { app, state, foregroundCalls, secondInstanceArgvs } = loadAppEventsHarness();

  app.emit('second-instance', {}, ['wisle.exe', '--background']);
  assert.equal(state.pendingForegroundActivation, false);
  assert.equal(foregroundCalls.length, 0);
  assert.equal(secondInstanceArgvs.length, 1);

  state.shellReady = true;
  app.emit('second-instance', {}, ['wisle.exe', '--background']);
  assert.equal(foregroundCalls.length, 0);
  assert.equal(secondInstanceArgvs.length, 2);
});

test('macOS open-url enqueues the deep link and surfaces foreground once shellReady', () => {
  const { app, state, foregroundCalls, deepLinks } = loadAppEventsHarness();
  const earlyEvent = { prevented: false, preventDefault() { this.prevented = true; } };

  app.emit('open-url', earlyEvent, 'wisle://cloud/auth?code=1');
  assert.equal(earlyEvent.prevented, true);
  assert.deepEqual(deepLinks, ['wisle://cloud/auth?code=1']);
  assert.equal(state.pendingForegroundActivation, true);
  assert.equal(foregroundCalls.length, 0);

  state.shellReady = true;
  state.pendingForegroundActivation = false;
  const readyEvent = { prevented: false, preventDefault() { this.prevented = true; } };
  app.emit('open-url', readyEvent, 'wisle://cloud/auth?code=2');
  assert.equal(readyEvent.prevented, true);
  assert.deepEqual(deepLinks, ['wisle://cloud/auth?code=1', 'wisle://cloud/auth?code=2']);
  assert.equal(foregroundCalls.length, 1);
});

test('quitting suppresses foreground queuing and activation across second-instance, open-url, and activate', () => {
  const { app, state, foregroundCalls, openedTabs } = loadAppEventsHarness({
    state: { quitting: true, shellReady: false },
  });

  app.emit('second-instance', {}, ['wisle.exe']);
  app.emit('second-instance', {}, ['wisle.exe', '--launcher-tab=import']);
  app.emit('open-url', { preventDefault() {} }, 'wisle://cloud/auth?code=3');
  app.emit('activate');
  assert.equal(state.pendingForegroundActivation, false);
  assert.equal(state.pendingLauncherTab, null);
  assert.equal(foregroundCalls.length, 0);
  assert.deepEqual(openedTabs, []);

  state.shellReady = true;
  app.emit('second-instance', {}, ['wisle.exe']);
  app.emit('second-instance', {}, ['wisle.exe', '--launcher-tab=plugins']);
  app.emit('open-url', { preventDefault() {} }, 'wisle://cloud/auth?code=4');
  app.emit('activate');
  assert.equal(foregroundCalls.length, 0);
  assert.deepEqual(openedTabs, []);
});

test('second-instance queues pre-ready --launcher-tab handoffs and routes them once shellReady', () => {
  const { app, state, foregroundCalls, openedTabs } = loadAppEventsHarness();

  app.emit('second-instance', {}, ['Wisle.exe', '--dshd-from-launcher', '--launcher-tab=import']);
  assert.equal(state.pendingForegroundActivation, true);
  assert.equal(state.pendingLauncherTab, 'import');
  assert.deepEqual(openedTabs, []);
  assert.equal(foregroundCalls.length, 0);

  state.shellReady = true;
  state.pendingForegroundActivation = false;
  state.pendingLauncherTab = null;

  app.emit('second-instance', {}, ['Wisle.exe', '--dshd-from-launcher', '--launcher-tab=import']);
  app.emit('second-instance', {}, ['Wisle.exe', '--dshd-from-launcher', '--launcher-tab=plugins']);
  app.emit('second-instance', {}, ['Wisle.exe', '--dshd-from-launcher', '--launcher-tab=settings']);
  app.emit('second-instance', {}, ['Wisle.exe']);

  assert.deepEqual(openedTabs, ['import', 'plugins']);
  assert.equal(foregroundCalls.length, 2);
});

test('open-url refocuses foreground for dsh://open and dsh://open/ without calling onDeepLinkUrl', () => {
  const app = new EventEmitter();
  const registerAppEvents = loadAppEvents({ app });
  let foregroundCalls = 0;
  const deepLinkUrls = [];
  const state = { shellReady: true, quitting: false, pendingForegroundActivation: false };

  registerAppEvents({
    state,
    showForeground: () => { foregroundCalls += 1; },
    log: () => {},
    onDeepLinkUrl: (rawUrl) => { deepLinkUrls.push(rawUrl); },
  });

  for (const url of ['dsh://open', 'dsh://open/', '  DSH://OPEN/  ']) {
    let prevented = false;
    app.emit('open-url', { preventDefault: () => { prevented = true; } }, url);
    assert.equal(prevented, true, `${url} must prevent default`);
  }

  assert.equal(foregroundCalls, 3);
  assert.deepEqual(deepLinkUrls, []);

  state.shellReady = false;
  app.emit('open-url', { preventDefault: () => {} }, 'dsh://open');
  assert.equal(foregroundCalls, 3);
  assert.equal(state.pendingForegroundActivation, true);
  assert.deepEqual(deepLinkUrls, []);

  state.quitting = true;
  state.shellReady = true;
  app.emit('open-url', { preventDefault: () => {} }, 'dsh://open');
  assert.equal(foregroundCalls, 3);
  assert.deepEqual(deepLinkUrls, []);
});

test('open-url ignores malformed dsh:// and rejected URLs while foregrounding valid dsh://open and wisle:// deep links', async () => {
  const app = new EventEmitter();
  const registerAppEvents = loadAppEvents({ app });
  const deepLinks = createDeepLinkCoordinator({ isLauncherPackage: () => false });
  const state = { shellReady: true, quitting: false, pendingForegroundActivation: false };
  let foregroundCalls = 0;

  registerAppEvents({
    state,
    showForeground: () => { foregroundCalls += 1; },
    log: () => {},
    onDeepLinkUrl: (rawUrl) => deepLinks.enqueueUrl(rawUrl),
  });

  const rejectedUrls = [
    'dsh://open/extra',
    'dsh://open?token=secret',
    'dsh://other',
    'dsh://user:pass@open',
    'dsh:open',
    'https://example.com/open',
    'wisle://cloud/../escape',
  ];

  for (const badUrl of rejectedUrls) {
    let prevented = false;
    app.emit('open-url', { preventDefault: () => { prevented = true; } }, badUrl);
    assert.equal(prevented, true, `${badUrl} must prevent default`);
  }
  assert.equal(foregroundCalls, 0, 'malformed dsh:// and rejected URLs must not raise foreground window');
  assert.equal(state.pendingForegroundActivation, false, 'rejected URLs must not queue pending foreground activation');
  assert.equal(deepLinks.pendingCount(), 0, 'rejected URLs must not enqueue deep links');

  state.shellReady = false;
  for (const badUrl of ['dsh://open/extra', 'dsh://other', 'https://example.com/open']) {
    app.emit('open-url', { preventDefault: () => {} }, badUrl);
  }
  assert.equal(foregroundCalls, 0);
  assert.equal(state.pendingForegroundActivation, false, 'pre-ready rejected URLs must not queue foreground activation');
  assert.equal(deepLinks.pendingCount(), 0);

  state.shellReady = true;
  app.emit('open-url', { preventDefault: () => {} }, 'dsh://open');
  assert.equal(foregroundCalls, 1, 'valid dsh://open must raise foreground window');
  assert.equal(state.pendingForegroundActivation, false);
  assert.equal(deepLinks.pendingCount(), 0);

  app.emit('open-url', { preventDefault: () => {} }, 'wisle://cloud/callback?code=ok');
  assert.equal(foregroundCalls, 2, 'accepted wisle:// deep link must raise foreground window');
  assert.equal(state.pendingForegroundActivation, false);
  assert.equal(deepLinks.pendingCount(), 1);

  const received = [];
  await deepLinks.flush((link) => { received.push(link.rawUrl); });
  assert.deepEqual(received, ['wisle://cloud/callback?code=ok']);
});

test('bootstrapSingleInstance + registerAppEvents forwards onDeepLinkUrl acceptance to foreground gating', async () => {
  const { bootstrapSingleInstance } = require('../shared/single-instance-bootstrap');
  const app = new EventEmitter();
  app.requestSingleInstanceLock = () => true;
  app.isReady = () => true;
  app.whenReady = () => Promise.resolve();
  app.quit = () => {};

  const registerAppEvents = loadAppEvents({ app });
  const deepLinks = createDeepLinkCoordinator({ isLauncherPackage: () => false });
  const state = { shellReady: true, quitting: false, pendingForegroundActivation: false };
  let foregroundCalls = 0;

  bootstrapSingleInstance({
    app,
    processObj: { argv: ['Wisle.exe'], execPath: 'Wisle.exe', defaultApp: false },
    isLauncherPackage: () => false,
    deepLinks,
    showForeground: () => { foregroundCalls += 1; },
    registerEvents: ({ showForeground, onDeepLinkUrl, onSecondInstanceArgv }) => {
      registerAppEvents({ state, showForeground, log: () => {}, onDeepLinkUrl, onSecondInstanceArgv });
    },
  });

  app.emit('open-url', { preventDefault: () => {} }, 'dsh://other');
  app.emit('open-url', { preventDefault: () => {} }, 'https://example.com');
  assert.equal(foregroundCalls, 0);
  assert.equal(state.pendingForegroundActivation, false);
  assert.equal(deepLinks.pendingCount(), 0);

  app.emit('open-url', { preventDefault: () => {} }, 'dsh://open');
  assert.equal(foregroundCalls, 1);

  app.emit('open-url', { preventDefault: () => {} }, 'wisle://cloud/callback?code=wired');
  assert.equal(foregroundCalls, 2);
  assert.equal(deepLinks.pendingCount(), 1);
});
