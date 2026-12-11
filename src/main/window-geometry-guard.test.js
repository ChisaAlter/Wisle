'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const {
  isValidRect,
  isRectVisibleOnDisplays,
  clampRectToDisplays,
  clampWindowToDisplays,
  canCaptureNormalBounds,
  watchDisplayChanges,
  presentWindow,
} = require('./window-geometry-guard');

function createFakeScreen(workAreas, { primary = workAreas[0] } = {}) {
  const emitter = new EventEmitter();
  emitter.getAllDisplays = () => workAreas.map((workArea) => ({ workArea }));
  emitter.getPrimaryDisplay = () => (primary ? { workArea: primary } : null);
  emitter.getDisplayMatching = (rect) => {
    const match = workAreas.find((area) => (
      rect.x < area.x + area.width && rect.x + rect.width > area.x
      && rect.y < area.y + area.height && rect.y + rect.height > area.y
    ));
    return { workArea: match || primary || workAreas[0] };
  };
  return emitter;
}

test('isValidRect validates finite coordinates and positive dimensions', () => {
  assert.equal(isValidRect({ x: 0, y: 0, width: 800, height: 600 }), true);
  assert.equal(isValidRect({ x: -1920, y: 100, width: 1200, height: 800 }), true);
  assert.equal(isValidRect(null), false);
  assert.equal(isValidRect({ x: 0, y: 0, width: 0, height: 600 }), false);
  assert.equal(isValidRect({ x: 0, y: 0, width: 800, height: -1 }), false);
  assert.equal(isValidRect({ x: Number.NaN, y: 0, width: 800, height: 600 }), false);
  assert.equal(isValidRect({ x: 0, y: Number.POSITIVE_INFINITY, width: 800, height: 600 }), false);
});

test('isRectVisibleOnDisplays checks meaningful overlap against screen.getAllDisplays()', () => {
  const screenApi = createFakeScreen([
    { x: 0, y: 0, width: 1920, height: 1040 },
    { x: 1920, y: 0, width: 1440, height: 900 },
  ]);
  assert.equal(isRectVisibleOnDisplays({ x: 100, y: 100, width: 1200, height: 700 }, screenApi), true);
  assert.equal(isRectVisibleOnDisplays({ x: 2000, y: 50, width: 1000, height: 700 }, screenApi), true);
  // Only 10px peeking onto screen is below the 48px minimum visible threshold
  assert.equal(isRectVisibleOnDisplays({ x: -1190, y: 100, width: 1200, height: 700 }, screenApi), false);
  // Completely off-screen (e.g. disconnected third monitor)
  assert.equal(isRectVisibleOnDisplays({ x: 4000, y: 100, width: 1200, height: 700 }, screenApi), false);
});

test('clampRectToDisplays preserves visible rects and clamps off-screen rects into nearest active work area', () => {
  const screenApi = createFakeScreen([
    { x: 0, y: 0, width: 1920, height: 1040 },
    { x: 1920, y: 0, width: 1440, height: 900 },
  ]);

  const visible = { x: 2000, y: 50, width: 1000, height: 700 };
  assert.deepEqual(clampRectToDisplays(visible, screenApi), visible);

  // Off-screen to the right of display 2 clamps into display 2 (nearest)
  assert.deepEqual(
    clampRectToDisplays({ x: 4000, y: 100, width: 1000, height: 700 }, screenApi),
    { x: 1920 + 1440 - 1000, y: 100, width: 1000, height: 700 },
  );

  // Off-screen to the left of display 1 clamps into display 1 (nearest)
  assert.deepEqual(
    clampRectToDisplays({ x: -2000, y: -50, width: 1200, height: 700 }, screenApi),
    { x: 0, y: 0, width: 1200, height: 700 },
  );

  // Oversized rect shrinks to fit the nearest work area
  assert.deepEqual(
    clampRectToDisplays({ x: 4000, y: 50, width: 2560, height: 1440 }, screenApi),
    { x: 1920, y: 0, width: 1440, height: 900 },
  );

  assert.equal(clampRectToDisplays({ x: 0, y: 0, width: 0, height: 100 }, screenApi), null);
});

