'use strict';

const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const { EventEmitter } = require('node:events');
const test = require('node:test');
const { minimizeWindow } = require('./window-minimize');

function fakeWindow({ fullscreen = false, minimizable = true } = {}) {
  const win = new EventEmitter();
  win.fullscreen = fullscreen;
  win.minimizable = minimizable;
  win.destroyed = false;
  win.minimizeCalls = 0;
  win.setFullScreenCalls = [];
  win.isDestroyed = () => win.destroyed;
  win.isFullScreen = () => win.fullscreen;
  win.setFullScreen = (flag) => { win.setFullScreenCalls.push(flag); };
  win.minimize = () => { win.minimizeCalls += 1; };
  return win;
}

function minimizeMac(win, options = {}) {
  return minimizeWindow(win, { platform: 'darwin', ...options });
}

function flushImmediate() {
  return new Promise((resolve) => setImmediate(resolve));
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

test('non-fullscreen window minimizes via setImmediate without touching fullscreen', async () => {
  const win = fakeWindow({ fullscreen: false });
  minimizeWindow(win);
  assert.equal(win.minimizeCalls, 0, 'non-fullscreen minimize stays deferred to next tick');
  assert.deepEqual(win.setFullScreenCalls, []);
  assert.equal(win.listenerCount('leave-full-screen'), 0);

  await flushImmediate();
  assert.equal(win.minimizeCalls, 1);
  assert.deepEqual(win.setFullScreenCalls, []);
  assert.equal(win.listenerCount('leave-full-screen'), 0);

  // Non-fullscreen calls keep the original per-call setImmediate behavior.
  minimizeWindow(win);
  minimizeWindow(win);
  await flushImmediate();
  assert.equal(win.minimizeCalls, 3);
});

test('non-fullscreen queued minimize skips window destroyed or made non-minimizable before tick', async () => {
  const destroyedWin = fakeWindow({ fullscreen: false });
  minimizeWindow(destroyedWin);
  destroyedWin.destroyed = true;
  await flushImmediate();
  assert.equal(destroyedWin.minimizeCalls, 0);

  const lockedWin = fakeWindow({ fullscreen: false });
  minimizeWindow(lockedWin);
  lockedWin.minimizable = false;
  await flushImmediate();
  assert.equal(lockedWin.minimizeCalls, 0);
});

test('Windows and Linux fullscreen windows keep direct deferred minimize without setFullScreen', async () => {
  for (const platform of ['win32', 'linux']) {
    const win = fakeWindow({ fullscreen: true });
    minimizeWindow(win, { platform });
    assert.equal(win.minimizeCalls, 0, `${platform} minimize is deferred to next tick`);
    assert.equal(win.listenerCount('leave-full-screen'), 0, `${platform} adds no leave-full-screen listener`);
    await flushImmediate();
    assert.equal(win.minimizeCalls, 1, `${platform} fullscreen minimizes directly once`);
    assert.deepEqual(win.setFullScreenCalls, [], `${platform} fullscreen state is not forced off`);
    assert.equal(win.listenerCount('leave-full-screen'), 0);
  }
});

test('macOS fullscreen window exits fullscreen first and minimizes once on leave-full-screen', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const win = fakeWindow({ fullscreen: true });
  minimizeMac(win);

  assert.deepEqual(win.setFullScreenCalls, [false], 'calls setFullScreen(false) immediately');
  assert.equal(win.minimizeCalls, 0, 'does not minimize while still fullscreen');
  assert.equal(win.listenerCount('leave-full-screen'), 1);

  await flushImmediate();
  assert.equal(win.minimizeCalls, 0, 'still waits for leave-full-screen after next tick');

  win.fullscreen = false;
  win.emit('leave-full-screen');
  assert.equal(win.minimizeCalls, 1, 'minimizes on leave-full-screen');
  assert.equal(win.listenerCount('leave-full-screen'), 0, 'once listener is gone after firing');

  t.mock.timers.tick(5000);
  assert.equal(win.minimizeCalls, 1, 'fallback timer was cancelled by leave-full-screen');

  // Pending dedup state is cleaned up so a later normal minimize still works.
  minimizeMac(win);
  await flushImmediate();
  assert.equal(win.minimizeCalls, 2);
  assert.deepEqual(win.setFullScreenCalls, [false]);
});

test('macOS fullscreen minimize falls back on timeout exactly once and ignores late leave-full-screen', (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const win = fakeWindow({ fullscreen: true });
  minimizeMac(win);

  assert.deepEqual(win.setFullScreenCalls, [false]);
  t.mock.timers.tick(1199);
  assert.equal(win.minimizeCalls, 0, 'default timeout has not elapsed at 1199ms');
  t.mock.timers.tick(1);
  assert.equal(win.minimizeCalls, 1, 'timeout fallback minimizes once at 1200ms');
  assert.equal(win.listenerCount('leave-full-screen'), 0, 'timeout removes pending leave-full-screen listener');

  win.fullscreen = false;
  win.emit('leave-full-screen');
  t.mock.timers.tick(5000);
  assert.equal(win.minimizeCalls, 1, 'late leave-full-screen after timeout must not double-minimize');
});

test('custom timeoutMs option is honored with real timers on macOS fullscreen', async () => {
  const win = fakeWindow({ fullscreen: true });
  minimizeMac(win, { timeoutMs: 25 });
  assert.equal(win.minimizeCalls, 0);
  await sleep(90);
  assert.equal(win.minimizeCalls, 1);
  win.emit('leave-full-screen');
  assert.equal(win.minimizeCalls, 1);
});

