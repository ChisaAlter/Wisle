'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { pathToFileURL } = require('node:url');

const { createShortcutService, ariaToAccelerator, CHANNELS } = require('./shortcuts');

const PROTOCOL_URL = pathToFileURL(path.join(
  __dirname, 'shortcuts-protocol.mjs',
)).href;

const DEFINITIONS = [
  {
    id: 'workspace.add',
    defaults: { 'desktop:windows': { code: 'KeyO', modifiers: ['primary'] } },
  },
  {
    id: 'settings.open',
    defaults: { 'desktop:windows': { code: 'Comma', modifiers: ['primary'] } },
  },
  {
    id: 'surfaces.toggle',
    defaults: { 'desktop:windows': { code: 'Backslash', modifiers: ['primary'] } },
  },
];

function tmpDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dshd-shortcuts-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function fakeIpc() {
  const handlers = new Map();
  return {
    handle(channel, fn) { handlers.set(channel, fn); },
    removeHandler(channel) { handlers.delete(channel); },
    handlers,
  };
}

function fakeWindow() {
  const listeners = new Map();
  return {
    closedCount: 0,
    isDestroyed: () => false,
    isFocused: () => true,
    isEnabled: () => true,
    close() { this.closedCount += 1; },
    on(name, fn) { listeners.set(name, fn); },
    off(name) { listeners.delete(name); },
  };
}

function fakeContents(origin) {
  const listeners = new Map();
  const contents = {
    mainFrame: { url: `${origin}/`, parent: null, name: '' },
    focusedFrame: null,
    sent: [],
    ignoredMenuShortcuts: false,
    isDestroyed: () => false,
    send(channel, payload) { this.sent.push({ channel, payload }); },
    setIgnoreMenuShortcuts(value) { this.ignoredMenuShortcuts = value; },
    on(name, fn) { listeners.set(name, [...(listeners.get(name) ?? []), fn]); },
    once(name, fn) { listeners.set(name, [...(listeners.get(name) ?? []), fn]); },
    off(name, fn) { listeners.set(name, (listeners.get(name) ?? []).filter((item) => item !== fn)); },
    emit(name, ...args) { for (const fn of listeners.get(name) ?? []) fn(...args); },
  };
  contents.focusedFrame = contents.mainFrame;
  return contents;
}

async function createService(t, { origin = 'http://127.0.0.1:4180', platform = 'windows' } = {}) {
  const protocol = await import(PROTOCOL_URL);
  const userData = tmpDir(t);
  const ipc = fakeIpc();
  const win = fakeWindow();
  const contents = fakeContents(origin);
  const view = { webContents: contents };
  const overlay = { revision: 0, blocked: false };
  const menuCalls = [];
  const service = createShortcutService({
    ipcMain: ipc,
    userData,
    platform,
    getView: () => view,
    getWindow: () => win,
    getOrigin: () => origin,
    overlayInput: () => overlay,
    onMenuChanged: () => menuCalls.push(Date.now()),
    protocol,
  });
  const event = { sender: contents, senderFrame: contents.mainFrame };
  const inputEvent = () => {
    let prevented = false;
    return { preventDefault: () => { prevented = true; }, get defaultPrevented() { return prevented; } };
  };
  return { service, ipc, win, contents, view, overlay, menuCalls, event, inputEvent, userData, origin };
}

const keydown = (code, opts = {}) => ({
  type: 'keyDown', code, key: code, control: false, alt: false, shift: false, meta: false,
  isAutoRepeat: false, isComposing: false, modifiers: [], ...opts,
});

test('Mac native redo reaches the editor without registry interception and respects input guards', async (t) => {
  const b = await createService(t, { platform: 'macos' });
  t.after(() => b.service.dispose());
  const sent = [];
  b.contents.focus = () => {};
  b.contents.sendInputEvent = input => sent.push(input);
  assert.equal(b.service.sendEditingKey('Z', ['meta', 'shift']), true);
  assert.deepEqual(sent, [
    { type: 'keyDown', keyCode: 'Z', modifiers: ['meta', 'shift'] },
    { type: 'keyUp', keyCode: 'Z', modifiers: ['meta', 'shift'] },
  ]);
  b.overlay.blocked = true;
  assert.equal(b.service.sendEditingKey('Z', ['meta', 'shift']), true);
  assert.equal(sent.length, 2);
  b.win.isFocused = () => false;
  assert.equal(b.service.sendEditingKey('Z', ['meta', 'shift']), false);
  assert.equal(sent.length, 2, 'launcher and other windows keep their native editing owner');
});

