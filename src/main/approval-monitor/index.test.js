'use strict';

const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const path = require('node:path');
const test = require('node:test');
const { pathToFileURL } = require('node:url');

function withElectronStub(fn) {
  const electronPath = require.resolve('electron');
  const previous = require.cache[electronPath];
  const handlers = new Map();
  require.cache[electronPath] = {
    id: electronPath,
    filename: electronPath,
    loaded: true,
    exports: {
      ipcMain: {
        handle(ch, cb) { handlers.set(`invoke:${ch}`, cb); },
        on(ch, cb) { handlers.set(`send:${ch}`, cb); },
        removeHandler() {},
      },
      BrowserWindow: class {},
      screen: {
        getPrimaryDisplay: () => ({ workArea: { x: 0, y: 0, width: 1920, height: 1080 } }),
        on() {},
        removeListener() {},
      },
      powerMonitor: {
        on() {},
        removeListener() {},
      },
      app: { getPath: () => '.', isPackaged: false, setBadgeCount() {} },
      nativeImage: { createFromBuffer: () => ({}) },
    },
  };
  const indexPath = require.resolve('./index');
  const popupPath = require.resolve('./popup');
  const prevIndex = require.cache[indexPath];
  const prevPopup = require.cache[popupPath];
  delete require.cache[indexPath];
  delete require.cache[popupPath];
  try {
    return fn(handlers);
  } finally {
    if (previous) require.cache[electronPath] = previous;
    else delete require.cache[electronPath];
    if (prevIndex) require.cache[indexPath] = prevIndex;
    else delete require.cache[indexPath];
    if (prevPopup) require.cache[popupPath] = prevPopup;
    else delete require.cache[popupPath];
  }
}

test('registerApprovalPopupIpc enforces authorization and executes all 5 channels', async () => {
  await withElectronStub(async () => {
    const { registerApprovalPopupIpc } = require('./index');
    const { APPROVAL_POPUP_IPC } = require('./popup');

    const handlers = new Map();
    const fakeIpc = {
      handle(ch, cb) { handlers.set(`invoke:${ch}`, cb); },
      on(ch, cb) { handlers.set(`send:${ch}`, cb); },
    };

    const calls = {
      getState: 0,
      decide: [],
      select: [],
      openSession: [],
      dismiss: 0,
    };
    const authorizedEvent = { sender: { id: 'popup' }, senderFrame: { url: 'file:///popup' } };
    const unauthorizedEvent = { sender: { id: 'other' }, senderFrame: { url: 'https://evil.example/' } };
    const stateSnapshot = { visible: true, items: [{ eventId: 'ev-1' }] };

    registerApprovalPopupIpc({
      ipcMain: fakeIpc,
      authorize: (event) => event === authorizedEvent,
      getState: () => { calls.getState += 1; return /** @type {any} */ (stateSnapshot); },
      decide: async (payload) => { calls.decide.push(payload); return { ok: true }; },
      select: (payload) => { calls.select.push(payload); },
      openSession: async (payload) => { calls.openSession.push(payload); return { ok: true }; },
      dismiss: () => { calls.dismiss += 1; },
    });

    const stateHandler = handlers.get(`invoke:${APPROVAL_POPUP_IPC.state}`);
    const decideHandler = handlers.get(`invoke:${APPROVAL_POPUP_IPC.decide}`);
    const selectHandler = handlers.get(`send:${APPROVAL_POPUP_IPC.select}`);
    const openSessionHandler = handlers.get(`invoke:${APPROVAL_POPUP_IPC.openSession}`);
    const dismissHandler = handlers.get(`send:${APPROVAL_POPUP_IPC.dismiss}`);

    assert.ok(stateHandler && decideHandler && selectHandler && openSessionHandler && dismissHandler);

    // Authorized execution across all 5 channels.
    assert.deepEqual(stateHandler(authorizedEvent), stateSnapshot);
    assert.deepEqual(
      await decideHandler(authorizedEvent, { eventId: 'ev-1', action: 'allow-once' }),
      { ok: true },
    );
    selectHandler(authorizedEvent, { eventId: 'ev-1' });
    assert.deepEqual(
      await openSessionHandler(authorizedEvent, { sessionId: 'sess-1' }),
      { ok: true },
    );
    dismissHandler(authorizedEvent);

    assert.equal(calls.getState, 1);
    assert.deepEqual(calls.decide, [{ eventId: 'ev-1', action: 'allow-once' }]);
    assert.deepEqual(calls.select, [{ eventId: 'ev-1' }]);
    assert.deepEqual(calls.openSession, [{ sessionId: 'sess-1' }]);
    assert.equal(calls.dismiss, 1);

    // Fail-closed rejection across all 5 channels.
    assert.throws(
      () => stateHandler(unauthorizedEvent),
      (err) => err.code === 'ERR_DSH_IPC_SENDER',
    );
    await assert.rejects(
      () => decideHandler(unauthorizedEvent, { eventId: 'ev-2', action: 'reject' }),
      (err) => err.code === 'ERR_DSH_IPC_SENDER',
    );
    await assert.rejects(
      () => openSessionHandler(unauthorizedEvent, { sessionId: 'sess-2' }),
      (err) => err.code === 'ERR_DSH_IPC_SENDER',
    );
    // Send channels drop unauthorized messages silently without invoking callbacks.
    assert.doesNotThrow(() => selectHandler(unauthorizedEvent, { eventId: 'ev-2' }));
    assert.doesNotThrow(() => dismissHandler(unauthorizedEvent));

    assert.equal(calls.getState, 1);
    assert.equal(calls.decide.length, 1);
    assert.equal(calls.select.length, 1);
    assert.equal(calls.openSession.length, 1);
    assert.equal(calls.dismiss, 1);
  });
});

