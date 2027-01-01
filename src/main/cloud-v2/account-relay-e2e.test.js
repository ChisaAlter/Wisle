'use strict';

const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const { test } = require('node:test');
const { buildShellApi } = require('../../preload');
const { createEnvironmentRegistry } = require('../../shared/env-client');
const { createDesktopRelay } = require('../../shared/env-client/desktop-relay');
const { createCloudV2Foundation } = require('./index');
const { LIVE_SERVER_AVAILABLE, startLiveWisleCloudProcess, rawApiJson } = require('../test-fixtures/cloud-live');
const { connectDesktop } = require('../test-fixtures/cloud-desktop');

async function openAccount(live, ipc, username) {
  const password = 'TemporaryPassword1!';
  const reg = await rawApiJson(live.baseUrl, '/api/v1/auth/register', {
    method: 'POST', body: { username, email: username + '@example.com', password },
  });
  assert.equal(reg.status, 201);
  const token = reg.json.data.accessToken;
  const registered = await rawApiJson(live.baseUrl, '/api/v1/devices/register', {
    method: 'POST', token, body: { name: 'Desktop', platform: 'darwin', arch: 'arm64', clientVersion: '0.3.0' },
  });
  assert.ok(registered.json.data);
  const login = await ipc.authAction({ action: 'login', usernameOrEmail: username, password });
  assert.ok(login.ok, login.code);
  const { connectionId } = login.connection;
  const state = await ipc.getState();
  assert.equal(state.signedIn, true);
  assert.equal(state.devices.length, 1);
  const credits = await ipc.getCredits({ connectionId, includeLedger: true });
  assert.ok(credits.ok, credits.code);
  const revoke = await ipc.authAction({ action: 'revokeDevice', connectionId, deviceId: state.devices[0].id });
  assert.ok(revoke.ok, revoke.code);
  const devices = await ipc.authAction({ action: 'refreshDevices', connectionId });
  assert.deepEqual(devices.devices, []);
  return login.connection;
}

async function exerciseStreams(client) {
  const call = async (method, request) => {
    const result = await client.rpc.call('/api', method, { args: { request } });
    assert.ok(result.ok, result.error?.code);
    return result.value;
  };
  const params = { operationId: randomUUID(), noDirectory: true };
  const first = await call('session/ensureBlank', params);
  const duplicate = await call('session/ensureBlank', params);
  assert.equal(duplicate.sessionId, first.sessionId);
  assert.equal(first.baseline.header.id, first.sessionId);
  const distinct = await call('session/ensureBlank', { operationId: randomUUID(), noDirectory: true });
  assert.notEqual(distinct.sessionId, first.sessionId);
  const conflict = await client.rpc.call('/api', 'session/ensureBlank', {
    args: { request: { operationId: randomUUID(), noDirectory: true, cwd: '/tmp/deep80-conflict' } },
  });
  assert.equal(conflict.ok, false);
  assert.equal(conflict.error?.code, 'gateway/bad-request');
  const second = await call('session/create', { title: 'Second' });
  const watch = new AbortController();
  const signal = AbortSignal.any([watch.signal, AbortSignal.timeout(15_000)]);
  const follow = sessionId => client.rpc.open('/api', 'session/follow', {
    args: { request: { address: { sessionId } } },
  }, signal)[Symbol.asyncIterator]();
  const one = follow(first.sessionId);
  const two = follow(second.sessionId);
  try {
    const [a, b] = await Promise.all([one.next(), two.next()]);
    assert.equal(a.value.header.id, first.sessionId);
    assert.equal(b.value.header.id, second.sessionId);
    const upload = await client.fileUpload.fetch('api/session/uploadFileBinary?sessionId=' + first.sessionId + '&name=cloud.txt', {
      method: 'POST', body: new Blob(['Hello from the relay']),
    });
    const file = await upload.json();
    assert.ok(file.ok);
    const sent = await call('session/prompt', {
      sessionId: first.sessionId, requestId: randomUUID(), mode: 'queue',
      content: [{ type: 'text', text: 'First conversation' }, { type: 'file', receiptId: file.value.receiptId }],
    });
    assert.ok(sent.accepted);
    await call('session/rename', { sessionId: second.sessionId, title: 'Renamed second' });
    const [x, y] = await Promise.all([one.next(), two.next()]);
    assert.equal(x.value.type, 'event');
    assert.equal(y.value.type, 'event');
    assert.notEqual(x.value.event.type, y.value.event.type);
    assert.ok(JSON.stringify(y.value.event).includes('Renamed second'));
    assert.ok((await client.botsRpc('bots.list')).ok);
  } finally {
    watch.abort();
    await Promise.allSettled([one.return(), two.return()]);
  }
}