test('get serves defaults when no device file exists', async (t) => {
  const { service, ipc, event, userData } = await createService(t);
  const snapshot = await ipc.handlers.get(CHANNELS.get)(event, DEFINITIONS, null);
  assert.equal(snapshot.status, 'ready');
  assert.equal(snapshot.usingDefaults, true);
  assert.equal(fs.existsSync(path.join(userData, 'keybindings.json')), false);
  assert.ok(service.currentRevision());
});

test('get migrates a valid web document once, keeping a receipt', async (t) => {
  const { ipc, event, userData } = await createService(t);
  const webRaw = JSON.stringify({
    schemaVersion: 1,
    profiles: { 'web:windows': { 'workspace.add': { code: 'KeyP', modifiers: ['primary'] } } },
  });
  const snapshot = await ipc.handlers.get(CHANNELS.get)(event, DEFINITIONS, webRaw);
  assert.equal(snapshot.status, 'ready');
  const migrated = JSON.parse(fs.readFileSync(path.join(userData, 'keybindings.json'), 'utf8'));
  assert.equal(migrated.profiles['web:windows']['workspace.add'].code, 'KeyP');
  const receipt = JSON.parse(fs.readFileSync(path.join(userData, 'keybindings-migration.json'), 'utf8'));
  assert.equal(receipt.target, 'keybindings.json');
});

test('get never overwrites an existing device file with web state', async (t) => {
  const { ipc, event, userData } = await createService(t);
  const existing = JSON.stringify({ schemaVersion: 2, profiles: { 'desktop:windows': {} } });
  fs.writeFileSync(path.join(userData, 'keybindings.json'), existing);
  const webRaw = JSON.stringify({ schemaVersion: 1, profiles: { 'web:windows': { 'workspace.add': { code: 'KeyP', modifiers: ['primary'] } } } });
  await ipc.handlers.get(CHANNELS.get)(event, DEFINITIONS, webRaw);
  assert.equal(fs.readFileSync(path.join(userData, 'keybindings.json'), 'utf8'), existing);
  assert.equal(fs.existsSync(path.join(userData, 'keybindings-migration.json')), false);
});

test('get ignores an invalid web payload', async (t) => {
  const { ipc, event, userData } = await createService(t);
  await ipc.handlers.get(CHANNELS.get)(event, DEFINITIONS, '{"schemaVersion":9}');
  assert.equal(fs.existsSync(path.join(userData, 'keybindings.json')), false);
});

test('edit persists a user binding and stale revisions are rejected', async (t) => {
  const { service, ipc, event, userData } = await createService(t);
  const snapshot = await ipc.handlers.get(CHANNELS.get)(event, DEFINITIONS, null);
  const stale = await ipc.handlers.get(CHANNELS.edit)(
    event, { type: 'set', id: 'workspace.add', binding: { code: 'KeyP', modifiers: ['primary'] } }, 'wrong-revision');
  assert.equal(stale.status, 'stale');
  const saved = await ipc.handlers.get(CHANNELS.edit)(
    event, { type: 'set', id: 'workspace.add', binding: { code: 'KeyP', modifiers: ['primary'] } }, snapshot.revision);
  assert.equal(saved.status, 'saved');
  const written = JSON.parse(fs.readFileSync(path.join(userData, 'keybindings.json'), 'utf8'));
  assert.equal(written.profiles['desktop:windows']['workspace.add'].code, 'KeyP');
  assert.equal(service.acceleratorFor('workspace.add'), 'CmdOrCtrl+P');
  const cleared = await ipc.handlers.get(CHANNELS.edit)(
    event, { type: 'set', id: 'workspace.add', binding: null }, saved.snapshot.revision);
  assert.equal(cleared.status, 'saved');
  // An unbound command owns no menu keycap; the menu must not show one.
  assert.equal(service.acceleratorFor('workspace.add'), undefined);
});

test('bound chords suppress native menu accelerators; unbound keys do not', async (t) => {
  const { service, ipc, event, contents, inputEvent } = await createService(t);
  service.attach({ webContents: contents });
  await ipc.handlers.get(CHANNELS.get)(event, DEFINITIONS, null);
  contents.emit('before-input-event', inputEvent(), keydown('KeyO', { control: true }));
  assert.equal(contents.ignoredMenuShortcuts, true);
  contents.emit('before-input-event', inputEvent(), keydown('KeyZ', { control: true }));
  assert.equal(contents.ignoredMenuShortcuts, false);
});

