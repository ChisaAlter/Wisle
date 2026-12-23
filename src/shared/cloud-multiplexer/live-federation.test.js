'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const {
  AsyncQueue,
  LIVE_PEER_DELETE_SOURCE_ONLY,
  createDualBackendTransport,
  createIdRouter,
  extractTargetFromCall,
  isLivePeerSelfEcho,
  isPeerVirtualId,
  parsePeerRawId,
  parsePeerVirtualId,
  rewriteValueToVirtual,
} = require('./index.js');

const SELF_MCH = 'mch_0123456789abcdef0123456789abcdef';
const PEER_MCH = 'mch_fedcba9876543210fedcba9876543210';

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

async function readNext(iter, timeoutMs = 400) {
  return Promise.race([
    iter.next(),
    new Promise((_, reject) => setTimeout(() => reject(new Error('stream read timeout')), timeoutMs)),
  ]);
}

test('parsePeerRawId and parsePeerVirtualId split only on first two tildes and enforce mch_<32-hex>', () => {
  const rawWithTildes = `peer~${PEER_MCH}~ws~my~custom~id:1`;
  assert.deepEqual(parsePeerRawId(rawWithTildes), {
    machineId: PEER_MCH,
    localRawId: 'ws~my~custom~id:1',
  });
  const virtualId = `cloud:hub_1:${rawWithTildes}`;
  assert.deepEqual(parsePeerVirtualId(virtualId), {
    backend: 'cloud',
    spaceId: 'hub_1',
    rawId: rawWithTildes,
    machineId: PEER_MCH,
    localRawId: 'ws~my~custom~id:1',
  });
  assert.equal(isPeerVirtualId(virtualId), true);
  assert.equal(parsePeerRawId('peer~bad_machine~id'), null);
  assert.equal(parsePeerRawId(`peer~${PEER_MCH}~`), null);
  assert.equal(parsePeerVirtualId('cloud:hub_1:plain-sandbox-id'), null);
  assert.equal(isPeerVirtualId('cloud:hub_1:plain-sandbox-id'), false);
});

test('extractTargetFromCall rejects mixing two different live-peer machines or peer + sandbox in the same space', () => {
  const router = createIdRouter();
  const peerA = `cloud:hub_1:peer~${SELF_MCH}~ws1`;
  const peerB = `cloud:hub_1:peer~${PEER_MCH}~ws2`;
  const sandbox = 'cloud:hub_1:sandbox-ws';

  const diffPeers = extractTargetFromCall('workspace/insertBefore', {
    args: { workspaceId: peerA, beforeWorkspaceId: peerB },
  }, router);
  assert.equal(diffPeers.kind, 'conflict');

  const peerAndSandbox = extractTargetFromCall('workspace/insertBefore', {
    args: { workspaceId: peerA, beforeWorkspaceId: sandbox },
  }, router);
  assert.equal(peerAndSandbox.kind, 'conflict');

  const samePeer = extractTargetFromCall('workspace/insertBefore', {
    args: { workspaceId: peerA, beforeWorkspaceId: `cloud:hub_1:peer~${SELF_MCH}~ws3` },
  }, router);
  assert.equal(samePeer.kind, 'workspace');
  assert.equal(samePeer.backend, 'cloud');
  assert.equal(samePeer.spaceId, 'hub_1');
});

test('isLivePeerSelfEcho requires shareSource === live-peer and never suppresses bare originMachineId or cloud-sandbox', () => {
  assert.equal(isLivePeerSelfEcho({ shareSource: 'live-peer', originMachineId: SELF_MCH }, SELF_MCH), true);
  assert.equal(isLivePeerSelfEcho({ shareSource: 'live-peer', originMachineId: PEER_MCH }, SELF_MCH), false);
  assert.equal(isLivePeerSelfEcho({ shareSource: 'cloud-sandbox', originMachineId: SELF_MCH }, SELF_MCH), false);
  assert.equal(isLivePeerSelfEcho({ originMachineId: SELF_MCH }, SELF_MCH), false);
  assert.equal(isLivePeerSelfEcho({ shareSource: 'live-peer', originMachineId: SELF_MCH }, ''), false);
});

test('wire-rewriter preserves all peer provenance and scratch fields on sessions, search results, and workspaces', () => {
  const router = createIdRouter();
  const provenance = {
    shareSource: 'live-peer',
    originMachineId: PEER_MCH,
    originDeviceId: 'dev_office_pc',
    originHostName: 'Office-PC',
    originPlatform: 'win32',
    isScratch: true,
    scratchCwd: 'C:\\Users\\alice\\.dsh\\scratch',
    hostPathHint: 'C:\\Users\\alice\\repo',
  };

  const list = rewriteValueToVirtual('session/list', {
    items: [{ sessionId: `peer~${PEER_MCH}~s1`, updatedAt: 1000, ...provenance }],
  }, 'hub_1', router, 'connected');
  const s = list.items[0];
  assert.equal(s.sessionId, `cloud:hub_1:peer~${PEER_MCH}~s1`);
  assert.equal(s.shareSource, 'live-peer');
  assert.equal(s.originMachineId, PEER_MCH);
  assert.equal(s.originDeviceId, 'dev_office_pc');
  assert.equal(s.originHostName, 'Office-PC');
  assert.equal(s.originPlatform, 'win32');
  assert.equal(s.isScratch, true);
  assert.equal(s.scratchCwd, 'C:\\Users\\alice\\.dsh\\scratch');

  const wsFrame = rewriteValueToVirtual('workspace/follow', {
    type: 'upsert',
    workspace: {
      workspaceId: `peer~${PEER_MCH}~w1`,
      path: 'C:\\Users\\alice\\repo',
      title: 'repo',
      sessionIds: [`peer~${PEER_MCH}~s1`],
      ...provenance,
    },
  }, 'hub_1', router, 'connected');
  assert.equal(wsFrame.workspace.workspaceId, `cloud:hub_1:peer~${PEER_MCH}~w1`);
  assert.equal(wsFrame.workspace.originHostName, 'Office-PC');
  assert.equal(wsFrame.workspace.originPlatform, 'win32');
  assert.equal(wsFrame.workspace.hostPathHint, 'C:\\Users\\alice\\repo');
});

