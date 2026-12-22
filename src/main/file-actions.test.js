'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const EventEmitter = require('node:events');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { installFileActions } = require('./file-actions');
const { createDownloadCollisionHandler } = require('./download-path');

function setupFileActions(t, extra = {}) {
  const downloadsDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wisle-file-actions-'));
  t.after(() => fs.rmSync(downloadsDir, { recursive: true, force: true }));

  const handles = new Map();
  const ipcMain = { handle: (ch, fn) => handles.set(ch, fn), on() {} };
  const session = new EventEmitter();
  const mainFrame = { url: 'http://127.0.0.1:3080/' };
  const webContents = Object.assign(new EventEmitter(), {
    mainFrame,
    isDestroyed: () => false,
    downloadedUrls: [],
    downloadURL(url) {
      this.downloadedUrls.push(url);
      extra.onDownloadURL?.(url, this);
    },
  });
  const win = new EventEmitter();

  const dispose = installFileActions({
    ipcMain,
    app: { getPath: extra.getPath || (() => downloadsDir) },
    session,
    getView: () => ({ webContents }),
    getOrigin: () => 'http://127.0.0.1:3080',
    getWindow: () => win,
    fetchImpl: extra.fetchImpl,
    env: extra.env,
  });
  t.after(dispose);

  return {
    downloadsDir,
    handles,
    session,
    mainFrame,
    webContents,
    event: { sender: webContents, senderFrame: mainFrame },
  };
}

test('shell:file-save supports saveAs dialog options and defers cleanly from download-path collision handler', async (t) => {
  let saveDialogOpts = null;
  let collisionSetSavePathCalled = false;
  const fixture = setupFileActions(t, {
    onDownloadURL(url, wc) {
      const item = Object.assign(new EventEmitter(), {
        getURLChain: () => [url],
        getFilename: () => 'report.pdf',
        getMimeType: () => 'application/pdf',
        setSaveDialogOptions: (opts) => { saveDialogOpts = opts; },
        setSavePath: () => { collisionSetSavePathCalled = true; },
        getSavePath: () => path.join(fixture.downloadsDir, 'chosen.pdf'),
        cancel: () => {},
      });
      // Register the generic download-path collision handler too — it must ignore #dsh-download=.
      const collisionHandler = createDownloadCollisionHandler({ getPath: () => fixture.downloadsDir });
      collisionHandler({}, item);
      fixture.session.emit('will-download', {}, item, wc);
      item.emit('done', {}, 'completed');
    },
  });

  const save = fixture.handles.get('shell:file-save');
  const result = await save(fixture.event, {
    url: 'https://example.com/files/report.pdf',
    name: 'report.pdf',
    mediaType: 'application/pdf',
    mode: 'saveAs',
  });
  assert.deepEqual(result, { status: 'saved', path: path.join(fixture.downloadsDir, 'chosen.pdf') });
  assert.equal(collisionSetSavePathCalled, false, 'download-path collision handler must ignore #dsh-download=');
  assert.ok(saveDialogOpts && saveDialogOpts.defaultPath.endsWith('report.pdf'));
});

test('shell:file-save asks where to save when Windows cannot resolve Downloads', async (t) => {
  let proposed;
  const fixture = setupFileActions(t, {
    getPath() { throw new Error('Downloads unavailable'); },
    onDownloadURL(url, wc) {
      const item = Object.assign(new EventEmitter(), {
        getURLChain: () => [url],
        getFilename: () => 'notes.txt',
        setSaveDialogOptions: ({ defaultPath }) => { proposed = defaultPath; },
      });
      fixture.session.emit('will-download', {}, item, wc);
      item.emit('done', {}, 'cancelled');
    },
  });
  const result = await fixture.handles.get('shell:file-save')(fixture.event, {
    url: 'https://example.com/notes.txt', mode: 'download',
  });
  assert.equal(proposed, 'notes.txt');
  assert.deepEqual(result, { status: 'cancelled' });
});

test('shell:file-save reserves unique path in download mode and removes reserved file on cancel', async (t) => {
  let assignedPath = '';
  const fixture = setupFileActions(t, {
    onDownloadURL(url, wc) {
      const item = Object.assign(new EventEmitter(), {
        getURLChain: () => [url],
        getFilename: () => 'notes.txt',
        getMimeType: () => 'text/plain',
        setSaveDialogOptions: () => {},
        setSavePath: (dest) => { assignedPath = dest; },
        getSavePath: () => assignedPath,
        cancel: () => {},
      });
      fixture.session.emit('will-download', {}, item, wc);
      item.emit('done', {}, 'cancelled');
    },
  });

  // Pre-create notes.txt so collision numbering selects notes (1).txt.
  fs.writeFileSync(path.join(fixture.downloadsDir, 'notes.txt'), 'existing');
  const save = fixture.handles.get('shell:file-save');
  const result = await save(fixture.event, {
    url: 'https://example.com/notes.txt',
    name: 'notes.txt',
    mediaType: 'text/plain',
    mode: 'download',
  });
  assert.deepEqual(result, { status: 'cancelled' });
  assert.ok(assignedPath.endsWith('notes (1).txt'));
  assert.equal(fs.existsSync(assignedPath), false, 'reserved placeholder file must be removed on cancel');
});

test('shell:clipboard-image-read fetches cross-origin images and rejects loopback Harness origin and redirects', async (t) => {
  const pngBytes = new Uint8Array([0x89, 0x50, 0x4e, 0x47]);
  const fixture = setupFileActions(t, {
    fetchImpl: async (url) => {
      const href = String(url);
      if (href === 'https://cdn.example.com/pic.png') {
        return new Response(pngBytes, { status: 200, headers: { 'content-type': 'image/png' } });
      }
      if (href === 'https://cdn.example.com/redirect-to-loopback') {
        return new Response(null, { status: 302, headers: { location: 'http://localhost:3080/api/secret' } });
      }
      return new Response(null, { status: 404 });
    },
  });

  const readImage = fixture.handles.get('shell:clipboard-image-read');
  const ok = await readImage(fixture.event, 'https://cdn.example.com/pic.png');
  assert.equal(ok.mediaType, 'image/png');
  assert.deepEqual([...ok.bytes], [...pngBytes]);

  await assert.rejects(() => readImage(fixture.event, 'http://127.0.0.1:3080/secret.png'), /Invalid image URL/);
  await assert.rejects(() => readImage(fixture.event, 'http://localhost:3080/secret.png'), /Invalid image URL/);
  await assert.rejects(() => readImage(fixture.event, 'http://[::1]:3080/secret.png'), /Invalid image URL/);
  await assert.rejects(() => readImage(fixture.event, 'https://cdn.example.com/redirect-to-loopback'), /Invalid image URL/);
  await assert.rejects(() => readImage(fixture.event, 'file:///etc/passwd'), /Invalid image URL/);
});
