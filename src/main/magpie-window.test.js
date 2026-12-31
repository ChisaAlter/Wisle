'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const Module = require('node:module');
const path = require('node:path');
const { pathToFileURL } = require('node:url');

function loadWithMocks(t, { openExternalCalls = [] } = {}) {
  const originalLoad = Module._load;
  const createdWindows = [];
  const createdViews = [];
  const partitions = new Map();
  const fakeScreen = new EventEmitter();
  let displays = [{ workArea: { x: 0, y: 0, width: 1920, height: 1040 } }];
  fakeScreen.getAllDisplays = () => displays;
  fakeScreen.getPrimaryDisplay = () => displays[0];
  fakeScreen.getDisplayMatching = () => displays[0];

  class FakeWebContents extends EventEmitter {
    constructor(url = '') {
      super();
      this.mainFrame = { url };
      this.loadedUrls = [];
      this.loadedFiles = [];
      this.sent = [];
      this.openHandler = null;
      this.destroyed = false;
      this.ipc = new EventEmitter();
      this.ipcHandlers = new Map();
      this.ipc.handle = (channel, fn) => {
        this.ipcHandlers.set(channel, fn);
      };
    }
    isDestroyed() { return this.destroyed; }
    getURL() { return this.loadedUrls.at(-1) || this.mainFrame.url; }
    setWindowOpenHandler(fn) { this.openHandler = fn; }
    loadURL(url) { this.loadedUrls.push(url); return Promise.resolve(); }
    loadFile(file) { this.loadedFiles.push(file); this.mainFrame.url = pathToFileURL(file).href; return Promise.resolve(); }
    send(channel, payload) { this.sent.push([channel, payload]); }
    reload() { this.loadedUrls.push(`reloaded:${this.getURL()}`); }
    close() { this.destroyed = true; }
  }

  class FakeBrowserWindow extends EventEmitter {
    constructor(options) {
      super();
      this.options = options;
      this.webContents = new FakeWebContents();
      this.minimizable = true;
      this.maximizable = true;
      this.maximized = false;
      this.minimized = false;
      this.fullscreen = false;
      this.destroyed = false;
      this.shown = false;
      this.focused = false;
      this.transparentMarked = false;
      this.lifecycleCalls = [];
      this.bounds = { x: 100, y: 100, width: 1120, height: 780 };
      this.boundsCalls = [];
      this.contentSize = [1120, 780];
      this.children = [];
      this.contentView = {
        addChildView: (view) => this.children.push(view),
        removeChildView: (view) => {
          const i = this.children.indexOf(view);
          if (i >= 0) this.children.splice(i, 1);
        },
      };
      createdWindows.push(this);
    }
    getContentSize() { return this.contentSize; }
    getBounds() { return { ...this.bounds }; }
    setBounds(next) { this.bounds = { ...next }; this.boundsCalls.push({ ...next }); }
    isDestroyed() { return this.destroyed; }
    isMinimized() { return this.minimized; }
    isMaximized() { return this.maximized; }
    isFullScreen() { return this.fullscreen; }
    loadFile(file) { return this.webContents.loadFile(file); }
    restore() { this.minimized = false; this.lifecycleCalls.push('restore'); }
    show() { this.shown = true; this.lifecycleCalls.push('show'); }
    showInactive() { this.shown = true; this.lifecycleCalls.push('showInactive'); }
    focus() { this.focused = true; this.lifecycleCalls.push('focus'); }
    close() { this.destroyed = true; this.emit('closed'); }
    destroy() { this.destroyed = true; this.emit('closed'); }
    minimize() {}
    maximize() {}
    unmaximize() {}
  }

  class FakeWebContentsView {
    constructor(options) {
      this.options = options;
      this.webContents = new FakeWebContents();
      this.bounds = null;
      this.boundsHistory = [];
      this.borderRadius = null;
      createdViews.push(this);
    }
    setBounds(b) { this.bounds = b; this.boundsHistory.push({ ...b }); }
    setBorderRadius(r) { this.borderRadius = r; }
  }

  const electronMock = {
    BrowserWindow: FakeBrowserWindow,
    WebContentsView: FakeWebContentsView,
    screen: fakeScreen,
    session: {
      fromPartition(name) {
        if (!partitions.has(name)) {
          partitions.set(name, {
            requestHandler: null,
            checkHandler: null,
            setPermissionRequestHandler(fn) { this.requestHandler = fn; },
            setPermissionCheckHandler(fn) { this.checkHandler = fn; },
          });
        }
        return partitions.get(name);
      },
    },
  };

  const openExternalMock = {
    openExternalHttp: async (url) => { openExternalCalls.push(url); return true; },
  };
  const chromeMock = {
    windowChrome: (opts) => opts,
    shellWindowChrome: (opts) => ({ ...opts, transparent: true, thickFrame: true, roundedCorners: false, backgroundColor: '#00000000' }),
    markWindowTransparent: (win) => { win.transparentMarked = true; },
    currentTheme: () => ({ scheme: 'dark' }),
  };
  let mockMaximized = false;
  const mockWindowIcon = { __kind: 'mock-icon-image' };
  const windowMock = {
    iconImage: () => mockWindowIcon,
  };
  const nativeMotionMock = {
    enableNativeWindowMotion: () => {},
    isNativeWindowMaximized: () => mockMaximized,
    minimizeNativeWindow: () => true,
    toggleNativeWindowMaximize: () => true,
  };

  const windowPath = require.resolve('./magpie-window');
  delete require.cache[windowPath];
  Module._load = function patchedLoad(request, parent, isMain) {
    if (request === 'electron') return electronMock;
    if (request === './open-external') return openExternalMock;
    if (request === './chrome') return chromeMock;
    if (request === './window') return windowMock;
    if (request === './native-window-motion') return nativeMotionMock;
    return originalLoad.call(this, request, parent, isMain);
  };
  t.after(() => {
    Module._load = originalLoad;
    delete require.cache[windowPath];
  });

  const mod = require('./magpie-window');
  return {
    mod,
    mockWindowIcon,
    createdWindows,
    createdViews,
    partitions,
    fakeScreen,
    setDisplays: (next) => { displays = next; },
    setMockMaximized: (v) => { mockMaximized = v; },
  };
}

