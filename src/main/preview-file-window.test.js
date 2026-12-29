'use strict';

const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { pathToFileURL } = require('node:url');
const test = require('node:test');
const { createWorkspaceAuthority } = require('./workspace-authority');
const {
  FILE_PREVIEW_STATE_CHANNEL,
  previewFileKind,
  createFilePreviewWindowController,
} = require('./preview-file-window.js');

const REAL_PREVIEW_HTML = path.join(__dirname, '..', 'renderer', 'file-preview.html');
const REAL_PREVIEW_URL = pathToFileURL(REAL_PREVIEW_HTML).href;

function fakeIpcMain() {
  const handlers = new Map();
  return {
    handlers,
    handle(channel, handler) {
      handlers.set(channel, handler);
    },
  };
}

function fakeWindow() {
  const calls = [];
  const sent = [];
  const listeners = new Map();
  let destroyed = false;
  let onClosed = null;
  const webContents = {
    send(channel, payload) { sent.push([channel, payload]); },
    setWindowOpenHandler(handler) { calls.push(['window-open-handler', handler({})]); },
    on(event, handler) {
      const list = listeners.get(event) ?? [];
      list.push(handler);
      listeners.set(event, list);
    },
    emit(event, ...args) {
      for (const listener of listeners.get(event) ?? []) listener(...args);
    },
  };
  return {
    calls,
    sent,
    webContents,
    isDestroyed: () => destroyed,
    setMenuBarVisibility(value) { calls.push(['menu', value]); },
    setAlwaysOnTop(value, level) { calls.push(['top', value, level]); },
    setTitle(value) { calls.push(['title', value]); },
    setBackgroundColor(value) { calls.push(['background', value]); },
    once(event, handler) { if (event === 'closed') onClosed = handler; },
    async loadFile(value) { calls.push(['load', value]); },
    showInactive() { calls.push(['showInactive']); },
    close() {
      destroyed = true;
      calls.push(['close']);
      onClosed?.();
    },
  };
}

test('previewFileKind separates browser-native media and text fallback', () => {
  assert.equal(previewFileKind('image.PNG'), 'image');
  assert.equal(previewFileKind('clip.webm'), 'video');
  assert.equal(previewFileKind('sound.mp3'), 'audio');
  assert.equal(previewFileKind('doc.pdf'), 'pdf');
  assert.equal(previewFileKind('index.html'), 'html');
  assert.equal(previewFileKind('src/main.ts'), 'text');
});

