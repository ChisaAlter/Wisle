'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');

const {
  createLauncherEvents,
  shouldQuitWithoutWindows,
  needsWindowFallback,
} = require('./lifecycle');

test('createLauncherEvents forwards second-instance argv and shows foreground unless --background is passed', () => {
  const app = new EventEmitter();
  const seenArgv = [];
  let showCalls = 0;

  const registerEvents = createLauncherEvents({ isQuitting: () => false });
  registerEvents({
    app,
    showForeground: () => {
      showCalls += 1;
      return true;
    },
    onDeepLinkUrl: () => false,
    onSecondInstanceArgv: (argv) => {
      seenArgv.push(argv);
    },
    log: () => {},
  });

  app.emit('second-instance', {}, ['wisle-launcher.exe', 'wisle://open/session']);
  assert.deepEqual(seenArgv, [['wisle-launcher.exe', 'wisle://open/session']]);
  assert.equal(showCalls, 1);

  app.emit('second-instance', {}, ['wisle-launcher.exe', '--background', 'wisle://open/bg']);
  assert.deepEqual(seenArgv, [
    ['wisle-launcher.exe', 'wisle://open/session'],
    ['wisle-launcher.exe', '--background', 'wisle://open/bg'],
  ]);
  assert.equal(showCalls, 1);

  // Non-array commandLine is normalized to an empty array and still foregrounds.
  app.emit('second-instance', {}, null);
  assert.deepEqual(seenArgv[2], []);
  assert.equal(showCalls, 2);
});

test('createLauncherEvents handles activate when not quitting and ignores it while quitting', () => {
  const app = new EventEmitter();
  let quitting = false;
  let showCalls = 0;

  const registerEvents = createLauncherEvents({ isQuitting: () => quitting });
  registerEvents({
    app,
    showForeground: () => {
      showCalls += 1;
      return true;
    },
    onDeepLinkUrl: () => false,
    onSecondInstanceArgv: () => {},
    log: () => {},
  });

  app.emit('activate');
  assert.equal(showCalls, 1);

  quitting = true;
  app.emit('activate');
  assert.equal(showCalls, 1);
});

test('shouldQuitWithoutWindows enforces platform, quitting, tray, and hideOnClose rules', () => {
  // Already quitting -> never re-trigger quit.
  assert.equal(shouldQuitWithoutWindows({ platform: 'win32', quitting: true, hasTray: false, hideOnClose: false }), false);
  assert.equal(shouldQuitWithoutWindows({ platform: 'linux', quitting: true, hasTray: false, hideOnClose: false }), false);

  // macOS stays resident in Dock regardless of tray or hideOnClose.
  assert.equal(shouldQuitWithoutWindows({ platform: 'darwin', quitting: false, hasTray: false, hideOnClose: false }), false);
  assert.equal(shouldQuitWithoutWindows({ platform: 'darwin', quitting: false, hasTray: true, hideOnClose: true }), false);

  // Windows & Linux quit when either tray is missing or hideOnClose is disabled.
  for (const platform of ['win32', 'linux']) {
    assert.equal(shouldQuitWithoutWindows({ platform, quitting: false, hasTray: false, hideOnClose: true }), true);
    assert.equal(shouldQuitWithoutWindows({ platform, quitting: false, hasTray: true, hideOnClose: false }), true);
    assert.equal(shouldQuitWithoutWindows({ platform, quitting: false, hasTray: false, hideOnClose: false }), true);
    assert.equal(shouldQuitWithoutWindows({ platform, quitting: false, hasTray: true, hideOnClose: true }), false);
  }
});

test('needsWindowFallback only triggers when not quitting, tray is absent, window is hidden, and outcome is not installer', () => {
  assert.equal(needsWindowFallback({ quitting: false, hasTray: false, visible: false, outcome: 'desktop' }), true);
  assert.equal(needsWindowFallback({ quitting: false, hasTray: false, visible: false, outcome: 'launcher' }), true);
  assert.equal(needsWindowFallback({ quitting: false, hasTray: false, visible: false, outcome: undefined }), true);

  assert.equal(needsWindowFallback({ quitting: true, hasTray: false, visible: false, outcome: 'desktop' }), false);
  assert.equal(needsWindowFallback({ quitting: false, hasTray: true, visible: false, outcome: 'desktop' }), false);
  assert.equal(needsWindowFallback({ quitting: false, hasTray: false, visible: true, outcome: 'desktop' }), false);
  assert.equal(needsWindowFallback({ quitting: false, hasTray: false, visible: false, outcome: 'installer' }), false);
});
