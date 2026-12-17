'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const {
  createDualBackendTransport,
  isManagedBotOwnerTag,
  isStagingVisibility,
  rewriteValueToVirtual,
  createIdRouter,
} = require('./index.js');

/**
 * Helper to create a controllable async iterable queue.
 */
function createStreamController() {
  /** @type {unknown[]} */
  const items = [];
  /** @type {Array<(res: IteratorResult<unknown>) => void>} */
  const waiters = [];
  let closed = false;
  return {
    push(val) {
      if (closed) return;
      const waiter = waiters.shift();
      if (waiter) waiter({ value: val, done: false });
      else items.push(val);
    },
    end() {
      closed = true;
      while (waiters.length > 0) waiters.shift()({ value: undefined, done: true });
    },
    iterable() {
      return {
        [Symbol.asyncIterator]() {
          return {
            next() {
              if (items.length > 0) return Promise.resolve({ value: items.shift(), done: false });
              if (closed) return Promise.resolve({ value: undefined, done: true });
              return new Promise((resolve) => waiters.push(resolve));
            },
          };
        },
      };
    },
  };
}

test('visibility helpers identify dsh-bots:*, dsh-whale:*, and staging records', () => {
  assert.equal(isManagedBotOwnerTag('dsh-bots:home'), true);
  assert.equal(isManagedBotOwnerTag('dsh-whale:side'), true);
  assert.equal(isManagedBotOwnerTag('dsh-bots'), true);
  assert.equal(isManagedBotOwnerTag('dsh-whale'), true);
  assert.equal(isManagedBotOwnerTag('ordinary-user'), false);
  assert.equal(isManagedBotOwnerTag(''), false);

  assert.equal(isStagingVisibility({ visibilityState: 'staging' }), true);
  assert.equal(isStagingVisibility({ visibility_state: 'staging' }), true);
  assert.equal(isStagingVisibility({ presentation: { visibilityState: 'staging' } }), true);
  assert.equal(isStagingVisibility({ visibilityState: 'active' }), false);
});

test('wire-rewriter preserves targetMode, executionTarget, targetDeviceId, placementEpoch, rootDigest, and presentation.owner', () => {
  const router = createIdRouter();
  const listValue = rewriteValueToVirtual('session/list', {
    items: [
      {
        sessionId: 'ses_raw_1',
        updatedAt: 1000,
        targetMode: 'cloud-sandbox',
        executionTarget: { kind: 'sandbox' },
        targetDeviceId: 'dev_01',
        placementEpoch: 5,
        rootDigest: 'sha256:abc123',
        presentation: { owner: 'dsh-bots:home', title: '剁椒' },
        botId: 'bot_duojiao',
        visibilityState: 'active',
      },
    ],
  }, 'spc_1', router, 'connected');

  assert.equal(listValue.items.length, 1);
  const item = listValue.items[0];
  assert.equal(item.sessionId, 'cloud:spc_1:ses_raw_1');
  assert.equal(item.targetMode, 'cloud-sandbox');
  assert.deepEqual(item.executionTarget, { kind: 'sandbox' });
  assert.equal(item.targetDeviceId, 'dev_01');
  assert.equal(item.placementEpoch, 5);
  assert.equal(item.rootDigest, 'sha256:abc123');
  assert.deepEqual(item.presentation, { owner: 'dsh-bots:home', title: '剁椒' });
  assert.equal(item.botId, 'bot_duojiao');
});

