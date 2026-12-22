'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { registerPlatformIpc } = require('./platform-ipc');
const { DesktopPlatformView, PLATFORM_IPC } = require('./platform-view');

test('platform refresh respects close and the latest host-scaled rectangle', async () => {
  const handlers = new Map();
  const mainFrame = { url: 'http://127.0.0.1:3080/' };
  const sender = { mainFrame, getZoomFactor: () => 1.25 };
  const event = { sender, senderFrame: mainFrame };
  const opened = [];
  const refresh = Promise.withResolvers();
  registerPlatformIpc({
    ipcMain: { handle: (name, fn) => handlers.set(name, fn), on() {} },
    platformView: { open: (_, page, bounds) => opened.push({ page, bounds }), close() {} },
    getHarnessView: () => ({ webContents: sender }), getHarnessOrigin: () => mainFrame.url,
    getMainWindow: () => ({}), nativeTheme: {}, refreshSession: () => refresh.promise,
  });
  const bounds = { x: 10, y: 8, width: 26, height: 40 };
  const first = handlers.get(PLATFORM_IPC.open)(event, 'usage', bounds);
  await handlers.get(PLATFORM_IPC.close)(event);
  const second = handlers.get(PLATFORM_IPC.open)(event, 'top-up', bounds);
  await handlers.get(PLATFORM_IPC.bounds)(event, { ...bounds, y: 16 });
  refresh.resolve();
  await Promise.all([first, second]);
  assert.deepEqual(opened, [{ page: 'top-up', bounds: { x: 13, y: 20, width: 32, height: 50 } }]);
});

test('registerPlatformIpc rejects null harnessView, empty/mismatched origins, and subframe native-theme requests', async () => {
  const handlers = new Map();
  const ipcMain = {
    handle(channel, fn) { handlers.set(`invoke:${channel}`, fn); },
    on(channel, fn) { handlers.set(`on:${channel}`, fn); },
  };
  let currentView = null;
  let currentOrigin = '';
  const nativeTheme = { themeSource: 'system' };
  const mainFrame = { url: 'http://127.0.0.1:3080/chat' };
  const subFrame = { url: 'http://127.0.0.1:3080/embed' };
  const webContents = { mainFrame, isDestroyed: () => false };
  const mainWindow = { id: 1 };
  let opened = 0;

  registerPlatformIpc({
    ipcMain,
    platformView: {
      bootstrap: () => ({}),
      open: () => { opened += 1; return { ok: true }; },
      setBounds: () => {},
      close: () => {},
    },
    refreshSession: () => {},
    getHarnessView: () => currentView,
    getHarnessOrigin: () => currentOrigin,
    getMainWindow: () => mainWindow,
    nativeTheme,
  });

  const openHandler = handlers.get(`invoke:${PLATFORM_IPC.open}`);
  const themeHandler = handlers.get('on:shell:native-theme');

  const bounds = { x: 0, y: 0, width: 400, height: 300 };

  // Null getHarnessView() must reject cleanly without TypeError.
  await assert.rejects(() => openHandler({ sender: webContents, senderFrame: mainFrame }, 'usage', bounds), /rejected sender/);
  themeHandler({ sender: webContents, senderFrame: mainFrame }, 'dark');
  assert.equal(nativeTheme.themeSource, 'system');

  // Empty origin and port-prefix collision (:30801 vs :3080) must be rejected.
  currentView = { webContents };
  await assert.rejects(() => openHandler({ sender: webContents, senderFrame: mainFrame }, 'usage', bounds), /rejected sender/);
  themeHandler({ sender: webContents, senderFrame: mainFrame }, 'dark');
  assert.equal(nativeTheme.themeSource, 'system');

  currentOrigin = 'http://127.0.0.1:30801';
  await assert.rejects(() => openHandler({ sender: webContents, senderFrame: mainFrame }, 'usage', bounds), /rejected sender/);
  themeHandler({ sender: webContents, senderFrame: mainFrame }, 'dark');
  assert.equal(nativeTheme.themeSource, 'system');

  // Subframe must be ignored for shell:native-theme even on matching origin.
  currentOrigin = 'http://127.0.0.1:3080';
  themeHandler({ sender: webContents, senderFrame: subFrame }, 'dark');
  assert.equal(nativeTheme.themeSource, 'system');

  // Authorized mainFrame with exact origin succeeds.
  await openHandler({ sender: webContents, senderFrame: mainFrame }, 'usage', bounds);
  assert.equal(opened, 1);
  themeHandler({ sender: webContents, senderFrame: mainFrame }, 'dark');
  assert.equal(nativeTheme.themeSource, 'dark');
});