test('repeated macOS fullscreen minimize requests coalesce into one exit and one minimize', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const win = fakeWindow({ fullscreen: true });
  minimizeMac(win);
  minimizeMac(win);
  await flushImmediate();
  t.mock.timers.tick(400);
  minimizeMac(win);

  assert.deepEqual(win.setFullScreenCalls, [false], 'setFullScreen(false) only called once while queued');
  assert.equal(win.listenerCount('leave-full-screen'), 1, 'does not stack leave-full-screen listeners');
  assert.equal(win.minimizeCalls, 0);

  win.fullscreen = false;
  win.emit('leave-full-screen');
  win.emit('leave-full-screen');
  t.mock.timers.tick(5000);
  assert.equal(win.minimizeCalls, 1, 'only one minimize runs across duplicate requests');
});

test('re-entrant minimize during setFullScreen(false) coalesces into the same pending exit', () => {
  const win = fakeWindow({ fullscreen: true });
  const originalSetFullScreen = win.setFullScreen;
  win.setFullScreen = (flag) => {
    originalSetFullScreen(flag);
    minimizeMac(win);
  };
  minimizeMac(win);
  assert.deepEqual(win.setFullScreenCalls, [false]);
  assert.equal(win.listenerCount('leave-full-screen'), 1);
  win.fullscreen = false;
  win.emit('leave-full-screen');
  assert.equal(win.minimizeCalls, 1);
});

test('pending fullscreen minimize dedup is per-window and never blocks sibling windows', () => {
  const winA = fakeWindow({ fullscreen: true });
  const winB = fakeWindow({ fullscreen: true });
  minimizeMac(winA);
  minimizeMac(winB);
  assert.deepEqual(winA.setFullScreenCalls, [false]);
  assert.deepEqual(winB.setFullScreenCalls, [false]);

  winB.fullscreen = false;
  winB.emit('leave-full-screen');
  assert.equal(winB.minimizeCalls, 1);
  assert.equal(winA.minimizeCalls, 0);
  winA.fullscreen = false;
  winA.emit('leave-full-screen');
  assert.equal(winA.minimizeCalls, 1);
});

test('minimizable=false, destroyed, or null windows are skipped safely in both modes', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const fsLocked = fakeWindow({ fullscreen: true, minimizable: false });
  minimizeMac(fsLocked);
  fsLocked.emit('leave-full-screen');
  t.mock.timers.tick(5000);
  assert.deepEqual(fsLocked.setFullScreenCalls, []);
  assert.equal(fsLocked.minimizeCalls, 0);
  assert.equal(fsLocked.listenerCount('leave-full-screen'), 0);

  const winLocked = fakeWindow({ fullscreen: false, minimizable: false });
  minimizeWindow(winLocked, { platform: 'win32' });
  await flushImmediate();
  assert.equal(winLocked.minimizeCalls, 0);

  const destroyedFs = fakeWindow({ fullscreen: true });
  destroyedFs.destroyed = true;
  minimizeMac(destroyedFs);
  assert.deepEqual(destroyedFs.setFullScreenCalls, []);
  assert.equal(destroyedFs.minimizeCalls, 0);

  assert.doesNotThrow(() => minimizeWindow(null));
  assert.doesNotThrow(() => minimizeWindow(undefined));
});

test('window destroyed or locked while exiting fullscreen is not minimized on event or timeout', (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const eventWin = fakeWindow({ fullscreen: true });
  minimizeMac(eventWin);
  eventWin.destroyed = true;
  eventWin.fullscreen = false;
  eventWin.emit('leave-full-screen');
  assert.equal(eventWin.minimizeCalls, 0);
  assert.equal(eventWin.listenerCount('leave-full-screen'), 0);

  const timeoutWin = fakeWindow({ fullscreen: true });
  minimizeMac(timeoutWin);
  timeoutWin.minimizable = false;
  t.mock.timers.tick(1200);
  assert.equal(timeoutWin.minimizeCalls, 0);
});

test('synchronous setFullScreen(false) failure cleans up listener and timer without double-minimize', (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const win = fakeWindow({ fullscreen: true });
  win.setFullScreen = () => { throw new TypeError('native window already closed'); };
  minimizeMac(win);
  assert.equal(win.listenerCount('leave-full-screen'), 0);
  assert.equal(win.minimizeCalls, 1);
  win.emit('leave-full-screen');
  t.mock.timers.tick(5000);
  assert.equal(win.minimizeCalls, 1);
});

test('fallback timeout is unref-ed so a pending exit never keeps the main process alive', () => {
  const modulePath = require.resolve('./window-minimize');
  const childSource = [
    `const { minimizeWindow } = require(${JSON.stringify(modulePath)});`,
    "const { EventEmitter } = require('node:events');",
    'const win = new EventEmitter();',
    'win.minimizable = true;',
    'win.isDestroyed = () => false;',
    'win.isFullScreen = () => true;',
    'win.setFullScreen = () => {};',
    'win.minimize = () => process.exit(7);',
    "minimizeWindow(win, { platform: 'darwin' });",
  ].join('\n');
  const result = spawnSync(process.execPath, ['-e', childSource], { encoding: 'utf8', timeout: 5000 });
  assert.equal(result.error, undefined);
  assert.equal(result.status, 0, `child exited with ${result.status}: ${result.stderr}`);
});
