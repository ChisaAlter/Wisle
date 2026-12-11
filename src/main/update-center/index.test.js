'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');
const { gzipSync } = require('node:zlib');
const { planDelta } = require('./index');

function blockmap(checksums, sizes) {
  return gzipSync(JSON.stringify({ version: '2', files: [{ name: 'file', offset: 0, checksums, sizes }] }));
}

function fakeFetch(maps) {
  return async (url) => ({ ok: true, status: 200, arrayBuffer: async () => maps[url] });
}

test('planDelta counts only the blocks electron-updater would download', async () => {
  const maps = {
    'https://example.test/old.blockmap': blockmap(['a', 'b', 'c', 'd'], [100, 200, 300, 400]),
    'https://example.test/new.blockmap': blockmap(['a', 'x', 'c', 'y'], [100, 250, 300, 50]),
  };
  const result = await planDelta({ version: '9.9.9', blockmapUrl: 'https://example.test/new.blockmap' }, {
    updater: { differentialAvailability: async () => ({ ok: true, blockmapUrl: 'https://example.test/old.blockmap' }) },
    fetch: fakeFetch(maps),
  });
  assert.deepEqual(result, { ok: true, downloadBytes: 300 });
});

test('planDelta reports why a delta is unavailable instead of throwing', async () => {
  const result = await planDelta({ version: '9.9.9', blockmapUrl: 'x' }, {
    updater: { differentialAvailability: async () => ({ ok: false, reason: 'missing-base-release', message: 'no base' }) },
    fetch: async () => { throw new Error('must not fetch'); },
  });
  assert.deepEqual(result, { ok: false, reason: 'missing-base-release', message: 'no base' });
});

test('UpdateCenterWindow guards will-navigate/will-redirect and owns() validates mainFrame + page URL', () => {
  const { EventEmitter } = require('node:events');
  const path = require('node:path');
  const { pathToFileURL } = require('node:url');
  const { UpdateCenterWindow } = require('./ipc');
  const pageUrl = pathToFileURL(path.join(__dirname, '..', '..', 'renderer', 'update-center.html')).href;

  class FakeWin extends EventEmitter {
    constructor() {
      super();
      this.webContents = Object.assign(new EventEmitter(), {
        mainFrame: { url: `${pageUrl}?scheme=dark` },
      });
    }
    isDestroyed() { return false; }
    focus() {}
    destroy() {}
    loadURL() { return Promise.resolve(); }
  }

  const fakeWin = new FakeWin();
  const centerWin = new UpdateCenterWindow({
    overlays: { create: () => fakeWin },
    preload: 'preload.js',
    page: pageUrl,
    theme: () => ({ scheme: 'dark' }),
    isMaximized: () => false,
  });

  const parent = { isDestroyed: () => false };
  centerWin.open(parent);

  // Navigation guard rejects external / foreign file URLs and allows update-center.html
  for (const evName of ['will-navigate', 'will-redirect']) {
    let blocked = false;
    fakeWin.webContents.emit(evName, { preventDefault() { blocked = true; } }, 'https://evil.example/');
    assert.equal(blocked, true, `${evName} must block https`);
    let allowed = true;
    fakeWin.webContents.emit(evName, { preventDefault() { allowed = false; } }, `${pageUrl}?scheme=light`);
    assert.equal(allowed, true, `${evName} must allow update-center.html`);
  }

  assert.equal(centerWin.owns(fakeWin.webContents, fakeWin.webContents.mainFrame), true);
  assert.equal(centerWin.owns(fakeWin.webContents, null), false);
  assert.equal(centerWin.owns(fakeWin.webContents, undefined), false);
  assert.equal(centerWin.owns(fakeWin.webContents), false);
  assert.equal(centerWin.owns(fakeWin.webContents, { url: pageUrl }), false);
  assert.equal(centerWin.owns({ mainFrame: { url: pageUrl } }, { url: pageUrl }), false);
  fakeWin.webContents.isDestroyed = () => true;
  assert.equal(centerWin.owns(fakeWin.webContents, fakeWin.webContents.mainFrame), false);
  fakeWin.webContents.isDestroyed = () => false;
  fakeWin.webContents.mainFrame.url = 'https://evil.example/';
  assert.equal(centerWin.owns(fakeWin.webContents, fakeWin.webContents.mainFrame), false);
});

