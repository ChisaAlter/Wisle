'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const {
  AsyncQueue,
  createDualBackendTransport,
  createIdRouter,
  rewriteValueToVirtual,
} = require('./index.js');

/**
 * Create a lightweight programmable mock backend supporting unary handlers and live streams.
 * @param {string} spaceId
 */
function createMockBackend(spaceId = 'local') {
  /** @type {Map<string, (payload: unknown, signal?: AbortSignal) => Promise<unknown> | unknown>} */
  const unaryHandlers = new Map();
  /** @type {Map<string, Array<{ queue: AsyncQueue<unknown>, payload: unknown, signal: AbortSignal, uplink?: AsyncIterable<unknown> }>>} */
  const openStreams = new Map();
  /** @type {Array<{ channel: string, endpoint: string, payload: unknown }>} */
  const calls = [];
  let available = true;

  return {
    spaceId,
    calls,
    openStreams,
    setAvailable(/** @type {boolean} */ value) { available = value; },
    isAvailable: () => available,
    onCall(/** @type {string} */ endpoint, /** @type {(payload: unknown, signal?: AbortSignal) => Promise<unknown> | unknown} */ fn) {
      unaryHandlers.set(endpoint, fn);
    },
    rpc: {
      async call(channel, endpoint, payload, signal) {
        calls.push({ channel, endpoint, payload });
        const handler = unaryHandlers.get(endpoint);
        if (handler) {
          return /** @type {import('./stream-utils.js').RpcResult} */ (await handler(payload, signal));
        }
        return { ok: true, value: { backend: spaceId, endpoint, payload } };
      },
      open(_channel, endpoint, payload, signal, uplink) {
        const queue = new AsyncQueue();
        const list = openStreams.get(endpoint) || [];
        list.push({ queue, payload, signal, uplink });
        openStreams.set(endpoint, list);
        return queue.iterate(signal);
      },
    },
  };
}

function tick(ms = 10) {
  return new Promise((resolve) => { setTimeout(resolve, ms); });
}

test('transport-mux passes through 20+ scoped namespaces and keeps Host global settings explicitly local', async () => {
  const router = createIdRouter();
  router.registerLocal('session', 'loc-s1');
  router.registerCloud('session', 'sp1', 'raw-s1');
  router.registerCloud('workspace', 'sp1', 'raw-w1');

  const local = createMockBackend('local');
  const cloud = createMockBackend('sp1');
  const transport = createDualBackendTransport({
    local: { ...local, ownsHost: true, streamBaseUrl: 'http://127.0.0.1:4123' },
    cloud,
    router,
  });
  assert.equal(transport.ownsHost, true);
  assert.equal(transport.streamBaseUrl, 'http://127.0.0.1:4123');

  // Host global namespaces MUST always go to local, never cloud
  for (const endpoint of [
    'settings/describe',
    'credentials/describe',
    'llm/listProviders',
    'mcpServers/list',
    'account/getState',
  ]) {
    const res = await transport.rpc.call('/api', endpoint, { args: {} });
    assert.equal(res.ok, true);
    assert.equal(res.value.backend, 'local');
  }
  assert.equal(cloud.calls.length, 0);

  // Scoped namespaces route to cloud with unwrapped raw IDs
  const scopedCalls = [
    ['session/prompt', { args: { request: { sessionId: 'cloud:sp1:raw-s1', mode: 'queue', content: [] } } }, 'raw-s1'],
    ['workspace/rename', { args: { request: { workspaceId: 'cloud:sp1:raw-w1', title: 'Renamed' } } }, 'raw-w1'],
    ['job/kill', { args: { request: { sessionId: 'cloud:sp1:raw-s1', jobId: 'j1' } } }, 'raw-s1'],
    ['terminal/rename', { args: { agentId: 'cloud:sp1:raw-s1', id: 't1', title: 'zsh' } }, 'raw-s1'],
    ['workspaceFiles/read', { args: { workspaceFileScopeId: 'cloud:sp1:raw-s1', path: 'index.js' } }, 'raw-s1'],
    ['goals/pause', { args: { agentId: 'cloud:sp1:raw-s1', ref: { id: 'g1', revision: 1 } } }, 'raw-s1'],
    ['commands/execute', { args: { agentId: 'cloud:sp1:raw-s1', line: '/status' } }, 'raw-s1'],
    ['permissionPresets/set', { args: { request: { sessionId: 'cloud:sp1:raw-s1', preset: 'auto' } } }, 'raw-s1'],
    ['subagents/interruptByUser', { args: ['cloud:sp1:raw-s1'] }, 'raw-s1'],
  ];
  for (const [endpoint, payload, expectedRaw] of scopedCalls) {
    const res = await transport.rpc.call('/api', /** @type {string} */ (endpoint), payload);
    assert.equal(res.ok, true);
    assert.equal(res.value.backend, 'sp1');
    assert.ok(JSON.stringify(res.value.payload).includes(/** @type {string} */ (expectedRaw)));
    assert.equal(JSON.stringify(res.value.payload).includes('cloud:sp1:'), false);
  }

  // Local session routes to local untouched
  const localPrompt = await transport.rpc.call('/api', 'session/prompt', {
    args: { request: { sessionId: 'loc-s1', mode: 'queue', content: [] } },
  });
  assert.equal(localPrompt.value.backend, 'local');

  // Cross-backend conflict fails cleanly
  const badMix = await transport.rpc.call('/api', 'workspace/insertSessionBefore', {
    args: { request: { workspaceId: 'cloud:sp1:raw-w1', sessionId: 'loc-s1' } },
  });
  assert.equal(badMix.ok, false);
  assert.equal(badMix.error.code, 'gateway/bad-request');

  transport.$mux.dispose();
});

