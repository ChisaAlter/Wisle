'use strict';

const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const test = require('node:test');
const { APPROVAL_POPUP_IPC, createApprovalPopupController } = require('./popup');

function createFakePopupHarness() {
  const created = [];
  const logs = [];
  const screen = new EventEmitter();
  screen.getPrimaryDisplay = () => ({ workArea: { x: 0, y: 0, width: 1440, height: 900 } });
  const powerMonitor = new EventEmitter();

  class FakeBrowserWindow extends EventEmitter {
    constructor(options) {
      super();
      this.options = options;
      this.destroyed = false;
      this.visible = false;
      this.bounds = { x: options.x, y: options.y, width: options.width, height: options.height };
      this.sends = [];
      this.webContents = new EventEmitter();
      this.webContents.destroyed = false;
      this.webContents.isDestroyed = () => this.webContents.destroyed || this.destroyed;
      this.webContents.setWindowOpenHandler = () => {};
      this.webContents.setBackgroundThrottling = () => {};
      this.webContents.invalidate = () => {};
      this.webContents.send = (channel, payload) => {
        if (this.webContents.isDestroyed()) throw new Error('Object has been destroyed');
        this.sends.push([channel, payload]);
      };
      created.push(this);
    }
    setAlwaysOnTop() {}
    setVisibleOnAllWorkspaces() {}
    isDestroyed() { return this.destroyed; }
    isVisible() { return this.visible; }
    setBounds(bounds) { this.bounds = { ...bounds }; }
    showInactive() { this.visible = true; }
    hide() { this.visible = false; }
    loadFile() { return Promise.resolve(); }
    destroy() {
      if (this.destroyed) return;
      this.destroyed = true;
      this.visible = false;
      this.emit('closed');
    }
  }

  const controller = createApprovalPopupController({
    BrowserWindowImpl: /** @type {any} */ (FakeBrowserWindow),
    screenImpl: /** @type {any} */ (screen),
    powerMonitorImpl: /** @type {any} */ (powerMonitor),
    markTransparent: () => {},
    preloadPath: '/tmp/preload.js',
    htmlPath: '/tmp/approval-popup.html',
    platform: 'win32',
    log: (msg) => logs.push(msg),
  });

  return { created, logs, controller };
}

function visibleView(seq = 1) {
  return /** @type {any} */ ({ visible: true, items: [{ eventId: `e-${seq}` }], selectedId: `e-${seq}` });
}

function hiddenView() {
  return /** @type {any} */ ({ visible: false, items: [], selectedId: null });
}

test('render-process-gone cleans up and skips respawn for clean-exit and killed', (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  for (const reason of ['clean-exit', 'killed']) {
    const { created, controller } = createFakePopupHarness();
    t.after(() => controller.dispose());
    controller.sync(visibleView(1));
    assert.equal(created.length, 1);
    const first = created[0];
    first.webContents.emit('render-process-gone', {}, { reason });
    assert.equal(first.destroyed, true, `${reason} destroys popup window`);
    assert.equal(controller.getWindow(), null);
    t.mock.timers.tick(30_000);
    assert.equal(created.length, 1, `${reason} does not schedule respawn`);
  }
});

test('render-process-gone uses backoff delays and opens circuit breaker after budget is exhausted', (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  const { created, controller } = createFakePopupHarness();
  t.after(() => controller.dispose());
  controller.sync(visibleView(1));
  assert.equal(created.length, 1);

  for (const [index, delay] of [1000, 3000, 8000].entries()) {
    const current = created[index];
    current.webContents.emit('render-process-gone', {}, { reason: 'crashed' });
    assert.equal(current.destroyed, true);
    assert.equal(controller.getWindow(), null);
    t.mock.timers.tick(delay - 1);
    assert.equal(created.length, index + 1, `waits ${delay}ms before respawn ${index + 1}`);
    t.mock.timers.tick(1);
    assert.equal(created.length, index + 2, `respawns after ${delay}ms`);
  }

  // 4th crash opens the circuit breaker.
  created[3].webContents.emit('render-process-gone', {}, { reason: 'oom' });
  assert.equal(created[3].destroyed, true);
  t.mock.timers.tick(60_000);
  assert.equal(created.length, 4, 'circuit breaker halts further respawns');
});