test('UpdateCenterWindow localizes window title and appends ?locale=en|zh query param', () => {
  const { EventEmitter } = require('node:events');
  const path = require('node:path');
  const { pathToFileURL } = require('node:url');
  const { UpdateCenterWindow } = require('./ipc');
  const pageUrl = pathToFileURL(path.join(__dirname, '..', '..', 'renderer', 'update-center.html')).href;

  for (const [locale, expectedTitle] of [['en', 'Updates'], ['zh', '更新']]) {
    let createdTitle = null;
    let loadedUrl = '';
    const fakeWin = Object.assign(new EventEmitter(), {
      webContents: Object.assign(new EventEmitter(), { mainFrame: { url: pageUrl } }),
      isDestroyed: () => false,
      focus: () => {},
      destroy: () => {},
      loadURL: (url) => { loadedUrl = url; return Promise.resolve(); },
    });
    const centerWin = new UpdateCenterWindow({
      overlays: {
        create: (_parent, _preload, title) => {
          createdTitle = title;
          return fakeWin;
        },
      },
      preload: 'preload.js',
      page: pageUrl,
      theme: () => ({ scheme: 'light' }),
      locale: () => locale,
      isMaximized: () => false,
    });
    centerWin.open({ isDestroyed: () => false });
    assert.equal(createdTitle, expectedTitle);
    const parsed = new URL(loadedUrl);
    assert.equal(parsed.searchParams.get('locale'), locale);
  }
});

