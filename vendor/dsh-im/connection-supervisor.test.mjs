import assert from 'node:assert/strict';
import { test } from 'node:test';

import {
  ChannelConnectionSupervisor,
  DEFAULT_RETRY_DELAYS_MS,
  TokenConnectionSupervisor,
  createTokenConnectionSupervisor,
} from './plugin-src/host/channels/shared/connection-supervisor.mjs';

function createFakeTimers() {
  let nextId = 1;
  const active = new Map();
  const scheduledDelays = [];
  const setTimeoutImpl = (fn, delay) => {
    const id = nextId++;
    const handle = { id, fn, delay, unref() {} };
    active.set(id, handle);
    scheduledDelays.push(delay);
    return handle;
  };
  const clearTimeoutImpl = (handle) => {
    if (handle && active.has(handle.id)) {
      active.delete(handle.id);
    }
  };
  const runNext = async () => {
    const first = active.values().next().value;
    if (!first) return false;
    active.delete(first.id);
    first.fn();
    await flushMicrotasks();
    return true;
  };
  return {
    active,
    scheduledDelays,
    setTimeoutImpl,
    clearTimeoutImpl,
    runNext,
  };
}

async function flushMicrotasks(turns = 8) {
  for (let i = 0; i < turns; i += 1) {
    await Promise.resolve();
  }
}

test('all six supervisor modules preserve their exported classes and factory symbols', async () => {
  assert.equal(typeof ChannelConnectionSupervisor, 'function');
  assert.equal(typeof TokenConnectionSupervisor, 'function');
  assert.equal(typeof createTokenConnectionSupervisor, 'function');
  assert.deepEqual(DEFAULT_RETRY_DELAYS_MS, [250, 1_000, 3_000, 5_000, 10_000, 30_000]);

  assert.throws(() => new TokenConnectionSupervisor({}), /TokenConnectionSupervisor requires a channel/);

  for (const channel of ['feishu', 'dingtalk', 'qq', 'wecom', 'weixin']) {
    const mod = await import(`./plugin-src/host/channels/${channel}/connection-supervisor.mjs`);
    const indexMod = await import(`./plugin-src/host/channels/${channel}/index.mjs`);
    assert.equal(typeof mod.ConnectionSupervisor, 'function', `${channel} exports ConnectionSupervisor`);
    assert.equal(typeof mod.createConnectionSupervisor, 'function', `${channel} exports createConnectionSupervisor`);
    assert.equal(indexMod.ConnectionSupervisor, mod.ConnectionSupervisor, `${channel} index re-exports ConnectionSupervisor`);
    assert.equal(
      indexMod.createConnectionSupervisor,
      mod.createConnectionSupervisor,
      `${channel} index re-exports createConnectionSupervisor`,
    );

    const instance = mod.createConnectionSupervisor({
      controller: { initialize: async () => ({ totals: { configured: 0, connected: 0 } }), status: () => ({ totals: { configured: 0, connected: 0 } }) },
      harness: { ensureRunning: async () => {} },
    });
    assert.ok(instance instanceof mod.ConnectionSupervisor);
    assert.ok(instance instanceof ChannelConnectionSupervisor);
    assert.equal(typeof instance.wake, 'function');
    await instance.close();
  }
});

test('idle startup (configured === 0) resolves ready immediately without calling ensureRunning() or scheduling timers', async () => {
  for (const asyncStatus of [false, true]) {
    const timers = createFakeTimers();
    let ensureRunningCalls = 0;
    let initializeCalls = 0;
    const idleStatus = { totals: { configured: 0, connected: 0 }, bots: [] };
    const supervisor = createTokenConnectionSupervisor({
      channel: 'telegram',
      controller: {
        status: () => (asyncStatus ? Promise.resolve(idleStatus) : idleStatus),
        initialize: async () => {
          initializeCalls += 1;
          return idleStatus;
        },
      },
      harness: {
        ensureRunning: async () => {
          ensureRunningCalls += 1;
        },
      },
      setTimeoutImpl: timers.setTimeoutImpl,
      clearTimeoutImpl: timers.clearTimeoutImpl,
    }).start();

    const readyStatus = await supervisor.ready;
    assert.deepEqual(readyStatus, idleStatus);
    assert.equal(supervisor.dormant, true);
    assert.equal(ensureRunningCalls, 0);
    assert.equal(initializeCalls, 0);
    assert.equal(timers.active.size, 0);
    assert.deepEqual(timers.scheduledDelays, []);
    await supervisor.close();
  }
});

