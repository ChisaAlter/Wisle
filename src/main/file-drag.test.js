'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const {
  createWorkspaceDragResourceResolver,
  installDesktopFileDrag,
} = require('./file-drag');
const { createWorkspaceAuthority } = require('./workspace-authority');

function makeTempDir(t, prefix) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test('installDesktopFileDrag prepares bytes, starts native drag, and cleans up temp files on release/dispose', async (t) => {
  const tempRoot = makeTempDir(t, 'wisle-file-drag-temp-');
  const handles = new Map();
  const removed = [];
  const ipcMain = {
    handle: (ch, fn) => handles.set(ch, fn),
    removeHandler: (ch) => removed.push(ch),
    on() {},
  };
  const mainFrame = { url: 'http://127.0.0.1:3080/' };
  const startedDrags = [];
  const webContents = {
    mainFrame,
    isDestroyed: () => false,
    startDrag: (payload) => { startedDrags.push(payload); },
  };
  const event = { sender: webContents, senderFrame: mainFrame };

  const dispose = installDesktopFileDrag({
    ipcMain,
    app: {
      getPath: () => tempRoot,
      getFileIcon: async () => ({ isMockIcon: true }),
    },
    getView: () => ({ webContents }),
    getOrigin: () => 'http://127.0.0.1:3080',
    resolveResource: async () => null,
  });

  const prepare = handles.get('shell:file-drag-prepare');
  const start = handles.get('shell:file-drag-start');
  const release = handles.get('shell:file-drag-release');

  // Prepare & start a bytes payload.
  const payload = new Uint8Array(Buffer.from('hello drag'));
  const handle1 = await prepare(event, { kind: 'bytes', bytes: payload, name: 'hello.txt', mediaType: 'text/plain' }, 'req-1');
  assert.equal(typeof handle1, 'string');
  assert.equal(await start(event, handle1), true);
  assert.equal(startedDrags.length, 1);
  assert.ok(startedDrags[0].file.endsWith('hello.txt'));
  assert.equal(fs.readFileSync(startedDrags[0].file, 'utf8'), 'hello drag');

  // Prepare & release an unused bytes payload — temp dir must be cleaned up immediately.
  const handle2 = await prepare(event, { kind: 'bytes', bytes: payload, name: 'unused.txt', mediaType: 'text/plain' }, 'req-2');
  assert.equal(typeof handle2, 'string');
  await release(event, handle2);
  assert.equal(await start(event, handle2), false);

  // Dispose cleans up all remaining temp directories and removes IPC handlers.
  await dispose();
  assert.equal(fs.readdirSync(tempRoot).length, 0, 'all temporary drag directories must be removed on dispose');
  assert.equal(removed.length, 4);
});

test('installDesktopFileDrag borrows authorized workspace resources and refuses traversal or mismatched hashes', async (t) => {
  const tempRoot = makeTempDir(t, 'wisle-file-drag-temp-');
  const workspaceDir = makeTempDir(t, 'wisle-file-drag-ws-');
  const outsideDir = makeTempDir(t, 'wisle-file-drag-out-');

  const docPath = path.join(workspaceDir, 'notes.md');
  const docBody = Buffer.from('# Workspace doc\n');
  fs.writeFileSync(docPath, docBody);
  const docSha256 = crypto.createHash('sha256').update(docBody).digest('hex');

  const outsidePath = path.join(outsideDir, 'secret.md');
  fs.writeFileSync(outsidePath, 'secret');

  const authority = createWorkspaceAuthority({ workspace: workspaceDir });
  const resolveResource = createWorkspaceDragResourceResolver({
    getWorkspaceAuthority: () => authority,
  });

  const handles = new Map();
  const ipcMain = { handle: (ch, fn) => handles.set(ch, fn), removeHandler() {}, on() {} };
  const mainFrame = { url: 'http://127.0.0.1:3080/' };
  const startedDrags = [];
  const webContents = {
    mainFrame,
    isDestroyed: () => false,
    startDrag: (payload) => { startedDrags.push(payload); },
  };
  const event = { sender: webContents, senderFrame: mainFrame };

  const dispose = installDesktopFileDrag({
    ipcMain,
    app: { getPath: () => tempRoot, getFileIcon: async () => ({ isMockIcon: true }) },
    getView: () => ({ webContents }),
    getOrigin: () => 'http://127.0.0.1:3080',
    resolveResource,
  });
  t.after(() => dispose());

  const prepare = handles.get('shell:file-drag-prepare');
  const start = handles.get('shell:file-drag-start');

  // Authorized session resource succeeds and drags original file without deleting it on dispose.
  const handle = await prepare(event, {
    kind: 'resource',
    address: 'dsh-resource://file/session/s-1/notes.md',
    name: 'notes.md',
    mediaType: 'text/markdown',
    sha256: docSha256,
    size: docBody.byteLength,
  }, 'req-res-ok');
  assert.equal(typeof handle, 'string');
  assert.equal(await start(event, handle), true);
  assert.equal(startedDrags[0].file, fs.realpathSync(docPath));

  // Traversal outside workspace returns undefined (never borrows outside files).
  const escaped = await prepare(event, {
    kind: 'resource',
    address: `dsh-resource://file/session/s-1/${encodeURIComponent(path.relative(workspaceDir, outsidePath))}`,
    name: 'secret.md',
    mediaType: 'text/markdown',
  }, 'req-res-escape');
  assert.equal(escaped, undefined);

  // Mismatched sha256 returns undefined.
  const badHash = await prepare(event, {
    kind: 'resource',
    address: 'dsh-resource://file/session/s-1/notes.md',
    name: 'notes.md',
    mediaType: 'text/markdown',
    sha256: '0'.repeat(64),
  }, 'req-res-badhash');
  assert.equal(badHash, undefined);

  await dispose();
  assert.equal(fs.existsSync(docPath), true, 'borrowed workspace file must never be deleted on dispose');
});