test('transport-mux routes session/create and workspace/create across local, cloud sandbox, and cloud + local-target', async () => {
  const local = createMockBackend('local');
  const cloud = createMockBackend('sp1');

  local.onCall('session/create', () => ({ ok: true, value: { sessionId: 'loc-new-1' } }));
  cloud.onCall('session/create', (payload) => ({
    ok: true,
    value: { sessionId: 'cld-new-1', receivedArgs: payload },
  }));
  cloud.onCall('workspace/create', () => ({
    ok: true,
    value: {
      created: true,
      workspace: { workspaceId: 'cld-ws-1', path: '/workspace/repo', title: 'repo', sessionIds: [], createdAt: '1', updatedAt: '1' },
    },
  }));

  let mode = 'local';
  const transport = createDualBackendTransport({
    local,
    cloud,
    targetResolver: ({ endpoint }) => {
      if (mode === 'sandbox') return { backend: 'cloud', spaceId: 'sp1', mode: 'sandbox' };
      if (mode === 'local-target') {
        return {
          backend: 'cloud',
          spaceId: 'sp1',
          mode: 'local-target',
          executionTarget: { kind: 'local-daemon', deviceId: 'dev-win-1' },
        };
      }
      return { backend: 'local', mode: 'local' };
    },
  });

  local.onCall('session/ensureBlank', () => ({ ok: true, value: { sessionId: 'loc-blank' } }));
  const blank = await transport.rpc.call('/api', 'session/ensureBlank', { args: { noDirectory: true } });
  assert.equal(blank.value.sessionId, 'loc-blank');

  // 1) Local create
  const locCreate = await transport.rpc.call('/api', 'session/create', { args: { request: { cwd: 'C:\\proj' } } });
  assert.equal(locCreate.ok, true);
  assert.equal(locCreate.value.sessionId, 'loc-new-1');

  // 2) Cloud sandbox workspace + session create
  mode = 'sandbox';
  const wsCreate = await transport.rpc.call('/api', 'workspace/create', { args: { request: { path: '/workspace/repo' } } });
  assert.equal(wsCreate.ok, true);
  assert.equal(wsCreate.value.workspace.workspaceId, 'cloud:sp1:cld-ws-1');
  assert.equal(wsCreate.value.workspace.backend, 'cloud');
  assert.equal(wsCreate.value.targetMode, undefined);

  cloud.onCall('session/ensureBlank', ({ args }) => {
    assert.equal(args.request.workspaceId, 'cld-ws-1');
    assert.equal(args.request.preferredSessionId, 'empty');
    return { ok: true, value: {
      sessionId: 'empty', reused: true, session: { sessionId: 'empty' },
      baseline: { type: 'baseline', header: { id: 'empty' } },
    } };
  });
  const reused = await transport.rpc.call('/api', 'session/ensureBlank', { args: { request: {
    workspaceId: wsCreate.value.workspace.workspaceId, preferredSessionId: 'cloud:sp1:empty',
  } } });
  assert.equal(reused.value.sessionId, 'cloud:sp1:empty');
  assert.equal(reused.value.session.sessionId, 'cloud:sp1:empty');
  assert.equal(reused.value.baseline.header.id, 'cloud:sp1:empty');

  // 3) Cloud brain + local execution target
  mode = 'local-target';
  const hybridCreate = await transport.rpc.call('/api', 'session/create', {
    args: { request: { workspaceId: 'cloud:sp1:cld-ws-1' } },
  });
  assert.equal(hybridCreate.ok, true);
  assert.equal(hybridCreate.value.sessionId, 'cloud:sp1:cld-new-1');
  assert.equal(hybridCreate.value.targetMode, undefined);
  assert.deepEqual(hybridCreate.value.receivedArgs.args.request.executionTarget, {
    kind: 'local-daemon',
    deviceId: 'dev-win-1',
  });
  assert.equal(hybridCreate.value.targetDeviceId, undefined);
  cloud.onCall('session/create', () => ({ ok: true, value: {
    sessionId: 'cld-new-2', targetMode: 'local-target', targetDeviceId: 'dev-confirmed',
  } }));
  const acknowledged = await transport.rpc.call('/api', 'session/create', { args: {} });
  assert.equal(acknowledged.value.targetMode, 'local-target');
  assert.equal(acknowledged.value.targetDeviceId, 'dev-confirmed');
  assert.equal(hybridCreate.value.receivedArgs.args.request.workspaceId, 'cld-ws-1');

  transport.$mux.dispose();
});