test('dual-space default create target uses explicit activeSpaceId and routes live-peer workspace session/create to Hub backend', async () => {
  const localCalls = [];
  const hubCalls = [];
  const teamCalls = [];

  const local = {
    isAvailable: () => true,
    rpc: {
      async call(_ch, endpoint, payload) {
        localCalls.push({ endpoint, payload });
        return { ok: true, value: { sessionId: 'loc-1' } };
      },
      open() { return new AsyncQueue().iterate(new AbortController().signal); },
    },
  };
  const hub = {
    spaceId: 'hub_personal',
    isAvailable: () => true,
    rpc: {
      async call(_ch, endpoint, payload) {
        hubCalls.push({ endpoint, payload });
        if (endpoint === 'session/create') return { ok: true, value: { sessionId: `peer~${PEER_MCH}~created-1`, shareSource: 'live-peer', originMachineId: PEER_MCH } };
        return { ok: true, value: { ok: true } };
      },
      open() { return new AsyncQueue().iterate(new AbortController().signal); },
    },
  };
  const team = {
    spaceId: 'team_alpha',
    isAvailable: () => true,
    rpc: {
      async call(_ch, endpoint, payload) {
        teamCalls.push({ endpoint, payload });
        if (endpoint === 'session/create') return { ok: true, value: { sessionId: 'team-created-1' } };
        return { ok: true, value: { ok: true } };
      },
      open() { return new AsyncQueue().iterate(new AbortController().signal); },
    },
  };

  // Mount Hub first, Team second, with activeSpaceId pointing to Team!
  const transport = createDualBackendTransport({
    local,
    clouds: [hub, team],
    activeSpaceId: 'team_alpha',
    targetResolver: ({ inferredTarget }) => {
      if (inferredTarget.backend === 'cloud') {
        return { backend: 'cloud', spaceId: inferredTarget.spaceId, mode: inferredTarget.shareSource === 'live-peer' ? 'live-peer' : 'sandbox' };
      }
      return 'cloud';
    },
  });

  try {
    // 1) Plain cloud session/create must use explicit activeSpaceId ('team_alpha'), NOT first Map key ('hub_personal')!
    const teamCreate = await transport.rpc.call('/api', 'session/create', { args: {} });
    assert.equal(teamCreate.ok, true);
    assert.equal(teamCreate.value.sessionId, 'cloud:team_alpha:team-created-1');
    assert.equal(teamCalls.length, 1);
    assert.equal(hubCalls.length, 0);

    // 2) session/create targeting an online live-peer workspace routes explicitly to Hub backend!
    const peerWsId = `cloud:hub_personal:peer~${PEER_MCH}~ws_1`;
    const peerCreate = await transport.rpc.call('/api', 'session/create', {
      args: { request: { workspaceId: peerWsId } },
    });
    assert.equal(peerCreate.ok, true);
    assert.equal(peerCreate.value.sessionId, `cloud:hub_personal:peer~${PEER_MCH}~created-1`);
    assert.equal(peerCreate.value.shareSource, 'live-peer');
    assert.equal(hubCalls.length, 1);
    assert.equal(hubCalls[0].payload.args.request.workspaceId, `peer~${PEER_MCH}~ws_1`);

    // 3) Switching activeSpaceId dynamically updates default target without rebuilding backends
    transport.$mux.setActiveSpaceId('hub_personal');
    const hubCreate = await transport.rpc.call('/api', 'session/create', { args: {} });
    assert.equal(hubCreate.ok, true);
    assert.equal(hubCalls.length, 2);

    // 4) live-peer session/delete & workspace/delete are rejected cleanly with LIVE_PEER_DELETE_SOURCE_ONLY
    const delSession = await transport.rpc.call('/api', 'session/delete', {
      args: { sessionId: `cloud:hub_personal:peer~${PEER_MCH}~s1` },
    });
    assert.equal(delSession.ok, false);
    assert.equal(delSession.error.code, LIVE_PEER_DELETE_SOURCE_ONLY);

    const delWorkspace = await transport.rpc.call('/api', 'workspace/delete', {
      args: { workspaceId: peerWsId },
    });
    assert.equal(delWorkspace.ok, false);
    assert.equal(delWorkspace.error.code, LIVE_PEER_DELETE_SOURCE_ONLY);

    // 5) Non-peer cloud-sandbox delete still succeeds normally
    const delSandbox = await transport.rpc.call('/api', 'session/delete', {
      args: { sessionId: 'cloud:team_alpha:sandbox-s1' },
    });
    assert.equal(delSandbox.ok, true);
    assert.equal(teamCalls.length, 2);
  } finally {
    transport.$mux.dispose();
  }
});

