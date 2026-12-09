'use strict';

const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const fs = require('node:fs');
const fsp = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const { FILE_ACTIONS_IPC, installFileActions } = require('./file-actions');

const tempDirs = [];
test.after(() => {
  while (tempDirs.length) {
    fs.rmSync(tempDirs.pop(), { recursive: true, force: true });
  }
});

function makeTempDir() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wisle-file-actions-'));
  tempDirs.push(dir);
  return dir;
}

function createHarness(options = {}) {
  const root = options.root || makeTempDir();
  const origin = options.origin ?? 'http://127.0.0.1:3080';
  const mainFrame = { url: `${origin}/chat` };
  const downloadCalls = [];
  const webContents = Object.assign(new EventEmitter(), {
    mainFrame,
    isDestroyed: () => false,
    downloadURL: (url) => {
      downloadCalls.push(url);
      if (options.onDownloadURL) options.onDownloadURL(url);
    },
  });
  const win = Object.assign(new EventEmitter(), {
    isDestroyed: () => false,
  });
  let currentView = { webContents };
  let currentOrigin = origin;

  const sess = new EventEmitter();
  const handlers = new Map();
  const ipcMain = {
    handle(channel, listener) {
      handlers.set(channel, listener);
    },
  };

  installFileActions({
    ipcMain,
    app: { getPath: () => root },
    session: sess,
    getView: () => currentView,
    getWindow: () => win,
    getOrigin: () => currentOrigin,
    fetchImpl: options.fetchImpl,
  });

  const validEvent = { sender: webContents, senderFrame: mainFrame };
  const invoke = (channel, value, event = validEvent) => handlers.get(channel)(event, value);

  const emitDownload = ({ mime = 'image/gif', filename = 'original.gif', url = downloadCalls.at(-1), contents = webContents } = {}) => {
    let destination = '';
    const dialogOptions = [];
    const item = Object.assign(new EventEmitter(), {
      cancelled: false,
      dialogOptions,
      getURLChain: () => [url],
      getFilename: () => filename,
      getMimeType: () => mime,
      getSavePath: () => destination,
      setSavePath: (dest) => { destination = dest; },
      setSaveDialogOptions: (opts) => { dialogOptions.push(opts); },
    });
    item.cancel = () => { item.cancelled = true; };
    sess.emit('will-download', {}, item, contents);
    return item;
  };

  return {
    root,
    origin,
    mainFrame,
    webContents,
    win,
    sess,
    downloadCalls,
    validEvent,
    invoke,
    emitDownload,
    setView: (v) => { currentView = v; },
    setOrigin: (o) => { currentOrigin = o; },
  };
}

test('fileActions rejects unauthorized senders (wrong sender, subframe, wrong origin, destroyed view)', async () => {
  const h = createHarness();
  const otherContents = { mainFrame: h.mainFrame, isDestroyed: () => false };
  const subFrame = { url: `${h.origin}/chat` };

  assert.throws(
    () => h.invoke(FILE_ACTIONS_IPC.save, { url: 'https://images.example/a.png', mode: 'download' }, { sender: otherContents, senderFrame: h.mainFrame }),
    /rejected sender/,
  );
  assert.throws(
    () => h.invoke(FILE_ACTIONS_IPC.save, { url: 'https://images.example/a.png', mode: 'download' }, { sender: h.webContents, senderFrame: subFrame }),
    /rejected sender/,
  );
  await assert.rejects(
    () => h.invoke(FILE_ACTIONS_IPC.readClipboardImage, 'https://images.example/a.png', { sender: h.webContents, senderFrame: subFrame }),
    /rejected sender/,
  );

  h.mainFrame.url = 'http://127.0.0.1:30801/chat';
  assert.throws(
    () => h.invoke(FILE_ACTIONS_IPC.save, { url: 'https://images.example/a.png', mode: 'download' }),
    /rejected sender/,
  );

  h.mainFrame.url = `${h.origin}/chat`;
  h.setView(null);
  assert.throws(
    () => h.invoke(FILE_ACTIONS_IPC.save, { url: 'https://images.example/a.png', mode: 'download' }),
    /rejected sender/,
  );
});

