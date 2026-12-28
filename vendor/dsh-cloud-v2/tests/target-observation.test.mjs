import assert from 'node:assert/strict';
import test from 'node:test';
import { setImmediate as settle } from 'node:timers/promises';
import { offlineSessions } from '../src/client/offline-sessions.js';
import { createTargetRouter } from '../src/client/target-router.js';

const stopped = { ok: false, probe: { reasonCode: 'RUNTIME_NOT_RUNNING' } };
const ready = { ok: true, probe: { capabilities: { sessionList: true } } };
const key = 'cloud-one';
const directory = sessions => ({ ok: true, value: { sessions, workspace: { items: [] } } });
const listing = items => ({ ok: true, value: { items } });

function createHarness(t, { probe, read, list, changes = [], disconnect } = {}) {
  const active = new Map(), states = [], rows = new Map(), offline = [], probes = [];
  const client = {
    targetKey: key, generationId: 'connection-one',
    targetRef: { kind: 'primary-cloud', spaceId: 'space-a', connectionId: 'conn-a' },
    setState(state) { states.push(state); },
    updateCapabilities() {},
    rpc: {
      async call(_path, method, _args, signal) {
        assert.equal(method, 'session/list');
        return list ? list(signal) : listing([{ sessionId: 'live' }]);
      },
      async *open(_path, method, _request, signal) {
        active.set(method, (active.get(method) ?? 0) + 1);
        for (const [action, value] of method === '$events' ? changes : []) {
          yield { type: 'emit', event: 'api-session/' + action, args: [value] };
        }
        if (disconnect && method === '$events') await disconnect;
        else if (!signal.aborted) await new Promise(resolve => signal.addEventListener('abort', () => resolve(), { once: true }));
        active.set(method, active.get(method) - 1);
      },
    },
  };
  const router = createTargetRouter({
    registry: { get: () => client, bindSession() {} }, getState: () => ({ targets: [] }),
    host: {
      sessions: {
        handleSessionAdded(row) { rows.set(row.sessionId, row.target.nativeSessionId); },
        handleSessionRemoved(id) { rows.delete(id); },
      },
    },
    bridge: {
      ensureReady({ wake }) {
        probes.push(wake);
        return wake ? ready : probe?.() ?? ready;
      },
      readOffline: read,
    },
    onOffline(_client, idle) { offline.push(idle); },
  });
  router.attach(client);
  t.after(() => router.detach(key));
  return { router, client, active, states, probes, offline, rows };
}

for (const stage of ['probe', 'directory', 'directory-failed']) {
  test('wake takes over a pending ' + stage + ' and establishes exactly one live subscription per stream', async t => {
    const pending = Promise.withResolvers();
    const { router, client, active, rows, probes, states, offline } = createHarness(t, {
      probe: () => stage === 'probe' ? pending.promise : stopped,
      read: () => pending.promise,
    });
    await settle();
    await Promise.all([router.ensure(client), router.ensure(client)]);
    await settle();
    assert.deepEqual(Object.fromEntries(active), { 'session/control': 1, 'workspace/follow': 1, $events: 1 });
    if (stage === 'directory-failed') pending.reject(new Error('old connection failed'));
    else pending.resolve(stage === 'probe' ? stopped : directory([{ sessionId: 'old' }]));
    await settle();
    assert.deepEqual(probes, [false, true, true]);
    assert.deepEqual([...rows.values()], ['live']);
    assert.deepEqual(offline, []);
    assert.equal(states.at(-1), 'Connected');
    router.detach(key);
    await settle();
    assert.deepEqual([...active.values()], [0, 0, 0]);
  });
}

test('an older list cannot undo a new session or resurrect a removed one while subscribing', async t => {
  const pending = Promise.withResolvers();
  const { rows } = createHarness(t, {
    list: () => pending.promise,
    changes: [['added', { sessionId: 'new' }], ['removed', 'stale']],
  });
  await settle();
  assert.deepEqual([...rows.values()], ['new']);
  pending.resolve(listing([{ sessionId: 'original' }, { sessionId: 'stale' }]));
  await settle();
  assert.deepEqual([...rows.values()].sort(), ['new', 'original']);
});