test('6-surface self-echo suppression hides live-peer self items, preserves promoted cloud-sandbox & remote peer items, and merges remoteScratchCwds', async () => {
  const localWs = createStreamController();
  const hubWs = createStreamController();
  const localCtrl = createStreamController();
  const hubCtrl = createStreamController();
  const localStatus = createStreamController();
  const hubStatus = createStreamController();
  const localEvents = createStreamController();
  const hubEvents = createStreamController();

  const selfPeerSid = `peer~${SELF_MCH}~s_self`;
  const otherPeerSid = `peer~${PEER_MCH}~s_peer`;
  const promotedSbxSid = 'sbx_promoted_from_self';
  const bareOriginSid = 'sbx_bare_origin_self';

  const selfPeerWid = `peer~${SELF_MCH}~w_self`;
  const otherPeerWid = `peer~${PEER_MCH}~w_peer`;
  const promotedSbxWid = 'sbx_ws_promoted';

  const local = {
    isAvailable: () => true,
    rpc: {
      async call(_ch, endpoint) {
        if (endpoint === 'session/list') {
          return { ok: true, value: { items: [{ sessionId: 'loc-1', updatedAt: 100, title: 'Local 1' }] } };
        }
        if (endpoint === 'session/search') {
          return { ok: true, value: { items: [{ sessionId: 'loc-1', snippet: 'local' }], hasMore: false } };
        }
        return { ok: true, value: {} };
      },
      open(_ch, endpoint) {
        if (endpoint === 'workspace/follow') return localWs.iterable();
        if (endpoint === 'session/control') return localCtrl.iterable();
        if (endpoint === 'sessionStatus/follow') return localStatus.iterable();
        if (endpoint === '$events') return localEvents.iterable();
        return createStreamController().iterable();
      },
    },
  };

  const hub = {
    spaceId: 'hub_1',
    isAvailable: () => true,
    rpc: {
      async call(_ch, endpoint) {
        if (endpoint === 'session/list') {
          return {
            ok: true,
            value: {
              items: [
                { sessionId: selfPeerSid, updatedAt: 500, shareSource: 'live-peer', originMachineId: SELF_MCH, originHostName: 'This Mac' },
                { sessionId: otherPeerSid, updatedAt: 400, shareSource: 'live-peer', originMachineId: PEER_MCH, originHostName: 'Office PC', isScratch: true, scratchCwd: 'C:\\Users\\alice\\.dsh\\scratch' },
                { sessionId: promotedSbxSid, updatedAt: 300, shareSource: 'cloud-sandbox', originMachineId: SELF_MCH },
                { sessionId: bareOriginSid, updatedAt: 200, originMachineId: SELF_MCH },
              ],
            },
          };
        }
        if (endpoint === 'session/search') {
          return {
            ok: true,
            value: {
              items: [
                { sessionId: selfPeerSid, snippet: 'echo', shareSource: 'live-peer', originMachineId: SELF_MCH },
                { sessionId: otherPeerSid, snippet: 'peer hit', shareSource: 'live-peer', originMachineId: PEER_MCH },
                { sessionId: promotedSbxSid, snippet: 'promoted hit', shareSource: 'cloud-sandbox', originMachineId: SELF_MCH },
                { sessionId: bareOriginSid, snippet: 'bare hit', originMachineId: SELF_MCH },
              ],
              hasMore: false,
            },
          };
        }
        return { ok: true, value: {} };
      },
      open(_ch, endpoint) {
        if (endpoint === 'workspace/follow') return hubWs.iterable();
        if (endpoint === 'session/control') return hubCtrl.iterable();
        if (endpoint === 'sessionStatus/follow') return hubStatus.iterable();
        if (endpoint === '$events') return hubEvents.iterable();
        return createStreamController().iterable();
      },
    },
  };

  const transport = createDualBackendTransport({
    local,
    cloud: hub,
    getSelfMachineId: () => SELF_MCH,
  });

  const ac = new AbortController();
  try {
    // Surface 2: session/list
    const listRes = await transport.rpc.call('/api', 'session/list', { args: {} });
    assert.equal(listRes.ok, true);
    assert.deepEqual(
      listRes.value.items.map((i) => i.sessionId),
      [
        `cloud:hub_1:${otherPeerSid}`,
        `cloud:hub_1:${promotedSbxSid}`,
        `cloud:hub_1:${bareOriginSid}`,
        'loc-1',
      ],
    );

    // Surface 3: session/search
    const searchRes = await transport.rpc.call('/api', 'session/search', { args: { query: 'hit' } });
    assert.equal(searchRes.ok, true);
    assert.deepEqual(
      searchRes.value.items.map((i) => i.sessionId),
      [
        'loc-1',
        `cloud:hub_1:${otherPeerSid}`,
        `cloud:hub_1:${promotedSbxSid}`,
        `cloud:hub_1:${bareOriginSid}`,
      ],
    );

    // Surface 1: workspace/follow (initial merge + live upsert + remoteScratchCwds)
    const wsIter = transport.rpc.open('/api', 'workspace/follow', { args: {} }, ac.signal)[Symbol.asyncIterator]();
    localWs.push({
      type: 'baseline',
      value: {
        items: [{ workspaceId: 'loc-w1', path: '/Users/me/app', title: 'app', sessionIds: ['loc-1'] }],
        archivedSessionIds: [],
        pinnedSessionIds: [],
        scratchCwd: '/Users/me/.dsh/scratch',
      },
    });
    const wsBase = await readNext(wsIter);
    assert.equal(wsBase.value.type, 'baseline');
    assert.equal(wsBase.value.value.scratchCwd, '/Users/me/.dsh/scratch');

    hubWs.push({
      type: 'baseline',
      value: {
        items: [
          { workspaceId: selfPeerWid, path: '/Users/me/app', title: 'app', sessionIds: [selfPeerSid], shareSource: 'live-peer', originMachineId: SELF_MCH },
          { workspaceId: otherPeerWid, path: 'C:\\Users\\alice\\app', title: 'app', sessionIds: [otherPeerSid], shareSource: 'live-peer', originMachineId: PEER_MCH, originHostName: 'Office PC', originPlatform: 'win32' },
          { workspaceId: promotedSbxWid, path: '/workspace/promoted', title: 'promoted', sessionIds: [promotedSbxSid], shareSource: 'cloud-sandbox', originMachineId: SELF_MCH },
        ],
        archivedSessionIds: [selfPeerSid, otherPeerSid],
        pinnedSessionIds: [selfPeerSid, promotedSbxSid],
        scratchCwd: '/workspace/.dsh/scratch',
        remoteScratchCwds: [
          'C:\\Users\\alice\\.dsh\\scratch',
          { scratchCwd: '/Users/me/.dsh/self-scratch', shareSource: 'live-peer', originMachineId: SELF_MCH },
        ],
      },
    });
    const wsMerged = await readNext(wsIter);
    assert.equal(wsMerged.value.type, 'replace');
    assert.deepEqual(
      wsMerged.value.value.items.map((w) => w.workspaceId),
      ['loc-w1', `cloud:hub_1:${otherPeerWid}`, `cloud:hub_1:${promotedSbxWid}`],
    );
    assert.deepEqual(wsMerged.value.value.archivedSessionIds, [`cloud:hub_1:${otherPeerSid}`]);
    assert.deepEqual(wsMerged.value.value.pinnedSessionIds, [`cloud:hub_1:${promotedSbxSid}`]);
    assert.equal(wsMerged.value.value.scratchCwd, '/Users/me/.dsh/scratch');
    assert.deepEqual(wsMerged.value.value.remoteScratchCwds, [
      '/workspace/.dsh/scratch',
      'C:\\Users\\alice\\.dsh\\scratch',
    ]);

    // Live upsert of self live-peer workspace must be suppressed, while peer upsert passes through
    hubWs.push({
      type: 'upsert',
      workspace: { workspaceId: `peer~${SELF_MCH}~w_new_self`, path: '/Users/me/new', title: 'new', sessionIds: [], shareSource: 'live-peer', originMachineId: SELF_MCH },
    });
    hubWs.push({
      type: 'upsert',
      workspace: { workspaceId: `peer~${PEER_MCH}~w_new_peer`, path: 'C:\\Users\\alice\\new', title: 'new', sessionIds: [], shareSource: 'live-peer', originMachineId: PEER_MCH },
    });
    const wsUpsert = await readNext(wsIter);
    assert.equal(wsUpsert.value.type, 'upsert');
    assert.equal(wsUpsert.value.workspace.workspaceId, `cloud:hub_1:peer~${PEER_MCH}~w_new_peer`);

    // Surface 4: session/control (baseline + live projection)
    const ctrlIter = transport.rpc.open('/api', 'session/control', { args: {} }, ac.signal)[Symbol.asyncIterator]();
    localCtrl.push({ type: 'baseline', value: { projections: { 'loc-1': { asOfSeq: 1, values: { title: 'Local' } } } } });
    const ctrlBase = await readNext(ctrlIter);
    assert.equal(ctrlBase.value.type, 'baseline');

    hubCtrl.push({
      type: 'baseline',
      value: {
        projections: {
          [selfPeerSid]: { asOfSeq: 1, shareSource: 'live-peer', originMachineId: SELF_MCH, values: { title: 'Self Echo' } },
          [otherPeerSid]: { asOfSeq: 2, shareSource: 'live-peer', originMachineId: PEER_MCH, values: { title: 'Peer Live' } },
          [promotedSbxSid]: { asOfSeq: 3, shareSource: 'cloud-sandbox', originMachineId: SELF_MCH, values: { title: 'Promoted' } },
        },
      },
    });
    const ctrlP1 = await readNext(ctrlIter);
    const ctrlP2 = await readNext(ctrlIter);
    assert.deepEqual(
      [ctrlP1.value.sessionId, ctrlP2.value.sessionId],
      [`cloud:hub_1:${otherPeerSid}`, `cloud:hub_1:${promotedSbxSid}`],
    );

    // Live projection for self echo must be suppressed
    hubCtrl.push({ type: 'projection', sessionId: selfPeerSid, seq: 4, shareSource: 'live-peer', originMachineId: SELF_MCH, changes: [{ key: 'title', val: 'Nope' }] });
    hubCtrl.push({ type: 'projection', sessionId: otherPeerSid, seq: 5, shareSource: 'live-peer', originMachineId: PEER_MCH, changes: [{ key: 'title', val: 'Updated Peer' }] });
    const ctrlLive = await readNext(ctrlIter);
    assert.equal(ctrlLive.value.sessionId, `cloud:hub_1:${otherPeerSid}`);

    // Surface 5: sessionStatus/follow (baseline + changed)
    const statusIter = transport.rpc.open('/api', 'sessionStatus/follow', { args: {} }, ac.signal)[Symbol.asyncIterator]();
    localStatus.push({ type: 'baseline', items: [{ sessionId: 'loc-1', running: false }] });
    await readNext(statusIter);
    hubStatus.push({
      type: 'baseline',
      items: [
        { sessionId: selfPeerSid, running: true, shareSource: 'live-peer', originMachineId: SELF_MCH },
        { sessionId: otherPeerSid, running: true, shareSource: 'live-peer', originMachineId: PEER_MCH },
        { sessionId: promotedSbxSid, running: false, shareSource: 'cloud-sandbox', originMachineId: SELF_MCH },
      ],
    });
    const st1 = await readNext(statusIter);
    const st2 = await readNext(statusIter);
    assert.deepEqual(
      [st1.value.state.sessionId, st2.value.state.sessionId],
      [`cloud:hub_1:${otherPeerSid}`, `cloud:hub_1:${promotedSbxSid}`],
    );
    hubStatus.push({ type: 'changed', state: { sessionId: selfPeerSid, running: false, shareSource: 'live-peer', originMachineId: SELF_MCH } });
    hubStatus.push({ type: 'changed', state: { sessionId: otherPeerSid, running: false, shareSource: 'live-peer', originMachineId: PEER_MCH } });
    const st3 = await readNext(statusIter);
    assert.equal(st3.value.state.sessionId, `cloud:hub_1:${otherPeerSid}`);

    // Surface 6: $events (api-session/added + status + waterfall)
    const evIter = transport.rpc.open('/api', '$events', { args: {} }, ac.signal)[Symbol.asyncIterator]();
    localEvents.push({ type: 'ready', clientId: 'loc-client' });
    await readNext(evIter);
    hubEvents.push({ type: 'ready', clientId: 'hub-client' });
    hubEvents.push({
      type: 'emit',
      event: 'api-session/added',
      args: [{ sessionId: selfPeerSid, shareSource: 'live-peer', originMachineId: SELF_MCH }],
    });
    hubEvents.push({
      type: 'emit',
      event: 'api-session/status',
      args: [selfPeerSid, true],
    });
    hubEvents.push({
      type: 'waterfall',
      eventId: 'evt-self-1',
      agentId: selfPeerSid,
      event: 'approval/request',
    });
    hubEvents.push({
      type: 'emit',
      event: 'api-session/added',
      args: [{ sessionId: otherPeerSid, shareSource: 'live-peer', originMachineId: PEER_MCH, originHostName: 'Office PC' }],
    });
    hubEvents.push({
      type: 'emit',
      event: 'api-session/added',
      args: [{ sessionId: promotedSbxSid, shareSource: 'cloud-sandbox', originMachineId: SELF_MCH }],
    });
    const ev1 = await readNext(evIter);
    const ev2 = await readNext(evIter);
    assert.equal(ev1.value.event, 'api-session/added');
    assert.equal(ev1.value.args[0].sessionId, `cloud:hub_1:${otherPeerSid}`);
    assert.equal(ev1.value.args[0].originHostName, 'Office PC');
    assert.equal(ev2.value.event, 'api-session/added');
    assert.equal(ev2.value.args[0].sessionId, `cloud:hub_1:${promotedSbxSid}`);
  } finally {
    ac.abort();
    transport.$mux.dispose();
  }
});