test('registerUpdateCenterIpc enforces overlay/harness/launcher roles, boot rejection, and command allowlist across all 4 channels', async () => {
  const { EventEmitter } = require('node:events');
  const path = require('node:path');
  const { pathToFileURL } = require('node:url');
  const { IPC_ROLES } = require('../../shared/ipc-roles');
  const { UpdateCenterWindow, registerUpdateCenterIpc } = require('./ipc');
  const pageUrl = pathToFileURL(path.join(__dirname, '..', '..', 'renderer', 'update-center.html')).href;

  class FakeOverlayWin extends EventEmitter {
    constructor() {
      super();
      this.destroyed = false;
      this.closed = 0;
      this.focused = 0;
      this.webContents = Object.assign(new EventEmitter(), {
        mainFrame: { url: `${pageUrl}?scheme=dark` },
        isDestroyed: () => this.destroyed,
        send() {},
      });
    }
    isDestroyed() { return this.destroyed; }
    focus() { this.focused += 1; }
    close() { this.closed += 1; }
    destroy() { this.destroyed = true; }
    loadURL() { return Promise.resolve(); }
  }

  let overlayWin = null;
  const centerWindow = new UpdateCenterWindow({
    overlays: {
      create: () => {
        overlayWin = new FakeOverlayWin();
        return overlayWin;
      },
    },
    preload: 'preload.js',
    page: pageUrl,
    theme: () => ({ scheme: 'dark' }),
    isMaximized: () => false,
  });

  const parentMain = { id: 'main', isDestroyed: () => false };
  const parentLauncher = { id: 'launcher', isDestroyed: () => false };
  const openedParents = [];
  const commands = [];
  const snapshot = { phase: 'available', target: { version: '1.2.3', notes: 'notes' } };

  const handlers = new Map();
  const fakeIpc = {
    handle(ch, cb) { handlers.set(`invoke:${ch}`, cb); },
    on(ch, cb) { handlers.set(`send:${ch}`, cb); },
  };

  const harnessSender = { id: 'harness' };
  const launcherSender = { id: 'launcher' };
  const bootSender = { id: 'boot' };
  const unknownSender = { id: 'unknown' };

  const { dispose } = registerUpdateCenterIpc({
    ipcMain: fakeIpc,
    center: {
      snapshot: () => snapshot,
      subscribe: () => () => {},
      command: async (action, arg) => { commands.push([action, arg]); },
    },
    centerWindow,
    releaseNotes: {
      releaseNotesTabs: () => [{ id: 'notes', label: 'Notes', text: 'notes' }],
      plainReleaseNotes: (notes) => String(notes || ''),
    },
    authorize: (event) => {
      if (event?.sender === harnessSender) return IPC_ROLES.HARNESS;
      if (event?.sender === launcherSender) return IPC_ROLES.LAUNCHER;
      if (event?.sender === bootSender) return IPC_ROLES.BOOT;
      return null;
    },
    parentFor: (role) => {
      openedParents.push(role);
      if (role === IPC_ROLES.LAUNCHER) return parentLauncher;
      return parentMain;
    },
    surfaces: () => [],
  });

  const stateHandler = handlers.get('invoke:shell:update-center-state');
  const commandHandler = handlers.get('invoke:shell:update-center-command');
  const openHandler = handlers.get('invoke:shell:update-center-open');
  const closeHandler = handlers.get('invoke:shell:update-center-close');
  assert.ok(stateHandler && commandHandler && openHandler && closeHandler);

  const harnessEvent = { sender: harnessSender, senderFrame: { url: 'http://127.0.0.1:3080/' } };
  const launcherEvent = { sender: launcherSender, senderFrame: { url: 'file:///launcher.html' } };
  const bootEvent = { sender: bootSender, senderFrame: { url: 'file:///boot.html' } };
  const unknownEvent = { sender: unknownSender, senderFrame: { url: 'https://evil.example/' } };

  // Harness and launcher can query state and open the overlay; boot and unknown are rejected.
  const harnessState = stateHandler(harnessEvent);
  assert.equal(harnessState.phase, 'available');
  assert.equal(harnessState.target.notesTabs.length, 1);
  assert.equal(stateHandler(launcherEvent).phase, 'available');

  for (const bad of [bootEvent, unknownEvent]) {
    assert.throws(() => stateHandler(bad), (err) => err.code === 'ERR_DSH_IPC_SENDER');
    await assert.rejects(() => commandHandler(bad, 'check'), (err) => err.code === 'ERR_DSH_IPC_SENDER');
    assert.throws(() => openHandler(bad), (err) => err.code === 'ERR_DSH_IPC_SENDER');
    assert.throws(() => closeHandler(bad), (err) => err.code === 'ERR_DSH_IPC_SENDER');
  }

  // Open from harness creates the overlay window with parentFor('harness').
  const openedView = openHandler(harnessEvent);
  assert.equal(openedView.phase, 'available');
  assert.ok(overlayWin);
  assert.deepEqual(openedParents, [IPC_ROLES.HARNESS]);

  const overlayEvent = { sender: overlayWin.webContents, senderFrame: overlayWin.webContents.mainFrame };

  // Overlay mainFrame can read state, open (parentFor(null)), run commands, and close itself.
  assert.equal(stateHandler(overlayEvent).phase, 'available');
  openHandler(overlayEvent);
  assert.deepEqual(openedParents, [IPC_ROLES.HARNESS, null]);
  openHandler(launcherEvent);
  assert.deepEqual(openedParents, [IPC_ROLES.HARNESS, null, IPC_ROLES.LAUNCHER]);

  // openHandler(launcherEvent) recreated overlayWin for parentLauncher, so refresh overlay events.
  const currentOverlayEvent = { sender: overlayWin.webContents, senderFrame: overlayWin.webContents.mainFrame };
  const currentOverlayNullFrame = { sender: overlayWin.webContents, senderFrame: null };
  const currentOverlaySubFrame = { sender: overlayWin.webContents, senderFrame: { url: pageUrl } };

  // Stale destroyed overlay window must be rejected.
  assert.throws(() => stateHandler(overlayEvent), (err) => err.code === 'ERR_DSH_IPC_SENDER');

  // Overlay with null senderFrame or subframe must be rejected on all channels.
  for (const badOverlay of [currentOverlayNullFrame, currentOverlaySubFrame]) {
    assert.throws(() => stateHandler(badOverlay), (err) => err.code === 'ERR_DSH_IPC_SENDER');
    await assert.rejects(() => commandHandler(badOverlay, 'check'), (err) => err.code === 'ERR_DSH_IPC_SENDER');
    assert.throws(() => openHandler(badOverlay), (err) => err.code === 'ERR_DSH_IPC_SENDER');
    assert.throws(() => closeHandler(badOverlay), (err) => err.code === 'ERR_DSH_IPC_SENDER');
  }

  // Command allowlist: valid commands forward to center.command; unknown commands reject without forwarding.
  const afterCheck = await commandHandler(harnessEvent, 'check');
  assert.equal(afterCheck.phase, 'available');
  await commandHandler(launcherEvent, 'setRoute', { route: 'mirror' });
  await commandHandler(currentOverlayEvent, 'pause');
  assert.deepEqual(commands, [['check', undefined], ['setRoute', { route: 'mirror' }], ['pause', undefined]]);

  await assert.rejects(
    () => commandHandler(harnessEvent, 'bogus'),
    /unknown update command bogus/,
  );
  assert.equal(commands.length, 3);

  // Close is strictly overlay-only: harness and launcher are rejected; overlay succeeds.
  assert.throws(() => closeHandler(harnessEvent), (err) => err.code === 'ERR_DSH_IPC_SENDER');
  assert.throws(() => closeHandler(launcherEvent), (err) => err.code === 'ERR_DSH_IPC_SENDER');
  assert.equal(overlayWin.closed, 0);

  closeHandler(currentOverlayEvent);
  assert.equal(overlayWin.closed, 1);

  dispose();
});