test('fileActions.save reserves non-colliding paths in download mode and returns saved path', async () => {
  const h = createHarness();
  await fsp.writeFile(path.join(h.root, 'image.gif'), 'existing');

  const pending = h.invoke(FILE_ACTIONS_IPC.save, {
    url: 'https://images.example/original.gif',
    name: 'image.gif',
    mode: 'download',
  });
  assert.equal(h.downloadCalls.length, 1);
  assert.match(new URL(h.downloadCalls[0]).hash, /^#dsh-download=/);

  const item = h.emitDownload({ mime: 'image/gif' });
  const expectedPath = path.join(h.root, 'image (1).gif');
  assert.equal(item.getSavePath(), expectedPath);
  assert.equal(item.dialogOptions.length, 0);

  await fsp.writeFile(expectedPath, new Uint8Array([1, 2, 3]));
  item.emit('done', {}, 'completed');

  const result = await pending;
  assert.deepEqual(result, { status: 'saved', path: expectedPath });
  assert.equal(await fsp.readFile(path.join(h.root, 'image.gif'), 'utf8'), 'existing');
  assert.equal(h.win.listenerCount('closed'), 0);
  assert.equal(h.webContents.listenerCount('did-start-navigation'), 0);
  assert.equal(h.webContents.listenerCount('destroyed'), 0);
});

test('fileActions.save opens Save As dialog options in saveAs mode without calling setSavePath', async () => {
  const h = createHarness();
  const pending = h.invoke(FILE_ACTIONS_IPC.save, {
    url: 'https://images.example/photo',
    name: 'photo.png',
    mode: 'saveAs',
  });

  const item = h.emitDownload({ mime: 'image/jpeg' });
  assert.equal(item.getSavePath(), '');
  assert.deepEqual(item.dialogOptions, [{
    defaultPath: path.join(h.root, 'photo.jpg'),
    properties: ['showOverwriteConfirmation', 'createDirectory'],
  }]);

  const chosen = path.join(h.root, 'custom-dir', 'chosen.jpg');
  item.setSavePath(chosen);
  item.emit('done', {}, 'completed');

  assert.deepEqual(await pending, { status: 'saved', path: chosen });
});

test('fileActions.save cleans up reserved placeholder on cancel and interrupt', async () => {
  const h = createHarness();
  const cancelledPending = h.invoke(FILE_ACTIONS_IPC.save, {
    url: 'https://images.example/a',
    name: 'wrong.png',
    mode: 'download',
  });
  const cancelledItem = h.emitDownload({ mime: 'image/webp' });
  assert.equal(cancelledItem.getSavePath(), path.join(h.root, 'wrong.webp'));
  cancelledItem.emit('done', {}, 'cancelled');
  assert.deepEqual(await cancelledPending, { status: 'cancelled' });
  assert.deepEqual(await fsp.readdir(h.root), []);

  const interruptedPending = h.invoke(FILE_ACTIONS_IPC.save, {
    url: 'https://images.example/b',
    name: 'broken.png',
    mode: 'download',
  });
  const interruptedItem = h.emitDownload({ mime: 'image/png' });
  interruptedItem.emit('done', {}, 'interrupted');
  await assert.rejects(() => interruptedPending, /interrupted/);
  assert.deepEqual(await fsp.readdir(h.root), []);
});

test('fileActions.save rejects unsupported URLs and embedded credentials', () => {
  const h = createHarness();
  for (const url of [
    'file:///etc/passwd',
    'javascript:alert(1)',
    'dsh-app://app/api/private',
    'https://user:pass@images.example/secret.png',
  ]) {
    assert.throws(
      () => h.invoke(FILE_ACTIONS_IPC.save, { url, mode: 'download' }),
      /Unsupported file source/,
    );
  }
});

test('fileActions.save cancels pending download on main-frame navigation and window close', async () => {
  const h = createHarness();
  const pendingNav = h.invoke(FILE_ACTIONS_IPC.save, {
    url: 'https://images.example/a.png',
    mode: 'download',
  });
  const itemNav = h.emitDownload({ mime: 'image/png' });
  // Subframe and in-place navigations must not cancel
  h.webContents.emit('did-start-navigation', {}, 'https://example.org', false, false);
  h.webContents.emit('did-start-navigation', {}, `${h.origin}/#tab`, true, true);
  assert.equal(itemNav.cancelled, false);

  h.webContents.emit('did-start-navigation', {}, `${h.origin}/other`, false, true);
  assert.deepEqual(await pendingNav, { status: 'cancelled' });
  assert.equal(itemNav.cancelled, true);

  const pendingClose = h.invoke(FILE_ACTIONS_IPC.save, {
    url: 'https://images.example/b.png',
    mode: 'saveAs',
  });
  h.win.emit('closed');
  assert.deepEqual(await pendingClose, { status: 'cancelled' });
  // Late will-download for already-cancelled URL is cancelled
  const staleItem = h.emitDownload({ mime: 'image/png' });
  assert.equal(staleItem.cancelled, true);
});

test('readClipboardImage fetches external image bytes and mediaType safely', async () => {
  const payload = new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10]);
  const seenCalls = [];
  const h = createHarness({
    fetchImpl: async (url, init) => {
      seenCalls.push({ url: url.href, init });
      return new Response(payload, {
        status: 200,
        headers: { 'content-type': 'image/png' },
      });
    },
  });

  const result = await h.invoke(FILE_ACTIONS_IPC.readClipboardImage, 'https://cdn.example/pic.png');
  assert.deepEqual(result.bytes, payload);
  assert.equal(result.mediaType, 'image/png');
  assert.equal(seenCalls.length, 1);
  assert.equal(seenCalls[0].init.redirect, 'manual');
  assert.equal(seenCalls[0].init.credentials, 'omit');
  assert.equal(seenCalls[0].init.referrerPolicy, 'no-referrer');
});