test('BUG-D2: actively followed peer/offline managed Bot sessions receive api-session/added recovery while unopened bots & staging stay hidden', async () => {
  const localEvents = createStreamController();
  const hubEvents = createStreamController();
  const botSid = `peer~${PEER_MCH}~sess_win_bot_1`;
  const unopenedBotSid = `peer~${PEER_MCH}~sess_win_bot_unopened`;
  const stagingBotSid = `peer~${PEER_MCH}~sess_win_bot_staging`;
  const virtualBotSid = `cloud:hub_1:${botSid}`;
  const offlineErr = Object.assign(new Error('Device Windows-Workstation is offline'), { code: 'peer/offline' });

  const localBackend = {
    rpc: {
      async call() { return { ok: true, value: { items: [] } }; },
      open(_ch, ep) {
        if (ep === '$events') return localEvents.iterable();
        return createStreamController().iterable();
      },
    },
  };
  const hubBackend = {
    spaceId: 'hub_1',
    rpc: {
      async call(_ch, ep) {
        if (ep === 'session/list') {
          return {
            ok: true,
            value: {
              items: [
                { sessionId: botSid, presentation: { owner: 'dsh-bots:home', title: 'Windows 运维鲸' }, shareSource: 'live-peer', originMachineId: PEER_MCH },
                { sessionId: unopenedBotSid, presentation: { owner: 'dsh-bots:home', title: 'Unopened Bot' }, shareSource: 'live-peer', originMachineId: PEER_MCH },
              ],
            },
          };
        }
        return { ok: true, value: {} };
      },
      open(_ch, ep, payload) {
        if (ep === '$events') return hubEvents.iterable();
        if (ep === 'session/follow' && payload?.args?.sessionId === botSid) {
          return (async function* failingFollow() {
            throw offlineErr;
          })();
        }
        return createStreamController().iterable();
      },
    },
  };

  const transport = createDualBackendTransport({
    local: localBackend,
    clouds: [hubBackend],
    selfMachineId: SELF_MCH,
  });
  const ac = new AbortController();
  try {
    // Ordinary session/list still hides ALL managed Bot sessions (7-surface zero-leak invariant)
    const ordinaryList = await transport.rpc.call('/api', 'session/list', { args: {} });
    assert.deepEqual(ordinaryList.value.items, []);

    const evIter = transport.rpc.open('/api', '$events', { args: {} }, ac.signal)[Symbol.asyncIterator]();
    localEvents.push({ type: 'ready', clientId: 'loc-client' });
    await readNext(evIter);
    hubEvents.push({ type: 'ready', clientId: 'hub-client' });

    // Open & follow the active Bot session; stream fails with peer/offline AND caller aborts signal (mirroring Session.failEventStream -> events.dispose())
    const followAc = new AbortController();
    const followIter = transport.rpc.open('/api', 'session/follow', { args: { sessionId: virtualBotSid } }, followAc.signal)[Symbol.asyncIterator]();
    await assert.rejects(() => followIter.next(), /offline/);
    followAc.abort();

    // Peer reconnects: Hub emits api-session/added for unopened bot, staging bot, and active peer/offline bot
    hubEvents.push({
      type: 'emit',
      event: 'api-session/added',
      args: [{ sessionId: unopenedBotSid, presentation: { owner: 'dsh-bots:home', title: 'Unopened Bot' }, shareSource: 'live-peer', originMachineId: PEER_MCH }],
    });
    hubEvents.push({
      type: 'emit',
      event: 'api-session/added',
      args: [{ sessionId: stagingBotSid, visibilityState: 'staging', presentation: { owner: 'dsh-bots:home', title: 'Staging' }, shareSource: 'live-peer', originMachineId: PEER_MCH }],
    });
    hubEvents.push({
      type: 'emit',
      event: 'api-session/added',
      args: [{ sessionId: botSid, presentation: { owner: 'dsh-bots:home', title: 'Windows 运维鲸' }, shareSource: 'live-peer', originMachineId: PEER_MCH }],
    });

    const recovered = await readNext(evIter);
    assert.equal(recovered.value.event, 'api-session/added');
    assert.equal(recovered.value.args[0].sessionId, virtualBotSid);
    assert.equal(recovered.value.args[0].presentation.owner, 'dsh-bots:home');
  } finally {
    ac.abort();
    transport.$mux.dispose();
  }
});