test('configured startup preserves retry backoff, error recovery, and 15s healthyIntervalMs polling', async () => {
  const timers = createFakeTimers();
  let ensureRunningCalls = 0;
  let initializeCalls = 0;
  let connected = 0;
  let failHarness = false;

  const supervisor = createTokenConnectionSupervisor({
    channel: 'discord',
    controller: {
      status: () => ({ totals: { configured: 1, connected }, bots: [{ botId: 'b1', connected: connected === 1 }] }),
      initialize: async () => {
        initializeCalls += 1;
        return { totals: { configured: 1, connected }, bots: [{ botId: 'b1', connected: connected === 1 }] };
      },
    },
    harness: {
      ensureRunning: async () => {
        ensureRunningCalls += 1;
        if (failHarness) throw new Error('auth-not-ready');
      },
    },
    logger: { warn() {} },
    setTimeoutImpl: timers.setTimeoutImpl,
    clearTimeoutImpl: timers.clearTimeoutImpl,
  }).start();

  assert.equal(supervisor.dormant, false);
  assert.deepEqual(timers.scheduledDelays, [0]);

  // First reconcile: 0/1 connected -> retry delay 250ms
  await timers.runNext();
  assert.equal(ensureRunningCalls, 1);
  assert.equal(initializeCalls, 1);
  assert.deepEqual(timers.scheduledDelays, [0, 250]);

  // Second reconcile: harness error -> retry delay 1000ms
  failHarness = true;
  await timers.runNext();
  assert.equal(ensureRunningCalls, 2);
  assert.equal(initializeCalls, 1);
  assert.deepEqual(timers.scheduledDelays, [0, 250, 1_000]);

  // Third reconcile: recovers and connects -> healthyIntervalMs 15000ms
  failHarness = false;
  connected = 1;
  await timers.runNext();
  assert.equal(ensureRunningCalls, 3);
  assert.equal(initializeCalls, 2);
  assert.deepEqual(timers.scheduledDelays, [0, 250, 1_000, 15_000]);

  // Subsequent error resets from index 0 (250ms again)
  failHarness = true;
  await timers.runNext();
  assert.deepEqual(timers.scheduledDelays, [0, 250, 1_000, 15_000, 250]);

  await supervisor.close();
  assert.equal(timers.active.size, 0);
});

test('regression: #reconcile() never schedules healthyIntervalMs when configured === 0 and wake() resets retryIndex', async () => {
  const timers = createFakeTimers();
  let configured = 1;
  let connected = 0;
  let ensureRunningCalls = 0;

  const supervisor = createTokenConnectionSupervisor({
    channel: 'slack',
    controller: {
      status: () => ({ totals: { configured, connected } }),
      initialize: async () => ({ totals: { configured, connected } }),
    },
    harness: {
      ensureRunning: async () => {
        ensureRunningCalls += 1;
      },
    },
    logger: { warn() {} },
    setTimeoutImpl: timers.setTimeoutImpl,
    clearTimeoutImpl: timers.clearTimeoutImpl,
  }).start();

  // Reconcile 1: 0/1 -> retry 250ms (#retryIndex becomes 1)
  await timers.runNext();
  assert.deepEqual(timers.scheduledDelays, [0, 250]);

  // Last bot deleted before next reconcile
  configured = 0;
  connected = 0;
  await timers.runNext();

  // Must transition to dormant with 0 active timers (never schedule 15_000ms)
  assert.equal(supervisor.dormant, true);
  assert.equal(timers.active.size, 0);
  assert.deepEqual(timers.scheduledDelays, [0, 250]);

  // Re-adding a bot and calling wake() must schedule immediately (0ms) and reset retryIndex to 0
  configured = 1;
  connected = 0;
  supervisor.wake();
  assert.equal(supervisor.dormant, false);
  assert.equal(timers.active.size, 1);
  assert.deepEqual(timers.scheduledDelays, [0, 250, 0]);

  // Next failure must use first retry delay (250ms), proving #retryIndex was reset
  await timers.runNext();
  assert.deepEqual(timers.scheduledDelays, [0, 250, 0, 250]);

  // After close(), wake() is a no-op
  await supervisor.close();
  const countBeforeClosedWake = timers.scheduledDelays.length;
  supervisor.wake();
  assert.equal(timers.active.size, 0);
  assert.equal(timers.scheduledDelays.length, countBeforeClosedWake);
  assert.equal(ensureRunningCalls, 3);
});

