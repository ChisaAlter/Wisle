const test = require('node:test');
const assert = require('node:assert/strict');
const { IPC_ROLES } = require('../shared/ipc-roles');
const {
  ipcSenderRole,
  assertIpcSender,
  resolveAllowedRoleSet,
  isWindowMainFrameSender,
  assertWindowMainFrameSender,
} = require('./ipc-authorization');

function contents(url) {
  const mainFrame = { url };
  return {
    mainFrame,
    isDestroyed: () => false,
  };
}

function eventFor(sender, frame = sender.mainFrame) {
  return { sender, senderFrame: frame };
}

function options() {
  const boot = contents('file:///boot.html');
  const harness = contents('http://127.0.0.1:3080/chat');
  const marketplace = contents('file:///marketplace/index.html');
  const launcher = contents('file:///launcher.html');
  return {
    surfaces: {
      boot,
      harness,
      harnessOrigin: 'http://127.0.0.1:3080',
      marketplace,
      launcher,
    },
    isBootUrl: (url) => url === 'file:///boot.html',
    isMarketplaceUrl: (url) => url === 'file:///marketplace/index.html',
    isHarnessUrl: (url, origin) => new URL(url).origin === origin,
    isLauncherUrl: (url) => url === 'file:///launcher.html',
  };
}

test('IPC_ROLES does not define a marketplace sender', () => {
  assert.equal('MARKETPLACE' in IPC_ROLES, false);
  assert.equal(IPC_ROLES.MARKETPLACE, undefined);
  assert.deepEqual(
    Object.values(IPC_ROLES).sort(),
    [IPC_ROLES.BOOT, IPC_ROLES.HARNESS, IPC_ROLES.LAUNCHER].sort(),
  );
});

test('ipcSenderRole identifies only exact top-level desktop surfaces', () => {
  const policy = options();
  assert.equal(ipcSenderRole(eventFor(policy.surfaces.boot), policy), IPC_ROLES.BOOT);
  assert.equal(ipcSenderRole(eventFor(policy.surfaces.harness), policy), IPC_ROLES.HARNESS);
  assert.equal(ipcSenderRole(eventFor(policy.surfaces.launcher), policy), IPC_ROLES.LAUNCHER);
  assert.equal(ipcSenderRole(eventFor(policy.surfaces.marketplace), policy), null);

  const childFrame = { url: policy.surfaces.harness.mainFrame.url };
  assert.equal(ipcSenderRole(eventFor(policy.surfaces.harness, childFrame), policy), null);
  assert.equal(ipcSenderRole({ sender: policy.surfaces.harness }, policy), null);

  const unknown = contents('http://127.0.0.1:3080/chat');
  assert.equal(ipcSenderRole(eventFor(unknown), policy), null);
});

test('ipcSenderRole rejects a harness sender after cross-origin navigation', () => {
  const policy = options();
  policy.surfaces.harness.mainFrame.url = 'http://127.0.0.1:5173/';
  assert.equal(ipcSenderRole(eventFor(policy.surfaces.harness), policy), null);
});

test('assertIpcSender enforces per-surface capabilities', () => {
  const policy = options();
  assert.equal(
    assertIpcSender(eventFor(policy.surfaces.harness), [IPC_ROLES.HARNESS], policy),
    IPC_ROLES.HARNESS,
  );
  assert.throws(
    () => assertIpcSender(eventFor(policy.surfaces.boot), [IPC_ROLES.HARNESS], policy),
    (error) => error.code === 'ERR_DSH_IPC_SENDER',
  );
});

test('ipcSenderRole rejects destroyed senders even while their URL still matches', () => {
  const policy = options();
  const harness = policy.surfaces.harness;
  harness.isDestroyed = () => true;
  assert.equal(ipcSenderRole(eventFor(harness), policy), null);
  assert.throws(
    () => assertIpcSender(eventFor(harness), [IPC_ROLES.HARNESS], policy),
    (error) => error.code === 'ERR_DSH_IPC_SENDER',
  );
});

test('ipcSenderRole rejects a sender that has been replaced by a new surface instance', () => {
  const policy = options();
  const replacement = contents(policy.surfaces.harness.mainFrame.url);
  policy.surfaces.harness = replacement;
  assert.equal(ipcSenderRole(eventFor(replacement), policy), IPC_ROLES.HARNESS);
  const stale = contents('http://127.0.0.1:3080/chat');
  assert.equal(ipcSenderRole(eventFor(stale), policy), null);
});

test('ipcSenderRole rejects a stale frame and a changed origin after navigation', () => {
  const policy = options();
  const harness = policy.surfaces.harness;
  assert.equal(ipcSenderRole(eventFor(harness, { url: 'http://127.0.0.1:3080/chat' }), policy), null);
  harness.mainFrame.url = 'http://127.0.0.1:5173/chat';
  assert.equal(ipcSenderRole(eventFor(harness), policy), null);
});

test('boot and launcher require both their registered contents and their packaged URL', () => {
  for (const [surface, url] of [['boot', 'file:///boot.html'], ['launcher', 'file:///launcher.html']]) {
    const policy = options();
    assert.equal(ipcSenderRole(eventFor(contents(url)), policy), null, `${surface} URL does not grant another contents its role`);
    policy.surfaces[surface].mainFrame.url = 'https://attacker.example/';
    assert.equal(ipcSenderRole(eventFor(policy.surfaces[surface]), policy), null, `${surface} contents loses its role after remote navigation`);
  }
});

