'use strict';

const assert = require('node:assert/strict');
const { getEventListeners } = require('node:events');
const { test } = require('node:test');
const timers = require('node:timers/promises');
const { inspectTargetCatalogEmpty, waitForCloudReadiness } = require('./runtime-readiness');

test('readiness waits for the catalog even if the process is already marked ready', async () => {
  const probe = [
    { state: 'ready', compatible: true, modelCatalogReady: false },
    { state: 'ready', compatible: true, modelCatalogReady: true },
  ];
  const result = await waitForCloudReadiness({
    probe: async () => probe.shift(), wake: async () => assert.fail('runtime is already up'),
  });
  assert.equal(result.modelCatalogReady, true);
  assert.equal(probe.length, 0);
});

test('readiness retries follow the 45s commercial backoff budget, return the last reason and release all abort listeners', async t => {
  const { signal } = new AbortController();
  const delays = [];
  const sleep = t.mock.method(timers, 'setTimeout', async (ms) => { delays.push(ms); });
  let reads = 0;
  const progress = [];
  const result = await waitForCloudReadiness({
    signal,
    onProgress: (info) => progress.push(info),
    probe: async () => ({
      state: 'waiting', reasonCode: 'MODEL_CATALOG_NOT_READY', attempt: ++reads,
    }),
    wake: async () => assert.fail('catalog publication does not require a wake'),
  });
  assert.deepEqual(result, { state: 'waiting', reasonCode: 'MODEL_CATALOG_NOT_READY', attempt: 19 });
  assert.equal(sleep.mock.callCount(), 18);
  assert.equal(delays[0], 500);
  assert.ok(delays.some((d) => d === 3000), 'backoff must cap at 3000ms');
  assert.equal(delays.reduce((sum, d) => sum + d, 0), 45_000, 'total virtual backoff must match 45s budget');
  assert.equal(progress.length, 19);
  assert.equal(progress[0].reasonCode, 'MODEL_CATALOG_NOT_READY');
  assert.equal(getEventListeners(signal, 'abort').length, 0);
});

test('readiness respects custom fast deadlineMs and wakes a stopped space exactly once', async () => {
  let wakeCalls = 0;
  let probes = 0;
  const states = [];
  const result = await waitForCloudReadiness({
    deadlineMs: 60,
    initialDelayMs: 5,
    maxDelayMs: 15,
    onProgress: (info) => states.push(info.reasonCode),
    probe: async () => {
      probes += 1;
      if (probes === 1) return { state: 'waiting', reasonCode: 'RUNTIME_NOT_RUNNING' };
      if (probes === 2) return { state: 'waiting', reasonCode: 'RUNTIME_STARTING' };
      return { state: 'ready', compatible: true, modelCatalogReady: true };
    },
    wake: async () => { wakeCalls += 1; },
  });
  assert.equal(result.state, 'ready');
  assert.equal(wakeCalls, 1);
  assert.deepEqual(states, ['RUNTIME_NOT_RUNNING', 'RUNTIME_STARTING']);
});

test('incompatible, denied and unknown readiness responses never wake or retry', async () => {
  for (const result of [
    { state: 'waiting', reasonCode: 'RUNTIME_NOT_RUNNING', compatible: false },
    { state: 'failed', reasonCode: 'RUNTIME_NOT_RUNNING' },
    { state: 'waiting', reasonCode: 'FORBIDDEN' },
    { state: 'waiting', reasonCode: 'INSUFFICIENT_CREDITS' },
    { state: 'waiting', reasonCode: 'UNRECOGNIZED' },
  ]) {
    let count = 0;
    assert.equal(await waitForCloudReadiness({
      probe: async () => { count++; return result; },
      wake: async () => assert.fail('request not authorized'),
    }), result);
    assert.equal(count, 1);
  }
});

