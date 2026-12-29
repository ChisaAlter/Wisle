import assert from 'node:assert/strict';
import test from 'node:test';
import { createEnvironmentRegistry } from '../../../src/shared/env-client/environment-registry.js';
import { clientKey } from '../src/client/target-addresses.js';
import { createTargetRouter } from '../src/client/target-router.js';

const local = { kind: 'local', targetKey: 'desktop' };
const cloud = { kind: 'primary-cloud', targetKey: 'account', transport: 'desktop-ipc' };

function setup(create, list) {
  const registry = createEnvironmentRegistry();
  const register = generationId => registry.register({
    targetKey: cloud.targetKey, targetRef: cloud, generationId, gatewayOrigin: 'http://127.0.0.1',
  });
  const client = register(1);
  client.rpc.call = async (channel, endpoint, payload) => {
    assert.equal(channel, '/api');
    if (endpoint === 'session/list') return { ok: true, value: { items: list() } };
    assert.equal(endpoint, 'session/create');
    const { sessionId } = payload.args.request;
    assert.deepEqual(payload, { args: { request: { sessionId } } });
    assert.doesNotMatch(sessionId, /^[a-f0-9]{64}$/);
    return { ok: true, value: await create(sessionId) };
  };
  const localCalls = [];
  const next = {
    call(_channel, method, payload) {
      localCalls.push([method, payload.args.request]);
      return { ok: true, value: { sessionId: 'local-' + localCalls.length } };
    },
  };
  const send = async (name, request) =>
    (await router.call(next, '/api', name, { args: { request } })).value;
  const host = {
    sessions: {
      ensureBlank: params => send('session/ensureBlank', params),
      create: async params => (await send('session/create', params)).sessionId,
    },
  };
  const router = createTargetRouter({ registry, getState: () => ({ targets: [local, cloud] }), host });
  if (list) router.attach(client);
  return { router, registry, register, localCalls, host };
}

test('overlapping cloud, local and background creation keep independent addresses', async () => {
  const ready = Promise.withResolvers();
  const release = Promise.withResolvers();
  const { router, registry, localCalls, host } = setup(async sessionId => {
    ready.resolve(sessionId);
    await release.promise;
    return { sessionId };
  });
  const remote = router.createBlank(cloud);
  const native = await ready.promise;
  assert.equal(await router.createBlank(local), 'local-1');
  assert.equal(await host.sessions.create({ cwd: '/local/project' }), 'local-2');
  assert.equal(localCalls[0][0], 'session/ensureBlank');
  assert.equal(localCalls[0][1].noDirectory, true);
  assert.deepEqual(localCalls[1], ['session/create', { cwd: '/local/project' }]);
  release.resolve();
  const result = await remote;
  assert.equal(result, clientKey(cloud.targetKey, native));
  assert.equal(registry.nativeSessionId(result), native);
});

test('a mismatched create reply cannot bind a different session or retain a failed reservation', async () => {
  let native;
  const { router, registry, localCalls } = setup(id => {
    native = id;
    return { sessionId: 'different' };
  });
  await assert.rejects(router.createBlank(cloud), { code: 'SESSION_TARGET_MISMATCH' });
  assert.ok(native);
  for (const id of [native, 'different']) assert.equal(registry.resolveSessionTarget(clientKey(cloud.targetKey, id)), null);
  assert.deepEqual(localCalls, []);
});

test('a late creation reply after re-login cannot affect the replacement connection', async () => {
  const { router, registry, register, localCalls } = setup(sessionId => {
    registry.unregister(cloud.targetKey);
    register(2);
    return { sessionId };
  });
  await assert.rejects(router.createBlank(cloud), { code: 'target/offline' });
  assert.deepEqual(localCalls, []);
});

test('an id-only native receipt publishes its scoped catalog row before opening the composer', async () => {
  let native;
  const { router, host } = setup(sessionId => {
    native = sessionId;
    return { sessionId };
  }, () => [{ sessionId: native, cwd: '/remote/scratch', blank: true }]);
  const rows = [];
  host.sessions.handleSessionAdded = row => rows.push(row);
  const id = await router.createBlank(cloud);
  assert.equal(rows.length, 1);
  assert.equal(rows[0].sessionId, id);
  assert.equal(rows[0].backend, 'cloud');
  assert.equal(rows[0].target.nativeSessionId, native);
  assert.equal(rows[0].target.targetKey, cloud.targetKey);
  assert.equal(rows[0].cwd, '/remote/scratch');
});

test('a fresh session absent from the target catalog is not opened or routed locally', async () => {
  const { router, localCalls } = setup(sessionId => ({ sessionId }), () => []);
  await assert.rejects(router.createBlank(cloud), { code: 'SESSION_TARGET_MISMATCH' });
  assert.deepEqual(localCalls, []);
});