test('transport-mux aggregates session/list, session/search, and session/projections without blocking local when cloud is offline', async () => {
  const local = createMockBackend('local');
  const cloud = createMockBackend('sp1');

  local.onCall('session/list', () => ({
    ok: true,
    value: { items: [{ sessionId: 'shared-uuid', updatedAt: 100, running: false, blank: false }] },
  }));
  cloud.onCall('session/list', () => ({
    ok: true,
    value: {
      items: [{
        sessionId: 'shared-uuid',
        updatedAt: 200,
        running: true,
        blank: false,
        projections: { kind: 'sequenced', asOfSeq: 4, values: { title: 'Cloud Title' } },
      }],
    },
  }));
  local.onCall('session/search', () => ({
    ok: true,
    value: { items: [{ sessionId: 'shared-uuid', snippet: 'local match' }], hasMore: false },
  }));
  cloud.onCall('session/search', () => ({
    ok: true,
    value: { items: [{ sessionId: 'shared-uuid', snippet: 'cloud match' }], hasMore: true },
  }));
  cloud.onCall('session/projections', () => ({
    ok: true,
    value: { kind: 'sequenced', asOfSeq: 7, values: { title: 'Cloud Full Title', subagentCatalog: [{ id: 'sub-1', mode: 'continuable' }] } },
  }));

  const transport = createDualBackendTransport({ local, cloud, cloudListTimeoutMs: 50 });

  // Both online: merged list with non-colliding IDs + backend: 'cloud'
  const list1 = await transport.rpc.call('/api', 'session/list', { args: {} });
  assert.equal(list1.ok, true);
  assert.equal(list1.value.items.length, 2);
  assert.equal(list1.value.items[0].sessionId, 'cloud:sp1:shared-uuid');
  assert.equal(list1.value.items[0].backend, 'cloud');
  assert.equal(list1.value.items[0].cloudState, 'connected');
  assert.equal(list1.value.items[1].sessionId, 'shared-uuid');

  // Merged search
  const search1 = await transport.rpc.call('/api', 'session/search', { args: { request: { query: 'match' } } });
  assert.equal(search1.ok, true);
  assert.equal(search1.value.items.length, 2);
  assert.equal(search1.value.hasMore, true);
  assert.equal(search1.value.items[1].sessionId, 'cloud:sp1:shared-uuid');
  assert.equal(search1.value.items[1].backend, 'cloud');

  // Cloud projections caches and rewrites subagentCatalog
  const proj1 = await transport.rpc.call('/api', 'session/projections', { args: { request: { sessionId: 'cloud:sp1:shared-uuid' } } });
  assert.equal(proj1.ok, true);
  assert.equal(proj1.value.values.subagentCatalog[0].id, 'cloud:sp1:sub-1');

  // Now cloud goes offline / hangs -> local list & search return immediately without blocking!
  cloud.setAvailable(false);
  const listOffline = await transport.rpc.call('/api', 'session/list', { args: {} });
  assert.equal(listOffline.ok, true);
  assert.equal(listOffline.value.items.length, 2);
  const cachedCloudRow = listOffline.value.items.find((i) => i.sessionId === 'cloud:sp1:shared-uuid');
  assert.equal(cachedCloudRow.cloudState, 'disconnected');

  // Even while cloud is offline, cached cloud projections still serve degraded fallback
  const projOffline = await transport.rpc.call('/api', 'session/projections', { args: { request: { sessionId: 'cloud:sp1:shared-uuid' } } });
  assert.equal(projOffline.ok, true);
  assert.equal(projOffline.value.cached, true);
  assert.equal(projOffline.value.values.title, 'Cloud Full Title');

  // Hanging cloud call respects timeout and never blocks local
  cloud.setAvailable(true);
  cloud.onCall('session/list', () => new Promise(() => {}));
  const listTimeout = await transport.rpc.call('/api', 'session/list', { args: {} });
  assert.equal(listTimeout.ok, true);
  assert.equal(listTimeout.value.items.find((i) => i.sessionId === 'shared-uuid').sessionId, 'shared-uuid');

  transport.$mux.dispose();
});

