import test from 'node:test';
import assert from 'node:assert/strict';
import { hostCall, unwrapHost } from './backend.js';

test('hostCall uses client.hostRpc and throws harness-down copy', async () => {
  const calls = [];
  const client = {
    async hostRpc(method, payload) {
      calls.push([method, payload]);
      return { ok: true, value: { items: [1] } };
    },
  };
  const value = await hostCall(client, 'session.list', {});
  assert.deepEqual(value, { items: [1] });
  assert.deepEqual(calls, [['session.list', {}]]);
});

test('hostCall surfaces business errors and missing client method', async () => {
  await assert.rejects(
    () => hostCall({
      async hostRpc() {
        return { ok: false, error: { message: 'session-not-found' } };
      },
    }, 'session.history', {}),
    /session-not-found/,
  );
  await assert.rejects(
    () => hostCall({}, 'session.list', {}),
    /请先启动桌面端|hostRpc/,
  );
});

test('unwrapHost maps ok:false error strings and preserves structured error metadata', async () => {
  const { isLivePeerDeleteSourceOnlyError, isPeerOfflineError } = await import('./peer-provenance.js');
  assert.equal(unwrapHost({ ok: true, value: 3 }), 3);
  assert.throws(() => unwrapHost({ ok: false, error: 'nope' }), /nope/);

  let offlineErr;
  try {
    unwrapHost({
      ok: false,
      error: { code: 'peer/offline', message: 'Target shared device is offline', details: { machineId: 'mch_1' }, data: { retryable: true } },
    });
  } catch (err) {
    offlineErr = err;
  }
  assert.ok(offlineErr instanceof Error);
  assert.equal(offlineErr.message, 'Target shared device is offline');
  assert.equal(/** @type {any} */ (offlineErr).code, 'peer/offline');
  assert.deepEqual(/** @type {any} */ (offlineErr).details, { machineId: 'mch_1' });
  assert.deepEqual(/** @type {any} */ (offlineErr).data, { retryable: true });
  assert.equal(isPeerOfflineError(offlineErr), true);

  let deleteErr;
  try {
    unwrapHost({
      ok: false,
      error: { code: 'LIVE_PEER_DELETE_SOURCE_ONLY', message: '共享工作区仅允许在源设备本地移除' },
    });
  } catch (err) {
    deleteErr = err;
  }
  assert.ok(deleteErr instanceof Error);
  assert.equal(/** @type {any} */ (deleteErr).code, 'LIVE_PEER_DELETE_SOURCE_ONLY');
  assert.equal(isLivePeerDeleteSourceOnlyError(deleteErr), true);
});

test('gitCall unwraps nested git.js { ok:false, message } and preserves error.code', async () => {
  const { gitCall } = await import('./backend.js');
  await assert.rejects(
    () => gitCall({
      async gitRpc() {
        return { ok: true, value: { ok: false, code: 'peer/offline', message: 'Git status is unavailable.' } };
      },
    }, 'git-status', 'C:\\'),
    (err) => err instanceof Error && /unavailable/.test(err.message) && /** @type {any} */ (err).code === 'peer/offline',
  );
  await assert.rejects(
    () => gitCall({
      async gitRpc() {
        return { ok: false, error: { code: 'peer/offline', message: 'Target shared device is offline' } };
      },
    }, 'git-status', 'C:\\'),
    (err) => err instanceof Error && /** @type {any} */ (err).code === 'peer/offline',
  );
});
