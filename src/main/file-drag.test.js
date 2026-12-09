'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const fsp = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const { DragFiles, resolveDragFileName } = require('./file-drag-files');
const { FILE_DRAG_IPC, installDesktopFileDrag } = require('./file-drag');

const tempDirs = [];
test.after(() => {
  while (tempDirs.length) {
    fs.rmSync(tempDirs.pop(), { recursive: true, force: true });
  }
});

function makeTempDir() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wisle-file-drag-'));
  tempDirs.push(dir);
  return dir;
}

function createHarness(options = {}) {
  const root = options.root || makeTempDir();
  const origin = options.origin ?? 'http://127.0.0.1:3080';
  const mainFrame = { url: `${origin}/chat` };
  const startedDrags = [];
  const webContents = {
    mainFrame,
    isDestroyed: () => false,
    startDrag: (item) => {
      startedDrags.push(item);
      if (options.onStartDrag) options.onStartDrag(item);
    },
  };
  let currentView = { webContents };
  const handlers = new Map();
  const removedHandlers = [];
  const ipcMain = {
    handle(channel, listener) { handlers.set(channel, listener); },
    removeHandler(channel) {
      removedHandlers.push(channel);
      handlers.delete(channel);
    },
  };
  const iconObj = options.icon || { kind: 'mock-native-image' };
  const getFileIcon = options.getFileIcon || (async () => iconObj);

  const dispose = installDesktopFileDrag({
    ipcMain,
    app: {
      getPath: () => root,
      getFileIcon,
    },
    getView: () => currentView,
    getOrigin: () => origin,
    temporaryDirectory: root,
    dragFilesOptions: options.dragFilesOptions,
  });

  const validEvent = { sender: webContents, senderFrame: mainFrame };
  const invoke = (channel, ...args) => handlers.get(channel)(validEvent, ...args);
  const invokeAs = (event, channel, ...args) => handlers.get(channel)(event, ...args);

  return {
    root,
    origin,
    mainFrame,
    webContents,
    startedDrags,
    handlers,
    removedHandlers,
    iconObj,
    validEvent,
    invoke,
    invokeAs,
    dispose,
    setView: (v) => { currentView = v; },
  };
}

test('resolveDragFileName sanitizes paths, repairs conflicting MIME suffixes, and prefixes Windows device names', () => {
  assert.equal(resolveDragFileName({ name: '../../original.png', mediaType: 'image/png' }), '_.._original.png');
  assert.equal(resolveDragFileName({ name: 'wrong.png', mediaType: 'image/webp' }), 'wrong.webp');
  assert.equal(resolveDragFileName({ name: 'photo.jpeg', mediaType: 'image/jpeg' }), 'photo.jpeg');
  assert.equal(resolveDragFileName({ name: 'custom.asset', mediaType: 'application/x-unknown' }), 'custom.asset');
  for (const name of ['CON', 'prn', 'AUX', 'NUL', 'COM1', 'LPT9', 'COM\u00b9', 'CON.extra']) {
    assert.equal(resolveDragFileName({ name: `${name}.png`, mediaType: 'image/png' }), `_${name}.png`);
  }
});

test('DragFiles writes 0o600 files inside mkdtemp folders, caps aggregate bytes, and cleans up on release/dispose', async () => {
  const root = makeTempDir();
  const store = new DragFiles(root, { maxTotalBytes: 16, retentionMs: 50 });
  try {
    const bytes = new Uint8Array([137, 80, 78, 71, 1, 2, 3, 4]);
    const handle = await store.prepare(bytes, { name: 'pic.png', mediaType: 'image/png' });
    const stagedPath = store.take(handle, false);
    assert.ok(stagedPath);
    assert.ok(path.dirname(stagedPath).startsWith(path.join(root, 'dsh-file-drag-')));
    assert.deepEqual(new Uint8Array(await fsp.readFile(stagedPath)), bytes);
    if (process.platform !== 'win32') {
      const mode = (await fsp.stat(stagedPath)).mode & 0o777;
      assert.equal(mode, 0o600);
    }

    // Aggregate cap enforced (8 + 9 > 16)
    await assert.rejects(
      () => store.prepare(new Uint8Array(9), { name: 'too-big.png', mediaType: 'image/png' }),
      /temporary storage unavailable/,
    );

    // Unused release removes immediately and frees capacity
    await store.release(handle);
    assert.deepEqual(await fsp.readdir(root), []);

    // Used file stays readable after release until retention timer or dispose
    const handle2 = await store.prepare(bytes, { name: 'used.png', mediaType: 'image/png' });
    const deliveredPath = store.take(handle2, true);
    assert.ok(deliveredPath);
    await store.release(handle2);
    assert.deepEqual(new Uint8Array(await fsp.readFile(deliveredPath)), bytes);

    await store.dispose();
    assert.deepEqual(await fsp.readdir(root), []);
    assert.equal(store.take(handle2), undefined);
  } finally {
    await store.dispose();
  }
});