test('wake() called while #reconcile() is in-flight immediately reschedules when in-flight reconcile observes configured === 0', async () => {
  const timers = createFakeTimers();
  let configured = 1;
  let releaseInitialize;
  let initializeCalls = 0;

  const supervisor = createTokenConnectionSupervisor({
    channel: 'whatsapp',
    controller: {
      status: () => ({ totals: { configured, connected: configured } }),
      initialize: async () => {
        initializeCalls += 1;
        if (initializeCalls === 1) {
          await new Promise((resolve) => {
            releaseInitialize = resolve;
          });
          // Simulate stale snapshot returning 0 while a new bot was just saved concurrently
          return { totals: { configured: 0, connected: 0 } };
        }
        return { totals: { configured: 1, connected: 1 } };
      },
    },
    harness: { ensureRunning: async () => {} },
    setTimeoutImpl: timers.setTimeoutImpl,
    clearTimeoutImpl: timers.clearTimeoutImpl,
  }).start();

  // Start first reconcile (blocks inside initialize)
  const first = timers.active.values().next().value;
  timers.active.delete(first.id);
  first.fn();
  await flushMicrotasks();

  // Concurrent save calls wake() while reconcile #1 is still in-flight
  supervisor.wake();
  releaseInitialize();
  await flushMicrotasks();

  // Must NOT stay dormant; must have scheduled immediate 0ms reconcile
  assert.equal(supervisor.dormant, false);
  assert.equal(timers.active.size, 1);
  assert.deepEqual(timers.scheduledDelays, [0, 0]);

  // Second reconcile connects the newly saved bot and enters healthy polling
  await timers.runNext();
  assert.equal(initializeCalls, 2);
  assert.deepEqual(timers.scheduledDelays, [0, 0, 15_000]);
  await supervisor.close();
});

const NINE_CHANNELS = [
  { name: 'feishu', saveMethod: 'saveBot', removeMethod: 'removeBot', idKey: 'id', rpcImport: './plugin-src/host/channels/feishu/rpc.mjs', rpcFactory: 'createFeishuRpcHandler' },
  { name: 'dingtalk', saveMethod: 'save', removeMethod: 'remove', idKey: 'botId', rpcImport: './plugin-src/host/channels/dingtalk/rpc.mjs', rpcFactory: 'createDingtalkRpcHandler' },
  { name: 'qq', saveMethod: 'save', removeMethod: 'remove', idKey: 'botId', rpcImport: './plugin-src/host/channels/qq/rpc.mjs', rpcFactory: 'createQqRpcHandler' },
  { name: 'wecom', saveMethod: 'save', removeMethod: 'remove', idKey: 'botId', rpcImport: './plugin-src/host/channels/wecom/rpc.mjs', rpcFactory: 'createWecomRpcHandler' },
  { name: 'weixin', saveMethod: 'save', removeMethod: 'remove', idKey: 'botId', rpcImport: './plugin-src/host/channels/weixin/rpc.mjs', rpcFactory: 'createWeixinRpcHandler' },
  { name: 'slack', saveMethod: 'save', removeMethod: 'remove', idKey: 'botId', rpcImport: './plugin-src/host/channels/slack/rpc.mjs', rpcFactory: 'createSlackRpcHandler' },
  { name: 'telegram', saveMethod: 'save', removeMethod: 'remove', idKey: 'botId', rpcImport: './plugin-src/host/channels/telegram/rpc.mjs', rpcFactory: 'createTelegramRpcHandler' },
  { name: 'discord', saveMethod: 'save', removeMethod: 'remove', idKey: 'botId', rpcImport: './plugin-src/host/channels/discord/rpc.mjs', rpcFactory: 'createDiscordRpcHandler' },
  { name: 'whatsapp', saveMethod: 'save', removeMethod: 'remove', idKey: 'botId', rpcImport: './plugin-src/host/channels/whatsapp/rpc.mjs', rpcFactory: 'createWhatsappRpcHandler' },
];

