'use strict';

const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const path = require('node:path');
const test = require('node:test');
const { pathToFileURL } = require('node:url');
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

function createPopupFixture({ initialWorkArea = { x: 0, y: 0, width: 1920, height: 1040 } } = {}) {
  let primaryWorkArea = { ...initialWorkArea };
  const fakeScreen = new EventEmitter();
  fakeScreen.getPrimaryDisplay = () => ({ workArea: primaryWorkArea });
  const fakePowerMonitor = new EventEmitter();
  const createdWindows = [];

  class FakeWebContents extends EventEmitter {
    constructor() {
      super();
      this.destroyed = false;
      this.invalidations = 0;
      this.sent = [];
      this.mainFrame = { url: '' };
    }
    isDestroyed() { return this.destroyed; }
    setWindowOpenHandler() {}
    setBackgroundThrottling() {}
    invalidate() { this.invalidations += 1; }
    send(channel, payload) { this.sent.push({ channel, payload }); }
  }

  class FakeBrowserWindow extends EventEmitter {
    constructor(options) {
      super();
      this.options = options;
      this.webContents = new FakeWebContents();
      this.destroyed = false;
      this.visible = false;
      this.boundsCalls = [];
      this.alwaysOnTopCalls = [];
      createdWindows.push(this);
    }
    isDestroyed() { return this.destroyed; }
    isVisible() { return this.visible; }
    setAlwaysOnTop(flag, level) { this.alwaysOnTopCalls.push({ flag, level }); }
    setVisibleOnAllWorkspaces() {}
    setBounds(bounds, animate) { this.boundsCalls.push({ bounds: { ...bounds }, animate }); }
    showInactive() { this.visible = true; }
    hide() { this.visible = false; }
    loadFile(file) {
      this.webContents.mainFrame.url = pathToFileURL(file).href;
      return Promise.resolve();
    }
    destroy() {
      if (this.destroyed) return;
      this.destroyed = true;
      this.visible = false;
      this.emit('closed');
    }
  }

  const controller = createApprovalPopupController({
    BrowserWindowImpl: /** @type {any} */ (FakeBrowserWindow),
    screenImpl: /** @type {any} */ (fakeScreen),
    powerMonitorImpl: /** @type {any} */ (fakePowerMonitor),
    markTransparent: () => {},
    htmlPath: path.join(__dirname, '..', '..', 'renderer', 'approval-popup.html'),
    platform: 'win32',
  });

  return {
    controller,
    fakeScreen,
    fakePowerMonitor,
    createdWindows,
    setPrimaryWorkArea(next) { primaryWorkArea = { ...next }; },
  };
}

test('createApprovalPopupController reacts to display-removed/display-added, forces setBounds even when coordinates match lastBounds, and detaches listeners on dispose', () => {
  const { controller, fakeScreen, fakePowerMonitor, createdWindows, setPrimaryWorkArea } = createPopupFixture();

  controller.sync(/** @type {any} */ ({ visible: true, items: [{ id: 'a1' }] }));
  assert.equal(createdWindows.length, 1);
  const win = createdWindows[0];

  // Guardrails: never sets parent and keeps alwaysOnTop
  assert.equal(win.options.parent, undefined);
  assert.deepEqual(win.alwaysOnTopCalls, [{ flag: true, level: 'floating' }]);

  // All 3 display events + powerMonitor listeners are attached
  assert.equal(fakeScreen.listenerCount('display-metrics-changed'), 1);
  assert.equal(fakeScreen.listenerCount('display-removed'), 1);
  assert.equal(fakeScreen.listenerCount('display-added'), 1);
  assert.equal(fakePowerMonitor.listenerCount('resume'), 1);
  assert.equal(fakePowerMonitor.listenerCount('unlock-screen'), 1);

  win.webContents.emit('did-finish-load');
  assert.equal(win.visible, true);
  assert.equal(win.boundsCalls.length, 1);
  const initialBounds = win.boundsCalls[0].bounds;

  // Same workArea on display-metrics-changed keeps normal short-circuit
  fakeScreen.emit('display-metrics-changed');
  assert.equal(win.boundsCalls.length, 1, 'display-metrics-changed with unchanged bounds should short-circuit');

  // display-removed with identical coordinates on the new primary display MUST bypass lastBounds and re-apply bounds
  const invalidationsBefore = win.webContents.invalidations;
  fakeScreen.emit('display-removed');
  assert.equal(win.boundsCalls.length, 2, 'display-removed must re-apply bounds even when coordinates match lastBounds');
  assert.deepEqual(win.boundsCalls[1].bounds, initialBounds);
  assert.equal(win.webContents.invalidations, invalidationsBefore + 1);

  // display-added with a new primary workArea re-anchors onto the new workArea
  setPrimaryWorkArea({ x: 0, y: 0, width: 1280, height: 720 });
  fakeScreen.emit('display-added');
  assert.equal(win.boundsCalls.length, 3);
  assert.notDeepEqual(win.boundsCalls[2].bounds, initialBounds);

  // Disposing detaches every screen and powerMonitor listener
  controller.dispose();
  assert.equal(fakeScreen.listenerCount('display-metrics-changed'), 0);
  assert.equal(fakeScreen.listenerCount('display-removed'), 0);
  assert.equal(fakeScreen.listenerCount('display-added'), 0);
  assert.equal(fakePowerMonitor.listenerCount('resume'), 0);
  assert.equal(fakePowerMonitor.listenerCount('unlock-screen'), 0);
});

