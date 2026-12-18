'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const { generateKeyPairSync, privateDecrypt, randomBytes, randomUUID } = require('node:crypto');
const { createAccountRemote } = require('./account-remote');
const { createAccountRemoteLeases, ACCOUNT_REMOTE_TTL, ACCOUNT_REMOTE_OPEN_TIMEOUT } = require('../account-remote-leases');
const { createTunnelDispatcher } = require('./tunnel-dispatch');
const { createDeviceTrustManager } = require('./device-trust');
const { withOwnedTempDir } = require('../../shared/fs-safe');

function fixture() {
  const state = { signedIn: true, user: { id: 'user' }, serverOrigin: 'https://wisle.net',
    trustMode: { sealIntact: true }, deviceState: { deviceId: 'local' }, activeSpaceId: 'first', tunnelConnected: true };
  const changes = new EventEmitter();
  /** @type {Record<string, any>} */
  const config = {};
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
    accountRemote: async () => ({ items: ['local', 'other-local-space', 'work', 'home'].map(deviceId => ({ deviceId, available: true })) }),
  };
  const service = createAccountRemote({ remote, getCloud: () => cloud, loadConfig: () => config,
    saveConfig: patch => Object.assign(config, patch), openWindow: ({ onClosed }) => ({
      ready: Promise.resolve(), close: onClosed, focus: () => {},
    }) });
  const stop = service.start();
  const target = { actorUserId: 'user', subject: 'user', deviceId: 'local', spaceId: 'first',
    permissionTier: 'computer-use', serverOrigin: state.serverOrigin };
  return { service, target, disconnected, leases, state, published, changes, stop };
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