test('file preview opens one always-on-top window and exposes state only to its top-level renderer', async () => {
  const ipcMain = fakeIpcMain();
  const windows = [];
  const reads = [];
  const controller = createFilePreviewWindowController({
    ipcMain,
    workspacePreview: {
      async fileUrl(input) {
        return { ok: true, url: `http://127.0.0.1:9/token/${input.relativePath}` };
      },
    },
    async readFile(cwd, relativePath) {
      reads.push([cwd, relativePath]);
      return { ok: true, text: 'const value = 1;', truncated: true };
    },
    createWindow(options) {
      const win = fakeWindow();
      win.options = options;
      windows.push(win);
      return win;
    },
    getTheme: () => ({ scheme: 'dark' }),
    getLocale: () => 'en',
    preloadPath: 'preview-preload.js',
    htmlPath: REAL_PREVIEW_HTML,
    platform: 'win32',
  });

  assert.deepEqual(await controller.open({ cwd: 'C:/repo', relativePath: 'src/main.ts' }), { ok: true });
  assert.equal(windows.length, 1);
  assert.equal(windows[0].options.alwaysOnTop, true);
  assert.equal(windows[0].options.skipTaskbar, true);
  assert.equal(windows[0].options.webPreferences.sandbox, true);
  assert.deepEqual(reads, [['C:/repo', 'src/main.ts']]);
  assert.ok(windows[0].calls.some(call => call[0] === 'showInactive'));

  const stateHandler = ipcMain.handlers.get(FILE_PREVIEW_STATE_CHANNEL);
  const topFrame = { url: REAL_PREVIEW_URL };
  windows[0].webContents.mainFrame = topFrame;
  assert.deepEqual(await stateHandler({
    sender: windows[0].webContents,
    senderFrame: topFrame,
  }), {
    kind: 'text',
    name: 'main.ts',
    relativePath: 'src/main.ts',
    url: 'http://127.0.0.1:9/token/src/main.ts',
    text: 'const value = 1;',
    truncated: true,
    message: null,
    locale: 'en',
    scheme: 'dark',
  });
  assert.throws(
    () => stateHandler({ sender: {}, senderFrame: topFrame }),
    { code: 'ERR_DSH_IPC_SENDER' },
  );
  assert.throws(
    () => stateHandler({
      sender: windows[0].webContents,
      senderFrame: { url: REAL_PREVIEW_URL },
    }),
    { code: 'ERR_DSH_IPC_SENDER' },
  );
  // Spoofed/navigated frame URL must be rejected even on the mainFrame reference.
  const evilFrame = { url: 'https://evil.example/file-preview.html' };
  windows[0].webContents.mainFrame = evilFrame;
  assert.throws(
    () => stateHandler({ sender: windows[0].webContents, senderFrame: evilFrame }),
    { code: 'ERR_DSH_IPC_SENDER' },
  );
  windows[0].webContents.mainFrame = topFrame;

  const navEvent = { defaultPrevented: false, preventDefault() { this.defaultPrevented = true; } };
  windows[0].webContents.emit('will-navigate', navEvent, 'https://evil.example/');
  assert.equal(navEvent.defaultPrevented, true);
  const redirEvent = { defaultPrevented: false, preventDefault() { this.defaultPrevented = true; } };
  windows[0].webContents.emit('will-redirect', redirEvent, 'file:///C:/Windows/win.ini');
  assert.equal(redirEvent.defaultPrevented, true);
  const okNav = { defaultPrevented: false, preventDefault() { this.defaultPrevented = true; } };
  windows[0].webContents.emit('will-navigate', okNav, REAL_PREVIEW_URL);
  assert.equal(okNav.defaultPrevented, false);
  const subFrameNav = { isMainFrame: false, url: 'http://127.0.0.1:9/token/doc.pdf', defaultPrevented: false, preventDefault() { this.defaultPrevented = true; } };
  windows[0].webContents.emit('will-frame-navigate', subFrameNav);
  assert.equal(subFrameNav.defaultPrevented, false);

  await controller.open({ cwd: 'C:/repo', relativePath: 'image.png' });
  assert.equal(windows.length, 2);
  assert.equal(windows[0].calls.filter(call => call[0] === 'load').length, 1);
  assert.equal(windows[1].calls.filter(call => call[0] === 'load').length, 1);
  const secondTopFrame = { url: REAL_PREVIEW_URL };
  windows[1].webContents.mainFrame = secondTopFrame;
  assert.equal((await stateHandler({
    sender: windows[0].webContents,
    senderFrame: topFrame,
  })).kind, 'text');
  assert.equal((await stateHandler({
    sender: windows[1].webContents,
    senderFrame: secondTopFrame,
  })).kind, 'image');
  await controller.close();
  assert.ok(windows[0].calls.some(call => call[0] === 'close'));
  assert.ok(windows[1].calls.some(call => call[0] === 'close'));
});

test('binary text fallback opens an explicit unsupported state', async () => {
  const ipcMain = fakeIpcMain();
  const win = fakeWindow();
  const controller = createFilePreviewWindowController({
    ipcMain,
    workspacePreview: { fileUrl: async () => ({ ok: true, url: 'http://127.0.0.1:9/token/data.bin' }) },
    readFile: async () => ({ ok: true, binary: true }),
    createWindow: () => win,
    getTheme: () => ({ scheme: 'light' }),
    getLocale: () => 'en',
    preloadPath: 'preview-preload.js',
    htmlPath: REAL_PREVIEW_HTML,
  });
  await controller.open({ cwd: '/repo', relativePath: 'data.bin' });
  win.webContents.mainFrame = { url: REAL_PREVIEW_URL };
  const state = await ipcMain.handlers.get(FILE_PREVIEW_STATE_CHANNEL)({
    sender: win.webContents,
    senderFrame: win.webContents.mainFrame,
  });
  assert.equal(state.kind, 'unsupported');
  assert.match(state.message, /binary file/);
});