test('buildMagpieTargetUrl enforces loopback URL and injects initial theme without losing token', () => {
  const winMod = require('./magpie-window');
  assert.throws(() => winMod.buildMagpieTargetUrl('https://evil.example.com/?k=1', { scheme: 'dark' }), /只能打开本机管理界面/);
  assert.equal(
    winMod.buildMagpieTargetUrl('http://127.0.0.1:3430/?k=secret', { scheme: 'dark' }),
    'http://127.0.0.1:3430/?k=secret&theme=dark',
  );
  assert.equal(
    winMod.buildMagpieTargetUrl('http://[::1]:3430/?k=secret', { scheme: 'light' }),
    'http://[::1]:3430/?k=secret&theme=light',
  );
});

test('openMagpieWindow mounts zero-injection sandboxed WebContentsView and guards shell/external navigation', (t) => {
  const openExternalCalls = [];
  const { mod, mockWindowIcon, createdWindows, createdViews, partitions } = loadWithMocks(t, { openExternalCalls });

  mod.openMagpieWindow({
    url: 'http://127.0.0.1:3430/?k=abc',
    ownership: 'managed',
    version: '0.1.4708',
    theme: { scheme: 'dark' },
  });

  assert.equal(createdWindows.length, 1);
  assert.equal(createdViews.length, 1);
  const win = createdWindows[0];
  const view = createdViews[0];
  assert.equal(win.options.icon, mockWindowIcon, 'Magpie window must use iconImage() rather than hardcoded icon.ico');

  // Outer shell loads preload + magpie-shell.html, denies popups and remote navigation
  assert.equal(path.basename(win.options.webPreferences.preload), 'magpie-shell.js');
  assert.equal(win.options.webPreferences.sandbox, true);
  assert.equal(win.options.webPreferences.nodeIntegration, false);
  assert.equal(win.options.webPreferences.contextIsolation, true);
  assert.equal(win.webContents.openHandler({ url: 'https://example.com' }).action, 'deny');

  let navPrevented = false;
  win.webContents.emit('will-navigate', { preventDefault() { navPrevented = true; } }, 'https://evil.test/');
  assert.equal(navPrevented, true);

  // Embedded view has NO preload and strict persist:magpie permission denials
  assert.equal(view.options.webPreferences.preload, undefined);
  assert.equal(view.options.webPreferences.sandbox, true);
  assert.equal(view.options.webPreferences.partition, 'persist:magpie');
  assert.equal(win.options.transparent, true);
  assert.equal(win.options.backgroundColor, '#00000000');
  assert.equal(win.transparentMarked, true);
  if (process.platform === 'darwin') {
    assert.deepEqual(view.bounds, { x: 0, y: mod.TOPBAR_HEIGHT, width: 1120, height: 780 - mod.TOPBAR_HEIGHT });
  } else {
    assert.deepEqual(view.bounds, { x: 1, y: mod.TOPBAR_HEIGHT, width: 1118, height: 780 - mod.TOPBAR_HEIGHT - 1 });
  }
  assert.equal(view.borderRadius, 0);
  assert.deepEqual(view.webContents.loadedUrls, ['http://127.0.0.1:3430/?k=abc&theme=dark']);

  const part = partitions.get('persist:magpie');
  let granted = true;
  part.requestHandler(null, 'notifications', (val) => { granted = val; });
  assert.equal(granted, false);
  assert.equal(part.checkHandler(), false);

  // External HTTP links inside Magpie UI (OAuth / release links) are handed off to openExternalHttp
  const openRes = view.webContents.openHandler({ url: 'https://github.com/yetone/magpie/releases/tag/v0.1.4709' });
  assert.equal(openRes.action, 'deny');
  assert.deepEqual(openExternalCalls, ['https://github.com/yetone/magpie/releases/tag/v0.1.4709']);

  let viewNavPrevented = false;
  view.webContents.emit('will-navigate', { preventDefault() { viewNavPrevented = true; } }, 'https://oauth.example.com/auth');
  assert.equal(viewNavPrevented, true);
  assert.equal(openExternalCalls.length, 2);

  // Shell IPC rejects non-file sender frames and returns active meta when owned
  const foreignEvent = { sender: win.webContents, senderFrame: { url: 'http://127.0.0.1:3430/' } };
  const ownedEvent = { sender: win.webContents, senderFrame: win.webContents.mainFrame };
  const handler = win.webContents.ipcHandlers.get('magpie:shell-meta');
  assert.throws(() => handler(foreignEvent), /Unauthorized Magpie shell sender/);
  const meta = handler(ownedEvent);
  assert.equal(meta.version, '0.1.4708');
  assert.equal(meta.ownership, 'managed');

  // Reusing window with a different ?k= on the same origin remounts the view
  mod.openMagpieWindow({
    url: 'http://127.0.0.1:3430/?k=rotated',
    ownership: 'managed',
    version: '0.1.4708',
    theme: { scheme: 'dark' },
  });
  assert.equal(createdWindows.length, 1);
  assert.equal(createdViews.length, 2);
  assert.deepEqual(createdViews[1].webContents.loadedUrls, ['http://127.0.0.1:3430/?k=rotated&theme=dark']);

  // Other file:// pages are blocked by attachShellIpc's isPackagedRendererFileUrl guard
  const otherFileUrl = pathToFileURL(path.join(__dirname, '..', 'renderer', 'boot.html')).href;
  let otherFileBlocked = false;
  win.webContents.emit('will-navigate', { preventDefault() { otherFileBlocked = true; } }, otherFileUrl);
  assert.equal(otherFileBlocked, true);
  let redirectBlocked = false;
  win.webContents.emit('will-redirect', { preventDefault() { redirectBlocked = true; } }, otherFileUrl);
  assert.equal(redirectBlocked, true);
  assert.throws(() => handler({ sender: win.webContents, senderFrame: { url: otherFileUrl } }), /Unauthorized/);

  // Window state transitions sync fullscreen/maximized and zero out inset + radius
  const activeView = createdViews[1];
  win.fullscreen = true;
  win.emit('enter-full-screen');
  assert.equal(activeView.borderRadius, 0);
  assert.deepEqual(activeView.bounds, { x: 0, y: mod.TOPBAR_HEIGHT, width: 1120, height: 780 - mod.TOPBAR_HEIGHT });
  assert.equal(win.webContents.sent.at(-1)[0], 'magpie:window-state');
  assert.equal(win.webContents.sent.at(-1)[1].fullscreen, true);

  win.fullscreen = false;
  win.emit('leave-full-screen');
  if (process.platform !== 'darwin') {
    assert.equal(activeView.borderRadius, 0);
    assert.deepEqual(activeView.bounds, { x: 1, y: mod.TOPBAR_HEIGHT, width: 1118, height: 780 - mod.TOPBAR_HEIGHT - 1 });
  }
  assert.equal(win.webContents.sent.at(-1)[1].fullscreen, false);

  // Cross-origin redirect prevents navigation WITHOUT opening external browser
  let redirectViewBlocked = false;
  const openCountBeforeRedirect = openExternalCalls.length;
  activeView.webContents.emit('will-redirect', { preventDefault() { redirectViewBlocked = true; } }, 'https://evil.example.com/redir');
  assert.equal(redirectViewBlocked, true);
  assert.equal(openExternalCalls.length, openCountBeforeRedirect);

  // Subframe navigation blocks cross-origin while allowing same-origin and about:blank
  let badFramePrevented = false;
  activeView.webContents.emit('will-frame-navigate', { url: 'https://evil.example.com/frame', isMainFrame: false, preventDefault() { badFramePrevented = true; } });
  assert.equal(badFramePrevented, true);
  let blankFramePrevented = false;
  activeView.webContents.emit('will-frame-navigate', { url: 'about:blank', isMainFrame: false, preventDefault() { blankFramePrevented = true; } });
  assert.equal(blankFramePrevented, false);

  // Theme sync pushes updated magpie:shell-meta and updates reload URL theme
  assert.equal(mod.syncMagpieTheme({ scheme: 'light' }), true);
  assert.deepEqual(win.webContents.sent.at(-1), ['magpie:shell-meta', {
    ownership: 'managed',
    version: '0.1.4708',
    theme: { scheme: 'light' },
  }]);

  // Topbar reload loads the latest target URL (preserving updated ?k= and theme)
  const loadsBeforeReload = activeView.webContents.loadedUrls.length;
  win.webContents.ipc.emit('magpie:reload', ownedEvent);
  assert.equal(activeView.webContents.loadedUrls.length, loadsBeforeReload + 1);
  assert.equal(activeView.webContents.loadedUrls.at(-1), 'http://127.0.0.1:3430/?k=rotated&theme=light');

  // Reusing open window without explicit theme preserves active theme and only ?theme= toggles without remounting view
  const viewsBeforeReuse = createdViews.length;
  mod.openMagpieWindow({
    url: 'http://127.0.0.1:3430/?k=rotated',
    ownership: 'managed',
    version: '0.1.4708',
  });
  assert.equal(createdViews.length, viewsBeforeReuse, 'reusing same token preserves active WebContentsView');
  assert.equal(handler(ownedEvent).theme.scheme, 'light');
  mod.openMagpieWindow({
    url: 'http://127.0.0.1:3430/?k=rotated',
    ownership: 'managed',
    version: '0.1.4708',
    theme: { scheme: 'dark' },
  });
  assert.equal(createdViews.length, viewsBeforeReuse, 'toggling ?theme= alone must not destroy/remount view');
  assert.equal(handler(ownedEvent).theme.scheme, 'dark');

  // closeMagpieWindow detaches activeOnClose before destroy so programmatic close does not re-trigger onClose
  let onCloseCount = 0;
  mod.openMagpieWindow({
    url: 'http://127.0.0.1:3430/?k=rotated',
    theme: { scheme: 'light' },
    onClose: () => { onCloseCount += 1; },
  });
  mod.closeMagpieWindow();
  assert.equal(onCloseCount, 0);

  // User-initiated close still triggers onClose once
  mod.openMagpieWindow({
    url: 'http://127.0.0.1:3430/?k=userclose',
    theme: { scheme: 'light' },
    onClose: () => { onCloseCount += 1; },
  });
  createdWindows.at(-1).close();
  assert.equal(onCloseCount, 1);
});