test('overlay blocking swallows input; untrusted senders are rejected', async (t) => {
  const { service, ipc, event, contents, overlay, inputEvent } = await createService(t);
  service.attach({ webContents: contents });
  await ipc.handlers.get(CHANNELS.get)(event, DEFINITIONS, null);
  overlay.blocked = true;
  const evt = inputEvent();
  contents.emit('before-input-event', evt, keydown('KeyO', { control: true }));
  assert.equal(evt.defaultPrevented, true);
  assert.equal(contents.ignoredMenuShortcuts, true);
  overlay.blocked = false;
  await assert.rejects(() => ipc.handlers.get(CHANNELS.get)(
    { sender: contents, senderFrame: { url: 'https://evil.example/' } }, DEFINITIONS, null), /rejected/);
});

test('recording suppresses menu shortcuts and menu dispatch honors it', async (t) => {
  const { service, ipc, event, contents } = await createService(t);
  service.attach({ webContents: contents });
  await ipc.handlers.get(CHANNELS.get)(event, DEFINITIONS, null);
  ipc.handlers.get(CHANNELS.recording)(event, true);
  assert.equal(contents.ignoredMenuShortcuts, true);
  assert.equal(service.dispatchMenuCommand('workspace.add'), false);
  ipc.handlers.get(CHANNELS.recording)(event, false);
  assert.equal(service.dispatchMenuCommand('workspace.add'), true);
  const input = contents.sent.find((entry) => entry.channel === CHANNELS.input);
  assert.equal(input.payload.kind, 'menu');
  assert.equal(input.payload.commandId, 'workspace.add');
});

test('closeWindow requires the accepted revision', async (t) => {
  const { ipc, event, win } = await createService(t);
  const snapshot = await ipc.handlers.get(CHANNELS.get)({}, {}, null).catch(() => null);
  assert.equal(snapshot, null); // sender assertion
});

test('closeWindow honors revision and focus state', async (t) => {
  const { ipc, event, win } = await createService(t);
  const snapshot = await ipc.handlers.get(CHANNELS.get)(event, DEFINITIONS, null);
  ipc.handlers.get(CHANNELS.closeWindow)(event, 'stale-revision');
  assert.equal(win.closedCount, 0);
  ipc.handlers.get(CHANNELS.closeWindow)(event, snapshot.revision);
  assert.equal(win.closedCount, 1);
});

test('ariaToAccelerator maps aria strings to Electron tokens', () => {
  assert.equal(ariaToAccelerator('Control+O'), 'CmdOrCtrl+O');
  assert.equal(ariaToAccelerator('Control+Shift+P'), 'CmdOrCtrl+Shift+P');
  assert.equal(ariaToAccelerator('Control+,'), 'CmdOrCtrl+,');
  assert.equal(ariaToAccelerator(undefined), undefined);
});

test('macOS keeps physical Control distinct from Command in native accelerators', () => {
  assert.equal(ariaToAccelerator('Meta+O', 'macos'), 'Command+O');
  assert.equal(ariaToAccelerator('Control+O', 'macos'), 'Control+O');
  assert.equal(ariaToAccelerator('Control+Meta+Shift+P', 'macos'), 'Control+Command+Shift+P');
  assert.equal(ariaToAccelerator('Meta+Alt+,', 'macos'), 'Command+Alt+,');
  assert.equal(ariaToAccelerator('Control+O', 'windows'), 'CmdOrCtrl+O');
  assert.equal(ariaToAccelerator('Meta+O', 'linux'), 'Super+O');
});

test('Mac registry keycaps and native dispatch agree for Command and Control bindings', async t => {
  const { service, ipc, event, contents, inputEvent } = await createService(t, { platform: 'macos' });
  service.attach({ webContents: contents });
  await ipc.handlers.get(CHANNELS.get)(event, [
    { id: 'workspace.add', defaults: { 'desktop:macos': { code: 'KeyO', modifiers: ['primary'] } } },
    { id: 'custom.control', defaults: { 'desktop:macos': { code: 'KeyO', modifiers: ['control'] } } },
  ], null);
  assert.equal(service.acceleratorFor('workspace.add'), 'Command+O');
  assert.equal(service.acceleratorFor('custom.control'), 'Control+O');
  for (const modifier of ['meta', 'control']) {
    const evt = inputEvent();
    contents.emit('before-input-event', evt, keydown('KeyO', { [modifier]: true }));
    assert.equal(evt.defaultPrevented, true, modifier);
    const last = contents.sent.filter(item => item.channel === CHANNELS.input).at(-1);
    assert.ok(last, modifier);
    assert.equal(last.payload.code, 'KeyO');
    assert.equal(last.payload.meta, modifier === 'meta');
    assert.equal(last.payload.control, modifier === 'control');
  }
});