test('workspace/follow and session/control fuse local & cloud streams and preserve single opening baseline', async () => {
  const local = createMockBackend('local');
  const cloud = createMockBackend('sp1');
  const transport = createDualBackendTransport({ local, cloud, backoffBaseMs: 5, jitter: false });

  const ac = new AbortController();
  const wsIter = transport.rpc.open('/api', 'workspace/follow', { args: {} }, ac.signal)[Symbol.asyncIterator]();
  const ctrlIter = transport.rpc.open('/api', 'session/control', { args: {} }, ac.signal)[Symbol.asyncIterator]();
  try {
    await tick();

    // Local emits baseline immediately while cloud has NOT responded yet!
    local.openStreams.get('workspace/follow')[0].queue.push({
      type: 'baseline',
      value: { items: [{ workspaceId: 'lw1', title: 'Local', path: 'C:\\w', sessionIds: ['ls1'], createdAt: '1', updatedAt: '1' }], archivedSessionIds: ['ls-arch'], pinnedSessionIds: [], scratchCwd: 'C:\\scratch' },
    });
    const wsFrame1 = (await wsIter.next()).value;
    assert.equal(wsFrame1.type, 'baseline');
    assert.equal(wsFrame1.value.items.length, 1);
    assert.equal(wsFrame1.value.items[0].workspaceId, 'lw1');

    // Delayed cloud baseline lands as `replace` (never a second `baseline`!)
    cloud.openStreams.get('workspace/follow')[0].queue.push({
      type: 'baseline',
      value: { items: [{ workspaceId: 'cw1', title: 'Cloud', path: '/cloud', sessionIds: ['cs1'], createdAt: '1', updatedAt: '2' }], archivedSessionIds: ['cs-arch'], pinnedSessionIds: ['cs1'], scratchCwd: '/cscratch' },
    });
    const wsFrame2 = (await wsIter.next()).value;
    assert.equal(wsFrame2.type, 'replace');
    assert.equal(wsFrame2.value.items.length, 2);
    assert.equal(wsFrame2.value.items[1].workspaceId, 'cloud:sp1:cw1');
    assert.equal(wsFrame2.value.items[1].backend, 'cloud');
    assert.equal(wsFrame2.value.items[1].cloudState, 'connected');
    assert.deepEqual(wsFrame2.value.archivedSessionIds, ['ls-arch', 'cloud:sp1:cs-arch']);
    assert.deepEqual(wsFrame2.value.pinnedSessionIds, ['cloud:sp1:cs1']);

    // Cloud drops -> emits replace with `cloudState: 'reconnecting'`, local keeps working
    cloud.openStreams.get('workspace/follow')[0].queue.fail(new Error('ws lost'));
    const wsFrame3 = (await wsIter.next()).value;
    assert.equal(wsFrame3.type, 'replace');
    assert.equal(wsFrame3.value.items[1].cloudState, 'reconnecting');

    // Cloud reconnects with a new workspace -> emits replace with `cloudState: 'connected'`
    await tick(20);
    const wsCloudStreams = cloud.openStreams.get('workspace/follow');
    assert.ok(wsCloudStreams.length >= 2);
    wsCloudStreams[wsCloudStreams.length - 1].queue.push({
      type: 'baseline',
      value: { items: [{ workspaceId: 'cw1', title: 'Cloud', path: '/cloud', sessionIds: ['cs1'], createdAt: '1', updatedAt: '3' }, { workspaceId: 'cw2', title: 'Cloud 2', path: '/cloud2', sessionIds: [], createdAt: '2', updatedAt: '4' }], archivedSessionIds: [], pinnedSessionIds: [], scratchCwd: '/cscratch' },
    });
    const wsFrame4 = (await wsIter.next()).value;
    assert.equal(wsFrame4.type, 'replace');
    assert.equal(wsFrame4.value.items.length, 3);
    assert.equal(wsFrame4.value.items[2].workspaceId, 'cloud:sp1:cw2');

    // Verify `session/control`: single baseline + delayed cloud baseline turned into `projection` frames
    local.openStreams.get('session/control')[0].queue.push({
      type: 'baseline',
      value: { projections: { ls1: { asOfSeq: 1, values: { title: 'Local Title' } } } },
    });
    const ctrl1 = (await ctrlIter.next()).value;
    assert.equal(ctrl1.type, 'baseline');
    assert.ok(ctrl1.value.projections.ls1);

    cloud.openStreams.get('session/control')[0].queue.push({
      type: 'baseline',
      value: { projections: { cs1: { asOfSeq: 5, values: { title: 'Cloud Session Title' } } } },
    });
    const ctrl2 = (await ctrlIter.next()).value;
    assert.equal(ctrl2.type, 'projection');
    assert.equal(ctrl2.sessionId, 'cloud:sp1:cs1');
    assert.equal(ctrl2.backend, 'cloud');
    assert.deepEqual(ctrl2.changes, [{ key: 'title', val: 'Cloud Session Title' }]);
  } finally {
    ac.abort();
    await wsIter.return?.();
    await ctrlIter.return?.();
    transport.$mux.dispose();
  }
});

