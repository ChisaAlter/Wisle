import assert from 'node:assert/strict';
import test from 'node:test';
import { setImmediate as settle } from 'node:timers/promises';
import { offlineSessions } from '../src/client/offline-sessions.js';
import { createTargetRouter } from '../src/client/target-router.js';
import { projectTransfer } from '../src/client/transfer-records.js';
import { extractErrorCode, switchFailureText, transferStageLabel } from '../src/client/switch-feedback.js';

const stopped = { ok: false, probe: { reasonCode: 'RUNTIME_NOT_RUNNING' } };
const ready = { ok: true, probe: { capabilities: { sessionList: true } } };
const key = 'cloud-one';
const directory = sessions => ({ ok: true, value: { sessions, workspace: { items: [] } } });
const listing = items => ({ ok: true, value: { items } });

function createHarness(t, { probe, wakeProbe, read, list, changes = [], disconnect, targets, readMode = 'legacyFollow', refreshTargetCatalog, isBotSession } = {}) {
  const active = new Map(), states = [], stateEvents = [], rows = new Map(), offline = [], probes = [], calls = [], opened = [], uploads = [], resets = [];
  const bindings = new Map();
  const client = {
    targetKey: key, generationId: 1,
    state: 'Idle', runtimeState: 'unknown', linkState: 'online',
    targetRef: { kind: 'primary-cloud', spaceId: 'space-a', connectionId: 'conn-a' },
    setState(state) { this.state = state; states.push(state); },
    updateTargetRef(patch) {
      if (patch.state !== undefined) { this.state = patch.state; states.push(patch.state); }
      if (patch.runtimeState !== undefined) this.runtimeState = patch.runtimeState;
      if (patch.linkState !== undefined) this.linkState = patch.linkState;
    },
    updateCapabilities() {},
    getSessionReadMode: () => readMode,
    fileUpload: {
      async fetch(path, init) {
        uploads.push({ path, init });
        return new Response(JSON.stringify({ ok: true, value: { receiptId: 'r1' } }), { status: 200 });
      },
    },
    rpc: {
      resetStreams() { resets.push(Date.now()); },
      async call(_path, method, payload, signal) {
        calls.push({ method, payload });
        if (method === 'session/list') return list ? list(signal) : listing([{ sessionId: 'live' }]);
        return { ok: true, value: { accepted: true, method } };
      },
      async *open(_path, method, payload, signal) {
        opened.push({ method, payload });
        active.set(method, (active.get(method) ?? 0) + 1);
        for (const [action, value] of method === '$events' ? changes : []) {
          yield { type: 'emit', event: 'api-session/' + action, args: [value] };
        }
        if (disconnect && method === '$events') await disconnect;
        else if (!signal?.aborted && ['session/control', 'workspace/follow', '$events'].includes(method)) {
          await new Promise(resolve => signal.addEventListener('abort', () => resolve(), { once: true }));
        } else {
          yield { type: 'snapshot', cursor: 2 };
        }
        active.set(method, active.get(method) - 1);
      },
    },
  };
  const router = createTargetRouter({
    registry: {
      get: (k) => (k === key ? client : null),
      requireClient: (k) => {
        if (k !== key) throw new Error('unexpected targetKey ' + k);
        return client;
      },
      bindSession(ck, tk, native) { bindings.set(ck, { tk, native }); },
      resolveSessionTarget(ck) { return bindings.get(ck)?.tk ?? null; },
      nativeSessionId(ck) { return bindings.get(ck)?.native ?? null; },
      isBotSession: (ck) => Boolean(isBotSession?.(ck)),
      unregister() {},
    },
    getState: () => ({ targets: targets ? targets() : [] }),
    host: {
      sessions: {
        handleSessionAdded(row) { rows.set(row.sessionId, row.target.nativeSessionId); },
        handleSessionRemoved(id) { rows.delete(id); },
      },
      modelDirectories: refreshTargetCatalog ? { refreshTargetCatalog } : undefined,
    },
    bridge: {
      ensureReady({ wake }) {
        probes.push(wake);
        return wake ? (wakeProbe ? wakeProbe() : ready) : (probe?.() ?? ready);
      },
      readOffline: read,
    },
    onOffline(_client, idle) { offline.push(idle); },
    onTargetStateChange(_client, next) { if (next) stateEvents.push(next); },
  });
  router.attach(client);
  t.after(() => router.detach(key));
  return { router, client, active, states, stateEvents, probes, offline, rows, calls, opened, uploads, resets, bindings };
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
    assert.deepEqual(probes, [false, true]);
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

for (const reasonCode of ['RUNTIME_NOT_RUNNING', 'RUNTIME_STOPPED', 'RUNTIME_SLEEPING']) {
  test(`observe treats ${reasonCode} as Sleeping, resets streams, keeps Sleeping on readOffline error, and never enters Reconnecting`, async t => {
    const { router, client, states, stateEvents, resets, offline } = createHarness(t, {
      probe: () => ({ ok: false, probe: { reasonCode } }),
      read: () => directory([{ sessionId: 'dormant' }]),
    });
    await settle();
    assert.equal(client.state, 'Sleeping');
    assert.equal(client.runtimeState, 'sleeping');
    assert.equal(client.linkState, 'online');
    assert.equal(states.includes('Reconnecting'), false);
    assert.equal(stateEvents.includes('Reconnecting'), false);
    assert.deepEqual(offline, [true]);
    assert.ok(resets.length >= 1, 'sleeping transition must release baseline streams');
    router.suspend(key);
    assert.equal(client.state, 'Sleeping');
    assert.equal(states.includes('Reconnecting'), false);
  });
}

for (const reasonCode of ['RUNTIME_STARTING', 'MODEL_CATALOG_NOT_READY', 'SESSION_NOT_READY']) {
  test(`observe treats ${reasonCode} as Warming with calm polling retry and never enters Reconnecting`, async t => {
    const { client, states, stateEvents, offline } = createHarness(t, {
      probe: () => ({ ok: false, probe: { reasonCode } }),
    });
    await settle();
    assert.equal(client.state, 'Warming');
    assert.equal(client.runtimeState, 'warming');
    assert.equal(client.linkState, 'online');
    assert.equal(states.includes('Reconnecting'), false);
    assert.equal(stateEvents.includes('Reconnecting'), false);
    assert.deepEqual(offline, []);
  });
}

test('readOffline failure while Sleeping does not bounce into Reconnecting and refreshOffline respects main Sleeping', async t => {
  let probeCount = 0;
  const mainState = 'Sleeping';
  const { router, client, states } = createHarness(t, {
    targets: () => [{ targetKey: key, runtimeState: mainState.toLowerCase(), state: mainState }],
    probe: () => {
      probeCount += 1;
      return { ok: false, probe: { reasonCode: 'RUNTIME_SLEEPING' } };
    },
    read: async () => ({ ok: false, code: 'NO_CACHE' }),
  });
  await settle();
  assert.equal(client.state, 'Sleeping');
  assert.equal(states.includes('Reconnecting'), false);
  assert.equal(probeCount, 1);

  // Now simulate offline directory succeeding while main stays Sleeping: refreshOffline skips redundant probe.
  const h2 = createHarness(t, {
    targets: () => [{ targetKey: key, runtimeState: 'sleeping', state: 'Sleeping' }],
    probe: () => {
      probeCount += 1;
      return { ok: false, probe: { reasonCode: 'RUNTIME_SLEEPING' } };
    },
    read: () => directory([{ sessionId: 'cached' }]),
  });
  await settle();
  const before = probeCount;
  h2.router.refreshOffline();
  await settle();
  assert.equal(probeCount, before, 'focus/refreshOffline must not re-probe or erase Sleeping when watch.offline is true');
  assert.equal(h2.client.state, 'Sleeping');
  h2.router.refreshOffline({ force: true });
  await settle();
  assert.equal(probeCount, before + 1, 'force refreshOffline may re-probe on explicit reconnect');
  router.detach(key);
});

test('foreground refreshTarget failure never rejects observe or tears down the 3 live baseline streams', async t => {
  let listAttempt = 0;
  const { router, client, active, states } = createHarness(t, {
    list: async () => {
      listAttempt += 1;
      if (listAttempt === 1) return new Promise(() => {});
      throw new Error('transient foreground list error');
    },
  });
  await settle();
  assert.deepEqual(Object.fromEntries(active), { 'session/control': 1, 'workspace/follow': 1, $events: 1 });
  await assert.rejects(() => router.refreshTarget(client, true), /transient foreground list error/);
  await settle();
  assert.deepEqual(Object.fromEntries(active), { 'session/control': 1, 'workspace/follow': 1, $events: 1 });
  assert.equal(states.includes('Reconnecting'), false);
});

test('interactive wake covers existing sessions, fileUploads/upload (agentId), interactive models/catalog, and stream open while passive/abort stay zero-wake', async t => {
  const native = 'native-s1';
  const { clientKey } = await import('../src/client/target-addresses.js');
  const boundKey = clientKey(key, native);
  const mockBindings = new Map([[boundKey, { tk: key, native }]]);
  const calls2 = [], opened2 = [], probes2 = [], catalog2 = [];
  let awake2 = false;
  const localCalls = [];
  const client2 = {
    targetKey: key, generationId: 1,
    state: 'Idle', runtimeState: 'unknown', linkState: 'online',
    targetRef: { kind: 'primary-cloud', spaceId: 'space-a', connectionId: 'conn-a' },
    setState(state) { this.state = state; },
    updateTargetRef(patch) {
      if (patch.state !== undefined) this.state = patch.state;
      if (patch.runtimeState !== undefined) this.runtimeState = patch.runtimeState;
      if (patch.linkState !== undefined) this.linkState = patch.linkState;
    },
    updateCapabilities() {},
    getSessionReadMode: () => 'legacyFollow',
    fileUpload: { async fetch() { return new Response('{}', { status: 200 }); } },
    rpc: {
      resetStreams() {},
      async call(_p, method, payload) {
        calls2.push({ method, payload });
        if (method === 'session/list') return listing([{ sessionId: native }]);
        return { ok: true, value: { ok: true } };
      },
      async *open(_p, method, payload, signal) {
        opened2.push({ method, payload });
        if (['session/control', 'workspace/follow', '$events'].includes(method)) {
          await new Promise(resolve => signal.addEventListener('abort', () => resolve(), { once: true }));
          return;
        }
        yield { type: 'snapshot', cursor: 3 };
      },
    },
  };
  const router2 = createTargetRouter({
    registry: {
      get: (k) => k === key ? client2 : null,
      requireClient: (k) => { if (k !== key) throw new Error('bad'); return client2; },
      bindSession(ck, tk, n) { mockBindings.set(ck, { tk, native: n }); },
      resolveSessionTarget(ck) { return mockBindings.get(ck)?.tk ?? null; },
      nativeSessionId(ck) { return mockBindings.get(ck)?.native ?? null; },
      isBotSession: (ck) => ck === boundKey,
      unregister() {},
    },
    getState: () => ({ targets: [] }),
    host: {
      sessions: { handleSessionAdded() {}, handleSessionRemoved() {} },
      modelDirectories: { refreshTargetCatalog: async (tk) => catalog2.push(tk) },
    },
    bridge: {
      ensureReady({ wake }) {
        probes2.push(wake);
        if (wake) { awake2 = true; return ready; }
        return awake2 ? ready : { ok: false, probe: { reasonCode: 'RUNTIME_SLEEPING' } };
      },
      readOffline: () => directory([{ sessionId: native }]),
    },
  });
  router2.attach(client2);
  t.after(() => router2.detach(key));
  await settle();
  assert.equal(client2.state, 'Sleeping');
  assert.deepEqual(probes2, [false]);

  const localNext = { call: (_c, ep) => { localCalls.push(ep); return { ok: true, value: {} }; } };

  // Zero-wake checks: abort, cancel, passive models/catalog, passive workspace/follow stream
  const abortRes = await router2.call(localNext, '/api', 'session/abort', { sessionId: boundKey });
  assert.equal(abortRes.ok, false);
  const cancelRes = await router2.call(localNext, '/api', 'session/cancel', { sessionId: boundKey });
  assert.equal(cancelRes.ok, false);
  const passiveCatalog = await router2.call(localNext, '/api', 'models/catalog', { targetKey: key, args: {} });
  assert.equal(passiveCatalog.ok, false);
  assert.deepEqual(probes2, [false], 'abort/cancel/passive catalog must stay strictly zero-wake');
  assert.equal(localCalls.length, 0);

  // Interactive wake: concurrent session/prompt + fileUploads/upload (agentId) share ONE wake!
  await Promise.all([
    router2.call(localNext, '/api', 'session/prompt', { args: { request: { address: { sessionId: boundKey }, content: 'hi' } } }),
    router2.call(localNext, '/api', 'fileUploads/upload', { args: { agentId: boundKey, request: { data: 'YQ==', name: 'a.txt' } } }),
  ]);
  await settle();
  assert.deepEqual(probes2, [false, true], 'concurrent interactive calls must share a single wake');
  assert.equal(client2.state, 'Connected');
  assert.deepEqual(catalog2, [key], 'Sleeping -> Active transition must refresh remote models/catalog');
  const uploadCall = calls2.find((c) => c.method === 'fileUploads/upload');
  assert.equal(uploadCall.payload.args.agentId, native, 'fileUploads/upload must rewrite agentId to native id');
  assert.equal(uploadCall.payload.args.request.includeManagedOwners, undefined, 'strict fileUploads/upload payload must not inject includeManagedOwners');

  // Re-sleep without offline cache and verify interactive models/catalog, session/send, steer, followUp, resume, fork, and stream open wake
  for (const ep of ['session/send', 'session/steer', 'session/followUp', 'session/resume', 'session/fork']) {
    awake2 = false;
    router2.suspend(key);
    const before = probes2.length;
    const res = await router2.call(localNext, '/api', ep, { args: { request: { sessionId: boundKey } } });
    assert.equal(res.ok, true, `${ep} must wake and succeed`);
    assert.deepEqual(probes2.slice(before), [true], `${ep} must wake exactly once`);
  }

  awake2 = false;
  router2.suspend(key);
  const beforeCat = probes2.length;
  const catRes = await router2.call(localNext, '/api', 'models/catalog', { targetKey: key, args: { interactive: true } });
  assert.equal(catRes.ok, true);
  assert.deepEqual(probes2.slice(beforeCat), [true], 'user-triggered models/catalog must wake');

  // Stream open(): passive session/follow on Sleeping target without watch.offline stays strictly zero-wake
  awake2 = false;
  router2.suspend(key);
  await settle();
  const beforePassiveOpen = probes2.length;
  const passiveIter = router2.open(() => assert.fail('must not hit local'), 'session/follow', { sessionId: boundKey });
  const passiveFirst = passiveIter.next();
  await settle();
  assert.deepEqual(probes2.slice(beforePassiveOpen), [], 'passive session/follow without watch.offline must stay zero-wake');
  // Once an interactive prompt wakes the target, the parked passive read hands off smoothly.
  await router2.call(localNext, '/api', 'session/prompt', { args: { request: { address: { sessionId: boundKey }, content: 'wake' } } });
  const firstFrame = await passiveFirst;
  assert.equal(firstFrame.done, false);
  await passiveIter.return();

  // Interactive stream open (activate: true) on Sleeping target waits for ensure(client, true) before opening mux
  awake2 = false;
  router2.suspend(key);
  await settle();
  const beforeOpen = probes2.length;
  const frames = [];
  for await (const frame of router2.open(() => assert.fail('must not hit local'), 'session/follow', { sessionId: boundKey, activate: true })) {
    frames.push(frame);
  }
  assert.deepEqual(probes2.slice(beforeOpen), [true], 'interactive stream open() on Sleeping target must wake before opening mux');
  assert.equal(frames.length, 1);
});

test('__DSH_CLOUD_V2_FILE_UPLOAD__.fetch replaces broken select, locks target across tab switches, wakes sleeping cloud, and falls back to globalThis.fetch for local', async t => {
  const prevFetch = globalThis.fetch;
  const prevLegacy = globalThis.__DSH_FILE_UPLOAD__;
  const prevCloud = globalThis.__DSH_CLOUD_V2_FILE_UPLOAD__;
  const localFetches = [];
  const uploads = [];
  const probes = [];
  const wakeGate = Promise.withResolvers();
  let awake = false;
  const cloudKey = 'c'.repeat(64);
  const native = 'native-upload-1';
  const bindings = new Map();
  const client = {
    targetKey: cloudKey, generationId: 1, state: 'Sleeping', runtimeState: 'sleeping', linkState: 'online',
    targetRef: { kind: 'primary-cloud', spaceId: 'sp1', connectionId: 'conn1' },
    setState(s) { this.state = s; },
    updateTargetRef(p) { if (p.state) this.state = p.state; if (p.runtimeState) this.runtimeState = p.runtimeState; },
    updateCapabilities() {},
    fileUpload: {
      async fetch(path, init) {
        uploads.push({ path, body: init?.body });
        return new Response('{"ok":true}', { status: 200 });
      },
    },
    rpc: { resetStreams() {}, async call() { return { ok: true, value: { items: [] } }; }, async *open() {} },
  };
  globalThis.fetch = async (input, init) => {
    localFetches.push({ input, init });
    return new Response('{"local":true}', { status: 200 });
  };
  delete globalThis.__DSH_FILE_UPLOAD__;
  delete globalThis.__DSH_CLOUD_V2_FILE_UPLOAD__;

  const router = createTargetRouter({
    registry: {
      get: (k) => k === cloudKey ? client : null,
      requireClient: (k) => { if (k !== cloudKey) throw new Error('bad'); return client; },
      bindSession(ck, tk, n) { bindings.set(ck, { tk, native: n }); },
      resolveSessionTarget(ck) { return bindings.get(ck)?.tk ?? null; },
      nativeSessionId(ck) { return bindings.get(ck)?.native ?? null; },
      unregister() {},
    },
    getState: () => ({ targets: [{ targetKey: 'local', kind: 'local' }] }),
    host: { sessions: { handleSessionAdded() {}, handleSessionRemoved() {} } },
    bridge: {
      ensureReady({ wake }) {
        probes.push(wake);
        if (!wake) return awake ? ready : { ok: false, probe: { reasonCode: 'RUNTIME_SLEEPING' } };
        return wakeGate.promise.then(() => { awake = true; return ready; });
      },
    },
  });
  let activeTab = 'local-session';
  router.install();
  t.after(() => {
    router.uninstall();
    globalThis.fetch = prevFetch;
    if (prevLegacy === undefined) delete globalThis.__DSH_FILE_UPLOAD__; else globalThis.__DSH_FILE_UPLOAD__ = prevLegacy;
    if (prevCloud === undefined) delete globalThis.__DSH_CLOUD_V2_FILE_UPLOAD__; else globalThis.__DSH_CLOUD_V2_FILE_UPLOAD__ = prevCloud;
  });

  assert.equal(globalThis.__DSH_FILE_UPLOAD__, undefined, 'broken __DSH_FILE_UPLOAD__.select must NOT be installed');
  assert.equal(typeof globalThis.__DSH_CLOUD_V2_FILE_UPLOAD__?.fetch, 'function');
  assert.equal(globalThis.__DSH_CLOUD_V2_FILE_UPLOAD__.select, undefined);

  const { clientKey } = await import('../src/client/target-addresses.js');
  const cloudSessionKey = clientKey(cloudKey, native);
  bindings.set(cloudSessionKey, { tk: cloudKey, native });
  router.attach(client);
  await settle();

  // Start upload targeting sleeping cloud session, then switch activeTab mid-flight.
  const uploadPromise = globalThis.__DSH_CLOUD_V2_FILE_UPLOAD__.fetch(
    `api/session/uploadFileBinary?sessionId=${cloudSessionKey}&name=doc.txt`,
    { method: 'POST', body: 'payload-bytes' },
  );
  activeTab = 'other-local-tab';
  assert.equal(activeTab, 'other-local-tab');
  wakeGate.resolve();
  await uploadPromise;
  assert.deepEqual(probes, [false, true]);
  assert.equal(uploads.length, 1);
  assert.equal(uploads[0].path, `/api/session/uploadFileBinary?sessionId=${native}&name=doc.txt`);
  assert.equal(uploads[0].body, 'payload-bytes');

  // Local session falls back to globalThis.fetch
  await globalThis.__DSH_CLOUD_V2_FILE_UPLOAD__.fetch('api/session/uploadFileBinary?sessionId=local-s1&name=l.txt', { method: 'POST', body: 'loc' });
  assert.equal(localFetches.length, 1);
  assert.equal(localFetches[0].input, 'api/session/uploadFileBinary?sessionId=local-s1&name=l.txt');

  router.uninstall();
  assert.equal(globalThis.__DSH_CLOUD_V2_FILE_UPLOAD__, undefined, 'uninstall must restore __DSH_CLOUD_V2_FILE_UPLOAD__');
});

test('offline.follow honors negotiated readOpen with cursor handoff, adapts baseline->snapshot, and absorbs losing race rejection', async () => {
  const pendingRead = Promise.withResolvers();
  const opened = [];
  const unhandled = [];
  const onUnhandled = (err) => unhandled.push(err);
  process.on('unhandledRejection', onUnhandled);
  try {
    const watch = {
      controller: new AbortController(), offline: new AbortController(),
      client: {
        targetRef: { spaceId: 'space', connectionId: 'account' }, generationId: 1,
        setState() {}, updateCapabilities() {},
        getSessionReadMode: () => 'readOpen',
        rpc: {
          async *open(_path, method, req) {
            opened.push({ method, req });
            yield { type: 'baseline', cursor: 12, page: { records: [{ seq: 12 }], hasMore: false } };
          },
        },
      },
    };
    const sessions = offlineSessions({
      bridge: { readOffline: () => pendingRead.promise },
      ids: { assertLive() {} }, changed() {},
    });
    const stream = sessions.follow(watch, 'session/follow', { args: { request: { sessionId: 'native', activate: false } } });
    const first = stream.next();
    pendingRead.resolve({ ok: true, value: { frame: { type: 'snapshot', cursor: 11 } } });
    assert.deepEqual(await first, { done: false, value: { type: 'snapshot', cursor: 11 } });

    const second = stream.next();
    sessions.ready(watch, { sessionReadMode: 'readOpen' });
    const handed = await second;
    assert.deepEqual(opened, [{
      method: 'session/readOpen',
      req: { args: { request: { sessionId: 'native', fromCursor: 11 } } },
    }]);
    assert.deepEqual(handed, {
      done: false,
      value: { type: 'snapshot', cursor: 12, records: [{ seq: 12 }], hasMore: false },
    });
    await stream.return();

    // Now verify losing readOffline rejection is absorbed without unhandledRejection.
    const lateReject = Promise.withResolvers();
    const watch2 = {
      controller: new AbortController(), offline: new AbortController(),
      client: {
        targetRef: { spaceId: 'space', connectionId: 'account' }, generationId: 1,
        setState() {}, updateCapabilities() {}, getSessionReadMode: () => 'readOpen',
        rpc: { async *open() { yield { type: 'baseline', cursor: 1, page: { records: [], hasMore: false } }; } },
      },
    };
    const sessions2 = offlineSessions({
      bridge: { readOffline: () => lateReject.promise },
      ids: { assertLive() {} }, changed() {},
    });
    const s2 = sessions2.follow(watch2, 'session/follow', { sessionId: 'native' });
    const p2 = s2.next();
    sessions2.ready(watch2, { sessionReadMode: 'readOpen' });
    lateReject.reject(new Error('late offline error'));
    assert.equal((await p2).done, false);
    await new Promise(resolve => setTimeout(resolve, 10));
    assert.equal(unhandled.length, 0, 'losing readOffline rejection must not trigger unhandledRejection');
    await s2.return();
  } finally {
    process.off('unhandledRejection', onUnhandled);
  }
});

test('target-addresses resolves cloud targets via extraSessionIds, extraWorkspaceIds, and agentId', async () => {
  const { createTargetAddresses } = await import('../src/client/target-addresses.js');
  const cloudKey = 'd'.repeat(64);
  const bindings = new Map();
  const client = {
    targetKey: cloudKey, generationId: 1,
    targetRef: { kind: 'primary-cloud', spaceId: 'sp-1', connectionId: 'conn-1' },
  };
  const ids = createTargetAddresses({
    get: (k) => k === cloudKey ? client : null,
    bindSession(ck, tk, n) { bindings.set(ck, { tk, native: n }); },
    resolveSessionTarget(ck) { return bindings.get(ck)?.tk ?? null; },
    nativeSessionId(ck) { return bindings.get(ck)?.native ?? null; },
  }, () => ({ targets: [{ targetKey: 'local', kind: 'local' }] }));

  const s1 = ids.bind(client, 'native-1');
  const w1 = ids.bindWorkspace(client, 'ws-native-1');
  assert.equal(ids.resolveTargetKey('workspace/delete', { args: { request: { sessionIds: [s1] } } }), cloudKey);
  assert.equal(ids.resolveTargetKey('workspace/insertBefore', { args: { request: { beforeWorkspaceId: w1 } } }), cloudKey);
  assert.equal(ids.resolveTargetKey('fileUploads/upload', { args: { agentId: s1, request: { data: 'YQ==' } } }), cloudKey);
  assert.equal(ids.toNative(client, { args: { agentId: s1, request: { data: 'YQ==' } } }).args.agentId, 'native-1');
  assert.throws(() => ids.resolveTargetKey('workspace/delete', { args: { request: { sessionIds: [s1, 'local-session'] } } }), /不一致/);
});

test('passive session/follow and session/readOpen stay zero-wake when readOffline fails and watch.offline is unset', async t => {
  const probes = [];
  const opened = [];
  const { clientKey } = await import('../src/client/target-addresses.js');
  const native = 'native-nocache-1';
  const boundKey = clientKey(key, native);
  const bindings = new Map([[boundKey, { tk: key, native }]]);
  const client = {
    targetKey: key, generationId: 1,
    state: 'Idle', runtimeState: 'unknown', linkState: 'online',
    targetRef: { kind: 'primary-cloud', spaceId: 'space-a', connectionId: 'conn-a' },
    setState(state) { this.state = state; },
    updateTargetRef(patch) {
      if (patch.state !== undefined) this.state = patch.state;
      if (patch.runtimeState !== undefined) this.runtimeState = patch.runtimeState;
      if (patch.linkState !== undefined) this.linkState = patch.linkState;
    },
    updateCapabilities() {},
    getSessionReadMode: () => 'readOpen',
    rpc: {
      resetStreams() {},
      async call() { return { ok: true, value: { items: [] } }; },
      async *open(_p, method) { opened.push(method); yield { type: 'baseline', cursor: 1, page: { records: [], hasMore: false } }; },
    },
  };
  const router = createTargetRouter({
    registry: {
      get: (k) => k === key ? client : null,
      requireClient: (k) => { if (k !== key) throw new Error('unexpected'); return client; },
      bindSession(ck, tk, n) { bindings.set(ck, { tk, native: n }); },
      resolveSessionTarget(ck) { return bindings.get(ck)?.tk ?? null; },
      nativeSessionId(ck) { return bindings.get(ck)?.native ?? null; },
      unregister() {},
    },
    getState: () => ({ targets: [] }),
    host: { sessions: { handleSessionAdded() {}, handleSessionRemoved() {} } },
    bridge: {
      ensureReady({ wake }) {
        probes.push(wake);
        return wake ? ready : { ok: false, probe: { reasonCode: 'RUNTIME_SLEEPING' } };
      },
      readOffline: async () => ({ ok: false, code: 'CACHE_MISSING' }),
    },
  });
  router.attach(client);
  t.after(() => router.detach(key));
  await settle();
  assert.equal(client.state, 'Sleeping');
  assert.deepEqual(probes, [false]);

  const followIter = router.open(() => assert.fail('must not hit local'), 'session/follow', { sessionId: boundKey });
  const readIter = router.open(() => assert.fail('must not hit local'), 'session/readOpen', { sessionId: boundKey });
  const followNext = followIter.next();
  const readNext = readIter.next();
  await settle();
  assert.deepEqual(probes, [false], 'passive follow/readOpen must NOT wake even when watch.offline is unset');
  const sessionStreams = opened.filter((ep) => ep === 'session/follow' || ep === 'session/readOpen');
  assert.deepEqual(sessionStreams, [], 'sandbox session streams must NOT open dead mux while Sleeping (space directory streams allowed)');
  await router.ensure(client, true);
  assert.equal((await followNext).done, false);
  assert.equal((await readNext).done, false);
  assert.deepEqual(probes, [false, true]);
  await followIter.return();
  await readIter.return();
});

for (const [errCase, expected] of [
  [{ code: 'RUNTIME_STOPPED' }, 'Sleeping'],
  [{ closeReason: 'RUNTIME_SLEEPING' }, 'Sleeping'],
  [new Error('RUNTIME_NOT_RUNNING: paused'), 'Sleeping'],
  [{ code: 'RUNTIME_STARTING' }, 'Warming'],
  [{ reasonCode: 'MODEL_CATALOG_NOT_READY' }, 'Warming'],
  [new Error('SESSION_NOT_READY: booting'), 'Warming'],
]) {
  test(`baseline stream lifecycle error (${expected}) never enters Reconnecting`, async t => {
    const states = [];
    const offlineCalls = [];
    const client = {
      targetKey: key, generationId: 1,
      state: 'Idle', runtimeState: 'unknown', linkState: 'online',
      targetRef: { kind: 'primary-cloud', spaceId: 'space-a', connectionId: 'conn-a' },
      setState(state) { this.state = state; states.push(state); },
      updateTargetRef(patch) {
        if (patch.state !== undefined) { this.state = patch.state; states.push(patch.state); }
        if (patch.runtimeState !== undefined) this.runtimeState = patch.runtimeState;
        if (patch.linkState !== undefined) this.linkState = patch.linkState;
      },
      updateCapabilities() {},
      rpc: {
        resetStreams() {},
        async call() { return listing([]); },
        async *open(_p, method, _req, signal) {
          if (method === '$events') throw errCase;
          await new Promise(resolve => signal.addEventListener('abort', () => resolve(), { once: true }));
        },
      },
    };
    const router = createTargetRouter({
      registry: { get: () => client, bindSession() {}, unregister() {} },
      getState: () => ({ targets: [] }),
      host: { sessions: { handleSessionAdded() {}, handleSessionRemoved() {} } },
      bridge: {
        ensureReady: () => ready,
        readOffline: async () => {
          offlineCalls.push(true);
          return { ok: true, value: { sessions: [], workspace: { items: [] } } };
        },
      },
    });
    router.attach(client);
    t.after(() => router.detach(key));
    await settle();
    assert.equal(client.state, expected);
    assert.equal(states.includes('Reconnecting'), false, `expected ${expected}, never Reconnecting`);
    if (expected === 'Sleeping') assert.ok(offlineCalls.length >= 1, 'sleeping stream error must populate offline directory');
  });
}

test('offline.follow preserves open-tab records when readOpen returns empty baseline at unchanged cursor and skips recordless duplicate', async () => {
  const pendingRead = Promise.withResolvers();
  const watch = {
    controller: new AbortController(), offline: new AbortController(),
    client: {
      targetRef: { spaceId: 'space', connectionId: 'account' }, generationId: 1,
      setState() {}, updateCapabilities() {}, getSessionReadMode: () => 'readOpen',
      rpc: {
        async *open() {
          yield { type: 'baseline', cursor: 11, page: { records: [], hasMore: false }, projections: { title: 'live' } };
          yield { type: 'entry', event: { seq: 12 } };
        },
      },
    },
  };
  const sessions = offlineSessions({
    bridge: { readOffline: () => pendingRead.promise },
    ids: { assertLive() {} }, changed() {},
  });
  const stream = sessions.follow(watch, 'session/follow', { args: { request: { sessionId: 'native', activate: false } } });
  const first = stream.next();
  pendingRead.resolve({ ok: true, value: { frame: { type: 'snapshot', cursor: 11, records: [{ event: { seq: 11 } }], hasMore: true } } });
  assert.deepEqual((await first).value.records, [{ event: { seq: 11 } }]);

  const second = stream.next();
  sessions.ready(watch, { sessionReadMode: 'readOpen' });
  const handed = await second;
  assert.deepEqual(handed.value, {
    type: 'snapshot', cursor: 11, records: [{ event: { seq: 11 } }], hasMore: true, projections: { title: 'live' },
  });
  assert.deepEqual((await stream.next()).value, { type: 'entry', event: { seq: 12 } });
  await stream.return();

  // When offline snapshot had no records array, skip redundant empty snapshot and forward incremental entry.
  const pendingRead2 = Promise.withResolvers();
  const watch2 = {
    controller: new AbortController(), offline: new AbortController(),
    client: {
      targetRef: { spaceId: 'space', connectionId: 'account' }, generationId: 1,
      setState() {}, updateCapabilities() {}, getSessionReadMode: () => 'readOpen',
      rpc: {
        async *open() {
          yield { type: 'baseline', cursor: 7, page: { records: [], hasMore: false } };
          yield { type: 'entry', event: { seq: 8 } };
        },
      },
    },
  };
  const s2 = offlineSessions({
    bridge: { readOffline: () => pendingRead2.promise },
    ids: { assertLive() {} }, changed() {},
  }).follow(watch2, 'session/follow', { args: { request: { sessionId: 'native', activate: false } } });
  const p1 = s2.next();
  pendingRead2.resolve({ ok: true, value: { frame: { type: 'snapshot', cursor: 7 } } });
  await p1;
  const p2 = s2.next();
  offlineSessions({ bridge: {}, ids: { assertLive() {} }, changed() {} }).ready(watch2, { sessionReadMode: 'readOpen' });
  assert.deepEqual((await p2).value, { type: 'entry', event: { seq: 8 } });
  await s2.return();
});

test('target-router installs setModelCatalogHandler on EnvironmentClient so fetchModelCatalog wakes sleeping cloud, handles TOCTOU, honors passive, and refreshes catalog when observation is already live', async t => {
  let installedHandler = null;
  let awake = false;
  let catalogAttempts = 0;
  let passiveGate = Promise.withResolvers();
  const probes = [];
  const catalogRefreshes = [];
  const client = {
    targetKey: key, generationId: 1,
    state: 'Idle', runtimeState: 'unknown', linkState: 'online',
    targetRef: { kind: 'primary-cloud', spaceId: 'space-a', connectionId: 'conn-a' },
    setState(s) { this.state = s; },
    updateTargetRef(p) {
      if (p.state !== undefined) this.state = p.state;
      if (p.runtimeState !== undefined) this.runtimeState = p.runtimeState;
      if (p.linkState !== undefined) this.linkState = p.linkState;
    },
    updateCapabilities() {},
    setModelCatalogHandler(fn) { installedHandler = fn; },
    fetchModelCatalog(signal, opts) {
      if (installedHandler) return installedHandler(signal, opts);
      return this.rpc.call('/api', 'models/catalog', { args: {} }, signal).then(r => r.value);
    },
    rpc: {
      resetStreams() {},
      async call(_p, method) {
        if (method === 'session/list') return listing([]);
        catalogAttempts += 1;
        if (catalogAttempts === 2) return { ok: false, error: { code: 'RUNTIME_SLEEPING', message: 'slept' } };
        return { ok: true, value: { default: { provider: 'p', model: 'm' }, groups: [] } };
      },
      async *open(_p, _m, _req, signal) {
        await new Promise(resolve => signal.addEventListener('abort', () => resolve(), { once: true }));
      },
    },
  };
  const router = createTargetRouter({
    registry: {
      get: (k) => k === key ? client : null,
      requireClient: (k) => { if (k !== key) throw new Error('unexpected'); return client; },
      bindSession() {}, resolveSessionTarget: () => null, unregister() {},
    },
    getState: () => ({ targets: [] }),
    host: {
      sessions: { handleSessionAdded() {}, handleSessionRemoved() {} },
      modelDirectories: { refreshTargetCatalog: async (tk) => catalogRefreshes.push(tk) },
    },
    bridge: {
      ensureReady({ wake }) {
        probes.push(wake);
        if (!wake) return passiveGate.promise;
        awake = true;
        return ready;
      },
      readOffline: async () => ({ ok: true, value: { sessions: [], workspace: { items: [] } } }),
    },
  });
  router.attach(client);
  t.after(() => router.detach(key));
  await settle();

  // During initial Probing, passive models/catalog via router.call must not pass through.
  const duringProbe = await router.call({ call: () => assert.fail('must not hit local') }, '/api', 'models/catalog', { targetKey: key, args: {} });
  assert.equal(duringProbe.ok, false);
  assert.equal(catalogAttempts, 0);

  // Resolve passive probe as sleeping.
  passiveGate.resolve({ ok: false, probe: { reasonCode: 'RUNTIME_SLEEPING' } });
  await settle();
  assert.equal(client.state, 'Sleeping');

  // Explicit { passive: true } throws without waking.
  await assert.rejects(() => client.fetchModelCatalog(undefined, { passive: true }), { code: 'RUNTIME_NOT_RUNNING' });
  assert.deepEqual(probes, [false]);

  // Default fetchModelCatalog() stays passive on a sleeping target (0 wakes).
  await assert.rejects(() => client.fetchModelCatalog(), { code: 'RUNTIME_NOT_RUNNING' });
  assert.deepEqual(probes, [false]);
  assert.equal(catalogAttempts, 0);

  // Explicit { intent: 'interactive' } wakes sleeping cloud transparently.
  const cat1 = await client.fetchModelCatalog(undefined, { intent: 'interactive' });
  assert.equal(cat1.default.model, 'm');
  assert.deepEqual(probes, [false, true]);
  assert.equal(catalogAttempts, 1);

  // TOCTOU: live observation gets RUNTIME_SLEEPING from models/catalog -> wakes once, retries, and refreshes catalog even when observation.live === true!
  assert.equal(client.state, 'Connected');
  catalogRefreshes.length = 0;
  const cat2 = await client.fetchModelCatalog(undefined, { intent: 'interactive' });
  assert.equal(cat2.default.model, 'm');
  assert.equal(catalogAttempts, 3);
  assert.ok(catalogRefreshes.includes(key), 'TOCTOU wake with live observation must still refresh remote catalog');
  assert.equal(awake, true);

  router.detach(key);
  assert.equal(installedHandler, null, 'detach must clear modelCatalogHandler');
});

test('target-router ensure and passive observe clear Warming to Probing/unknown on MODEL_CATALOG_EMPTY without entering Reconnecting', async (t) => {
  const states = [];
  const client = {
    targetKey: key, generationId: 1,
    state: 'Sleeping', runtimeState: 'sleeping', linkState: 'online',
    targetRef: { kind: 'primary-cloud', spaceId: 'space-a', connectionId: 'conn-a' },
    setState(s) { this.state = s; },
    updateTargetRef(p) {
      if (p.state !== undefined) this.state = p.state;
      if (p.runtimeState !== undefined) this.runtimeState = p.runtimeState;
      if (p.linkState !== undefined) this.linkState = p.linkState;
    },
    updateCapabilities() {},
    setModelCatalogHandler() {},
    rpc: { resetStreams() {}, async call() { return listing([]); }, async *open() {} },
  };
  let passiveCode = 'RUNTIME_NOT_RUNNING';
  const router = createTargetRouter({
    registry: { get: (k) => k === key ? client : null, requireClient: () => client, bindSession() {}, unregister() {} },
    getState: () => ({ targets: [] }),
    host: { sessions: { handleSessionAdded() {}, handleSessionRemoved() {} } },
    onTargetStateChange: (_c, s) => states.push(s),
    bridge: {
      ensureReady: async ({ wake }) => (wake
        ? { ok: false, code: 'MODEL_CATALOG_EMPTY', message: '目标云端暂无可用模型' }
        : { ok: false, code: passiveCode, probe: { reasonCode: passiveCode } }),
      readOffline: async () => ({ ok: true, value: { sessions: [], workspace: { items: [] } } }),
    },
  });
  router.attach(client);
  t.after(() => router.detach(key));
  await settle();
  assert.equal(client.state, 'Sleeping');

  await assert.rejects(() => router.ensure(client, true), { code: 'MODEL_CATALOG_EMPTY' });
  assert.equal(client.state, 'Probing', 'must not remain stuck in Warming after MODEL_CATALOG_EMPTY');
  assert.equal(client.runtimeState, 'unknown');
  assert.equal(client.linkState, 'online');
  assert.equal(states.includes('Reconnecting'), false);
  assert.ok(states.includes('Warming'));

  // Passive observe seeing MODEL_CATALOG_EMPTY also settles calmly to Probing/unknown (never Warming/Reconnecting)
  passiveCode = 'MODEL_CATALOG_EMPTY';
  router.detach(key, false);
  states.length = 0;
  router.attach(client);
  await settle();
  assert.equal(client.state, 'Probing');
  assert.equal(client.runtimeState, 'unknown');
  assert.equal(states.includes('Warming'), false);
  assert.equal(states.includes('Reconnecting'), false);
});

test('createBlank fails fast in ensure() with unwrapped MODEL_CATALOG_EMPTY and switchFailureText unwraps nested cause errors', async (t) => {
  const errWrapped = Object.assign(new Error('transport failed'), {
    code: 'transport',
    cause: Object.assign(new Error('empty catalog'), { code: 'MODEL_CATALOG_EMPTY' }),
  });
  assert.equal(extractErrorCode(errWrapped), 'MODEL_CATALOG_EMPTY');
  assert.equal(switchFailureText(errWrapped), '目标云端暂无可用模型，请先在云端空间配置模型后重试');

  const client = {
    targetKey: key, generationId: 1,
    state: 'Sleeping', runtimeState: 'sleeping', linkState: 'online',
    targetRef: { kind: 'primary-cloud', spaceId: 'sp-1', connectionId: 'conn-primary' },
    setState(s) { this.state = s; },
    updateTargetRef(p) {
      if (p.state !== undefined) this.state = p.state;
      if (p.runtimeState !== undefined) this.runtimeState = p.runtimeState;
      if (p.linkState !== undefined) this.linkState = p.linkState;
    },
    updateCapabilities() {},
    setModelCatalogHandler() {},
    rpc: { resetStreams() {}, async call() { return listing([]); }, async *open() {} },
  };
  let createCalls = 0;
  let boundCalls = 0;
  const router = createTargetRouter({
    registry: {
      get: (k) => k === key ? client : null,
      requireClient: () => client,
      bindSession() { boundCalls += 1; },
      unbindSession() {},
      resolveSessionTarget: () => null,
      unregister() {},
    },
    getState: () => ({ targets: [] }),
    host: {
      sessions: {
        create: async () => { createCalls += 1; return 'should-not-run'; },
        handleSessionAdded() {},
        handleSessionRemoved() {},
      },
    },
    bridge: {
      ensureReady: async ({ wake }) => (wake
        ? { ok: false, code: 'MODEL_CATALOG_EMPTY', message: '目标云端暂无可用模型' }
        : { ok: false, probe: { reasonCode: 'RUNTIME_NOT_RUNNING' } }),
      readOffline: async () => ({ ok: true, value: { sessions: [], workspace: { items: [] } } }),
    },
  });
  router.attach(client);
  t.after(() => router.detach(key));
  await settle();

  let caught = null;
  try {
    await router.createBlank({ kind: 'primary-cloud', targetKey: key, connectionId: 'conn-primary', spaceId: 'sp-1' });
  } catch (err) {
    caught = err;
  }
  assert.ok(caught, 'createBlank must reject when cloud destination has empty model catalog');
  assert.equal(createCalls, 0, 'createBlank must fail fast in ensure() before calling host.sessions.create');
  assert.equal(boundCalls, 0, 'createBlank must not bind phantom sessionId before ensure() succeeds');
  assert.equal(extractErrorCode(caught), 'MODEL_CATALOG_EMPTY');
  assert.equal(switchFailureText(caught), '目标云端暂无可用模型，请先在云端空间配置模型后重试');
  assert.equal(client.state, 'Probing');
  assert.equal(client.runtimeState, 'unknown');
});

test('projectTransfer and transferStageLabel preserve destination metadata, readiness stage feedback, and cancelling state', () => {
  const fromReload = projectTransfer({
    opId: 'op-1', entityId: 'sess-1', state: 'PREFLIGHT', direction: 'local-to-cloud',
    dstKind: 'primary-cloud', dstDisplayName: 'Ayase', readinessReasonCode: 'RUNTIME_NOT_RUNNING',
    canCancel: true, updatedAtMs: 100,
  });
  assert.equal(fromReload.dstKind, 'primary-cloud');
  assert.equal(fromReload.dstDisplayName, 'Wisle 云端');
  assert.equal(transferStageLabel(fromReload), '正在启动云端…');

  const waitingCatalog = projectTransfer({
    opId: 'op-1', entityId: 'sess-1', state: 'PREFLIGHT', direction: 'local-to-cloud',
    dstKind: 'primary-cloud', dstDisplayName: 'Ayase', readinessReasonCode: 'MODEL_CATALOG_NOT_READY',
    canCancel: true, updatedAtMs: 100,
  }, fromReload);
  assert.equal(transferStageLabel(waitingCatalog), '等待云端模型…');

  const syncingModels = projectTransfer({
    opId: 'op-1', entityId: 'sess-1', state: 'PREFLIGHT', direction: 'local-to-cloud',
    dstKind: 'primary-cloud', dstDisplayName: 'Ayase', readinessReasonCode: 'SYNCING_MODELS',
    canCancel: true, updatedAtMs: 150,
  }, waitingCatalog);
  assert.equal(transferStageLabel(syncingModels), '正在同步模型…');

  const syncing = projectTransfer({
    opId: 'op-1', entityId: 'sess-1', state: 'TRANSFERRING', direction: 'local-to-cloud',
    canCancel: true, updatedAtMs: 200,
  }, syncingModels);
  assert.equal(syncing.transfer.readinessReasonCode, undefined);
  assert.equal(transferStageLabel(syncing), '正在同步会话…');

  const cancelling = { ...syncing, transfer: { ...syncing.transfer, cancelling: true, canCancel: false } };
  assert.equal(transferStageLabel(cancelling), '正在取消…');
  assert.equal(transferStageLabel({ dstKind: 'primary-cloud', dstDisplayName: 'Wisle 云端', transfer: { opId: 'op-2', canCancel: true } }), '正在移到 Wisle 云端…');
  assert.ok(switchFailureText({ code: 'MODEL_CATALOG_EMPTY' }).includes('暂无可用模型'));
  assert.ok(switchFailureText({ code: 'TEAM_SPACE_BLOCKED' }).includes('团队共享空间'));
});