test('dsh-platform:bootstrap returns credentials only to the active Platform mainFrame and falls back to null on invalid senders', () => {
  const handlers = new Map();
  const ipcMain = {
    handle(channel, fn) { handlers.set(`invoke:${channel}`, fn); },
    on(channel, fn) { handlers.set(`on:${channel}`, fn); },
  };
  const platformView = new DesktopPlatformView(
    'platform-preload.js',
    () => 'zh_CN',
    'win32',
    () => ({ version: '0.3.17', locale: 'zh_CN', timezoneOffsetSeconds: 28800 }),
  );
  const platformMainFrame = { url: 'https://platform.deepseek.com/usage?dist=1' };
  const platformWc = { mainFrame: platformMainFrame, isDestroyed: () => false };
  platformView.account = { origin: 'https://platform.deepseek.com', token: 'secret-token' };
  platformView.view = { webContents: platformWc };

  registerPlatformIpc({
    ipcMain,
    platformView,
    refreshSession: () => {},
    getHarnessView: () => null,
    getHarnessOrigin: () => '',
    getMainWindow: () => null,
    nativeTheme: { themeSource: 'system' },
  });

  const bootstrapHandler = handlers.get(`on:${PLATFORM_IPC.bootstrap}`);
  assert.ok(bootstrapHandler);

  // Authorized Platform mainFrame with matching origin receives bootstrap payload.
  const okEvent = { sender: platformWc, senderFrame: platformMainFrame, returnValue: undefined };
  bootstrapHandler(okEvent);
  assert.deepEqual(okEvent.returnValue, {
    origin: 'https://platform.deepseek.com',
    token: 'secret-token',
    locale: 'zh_CN',
  });

  // Null senderFrame, undefined senderFrame, subframe, wrong webContents, and mismatched origin all fall back to null.
  const otherFrame = { url: 'https://platform.deepseek.com/usage' };
  const otherWc = { mainFrame: otherFrame, isDestroyed: () => false };
  const wrongOriginFrame = { url: 'https://attacker.example/usage' };
  for (const badEvent of [
    { sender: platformWc, senderFrame: null, returnValue: 'sentinel' },
    { sender: platformWc, senderFrame: undefined, returnValue: 'sentinel' },
    { sender: platformWc, senderFrame: { url: 'https://platform.deepseek.com/embed' }, returnValue: 'sentinel' },
    { sender: otherWc, senderFrame: otherFrame, returnValue: 'sentinel' },
    { sender: platformWc, senderFrame: wrongOriginFrame, returnValue: 'sentinel' },
  ]) {
    bootstrapHandler(badEvent);
    assert.equal(badEvent.returnValue, null);
  }

  // Mismatched origin on the mainFrame itself also falls back to null.
  platformMainFrame.url = 'https://attacker.example/usage';
  const navigatedEvent = { sender: platformWc, senderFrame: platformMainFrame, returnValue: 'sentinel' };
  bootstrapHandler(navigatedEvent);
  assert.equal(navigatedEvent.returnValue, null);
  platformMainFrame.url = 'https://platform.deepseek.com/usage';

  // Missing account or missing view falls back to null.
  platformView.account = null;
  const noAccountEvent = { sender: platformWc, senderFrame: platformMainFrame, returnValue: 'sentinel' };
  bootstrapHandler(noAccountEvent);
  assert.equal(noAccountEvent.returnValue, null);

  platformView.account = { origin: 'https://platform.deepseek.com', token: 'secret-token' };
  platformView.view = undefined;
  const noViewEvent = { sender: platformWc, senderFrame: platformMainFrame, returnValue: 'sentinel' };
  bootstrapHandler(noViewEvent);
  assert.equal(noViewEvent.returnValue, null);
});