test('Mux hides managed bot and staging sessions across all 6 surfaces by default and allows authorized includeManagedOwners queries', async () => {
  const localWsStream = createStreamController();
  const cloudWsStream = createStreamController();
  const localCtrlStream = createStreamController();
  const cloudCtrlStream = createStreamController();
  const localStatusStream = createStreamController();
  const cloudStatusStream = createStreamController();
  const localEventsStream = createStreamController();
  const cloudEventsStream = createStreamController();

  const localBackend = {
    isAvailable: () => true,
    rpc: {
      async call(_channel, endpoint, payload) {
        if (endpoint === 'session/list') {
          return {
            ok: true,
            value: {
              items: [
                { sessionId: 'loc-ord', updatedAt: 300, title: 'Ordinary Local' },
                { sessionId: 'loc-bot', updatedAt: 400, title: '剁椒', presentation: { owner: 'dsh-bots:home', title: '剁椒' }, botId: 'bot-duojiao' },
                { sessionId: 'loc-stage', updatedAt: 500, title: 'Staged Local', visibilityState: 'staging' },
              ],
            },
          };
        }
        if (endpoint === 'session/search') {
          return {
            ok: true,
            value: {
              items: [
                { sessionId: 'loc-ord', snippet: 'hello' },
                { sessionId: 'loc-bot', snippet: '你刚刚加入团队' },
                { sessionId: 'loc-stage', snippet: 'staging' },
              ],
              hasMore: false,
            },
          };
        }
        if (endpoint === 'session/projections') {
          const sid = payload?.args?.sessionId || payload?.sessionId;
          return {
            ok: true,
            value: {
              asOfSeq: 1,
              values: sid === 'loc-bot'
                ? { title: '剁椒', presentation: { owner: 'dsh-bots:home' } }
                : { title: 'Ordinary Local' },
            },
          };
        }
        return { ok: true, value: {} };
      },
      open(_channel, endpoint) {
        if (endpoint === 'workspace/follow') return localWsStream.iterable();
        if (endpoint === 'session/control') return localCtrlStream.iterable();
        if (endpoint === 'sessionStatus/follow') return localStatusStream.iterable();
        if (endpoint === '$events') return localEventsStream.iterable();
        return createStreamController().iterable();
      },
    },
  };

  const cloudBackend = {
    spaceId: 'spc_1',
    isAvailable: () => true,
    rpc: {
      async call(_channel, endpoint, payload) {
        if (endpoint === 'session/list') {
          return {
            ok: true,
            value: {
              items: [
                { sessionId: 'cld-ord', updatedAt: 350, title: 'Ordinary Cloud', targetMode: 'cloud-sandbox', placementEpoch: 2, rootDigest: 'sha256:ord' },
                { sessionId: 'cld-bot', updatedAt: 450, title: '云端剁椒', presentation: { owner: 'dsh-whale:home', title: '剁椒' }, botId: 'bot-duojiao', targetMode: 'cloud-sandbox', placementEpoch: 3, rootDigest: 'sha256:bot' },
                { sessionId: 'cld-stage', updatedAt: 550, title: 'Staged Cloud', visibilityState: 'staging' },
              ],
            },
          };
        }
        if (endpoint === 'session/search') {
          return {
            ok: true,
            value: {
              items: [
                { sessionId: 'cld-ord', snippet: 'cloud ok' },
                { sessionId: 'cld-bot', snippet: '你刚刚加入团队' },
                { sessionId: 'cld-stage', snippet: 'hidden staging' },
              ],
              hasMore: false,
            },
          };
        }
        if (endpoint === 'session/projections') {
          const sid = payload?.args?.sessionId || payload?.sessionId;
          return {
            ok: true,
            value: {
              asOfSeq: 2,
              values: sid === 'cld-bot'
                ? { title: '剁椒', presentation: { owner: 'dsh-whale:home' } }
                : { title: 'Ordinary Cloud' },
            },
          };
        }
        return { ok: true, value: {} };
      },
      open(_channel, endpoint) {
        if (endpoint === 'workspace/follow') return cloudWsStream.iterable();
        if (endpoint === 'session/control') return cloudCtrlStream.iterable();
        if (endpoint === 'sessionStatus/follow') return cloudStatusStream.iterable();
        if (endpoint === '$events') return cloudEventsStream.iterable();
        return createStreamController().iterable();
      },
    },
  };

  const transport = createDualBackendTransport({ local: localBackend, cloud: cloudBackend });

  try {
    // 1. session/list default hides managed bots & staging
    const ordinaryList = await transport.rpc.call('/api', 'session/list', { args: {} });
    assert.equal(ordinaryList.ok, true);
    assert.deepEqual(
      ordinaryList.value.items.map((i) => i.sessionId),
      ['cloud:spc_1:cld-ord', 'loc-ord'],
    );
    assert.equal(ordinaryList.value.items[0].placementEpoch, 2);
    assert.equal(ordinaryList.value.items[0].rootDigest, 'sha256:ord');

    // Authorized managed query exposes managed bots, still hides staging!
    const managedList = await transport.rpc.call('/api', 'session/list', { args: { includeManagedOwners: true } });
    assert.equal(managedList.ok, true);
    assert.deepEqual(
      managedList.value.items.map((i) => i.sessionId),
      ['cloud:spc_1:cld-bot', 'loc-bot', 'cloud:spc_1:cld-ord', 'loc-ord'],
    );

    // 2. session/search hides managed & staging by default, allows managed when authorized
    const ordinarySearch = await transport.rpc.call('/api', 'session/search', { args: { query: '团队' } });
    assert.deepEqual(ordinarySearch.value.items.map((i) => i.sessionId), ['loc-ord', 'cloud:spc_1:cld-ord']);

    const managedSearch = await transport.rpc.call('/api', 'session/search', { args: { query: '团队', includeManagedOwners: true } });
    assert.deepEqual(
      managedSearch.value.items.map((i) => i.sessionId),
      ['loc-ord', 'loc-bot', 'cloud:spc_1:cld-ord', 'cloud:spc_1:cld-bot'],
    );

    // 3. session/projections hides managed & staging by default, allows managed when authorized
    const blockedCloudBotProj = await transport.rpc.call('/api', 'session/projections', { args: { sessionId: 'cloud:spc_1:cld-bot' } });
    assert.equal(blockedCloudBotProj.ok, true);
    assert.equal(blockedCloudBotProj.value, null);

    const allowedCloudBotProj = await transport.rpc.call('/api', 'session/projections', {
      args: { sessionId: 'cloud:spc_1:cld-bot', includeManagedOwners: true },
    });
    assert.equal(allowedCloudBotProj.ok, true);
    assert.equal(allowedCloudBotProj.value.values.presentation.owner, 'dsh-whale:home');

    const blockedStagingProj = await transport.rpc.call('/api', 'session/projections', {
      args: { sessionId: 'cloud:spc_1:cld-stage', includeManagedOwners: true },
    });
    assert.equal(blockedStagingProj.value, null);

    // 4. workspace/follow filters out managed workspaces and hidden sessionIds
    const wsAbort = new AbortController();
    const wsIter = transport.rpc.open('/api', 'workspace/follow', {}, wsAbort.signal)[Symbol.asyncIterator]();
    cloudWsStream.push({
      type: 'baseline',
      value: {
        items: [
          { workspaceId: 'ws-c1', sessionIds: ['cld-ord', 'cld-bot', 'cld-stage'] },
          { workspaceId: 'ws-c-bot', presentation: { owner: 'dsh-bots:home' }, sessionIds: ['cld-bot'] },
        ],
        archivedSessionIds: ['cld-bot', 'cld-ord'],
        pinnedSessionIds: ['cld-stage', 'cld-ord'],
      },
    });
    await new Promise((r) => setTimeout(r, 15));
    localWsStream.push({
      type: 'baseline',
      value: {
        items: [{ workspaceId: 'ws-l1', sessionIds: ['loc-ord', 'loc-bot', 'loc-stage'] }],
        archivedSessionIds: ['loc-bot'],
        pinnedSessionIds: ['loc-ord'],
      },
    });
    const wsFrame = (await wsIter.next()).value;
    assert.equal(wsFrame.type, 'baseline');
    assert.deepEqual(wsFrame.value.items.map((w) => w.workspaceId), ['ws-l1', 'cloud:spc_1:ws-c1']);
    assert.deepEqual(wsFrame.value.items[0].sessionIds, ['loc-ord']);
    assert.deepEqual(wsFrame.value.items[1].sessionIds, ['cloud:spc_1:cld-ord']);
    assert.deepEqual(wsFrame.value.archivedSessionIds, ['cloud:spc_1:cld-ord']);
    assert.deepEqual(wsFrame.value.pinnedSessionIds, ['loc-ord', 'cloud:spc_1:cld-ord']);
    wsAbort.abort();

    // 5. session/control strips managed & staging from baseline and incremental projection frames
    const ctrlAbort = new AbortController();
    const ctrlIter = transport.rpc.open('/api', 'session/control', {}, ctrlAbort.signal)[Symbol.asyncIterator]();
    cloudCtrlStream.push({
      type: 'baseline',
      value: {
        projections: {
          'cld-ord': { asOfSeq: 1, values: { title: 'Cloud Ord' } },
          'cld-bot': { asOfSeq: 1, values: { title: '剁椒', presentation: { owner: 'dsh-bots:home' } } },
          'cld-stage': { asOfSeq: 1, values: { visibilityState: 'staging' } },
        },
      },
    });
    await new Promise((r) => setTimeout(r, 15));
    localCtrlStream.push({
      type: 'baseline',
      value: {
        projections: {
          'loc-ord': { asOfSeq: 1, values: { title: 'Local Ord' } },
          'loc-bot': { asOfSeq: 1, values: { title: '剁椒', presentation: { owner: 'dsh-bots:home' } } },
        },
      },
    });
    const ctrlBase = (await ctrlIter.next()).value;
    assert.deepEqual(Object.keys(ctrlBase.value.projections).sort(), ['cloud:spc_1:cld-ord', 'loc-ord']);

    // Incremental projection for bot is dropped; ordinary passes through
    cloudCtrlStream.push({ type: 'projection', sessionId: 'cld-bot', seq: 2, changes: [{ key: 'title', val: 'leak' }] });
    cloudCtrlStream.push({ type: 'projection', sessionId: 'cld-ord', seq: 2, changes: [{ key: 'title', val: 'ok' }] });
    const ctrlDelta = (await ctrlIter.next()).value;
    assert.equal(ctrlDelta.sessionId, 'cloud:spc_1:cld-ord');
    ctrlAbort.abort();

    // 6. sessionStatus/follow filters hidden sessions from baseline and changed frames
    const statusAbort = new AbortController();
    const statusIter = transport.rpc.open('/api', 'sessionStatus/follow', {}, statusAbort.signal)[Symbol.asyncIterator]();
    cloudStatusStream.push({
      type: 'baseline',
      items: [
        { sessionId: 'cld-ord', unread: true },
        { sessionId: 'cld-bot', unread: true },
        { sessionId: 'cld-stage', unread: true },
      ],
    });
    await new Promise((r) => setTimeout(r, 15));
    localStatusStream.push({
      type: 'baseline',
      items: [
        { sessionId: 'loc-ord', unread: false },
        { sessionId: 'loc-bot', unread: true },
      ],
    });
    const statusBase = (await statusIter.next()).value;
    assert.deepEqual(statusBase.items.map((i) => i.sessionId), ['loc-ord', 'cloud:spc_1:cld-ord']);

    cloudStatusStream.push({ type: 'changed', state: { sessionId: 'cld-bot', unread: true } });
    cloudStatusStream.push({ type: 'changed', state: { sessionId: 'cld-ord', unread: false } });
    const statusDelta = (await statusIter.next()).value;
    assert.equal(statusDelta.state.sessionId, 'cloud:spc_1:cld-ord');
    statusAbort.abort();
  } finally {
    transport.$mux.dispose();
  }
});