test('a passive stream disconnect cannot cancel an in-flight destination verification', async t => {
  const disconnect = Promise.withResolvers();
  const pending = Promise.withResolvers();
  let verification;
  let rowsReady = false;
  const { router, client, rows, states } = createHarness(t, {
    disconnect: disconnect.promise,
    list: signal => {
      if (!rowsReady) return listing([]);
      verification = signal;
      return pending.promise;
    },
  });
  await settle();
  rowsReady = true;
  const confirmed = router.refreshTarget(client, true);
  disconnect.resolve();
  await settle();
  assert.equal(states.at(-1), 'Reconnecting');
  assert.equal(verification.aborted, false);
  pending.resolve(listing([{ sessionId: 'new-cloud' }]));
  await confirmed;
  assert.deepEqual([...rows.values()], ['new-cloud']);
});

test('overlapping verifications converge on the latest post-activation snapshot', async t => {
  const reads = [];
  const { router, client, rows } = createHarness(t, {
    list: signal => {
      const read = Promise.withResolvers();
      reads.push({ ...read, signal });
      return read.promise;
    },
  });
  await settle();
  const first = router.refreshTarget(client, true);
  const second = router.refreshTarget(client, true);
  assert.equal(reads.length, 3);
  assert.equal(reads[0].signal.aborted, true);
  assert.equal(reads[1].signal.aborted, true);
  reads[0].resolve(listing([{ sessionId: 'before' }]));
  reads[1].reject(reads[1].signal.reason);
  await settle();
  assert.equal(rows.size, 0);
  reads[2].resolve(listing([{ sessionId: 'committed' }]));
  const [a, b] = await Promise.all([first, second]);
  assert.equal(a, b);
  assert.deepEqual([...rows.values()], ['committed']);
});

test('waking an idle target starts subscriptions without waiting on a second passive probe', async t => {
  const { router, client, probes, rows, offline, active } = createHarness(t, {
    probe: () => stopped,
    read: () => directory([{ sessionId: 'paused' }]),
  });
  await settle();
  assert.deepEqual([...rows.values()], ['paused']);
  assert.deepEqual(offline, [true]);
  await router.ensure(client);
  await settle();
  assert.deepEqual(probes, [false, true]);
  assert.deepEqual(offline, [true, false]);
  assert.deepEqual([...rows.values()], ['live']);
  assert.equal(active.size, 3);
});

for (const stage of ['before iteration', 'during read', 'after snapshot', 'logout']) {
  test('a paused session hands follow over correctly on ' + stage, async () => {
    const pending = Promise.withResolvers(), live = { type: 'snapshot', cursor: 2 };
    const snapshot = { type: 'snapshot', cursor: 1 };
    const read = [], follow = [];
    const watch = {
      controller: new AbortController(), offline: new AbortController(),
      client: {
        targetRef: { spaceId: 'space', connectionId: 'account' }, generationId: 'initial',
        setState() {}, updateCapabilities() {},
        rpc: {
          async *open(_path, _method, req) {
            follow.push(req.sessionId);
            yield live;
          },
        },
      },
    };
    const sessions = offlineSessions({
      bridge: { readOffline(input) { read.push(input.sessionId); return pending.promise; } },
      ids: { assertLive() {} }, changed() {},
    });
    const stream = sessions.follow(watch, 'session/follow', { sessionId: 'native' });
    if (stage === 'before iteration') sessions.ready(watch, {});
    let next = stream.next();
    if (stage === 'after snapshot') {
      pending.resolve({ ok: true, value: { frame: snapshot } });
      assert.deepEqual(await next, { value: snapshot, done: false });
      next = stream.next();
    }
    if (stage === 'logout') {
      watch.controller.abort();
      sessions.disconnect(watch);
    } else if (stage !== 'before iteration') sessions.ready(watch, {});
    let result;
    const settled = next.then(value => { result = value; });
    await settle();
    assert.deepEqual(read, stage === 'before iteration' ? [] : ['native']);
    assert.deepEqual(follow, stage === 'logout' ? [] : ['native']);
    assert.deepEqual(result, stage === 'logout' ? { done: true, value: undefined } : { done: false, value: live });
    if (read.length) pending.reject(new Error('a late read failed'));
    await settled;
    await stream.return();
  });
}
