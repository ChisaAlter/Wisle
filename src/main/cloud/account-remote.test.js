'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const { generateKeyPairSync, privateDecrypt, randomBytes, randomUUID } = require('node:crypto');
const { createAccountRemote } = require('./account-remote');
const { createAccountRemoteLeases, ACCOUNT_REMOTE_TTL, ACCOUNT_REMOTE_OPEN_TIMEOUT } = require('../account-remote-leases');
const { createTunnelDispatcher } = require('./tunnel-dispatch');
const { createDeviceTrustManager } = require('./device-trust');
const { runNativeTrustDialog } = require('./cloud-handoff');
const { withOwnedTempDir } = require('../../shared/fs-safe');

function fixture(overrides = {}) {
  const state = { signedIn: true, user: { id: 'user' }, serverOrigin: 'https://wisle.net',
    trustMode: { sealIntact: true }, deviceState: { deviceId: 'local' }, activeSpaceId: 'first', tunnelConnected: true };
  const changes = new EventEmitter();
  /** @type {Record<string, any>} */
  const config = { ...(overrides.config || {}) };
  /** @type {string[]} */
  const disconnected = [];
  const leases = createAccountRemoteLeases(async id => disconnected.push(id));
  const stdin = { writable: true, write(/** @type {string} */ line) {
    assert.ok(line.startsWith('account-remote '));
    leases.update(line.trim().slice('account-remote '.length));
  } };
  const offer = { serverId: 'host', daemonPublicKeyB64: 'public', relay: { endpoint: 'relay.example:443', useTls: true },
    authBootstrap: { pairingToken: 'qr-only' } };
  const remote = Object.assign(new EventEmitter(), { daemon: { child: { stdin } }, relayState: { connected: true },
    sync: async () => {}, pairing: { url: 'https://example.com/#offer=' + Buffer.from(JSON.stringify(offer)).toString('base64url') } });
  /** @type {Array<string | null>} */
  const published = [];
  const cloud = {
    getState: () => state,
    onStateChanged: (/** @type {() => void} */ listener) => {
      changes.on('state', listener);
      return () => changes.off('state', listener);
    },
    tunnelPool: { publishAccountRemote: (/** @type {string | null} */ id) => published.push(id) },
    deviceStore: { listDevices: () => [{ deviceId: 'other-local-space' }] },
    accountRemote: overrides.accountRemote
      || (async () => ({ items: ['local', 'other-local-space', 'work', 'home'].map(deviceId => ({ deviceId, available: true })) })),
  };
  const openWindow = overrides.openWindow || (({ onClosed }) => ({
    ready: Promise.resolve(), close: onClosed, focus: () => {},
  }));
  const service = createAccountRemote({ remote, getCloud: () => cloud, loadConfig: () => config,
    saveConfig: patch => Object.assign(config, patch), openWindow });
  const stop = service.start();
  const target = { actorUserId: 'user', subject: 'user', deviceId: 'local', spaceId: 'first',
    permissionTier: 'computer-use', serverOrigin: state.serverOrigin };
  return { service, target, disconnected, leases, state, config, published, changes, stop };
}

test('account remote requires host consent and binds a temporary channel to the signed-in owner', async t => {
  const { service, target, published, leases, disconnected, stop } = fixture();
  t.after(stop);
  const pair = generateKeyPairSync('rsa', { modulusLength: 2048 });
  const params = { action: 'open', leaseId: randomUUID(), publicKey: pair.publicKey.export({ format: 'jwk' }).n };
  const open = { ...target, method: 'account.remote', params };
  const approve = async () => ({ tier: 'computer-use', decision: 'allow-once' });
  await assert.rejects(service.dispatch(open, approve), { code: 'DEVICE_TRUST_DENIED' });
  await service.control({ action: 'enable' });
  assert.deepEqual(published, ['local']);
  for (const other of [{ actorUserId: 'other' }, { subject: 'other' }, { spaceId: 'other' },
    { deviceId: 'other' }, { serverOrigin: 'https://example.org' }, { permissionTier: 'read' }]) {
    await assert.rejects(service.dispatch({ ...open, ...other }, approve), { code: 'DEVICE_TRUST_DENIED' });
  }
  const result = await service.dispatch(open, approve);
  assert.ok(result.deviceId && result.wrapped);
  const key = privateDecrypt({ key: pair.privateKey, oaepHash: 'sha256' }, Buffer.from(result.wrapped, 'base64')).toString();
  assert.equal(leases.lookup(result.deviceId), key);
  assert.ok(!JSON.stringify(result).includes(key));
  assert.ok(!JSON.stringify(result).includes('qr-only'));
  await assert.rejects(service.dispatch(open, approve), { code: 'DEVICE_TRUST_DENIED' });
  await service.control({ action: 'disable' });
  assert.deepEqual(published, ['local', null]);
  assert.deepEqual(disconnected, [result.deviceId]);
  assert.equal(leases.lookup(result.deviceId), undefined);
});