test('native-first: bound keys inside a focused iframe are intercepted and dispatched', async (t) => {
  const { service, ipc, event, contents, inputEvent } = await createService(t);
  service.attach({ webContents: contents });
  await ipc.handlers.get(CHANNELS.get)(event, DEFINITIONS, null);
  contents.focusedFrame = { url: `${'http://127.0.0.1:4180'}/frame`, parent: contents.mainFrame, name: 'dsh-sidebar-x' };
  const evt = inputEvent();
  contents.emit('before-input-event', evt, keydown('KeyO', { control: true }));
  assert.equal(evt.defaultPrevented, true);
  const input = contents.sent.find((entry) => entry.channel === CHANNELS.input);
  assert.equal(input.payload.kind, 'iframe');
  assert.equal(input.payload.frameName, 'dsh-sidebar-x');
  assert.equal(input.payload.code, 'KeyO');
});

test('native-first: unbound iframe keys stay with the guest; main-frame bound keys intercept as keyboard', async (t) => {
  const { service, ipc, event, contents, inputEvent } = await createService(t);
  service.attach({ webContents: contents });
  await ipc.handlers.get(CHANNELS.get)(event, DEFINITIONS, null);
  contents.focusedFrame = { url: 'http://127.0.0.1:4180/frame', parent: contents.mainFrame, name: 'guest' };
  const evt = inputEvent();
  contents.emit('before-input-event', evt, keydown('KeyZ', { control: true }));
  assert.equal(evt.defaultPrevented, false); // unbound: guest keeps it
  contents.focusedFrame = contents.mainFrame;
  const evt2 = inputEvent();
  contents.emit('before-input-event', evt2, keydown('KeyO', { control: true }));
  // Upstream priority: an accepted binding is intercepted on the main frame
  // too — the vendored DOM dispatcher arbitrates region/modal after delivery.
  assert.equal(evt2.defaultPrevented, true);
  const input = contents.sent.find((entry) => entry.channel === CHANNELS.input);
  assert.equal(input.payload.kind, 'keyboard');
  assert.equal(input.payload.frameName, '');
  assert.equal(input.payload.code, 'KeyO');
});

test('shortcuts IPC handles null getView/getWindow, empty getOrigin, and port-prefix collisions safely', async (t) => {
  const protocol = await import(PROTOCOL_URL);
  const userData = tmpDir(t);
  const ipc = fakeIpc();
  const contents = fakeContents('http://127.0.0.1:41801');
  let currentView = null;
  let currentWindow = null;
  let currentOrigin = '';
  const service = createShortcutService({
    ipcMain: ipc,
    userData,
    platform: 'windows',
    getView: () => currentView,
    getWindow: () => currentWindow,
    getOrigin: () => currentOrigin,
    protocol,
  });
  t.after(() => service.dispose());
  const getHandler = ipc.handlers.get(CHANNELS.get);
  const closeHandler = ipc.handlers.get(CHANNELS.closeWindow);
  await assert.rejects(() => getHandler({ sender: contents, senderFrame: contents.mainFrame }, DEFINITIONS, null), /rejected sender/);
  assert.equal(service.dispatchMenuCommand('workspace.add'), false);
  currentView = { webContents: contents };
  await assert.rejects(() => getHandler({ sender: contents, senderFrame: contents.mainFrame }, DEFINITIONS, null), /rejected sender/);
  currentOrigin = 'http://127.0.0.1:4180';
  await assert.rejects(() => getHandler({ sender: contents, senderFrame: contents.mainFrame }, DEFINITIONS, null), /rejected sender/);
  contents.mainFrame.url = 'http://127.0.0.1:4180/chat';
  await getHandler({ sender: contents, senderFrame: contents.mainFrame }, DEFINITIONS, null);
  await closeHandler({ sender: contents, senderFrame: contents.mainFrame }, '0');
});