test('switching Spaces detaches old subscriptions and keeps local work and reads intact', { timeout: 3000 }, async (t) => {
  const local = createMockBackend('local');
  const alpha = createMockBackend('a');
  const beta = createMockBackend('b');
  const receipt = Promise.withResolvers();
  alpha.onCall('session/list', () => receipt.promise);
  const transport = createDualBackendTransport({ local, cloud: alpha });
  const ac = new AbortController();
  t.after(() => { ac.abort(); transport.$mux.dispose(); });
  const follow = name => transport.rpc.open('/api', name, {}, ac.signal)[Symbol.asyncIterator]();
  const push = (source, endpoint, frame) => source.openStreams.get(endpoint)[0].queue.push(frame);
  const workspaces = follow('workspace/follow');
  const statuses = follow('sessionStatus/follow');
  const control = follow('session/control');
  push(local, 'workspace/follow', { type: 'baseline', value: { items: [{ workspaceId: 'desk' }] } });
  await workspaces.next();
  push(alpha, 'workspace/follow', { type: 'baseline', value: { items: [{ workspaceId: 'prev' }], pinnedSessionIds: ['s'] } });
  assert.deepEqual((await workspaces.next()).value.value.pinnedSessionIds, ['cloud:a:s']);
  push(alpha, 'sessionStatus/follow', { type: 'baseline', items: [{ sessionId: 's' }] });
  push(alpha, 'session/control', { type: 'baseline', value: { projections: { s: { values: { title: 'previous' } } } } });
  const previous = transport.rpc.call('/api', 'session/list', {});
  await tick();
  transport.$mux.setCloud(beta);
  for (const endpoint of ['workspace/follow', 'sessionStatus/follow', 'session/control']) {
    assert.equal(alpha.openStreams.get(endpoint)[0].signal.aborted, true);
    assert.equal(local.openStreams.get(endpoint)[0].signal.aborted, false);
    assert.equal(beta.openStreams.get(endpoint).length, 1);
  }
  receipt.resolve({ ok: true, value: { items: [{ sessionId: 's', title: 'previous' }] } });
  assert.deepEqual((await previous).value.items, []);
  assert.equal(transport.$mux.aggregators.cloudSessionCache.has('a'), false);
  assert.equal(transport.$mux.aggregators.cloudProjectionsCache.has('cloud:a:s'), false);
  const cleared = (await workspaces.next()).value;
  assert.deepEqual(cleared.value.pinnedSessionIds, []);
  assert.deepEqual(cleared.value.items.map(row => row.workspaceId), ['desk']);
  push(beta, 'workspace/follow', { type: 'baseline', value: { items: [{ workspaceId: 'next' }] } });
  assert.deepEqual((await workspaces.next()).value.value.items.map(row => row.workspaceId), ['desk', 'cloud:b:next']);
  push(local, 'sessionStatus/follow', { type: 'baseline', items: [{ sessionId: 'desktop' }] });
  push(local, 'session/control', { type: 'baseline', value: { projections: {} } });
  assert.deepEqual((await statuses.next()).value.items, [{ sessionId: 'desktop' }]);
  assert.deepEqual((await control.next()).value.value.projections, {});
  push(beta, 'sessionStatus/follow', { type: 'baseline', items: [{ sessionId: 's' }] });
  assert.equal((await statuses.next()).value.state.sessionId, 'cloud:b:s');
  assert.deepEqual(alpha.calls.map(call => call.endpoint), ['session/list']);
});