test('a stale connection interrupts the catalog delay without starting another request', async t => {
  const controller = new AbortController();
  const { signal } = controller;
  const sleeping = Promise.withResolvers();
  const probe = t.mock.fn(async () => ({ state: 'waiting', reasonCode: 'MODEL_CATALOG_NOT_READY' }));
  t.mock.method(timers, 'setTimeout', () => {
    sleeping.resolve();
    return new Promise(() => {});
  });
  const pending = waitForCloudReadiness({ signal, probe, wake: async () => assert.fail() });
  await sleeping.promise;
  controller.abort();
  await assert.rejects(pending, { code: 'CONNECTION_CHANGED' });
  assert.equal(probe.mock.callCount(), 1);
  assert.equal(getEventListeners(signal, 'abort').length, 0);
});

test('inspectTargetCatalogEmpty distinguishes empty configured catalog from populated or failing catalogs', async () => {
  const makeRegistry = (reply) => ({
    get: () => ({ rpc: { call: async () => (typeof reply === 'function' ? reply() : reply) } }),
  });

  // Live wisle.net shape: running sandbox with zero routable providers/groups
  assert.deepEqual(
    await inspectTargetCatalogEmpty(makeRegistry({
      ok: true,
      value: { default: { provider: 'qa', model: 'm1' }, routableProviders: [], groups: [], failures: [] },
    }), 'tk-1'),
    { empty: true, reasonCode: 'MODEL_CATALOG_EMPTY' },
  );

  // Populated catalog is not empty
  assert.deepEqual(
    await inspectTargetCatalogEmpty(makeRegistry({
      ok: true,
      value: { routableProviders: ['deepseek'], groups: [{ id: 'deepseek', models: [{ id: 'deepseek-chat' }] }], failures: [] },
    }), 'tk-1'),
    { empty: false },
  );

  // Non-empty failures array or RPC failure returns null so caller keeps waiting
  assert.equal(
    await inspectTargetCatalogEmpty(makeRegistry({
      ok: true,
      value: { routableProviders: [], groups: [], failures: [{ provider: 'deepseek', message: 'retrying' }] },
    }), 'tk-1'),
    null,
  );
  assert.equal(
    await inspectTargetCatalogEmpty(makeRegistry({ ok: false, error: { code: 'RUNTIME_UNAVAILABLE' } }), 'tk-1'),
    null,
  );
});

test('waitForCloudReadiness fails fast with MODEL_CATALOG_EMPTY after 2 consecutive empty confirmations and recovers if warming populates', async (t) => {
  t.mock.method(timers, 'setTimeout', async () => {});
  let probes = 0;
  let inspections = 0;
  const emptyResult = await waitForCloudReadiness({
    deadlineMs: 65_000,
    probe: async () => {
      probes += 1;
      return { state: 'waiting', runtimeState: 'running', compatible: true, modelCatalogReady: false, reasonCode: 'MODEL_CATALOG_NOT_READY' };
    },
    inspectEmptyCatalog: async () => {
      inspections += 1;
      return { empty: true, reasonCode: 'MODEL_CATALOG_EMPTY' };
    },
    wake: async () => assert.fail('must not wake an already running space'),
  });
  assert.equal(emptyResult.state, 'failed');
  assert.equal(emptyResult.reasonCode, 'MODEL_CATALOG_EMPTY');
  assert.equal(emptyResult.modelCatalogReady, false);
  assert.equal(probes, 3, 'fails fast after 2 misses + 2 consecutive empty confirmations instead of looping 65s');
  assert.equal(inspections, 2);

  // Genuine warming: first inspection empty, second sees models populating -> waits and resolves ready
  let p2 = 0;
  let i2 = 0;
  const recovered = await waitForCloudReadiness({
    deadlineMs: 65_000,
    probe: async () => {
      p2 += 1;
      if (p2 < 4) return { state: 'waiting', runtimeState: 'running', compatible: true, modelCatalogReady: false, reasonCode: 'MODEL_CATALOG_NOT_READY' };
      return { state: 'ready', runtimeState: 'running', compatible: true, modelCatalogReady: true, reasonCode: 'OK' };
    },
    inspectEmptyCatalog: async () => {
      i2 += 1;
      return i2 === 1 ? { empty: true, reasonCode: 'MODEL_CATALOG_EMPTY' } : { empty: false };
    },
    wake: async () => assert.fail('must not wake'),
  });
  assert.equal(recovered.state, 'ready');
  assert.equal(recovered.modelCatalogReady, true);
});
