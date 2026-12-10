'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const path = require('node:path');
const { pathToFileURL } = require('node:url');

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
  const { createApprovalPopupController, APPROVAL_POPUP_IPC } = require('./popup');
  return {
    createApprovalPopupController,
    APPROVAL_POPUP_IPC,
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