test('matchesMenuKey suppresses native menu accelerators by character on non-QWERTY layouts and rebound bindings', async (t) => {
  const { service, ipc, event, contents, inputEvent } = await createService(t, { platform: 'macos' });
  t.after(() => service.dispose());
  service.attach({ webContents: contents });
  const defs = [
    { id: 'page.close', defaults: { 'desktop:macos': { code: 'KeyW', modifiers: ['primary'] } } },
    { id: 'settings.open', defaults: { 'desktop:macos': { code: 'Comma', modifiers: ['primary'] } } },
    { id: 'workspace.add', defaults: { 'desktop:macos': { code: 'KeyO', modifiers: ['primary'] } } },
  ];
  const snapshot = await ipc.handlers.get(CHANNELS.get)(event, defs, null);

  // AZERTY layout: physical KeyZ emits 'w' with Meta; code differs from KeyW, but character matches menu accelerator.
  contents.emit('before-input-event', inputEvent(), keydown('KeyZ', { key: 'w', meta: true }));
  assert.equal(contents.ignoredMenuShortcuts, true);

  // Single-character punctuation accelerator (Command+,) matched by character on non-QWERTY physical key.
  contents.emit('before-input-event', inputEvent(), keydown('KeyM', { key: ',', meta: true }));
  assert.equal(contents.ignoredMenuShortcuts, true);

  // Non-matching character or wrong modifier does not suppress menu shortcuts.
  contents.emit('before-input-event', inputEvent(), keydown('KeyZ', { key: 'z', meta: true }));
  assert.equal(contents.ignoredMenuShortcuts, false);
  contents.emit('before-input-event', inputEvent(), keydown('KeyZ', { key: 'w', control: true }));
  assert.equal(contents.ignoredMenuShortcuts, false);

  // Rebinding workspace.add to Digit2 updates menuBindings so character '2' is suppressed and old 'o' is not.
  const saved = await ipc.handlers.get(CHANNELS.edit)(
    event,
    { type: 'set', id: 'workspace.add', binding: { code: 'Digit2', modifiers: ['primary'] } },
    snapshot.revision,
  );
  assert.equal(saved.status, 'saved');
  contents.emit('before-input-event', inputEvent(), keydown('KeyX', { key: '2', meta: true }));
  assert.equal(contents.ignoredMenuShortcuts, true);
  contents.emit('before-input-event', inputEvent(), keydown('KeyX', { key: 'o', meta: true }));
  assert.equal(contents.ignoredMenuShortcuts, false);
});

test('isInputBlocked reflects focused Harness window recording and overlay state only', async (t) => {
  const { service, ipc, event, win, overlay } = await createService(t, { platform: 'macos' });
  t.after(() => service.dispose());
  await ipc.handlers.get(CHANNELS.get)(event, DEFINITIONS, null);
  assert.equal(service.isInputBlocked(), false);

  ipc.handlers.get(CHANNELS.recording)(event, true);
  assert.equal(service.isInputBlocked(), true);
  win.isFocused = () => false;
  assert.equal(service.isInputBlocked(), false);

  win.isFocused = () => true;
  ipc.handlers.get(CHANNELS.recording)(event, false);
  assert.equal(service.isInputBlocked(), false);
  overlay.blocked = true;
  assert.equal(service.isInputBlocked(), true);
  overlay.blocked = false;
  assert.equal(service.isInputBlocked(), false);
});

test('destroying a recording view releases the menu and invalidates its command revision', async (t) => {
  const { service, ipc, contents, view, event } = await createService(t);
  t.after(() => service.dispose());
  service.attach(view);
  await ipc.handlers.get(CHANNELS.get)(event, DEFINITIONS, null);
  ipc.handlers.get(CHANNELS.recording)(event, true);
  assert.equal(service.isInputBlocked(), true);
  contents.isDestroyed = () => true;
  contents.emit('destroyed');
  assert.equal(service.isInputBlocked(), false);
  assert.equal(service.currentRevision(), undefined);
  assert.equal(service.acceleratorFor('workspace.add'), undefined);
});