test('file preview keeps separate windows per file, reuses same path, and replaces after close', async () => {
  const ipcMain = fakeIpcMain();
  const windows = [];
  const controller = createFilePreviewWindowController({
    ipcMain,
    workspacePreview: {
      async fileUrl(input) {
        return { ok: true, url: `http://127.0.0.1:9/token/${input.relativePath}` };
      },
    },
    readFile: async () => ({ ok: true, text: 'text' }),
    createWindow() {
      const win = fakeWindow();
      windows.push(win);
      return win;
    },
    getTheme: () => ({ scheme: 'light' }),
    getLocale: () => 'en',
    preloadPath: 'preview-preload.js',
    htmlPath: 'preview.html',
  });

  await controller.open({ cwd: '/repo', relativePath: 'one.html' });
  await controller.open({ cwd: '/repo', relativePath: 'two.txt' });
  assert.equal(windows.length, 2);
  await controller.open({ cwd: '/repo', relativePath: 'one.html' });
  assert.equal(windows.length, 2);
  assert.equal(windows[0].calls.filter(call => call[0] === 'load').length, 2);
  await controller.close();
  assert.equal(windows[0].isDestroyed(), true);
  assert.equal(windows[1].isDestroyed(), true);
  await controller.open({ cwd: '/repo', relativePath: 'three.txt' });
  assert.equal(windows.length, 3);
  await controller.close();
});

test('file preview caps concurrent windows at 5 and evicts the least recently used window', async () => {
  const ipcMain = fakeIpcMain();
  const windows = [];
  const controller = createFilePreviewWindowController({
    ipcMain,
    workspacePreview: {
      async fileUrl(input) {
        return { ok: true, url: `http://127.0.0.1:9/token/${input.relativePath}` };
      },
    },
    readFile: async (_cwd, rel) => ({ ok: true, text: `body of ${rel}` }),
    createWindow() {
      const win = fakeWindow();
      windows.push(win);
      return win;
    },
    getTheme: () => ({ scheme: 'light' }),
    getLocale: () => 'en',
    preloadPath: 'preview-preload.js',
    htmlPath: 'preview.html',
  });

  for (let i = 1; i <= 5; i += 1) {
    await controller.open({ cwd: '/repo', relativePath: `file-${i}.txt` });
  }
  assert.equal(windows.length, 5);
  assert.equal(windows.every(win => !win.isDestroyed()), true);

  // Touch file-1 so file-2 becomes least recently used.
  await controller.open({ cwd: '/repo', relativePath: 'file-1.txt' });
  await controller.open({ cwd: '/repo', relativePath: 'file-6.txt' });

  assert.equal(windows.length, 6);
  assert.equal(windows[0].isDestroyed(), false);
  assert.equal(windows[1].isDestroyed(), true);
  assert.equal(windows[5].isDestroyed(), false);
  await controller.close();
});

async function waitForPreviewUpdate(win, timeoutMs, predicate = () => true) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const updateCall = win.sent.find(([channel, payload]) => channel === 'shell:file-preview-update' && predicate(payload));
    if (updateCall) return updateCall;
    await new Promise(resolve => setTimeout(resolve, 25));
  }
  return undefined;
}