test('reuseActiveWindow restores minimized window before show and focus, and openMagpieWindow relayouts on moved/display events and cleans up on close', (t) => {
  const { mod, createdWindows, createdViews, fakeScreen, setDisplays } = loadWithMocks(t);

  mod.openMagpieWindow({
    url: 'http://127.0.0.1:3430/?k=abc',
    theme: { scheme: 'dark' },
  });
  const win = createdWindows[0];
  const view = createdViews[0];

  assert.equal(fakeScreen.listenerCount('display-metrics-changed'), 1);
  assert.equal(fakeScreen.listenerCount('display-removed'), 1);
  assert.equal(fakeScreen.listenerCount('display-added'), 1);

  // Minimized Magpie window must restore() before show() and focus() on reuse
  win.minimized = true;
  win.lifecycleCalls.length = 0;
  mod.openMagpieWindow({
    url: 'http://127.0.0.1:3430/?k=abc',
    theme: { scheme: 'dark' },
    activate: true,
  });
  assert.deepEqual(win.lifecycleCalls, ['restore', 'show', 'focus']);

  // Cross-monitor move without resize re-runs applyViewBounds
  const boundsCountBeforeMove = view.boundsHistory.length;
  win.contentSize = [1240, 820];
  win.emit('moved');
  assert.equal(view.boundsHistory.length, boundsCountBeforeMove + 1);
  assert.equal(view.bounds.height, process.platform === 'darwin' ? 820 - mod.TOPBAR_HEIGHT : 820 - mod.TOPBAR_HEIGHT - 1);

  // Disconnecting a monitor clamps off-screen Magpie window and re-runs applyViewBounds
  win.bounds = { x: 2400, y: 120, width: 1120, height: 780 };
  setDisplays([{ workArea: { x: 0, y: 0, width: 1440, height: 900 } }]);
  const boundsCountBeforeRemove = view.boundsHistory.length;
  fakeScreen.emit('display-removed');
  assert.equal(win.boundsCalls.length, 1);
  assert.deepEqual(win.boundsCalls[0], { x: 320, y: 120, width: 1120, height: 780 });
  assert.equal(view.boundsHistory.length, boundsCountBeforeRemove + 1);

  // display-added also triggers relayout
  fakeScreen.emit('display-added');
  assert.equal(view.boundsHistory.length, boundsCountBeforeRemove + 2);

  // Closing the window detaches all screen listeners
  win.close();
  assert.equal(fakeScreen.listenerCount('display-metrics-changed'), 0);
  assert.equal(fakeScreen.listenerCount('display-removed'), 0);
  assert.equal(fakeScreen.listenerCount('display-added'), 0);
});