test('BUG-15: wire-rewriter rewrites summary.workspaceId with cloud prefix without double-prefixing', () => {
  const router = createIdRouter();
  const rawWsId = `peer~${PEER_MCH}~ws_1`;
  const alreadyPrefixed = `cloud:hub_1:${rawWsId}`;

  const list = rewriteValueToVirtual('session/list', {
    items: [
      { sessionId: `peer~${PEER_MCH}~s1`, workspaceId: rawWsId, updatedAt: 1000 },
      { sessionId: alreadyPrefixed, workspaceId: alreadyPrefixed, updatedAt: 900 },
      { sessionId: 'plain-s2', workspaceId: '', updatedAt: 800 },
    ],
  }, 'hub_1', router, 'connected');

  assert.equal(list.items[0].workspaceId, `cloud:hub_1:${rawWsId}`);
  assert.equal(list.items[1].workspaceId, alreadyPrefixed);
  assert.equal(list.items[2].workspaceId, '');

  const search = rewriteValueToVirtual('session/search', {
    items: [
      { sessionId: 's3', workspaceId: 'ws_cloud_3', snippet: 'hi' },
      { sessionId: 'cloud:hub_1:s4', workspaceId: 'cloud:hub_1:ws_cloud_4', snippet: 'yo' },
    ],
    hasMore: false,
  }, 'hub_1', router, 'connected');
  assert.equal(search.items[0].workspaceId, 'cloud:hub_1:ws_cloud_3');
  assert.equal(search.items[1].workspaceId, 'cloud:hub_1:ws_cloud_4');
});