test('approval popup ownsEvent rejects null/undefined senderFrame, subframes, wrong/destroyed webContents, and foreign URLs', async () => {
  await withElectronStub(async () => {
    const { registerApprovalPopupIpc } = require('./index');
    const { APPROVAL_POPUP_IPC, createApprovalPopupController } = require('./popup');

    const htmlPath = path.join(__dirname, '..', '..', 'renderer', 'approval-popup.html');
    const htmlUrl = pathToFileURL(htmlPath).href;

    /** @type {any} */
    let createdWin = null;
    class FakePopupWindow extends EventEmitter {
      constructor() {
        super();
        this.destroyed = false;
        this.visible = false;
        this.webContents = Object.assign(new EventEmitter(), {
          mainFrame: { url: htmlUrl },
          destroyed: false,
          isDestroyed() { return this.destroyed; },
          getURL: () => htmlUrl,
          send() {},
          setWindowOpenHandler() {},
          setBackgroundThrottling() {},
        });
        createdWin = this;
      }
      isDestroyed() { return this.destroyed; }
      isVisible() { return this.visible; }
      setBounds() {}
      setVisibleOnAllWorkspaces() {}
      setAlwaysOnTop() {}
      showInactive() { this.visible = true; }
      hide() { this.visible = false; }
      loadFile() { return Promise.resolve(); }
      destroy() { this.destroyed = true; }
    }

    const popup = createApprovalPopupController({
      BrowserWindowImpl: /** @type {any} */ (FakePopupWindow),
      screenImpl: /** @type {any} */ ({
        getPrimaryDisplay: () => ({ workArea: { x: 0, y: 0, width: 1920, height: 1080 } }),
        on() {},
        removeListener() {},
      }),
      powerMonitorImpl: /** @type {any} */ ({ on() {}, removeListener() {} }),
      markTransparent: () => {},
      htmlPath,
    });

    const handlers = new Map();
    const fakeIpc = {
      handle(ch, cb) { handlers.set(`invoke:${ch}`, cb); },
      on(ch, cb) { handlers.set(`send:${ch}`, cb); },
    };
    registerApprovalPopupIpc({
      ipcMain: fakeIpc,
      authorize: (event) => popup.ownsEvent(event),
      getState: () => /** @type {any} */ ({ visible: true }),
      decide: async () => ({ ok: true }),
      select: () => {},
      openSession: async () => ({ ok: true }),
      dismiss: () => {},
    });

    const stateHandler = handlers.get(`invoke:${APPROVAL_POPUP_IPC.state}`);

    // Before window creation, ownsEvent fails closed.
    assert.throws(
      () => stateHandler({ sender: {}, senderFrame: { url: htmlUrl } }),
      (err) => err.code === 'ERR_DSH_IPC_SENDER',
    );

    // Sync visible view to create the popup window.
    popup.sync(/** @type {any} */ ({ visible: true, items: [{ eventId: 'ev-1' }] }));
    assert.ok(createdWin);
    const wc = createdWin.webContents;

    // Authorized mainFrame with packaged approval-popup.html succeeds.
    assert.deepEqual(stateHandler({ sender: wc, senderFrame: wc.mainFrame }), { visible: true });

    // Null or undefined senderFrame must be rejected even though sender.getURL() returns htmlUrl.
    assert.throws(
      () => stateHandler({ sender: wc, senderFrame: null }),
      (err) => err.code === 'ERR_DSH_IPC_SENDER',
    );
    assert.throws(
      () => stateHandler({ sender: wc, senderFrame: undefined }),
      (err) => err.code === 'ERR_DSH_IPC_SENDER',
    );

    // Subframe with matching URL must be rejected.
    assert.throws(
      () => stateHandler({ sender: wc, senderFrame: { url: htmlUrl } }),
      (err) => err.code === 'ERR_DSH_IPC_SENDER',
    );

    // Wrong webContents must be rejected.
    const otherFrame = { url: htmlUrl };
    assert.throws(
      () => stateHandler({ sender: { mainFrame: otherFrame, isDestroyed: () => false }, senderFrame: otherFrame }),
      (err) => err.code === 'ERR_DSH_IPC_SENDER',
    );

    // Foreign URL must be rejected.
    wc.mainFrame.url = 'https://attacker.example/approval-popup.html';
    assert.throws(
      () => stateHandler({ sender: wc, senderFrame: wc.mainFrame }),
      (err) => err.code === 'ERR_DSH_IPC_SENDER',
    );
    wc.mainFrame.url = htmlUrl;

    // Destroyed webContents must be rejected.
    wc.destroyed = true;
    assert.throws(
      () => stateHandler({ sender: wc, senderFrame: wc.mainFrame }),
      (err) => err.code === 'ERR_DSH_IPC_SENDER',
    );
    wc.destroyed = false;

    popup.dispose();
  });
});
