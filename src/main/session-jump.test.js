'use strict';

const Module = require('node:module');
const test = require('node:test');
const assert = require('node:assert/strict');
const { createListenerSet, createSessionJumpQueue } = require('./session-jump');

async function withAppReadyServicesMocks({ onHarnessOriginChange }, run) {
  const originalLoad = Module._load;
  const targetPath = require.resolve('./app-ready-services');
  const prevCached = require.cache[targetPath];
  const powerListeners = [];
  const removedPowerListeners = [];
  const cloudRuntimeCalls = [];
  const cloudRuntime = {
    handleHarnessOriginChange: async (origin) => {
      cloudRuntimeCalls.push({ type: 'origin', origin });
    },
    stop: async () => {
      cloudRuntimeCalls.push({ type: 'stop' });
    },
  };
  const stubModules = {
    electron: {
      app: { getPath: () => '/tmp/wisle-test-userdata' },
      powerMonitor: {
        on: (event, fn) => powerListeners.push({ event, fn }),
        removeListener: (event, fn) => removedPowerListeners.push({ event, fn }),
      },
    },
    './window': {
      getMainWindow: () => null,
      getHarnessWebContents: () => null,
      getHarnessOrigin: () => '',
      onHarnessOriginChange,
      onMainWindowChange: () => () => {},
      isHarnessLoaded: () => false,
      openHarnessSession: () => false,
    },
    './config': {
      loadConfig: () => ({}),
      saveConfig: () => {},
    },
    './update': {
      currentVersion: () => '0.0.0-test',
    },
    './desktop-plugin-installer': {
      resolveProjectSourceDir: () => null,
    },
    './cloud/cloud-runtime': {
      createCloudRuntime: () => cloudRuntime,
    },
  };

  Module._load = function patchedLoad(request, parent, isMain) {
    if (parent?.filename === targetPath && Object.prototype.hasOwnProperty.call(stubModules, request)) {
      return stubModules[request];
    }
    return originalLoad.call(this, request, parent, isMain);
  };

  try {
    delete require.cache[targetPath];
    await run({
      services: require('./app-ready-services'),
      powerListeners,
      removedPowerListeners,
      cloudRuntimeCalls,
    });
  } finally {
    Module._load = originalLoad;
    if (prevCached) require.cache[targetPath] = prevCached;
    else delete require.cache[targetPath];
  }
}

test('createListenerSet fans out to multiple subscribers and unsubscribes cleanly', () => {
  const set = createListenerSet();
  const seenA = [];
  const seenB = [];
  const unsubA = set.add((value) => seenA.push(value));
  set.add(() => { throw new Error('isolated listener failure'); });
  const unsubB = set.add((value) => seenB.push(value));

  set.emit('http://127.0.0.1:3080');
  assert.deepEqual(seenA, ['http://127.0.0.1:3080']);
  assert.deepEqual(seenB, ['http://127.0.0.1:3080']);

  unsubA();
  set.emit('');
  assert.deepEqual(seenA, ['http://127.0.0.1:3080']);
  assert.deepEqual(seenB, ['http://127.0.0.1:3080', '']);
  unsubB();
});

test('createListenerSet returns an idempotent disposer that leaves sibling listeners intact', () => {
  const set = createListenerSet();
  const seenA = [];
  const seenB = [];
  const disposeA = set.add((value) => seenA.push(value));
  const disposeB = set.add((value) => seenB.push(value));

  set.emit('first');
  assert.deepEqual(seenA, ['first']);
  assert.deepEqual(seenB, ['first']);

  disposeA();
  disposeA();
  set.emit('second');
  assert.deepEqual(seenA, ['first']);
  assert.deepEqual(seenB, ['first', 'second']);

  disposeB();
  disposeB();
  set.emit('third');
  assert.deepEqual(seenB, ['first', 'second']);
});