test('repeated visible sync calls do not bypass backoff or open circuit breaker, and hidden sync resets recovery', (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  const { created, controller } = createFakePopupHarness();
  t.after(() => controller.dispose());
  controller.sync(visibleView(1));
  assert.equal(created.length, 1);

  // Crash #1 starts 1000ms backoff.
  created[0].webContents.emit('render-process-gone', {}, { reason: 'crashed' });
  assert.equal(created.length, 1);

  // Repeated visible sync updates during backoff must not create a window early,
  // but must keep latestView fresh for when recovery completes.
  controller.sync(visibleView(2));
  controller.sync(visibleView(3));
  assert.equal(created.length, 1);

  t.mock.timers.tick(1000);
  assert.equal(created.length, 2);
  created[1].webContents.emit('did-finish-load');
  assert.deepEqual(created[1].sends.at(-1), [APPROVAL_POPUP_IPC.changed, visibleView(3)]);

  // Exhaust remaining budget (3000ms, 8000ms, then circuit open).
  created[1].webContents.emit('render-process-gone', {}, { reason: 'crashed' });
  t.mock.timers.tick(3000);
  created[2].webContents.emit('render-process-gone', {}, { reason: 'crashed' });
  t.mock.timers.tick(8000);
  created[3].webContents.emit('render-process-gone', {}, { reason: 'crashed' });
  assert.equal(created.length, 4);

  // Visible syncs while circuit breaker is open must not bypass the circuit breaker.
  controller.sync(visibleView(4));
  controller.sync(visibleView(5));
  t.mock.timers.tick(60_000);
  assert.equal(created.length, 4);

  // Hiding resets visibility, circuit breaker, and budget so the next visible sync works.
  controller.sync(hiddenView());
  controller.sync(visibleView(6));
  assert.equal(created.length, 5);
  created[4].webContents.emit('render-process-gone', {}, { reason: 'crashed' });
  t.mock.timers.tick(1000);
  assert.equal(created.length, 6, 'budget reset restored initial 1000ms backoff');
});

test('hidden sync, recreateIfVisible, and dispose cancel pending retry timers', (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });

  // Hidden sync cancels pending retry timer.
  {
    const { created, controller } = createFakePopupHarness();
    t.after(() => controller.dispose());
    controller.sync(visibleView(1));
    created[0].webContents.emit('render-process-gone', {}, { reason: 'crashed' });
    controller.sync(hiddenView());
    t.mock.timers.tick(10_000);
    assert.equal(created.length, 1);
  }

  // recreateIfVisible cancels pending retry timer and recreates once.
  {
    const { created, controller } = createFakePopupHarness();
    t.after(() => controller.dispose());
    controller.sync(visibleView(1));
    created[0].webContents.emit('render-process-gone', {}, { reason: 'crashed' });
    controller.recreateIfVisible();
    assert.equal(created.length, 2);
    t.mock.timers.tick(10_000);
    assert.equal(created.length, 2, 'stale retry timer did not fire after recreateIfVisible');
  }

  // dispose cancels pending retry timer.
  {
    const { created, controller } = createFakePopupHarness();
    controller.sync(visibleView(1));
    created[0].webContents.emit('render-process-gone', {}, { reason: 'crashed' });
    controller.dispose();
    t.mock.timers.tick(10_000);
    assert.equal(created.length, 1);
  }
});

test('stale window render-process-gone is ignored after recreateIfVisible', (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  const { created, controller } = createFakePopupHarness();
  t.after(() => controller.dispose());
  controller.sync(visibleView(1));
  const stale = created[0];
  controller.recreateIfVisible();
  assert.equal(created.length, 2);
  const active = created[1];

  stale.webContents.emit('render-process-gone', {}, { reason: 'crashed' });
  assert.equal(active.destroyed, false);
  assert.equal(controller.getWindow(), active);
  t.mock.timers.tick(10_000);
  assert.equal(created.length, 2);
});
