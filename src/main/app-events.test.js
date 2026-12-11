'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const fs = require('node:fs');
const vm = require('node:vm');
const path = require('node:path');

test('GPU recovery failures reach the existing app log without crashing the event handler', () => {
  const app = new EventEmitter();
  const logs = [];
  const module = { exports: {} };
  const stubs = {
    electron: { app },
    './config': {}, './window': {}, './devtools-shortcut': {},
    './desktop-live2d': { getLive2dPet: () => ({ recreateWindow() { throw new Error('synthetic recovery failure'); } }) },
  };
  vm.runInNewContext(fs.readFileSync(path.join(__dirname, 'app-events.js'), 'utf8'), {
    require: id => stubs[id], module,
  });
  module.exports.registerAppEvents({ state: {}, showForeground() {}, log: text => logs.push(text) });
  app.emit('gpu-process-crashed');
  app.emit('child-process-gone', {}, { type: 'GPU' });
  assert.equal(logs.length, 2);
  for (const message of logs) {
    assert.match(message, /synthetic recovery failure/);
    assert.match(message, /关闭再启用桌宠/);
  }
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
  const module = { exports: {} };
  const stubs = {
    electron: { app },
    './config': { loadConfig: () => ({}) },
    './window': { getMainWindow: () => null, getLauncherWindow: () => null, getHarnessWebContents: () => null },
    './devtools-shortcut': { devToolsShortcutAllowed: () => false, attachDevToolsShortcut() {} },
    './desktop-live2d': { getLive2dPet: () => null },
  };
  vm.runInNewContext(fs.readFileSync(path.join(__dirname, 'app-events.js'), 'utf8'), {
    require: id => stubs[id],
    module,
  });
  module.exports.registerAppEvents({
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