test('two accounts on one service isolate devices, session streams, uploads, stale generations, logout and restart', {
  skip: LIVE_SERVER_AVAILABLE ? false : 'Build the adjacent Wisle-Cloud server first', timeout: 90_000,
}, async () => {
  const live = await startLiveWisleCloudProcess();
  const options = { userDataDir: live.tmpRoot, dshHome: live.tmpRoot, primaryOrigin: live.baseUrl };
  const foundation = createCloudV2Foundation(options);
  const { ipc, close } = connectDesktop(foundation, 'http://127.0.0.1:43123', buildShellApi);
  const accounts = [];
  try {
    try {
      assert.equal((await ipc.getState()).signedIn, false);
      for (const name of ['desktop-one', 'desktop-two']) {
        const connection = await openAccount(live, ipc, name);
        const { connectionId, spaceId, generationId, targetKey } = connection;
        const idle = await ipc.ensureReady({ connectionId, spaceId, generationId, wake: false });
        assert.equal(idle.ok, false);
        assert.equal(idle.code, 'RUNTIME_NOT_RUNNING');
        assert.equal(idle.probe.reasonCode, idle.code);
        const ready = await ipc.ensureReady({ connectionId, spaceId, wake: true });
        assert.ok(ready.ok, ready.code);
        // Wisle-Cloud advertises the cross-mode cloudFeatures intersection from
        // /runtime/probe (and /capabilities), which does not include ensureBlank
        // and leaves createSession false. The bundled self-hosted runner does
        // implement session/ensureBlank and session/create; exerciseStreams
        // proves the actual RPCs, replay idempotency and input rejection below.
        assert.equal(ready.probe.capabilities.ensureBlank, undefined);
        assert.equal(ready.probe.capabilities.createSession, false);
        assert.equal(ready.probe.capabilities.executionSwitches, true);
        const registry = createEnvironmentRegistry();
        const client = registry.register({
          targetKey, generationId, targetRef: connection, capabilities: ready.probe.capabilities,
          relay: createDesktopRelay(ipc, connection), gatewayOrigin: 'https://desktop.invalid', gatewayToken: '',
        });
        assert.ok((await client.fetchModelCatalog()).groups);
        await exerciseStreams(client);
        const renewed = await ipc.authAction({ action: 'selectSpace', connectionId, spaceId });
        assert.ok(renewed.ok, renewed.code);
        await assert.rejects(client.fetchModelCatalog(), { code: 'CONNECTION_CHANGED' });
        registry.unregister(targetKey);
        accounts.push(renewed.connection);
      }
      assert.equal(foundation.gateway.listTargets().length, 2);
      const logout = await ipc.authAction({ action: 'logout', connectionId: accounts[0].connectionId });
      assert.equal(logout.serverLoggedOut, true);
      assert.equal(foundation.gateway.listTargets().length, 1);
      assert.equal((await ipc.getCredits({ connectionId: accounts[1].connectionId })).ok, true);
    } finally {
      close();
      foundation.dispose();
    }
    const restarted = createCloudV2Foundation(options);
    const restored = connectDesktop(restarted, 'http://127.0.0.1:43124', buildShellApi);
    try {
      const next = await restored.ipc.getState();
      assert.equal(next.signedIn, false);
      const retained = next.targets.find(row => row.targetKey === accounts[1].targetKey);
      assert.equal(retained.available, false);
    } finally {
      restored.close();
      restarted.dispose();
    }
  } finally {
    await live.stop();
  }
});
