'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const { connectSessionReturns } = require('./dshd-session-returns');

test('only completed, activated local session returns reach a paired daemon, including after a restart', () => {
  const valid = {
    entityKind: 'session', direction: 'cloud-to-local', cloudRequested: true, placementConfirmed: true,
    activationConfirmed: true, state: 'COMPLETED', resumesLocalSessionId: 'a', targetNativeSessionId: 'b',
  };
  const remote = new EventEmitter();
  const writes = [];
  let publish;
  const stop = connectSessionReturns({
    wal: { listEntries: () => [valid] },
    transferEngine: { subscribeStateChanged(fn) { publish = fn; return () => { publish = null; }; } },
  }, remote);
  remote.daemon = { child: { stdin: { write(data) { writes.push(data); return true; } } } };
  remote.emit('harness-bound');
  assert.deepEqual(writes, ['session-return ["a","b"]\n']);
  writes.length = 0;
  for (const change of [
    { activationConfirmed: false }, { placementConfirmed: false }, { state: 'COMMITTED_UNHEALTHY' },
    { entityKind: 'bot' }, { direction: 'local-to-cloud' }, { resumesLocalSessionId: null }, { cloudRequested: false },
  ]) publish({ ...valid, ...change });
  assert.deepEqual(writes, []);
  publish({ ...valid, resumesLocalSessionId: 'b', targetNativeSessionId: 'c' });
  assert.deepEqual(writes, ['session-return ["b","c"]\n']);
  stop();
  assert.equal(publish, null);
  assert.equal(remote.listenerCount('harness-bound'), 0);
});

test('mobile catalog follows repeated returns and never advertises an invisible or cyclic destination', async t => {
  const { installDesktopRpcHooks, applyDaemonStdinLine } = await import('./dshd-daemon-hooks.mjs');
  const origin = 'harness-origin http://127.0.0.1:3030';
  const previous = globalThis.__dshdDesktopRpc;
  installDesktopRpcHooks();
  t.after(() => {
    applyDaemonStdinLine('harness-origin ');
    globalThis.__dshdDesktopRpc = previous;
  });
  const items = ['a', 'b', 'c', 'unrelated'].map(sessionId => ({ sessionId }));
  t.mock.method(globalThis, 'fetch', async (_url, init) => Response.json({
    type: 'server-response', rpcId: JSON.parse(init.body).rpcId, result: { ok: true, value: { items } },
  }));
  async function list() {
    const result = await globalThis.__dshdDesktopRpc.hostRpc({ method: 'session.list', payload: {} });
    return result.value.items.map(row => row.returnedSessionId);
  }
  applyDaemonStdinLine(origin);
  for (const malformed of ['{', '[]', '["a","a"]', '["a","../b"]']) {
    assert.equal(applyDaemonStdinLine('session-return ' + malformed), '');
  }
  applyDaemonStdinLine('session-return ["a","b"]');
  applyDaemonStdinLine('session-return ["b","c"]');
  applyDaemonStdinLine('session-return ["unrelated","private"]');
  assert.deepEqual(await list(), ['c', 'c', undefined, undefined]);
  applyDaemonStdinLine('session-return ["c","a"]');
  assert.deepEqual(await list(), [undefined, undefined, undefined, undefined]);
  applyDaemonStdinLine(origin);
  assert.deepEqual(await list(), [undefined, undefined, undefined, undefined]);
});