test('a replacement view exclusively owns input even if the old contents close later', async (t) => {
  const { service, ipc, contents, view, event, inputEvent, origin } = await createService(t);
  t.after(() => service.dispose());
  const release = service.attach(view);
  await ipc.handlers.get(CHANNELS.get)(event, DEFINITIONS, null);
  const next = fakeContents(origin);
  view.webContents = next;
  service.attach(view);
  assert.equal(service.dispatchMenuCommand('workspace.add'), false);
  const accepted = await ipc.handlers.get(CHANNELS.get)({ sender: next, senderFrame: next.mainFrame }, DEFINITIONS, null);
  contents.emit('before-input-event', inputEvent(), keydown('KeyO', { control: true }));
  contents.emit('did-start-navigation', { isMainFrame: true, isSameDocument: false });
  contents.emit('destroyed');
  release();
  assert.equal(service.currentRevision(), accepted.revision);
  assert.equal(next.sent.some(({ channel }) => channel === CHANNELS.input), false);
  next.emit('before-input-event', inputEvent(), keydown('KeyO', { control: true }));
  assert.equal(next.sent.filter(({ channel }) => channel === CHANNELS.input).length, 1);
});

test('the catalog cannot become active after its view closes during protocol startup', async (t) => {
  const { service, ipc, contents, view, event } = await createService(t);
  t.after(() => service.dispose());
  service.attach(view);
  const reading = ipc.handlers.get(CHANNELS.get)(event, DEFINITIONS, null);
  contents.isDestroyed = () => true;
  contents.emit('destroyed');
  await assert.rejects(reading, /rejected sender/);
  assert.equal(service.currentRevision(), undefined);
});

test('disposing the bridge retires native commands and never unregisters its replacement', async (t) => {
  const { service, ipc, contents, view, event } = await createService(t);
  service.attach(view);
  await ipc.handlers.get(CHANNELS.get)(event, DEFINITIONS, null);
  assert.equal(service.dispatchMenuCommand('workspace.add'), true);
  const sent = contents.sent.length;
  service.dispose();
  assert.equal(service.currentRevision(), undefined);
  assert.equal(service.acceleratorFor('workspace.add'), undefined);
  assert.equal(service.dispatchMenuCommand('workspace.add'), false);
  assert.equal(service.sendEditingKey('Z', ['meta', 'shift']), false);
  assert.equal(contents.sent.length, sent);
  assert.equal(ipc.handlers.size, 0);
  const replacement = () => {};
  ipc.handle(CHANNELS.get, replacement);
  service.dispose();
  assert.equal(ipc.handlers.get(CHANNELS.get), replacement);
});

test('a disposed bridge cannot migrate a catalog queued during startup', async (t) => {
  const { service, ipc, view, event, userData } = await createService(t);
  service.attach(view);
  const raw = JSON.stringify({ schemaVersion: 1, profiles: {} });
  const pending = ipc.handlers.get(CHANNELS.get)(event, DEFINITIONS, raw);
  service.dispose();
  await assert.rejects(pending, /rejected sender/);
  assert.deepEqual(fs.readdirSync(userData), []);
});

test('reading the same shortcuts twice keeps the menu and accepts the latest revision', async (t) => {
  const { service, ipc, view, event, menuCalls } = await createService(t);
  t.after(() => service.dispose());
  service.attach(view);
  const read = ipc.handlers.get(CHANNELS.get);
  const first = await read(event, DEFINITIONS, null);
  const latest = await read(event, DEFINITIONS, null);
  assert.notEqual(latest.revision, first.revision);
  assert.equal(service.currentRevision(), latest.revision);
  assert.equal(menuCalls.length, 1);
});

const PAIR = [{ id: 'application.pair', defaults: {
  'desktop:windows': { code: 'KeyJ', secondCode: 'KeyK', modifiers: ['control'] },
} }];

test('a two-key chord delivers one command and passes the release of its first key back to the editor', async (t) => {
  const { service, ipc, contents, view, event, inputEvent } = await createService(t);
  t.after(() => service.dispose());
  service.attach(view);
  await ipc.handlers.get(CHANNELS.get)(event, PAIR, null);
  function send(code, options) {
    const evt = inputEvent();
    contents.emit('before-input-event', evt, keydown(code, { control: true, ...options }));
    return evt.defaultPrevented;
  }
  assert.equal(send('KeyK'), false);
  assert.equal(send('KeyJ'), true);
  assert.equal(send('KeyK', { isAutoRepeat: true }), true);
  assert.equal(send('KeyJ', { isAutoRepeat: true }), true);
  assert.equal(send('KeyJ', { type: 'keyUp' }), true);
  assert.equal(send('KeyK', { type: 'keyUp' }), false);
  const inputs = contents.sent.filter(({ channel }) => channel === CHANNELS.input);
  assert.equal(inputs.length, 1);
  assert.equal(inputs[0].payload.code, 'KeyJ');
  assert.equal(inputs[0].payload.secondCode, 'KeyK');
});