for (const spec of NINE_CHANNELS) {
  test(`integration (${spec.name}): idle start -> save wakes -> delete last bot sleeps -> bot.reconnect RPC wakes`, async () => {
    const { createProductionController } = await import(`./plugin-src/host/channels/${spec.name}/production.mjs`);
    const rpcMod = await import(spec.rpcImport);
    const timers = createFakeTimers();

    let ensureRunningCalls = 0;
    let initializeCalls = 0;
    let capturedConfigStore = null;
    let capturedSupervisor = null;

    class FakeConfigStore {
      #bots = [];
      async load() { return this; }
      list() { return [...this.#bots]; }
      get(id) { return this.#bots.find((b) => b[spec.idKey] === id) ?? null; }
      async [spec.saveMethod](entry) {
        const idx = this.#bots.findIndex((b) => b[spec.idKey] === entry[spec.idKey]);
        if (idx >= 0) this.#bots[idx] = entry;
        else this.#bots.push(entry);
        return entry;
      }
      async [spec.removeMethod](id) {
        const idx = this.#bots.findIndex((b) => b[spec.idKey] === id);
        if (idx < 0) return null;
        const [removed] = this.#bots.splice(idx, 1);
        return removed;
      }
    }

    class FakeHarness {
      async ensureRunning() { ensureRunningCalls += 1; }
      stopManagedProcess() {}
    }

    class FakeController {
      #connected = new Set();
      constructor({ configStore }) {
        capturedConfigStore = configStore;
      }
      status() {
        const bots = capturedConfigStore.list().map((entry) => ({
          botId: entry[spec.idKey],
          id: entry[spec.idKey],
          connected: this.#connected.has(entry[spec.idKey]),
        }));
        const connectedCount = bots.filter((b) => b.connected).length;
        return {
          bots,
          accounts: bots,
          totals: { configured: bots.length, connected: connectedCount },
        };
      }
      async initialize() {
        initializeCalls += 1;
        for (const entry of capturedConfigStore.list()) {
          this.#connected.add(entry[spec.idKey]);
        }
        return this.status();
      }
      async bindCredentials() { return this.status(); }
      async startRegistration() { return {}; }
      async cancelRegistration() { return this.status(); }
      async disconnect() { return this.status(); }
      async startProvisioning() { return {}; }
      async registrationStatus() { return {}; }
      async submitVerification() { return this.status(); }
      async cancelProvisioning() { return {}; }
      async approveSender() { return this.status(); }
      async revokeSender() { return this.status(); }
      async setAccessPolicy() { return this.status(); }
      async reconnectBot(botId) {
        if (capturedConfigStore.list().some((b) => b[spec.idKey] === botId)) {
          this.#connected.add(botId);
        }
        return this.status();
      }
      async deleteBot(botId) {
        this.#connected.delete(botId);
        await capturedConfigStore[spec.removeMethod](botId);
        return this.status();
      }
      async close() {}
    }

    const fakeWorkspaces = {
      async reconcile() {},
      async ensure() {},
      async retireAfterConfigCommit() {},
      async beginRemoval(botId) { return { botId }; },
      async finishRemoval() {},
      async abortRemoval() {},
      decorateStatus: (value) => value,
    };

    const peer = { id: 'owner-peer', principal: { kind: 'owner' }, signal: new AbortController().signal };
    const ctx = {
      credentials: {},
      webServer: { port: 3080 },
      connection: {
        createPeer: () => peer,
        createSharedFetchHandler: () => ({ fetch: async () => new Response('{}') }),
      },
      typertGateway: {
        invoke: async () => ({}),
        wireStream: {
          open: async () => [],
          failure: (err) => ({ code: 'gateway/internal', message: err.message, details: {} }),
        },
      },
      logger: () => ({ info() {}, warn() {}, error() {}, debug() {} }),
    };

    // Import the channel's real supervisor factory so we test the real supervisor class with fake timers
    const supervisorMod = ['feishu', 'dingtalk', 'qq', 'wecom', 'weixin'].includes(spec.name)
      ? await import(`./plugin-src/host/channels/${spec.name}/connection-supervisor.mjs`)
      : await import('./plugin-src/host/channels/shared/connection-supervisor.mjs');
    const realCreateSupervisor = supervisorMod.createConnectionSupervisor ?? supervisorMod.createTokenConnectionSupervisor;

    const production = await createProductionController(ctx, {}, {
      ConfigStore: FakeConfigStore,
      HarnessClient: FakeHarness,
      Controller: FakeController,
      workspaces: fakeWorkspaces,
      singleOwnerGate: null,
      ownershipStore: {},
      createConnectionSupervisor: (options) => {
        capturedSupervisor = realCreateSupervisor({
          ...options,
          setTimeoutImpl: timers.setTimeoutImpl,
          clearTimeoutImpl: timers.clearTimeoutImpl,
        });
        return capturedSupervisor;
      },
    });

    // 1. Idle start: ready resolves immediately, 0 ensureRunning calls, 0 timers
    const initialStatus = await production.ready;
    assert.equal(initialStatus.totals.configured, 0);
    assert.equal(capturedSupervisor.dormant, true);
    assert.equal(ensureRunningCalls, 0);
    assert.equal(initializeCalls, 0);
    assert.equal(timers.active.size, 0);

    const testBotId = 'slack_0123456789abcdef01234567';

    // 2. Durable save / saveBot wakes dormant supervisor and connects new bot
    await capturedConfigStore[spec.saveMethod]({ [spec.idKey]: testBotId });
    assert.equal(capturedSupervisor.dormant, false);
    assert.equal(timers.active.size, 1);
    assert.equal(timers.scheduledDelays.at(-1), 0);

    await timers.runNext();
    assert.equal(ensureRunningCalls, 1);
    assert.equal(initializeCalls, 1);
    assert.equal(timers.active.size, 1);
    assert.equal(timers.scheduledDelays.at(-1), 15_000);
    assert.equal((await production.controller.status()).totals.connected, 1);

    // 3. Deleting the last bot transitions back to dormant on next reconciliation with 0 timers
    await production.controller.deleteBot(testBotId);
    await timers.runNext();
    assert.equal(capturedSupervisor.dormant, true);
    assert.equal(timers.active.size, 0);

    // 4. Calling bot.reconnect through channel RPC while dormant wakes the supervisor
    const rpcHandler = rpcMod[spec.rpcFactory](production.controller);
    const rpcResult = await rpcHandler('bot.reconnect', { botId: testBotId });
    assert.equal(rpcResult.ok, true);
    assert.equal(capturedSupervisor.dormant, false);
    assert.equal(timers.active.size, 1);
    assert.equal(timers.scheduledDelays.at(-1), 0);

    // Since 0 bots are configured, that reconcile returns cleanly to dormant with 0 timers
    await timers.runNext();
    assert.equal(capturedSupervisor.dormant, true);
    assert.equal(timers.active.size, 0);

    await production.close();
  });
}