test('DesktopPlatformView thoroughly tears down webContents listeners, tolerates destroyed owner, and clears storageCleanup', async () => {
  const { EventEmitter } = require('node:events');
  const electronPath = require.resolve('electron');
  const prevElectron = require.cache[electronPath];
  const viewPath = require.resolve('./platform-view');
  const prevView = require.cache[viewPath];
  const sessions = new Map();
  const createdViews = [];

  class FakeWebContents extends EventEmitter {
    constructor(session) {
      super();
      this.session = session;
      this.mainFrame = { url: 'https://platform.example.com/usage' };
      this.destroyed = false;
      this.destroyCalls = 0;
      this.closeCalls = 0;
      this.windowOpenHandler = null;
    }
    isDestroyed() { return this.destroyed; }
    setWindowOpenHandler(fn) { this.windowOpenHandler = fn; }
    loadURL() { return Promise.resolve(); }
    close() { this.closeCalls += 1; }
    destroy() {
      this.destroyCalls += 1;
      this.destroyed = true;
      this.emit('destroyed');
    }
  }

  class FakeWebContentsView {
    constructor({ webPreferences }) {
      this.webContents = new FakeWebContents(webPreferences.session);
      createdViews.push(this);
    }
    setVisible() {}
    setBounds() {}
  }

  const makeSession = () => ({
    webRequest: { onBeforeSendHeaders() {}, onCompleted() {}, onErrorOccurred() {} },
    setPermissionRequestHandler() {},
    setPermissionCheckHandler() {},
    isPersistent: () => false,
    flushStorageData() {},
    closeAllConnections: async () => {},
    clearStorageData: async () => {},
    clearCache: async () => {},
    clearAuthCache: async () => {},
  });

  require.cache[electronPath] = {
    id: electronPath,
    filename: electronPath,
    loaded: true,
    exports: {
      WebContentsView: FakeWebContentsView,
      session: {
        fromPartition(name) {
          if (!sessions.has(name)) sessions.set(name, makeSession());
          return sessions.get(name);
        },
      },
    },
  };
  delete require.cache[viewPath];
  try {
    const { DesktopPlatformView } = require('./platform-view');
    const pv = new DesktopPlatformView('preload.js', () => 'zh_CN', 'win32', () => ({ version: '1.0.0', locale: 'zh-CN', timezoneOffsetSeconds: 0 }));
    pv.setSession({ origin: 'https://platform.example.com', token: 't', userId: null });

    const removedViews = [];
    const owner = new EventEmitter();
    owner.isDestroyed = () => false;
    owner.contentView = { addChildView() {}, removeChildView(v) { removedViews.push(v); } };

    const ownerContents = new EventEmitter();
    ownerContents.isDestroyed = () => false;

    await pv.open(owner, 'usage', { x: 0, y: 0, width: 100, height: 100 }, { ownerContents });
    assert.equal(sessions.has('dsh-platform-anonymous'), true);
    assert.equal(ownerContents.listenerCount('did-start-navigation'), 1);

    const view = createdViews[0];
    assert.equal(view.webContents.listenerCount('will-navigate'), 1);

    // Simulate owner + ownerContents already destroyed before close() is called.
    owner.isDestroyed = () => true;
    ownerContents.isDestroyed = () => true;
    ownerContents.removeListener = () => { throw new Error('Object has been destroyed'); };

    await pv.dispose();
    assert.equal(view.webContents.closeCalls, 1);
    assert.equal(view.webContents.destroyCalls, 1, 'stalled close() must fall back to destroy()');
    assert.equal(view.webContents.listenerCount('will-navigate'), 0);
    assert.equal(view.webContents.listenerCount('will-redirect'), 0);
    assert.equal(view.webContents.listenerCount('render-process-gone'), 0);
    assert.equal(pv.storageCleanup.size, 0, 'settled storageCleanup entries must be evicted');
  } finally {
    if (prevElectron) require.cache[electronPath] = prevElectron;
    else delete require.cache[electronPath];
    if (prevView) require.cache[viewPath] = prevView;
    else delete require.cache[viewPath];
  }
});
