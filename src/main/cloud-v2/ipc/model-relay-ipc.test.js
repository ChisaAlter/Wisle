'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');
const { createRegisterIpc, ipcFailure } = require('../../ipc-register');
const {
  registerModelRelayIpc,
  MODEL_RELAY_LIST_CHANNEL,
  MODEL_RELAY_RESOLVE_ROUTE_CHANNEL,
} = require('./model-relay-ipc');

function makeEnv(cloudV2) {
  const handlers = new Map();
  const mainFrame = { url: 'http://127.0.0.1:43123/index.html' };
  const harnessWebContents = { mainFrame, isDestroyed: () => false, send() {}, on() {} };
  const register = createRegisterIpc({
    handle: (channel, fn) => handlers.set(channel, fn),
    on: () => {},
  });
  const senderOptions = {
    surfaces: {
      harness: harnessWebContents,
      harnessOrigin: 'http://127.0.0.1:43123',
      boot: null,
      launcher: null,
    },
    isBootUrl: (url) => typeof url === 'string' && url.startsWith('file://'),
    isHarnessUrl: (url, origin) => typeof url === 'string' && typeof origin === 'string' && url.startsWith(origin),
    isLauncherUrl: () => false,
  };
  const mount = (channel, handler) => register({ channel, handler, senderOptions });
  const request = (schema, failure, run) => async (_event, input = {}) => {
    const parsed = schema.safeParse(input);
    if (!parsed.success) return ipcFailure('VALIDATION_ERROR', 'Invalid input');
    if (!cloudV2) return ipcFailure('CLOUD_V2_UNAVAILABLE', 'Unavailable');
    try {
      return await run(cloudV2, parsed.data);
    } catch (error) {
      return ipcFailure('MODEL_RELAY_ROUTE_FAILED', error instanceof Error ? error.message : failure);
    }
  };
  registerModelRelayIpc({ mount, request });
  const validEvent = { sender: harnessWebContents, senderFrame: mainFrame };
  return { handlers, validEvent };
}

test('model relay IPC is contract-registered and only accepts harness main-frame senders', async () => {
  let calls = 0;
  const { handlers } = makeEnv({
    modelRelay: {
      list: async () => { calls += 1; return []; },
      resolveHarnessRoute: async () => ({ provider: 'p', model: 'm' }),
    },
  });
  assert.ok(handlers.has(MODEL_RELAY_LIST_CHANNEL));
  assert.ok(handlers.has(MODEL_RELAY_RESOLVE_ROUTE_CHANNEL));

  const badEvents = [
    { sender: {}, senderFrame: { url: 'https://evil.example/' } },
    { sender: { mainFrame: {} }, senderFrame: { url: 'https://evil.example/sub' } },
  ];
  for (const ev of badEvents) {
    await assert.rejects(handlers.get(MODEL_RELAY_LIST_CHANNEL)(ev), (err) => err.code === 'ERR_DSH_IPC_SENDER');
  }
  assert.equal(calls, 0);
});

test('model relay list returns clean allowlisted entries and degrades without INTERNAL_ERROR', async () => {
  const missingService = makeEnv({});
  const empty = await missingService.handlers.get(MODEL_RELAY_LIST_CHANNEL)(missingService.validEvent);
  assert.deepEqual(empty, { ok: true, value: [] });

  const secretEntry = {
    execution: 'relay',
    relayKey: 'dev-1:magpie:model-a',
    sourceDeviceId: 'dev-1',
    providerKind: 'magpie',
    modelId: 'model-a',
    label: 'Model A',
    deviceName: 'Studio PC',
    baseUrl: 'http://127.0.0.1:1234/v1',
    apiKey: 'sk-secret-must-not-leak',
    token: 'tok-secret',
  };
  const env = makeEnv({
    accounts: { restore: async () => {} },
    modelRelay: {
      list: async () => [secretEntry, { ...secretEntry, relayKey: '' }, { execution: 'local', modelId: 'x' }],
      resolveHarnessRoute: async () => ({ provider: 'wisle-relay-1', model: 'model-a' }),
    },
  });
  const listed = await env.handlers.get(MODEL_RELAY_LIST_CHANNEL)(env.validEvent);
  assert.equal(listed.ok, true);
  assert.equal(listed.value.length, 1);
  assert.deepEqual(listed.value[0], {
    execution: 'relay',
    relayKey: 'dev-1:magpie:model-a',
    sourceDeviceId: 'dev-1',
    providerKind: 'magpie',
    modelId: 'model-a',
    label: 'Model A',
    deviceName: 'Studio PC',
  });
  assert.equal(JSON.stringify(listed).includes('secret'), false);

  const failing = makeEnv({
    modelRelay: {
      list: async () => { throw Object.assign(new Error('offline'), { code: 'MODEL_SOURCE_OFFLINE' }); },
    },
  });
  const failed = await failing.handlers.get(MODEL_RELAY_LIST_CHANNEL)(failing.validEvent);
  assert.equal(failed.ok, false);
  assert.equal(failed.code, 'MODEL_SOURCE_OFFLINE');
  assert.notEqual(failed.code, 'INTERNAL_ERROR');
});

test('model relay resolve-route strictly validates input and passes only clean routes and codes', async () => {
  const seen = [];
  const env = makeEnv({
    modelRelay: {
      list: async () => [],
      resolveHarnessRoute: async (entry) => {
        seen.push(entry);
        return { provider: 'wisle-relay-route', model: 'magpie/qwen', extra: 'ignored' };
      },
    },
  });
  const invoke = handlersInvoke(env);
  const fullListEntry = {
    execution: 'relay',
    relayKey: 'dev-1:ccswitch:model-b',
    sourceDeviceId: 'dev-1',
    providerKind: 'ccswitch',
    modelId: 'model-b',
    label: 'Model B',
    deviceName: 'Laptop',
    online: true,
  };
  const ok = await invoke(MODEL_RELAY_RESOLVE_ROUTE_CHANNEL, fullListEntry);
  assert.deepEqual(ok, { ok: true, value: { provider: 'wisle-relay-route', model: 'magpie/qwen' } });
  assert.equal(seen.length, 1);

  const bad = await invoke(MODEL_RELAY_RESOLVE_ROUTE_CHANNEL, {
    ...fullListEntry, baseUrl: 'http://attacker.example', userId: 'spoof',
  });
  assert.equal(bad.ok, false);
  assert.equal(bad.code, 'VALIDATION_ERROR');
  assert.equal(seen.length, 1, 'strict schema blocks before relay service runs');

  const offlineEnv = makeEnv({
    modelRelay: {
      resolveHarnessRoute: async () => {
        throw Object.assign(new Error('Source device is offline'), { code: 'MODEL_SOURCE_OFFLINE' });
      },
    },
  });
  const offline = await handlersInvoke(offlineEnv)(MODEL_RELAY_RESOLVE_ROUTE_CHANNEL, fullListEntry);
  assert.equal(offline.ok, false);
  assert.equal(offline.code, 'MODEL_SOURCE_OFFLINE');
  assert.notEqual(offline.code, 'INTERNAL_ERROR');
});

function handlersInvoke(env) {
  return (channel, args) => env.handlers.get(channel)(env.validEvent, args);
}