for (const interruption of ['blur', 'overlay', 'recording', 'composition', 'frame', 'new definitions']) {
  test(`a held shortcut key cannot survive ${interruption}`, async (t) => {
    const { service, ipc, contents, view, event, inputEvent, overlay } = await createService(t);
    t.after(() => service.dispose());
    service.attach(view);
    await ipc.handlers.get(CHANNELS.get)(event, PAIR, null);
    const send = (code, options) => contents.emit('before-input-event', inputEvent(), keydown(code, { control: true, ...options }));
    send('KeyJ');
    switch (interruption) {
      case 'blur': contents.emit('blur'); break;
      case 'overlay':
        overlay.blocked = true;
        send('KeyA');
        overlay.blocked = false;
        break;
      case 'recording':
        ipc.handlers.get(CHANNELS.recording)(event, true);
        ipc.handlers.get(CHANNELS.recording)(event, false);
        break;
      case 'composition': send('KeyA', { isComposing: true }); break;
      case 'frame': contents.focusedFrame = { name: 'text', parent: contents.mainFrame }; break;
      case 'new definitions': await ipc.handlers.get(CHANNELS.get)(event, PAIR, null); break;
    }
    send('KeyK');
    assert.equal(contents.sent.some(({ channel }) => channel === CHANNELS.input), false);
  });
}

test('a guest lease delivers only focused input and is released along with its owner', async (t) => {
  const { service, ipc, contents, view, event, inputEvent } = await createService(t);
  t.after(() => service.dispose());
  const release = service.attach(view);
  const guest = fakeContents('https://preview.example');
  guest.isFocused = () => false;
  service.attachGuest(guest, 'preview');
  await ipc.handlers.get(CHANNELS.get)(event, DEFINITIONS, null);
  const send = () => guest.emit('before-input-event', inputEvent(), keydown('KeyO', { control: true }));
  send();
  guest.isFocused = () => true;
  send();
  release();
  service.attach(view);
  await ipc.handlers.get(CHANNELS.get)(event, DEFINITIONS, null);
  send();
  const inputs = contents.sent.filter(({ channel }) => channel === CHANNELS.input);
  assert.equal(inputs.length, 1);
  assert.equal(inputs[0].payload.kind, 'webview');
  assert.equal(inputs[0].payload.frameName, 'preview');
});

test('P2: frame or revision change clears held chord state while preserving consumed keyUp/repeat suppression', async (t) => {
  const { service, ipc, contents, view, event, inputEvent } = await createService(t);
  t.after(() => service.dispose());
  service.attach(view);
  await ipc.handlers.get(CHANNELS.get)(event, DEFINITIONS, null);

  // Trigger a bound shortcut (Ctrl+O) on mainFrame; keyDown is consumed
  const downEvt = inputEvent();
  contents.emit('before-input-event', downEvt, keydown('KeyO', { control: true }));
  assert.equal(downEvt.defaultPrevented, true);

  // Shortcut opens/focuses a different frame before keyUp arrives
  contents.focusedFrame = { url: 'http://127.0.0.1:4180/frame', parent: contents.mainFrame, name: 'panel' };
  const repeatEvt = inputEvent();
  contents.emit('before-input-event', repeatEvt, keydown('KeyO', { isAutoRepeat: true }));
  assert.equal(repeatEvt.defaultPrevented, true, 'auto-repeat of consumed key must remain suppressed across frame change');

  const upEvt = inputEvent();
  contents.emit('before-input-event', upEvt, keydown('KeyO', { type: 'keyUp' }));
  assert.equal(upEvt.defaultPrevented, true, 'keyUp of consumed key must remain suppressed across frame change');

  // Same for catalog revision bump after keyDown
  const downEvt2 = inputEvent();
  contents.emit('before-input-event', downEvt2, keydown('KeyO', { control: true }));
  assert.equal(downEvt2.defaultPrevented, true);
  await ipc.handlers.get(CHANNELS.get)(event, DEFINITIONS, null);
  const upEvt2 = inputEvent();
  contents.emit('before-input-event', upEvt2, keydown('KeyO', { type: 'keyUp' }));
  assert.equal(upEvt2.defaultPrevented, true, 'keyUp of consumed key must remain suppressed across catalog revision bump');
});