test('transport-mux aggregates sessionStatus/follow and rejects mismatched create targets', async () => {
  const local = createMockBackend('local');
  const cloud = createMockBackend('sp1');
  const transport = createDualBackendTransport({
    local,
    cloud,
    targetResolver: () => ({ backend: 'local' }),
  });

  // Cloud workspaceId with targetResolver forcing 'local' must fail cleanly
  const mismatch = await transport.rpc.call('/api', 'session/create', {
    args: { request: { workspaceId: 'cloud:sp1:w1' } },
  });
  assert.equal(mismatch.ok, false);
  assert.equal(mismatch.error.code, 'gateway/bad-request');

  const ac = new AbortController();
  const statusIter = transport.rpc.open('/api', 'sessionStatus/follow', { args: {} }, ac.signal)[Symbol.asyncIterator]();
  try {
    await tick();
    cloud.openStreams.get('sessionStatus/follow')[0].queue.push({
      type: 'baseline',
      items: [{ sessionId: 'cs1', completedTurn: 2, failed: false, readTurn: 1, manualUnread: false }],
    });
    await tick();
    local.openStreams.get('sessionStatus/follow')[0].queue.push({
      type: 'baseline',
      items: [{ sessionId: 'ls1', completedTurn: 1, failed: false, readTurn: 1, manualUnread: false }],
    });
    const base = (await statusIter.next()).value;
    assert.equal(base.type, 'baseline');
    assert.equal(base.items.length, 2);
    assert.equal(base.items[1].sessionId, 'cloud:sp1:cs1');
    assert.equal(base.items[1].backend, 'cloud');
  } finally {
    ac.abort();
    await statusIter.return?.();
    transport.$mux.dispose();
  }
});