test('readClipboardImage blocks non-HTTP, credentials, loopback addresses, and harness origin', async () => {
  let fetchCalled = false;
  const h = createHarness({
    origin: 'http://192.168.1.50:3080',
    fetchImpl: async () => {
      fetchCalled = true;
      return new Response(new Uint8Array([1]), { status: 200 });
    },
  });

  const blocked = [
    'file:///etc/passwd',
    'data:image/png;base64,AAAA',
    'blob:https://example.com/1',
    'https://user:pass@cdn.example/pic.png',
    'http://127.0.0.1:8080/secret.png',
    'http://localhost:9999/secret.png',
    'http://sub.localhost/secret.png',
    'http://[::1]:3080/secret.png',
    'http://0.0.0.0:3080/secret.png',
    'http://192.168.1.50:3080/api/private',
  ];

  for (const url of blocked) {
    await assert.rejects(
      () => h.invoke(FILE_ACTIONS_IPC.readClipboardImage, url),
      /Invalid image URL/,
      `expected ${url} to be blocked`,
    );
  }
  assert.equal(fetchCalled, false);
});

test('readClipboardImage blocks redirects to loopback or harness origin and enforces size cap', async () => {
  const hRedirect = createHarness({
    fetchImpl: async () => new Response(null, {
      status: 302,
      headers: { location: 'http://127.0.0.1:3080/api/secret' },
    }),
  });
  await assert.rejects(
    () => hRedirect.invoke(FILE_ACTIONS_IPC.readClipboardImage, 'https://cdn.example/redirect'),
    /Invalid image URL/,
  );

  const prevMax = process.env.DSH_DESKTOP_IMAGE_READ_MAX_BYTES;
  process.env.DSH_DESKTOP_IMAGE_READ_MAX_BYTES = '8';
  try {
    const hCap = createHarness({
      fetchImpl: async () => new Response(new Uint8Array(16), {
        status: 200,
        headers: { 'content-type': 'image/png' },
      }),
    });
    await assert.rejects(
      () => hCap.invoke(FILE_ACTIONS_IPC.readClipboardImage, 'https://cdn.example/large.png'),
      /exceeds the download limit/,
    );
  } finally {
    if (prevMax === undefined) delete process.env.DSH_DESKTOP_IMAGE_READ_MAX_BYTES;
    else process.env.DSH_DESKTOP_IMAGE_READ_MAX_BYTES = prevMax;
  }
});

test('readClipboardImage aborts on main-frame navigation and releases listeners', async () => {
  let capturedSignal;
  const h = createHarness({
    fetchImpl: (_url, init) => new Promise((_resolve, reject) => {
      capturedSignal = init.signal;
      capturedSignal.addEventListener('abort', () => {
        reject(new DOMException('Aborted', 'AbortError'));
      }, { once: true });
    }),
  });

  const pending = h.invoke(FILE_ACTIONS_IPC.readClipboardImage, 'https://cdn.example/slow.png');
  h.webContents.emit('did-start-navigation', {}, `${h.origin}/next`, false, true);
  await assert.rejects(() => pending, /Aborted/);
  assert.equal(capturedSignal.aborted, true);
  assert.equal(h.win.listenerCount('closed'), 0);
  assert.equal(h.webContents.listenerCount('did-start-navigation'), 0);
  assert.equal(h.webContents.listenerCount('destroyed'), 0);
});