test('BUG-04 & BUG-08: 2500ms default fast timeout, initial-connect catch-up (after local ready), and late-peer workspace catch-up', async () => {
  const localEvents = createStreamController();
  const hubEvents = createStreamController();
  const localWs = createStreamController();
  const hubWs = createStreamController();

  let cloudListCalls = 0;
  let cloudListDelayMs = 450;
  /** @type {Array<Record<string, unknown>>} */
  let cloudSessions = [];

  const localBackend = {
    isAvailable: () => true,
    rpc: {
      async call(_ch, ep) {
        if (ep === 'session/list') return { ok: true, value: { items: [{ sessionId: 'loc-1', updatedAt: 100 }] } };
        return { ok: true, value: {} };
      },
      open(_ch, ep) {
        if (ep === '$events') return localEvents.iterable();
        if (ep === 'workspace/follow') return localWs.iterable();
        return createStreamController().iterable();
      },
    },
  };

  const hubBackend = {
    spaceId: 'hub_1',
    isAvailable: () => true,
    rpc: {
      async call(_ch, ep) {
        if (ep === 'session/list') {
          cloudListCalls += 1;
          if (cloudListDelayMs > 0) await new Promise((r) => setTimeout(r, cloudListDelayMs));
          return { ok: true, value: { items: cloudSessions } };
        }
        return { ok: true, value: {} };
      },
      open(_ch, ep) {
        if (ep === '$events') return hubEvents.iterable();
        if (ep === 'workspace/follow') return hubWs.iterable();
        return createStreamController().iterable();
      },
    },
  };

  // No explicit cloudListTimeoutMs -> exercises default cloudListFastTimeoutMs = 2500ms (was 350ms!).
  const transport = createDualBackendTransport({ local: localBackend, cloud: hubBackend, selfMachineId: SELF_MCH });
  const ac = new AbortController();
  try {
    // 1) A 450ms cross-internet session/list succeeds within default 2500ms budget (previously timed out at 350ms!).
    cloudSessions = [{ sessionId: `peer~${PEER_MCH}~s_slow`, workspaceId: `peer~${PEER_MCH}~w1`, updatedAt: 500, shareSource: 'live-peer', originMachineId: PEER_MCH }];
    const slowRes = await transport.rpc.call('/api', 'session/list', { args: {} });
    assert.equal(slowRes.ok, true);
    assert.ok(slowRes.value.items.some((i) => i.sessionId === `cloud:hub_1:peer~${PEER_MCH}~s_slow`));
    assert.equal(
      slowRes.value.items.find((i) => i.sessionId === `cloud:hub_1:peer~${PEER_MCH}~s_slow`).workspaceId,
      `cloud:hub_1:peer~${PEER_MCH}~w1`,
    );

    // 2) Cold-start initial connect triggers catch-up & buffers synthetic frames until AFTER local ready!
    const transportCold = createDualBackendTransport({ local: localBackend, cloud: hubBackend, selfMachineId: SELF_MCH });
    cloudListDelayMs = 0;
    cloudSessions = [{ sessionId: `peer~${PEER_MCH}~s_cold`, workspaceId: `peer~${PEER_MCH}~w_cold`, updatedAt: 600, shareSource: 'live-peer', originMachineId: PEER_MCH }];
    const coldAc = new AbortController();
    const evIter = transportCold.rpc.open('/api', '$events', { args: {} }, coldAc.signal)[Symbol.asyncIterator]();
    const wsIter = transportCold.rpc.open('/api', 'workspace/follow', { args: {} }, coldAc.signal)[Symbol.asyncIterator]();
    try {
      await new Promise((r) => setTimeout(r, 10));
      // Cloud $events emits ready BEFORE local $events emits ready.
      hubEvents.push({ type: 'ready', clientId: 'hub-cold-1' });
      await new Promise((r) => setTimeout(r, 25));
      localEvents.push({ type: 'ready', clientId: 'loc-cold-1' });

      const first = await readNext(evIter);
      assert.equal(first.value.type, 'ready', 'virtual $events MUST emit local ready before synthetic catch-up');
      const second = await readNext(evIter);
      assert.equal(second.value.type, 'emit');
      assert.equal(second.value.event, 'api-session/added');
      assert.equal(second.value.args[0].sessionId, `cloud:hub_1:peer~${PEER_MCH}~s_cold`);

      // 3) Late-arriving peer workspace via workspace/follow upsert triggers missing-session catch-up!
      localWs.push({ type: 'baseline', value: { items: [], archivedSessionIds: [], pinnedSessionIds: [], scratchCwd: '' } });
      await readNext(wsIter);
      cloudSessions = [
        ...cloudSessions,
        { sessionId: `peer~${PEER_MCH}~s_late`, workspaceId: `peer~${PEER_MCH}~w_late`, updatedAt: 700, shareSource: 'live-peer', originMachineId: PEER_MCH },
      ];
      const callsBeforeLate = cloudListCalls;
      hubWs.push({
        type: 'upsert',
        workspace: {
          workspaceId: `peer~${PEER_MCH}~w_late`,
          title: 'Late Peer Repo',
          path: '/Users/peer/late',
          sessionIds: [`peer~${PEER_MCH}~s_late`],
          gitRemoteKey: 'github.com/acme/late',
          createdAt: '2026-01-01T00:00:00.000Z',
          updatedAt: '2026-01-02T00:00:00.000Z',
          shareSource: 'live-peer',
          originMachineId: PEER_MCH,
          originHostName: 'Mac-Mini',
          originPlatform: 'darwin',
        },
      });
      const lateWsFrame = await readNext(wsIter);
      assert.equal(lateWsFrame.value.type, 'upsert');
      assert.equal(lateWsFrame.value.workspace.gitRemoteKey, 'github.com/acme/late');
      assert.equal(lateWsFrame.value.workspace.createdAt, '2026-01-01T00:00:00.000Z');
      assert.equal(lateWsFrame.value.workspace.originHostName, 'Mac-Mini');

      // Synthetic api-session/added arrives for the late peer session!
      const caughtUp = [];
      for (let i = 0; i < 2; i += 1) caughtUp.push((await readNext(evIter)).value);
      assert.ok(cloudListCalls > callsBeforeLate);
      assert.ok(caughtUp.some((f) => f.event === 'api-session/added' && f.args[0].sessionId === `cloud:hub_1:peer~${PEER_MCH}~s_late`));
    } finally {
      coldAc.abort();
      transportCold.$mux.dispose();
    }
  } finally {
    ac.abort();
    transport.$mux.dispose();
  }
});