test('magpie:window minimize leaves fullscreen first, coalesces repeats, and skips minimizable=false', async (t) => {
  const { mod, createdWindows } = loadWithMocks(t);
  mod.openMagpieWindow({ url: 'http://127.0.0.1:3430/?k=abc', ownership: 'managed' });
  const win = createdWindows[0];
  let minimizeCalls = 0;
  const setFullScreenCalls = [];
  win.minimize = () => { minimizeCalls += 1; };
  win.setFullScreen = (flag) => { setFullScreenCalls.push(flag); };
  const ownedEvent = { sender: win.webContents, senderFrame: win.webContents.mainFrame };
  const baseLeaveListeners = win.listenerCount('leave-full-screen');
  const originalPlatformDescriptor = Object.getOwnPropertyDescriptor(process, 'platform');
  try {
    Object.defineProperty(process, 'platform', { configurable: true, value: 'darwin' });
    // Non-fullscreen keeps setImmediate behavior.
    win.webContents.ipc.emit('magpie:window', ownedEvent, 'minimize');
    assert.equal(minimizeCalls, 0);
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(minimizeCalls, 1);
    assert.deepEqual(setFullScreenCalls, []);

    // macOS fullscreen coalesces repeated requests into one setFullScreen and one minimize.
    win.fullscreen = true;
    win.webContents.ipc.emit('magpie:window', ownedEvent, 'minimize');
    win.webContents.ipc.emit('magpie:window', ownedEvent, 'minimize');
    assert.deepEqual(setFullScreenCalls, [false]);
    assert.equal(minimizeCalls, 1);
    assert.equal(win.listenerCount('leave-full-screen'), baseLeaveListeners + 1);

    win.fullscreen = false;
    win.emit('leave-full-screen');
    assert.equal(minimizeCalls, 2);
    assert.equal(win.listenerCount('leave-full-screen'), baseLeaveListeners);

    // Windows fullscreen keeps direct deferred minimize without setFullScreen(false).
    Object.defineProperty(process, 'platform', { configurable: true, value: 'win32' });
    win.fullscreen = true;
    win.webContents.ipc.emit('magpie:window', ownedEvent, 'minimize');
    assert.equal(minimizeCalls, 2);
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(minimizeCalls, 3);
    assert.deepEqual(setFullScreenCalls, [false]);

    Object.defineProperty(process, 'platform', { configurable: true, value: 'darwin' });
    // Window destroyed while exiting fullscreen is not minimized on leave-full-screen.
    win.fullscreen = true;
    win.webContents.ipc.emit('magpie:window', ownedEvent, 'minimize');
    win.destroyed = true;
    win.fullscreen = false;
    win.emit('leave-full-screen');
    assert.equal(minimizeCalls, 3);
    assert.equal(win.listenerCount('leave-full-screen'), baseLeaveListeners);
    win.destroyed = false;

    // minimizable:false never leaves fullscreen or minimizes.
    win.minimizable = false;
    win.fullscreen = true;
    win.webContents.ipc.emit('magpie:window', ownedEvent, 'minimize');
    await new Promise((resolve) => setImmediate(resolve));
    assert.deepEqual(setFullScreenCalls, [false, false]);
    assert.equal(minimizeCalls, 3);
  } finally {
    Object.defineProperty(process, 'platform', originalPlatformDescriptor);
  }
});