test('closing or timing out during approval cannot establish a channel', async t => {
  t.mock.timers.enable({ apis: ['Date'] });
  const { service, target, leases, stop } = fixture();
  t.after(stop);
  await service.control({ action: 'enable' });
  const { publicKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
  const leaseId = randomUUID();
  const open = { ...target, method: 'account.remote', params: { action: 'open', leaseId, publicKey: publicKey.export({ format: 'jwk' }).n } };
  const approve = async () => ({ tier: 'computer-use', decision: 'allow-once' });
  const closing = service.dispatch(open, approve);
  await service.dispatch({ ...open, params: { action: 'close', leaseId } }, approve);
  await assert.rejects(closing, { code: 'DEVICE_TRUST_DENIED' });
  const late = service.dispatch(open, approve);
  t.mock.timers.tick(ACCOUNT_REMOTE_OPEN_TIMEOUT);
  await assert.rejects(late, { code: 'DEVICE_TRUST_DENIED' });
  assert.equal(leases.lookup('account_' + leaseId), undefined);
});

test('account tunnel approves each new connection once and discards stale approvals', async t => {
  const { service, target, leases, stop } = fixture();
  t.after(stop);
  await service.control({ action: 'enable' });
  await withOwnedTempDir('wisle-account-trust-', async userDataDir => {
    const deviceTrust = createDeviceTrustManager({ userDataDir, safeStorage: {
      isEncryptionAvailable: () => true,
      encryptString: text => Buffer.from(text),
      decryptString: data => data.toString(),
    } });
    deviceTrust.ensureInitialized();
    let allow = false;
    let prompts = 0;
    const tunnel = createTunnelDispatcher({ deviceTrust, accountRemote: service,
      confirmAction: async prompt => {
        assert.equal(prompt.tier, 'computer-use');
        prompts += 1;
        return allow;
      } });
    t.after(() => tunnel.dispose());
    const leaseId = randomUUID();
    const { publicKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
    const dispatch = (/** @type {string} */ action) => tunnel.dispatch({ ...target, method: 'account.remote',
      params: { action, leaseId, publicKey: publicKey.export({ format: 'jwk' }).n } });
    await assert.rejects(dispatch('open'), { code: 'DEVICE_TRUST_DENIED' });
    assert.equal(leases.lookup('account_' + leaseId), undefined);
    allow = true;
    const pending = dispatch('open');
    await service.control({ action: 'disable' });
    await assert.rejects(pending, { code: 'DEVICE_TRUST_DENIED' });
    await service.control({ action: 'enable' });
    await dispatch('open');
    assert.ok(leases.lookup('account_' + leaseId));
    await dispatch('renew');
    await dispatch('close');
    assert.equal(prompts, 3);
    assert.equal(leases.lookup('account_' + leaseId), undefined);
    await assert.rejects(dispatch('renew'), { code: 'DEVICE_TRUST_DENIED' });
  });
});

test('account remote excludes every local registration and closes all windows on identity change', async t => {
  const { service, state, changes, published, stop } = fixture();
  t.after(stop);
  const list = async () => (await service.control({ action: 'list' }))?.devices;
  await service.control({ action: 'enable' });
  assert.deepEqual((await list()).map((/** @type {any} */ row) => row.id), ['work', 'home']);
  await Promise.all(['work', 'home'].map(deviceId => service.control({ action: 'connect', deviceId })));
  const connected = async () => (await list()).map((/** @type {any} */ row) => row.connected);
  assert.deepEqual(await connected(), [true, true]);
  await service.control({ action: 'disconnect', deviceId: 'home' });
  assert.deepEqual(await connected(), [true, false]);
  state.user.id = 'other';
  changes.emit('state');
  assert.deepEqual(published, ['local', null]);
  assert.deepEqual(await connected(), [false, false]);
  state.signedIn = false;
  assert.deepEqual(await service.control({ action: 'list' }), { signedIn: false, devices: [] });
  await assert.rejects(service.control({ action: 'enable' }), { code: 'CLOUD_NOT_SIGNED_IN' });
});

test('temporary account channels expire independently and cannot be renewed after expiry', t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  /** @type {string[]} */
  const disconnected = [];
  const leases = createAccountRemoteLeases(async id => disconnected.push(id));
  const first = 'account_' + randomUUID();
  const second = 'account_' + randomUUID();
  const key = randomBytes(32).toString('base64url');
  for (const id of [first, second]) leases.update('open ' + id + ' ' + key);
  t.mock.timers.tick(20000);
  leases.update('renew ' + second);
  t.mock.timers.tick(ACCOUNT_REMOTE_TTL - 20000);
  leases.update('renew ' + first);
  assert.equal(leases.lookup(first), undefined);
  assert.equal(leases.lookup(second), key);
  assert.deepEqual(disconnected, [first]);
  t.mock.timers.tick(20000);
  assert.deepEqual(disconnected, [first, second]);
});

test('unattended approval cancelled by close or timeout unblocks subsequent opens and ignores late approval', async t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  const { service, target, leases, stop } = fixture();
  t.after(stop);
  await service.control({ action: 'enable' });
  const { publicKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
  const jwkN = publicKey.export({ format: 'jwk' }).n;
  const openFor = (/** @type {string} */ leaseId) => ({
    ...target, method: 'account.remote', params: { action: 'open', leaseId, publicKey: jwkN },
  });

  // 1) Controller closes while OS modal is still open -> slot immediately unblocks for next open.
  const firstLease = randomUUID();
  /** @type {(v: any) => void} */
  let resolveFirstModal = () => {};
  let firstSignalAborted = false;
  const firstOpen = service.dispatch(openFor(firstLease), (opts) => new Promise((resolve) => {
    opts?.signal?.addEventListener('abort', () => { firstSignalAborted = true; }, { once: true });
    resolveFirstModal = resolve;
  }));
  await service.dispatch({ ...target, method: 'account.remote', params: { action: 'close', leaseId: firstLease } }, async () => ({ tier: 'computer-use', decision: 'allow-once' }));
  await assert.rejects(firstOpen, { code: 'DEVICE_TRUST_DENIED' });
  assert.equal(firstSignalAborted, true);

  // Subsequent open succeeds even while first OS modal has NOT been dismissed yet.
  const secondLease = randomUUID();
  const secondResult = await service.dispatch(openFor(secondLease), async () => ({ tier: 'computer-use', decision: 'allow-once' }));
  assert.equal(secondResult.deviceId, 'account_' + secondLease);
  assert.ok(leases.lookup('account_' + secondLease));

  // Late approval of the stale first modal must NOT grant a lease.
  resolveFirstModal({ tier: 'computer-use', decision: 'allow-once' });
  await Promise.resolve();
  assert.equal(leases.lookup('account_' + firstLease), undefined);

  // 2) Approval timeout on unattended modal releases slot and ignores late approval.
  const thirdLease = randomUUID();
  /** @type {(v: any) => void} */
  let resolveThirdModal = () => {};
  const thirdOpen = service.dispatch(openFor(thirdLease), () => new Promise((resolve) => {
    resolveThirdModal = resolve;
  }));
  t.mock.timers.tick(ACCOUNT_REMOTE_OPEN_TIMEOUT);
  await assert.rejects(thirdOpen, { code: 'DEVICE_TRUST_DENIED' });

  const fourthLease = randomUUID();
  const fourthResult = await service.dispatch(openFor(fourthLease), async () => ({ tier: 'computer-use', decision: 'allow-once' }));
  assert.equal(fourthResult.deviceId, 'account_' + fourthLease);

  resolveThirdModal({ tier: 'computer-use', decision: 'allow-once' });
  await Promise.resolve();
  assert.equal(leases.lookup('account_' + thirdLease), undefined);
});

test('unsettled modal flood cap rejects excess opens until prior modals settle', async t => {
  const { service, target, stop } = fixture();
  t.after(stop);
  await service.control({ action: 'enable' });
  const { publicKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
  const jwkN = publicKey.export({ format: 'jwk' }).n;
  /** @type {Array<() => void>} */
  const resolvers = [];
  for (let i = 0; i < 4; i += 1) {
    const leaseId = randomUUID();
    const pending = service.dispatch(
      { ...target, method: 'account.remote', params: { action: 'open', leaseId, publicKey: jwkN } },
      () => new Promise((resolve) => { resolvers.push(() => resolve({ tier: 'computer-use', decision: 'deny' })); }),
    );
    await service.dispatch(
      { ...target, method: 'account.remote', params: { action: 'close', leaseId } },
      async () => ({ tier: 'computer-use', decision: 'allow-once' }),
    );
    await assert.rejects(pending, { code: 'DEVICE_TRUST_DENIED' });
  }
  const fifthLease = randomUUID();
  await assert.rejects(
    service.dispatch(
      { ...target, method: 'account.remote', params: { action: 'open', leaseId: fifthLease, publicKey: jwkN } },
      async () => ({ tier: 'computer-use', decision: 'allow-once' }),
    ),
    { code: 'DEVICE_TRUST_DENIED' },
  );
  resolvers[0]();
  await new Promise((resolve) => setImmediate(resolve));
  const recovered = await service.dispatch(
    { ...target, method: 'account.remote', params: { action: 'open', leaseId: fifthLease, publicKey: jwkN } },
    async () => ({ tier: 'computer-use', decision: 'allow-once' }),
  );
  assert.equal(recovered.deviceId, 'account_' + fifthLease);
});

test('runNativeTrustDialog honors AbortSignal without waiting for an unattended modal', async () => {
  const ac = new AbortController();
  let calls = 0;
  /** @type {(v: any) => void} */
  let resolveBox = () => {};
  const pending = runNativeTrustDialog(
    () => {
      calls += 1;
      return new Promise((resolve) => { resolveBox = resolve; });
    },
    { kind: 'inbound-action', request: { method: 'account.remote' }, signal: ac.signal },
  );
  ac.abort();
  assert.equal(await pending, false);
  assert.equal(calls, 1);
  // Already-aborted signal skips opening a box altogether.
  assert.equal(await runNativeTrustDialog(
    () => { calls += 1; return Promise.resolve({ response: 1 }); },
    { kind: 'inbound-action', request: { method: 'account.remote' }, signal: ac.signal },
  ), false);
  assert.equal(calls, 1);
  resolveBox({ response: 1 });
});

test('concurrent connects deduplicate windows, guard stale onClosed, and abort on account switch', async t => {
  /** @type {Array<{ focusCalls: number, closeCalls: number, onClosed: () => void, resolveReady: () => void, rejectReady: (err: Error) => void }>} */
  const opened = [];
  /** @type {Array<() => void>} */
  const listResolvers = [];
  const { service, state, changes, stop } = fixture({
    accountRemote: () => new Promise((resolve) => {
      listResolvers.push(() => resolve({
        items: [{ deviceId: 'work', name: 'Work', available: true, online: true }],
      }));
    }),
    openWindow: ({ onClosed }) => {
      let resolveReady = () => {};
      let rejectReady = /** @type {(err: Error) => void} */ (() => {});
      const ready = new Promise((res, rej) => { resolveReady = () => res(undefined); rejectReady = rej; });
      const rec = { focusCalls: 0, closeCalls: 0, onClosed, resolveReady, rejectReady };
      opened.push(rec);
      return {
        ready,
        focus: () => { rec.focusCalls += 1; },
        close: () => { rec.closeCalls += 1; },
      };
    },
  });
  t.after(stop);

  // Two concurrent connects while computers() is still pending open only ONE window.
  const c1 = service.control({ action: 'connect', deviceId: 'work' });
  const c2 = service.control({ action: 'connect', deviceId: 'work' });
  assert.equal(listResolvers.length, 1);
  listResolvers.shift()();
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(opened.length, 1);
  opened[0].resolveReady();
  await Promise.all([c1, c2]);
  assert.equal(opened.length, 1);
  assert.equal(opened[0].focusCalls, 1);

  // Disconnect first window without firing its onClosed yet, then connect a fresh window.
  await service.control({ action: 'disconnect', deviceId: 'work' });
  assert.equal(opened[0].closeCalls, 1);
  const c3 = service.control({ action: 'connect', deviceId: 'work' });
  listResolvers.shift()();
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(opened.length, 2);
  opened[1].resolveReady();
  await c3;

  // Stale onClosed from window #1 must NOT evict active window #2.
  opened[0].onClosed();
  const listPromise = service.control({ action: 'list' });
  listResolvers.shift()();
  const listed = await listPromise;
  assert.equal(listed?.devices[0].connected, true);

  // Account switch while a connect is in-flight aborts before opening a window.
  opened[1].onClosed();
  const inFlight = service.control({ action: 'connect', deviceId: 'work' });
  state.user.id = 'other-user';
  changes.emit('state');
  listResolvers.shift()();
  await assert.rejects(inFlight, { code: 'CLOUD_NOT_SIGNED_IN' });
  assert.equal(opened.length, 2);
});

test('non-443 custom relay without explicit TLS cannot enable sharing or publish availability', async t => {
  const { service, config, published, changes, stop } = fixture({
    config: { remoteRelayUrl: 'relay.example:8080' },
  });
  t.after(stop);
  await assert.rejects(service.control({ action: 'enable' }), /Secure relay required/);
  assert.deepEqual(published, []);

  // Even if remoteAccountOwner was previously persisted, sync() must not publish non-TLS relay.
  config.remoteEnabled = true;
  config.remoteMode = 'relay';
  config.remoteAccountOwner = JSON.stringify(['https://wisle.net', 'user']);
  changes.emit('state');
  assert.deepEqual(published, []);

  // Explicit TLS opt-in or :443 endpoint satisfies relayUseTls parity.
  config.remoteRelayUseTls = true;
  changes.emit('state');
  assert.deepEqual(published, ['local']);
});

test('tunnel dispatcher records redacted audit entries on account.remote denials/errors and tracks activeRpcTasks', async t => {
  const { service, target, stop } = fixture();
  t.after(stop);
  await withOwnedTempDir('wisle-account-audit-', async userDataDir => {
    const deviceTrust = createDeviceTrustManager({ userDataDir, safeStorage: {
      isEncryptionAvailable: () => true,
      encryptString: text => Buffer.from(text),
      decryptString: data => data.toString(),
    } });
    deviceTrust.ensureInitialized();
    /** @type {Array<Record<string, any>>} */
    const audits = [];
    /** @type {(v: boolean) => void} */
    let resolveConfirm = () => {};
    /** @type {() => void} */
    let notifyConfirmEntered = () => {};
    const confirmEntered = new Promise((resolve) => { notifyConfirmEntered = () => resolve(undefined); });
    const tunnel = createTunnelDispatcher({
      deviceTrust,
      accountRemote: service,
      auditLog: (entry) => audits.push(entry),
      confirmAction: () => {
        notifyConfirmEntered();
        return new Promise((resolve) => { resolveConfirm = resolve; });
      },
    });
    t.after(() => tunnel.dispose());

    const leaseId = randomUUID();
    const { publicKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
    const req = {
      ...target,
      rpcId: 'rpc-acct-1',
      method: 'account.remote',
      params: { action: 'open', leaseId, publicKey: publicKey.export({ format: 'jwk' }).n },
    };

    // Denied while host sharing is disabled -> emits account.remote.denied audit & cleans up activeShellWork.
    await assert.rejects(tunnel.dispatch(req), { code: 'DEVICE_TRUST_DENIED' });
    assert.equal(tunnel.activeShellWork().length, 0);
    assert.equal(audits.some((e) => e.event === 'account.remote.denied' && e.action === 'open' && e.code === 'DEVICE_TRUST_DENIED'), true);

    // Enabled -> tracks activeShellWork while awaiting approval, emits account.remote on success.
    await service.control({ action: 'enable' });
    const inFlight = tunnel.dispatch({ ...req, rpcId: 'rpc-acct-2' });
    await confirmEntered;
    assert.equal(tunnel.activeShellWork().some((item) => item.id === 'rpc-acct-2' && item.method === 'account.remote'), true);
    resolveConfirm(true);
    const result = await inFlight;
    assert.ok(result.deviceId);
    assert.equal(tunnel.activeShellWork().length, 0);
    assert.equal(audits.some((e) => e.event === 'account.remote' && e.rpcId === 'rpc-acct-2' && e.action === 'open'), true);
    assert.equal(JSON.stringify(audits).includes(result.wrapped), false);

    // Missing accountRemote handler -> emits account.remote.error.
    const noAccountTunnel = createTunnelDispatcher({ deviceTrust, auditLog: (entry) => audits.push(entry) });
    t.after(() => noAccountTunnel.dispose());
    await assert.rejects(noAccountTunnel.dispatch({ ...req, rpcId: 'rpc-acct-3' }), { code: 'RPC_METHOD_NOT_FOUND' });
    assert.equal(audits.some((e) => e.event === 'account.remote.error' && e.rpcId === 'rpc-acct-3' && e.code === 'RPC_METHOD_NOT_FOUND'), true);
  });
});

test('disconnect, in-flight close, and dispose deliver close RPCs while account switch never leaks cross-account close', async t => {
  /** @type {Array<{ deviceId: string, body: Record<string, any> }>} */
  const remoteCalls = [];
  /** @type {unknown[]} */
  const closeErrors = [];
  /** @type {Array<(val: any) => void>} */
  const openResolvers = [];
  /** @type {Array<{ request: (body: Record<string, any>) => Promise<any>, onClosed: () => void, leaseId: string, openStarted: boolean }>} */
  const windows = [];

  const { service, state, changes, stop } = fixture({
    accountRemote: async (deviceId, body) => {
      if (!deviceId) return { items: [{ deviceId: 'work', name: 'Work', available: true, online: true }] };
      remoteCalls.push({ deviceId, body });
      if (body.action === 'open') {
        return await new Promise((resolve) => { openResolvers.push(resolve); });
      }
      return { closed: true, renewed: true };
    },
    openWindow: ({ request, onClosed }) => {
      const leaseId = 'lease-' + (windows.length + 1);
      const rec = { request, onClosed, leaseId, openStarted: false };
      windows.push(rec);
      let closed = false;
      const ready = (async () => {
        rec.openStarted = true;
        await request({ action: 'open', leaseId, publicKey: 'k' });
        if (closed) throw new Error('Computer connection closed');
      })();
      return {
        ready,
        focus: () => {},
        close: () => {
          if (closed) return;
          closed = true;
          if (rec.openStarted) void request({ action: 'close', leaseId }).catch((err) => { closeErrors.push(err); });
          onClosed();
        },
      };
    },
  });
  t.after(stop);

  // 1) Connected window -> control({ action: 'disconnect' }) delivers { action: 'close', leaseId } and blocks renew.
  const c1 = service.control({ action: 'connect', deviceId: 'work' });
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(openResolvers.length, 1);
  openResolvers.shift()({ deviceId: 'account_lease-1' });
  await c1;
  await service.control({ action: 'disconnect', deviceId: 'work' });
  assert.deepEqual(
    remoteCalls.filter((c) => c.body.action === 'close'),
    [{ deviceId: 'work', body: { action: 'close', leaseId: 'lease-1' } }],
  );
  await assert.rejects(windows[0].request({ action: 'renew', leaseId: 'lease-1' }), { code: 'CLOUD_SESSION_CHANGED' });

  // 2) Closing while open is in-flight delivers close immediately and revokes again if open resolves late.
  const c2 = service.control({ action: 'connect', deviceId: 'work' });
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(openResolvers.length, 1);
  await service.control({ action: 'disconnect', deviceId: 'work' });
  assert.equal(remoteCalls.filter((c) => c.body.action === 'close' && c.body.leaseId === 'lease-2').length, 1);
  openResolvers.shift()({ deviceId: 'account_lease-2' });
  await assert.rejects(c2, { code: 'CLOUD_SESSION_CHANGED' });
  assert.equal(remoteCalls.filter((c) => c.body.action === 'close' && c.body.leaseId === 'lease-2').length, 2);

  // 3) Dispose on quit delivers best-effort close for the active account.
  const c3 = service.control({ action: 'connect', deviceId: 'work' });
  await new Promise((resolve) => setImmediate(resolve));
  openResolvers.shift()({ deviceId: 'account_lease-3' });
  await c3;
  stop();
  assert.equal(remoteCalls.filter((c) => c.body.action === 'close' && c.body.leaseId === 'lease-3').length, 1);

  // 4) Account switch must NOT send close RPC under the newly signed-in account.
  const f2 = fixture({
    accountRemote: async (deviceId, body) => {
      if (!deviceId) return { items: [{ deviceId: 'work', name: 'Work', available: true, online: true }] };
      remoteCalls.push({ deviceId, body });
      return { deviceId: 'account_' + body.leaseId, closed: true };
    },
    openWindow: ({ request, onClosed }) => ({
      ready: request({ action: 'open', leaseId: 'lease-switch', publicKey: 'k' }).then(() => undefined),
      focus: () => {},
      close: () => {
        void request({ action: 'close', leaseId: 'lease-switch' }).catch((err) => { closeErrors.push(err); });
        onClosed();
      },
    }),
  });
  t.after(f2.stop);
  await f2.service.control({ action: 'connect', deviceId: 'work' });
  f2.state.user.id = 'other-user';
  f2.changes.emit('state');
  assert.equal(remoteCalls.some((c) => c.body.action === 'close' && c.body.leaseId === 'lease-switch'), false);
  assert.deepEqual(closeErrors, []);
  // Keep outer state/changes referenced cleanly.
  assert.equal(state.user.id, 'user');
  assert.ok(changes);
});

test('real runNativeTrustDialog + tunnel-dispatch caps unsettled OS modals even after AbortSignal cancellation', async t => {
  const { service, leases, target, stop } = fixture();
  t.after(stop);
  await service.control({ action: 'enable' });
  await withOwnedTempDir('wisle-account-modal-cap-', async userDataDir => {
    const deviceTrust = createDeviceTrustManager({ userDataDir, safeStorage: {
      isEncryptionAvailable: () => true,
      encryptString: text => Buffer.from(text),
      decryptString: data => data.toString(),
    } });
    deviceTrust.ensureInitialized();
    /** @type {Array<(res: { response: number }) => void>} */
    const boxResolvers = [];
    /** @type {(opts: Record<string, any>) => Promise<{ response: number }>} */
    const presentBox = () => new Promise((resolve) => { boxResolvers.push(resolve); });
    const tunnel = createTunnelDispatcher({
      deviceTrust,
      accountRemote: service,
      confirmAction: (prompt) => runNativeTrustDialog(presentBox, prompt),
    });
    t.after(() => tunnel.dispose());

    const { publicKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
    const jwkN = publicKey.export({ format: 'jwk' }).n;
    /** @type {string[]} */
    const cancelledLeaseIds = [];

    // 4 open+close cycles abort runNativeTrustDialog early while the OS presentBox dialogs stay unsettled.
    for (let i = 0; i < 4; i += 1) {
      const leaseId = randomUUID();
      cancelledLeaseIds.push(leaseId);
      const pending = tunnel.dispatch({
        ...target,
        rpcId: `rpc-cap-${i}`,
        method: 'account.remote',
        params: { action: 'open', leaseId, publicKey: jwkN },
      });
      await new Promise((resolve) => setImmediate(resolve));
      assert.equal(boxResolvers.length, i + 1);
      await tunnel.dispatch({
        ...target,
        rpcId: `rpc-cap-close-${i}`,
        method: 'account.remote',
        params: { action: 'close', leaseId },
      });
      await assert.rejects(pending, { code: 'DEVICE_TRUST_DENIED' });
    }

    // 5th open is blocked BEFORE spawning another OS modal while all 4 modals remain unsettled.
    const fifthLease = randomUUID();
    await assert.rejects(
      tunnel.dispatch({
        ...target,
        rpcId: 'rpc-cap-5',
        method: 'account.remote',
        params: { action: 'open', leaseId: fifthLease, publicKey: jwkN },
      }),
      { code: 'DEVICE_TRUST_DENIED' },
    );
    assert.equal(boxResolvers.length, 4);

    // Late approval of stale modal #1 grants NO access, frees 1 slot, and unblocks a fresh open.
    boxResolvers[0]({ response: 1 });
    await new Promise((resolve) => setImmediate(resolve));
    for (const cancelledId of cancelledLeaseIds) {
      assert.equal(leases.lookup('account_' + cancelledId), undefined);
    }

    const sixthLease = randomUUID();
    const sixthOpen = tunnel.dispatch({
      ...target,
      rpcId: 'rpc-cap-6',
      method: 'account.remote',
      params: { action: 'open', leaseId: sixthLease, publicKey: jwkN },
    });
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(boxResolvers.length, 5);
    boxResolvers[4]({ response: 1 });
    const granted = await sixthOpen;
    assert.equal(granted.deviceId, 'account_' + sixthLease);
    assert.ok(leases.lookup(granted.deviceId));

    for (let i = 1; i < 4; i += 1) boxResolvers[i]({ response: 0 });
  });
});

test('cross-account remote enforces local opt-in, caller-visible native prompt, lease isolation, and instant revocation', async t => {
  /** @type {Array<Record<string, any>>} */
  const prompts = [];
  /** @type {Array<{ fn: string, arg: any }>} */
  const apiCalls = [];
  const state = { signedIn: true, user: { id: 'host-user', displayName: 'Host', username: 'host' }, serverOrigin: 'https://wisle.net',
    trustMode: { sealIntact: true }, deviceState: { deviceId: 'local' }, activeSpaceId: 'first', tunnelConnected: true };
  const changes = new EventEmitter();
  /** @type {Record<string, any>} */
  const config = {};
  /** @type {string[]} */
  const disconnected = [];
  const leases = createAccountRemoteLeases(async id => disconnected.push(id));
  const stdin = { writable: true, write(/** @type {string} */ line) {
    leases.update(line.trim().slice('account-remote '.length));
  } };
  const offer = { serverId: 'host', daemonPublicKeyB64: 'public', relay: { endpoint: 'relay.example:443', useTls: true } };
  const remote = Object.assign(new EventEmitter(), { daemon: { child: { stdin } }, relayState: { connected: true },
    sync: async () => {}, pairing: { url: 'https://example.com/#offer=' + Buffer.from(JSON.stringify(offer)).toString('base64url') } });
  const cloud = {
    getState: () => state,
    onStateChanged: (/** @type {() => void} */ listener) => {
      changes.on('state', listener);
      return () => changes.off('state', listener);
    },
    tunnelPool: { publishAccountRemote: () => {} },
    deviceStore: { listDevices: () => [] },
    accountRemote: async () => ({
      items: [
        { deviceId: 'peer-mac', name: 'Bob Mac', platform: 'darwin', online: true, available: true,
          ownership: 'shared', ownerUserId: 'bob', ownerName: 'Bob', ownerUsername: 'bob_dev', grantId: 'gr_peer' },
      ],
    }),
    accountRemoteAccess: async () => ({ invitations: [], outgoingGrants: [{ id: 'gr_1' }], incomingGrants: [{ id: 'gr_peer' }] }),
    createAccountRemoteInvitation: async (/** @type {any} */ body) => { apiCalls.push({ fn: 'create', arg: body }); return { code: 'wri_test', invitation: { id: 'inv_1' } }; },
    revokeAccountRemoteInvitation: async (/** @type {string} */ id) => { apiCalls.push({ fn: 'revoke-invite', arg: id }); return { revoked: true }; },
    acceptAccountRemoteInvitation: async (/** @type {any} */ body) => { apiCalls.push({ fn: 'accept', arg: body }); return { grant: { id: 'gr_peer' } }; },
    revokeAccountRemoteGrant: async (/** @type {string} */ id) => { apiCalls.push({ fn: 'revoke-grant', arg: id }); return { revoked: true }; },
  };
  let closedSharedWin = 0;
  const service = createAccountRemote({
    remote, getCloud: () => cloud, loadConfig: () => config,
    saveConfig: patch => Object.assign(config, patch),
    openWindow: ({ onClosed }) => ({
      ready: Promise.resolve(), focus: () => {},
      close: () => { closedSharedWin += 1; onClosed(); },
    }),
  });
  t.after(service.start());

  await withOwnedTempDir('wisle-cross-account-', async userDataDir => {
    const deviceTrust = createDeviceTrustManager({ userDataDir, safeStorage: {
      isEncryptionAvailable: () => true,
      encryptString: text => Buffer.from(text),
      decryptString: data => data.toString(),
    } });
    deviceTrust.ensureInitialized();
    const tunnel = createTunnelDispatcher({
      deviceTrust,
      accountRemote: service,
      confirmAction: (prompt) => runNativeTrustDialog(async (box) => {
        prompts.push(box);
        return { response: 1 };
      }, prompt),
    });
    t.after(() => tunnel.dispose());

    const pair = generateKeyPairSync('rsa', { modulusLength: 2048 });
    const jwkN = pair.publicKey.export({ format: 'jwk' }).n;
    const baseTarget = { subject: 'host-user', deviceId: 'local', spaceId: 'first',
      permissionTier: 'computer-use', serverOrigin: state.serverOrigin, method: 'account.remote' };

    // 1) Enable same-account sharing only -> cross-account open MUST be rejected (allowCrossAccount defaults false).
    await service.control({ action: 'enable' });
    const peerLease = randomUUID();
    const peerOpen = {
      ...baseTarget,
      actorUserId: 'peer-alice',
      params: { action: 'open', leaseId: peerLease, publicKey: jwkN, accessKind: 'grant', grantId: 'gr_1', actorDisplayName: 'Alice', actorUsername: 'alice' },
    };
    await assert.rejects(tunnel.dispatch(peerOpen), { code: 'DEVICE_TRUST_DENIED' });
    assert.equal(prompts.length, 0);

    // 2) Enable cross-account opt-in -> native prompt shows cross-account identity and grants lease.
    await service.control({ action: 'set-cross-account', enabled: true });
    const granted = await tunnel.dispatch(peerOpen);
    assert.equal(granted.deviceId, 'account_' + peerLease);
    assert.equal(prompts.length, 1);
    assert.match(prompts[0].title, /跨账号/);
    assert.match(prompts[0].message, /Alice/);
    assert.match(prompts[0].message, /@alice/);
    assert.match(prompts[0].detail, /gr_1/);

    // 3) Another peer cannot renew or close Alice's lease.
    await assert.rejects(tunnel.dispatch({
      ...baseTarget,
      actorUserId: 'peer-mallory',
      params: { action: 'renew', leaseId: peerLease, accessKind: 'grant', grantId: 'gr_2' },
    }), { code: 'DEVICE_TRUST_DENIED' });
    await assert.rejects(tunnel.dispatch({
      ...baseTarget,
      actorUserId: 'peer-mallory',
      params: { action: 'close', leaseId: peerLease, accessKind: 'grant', grantId: 'gr_2' },
    }), { code: 'DEVICE_TRUST_DENIED' });
    assert.ok(leases.lookup('account_' + peerLease));

    // 4) Own-account lease coexists; handleRevoked({ grantId: 'gr_1' }) only disconnects Alice's lease.
    const ownLease = randomUUID();
    await tunnel.dispatch({
      ...baseTarget,
      actorUserId: 'host-user',
      params: { action: 'open', leaseId: ownLease, publicKey: jwkN, accessKind: 'own' },
    });
    assert.ok(leases.lookup('account_' + ownLease));
    service.handleRevoked({ grantId: 'gr_1', granteeUserId: 'peer-alice', leaseIds: [peerLease] });
    assert.equal(leases.lookup('account_' + peerLease), undefined);
    assert.ok(leases.lookup('account_' + ownLease));

    // 5) Disabling cross-account sharing immediately revokes cross-account leases while keeping own leases.
    const peerLease2 = randomUUID();
    await tunnel.dispatch({ ...peerOpen, params: { ...peerOpen.params, leaseId: peerLease2 } });
    assert.ok(leases.lookup('account_' + peerLease2));
    await service.control({ action: 'set-cross-account', enabled: false });
    assert.equal(leases.lookup('account_' + peerLease2), undefined);
    assert.ok(leases.lookup('account_' + ownLease));

    // 6) Control list exposes shared devices + access, and invite/grant control actions work + close matching window.
    const snap = await service.control({ action: 'list' });
    assert.equal(snap?.allowCrossAccount, false);
    assert.equal(snap?.devices[0].ownership, 'shared');
    assert.equal(snap?.devices[0].ownerUsername, 'bob_dev');
    assert.equal(snap?.access.outgoingGrants.length, 1);

    await service.control({ action: 'connect', deviceId: 'peer-mac' });
    await service.control({ action: 'create-invite', deviceId: 'local', targetIdentifier: 'bob', note: 'help' });
    await service.control({ action: 'revoke-invite', invitationId: 'inv_1' });
    await service.control({ action: 'accept-invite', code: 'wri_test' });
    await service.control({ action: 'revoke-grant', grantId: 'gr_peer' });
    assert.equal(closedSharedWin, 1);
    assert.deepEqual(apiCalls.map((c) => c.fn), ['create', 'revoke-invite', 'accept', 'revoke-grant']);
    assert.ok(disconnected.includes('account_' + peerLease));

    // 7) Cross-account opt-in is strictly bound to the account that enabled it and never leaks across account switches.
    await service.control({ action: 'set-cross-account', enabled: true });
    assert.equal((await service.control({ action: 'list' }))?.allowCrossAccount, true);
    state.signedIn = false;
    changes.emit('state');
    state.signedIn = true;
    state.user = { id: 'second-user', displayName: 'Second User' };
    changes.emit('state');
    await service.control({ action: 'enable' });
    const secondSnap = await service.control({ action: 'list' });
    assert.equal(secondSnap?.sharing, true);
    assert.equal(secondSnap?.allowCrossAccount, false);
    await assert.rejects(tunnel.dispatch({ ...peerOpen, subject: 'second-user' }), { code: 'DEVICE_TRUST_DENIED' });
  });
});