test('wire-rewriter and transport-mux virtualize minimal/partial session/ensureBlank responses and preserve or inherit target metadata', async () => {
  const router = createIdRouter();

  // 1) Minimal `{ sessionId }` response without `session` or `baseline` must still be virtualized
  const minimal = rewriteValueToVirtual('session/ensureBlank', { sessionId: 'raw-blank-only', reused: false }, 'sp1', router, 'connected');
  assert.equal(minimal.sessionId, 'cloud:sp1:raw-blank-only');
  assert.equal(minimal.backend, 'cloud');
  assert.equal(minimal.spaceId, 'sp1');
  assert.equal(minimal.reused, false);
  assert.equal(Object.hasOwn(minimal, 'session'), false);
  assert.equal(Object.hasOwn(minimal, 'baseline'), false);

  // 2) Partial `{ sessionId, baseline }` without `session` rewrites both top-level sessionId and baseline header
  const withBaselineOnly = rewriteValueToVirtual('session/ensureBlank', {
    sessionId: 'raw-blank-base',
    baseline: { type: 'baseline', header: { id: 'raw-blank-base', parentSession: 'raw-parent' } },
  }, 'sp1', router, 'connected');
  assert.equal(withBaselineOnly.sessionId, 'cloud:sp1:raw-blank-base');
  assert.equal(withBaselineOnly.backend, 'cloud');
  assert.equal(withBaselineOnly.spaceId, 'sp1');
  assert.equal(withBaselineOnly.baseline.header.id, 'cloud:sp1:raw-blank-base');
  assert.equal(withBaselineOnly.baseline.header.parentSession, 'cloud:sp1:raw-parent');
  assert.equal(Object.hasOwn(withBaselineOnly, 'session'), false);

  // 3) Target metadata inside `value.session` is inherited when omitted at top-level, while explicit top-level wins
  const nestedTarget = rewriteValueToVirtual('session/ensureBlank', {
    sessionId: 'raw-blank-nested',
    session: {
      sessionId: 'raw-blank-nested',
      targetMode: 'cloud-local-target',
      targetDeviceId: 'dev-nested-1',
      executionTarget: { kind: 'local-daemon', deviceId: 'dev-nested-1' },
      presentation: { owner: 'dsh-bots:home', title: 'Bot Blank' },
    },
  }, 'sp1', router, 'connected');
  assert.equal(nestedTarget.sessionId, 'cloud:sp1:raw-blank-nested');
  assert.equal(nestedTarget.backend, 'cloud');
  assert.equal(nestedTarget.spaceId, 'sp1');
  assert.equal(nestedTarget.targetMode, 'cloud-local-target');
  assert.equal(nestedTarget.targetDeviceId, 'dev-nested-1');
  assert.deepEqual(nestedTarget.executionTarget, { kind: 'local-daemon', deviceId: 'dev-nested-1' });
  assert.deepEqual(nestedTarget.presentation, { owner: 'dsh-bots:home', title: 'Bot Blank' });
  assert.equal(nestedTarget.session.sessionId, 'cloud:sp1:raw-blank-nested');
  assert.notEqual(nestedTarget.executionTarget, nestedTarget.session.executionTarget);
  assert.notEqual(nestedTarget.presentation, nestedTarget.session.presentation);
  assert.equal(Object.hasOwn(nestedTarget, 'baseline'), false);

  const topWins = rewriteValueToVirtual('session/ensureBlank', {
    sessionId: 'raw-blank-top',
    targetMode: 'cloud-sandbox',
    executionTarget: { kind: 'sandbox' },
    session: {
      sessionId: 'raw-blank-top',
      targetMode: 'cloud-local-target',
      presentation: { title: 'From Session' },
    },
  }, 'sp1', router, 'connected');
  assert.equal(topWins.targetMode, 'cloud-sandbox');
  assert.deepEqual(topWins.executionTarget, { kind: 'sandbox' });
  assert.deepEqual(topWins.presentation, { title: 'From Session' });

  // 3b) Atomic target group: top-level executionTarget alone blocks inheriting conflicting session targetMode/targetDeviceId
  const topExecOnly = rewriteValueToVirtual('session/ensureBlank', {
    sessionId: 'raw-blank-top-exec',
    executionTarget: { kind: 'sandbox' },
    session: {
      sessionId: 'raw-blank-top-exec',
      targetMode: 'local-target',
      targetDeviceId: 'dev-nested-leak',
      executionTarget: { kind: 'local-daemon', deviceId: 'dev-nested-leak' },
      presentation: { title: 'Inherited Presentation' },
    },
  }, 'sp1', router, 'connected');
  assert.deepEqual(topExecOnly.executionTarget, { kind: 'sandbox' });
  assert.equal(topExecOnly.targetMode, undefined);
  assert.equal(topExecOnly.targetDeviceId, undefined);
  assert.deepEqual(topExecOnly.presentation, { title: 'Inherited Presentation' });

  const topDeviceOnly = rewriteValueToVirtual('session/ensureBlank', {
    sessionId: 'raw-blank-top-dev',
    targetDeviceId: 'dev-top-only',
    session: {
      sessionId: 'raw-blank-top-dev',
      targetMode: 'local-target',
      executionTarget: { kind: 'local-daemon', deviceId: 'dev-other' },
      botId: 'bot-1',
    },
  }, 'sp1', router, 'connected');
  assert.equal(topDeviceOnly.targetDeviceId, 'dev-top-only');
  assert.equal(topDeviceOnly.targetMode, undefined);
  assert.equal(topDeviceOnly.executionTarget, undefined);
  assert.equal(topDeviceOnly.botId, 'bot-1');

  // 4) Through transport-mux: minimal `{ sessionId }` and nested/top-level target metadata never leak raw IDs
  const local = createMockBackend('local');
  const cloud = createMockBackend('sp1');
  const transport = createDualBackendTransport({
    local,
    cloud,
    targetResolver: () => ({ backend: 'cloud', spaceId: 'sp1', mode: 'sandbox' }),
  });

  cloud.onCall('session/ensureBlank', () => ({ ok: true, value: { sessionId: 'raw-mux-bare' } }));
  const bareRes = await transport.rpc.call('/api', 'session/ensureBlank', { args: { request: { noDirectory: true } } });
  assert.equal(bareRes.ok, true);
  assert.equal(bareRes.value.sessionId, 'cloud:sp1:raw-mux-bare');
  assert.equal(bareRes.value.backend, 'cloud');
  assert.equal(bareRes.value.spaceId, 'sp1');

  cloud.onCall('session/ensureBlank', () => ({
    ok: true,
    value: {
      sessionId: 'raw-mux-hybrid',
      reused: true,
      session: {
        sessionId: 'raw-mux-hybrid',
        targetMode: 'local-target',
        targetDeviceId: 'dev-mux-9',
        executionTarget: { kind: 'local-daemon', deviceId: 'dev-mux-9' },
      },
      baseline: { type: 'baseline', header: { id: 'raw-mux-hybrid' } },
    },
  }));
  const hybridRes = await transport.rpc.call('/api', 'session/ensureBlank', { args: { request: { noDirectory: true } } });
  assert.equal(hybridRes.ok, true);
  assert.equal(hybridRes.value.sessionId, 'cloud:sp1:raw-mux-hybrid');
  assert.equal(hybridRes.value.session.sessionId, 'cloud:sp1:raw-mux-hybrid');
  assert.equal(hybridRes.value.baseline.header.id, 'cloud:sp1:raw-mux-hybrid');
  assert.equal(hybridRes.value.targetMode, 'local-target');
  assert.equal(hybridRes.value.targetDeviceId, 'dev-mux-9');
  assert.deepEqual(hybridRes.value.executionTarget, { kind: 'local-daemon', deviceId: 'dev-mux-9' });

  transport.$mux.dispose();
});
