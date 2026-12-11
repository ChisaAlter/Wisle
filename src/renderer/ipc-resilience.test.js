'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');
const { normalizeIpcError, createInitialLoader, safeClose } = require('./ipc-resilience');

test('normalizeIpcError strips Electron IPC prefix and handles diverse inputs', () => {
  assert.equal(
    normalizeIpcError(new Error("Error invoking remote method 'shell:update-center-state': Error: 无法连接到更新服务")),
    '无法连接到更新服务',
  );
  assert.equal(
    normalizeIpcError("Error invoking remote method 'dsh:bg-desktop-command': 后台桌面尚未启动"),
    '后台桌面尚未启动',
  );
  assert.equal(normalizeIpcError({ message: 'Error: 网络超时' }), '网络超时');
  assert.equal(normalizeIpcError('', '默认提示'), '默认提示');
  assert.equal(normalizeIpcError(null, '默认提示'), '默认提示');
  assert.equal(normalizeIpcError(undefined, '默认提示'), '默认提示');
});

test('createInitialLoader handles rejection, guards concurrent retries, and recovers on retry', async () => {
  let calls = 0;
  /** @type {Array<(value: any) => void>} */
  const resolvers = [];
  /** @type {Array<(error: any) => void>} */
  const rejecters = [];
  const successes = [];
  const errors = [];
  const loadingStates = [];

  const loader = createInitialLoader({
    load: () => new Promise((resolve, reject) => {
      calls += 1;
      resolvers.push(resolve);
      rejecters.push(reject);
    }),
    onSuccess: (value) => successes.push(value),
    onError: (msg) => errors.push(msg),
    onLoadingChange: (loading) => loadingStates.push(loading),
    fallbackMessage: '加载失败',
  });

  const firstAttempt = loader.load();
  // Concurrent retry while in flight is ignored.
  const concurrentAttempt = loader.retry();
  assert.equal(calls, 1);
  assert.equal(loader.isLoading(), true);
  assert.equal(await concurrentAttempt, false);

  rejecters[0](new Error("Error invoking remote method 'test:load': Error: IPC 连接中断"));
  assert.equal(await firstAttempt, false);
  assert.equal(loader.isLoading(), false);
  assert.equal(loader.isSettled(), false);
  assert.deepEqual(errors, ['IPC 连接中断']);
  assert.deepEqual(successes, []);

  // Retry succeeds.
  const retryAttempt = loader.retry();
  assert.equal(calls, 2);
  resolvers[1]({ ok: true });
  assert.equal(await retryAttempt, true);
  assert.equal(loader.isSettled(), true);
  assert.deepEqual(successes, [{ ok: true }]);
  assert.deepEqual(loadingStates, [true, false, true, false]);
});

test('createInitialLoader respects shouldApply guard and synchronous throws', async () => {
  let apply = false;
  const errors = [];
  const loader = createInitialLoader({
    load: () => { throw new Error('sync boom'); },
    onSuccess: () => {},
    onError: (msg) => errors.push(msg),
    shouldApply: () => apply,
  });

  assert.equal(await loader.load(), false);
  assert.deepEqual(errors, []);

  apply = true;
  assert.equal(await loader.retry(), false);
  assert.deepEqual(errors, ['sync boom']);
});

test('safeClose invokes closeFn and falls back on rejection, sync throw, or missing closeFn', async () => {
  let fallbackCount = 0;
  const fallback = () => { fallbackCount += 1; };

  await safeClose(() => Promise.resolve(), fallback);
  assert.equal(fallbackCount, 0);

  await safeClose(() => Promise.reject(new Error('ipc closed')), fallback);
  assert.equal(fallbackCount, 1);

  await safeClose(() => { throw new Error('sync close fail'); }, fallback);
  assert.equal(fallbackCount, 2);

  await safeClose(null, fallback);
  assert.equal(fallbackCount, 3);
});