test('isWindowMainFrameSender and assertWindowMainFrameSender enforce live window, mainFrame, and allowed URL', () => {
  const allowedUrl = 'file:///app/src/renderer/approval-popup.html';
  const isAllowed = (url) => url === allowedUrl;
  const wc = {
    mainFrame: { url: allowedUrl },
    isDestroyed: () => false,
    getURL: () => allowedUrl,
  };
  const win = {
    webContents: wc,
    isDestroyed: () => false,
  };

  // Authorized top-level mainFrame with allowed URL succeeds.
  const validEvent = { sender: wc, senderFrame: wc.mainFrame };
  assert.equal(isWindowMainFrameSender(validEvent, win, isAllowed), true);
  assert.equal(assertWindowMainFrameSender(validEvent, win, isAllowed), true);

  // Missing/null/undefined event, sender, or senderFrame (no fallback to sender.getURL or sender.mainFrame).
  for (const badEvent of [
    null,
    undefined,
    {},
    { sender: null, senderFrame: wc.mainFrame },
    { sender: wc, senderFrame: null },
    { sender: wc, senderFrame: undefined },
    { sender: wc },
    // Subframe with identical URL must be rejected.
    { sender: wc, senderFrame: { url: allowedUrl } },
    // Wrong webContents with identical URL must be rejected.
    { sender: contents(allowedUrl), senderFrame: contents(allowedUrl).mainFrame },
  ]) {
    assert.equal(isWindowMainFrameSender(badEvent, win, isAllowed), false);
    assert.throws(
      () => assertWindowMainFrameSender(badEvent, win, isAllowed),
      (error) => error.code === 'ERR_DSH_IPC_SENDER',
    );
  }

  // Foreign URL and non-string frame.url must be rejected.
  wc.mainFrame.url = 'https://attacker.example/approval-popup.html';
  assert.equal(isWindowMainFrameSender(validEvent, win, isAllowed), false);
  assert.throws(
    () => assertWindowMainFrameSender(validEvent, win, isAllowed),
    (error) => error.code === 'ERR_DSH_IPC_SENDER',
  );
  wc.mainFrame.url = null;
  assert.equal(isWindowMainFrameSender(validEvent, win, isAllowed), false);
  wc.mainFrame.url = allowedUrl;

  // Missing mainFrame on webContents must be rejected.
  const savedMainFrame = wc.mainFrame;
  wc.mainFrame = null;
  assert.equal(isWindowMainFrameSender({ sender: wc, senderFrame: savedMainFrame }, win, isAllowed), false);
  wc.mainFrame = savedMainFrame;

  // Destroyed webContents must be rejected.
  wc.isDestroyed = () => true;
  assert.equal(isWindowMainFrameSender(validEvent, win, isAllowed), false);
  assert.throws(
    () => assertWindowMainFrameSender(validEvent, win, isAllowed),
    (error) => error.code === 'ERR_DSH_IPC_SENDER',
  );
  wc.isDestroyed = () => false;

  // Destroyed window, null window, or missing webContents must be rejected.
  assert.equal(isWindowMainFrameSender(validEvent, null, isAllowed), false);
  assert.equal(isWindowMainFrameSender(validEvent, { isDestroyed: () => false, webContents: null }, isAllowed), false);
  win.isDestroyed = () => true;
  assert.equal(isWindowMainFrameSender(validEvent, win, isAllowed), false);
  win.isDestroyed = () => false;

  // Missing URL validator fails closed.
  assert.equal(isWindowMainFrameSender(validEvent, win, /** @type {any} */ (null)), false);
});

test('assertIpcSender and resolveAllowedRoleSet reuse cached/prebuilt sets without allocating Set per call', () => {
  const policy = options();
  const frozenRoles = Object.freeze([IPC_ROLES.BOOT, IPC_ROLES.HARNESS]);
  const cachedA = resolveAllowedRoleSet(frozenRoles);
  const cachedB = resolveAllowedRoleSet(frozenRoles);
  assert.equal(cachedA, cachedB, 'frozen role array must reuse WeakMap-cached Set');
  assert.equal(
    resolveAllowedRoleSet([IPC_ROLES.HARNESS]),
    resolveAllowedRoleSet([IPC_ROLES.HARNESS]),
    'single built-in role arrays reuse prebuilt singleton Set',
  );

  let setAllocations = 0;
  const OriginalSet = globalThis.Set;
  globalThis.Set = new Proxy(OriginalSet, {
    construct(target, args, newTarget) {
      setAllocations += 1;
      return Reflect.construct(target, args, newTarget);
    },
  });
  try {
    assert.equal(assertIpcSender(eventFor(policy.surfaces.harness), [IPC_ROLES.HARNESS], policy), IPC_ROLES.HARNESS);
    assert.equal(assertIpcSender(eventFor(policy.surfaces.harness), [IPC_ROLES.BOOT, IPC_ROLES.HARNESS], policy), IPC_ROLES.HARNESS);
    assert.equal(assertIpcSender(eventFor(policy.surfaces.boot), frozenRoles, policy), IPC_ROLES.BOOT);
    assert.equal(assertIpcSender(eventFor(policy.surfaces.harness), cachedA, policy), IPC_ROLES.HARNESS);
    assert.equal(setAllocations, 0, 'hot assertIpcSender paths must allocate zero temporary Sets');
  } finally {
    globalThis.Set = OriginalSet;
  }
});