test('file preview watches open text files via native fs.watch and pushes live updates promptly', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-preview-live-'));
  const filePath = path.join(root, 'live.md');
  fs.writeFileSync(filePath, '# Initial\n');
  const ipcMain = fakeIpcMain();
  const windows = [];
  const controller = createFilePreviewWindowController({
    ipcMain,
    workspacePreview: {
      async fileUrl(input) {
        return { ok: true, url: `http://127.0.0.1:9/token/${input.relativePath}` };
      },
    },
    async readFile(cwd, relativePath) {
      return { ok: true, text: fs.readFileSync(path.join(cwd, relativePath), 'utf8') };
    },
    createWindow() {
      const win = fakeWindow();
      windows.push(win);
      return win;
    },
    getTheme: () => ({ scheme: 'light' }),
    getLocale: () => 'en',
    preloadPath: 'preview-preload.js',
    htmlPath: 'preview.html',
    watchPollMs: 0,
  });

  try {
    await controller.open({ cwd: root, relativePath: 'live.md' });
    const win = windows[0];
    fs.writeFileSync(filePath, '# Updated live\n\nSecond line.\n');

    const updateCall = await waitForPreviewUpdate(win, 1500, payload => /Updated live/.test(payload.text || ''));
    assert.ok(updateCall, 'expected shell:file-preview-update within 1500ms');
    assert.equal(updateCall[1].kind, 'text');
    assert.match(updateCall[1].text, /Updated live/);

    // Second write runs after the one-shot post-arm timer is spent/cleared with watchPollMs: 0,
    // so only a live native fs.watch listener can deliver it.
    fs.writeFileSync(filePath, '# Second native update\n\nThird line.\n');
    const secondCall = await waitForPreviewUpdate(win, 1500, payload => /Second native update/.test(payload.text || ''));
    assert.ok(secondCall, 'expected second shell:file-preview-update via native fs.watch within 1500ms');
    assert.match(secondCall[1].text, /Second native update/);
  } finally {
    await controller.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('file preview never drops writes made during loadFile or immediately after open under libuv contention', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-preview-race-'));
  const loadRacePath = path.join(root, 'during-load.md');
  const postOpenPath = path.join(root, 'post-open.md');
  fs.writeFileSync(loadRacePath, '# Initial during-load\n');
  fs.writeFileSync(postOpenPath, '# Initial post-open\n');
  const ipcMain = fakeIpcMain();
  const windows = [];
  let writeOnLoad = true;
  const controller = createFilePreviewWindowController({
    ipcMain,
    workspacePreview: {
      async fileUrl(input) {
        return { ok: true, url: `http://127.0.0.1:9/token/${input.relativePath}` };
      },
    },
    async readFile(cwd, relativePath) {
      return { ok: true, text: fs.readFileSync(path.join(cwd, relativePath), 'utf8') };
    },
    createWindow() {
      const win = fakeWindow();
      const baseLoad = win.loadFile;
      win.loadFile = async (value) => {
        await baseLoad(value);
        if (writeOnLoad) {
          writeOnLoad = false;
          fs.writeFileSync(loadRacePath, '# Updated while loadFile awaited\n');
        }
      };
      windows.push(win);
      return win;
    },
    getTheme: () => ({ scheme: 'light' }),
    getLocale: () => 'en',
    preloadPath: 'preview-preload.js',
    htmlPath: 'preview.html',
    watchDebounceMs: 40,
    watchPollMs: 0,
  });

  try {
    // 1. Write landing between readFile and attachWatcher (during loadFile) is reconciled immediately.
    await controller.open({ cwd: root, relativePath: 'during-load.md' });
    const loadUpdate = await waitForPreviewUpdate(windows[0], 1500);
    assert.ok(loadUpdate, 'expected write during loadFile to trigger shell:file-preview-update');
    assert.match(loadUpdate[1].text, /Updated while loadFile awaited/);

    // 2. Immediate post-open write under saturated libuv threadpool never poisons initial deliveredStamp.
    const fillers = Array.from({ length: 4 }, () => new Promise(resolve => {
      crypto.pbkdf2('a', 'b', 10_000, 32, 'sha512', resolve);
    }));
    await controller.open({ cwd: root, relativePath: 'post-open.md' });
    fs.writeFileSync(postOpenPath, '# Updated under libuv contention\n');
    await Promise.all(fillers);

    const postOpenUpdate = await waitForPreviewUpdate(windows[1], 1500);
    assert.ok(postOpenUpdate, 'expected immediate post-open write under libuv load to deliver update');
    assert.match(postOpenUpdate[1].text, /Updated under libuv contention/);
  } finally {
    await controller.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('file preview polling fallback recovers updates when native fs.watch is silent or throws', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-preview-poll-'));
  const silentPath = path.join(root, 'silent.md');
  const failingPath = path.join(root, 'failing.md');
  fs.writeFileSync(silentPath, '# Initial silent\n');
  fs.writeFileSync(failingPath, '# Initial failing\n');
  const ipcMain = fakeIpcMain();
  const windows = [];
  let watchCalls = 0;
  const controller = createFilePreviewWindowController({
    ipcMain,
    workspacePreview: {
      async fileUrl(input) {
        return { ok: true, url: `http://127.0.0.1:9/token/${input.relativePath}` };
      },
    },
    async readFile(cwd, relativePath) {
      return { ok: true, text: fs.readFileSync(path.join(cwd, relativePath), 'utf8') };
    },
    createWindow() {
      const win = fakeWindow();
      windows.push(win);
      return win;
    },
    getTheme: () => ({ scheme: 'light' }),
    getLocale: () => 'en',
    preloadPath: 'preview-preload.js',
    htmlPath: 'preview.html',
    watchDebounceMs: 25,
    watchPollMs: 40,
    watchPostArmReconcileMs: 0,
    watchRetryMs: 500,
    watchFn() {
      watchCalls += 1;
      if (watchCalls === 2) throw new Error('simulated EACCES');
      return /** @type {any} */ ({ on() {}, close() {}, unref() {} });
    },
  });

  try {
    await controller.open({ cwd: root, relativePath: 'silent.md' });
    fs.writeFileSync(silentPath, '# Recovered from silent watcher\n');
    const silentUpdate = await waitForPreviewUpdate(windows[0], 1500);
    assert.ok(silentUpdate, 'expected polling fallback to recover missed native watch event');
    assert.match(silentUpdate[1].text, /Recovered from silent watcher/);

    await controller.open({ cwd: root, relativePath: 'failing.md' });
    fs.writeFileSync(failingPath, '# Recovered after watch error\n');
    const failingUpdate = await waitForPreviewUpdate(windows[1], 1500);
    assert.ok(failingUpdate, 'expected polling fallback to recover when fs.watch throws');
    assert.match(failingUpdate[1].text, /Recovered after watch error/);
  } finally {
    await controller.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('file preview open-in-workbench IPC delegates the sender window path', async () => {
  const ipcMain = fakeIpcMain();
  const windows = [];
  let connected = true;
  const openedInWorkbench = [];
  const controller = createFilePreviewWindowController({
    ipcMain,
    workspacePreview: {
      async fileUrl(input) {
        return { ok: true, url: `http://127.0.0.1:9/token/${input.relativePath}` };
      },
    },
    readFile: async () => ({ ok: true, text: 'hello' }),
    onOpenInWorkbench(target) {
      if (!connected) return false;
      openedInWorkbench.push(target);
      return true;
    },
    createWindow() {
      const win = fakeWindow();
      windows.push(win);
      return win;
    },
    getTheme: () => ({ scheme: 'light' }),
    getLocale: () => 'en',
    preloadPath: 'preview-preload.js',
    htmlPath: REAL_PREVIEW_HTML,
  });

  await controller.open({ cwd: '/repo', relativePath: 'src/app.ts' });
  const win = windows[0];
  win.webContents.mainFrame = { url: REAL_PREVIEW_URL };
  const handler = ipcMain.handlers.get('shell:file-preview-open-in-workbench');
  assert.equal(typeof handler, 'function');
  const result = await handler({ sender: win.webContents, senderFrame: win.webContents.mainFrame });
  assert.deepEqual(result, { ok: true });
  assert.deepEqual(openedInWorkbench, [{ cwd: '/repo', relativePath: 'src/app.ts' }]);
  connected = false;
  const failed = await handler({ sender: win.webContents, senderFrame: win.webContents.mainFrame });
  assert.equal(failed.ok, false);
  assert.match(failed.message, /Main window is unavailable/);
  assert.equal(openedInWorkbench.length, 1);
  await controller.close();
});

test('file preview normalizes an absolute target and reads scratch text', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-preview-window-'));
  const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-preview-window-scratch-'));
  try {
    const absolute = path.join(root, 'note.txt');
    fs.writeFileSync(absolute, 'hello\n');
    const authority = createWorkspaceAuthority({ workspace: root, extraWorkspaces: [scratch] });
    const ipcMain = fakeIpcMain();
    const windows = [];
    const reads = [];
    const urls = [];
    const controller = createFilePreviewWindowController({
      ipcMain,
      authority,
      workspacePreview: {
        async fileUrl(input) {
          urls.push(input);
          return { ok: true, url: `http://127.0.0.1:9/token/${input.relativePath}` };
        },
      },
      async readFile(cwd, relativePath) {
        reads.push([cwd, relativePath]);
        return { ok: true, text: 'hello\n' };
      },
      createWindow() {
        const win = fakeWindow();
        windows.push(win);
        return win;
      },
      getTheme: () => ({ scheme: 'light' }),
      getLocale: () => 'en',
      preloadPath: 'preview-preload.js',
      htmlPath: 'preview.html',
    });

    // Absolute targets are rebased onto the most specific authorized root.
    await controller.open({ absolutePath: absolute });
    assert.deepEqual(urls[0], { ok: true, cwd: fs.realpathSync.native(root), relativePath: 'note.txt' });

    const scratchFile = path.join(scratch, 'scratch.txt');
    fs.writeFileSync(scratchFile, 'scratch\n');
    await controller.open({ absolutePath: scratchFile });
    assert.deepEqual(urls[1], { ok: true, cwd: fs.realpathSync.native(scratch), relativePath: 'scratch.txt' });
    assert.deepEqual(reads, [
      [fs.realpathSync.native(root), 'note.txt'],
      [fs.realpathSync.native(scratch), 'scratch.txt'],
    ]);
    assert.equal(windows.length, 2);
    await controller.close();
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
    fs.rmSync(scratch, { recursive: true, force: true });
  }
});

test('file preview window attaches native context menu for selected text', async (t) => {
  const electronPath = require.resolve('electron');
  const prevElectron = require.cache[electronPath];
  const builtTemplates = [];
  const popups = [];

  require.cache[electronPath] = {
    id: electronPath,
    filename: electronPath,
    loaded: true,
    exports: {
      Menu: {
        buildFromTemplate(template) {
          builtTemplates.push(template);
          return { popup(opts) { popups.push(opts); } };
        },
      },
    },
  };
  t.after(() => {
    if (prevElectron) require.cache[electronPath] = prevElectron;
    else delete require.cache[electronPath];
  });

  const ipcMain = fakeIpcMain();
  const windows = [];
  const controller = createFilePreviewWindowController({
    ipcMain,
    workspacePreview: {
      async fileUrl(input) {
        return { ok: true, url: `http://127.0.0.1:9/token/${input.relativePath}` };
      },
    },
    async readFile() {
      return { ok: true, text: 'hello world' };
    },
    createWindow() {
      const win = fakeWindow();
      windows.push(win);
      return win;
    },
    getTheme: () => ({ scheme: 'dark' }),
    getLocale: () => 'zh',
    preloadPath: 'preview-preload.js',
    htmlPath: REAL_PREVIEW_HTML,
    platform: 'win32',
  });

  await controller.open({ cwd: 'C:/repo', relativePath: 'src/main.ts' });
  assert.equal(windows.length, 1);

  windows[0].webContents.emit('context-menu', {}, {
    isEditable: false,
    selectionText: 'hello',
    editFlags: { canCopy: true },
  });
  assert.equal(builtTemplates.length, 1);
  assert.deepEqual(builtTemplates[0], [{ role: 'copy', enabled: true, label: '复制', accelerator: '' }]);
  assert.deepEqual(popups, [{ window: windows[0] }]);
});