test('clampWindowToDisplays repositions off-screen windows and skips visible, minimized, fullscreen, or destroyed windows', () => {
  const screenApi = createFakeScreen([{ x: 0, y: 0, width: 1440, height: 900 }]);
  const applied = [];
  const win = {
    destroyed: false,
    minimized: false,
    fullscreen: false,
    bounds: { x: 2200, y: 120, width: 1000, height: 700 },
    isDestroyed() { return this.destroyed; },
    isMinimized() { return this.minimized; },
    isFullScreen() { return this.fullscreen; },
    getBounds() { return this.bounds; },
    setBounds(next) { applied.push(next); this.bounds = next; },
  };

  assert.equal(clampWindowToDisplays(win, screenApi), true);
  assert.deepEqual(applied, [{ x: 440, y: 120, width: 1000, height: 700 }]);

  // Already visible now -> no-op
  assert.equal(clampWindowToDisplays(win, screenApi), false);
  assert.equal(applied.length, 1);

  // Minimized / fullscreen / destroyed off-screen windows must not be moved
  win.bounds = { x: 2200, y: 120, width: 1000, height: 700 };
  win.minimized = true;
  assert.equal(clampWindowToDisplays(win, screenApi), false);
  win.minimized = false;
  win.fullscreen = true;
  assert.equal(clampWindowToDisplays(win, screenApi), false);
  win.fullscreen = false;
  win.destroyed = true;
  assert.equal(clampWindowToDisplays(win, screenApi), false);
  assert.equal(applied.length, 1);
});

test('canCaptureNormalBounds rejects destroyed, minimized, fullscreen, and hidden windows', () => {
  const makeWin = (overrides = {}) => ({
    isDestroyed: () => false,
    isMinimized: () => false,
    isFullScreen: () => false,
    isVisible: () => true,
    ...overrides,
  });
  assert.equal(canCaptureNormalBounds(makeWin()), true);
  assert.equal(canCaptureNormalBounds(makeWin({ isDestroyed: () => true })), false);
  assert.equal(canCaptureNormalBounds(makeWin({ isMinimized: () => true })), false);
  assert.equal(canCaptureNormalBounds(makeWin({ isFullScreen: () => true })), false);
  assert.equal(canCaptureNormalBounds(makeWin({ isVisible: () => false })), false);
  assert.equal(canCaptureNormalBounds(null), false);
});

test('watchDisplayChanges subscribes to metrics, removal, and addition events and detaches cleanly', () => {
  const screenApi = new EventEmitter();
  const seen = [];
  const dispose = watchDisplayChanges(screenApi, (eventName) => seen.push(eventName));

  assert.equal(screenApi.listenerCount('display-metrics-changed'), 1);
  assert.equal(screenApi.listenerCount('display-removed'), 1);
  assert.equal(screenApi.listenerCount('display-added'), 1);

  screenApi.emit('display-metrics-changed');
  screenApi.emit('display-removed');
  screenApi.emit('display-added');
  assert.deepEqual(seen, ['display-metrics-changed', 'display-removed', 'display-added']);

  dispose();
  dispose(); // idempotent
  assert.equal(screenApi.listenerCount('display-metrics-changed'), 0);
  assert.equal(screenApi.listenerCount('display-removed'), 0);
  assert.equal(screenApi.listenerCount('display-added'), 0);

  screenApi.emit('display-removed');
  assert.equal(seen.length, 3);
});

test('presentWindow restores minimized windows before show and focus, and supports inactive presentation', () => {
  const calls = [];
  const win = {
    destroyed: false,
    minimized: true,
    isDestroyed() { return this.destroyed; },
    isMinimized() { return this.minimized; },
    restore() { calls.push('restore'); this.minimized = false; },
    show() { calls.push('show'); },
    focus() { calls.push('focus'); },
    showInactive() { calls.push('showInactive'); },
  };

  assert.equal(presentWindow(win, { activate: true }), true);
  assert.deepEqual(calls, ['restore', 'show', 'focus']);

  calls.length = 0;
  assert.equal(presentWindow(win, { activate: true }), true);
  assert.deepEqual(calls, ['show', 'focus']);

  calls.length = 0;
  assert.equal(presentWindow(win, { activate: false }), true);
  assert.deepEqual(calls, ['showInactive']);

  calls.length = 0;
  win.destroyed = true;
  assert.equal(presentWindow(win, { activate: true }), false);
  assert.deepEqual(calls, []);
});