test('createListenerSet returns a safe no-op disposer for non-function listeners', () => {
  const set = createListenerSet();
  const seen = [];
  set.add((value) => seen.push(value));

  for (const invalid of [null, undefined, 42, 'fn', {}, []]) {
    const dispose = set.add(/** @type {any} */ (invalid));
    assert.equal(typeof dispose, 'function');
    assert.doesNotThrow(() => dispose());
    assert.doesNotThrow(() => dispose());
  }

  assert.doesNotThrow(() => set.emit('ok'));
  assert.deepEqual(seen, ['ok']);
});

test('app-ready-services onCommitCleanup disposes onHarnessOriginChange safely even if called twice', async () => {
  const originListeners = createListenerSet();
  await withAppReadyServicesMocks({
    onHarnessOriginChange: (listener) => originListeners.add(listener),
  }, async ({ services, removedPowerListeners, cloudRuntimeCalls }) => {
    /** @type {Array<() => any>} */
    const cleanups = [];
    const state = /** @type {any} */ ({});
    const dsh = /** @type {any} */ ({ sessionCookie: '', log: () => {} });

    services.installDesktopCloudRuntime(state, dsh, {
      taskProtection: { onCommitCleanup: (fn) => cleanups.push(fn) },
    });
    assert.equal(cleanups.length, 1);

    originListeners.emit('http://127.0.0.1:4100');
    await Promise.resolve();
    assert.deepEqual(cloudRuntimeCalls, [{ type: 'origin', origin: 'http://127.0.0.1:4100' }]);

    await cleanups[0]();
    await cleanups[0]();
    originListeners.emit('http://127.0.0.1:4101');
    await Promise.resolve();

    assert.equal(removedPowerListeners.length, 6);
    assert.deepEqual(cloudRuntimeCalls, [
      { type: 'origin', origin: 'http://127.0.0.1:4100' },
      { type: 'stop' },
      { type: 'stop' },
    ]);
  });
});

test('app-ready-services onCommitCleanup tolerates onHarnessOriginChange returning undefined', async () => {
  await withAppReadyServicesMocks({
    onHarnessOriginChange: () => undefined,
  }, async ({ services, cloudRuntimeCalls }) => {
    /** @type {Array<() => any>} */
    const cleanups = [];
    const state = /** @type {any} */ ({});
    const dsh = /** @type {any} */ ({ sessionCookie: '', log: () => {} });

    services.installDesktopCloudRuntime(state, dsh, {
      taskProtection: { onCommitCleanup: (fn) => cleanups.push(fn) },
    });
    assert.equal(cleanups.length, 1);

    await assert.doesNotReject(() => Promise.resolve(cleanups[0]()));
    await assert.doesNotReject(() => Promise.resolve(cleanups[0]()));
    assert.deepEqual(cloudRuntimeCalls, [{ type: 'stop' }, { type: 'stop' }]);
  });
});

test('createSessionJumpQueue dispatches immediately when loaded or queues until reveal', () => {
  const queue = createSessionJumpQueue();
  const sent = [];
  let loaded = false;
  const fakeWin = {};
  const fakeWc = {
    isDestroyed: () => false,
    send: (channel, payload) => sent.push({ channel, payload }),
  };

  assert.equal(queue.request(fakeWin, () => loaded, () => fakeWc, 'sess-queued'), true);
  assert.equal(sent.length, 0, 'does not send before harness is revealed');

  loaded = true;
  queue.consume(fakeWin, () => loaded, () => fakeWc);
  assert.deepEqual(sent, [{ channel: 'shell:open-session', payload: { sessionId: 'sess-queued' } }]);

  queue.consume(fakeWin, () => loaded, () => fakeWc);
  assert.equal(sent.length, 1, 'pending session jump is consumed once');

  assert.equal(queue.request(fakeWin, () => loaded, () => fakeWc, 'sess-live'), true);
  assert.deepEqual(sent[1], { channel: 'shell:open-session', payload: { sessionId: 'sess-live' } });
});