function loadPopupWithStubs() {
  const electronPath = require.resolve('electron');
  const prevElectron = require.cache[electronPath];
  const chromePath = require.resolve('../chrome');
  const prevChrome = require.cache[chromePath];
  const popupPath = require.resolve('./popup');
  const prevPopup = require.cache[popupPath];

  const htmlPath = path.join(__dirname, '..', '..', 'renderer', 'approval-popup.html');
  const screenEmitter = new EventEmitter();
  const powerEmitter = new EventEmitter();
  screenEmitter.getPrimaryDisplay = () => ({ workArea: { x: 0, y: 0, width: 1440, height: 900 } });

  const windows = [];
  class FakeBrowserWindow extends EventEmitter {
    constructor(opts) {
      super();
      this.opts = opts;
      this.destroyed = false;
      this.visible = false;
      this.bounds = { x: opts.x, y: opts.y, width: opts.width, height: opts.height };
      this.sent = [];
      this.invalidateCalls = 0;
      this.throttling = [];
      this.webContents = new EventEmitter();
      this.webContents.mainFrame = { url: pathToFileURL(htmlPath).href };
      this.webContents.isDestroyed = () => this.destroyed;
      this.webContents.send = (ch, payload) => this.sent.push({ ch, payload });
      this.webContents.invalidate = () => { this.invalidateCalls += 1; };
      this.webContents.setBackgroundThrottling = (v) => { this.throttling.push(v); };
      this.webContents.setWindowOpenHandler = () => {};
      windows.push(this);
    }
    isDestroyed() { return this.destroyed; }
    isVisible() { return this.visible; }
    setBounds(b) { this.bounds = b; }
    setAlwaysOnTop() {}
    setVisibleOnAllWorkspaces() {}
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

  require.cache[electronPath] = {
    id: electronPath,
    filename: electronPath,
    loaded: true,
    exports: { BrowserWindow: FakeBrowserWindow, screen: screenEmitter, powerMonitor: powerEmitter },
  };
  require.cache[chromePath] = {
    id: chromePath,
    filename: chromePath,
    loaded: true,
    exports: { markWindowTransparent() {} },
  };
  delete require.cache[popupPath];
  const { createApprovalPopupController: createStubbedController, APPROVAL_POPUP_IPC: stubbedIpc } = require('./popup');
  return {
    createApprovalPopupController: createStubbedController,
    APPROVAL_POPUP_IPC: stubbedIpc,
    windows,
    screenEmitter,
    htmlPath,
    restore() {
      if (prevElectron) require.cache[electronPath] = prevElectron;
      else delete require.cache[electronPath];
      if (prevChrome) require.cache[chromePath] = prevChrome;
      else delete require.cache[chromePath];
      if (prevPopup) require.cache[popupPath] = prevPopup;
      else delete require.cache[popupPath];
    },
  };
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

test('popup stops IPC and invalidations when hidden, cancels idle timer on re-show, and destroys after idle timeout', async () => {
  const harness = loadPopupWithStubs();
  try {
    const controller = harness.createApprovalPopupController({
      BrowserWindowImpl: undefined,
      htmlPath: harness.htmlPath,
      idleDestroyMs: 35,
    });

    // Hidden state before ever shown stays completely unallocated.
    controller.sync({ visible: false, items: [] });
    assert.equal(harness.windows.length, 0);

    // Show creates window and delivers view on did-finish-load.
    controller.sync({ visible: true, items: [{ eventId: 'e1' }] });
    assert.equal(harness.windows.length, 1);
    const firstWin = harness.windows[0];
    firstWin.webContents.emit('did-finish-load');
    assert.equal(firstWin.visible, true);
    assert.equal(firstWin.sent.length, 1);

    // Hiding stops IPC pushes, stops invalidations, enables throttling, and starts idle destroy timer.
    const sentBeforeHide = firstWin.sent.length;
    const invBeforeHide = firstWin.invalidateCalls;
    controller.sync({ visible: false, items: [] });
    assert.equal(firstWin.visible, false);
    assert.equal(firstWin.throttling.at(-1), true);
    assert.equal(firstWin.sent.length, sentBeforeHide, 'must not push IPC while hidden');

    harness.screenEmitter.emit('display-metrics-changed');
    assert.equal(firstWin.invalidateCalls, invBeforeHide, 'must not invalidate hidden popup');

    // Re-showing before timeout cancels idle destroy and reuses existing window.
    await new Promise((r) => setTimeout(r, 10));
    controller.sync({ visible: true, items: [{ eventId: 'e2' }] });
    await new Promise((r) => setTimeout(r, 40));
    assert.equal(firstWin.destroyed, false, 're-showing must cancel idle destroy timer');
    assert.equal(firstWin.sent.at(-1).payload.items[0].eventId, 'e2');

    // Hiding past idleDestroyMs automatically destroys the hidden window.
    controller.sync({ visible: false, items: [] });
    await new Promise((r) => setTimeout(r, 60));
    assert.equal(firstWin.destroyed, true, 'idle hidden popup must be destroyed');
    assert.equal(controller.getWindow(), null);

    // Next approval seamlessly recreates window and delivers fresh state.
    controller.sync({ visible: true, items: [{ eventId: 'e3' }] });
    assert.equal(harness.windows.length, 2);
    const secondWin = harness.windows[1];
    secondWin.webContents.emit('did-finish-load');
    assert.equal(secondWin.visible, true);
    assert.equal(secondWin.sent.at(-1).payload.items[0].eventId, 'e3');

    controller.dispose();
    assert.equal(secondWin.destroyed, true);
  } finally {
    harness.restore();
  }
});
