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
  app.emit('gpu-process-crashed');
  app.emit('child-process-gone', {}, { type: 'GPU' });
  assert.equal(logs.length, 2);
  for (const message of logs) {
    assert.match(message, /synthetic recovery failure/);
    assert.match(message, /关闭再启用桌宠/);
  }
});

test('second-instance forwards wisle:// argv and suppresses showForeground when --background is present', async () => {
  const app = new EventEmitter();
  const registerAppEvents = loadAppEvents({ app });
  const deepLinks = createDeepLinkCoordinator({ isLauncherPackage: () => false });
  let foregroundCalls = 0;

  registerAppEvents({
    state: {},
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
    state: {},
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
    state: {},
    showForeground: () => {},
    log: () => {},
    onDeepLinkUrl: (rawUrl) => deepLinks.enqueueUrl(rawUrl),
  });

  let prevented = false;
  app.emit('open-url', { preventDefault: () => { prevented = true; } }, 'wisle://cloud/handoff?token=ignored');
  assert.equal(prevented, true);
  assert.equal(deepLinks.pendingCount(), 0);
});

test('second-instance routes allowlisted --launcher-tab handoffs to openLauncherTab and falls back to showForeground', () => {
  const app = new EventEmitter();
  const openedTabs = [];
  let foregroundCalls = 0;
  const registerAppEvents = loadAppEvents({ app });
  registerAppEvents({
    state: {},
    showForeground: () => { foregroundCalls += 1; },
    openLauncherTab: (tab) => { openedTabs.push(tab); },
    log() {},
  });

  app.emit('second-instance', {}, ['Wisle.exe', '--dshd-from-launcher', '--launcher-tab=import']);
  app.emit('second-instance', {}, ['Wisle.exe', '--dshd-from-launcher', '--launcher-tab=plugins']);
  app.emit('second-instance', {}, ['Wisle.exe', '--dshd-from-launcher', '--launcher-tab=settings']);
  app.emit('second-instance', {}, ['Wisle.exe']);

  assert.deepEqual(openedTabs, ['import', 'plugins']);
  assert.equal(foregroundCalls, 2);
});

test('open-url refocuses foreground for dsh://open and dsh://open/ without calling onDeepLinkUrl', () => {
  const app = new EventEmitter();
  const registerAppEvents = loadAppEvents({ app });
  let foregroundCalls = 0;
  const deepLinkUrls = [];

  registerAppEvents({
    state: {},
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
});

test('open-url ignores malformed dsh:// URLs while keeping wisle:// deep-link routing', async () => {
  const app = new EventEmitter();
  const registerAppEvents = loadAppEvents({ app });
  const deepLinks = createDeepLinkCoordinator({ isLauncherPackage: () => false });
  let foregroundCalls = 0;

  registerAppEvents({
    state: {},
    showForeground: () => { foregroundCalls += 1; },
    log: () => {},
    onDeepLinkUrl: (rawUrl) => deepLinks.enqueueUrl(rawUrl),
  });

  for (const badUrl of ['dsh://open/extra', 'dsh://open?token=secret', 'dsh://other', 'dsh://user:pass@open']) {
    let prevented = false;
    app.emit('open-url', { preventDefault: () => { prevented = true; } }, badUrl);
    assert.equal(prevented, true);
  }
  assert.equal(foregroundCalls, 0, 'malformed dsh:// URLs must not raise foreground window');
  assert.equal(deepLinks.pendingCount(), 0, 'malformed dsh:// URLs must be rejected by wisle deep-link parser');

  app.emit('open-url', { preventDefault: () => {} }, 'wisle://cloud/callback?code=ok');
  assert.equal(foregroundCalls, 0);
  assert.equal(deepLinks.pendingCount(), 1);

  const received = [];
  await deepLinks.flush((link) => { received.push(link.rawUrl); });
  assert.deepEqual(received, ['wisle://cloud/callback?code=ok']);
});
