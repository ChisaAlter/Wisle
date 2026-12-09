'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const path = require('node:path');
const { pathToFileURL } = require('node:url');
const { createApprovalPopupController } = require('./popup');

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