test('installDesktopFileDrag enforces harness main-frame sender authorization', async () => {
  const h = createHarness();
  try {
    const subFrame = { url: `${h.origin}/chat` };
    const otherContents = { mainFrame: h.mainFrame, isDestroyed: () => false };
    const payload = { kind: 'bytes', bytes: new Uint8Array([1, 2]), mediaType: 'image/png', name: 'a.png' };

    assert.throws(() => h.invokeAs({ sender: otherContents, senderFrame: h.mainFrame }, FILE_DRAG_IPC.prepare, payload, 'r1'), /rejected sender/);
    assert.throws(() => h.invokeAs({ sender: h.webContents, senderFrame: subFrame }, FILE_DRAG_IPC.prepare, payload, 'r1'), /rejected sender/);
    assert.throws(() => h.invokeAs({ sender: h.webContents, senderFrame: subFrame }, FILE_DRAG_IPC.start, 'h1'), /rejected sender/);
    assert.throws(() => h.invokeAs({ sender: h.webContents, senderFrame: subFrame }, FILE_DRAG_IPC.cancel, 'r1'), /rejected sender/);
    await assert.rejects(() => h.invokeAs({ sender: h.webContents, senderFrame: subFrame }, FILE_DRAG_IPC.release, 'h1'), /rejected sender/);
  } finally {
    await h.dispose();
  }
});

test('installDesktopFileDrag stages bytes, resolves icon, starts native drag, and returns undefined for resource', async () => {
  const h = createHarness();
  try {
    // kind: 'resource' returns undefined so FileTransfers falls back to byte staging
    const resourceHandle = await h.invoke(FILE_DRAG_IPC.prepare, {
      kind: 'resource',
      address: 'workspace://img.png',
      mediaType: 'image/png',
      name: 'img.png',
    }, 'req-resource');
    assert.equal(resourceHandle, undefined);
    assert.deepEqual(await fsp.readdir(h.root), []);

    // kind: 'bytes' stages file, fetches icon, and invokes webContents.startDrag
    const bytes = new Uint8Array([137, 80, 78, 71]);
    const handle = await h.invoke(FILE_DRAG_IPC.prepare, {
      kind: 'bytes',
      bytes,
      mediaType: 'image/png',
      name: 'chat.png',
    }, 'req-bytes');
    assert.equal(typeof handle, 'string');

    const started = h.invoke(FILE_DRAG_IPC.start, handle);
    assert.equal(started, true);
    assert.equal(h.startedDrags.length, 1);
    assert.equal(path.basename(h.startedDrags[0].file), 'chat.png');
    assert.equal(h.startedDrags[0].icon, h.iconObj);
    assert.deepEqual(new Uint8Array(await fsp.readFile(h.startedDrags[0].file)), bytes);

    // Second start on consumed handle returns false
    assert.equal(h.invoke(FILE_DRAG_IPC.start, handle), false);
  } finally {
    await h.dispose();
  }
  assert.deepEqual(await fsp.readdir(h.root), []);
  assert.deepEqual(h.removedHandlers.sort(), Object.values(FILE_DRAG_IPC).sort());
});

test('installDesktopFileDrag cancel aborts in-flight prepare and removes temporary files immediately', async () => {
  let resolveIcon;
  const iconDeferred = new Promise((resolve) => { resolveIcon = resolve; });
  const h = createHarness({
    getFileIcon: () => iconDeferred,
  });
  try {
    const preparing = h.invoke(FILE_DRAG_IPC.prepare, {
      kind: 'bytes',
      bytes: new Uint8Array([1, 2, 3]),
      mediaType: 'image/png',
      name: 'cancel-me.png',
    }, 'req-cancel');

    // Wait a tick for writeFile to complete and block on getFileIcon
    await new Promise((resolve) => setTimeout(resolve, 20));
    h.invoke(FILE_DRAG_IPC.cancel, 'req-cancel');
    await assert.rejects(() => preparing, /File preparation cancelled/);
    assert.deepEqual(await fsp.readdir(h.root), []);
  } finally {
    resolveIcon({});
    await h.dispose();
  }
});