test('BUG-06 & Scheme A: workspace/follow exposes cloudSyncPending metadata, enriches local gitRemoteKey, and preserves peer fields + BUG-14 status map', async () => {
  const localWs = createStreamController();
  const hubWs = createStreamController();
  const localStatus = createStreamController();
  const hubStatus = createStreamController();
  const localBackend = {
    isAvailable: () => true,
    rpc: {
      async call() { return { ok: true, value: { items: [] } }; },
      open(_ch, ep) {
        if (ep === 'workspace/follow') return localWs.iterable();
        if (ep === 'sessionStatus/follow') return localStatus.iterable();
        return createStreamController().iterable();
      },
    },
  };
  const hubBackend = {
    spaceId: 'hub_1',
    isAvailable: () => true,
    rpc: {
      async call() { return { ok: true, value: { items: [] } }; },
      open(_ch, ep) {
        if (ep === 'workspace/follow') return hubWs.iterable();
        if (ep === 'sessionStatus/follow') return hubStatus.iterable();
        return createStreamController().iterable();
      },
    },
  };

  /** @type {string[][]} */
  const resolvedBatches = [];
  const transport = createDualBackendTransport({
    local: localBackend,
    cloud: hubBackend,
    selfMachineId: SELF_MCH,
    resolveWorkspaceGitRemotes: async (paths) => {
      resolvedBatches.push(paths);
      return { ok: true, remotes: { 'C:\\AI\\Wisle': 'github.com/acme/wisle' } };
    },
  });

  const ac = new AbortController();
  try {
    const wsIter = transport.rpc.open('/api', 'workspace/follow', { args: {} }, ac.signal)[Symbol.asyncIterator]();
    // Local emits baseline BEFORE cloud responds -> cloudSyncPending MUST be true!
    localWs.push({
      type: 'baseline',
      value: {
        items: [{ workspaceId: 'loc-wisle', path: 'C:\\AI\\Wisle', title: 'Wisle', sessionIds: [], createdAt: '2026-01-01T00:00:00.000Z', updatedAt: '2026-01-01T00:00:00.000Z' }],
        archivedSessionIds: [],
        pinnedSessionIds: [],
        scratchCwd: 'C:\\scratch',
      },
    });
    const f1 = await readNext(wsIter);
    assert.equal(f1.value.type, 'baseline');
    assert.equal(f1.value.value.cloudSyncPending, true);
    assert.deepEqual(f1.value.value.pendingCloudSpaceIds, ['hub_1']);
    assert.equal(transport.$mux.getCloudWorkspaceReadiness().pending, true);

    // Async local gitRemoteKey enrichment lands via replace with canonical key!
    const fEnriched = await readNext(wsIter);
    assert.equal(fEnriched.value.type, 'replace');
    assert.equal(fEnriched.value.value.items[0].gitRemoteKey, 'github.com/acme/wisle');
    assert.deepEqual(resolvedBatches, [['C:\\AI\\Wisle']]);

    // Cloud baseline lands -> cloudSyncPending flips to false & peer metadata is preserved!
    hubWs.push({
      type: 'baseline',
      value: {
        items: [{
          workspaceId: `peer~${PEER_MCH}~mac-wisle`,
          path: '/Users/dev/Wisle',
          title: 'Wisle',
          sessionIds: [],
          gitRemoteKey: 'github.com/acme/wisle',
          createdAt: '2026-01-02T00:00:00.000Z',
          updatedAt: '2026-01-03T00:00:00.000Z',
          shareSource: 'live-peer',
          originMachineId: PEER_MCH,
          originDeviceId: 'dev_mac_1',
          originHostName: 'Mac-Mini',
          originPlatform: 'darwin',
        }],
        archivedSessionIds: [],
        pinnedSessionIds: [],
        scratchCwd: '/Users/dev/.dsh/scratch',
      },
    });
    const fMerged = await readNext(wsIter);
    assert.equal(fMerged.value.type, 'replace');
    assert.equal(fMerged.value.value.cloudSyncPending, false);
    assert.equal(transport.$mux.getCloudWorkspaceReadiness().pending, false);
    const localItem = fMerged.value.value.items.find((w) => w.workspaceId === 'loc-wisle');
    const peerItem = fMerged.value.value.items.find((w) => w.workspaceId === `cloud:hub_1:peer~${PEER_MCH}~mac-wisle`);
    assert.equal(localItem.gitRemoteKey, 'github.com/acme/wisle');
    assert.equal(peerItem.gitRemoteKey, 'github.com/acme/wisle');
    assert.equal(peerItem.originDeviceId, 'dev_mac_1');
    assert.equal(peerItem.originHostName, 'Mac-Mini');
    assert.equal(peerItem.originPlatform, 'darwin');
    assert.equal(peerItem.createdAt, '2026-01-02T00:00:00.000Z');
    assert.equal(peerItem.updatedAt, '2026-01-03T00:00:00.000Z');

    // BUG-14 compatibility: sessionStatus/follow accepts `{ type: 'baseline', value: { statuses: { ... } } }`.
    const statusIter = transport.rpc.open('/api', 'sessionStatus/follow', { args: {} }, ac.signal)[Symbol.asyncIterator]();
    localStatus.push({ type: 'baseline', items: [{ sessionId: 'loc-1', unread: false }] });
    await readNext(statusIter);
    hubStatus.push({
      type: 'baseline',
      value: {
        statuses: {
          [`peer~${PEER_MCH}~s1`]: { unread: true, running: true, shareSource: 'live-peer', originMachineId: PEER_MCH },
        },
      },
    });
    const stFrame = await readNext(statusIter);
    assert.equal(stFrame.value.type, 'changed');
    assert.equal(stFrame.value.state.sessionId, `cloud:hub_1:peer~${PEER_MCH}~s1`);
    assert.equal(stFrame.value.state.unread, true);
  } finally {
    ac.abort();
    transport.$mux.dispose();
  }
});
