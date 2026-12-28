'use strict';

const assert = require('node:assert/strict');
const { getEventListeners } = require('node:events');
const { test } = require('node:test');
const timers = require('node:timers/promises');
const { waitForCloudReadiness } = require('./runtime-readiness');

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

test('readiness retries have a finite budget, return the last reason and release all abort listeners', async t => {
  const { signal } = new AbortController();
  const sleep = t.mock.method(timers, 'setTimeout', async () => {});
  let reads = 0;
  const result = await waitForCloudReadiness({
    signal,
    probe: async () => ({
      state: 'waiting', reasonCode: 'MODEL_CATALOG_NOT_READY', attempt: ++reads,
    }),
    wake: async () => assert.fail('catalog publication does not require a wake'),
  });
  assert.deepEqual(result, { state: 'waiting', reasonCode: 'MODEL_CATALOG_NOT_READY', attempt: 13 });
  assert.equal(sleep.mock.callCount(), 12);
  assert.equal(getEventListeners(signal, 'abort').length, 0);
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
