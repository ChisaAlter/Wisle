'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const EventEmitter = require('node:events');
const fs = require('node:fs');
const path = require('node:path');
const { withOwnedTempDir } = require('../../../shared/fs-safe');
const { createSharedLoopbackMux } = require('../../approval-monitor/shared-mux');
const { createDecisionCoordinator } = require('../../approval-monitor/decision-coordinator');
const { createDeliveryLedger } = require('../../approval-monitor/delivery-ledger');
const { createApprovalWireClient } = require('../../approval-monitor/wire');
const { createCloudShareExclusionsStore, EXCLUSIONS_FILENAME } = require('./cloud-share-exclusions');
const { createCloudShareBridge } = require('./cloud-share-bridge');
const { createCloudShareDispatchHandlers, isCloudShareRpcMethod } = require('./cloud-share-dispatch');
const {
  clearGitRemoteKeyCache,
  resolveGitRemoteKeyForDir,
  resolveWorkspaceGitRemotes,
} = require('./git-remote-key');
const { createWorkspaceAuthority } = require('../../workspace-authority');
const {
  MAX_CATALOG_BOTS,
  MAX_CATALOG_SESSIONS,
  MAX_CATALOG_SYNC_BYTES,
  MAX_CATALOG_WORKSPACES,
  buildBoundedCatalogSyncFrame,
  buildCatalogBotSummary,
  createCloudShareStreamMultiplexer,
  rebuildBotSessionsIndex,
} = require('./cloud-share-streams');
const { TUNNEL_FRAME_TYPES } = require('./tunnel-protocol');

class FakeLoopbackWs extends EventEmitter {
  static OPEN = 1;
  static CLOSED = 3;

  /** @param {string} url @param {Record<string, any>} [opts] */
  constructor(url, opts = {}) {
    super();
    this.url = url;
    this.opts = opts;
    this.readyState = 0;
    /** @type {any[]} */
    this.sent = [];
    /** @type {Array<{ id: string, endpoint: string, payload: any }>} */
    this.opens = [];
    this.closed = false;
  }

  openNow() {
    this.readyState = FakeLoopbackWs.OPEN;
    this.emit('open');
  }

  /** @param {string} raw */
  send(raw) {
    const msg = JSON.parse(raw);
    this.sent.push(msg);
    if (msg.type === 'open') {
      this.opens.push({ id: msg.streamId, endpoint: msg.endpoint, payload: msg.payload });
    }
  }

  /** @param {Record<string, any>} msg */
  receive(msg) {
    this.emit('message', JSON.stringify(msg));
  }

  close() {
    if (this.closed) return;
    this.closed = true;
    this.readyState = FakeLoopbackWs.CLOSED;
    this.emit('close', 1000, 'closed');
  }
}

/** @param {() => boolean} pred @param {number} [timeoutMs] */
async function waitUntil(pred, timeoutMs = 2000) {
  const deadline = Date.now() + timeoutMs;
  while (!pred()) {
    if (Date.now() > deadline) throw new Error('waitUntil timed out');
    await new Promise((r) => setTimeout(r, 10));
  }
}

function createFakePowerSaveBlocker() {
  let nextId = 10;
  /** @type {Set<number>} */
  const active = new Set();
  /** @type {Array<{ op: string, type?: string, id: number }>} */
  const log = [];
  return {
    active,
    log,
    start(/** @type {string} */ type) {
      const id = nextId++;
      active.add(id);
      log.push({ op: 'start', type, id });
      return id;
    },
    stop(/** @type {number} */ id) {
      active.delete(id);
      log.push({ op: 'stop', id });
    },
    isStarted: (/** @type {number} */ id) => active.has(id),
  };
}

test('cloud-share-bridge defaults OFF, isolates owner key across accounts, and gates powerSaveBlocker on enabled+online', async () => {
  await withOwnedTempDir('wisle-csb-owner-', async (tmpDir) => {
    let session = /** @type {{ serverOrigin: string, userId: string } | null} */ ({
      serverOrigin: 'https://cloud.example',
      userId: 'u_alice',
    });
    let hubConnected = false;
    const psb = createFakePowerSaveBlocker();
    /** @type {any[]} */
    const publishedConfigs = [];

    const bridge = createCloudShareBridge({
      userDataDir: tmpDir,
      getSession: () => session,
      getAccountHubSpaceId: () => 'sp_hub_alice',
      getDeviceId: () => 'dev_1',
      isHubTunnelConnected: () => hubConnected,
      publishHubCloudShare: (cfg) => { publishedConfigs.push(cfg); return true; },
      powerSaveBlocker: psb,
      sharedMux: createSharedLoopbackMux({ WebSocketImpl: FakeLoopbackWs }),
    });

    try {
      const init = bridge.getStatus();
      assert.match(init.machineId, /^mch_[0-9a-f]{32}$/);
      assert.equal(init.enabled, false);
      assert.equal(init.online, false);
      assert.equal(init.powerSaveBlockerActive, false);
      assert.equal(psb.active.size, 0);

      // Enable with preventSuspendWhenSharing while hub is offline: blocker stays OFF until hub connects.
      await bridge.setConfig({ enabled: true, preventSuspendWhenSharing: true });
      assert.equal(bridge.isEnabled(), true);
      assert.equal(psb.active.size, 0);
      assert.equal(publishedConfigs.at(-1)?.enabled, true);

      // Connect hub -> blocker starts with prevent-app-suspension.
      hubConnected = true;
      await bridge.handleHubConnected();
      assert.equal(bridge.isOnline(), true);
      assert.equal(psb.active.size, 1);
      assert.equal(psb.log.at(-1)?.type, 'prevent-app-suspension');

      // Disconnect hub -> blocker stops immediately.
      hubConnected = false;
      bridge.handleHubDisconnected('ws-closed');
      assert.equal(bridge.isOnline(), false);
      assert.equal(psb.active.size, 0);

      // Re-instantiate with SAME account -> persisted enabled survives; DIFFERENT account -> fails closed!
      const bridgeSame = createCloudShareBridge({
        userDataDir: tmpDir,
        getSession: () => ({ serverOrigin: 'https://cloud.example', userId: 'u_alice' }),
        getAccountHubSpaceId: () => 'sp_hub_alice',
        powerSaveBlocker: createFakePowerSaveBlocker(),
        sharedMux: createSharedLoopbackMux({ WebSocketImpl: FakeLoopbackWs }),
      });
      assert.equal(bridgeSame.machineId, init.machineId);
      assert.equal(bridgeSame.isEnabled(), true);
      bridgeSame.dispose();

      const bridgeOther = createCloudShareBridge({
        userDataDir: tmpDir,
        getSession: () => ({ serverOrigin: 'https://cloud.example', userId: 'u_bob' }),
        getAccountHubSpaceId: () => 'sp_hub_bob',
        powerSaveBlocker: createFakePowerSaveBlocker(),
        sharedMux: createSharedLoopbackMux({ WebSocketImpl: FakeLoopbackWs }),
      });
      assert.equal(bridgeOther.isEnabled(), false);
      bridgeOther.dispose();

      // Account switch on live bridge -> reconcileAccountSession disables and clears owner binding.
      session = { serverOrigin: 'https://cloud.example', userId: 'u_bob' };
      bridge.reconcileAccountSession();
      assert.equal(bridge.isEnabled(), false);
      assert.equal(publishedConfigs.at(-1)?.enabled, false);
    } finally {
      bridge.dispose();
    }
  });
});

test('cloud-share-bridge fails closed when exclusions file is corrupt and recovers only after explicit reset', async () => {
  await withOwnedTempDir('wisle-csb-corrupt-', async (tmpDir) => {
    fs.writeFileSync(path.join(tmpDir, EXCLUSIONS_FILENAME), '{corrupt-json', 'utf8');
    /** @type {any[]} */
    const published = [];
    const bridge = createCloudShareBridge({
      userDataDir: tmpDir,
      getSession: () => ({ serverOrigin: 'https://cloud.example', userId: 'u_alice' }),
      getAccountHubSpaceId: () => 'sp_hub',
      isHubTunnelConnected: () => true,
      publishHubCloudShare: (cfg) => { published.push(cfg); return true; },
      powerSaveBlocker: createFakePowerSaveBlocker(),
      sharedMux: createSharedLoopbackMux({ WebSocketImpl: FakeLoopbackWs }),
    });

    try {
      const st = bridge.getStatus();
      assert.equal(st.corrupt, true);
      assert.equal(st.status, 'halted');
      assert.equal(st.enabled, false);

      await assert.rejects(
        () => bridge.setConfig({ enabled: true }),
        { code: 'EXCLUSIONS_CORRUPT' },
      );

      await bridge.handleHubConnected();
      assert.equal(published.at(-1)?.enabled, false);

      const resetStatus = await bridge.setExclusion({ kind: 'reset' });
      assert.equal(resetStatus.corrupt, false);
      const enabledStatus = await bridge.setConfig({ enabled: true });
      assert.equal(enabledStatus.enabled, true);
    } finally {
      bridge.dispose();
    }
  });
});

test('buildBoundedCatalogSyncFrame enforces 512 KiB budget, deterministic 200/2000/200 caps, updatedAt sort, exclusions, and scratch metadata', async () => {
  await withOwnedTempDir('wisle-csb-catalog-', async (tmpDir) => {
    const store = createCloudShareExclusionsStore({ userDataDir: tmpDir });
    const excludedDir = path.join(tmpDir, 'secret-ws');
    fs.mkdirSync(excludedDir, { recursive: true });
    store.setWorkspaceExcluded({ workspaceId: 'ws_0', path: excludedDir, excluded: true });
    store.setBotExcluded('bot_0', true);
    store.setSessionExcluded('sess_parent_excluded', true);

    const workspaces = Array.from({ length: 220 }, (_, i) => ({
      workspaceId: `ws_${i}`,
      title: `Workspace ${i}`,
      path: i === 0 ? excludedDir : path.join(tmpDir, `pub_${i}`),
      sessionIds: [`sess_${i}`],
    }));

    const sessions = [
      { sessionId: 'sess_parent_excluded', workspaceId: 'ws_1', updatedAtMs: 9_999_999 },
      { sessionId: 'sess_child_of_excluded', parentSessionId: 'sess_parent_excluded', workspaceId: 'ws_1', updatedAtMs: 9_999_998 },
      { sessionId: 'sess_scratch', cwd: '/tmp/scratch-home', updatedAtMs: 9_999_997 },
      ...Array.from({ length: 2050 }, (_, i) => ({
        sessionId: `sess_${i}`,
        workspaceId: i === 0 ? 'ws_0' : 'ws_1',
        cwd: i === 0 ? excludedDir : path.join(tmpDir, 'pub_1'),
        updatedAtMs: 1000 + i,
      })),
    ];

    const bots = Array.from({ length: 220 }, (_, i) => ({
      id: `bot_${i}`,
      name: `Bot ${i}`,
      homePath: `/home/bot_${i}`,
    }));

    const frame = buildBoundedCatalogSyncFrame({
      machineId: 'mch_0123456789abcdef0123456789abcdef',
      deviceId: 'dev_1',
      hostName: 'mac-studio',
      platform: 'darwin',
      exclusionsStore: store,
      workspaces,
      sessions,
      bots,
      pinnedSessionIds: ['sess_2049', 'sess_parent_excluded'],
      scratchCwd: '/tmp/scratch-home',
    });

    assert.equal(frame.type, TUNNEL_FRAME_TYPES.SHARE_CATALOG_SYNC);
    assert.equal(frame.truncated, true);
    assert.ok(frame.workspaces.length <= MAX_CATALOG_WORKSPACES && frame.workspaces.length > 0);
    assert.ok(frame.sessions.length <= MAX_CATALOG_SESSIONS && frame.sessions.length > 0);
    assert.ok(frame.bots.length <= MAX_CATALOG_BOTS && frame.bots.length > 0);
    assert.ok(Buffer.byteLength(JSON.stringify(frame), 'utf8') <= MAX_CATALOG_SYNC_BYTES);

    // Deterministic 200 / 2000 / 200 item caps when byte budget does not bind first.
    const itemCapFrame = buildBoundedCatalogSyncFrame({
      machineId: 'mch_0123456789abcdef0123456789abcdef',
      deviceId: 'dev_1',
      hostName: 'mac-studio',
      platform: 'darwin',
      exclusionsStore: store,
      workspaces,
      sessions,
      bots,
      pinnedSessionIds: ['sess_2049', 'sess_parent_excluded'],
      scratchCwd: '/tmp/scratch-home',
      maxBytes: 4 * 1024 * 1024,
    });
    assert.equal(itemCapFrame.truncated, true);
    assert.equal(itemCapFrame.workspaces.length, MAX_CATALOG_WORKSPACES);
    assert.equal(itemCapFrame.sessions.length, MAX_CATALOG_SESSIONS);
    assert.equal(itemCapFrame.bots.length, MAX_CATALOG_BOTS);

    // Excluded workspace, bot, excluded session, and child of excluded session are completely stripped.
    assert.equal(frame.workspaces.some((/** @type {any} */ w) => w.workspaceId === 'ws_0'), false);
    assert.equal(frame.bots.some((/** @type {any} */ b) => b.id === 'bot_0'), false);
    assert.equal(frame.sessions.some((/** @type {any} */ s) => s.sessionId === 'sess_parent_excluded'), false);
    assert.equal(frame.sessions.some((/** @type {any} */ s) => s.sessionId === 'sess_child_of_excluded'), false);
    assert.equal(frame.sessions.some((/** @type {any} */ s) => s.sessionId === 'sess_0'), false);

    // Most recently updated sessions are kept first, scratch session carries isScratch + scratchCwd + provenance.
    const scratch = frame.sessions.find((/** @type {any} */ s) => s.sessionId === 'sess_scratch');
    assert.ok(scratch);
    assert.equal(scratch.isScratch, true);
    assert.equal(scratch.scratchCwd, '/tmp/scratch-home');
    assert.equal(scratch.shareSource, 'live-peer');
    assert.equal(scratch.originMachineId, 'mch_0123456789abcdef0123456789abcdef');
    assert.equal(frame.sessions[0].sessionId, 'sess_scratch');
    assert.equal(frame.sessions[1].sessionId, 'sess_2049');
    assert.deepEqual(frame.pinnedSessionIds, ['sess_2049']);

    // Tight byte cap trims deterministically and keeps valid byte length.
    const tinyFrame = buildBoundedCatalogSyncFrame({
      machineId: 'mch_0123456789abcdef0123456789abcdef',
      hostName: 'mac-studio',
      platform: 'darwin',
      exclusionsStore: store,
      workspaces: workspaces.slice(1, 20),
      sessions: sessions.slice(2, 60),
      bots: bots.slice(1, 20),
      maxBytes: 4096,
    });
    assert.equal(tinyFrame.truncated, true);
    assert.ok(Buffer.byteLength(JSON.stringify(tinyFrame), 'utf8') <= 4096);
  });
});

test('cloud-share-bridge coordinates loopback mux, /dsh-bots/events SSE, debounced delta, <100ms evict, streams, suspend, and remote approval', async () => {
  await withOwnedTempDir('wisle-csb-live-', async (tmpDir) => {
    const pubWsDir = path.join(tmpDir, 'pub-ws');
    const privWsDir = path.join(tmpDir, 'priv-ws');
    fs.mkdirSync(pubWsDir, { recursive: true });
    fs.mkdirSync(privWsDir, { recursive: true });

    /** @type {FakeLoopbackWs[]} */
    const loopbackSockets = [];
    const sharedMux = createSharedLoopbackMux({
      WebSocketImpl: class TrackingWs extends FakeLoopbackWs {
        /** @param {string} url @param {Record<string, any>} opts */
        constructor(url, opts) {
          super(url, opts);
          loopbackSockets.push(this);
        }
      },
      reconnectDelayMs: 50,
    });

    /** @type {Array<{ url: string, body: any }>} */
    const postedEventResults = [];
    /** @type {((chunk: string) => void) | null} */
    let pushSseChunk = null;
    /** @type {(() => void) | null} */
    let closeSseStream = null;
    let sseRequests = 0;

    /** @type {typeof fetch} */
    const fakeFetch = /** @type {any} */ (async (/** @type {string | URL} */ rawUrl, /** @type {any} */ init = {}) => {
      const url = String(rawUrl);
      if (url.includes('/dsh-bots/events?client=external')) {
        sseRequests += 1;
        const stream = new ReadableStream({
          start(controller) {
            const encoder = new TextEncoder();
            pushSseChunk = (text) => controller.enqueue(encoder.encode(text));
            closeSseStream = () => { try { controller.close(); } catch { /* ignore */ } };
            init.signal?.addEventListener('abort', () => closeSseStream?.(), { once: true });
          },
        });
        return new Response(stream, { status: 200, headers: { 'Content-Type': 'text/event-stream' } });
      }
      const parsedBody = typeof init.body === 'string' && init.body ? JSON.parse(init.body) : {};
      const okRpc = (/** @type {any} */ value) => new Response(JSON.stringify({
        type: 'server-response',
        rpcId: parsedBody.rpcId,
        result: { ok: true, value },
      }), { status: 200, headers: { 'Content-Type': 'application/json' } });

      if (url.endsWith('/api/workspace/list')) {
        return okRpc({
          items: [
            { workspaceId: 'ws_pub', title: 'Public', path: pubWsDir, sessionIds: ['s_pub', 's_child'] },
            { workspaceId: 'ws_priv', title: 'Private', path: privWsDir, sessionIds: ['s_priv'] },
          ],
          pinnedSessionIds: ['s_pub'],
          archivedSessionIds: [],
          scratchCwd: path.join(tmpDir, 'scratch'),
        });
      }
      if (url.endsWith('/api/session/list')) {
        return okRpc({
          items: [
            { sessionId: 's_pub', workspaceId: 'ws_pub', cwd: pubWsDir, updatedAtMs: 5000 },
            { sessionId: 's_child', parentSessionId: 's_pub', workspaceId: 'ws_pub', cwd: pubWsDir, updatedAtMs: 4900 },
            { sessionId: 's_priv', workspaceId: 'ws_priv', cwd: privWsDir, updatedAtMs: 4800 },
          ],
        });
      }
      if (url.endsWith('/dsh-bots/rpc')) {
        return new Response(JSON.stringify({
          ok: true,
          result: { bots: [{ id: 'bot_pub', name: 'PubBot' }, { id: 'bot_priv', name: 'PrivBot' }] },
        }), { status: 200, headers: { 'Content-Type': 'application/json' } });
      }
      if (url.endsWith('/api/$events/result')) {
        postedEventResults.push({ url, body: parsedBody.payload?.args || parsedBody });
        return okRpc({ ok: true });
      }
      return new Response(JSON.stringify({ error: 'unexpected url ' + url }), { status: 404 });
    });

    /** @type {any[]} */
    const sentHubFrames = [];
    /** @type {Array<{ reason: string, meta: any }>} */
    const goingOfflineCalls = [];
    let simulatedBufferedBytes = 0;
    const psb = createFakePowerSaveBlocker();

    // Mount an approval-monitor wire on the SAME sharedMux to verify 1 shared WS + remote settlement hook.
    /** @type {string[]} */
    const cancelledPopups = [];
    let imEscalatedCount = 0;
    const coordinator = createDecisionCoordinator({ dbPath: ':memory:' });
    const deliveryLedger = createDeliveryLedger({ coordinator });
    const wire = createApprovalWireClient({
      sharedMux,
      decisionCoordinator: coordinator,
      deliveryLedger,
      isDesktopFocused: () => true,
      escalationDelayMs: 5_000,
      onImEscalate: async () => {
        imEscalatedCount += 1;
        return { delivered: true, messageId: 'im-1' };
      },
      onApprovalUpsert: () => {},
      onApprovalCancel: (eventId) => { cancelledPopups.push(eventId); },
      fetchImpl: fakeFetch,
      log: () => {},
    });

    const bridge = createCloudShareBridge({
      userDataDir: tmpDir,
      getSession: () => ({ serverOrigin: 'https://cloud.example', userId: 'u_alice' }),
      getAccountHubSpaceId: () => 'sp_hub',
      getDeviceId: () => 'dev_1',
      getHarnessOrigin: () => 'http://127.0.0.1:43120',
      getHarnessCookie: () => 'dsh_auth=tok_1',
      isHubTunnelConnected: () => true,
      sendHubFrame: (frame) => { sentHubFrames.push(frame); return true; },
      publishHubCloudShare: () => true,
      sendHubGoingOffline: async (reason, meta) => { goingOfflineCalls.push({ reason, meta }); return true; },
      getHubBufferedAmount: () => simulatedBufferedBytes,
      sharedMux,
      powerSaveBlocker: psb,
      fetchImpl: fakeFetch,
      catalogDeltaDebounceMs: 40,
      coalesceIntervalMs: 25,
      maxConcurrentStreams: 32,
      maxStreamOutboxBytes: 1024 * 1024,
    });

    try {
      bridge.exclusionsStore.setWorkspaceExcluded({ workspaceId: 'ws_priv', path: privWsDir, excluded: true });
      bridge.exclusionsStore.setBotExcluded('bot_priv', true);

      wire.connect('http://127.0.0.1:43120', 'dsh_auth=tok_1');
      await bridge.setConfig({ enabled: true, preventSuspendWhenSharing: true });
      await bridge.handleHubConnected();

      // Strictly ONE loopback /api/remote.mux WebSocket shared between approval-monitor and cloud-share-bridge!
      assert.equal(loopbackSockets.length, 1);
      assert.equal(sseRequests, 1);
      const ws = loopbackSockets[0];
      ws.openNow();

      // Initial share.catalog_sync excluded ws_priv, s_priv, bot_priv.
      const syncFrames = sentHubFrames.filter((f) => f.type === TUNNEL_FRAME_TYPES.SHARE_CATALOG_SYNC);
      assert.ok(syncFrames.length >= 1);
      const latestSync = syncFrames.at(-1);
      assert.deepEqual(latestSync.workspaces.map((/** @type {any} */ w) => w.workspaceId), ['ws_pub']);
      assert.deepEqual(latestSync.bots.map((/** @type {any} */ b) => b.id), ['bot_pub']);
      assert.equal(latestSync.sessions.some((/** @type {any} */ s) => s.sessionId === 's_priv'), false);

      // 1) Debounced share.catalog_delta from loopback workspace/follow + $events.
      const wsOpen = ws.opens.find((o) => o.endpoint === 'workspace/follow');
      const evOpen = ws.opens.find((o) => o.endpoint === '$events');
      assert.ok(wsOpen && evOpen);
      ws.receive({ type: 'item', streamId: evOpen.id, value: { type: 'ready', clientId: 'mux_cli_1' } });
      ws.receive({ type: 'item', streamId: wsOpen.id, value: { type: 'upsert', workspace: { workspaceId: 'ws_new', title: 'New', path: path.join(tmpDir, 'new') } } });
      ws.receive({ type: 'item', streamId: evOpen.id, value: { type: 'emit', event: 'api-session/added', args: [{ sessionId: 's_new', workspaceId: 'ws_new', updatedAtMs: 6000 }] } });
      await waitUntil(() => sentHubFrames.some((f) => f.type === TUNNEL_FRAME_TYPES.SHARE_CATALOG_DELTA));
      const delta = sentHubFrames.find((f) => f.type === TUNNEL_FRAME_TYPES.SHARE_CATALOG_DELTA);
      assert.equal(delta.workspacesUpsert[0].workspaceId, 'ws_new');
      assert.equal(delta.sessionsUpsert[0].sessionId, 's_new');

      // 2) Single /dsh-bots/events SSE filters excluded bots and forwards allowed bot events.
      await waitUntil(() => typeof pushSseChunk === 'function');
      pushSseChunk?.(`data: ${JSON.stringify({ type: 'bot/updated', botId: 'bot_priv' })}\n\n`);
      pushSseChunk?.(`data: ${JSON.stringify({ type: 'bot/updated', botId: 'bot_pub' })}\n\n`);
      await waitUntil(() => sentHubFrames.some((f) => f.type === TUNNEL_FRAME_TYPES.BOT_EVENTS_CHANGED));
      const botFrames = sentHubFrames.filter((f) => f.type === TUNNEL_FRAME_TYPES.BOT_EVENTS_CHANGED);
      assert.equal(botFrames.length, 1);
      assert.equal(botFrames[0].event.botId, 'bot_pub');

      // 3) On-demand stream.open coalesces assistant/chunk items & rejects excluded session.
      bridge.handleIncomingStreamFrame({
        type: TUNNEL_FRAME_TYPES.STREAM_OPEN,
        streamId: 'st_denied',
        endpoint: 'session/follow',
        params: { sessionId: 's_priv' },
      });
      assert.equal(sentHubFrames.at(-1)?.type, TUNNEL_FRAME_TYPES.STREAM_ERROR);
      assert.equal(sentHubFrames.at(-1)?.error?.code, 'EXCLUDED_LOCAL_ONLY');

      bridge.handleIncomingStreamFrame({
        type: TUNNEL_FRAME_TYPES.STREAM_OPEN,
        streamId: 'st_pub_1',
        endpoint: 'session/follow',
        params: { sessionId: 's_pub' },
      });
      assert.equal(bridge.getActiveStreamCount(), 1);
      const followOpen = ws.opens.find((o) => o.endpoint === 'session/follow');
      assert.ok(followOpen);
      ws.receive({ type: 'item', streamId: followOpen.id, value: { type: 'event', event: { type: 'assistant/chunk', data: { chunk: { type: 'text-delta', text: 'Hel' } } } } });
      ws.receive({ type: 'item', streamId: followOpen.id, value: { type: 'event', event: { type: 'assistant/chunk', data: { chunk: { type: 'text-delta', text: 'lo' } } } } });
      await waitUntil(() => sentHubFrames.some((f) => f.type === TUNNEL_FRAME_TYPES.STREAM_ITEM && f.streamId === 'st_pub_1'));
      const coalescedItems = sentHubFrames.filter((f) => f.type === TUNNEL_FRAME_TYPES.STREAM_ITEM && f.streamId === 'st_pub_1');
      assert.equal(coalescedItems.length, 1);
      assert.equal(coalescedItems[0].value.type, 'event');
      assert.equal(coalescedItems[0].value.event.data.chunk.text, 'Hello');

      // 4) Remote approval decision settles via $events/result AND cancels local popup + 15s IM escalation.
      ws.receive({
        type: 'item',
        streamId: evOpen.id,
        value: {
          type: 'waterfall',
          event: 'approval/request',
          eventId: 'ev_remote_1',
          agentId: 's_pub',
          request: { toolName: 'Bash', reason: 'echo hi' },
        },
      });
      const escPromise = wire.getEscalationPromise('ev_remote_1');
      assert.ok(escPromise, 'IM escalation should be scheduled for waterfall approval');
      await bridge.forwardRemoteApprovalDecision({
        eventId: 'ev_remote_1',
        outcome: { kind: 'result', value: 'allowed-once' },
        action: 'allow-once',
        actorUserId: 'u_alice',
      });
      assert.equal(postedEventResults.length, 1);
      assert.equal(postedEventResults[0].body.eventId, 'ev_remote_1');
      assert.ok(cancelledPopups.includes('ev_remote_1'));
      const escOutcome = await escPromise;
      assert.equal(escOutcome.escalated, false);
      assert.equal(escOutcome.suppressedReason, 'cancelled');
      assert.equal(imEscalatedCount, 0);

      // 5) Backpressure > 1 MiB closes stream with BACKPRESSURE_OVERFLOW.
      bridge.handleIncomingStreamFrame({
        type: TUNNEL_FRAME_TYPES.STREAM_OPEN,
        streamId: 'st_bp',
        endpoint: '/dsh-bots/events',
        params: {},
      });
      simulatedBufferedBytes = (1024 * 1024) + 128;
      pushSseChunk?.(`data: ${JSON.stringify({ type: 'bot/ping', botId: 'bot_pub' })}\n\n`);
      await waitUntil(() => sentHubFrames.some((f) => f.type === TUNNEL_FRAME_TYPES.STREAM_ERROR && f.streamId === 'st_bp'));
      assert.equal(
        sentHubFrames.find((f) => f.type === TUNNEL_FRAME_TYPES.STREAM_ERROR && f.streamId === 'st_bp')?.error?.code,
        'BACKPRESSURE_OVERFLOW',
      );
      simulatedBufferedBytes = 0;

      // 6) Per-tunnel 32 concurrent stream cap rejects the 33rd stream with STREAM_LIMIT_EXCEEDED.
      for (let i = 0; i < 31; i += 1) {
        bridge.handleIncomingStreamFrame({
          type: TUNNEL_FRAME_TYPES.STREAM_OPEN,
          streamId: `st_cap_${i}`,
          endpoint: '/dsh-bots/events',
          params: {},
        });
      }
      assert.equal(bridge.getActiveStreamCount(), 32);
      bridge.handleIncomingStreamFrame({
        type: TUNNEL_FRAME_TYPES.STREAM_OPEN,
        streamId: 'st_cap_overflow',
        endpoint: '/dsh-bots/events',
        params: {},
      });
      const capErr = sentHubFrames.find((f) => f.type === TUNNEL_FRAME_TYPES.STREAM_ERROR && f.streamId === 'st_cap_overflow');
      assert.equal(capErr?.error?.code, 'STREAM_LIMIT_EXCEEDED');

      // Cancel helper stream slots to keep st_pub_1 active for eviction test.
      for (let i = 0; i < 31; i += 1) {
        bridge.handleIncomingStreamFrame({ type: TUNNEL_FRAME_TYPES.STREAM_CANCEL, streamId: `st_cap_${i}` });
      }
      assert.equal(bridge.getActiveStreamCount(), 1);

      // 7) Exclusion change immediately (<100ms) emits share.evict, aborts st_pub_1, and fail-closed rejects pending approval!
      ws.receive({
        type: 'item',
        streamId: evOpen.id,
        value: { type: 'waterfall', event: 'approval/request', eventId: 'ev_evict_1', agentId: 's_pub', request: { toolName: 'Bash' } },
      });
      const t0 = Date.now();
      await bridge.setExclusion({ kind: 'workspace', workspaceId: 'ws_pub', excluded: true });
      const elapsedMs = Date.now() - t0;
      assert.ok(elapsedMs < 100, `share.evict took ${elapsedMs}ms, expected <100ms`);
      const evictFrame = sentHubFrames.find((f) => f.type === TUNNEL_FRAME_TYPES.SHARE_EVICT);
      assert.ok(evictFrame);
      assert.ok(evictFrame.workspaceIds.includes('ws_pub'));
      assert.ok(evictFrame.sessionIds.includes('s_pub'));
      assert.ok(evictFrame.sessionIds.includes('s_child'));
      assert.equal(bridge.getActiveStreamCount(), 0);
      await waitUntil(() => postedEventResults.some((r) => r.body.eventId === 'ev_evict_1'));
      assert.equal(postedEventResults.find((r) => r.body.eventId === 'ev_evict_1')?.body.outcome?.value, 'rejected');

      // 8) System suspend flushes device.going_offline { reason: 'sleep' }, stops blocker & aborts streams.
      bridge.handleIncomingStreamFrame({
        type: TUNNEL_FRAME_TYPES.STREAM_OPEN,
        streamId: 'st_sleep',
        endpoint: '/dsh-bots/events',
        params: {},
      });
      assert.equal(bridge.getActiveStreamCount(), 1);
      const suspendRes = await bridge.handleSystemSuspend();
      assert.equal(suspendRes.sent, true);
      assert.equal(goingOfflineCalls.at(-1)?.reason, 'sleep');
      assert.equal(bridge.getActiveStreamCount(), 0);
      assert.equal(psb.active.size, 0);
    } finally {
      closeSseStream?.();
      bridge.dispose();
      wire.dispose();
      coordinator.close();
      sharedMux.dispose();
    }
  });
});

test('cloud-share-dispatch enforces P1-1 mixed-group precheck (teamRead/teamWrite/groups.rename with id & groupId), P1-2 flat/wrapped prompt+page unwrapping, and P1-3 host.events.result approval bridge', async () => {
  await withOwnedTempDir('wisle-csd-p1-', async (tmpDir) => {
    const pubDir = path.join(tmpDir, 'pub');
    fs.mkdirSync(pubDir, { recursive: true });
    const store = createCloudShareExclusionsStore({ userDataDir: tmpDir });
    store.setBotExcluded('bot_priv', true);
    store.setSessionExcluded('s_excluded', true);

    /** @type {Array<{ url: string, body: any }>} */
    const harnessRequests = [];
    /** @type {Array<Record<string, any>>} */
    const approvalDecisions = [];
    /** @type {typeof fetch} */
    const fakeFetch = /** @type {any} */ (async (/** @type {string | URL} */ rawUrl, /** @type {any} */ init = {}) => {
      const url = String(rawUrl);
      const body = typeof init.body === 'string' && init.body ? JSON.parse(init.body) : {};
      harnessRequests.push({ url, body });
      const okRpc = (/** @type {any} */ value) => new Response(JSON.stringify({
        type: 'server-response', rpcId: body.rpcId, result: { ok: true, value },
      }), { status: 200, headers: { 'Content-Type': 'application/json' } });

      if (url.endsWith('/api/session/prompt')) {
        return okRpc({ turnId: 'turn_ok', echoedRequest: body.payload?.args?.request });
      }
      if (url.endsWith('/api/session/page')) {
        return okRpc({ records: [{ id: 'r1' }], echoedRequest: body.payload?.args?.request });
      }
      if (url.endsWith('/dsh-bots/rpc')) {
        if (body.method === 'bots.groups.list') {
          return new Response(JSON.stringify({
            ok: true,
            result: {
              groups: [
                { id: 'grp_clean', memberBotIds: ['bot_pub'] },
                { id: 'grp_mixed', memberBotIds: ['bot_pub', 'bot_priv'] },
              ],
            },
          }), { status: 200 });
        }
        if (body.method === 'bots.memory.teamRead' || body.method === 'bots.memory.team.read') {
          return new Response(JSON.stringify({
            ok: true,
            result: { groupId: body.params?.groupId || body.params?.id, content: 'secret team notes', lines: ['secret team notes'] },
          }), { status: 200 });
        }
        return new Response(JSON.stringify({ ok: true, result: { echoedMethod: body.method, params: body.params } }), { status: 200 });
      }
      return new Response(JSON.stringify({ ok: false }), { status: 404 });
    });

    /** @type {Record<string, Record<string, any>>} */
    const sessions = {
      s_pub: { sessionId: 's_pub', cwd: pubDir },
      s_excluded: { sessionId: 's_excluded', cwd: pubDir },
      s_child_excluded: { sessionId: 's_child_excluded', parentSessionId: 's_excluded', cwd: pubDir },
    };
    /** @type {Record<string, string>} */
    const pendingApprovalSessions = {
      ev_pub: 's_pub',
      ev_excluded: 's_child_excluded',
    };

    const { handlers } = createCloudShareDispatchHandlers({
      getCloudShareContext: () => ({
        cloudShareEnabled: true,
        accountHubSpaceId: 'sp_hub',
        ownerUserId: 'u_owner',
        machineId: 'mch_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
        exclusionsStore: store,
        resolveSessionContext: (id) => sessions[id] || null,
        resolveParentSession: (id) => sessions[id] || null,
        resolveApprovalSessionId: (eventId) => pendingApprovalSessions[eventId] || null,
        forwardRemoteApprovalDecision: async (decision) => {
          approvalDecisions.push(decision);
          return { ok: true, settled: decision.eventId };
        },
        getHarnessOrigin: () => 'http://127.0.0.1:43122',
        getHarnessCookie: () => 'dsh_auth=t',
        fetchImpl: fakeFetch,
      }),
      getAuthority: () => createWorkspaceAuthority({ workspace: pubDir }),
      resolveAuthorizedTarget: () => ({ cwd: pubDir, targetPath: null }),
    });

    const hubReq = { spaceId: 'sp_hub', actorUserId: 'u_owner' };

    // P1-1: bots.memory.teamWrite / team.write / bots.groups.rename on mixed group MUST reject via BOTH id and groupId before forwarding!
    for (const botMethod of ['bots.memory.teamWrite', 'bots.memory.team.write', 'bots.groups.rename']) {
      for (const idField of ['id', 'groupId']) {
        const beforeCount = harnessRequests.filter((r) => r.body.method === botMethod).length;
        await assert.rejects(
          () => handlers['host.dshBots.mutate']({ method: botMethod, params: { [idField]: 'grp_mixed', content: 'x', name: 'New' } }, hubReq),
          { code: 'EXCLUDED_LOCAL_ONLY' },
          `${botMethod} with ${idField}=grp_mixed must fail closed`,
        );
        assert.equal(harnessRequests.filter((r) => r.body.method === botMethod).length, beforeCount, `${botMethod} must not forward mixed group`);
      }
      // Clean group succeeds via both id and groupId.
      for (const idField of ['id', 'groupId']) {
        const okRes = await handlers['host.dshBots.mutate']({ method: botMethod, params: { [idField]: 'grp_clean', content: 'ok', name: 'Clean' } }, hubReq);
        assert.equal(okRes.echoedMethod, botMethod);
      }
    }

    // P1-1: bots.memory.teamRead / team.read clears BOTH content and lines for mixed group via BOTH id and groupId, while keeping clean group content.
    for (const readMethod of ['bots.memory.teamRead', 'bots.memory.team.read']) {
      for (const idField of ['id', 'groupId']) {
        const mixedRead = await handlers['host.dshBots.read']({ method: readMethod, params: { [idField]: 'grp_mixed' } }, hubReq);
        assert.equal(mixedRead.content, '', `${readMethod} (${idField}) must clear mixed-group content`);
        assert.deepEqual(mixedRead.lines, [], `${readMethod} (${idField}) must clear mixed-group lines`);

        const cleanRead = await handlers['host.dshBots.read']({ method: readMethod, params: { [idField]: 'grp_clean' } }, hubReq);
        assert.equal(cleanRead.content, 'secret team notes');
      }
    }

    // P1-2: host.session.prompt flat payload maps text -> content and caps permissionPreset while preserving wire shape.
    const flatPromptRes = await handlers['host.session.prompt']({
      sessionId: 's_pub',
      clientRequestId: 'creq_flat_1',
      text: 'Run the unit tests',
      permissionPreset: 'bypass-permissions',
    }, hubReq);
    assert.equal(flatPromptRes.accepted, true);
    assert.equal(flatPromptRes.permissionPresetCapped, true);
    const flatWire = harnessRequests.at(-1)?.body?.payload;
    assert.deepEqual(Object.keys(flatWire), ['args']);
    assert.equal(flatWire.args.request.sessionId, 's_pub');
    assert.equal(flatWire.args.request.requestId, 'creq_flat_1');
    assert.deepEqual(flatWire.args.request.content, [{ type: 'text', text: 'Run the unit tests' }]);
    assert.equal(flatWire.args.request.permissionPreset, 'workspace-write');
    assert.equal('text' in flatWire.args.request, false);

    // P1-2: host.session.prompt wrapped { args: { request: { address: { sessionId }, content, permissionPreset } } } survives end-to-end!
    const wrappedPromptRes = await handlers['host.session.prompt']({
      args: {
        request: {
          address: { sessionId: 's_pub' },
          clientRequestId: 'creq_wrap_1',
          content: [{ type: 'text', text: 'Wrapped Harness prompt' }],
          permissionPreset: 'full-auto',
        },
      },
    }, hubReq);
    assert.equal(wrappedPromptRes.accepted, true);
    assert.equal(wrappedPromptRes.permissionPresetCapped, true);
    const wrappedWire = harnessRequests.at(-1)?.body?.payload;
    assert.deepEqual(Object.keys(wrappedWire), ['args']);
    assert.deepEqual(wrappedWire.args.request.address, { sessionId: 's_pub' });
    assert.equal(wrappedWire.args.request.sessionId, 's_pub');
    assert.deepEqual(wrappedWire.args.request.content, [{ type: 'text', text: 'Wrapped Harness prompt' }]);
    assert.equal(wrappedWire.args.request.permissionPreset, 'workspace-write');

    // P1-2: safe permissionPreset survives uncapped in wrapped payload.
    const safeWrappedRes = await handlers['host.session.prompt']({
      args: {
        request: {
          address: { sessionId: 's_pub' },
          requestId: 'creq_wrap_safe',
          content: [{ type: 'text', text: 'Safe plan prompt' }],
          permissionPreset: 'plan',
        },
      },
    }, hubReq);
    assert.equal(safeWrappedRes.permissionPresetCapped, undefined);
    assert.equal(harnessRequests.at(-1)?.body?.payload?.args?.request?.permissionPreset, 'plan');

    // P1-2: host.session.page normalizes both flat and wrapped { args: { request: { address: { sessionId } } } } payloads and enforces exclusions.
    await handlers['host.session.page']({ sessionId: 's_pub', maxMessages: 25 }, hubReq);
    assert.deepEqual(harnessRequests.at(-1)?.body?.payload, {
      args: { request: { address: { kind: 'session', sessionId: 's_pub' }, maxMessages: 25 } },
    });

    await handlers['host.session.page']({
      args: { request: { address: { sessionId: 's_pub' }, beforeSeq: 10, maxMessages: 20 } },
    }, hubReq);
    assert.deepEqual(harnessRequests.at(-1)?.body?.payload, {
      args: { request: { address: { kind: 'session', sessionId: 's_pub' }, beforeSeq: 10, maxMessages: 20 } },
    });

    await assert.rejects(
      () => handlers['host.session.page']({ args: { request: { address: { sessionId: 's_excluded' } } } }, hubReq),
      { code: 'EXCLUDED_LOCAL_ONLY' },
    );

    // P1-3: host.events.result is registered as a cloud-share RPC, calls forwardRemoteApprovalDecision, and rejects excluded sessions!
    assert.equal(isCloudShareRpcMethod('host.events.result'), true);
    const evRes = await handlers['host.events.result']({
      eventId: 'ev_pub',
      outcome: { kind: 'result', value: 'allowed-once' },
      action: 'allow-once',
      peerMachineId: 'mch_peer_1',
    }, hubReq);
    assert.equal(evRes.ok, true);
    assert.equal(approvalDecisions.length, 1);
    assert.equal(approvalDecisions[0].eventId, 'ev_pub');
    assert.deepEqual(approvalDecisions[0].outcome, { kind: 'result', value: 'allowed-once' });
    assert.equal(approvalDecisions[0].actorUserId, 'u_owner');

    // Wrapped { args: { ... } } also works cleanly.
    await handlers['host.events.result']({
      args: { eventId: 'ev_pub', sessionId: 's_pub', clientId: 'cli_1', outcome: { kind: 'result', value: 'rejected' } },
    }, hubReq);
    assert.equal(approvalDecisions.length, 2);
    assert.equal(approvalDecisions[1].clientId, 'cli_1');

    // Excluded session (tracked via pending approval OR supplied directly) MUST be rejected!
    await assert.rejects(
      () => handlers['host.events.result']({ eventId: 'ev_excluded', outcome: { kind: 'result', value: 'allowed-once' } }, hubReq),
      { code: 'EXCLUDED_LOCAL_ONLY' },
    );
    await assert.rejects(
      () => handlers['host.events.result']({ eventId: 'ev_unknown', sessionId: 's_excluded', outcome: { kind: 'result', value: 'allowed-once' } }, hubReq),
      { code: 'EXCLUDED_LOCAL_ONLY' },
    );
    // Spoofing sessionId=s_pub against eventId tracked to s_child_excluded MUST fail closed!
    await assert.rejects(
      () => handlers['host.events.result']({ eventId: 'ev_excluded', sessionId: 's_pub', outcome: { kind: 'result', value: 'allowed-once' } }, hubReq),
      { code: 'EXCLUDED_LOCAL_ONLY' },
    );
    // Unresolvable approval eventId when exclusions exist MUST fail closed!
    await assert.rejects(
      () => handlers['host.events.result']({ eventId: 'ev_untracked', outcome: { kind: 'result', value: 'allowed-once' } }, hubReq),
      { code: 'EXCLUDED_LOCAL_ONLY' },
    );
    assert.equal(approvalDecisions.length, 2);
  });
});

test('BUG-01 regression: forwardRemoteApprovalDecision ignores foreign Gateway clientId and posts local Harness clientId', async () => {
  await withOwnedTempDir('wisle-csb-bug01-', async (tmpDir) => {
    /** @type {FakeLoopbackWs[]} */
    const loopbackSockets = [];
    const sharedMux = createSharedLoopbackMux({
      WebSocketImpl: class TrackingWs extends FakeLoopbackWs {
        /** @param {string} url @param {Record<string, any>} opts */
        constructor(url, opts) {
          super(url, opts);
          loopbackSockets.push(this);
        }
      },
      reconnectDelayMs: 50,
    });

    /** @type {Array<{ url: string, body: any }>} */
    const postedEventResults = [];
    /** @type {typeof fetch} */
    const fakeFetch = /** @type {any} */ (async (/** @type {string | URL} */ rawUrl, /** @type {any} */ init = {}) => {
      const url = String(rawUrl);
      if (url.includes('/dsh-bots/events?client=external')) {
        return new Response(new ReadableStream({ start() {} }), { status: 200, headers: { 'Content-Type': 'text/event-stream' } });
      }
      const parsedBody = typeof init.body === 'string' && init.body ? JSON.parse(init.body) : {};
      const okRpc = (/** @type {any} */ value) => new Response(JSON.stringify({
        type: 'server-response', rpcId: parsedBody.rpcId, result: { ok: true, value },
      }), { status: 200, headers: { 'Content-Type': 'application/json' } });
      if (url.endsWith('/api/workspace/list')) return okRpc({ items: [] });
      if (url.endsWith('/api/session/list')) return okRpc({ items: [] });
      if (url.endsWith('/dsh-bots/rpc')) return new Response(JSON.stringify({ ok: true, result: { bots: [] } }), { status: 200 });
      if (url.endsWith('/api/$events/result')) {
        postedEventResults.push({ url, body: parsedBody.payload?.args || parsedBody });
        return okRpc({ ok: true });
      }
      return new Response(JSON.stringify({ ok: false }), { status: 404 });
    });

    const bridge = createCloudShareBridge({
      userDataDir: tmpDir,
      getSession: () => ({ serverOrigin: 'https://cloud.example', userId: 'u_alice' }),
      getAccountHubSpaceId: () => 'sp_hub',
      getDeviceId: () => 'dev_a',
      getHarnessOrigin: () => 'http://127.0.0.1:43129',
      getHarnessCookie: () => 'dsh_auth=tok_a',
      isHubTunnelConnected: () => true,
      sendHubFrame: () => true,
      publishHubCloudShare: () => true,
      sharedMux,
      powerSaveBlocker: createFakePowerSaveBlocker(),
      fetchImpl: fakeFetch,
    });

    try {
      await bridge.setConfig({ enabled: true });
      await bridge.handleHubConnected();
      const ws = loopbackSockets[0];
      assert.ok(ws);
      ws.openNow();
      const evOpen = ws.opens.find((o) => o.endpoint === '$events');
      assert.ok(evOpen);

      // Local Harness assigns `harness_mux_cli_devA` to this host's `$events` stream.
      ws.receive({ type: 'item', streamId: evOpen.id, value: { type: 'ready', clientId: 'harness_mux_cli_devA' } });
      ws.receive({
        type: 'item',
        streamId: evOpen.id,
        value: {
          type: 'waterfall',
          event: 'approval/request',
          eventId: 'ev_tracked_1',
          agentId: 's_1',
          request: { toolName: 'Bash', reason: 'ls' },
        },
      });

      // 1) Tracked pending approval with foreign peer/Gateway clientId (`gw_mux_peer_b`): must post local Harness clientId!
      await bridge.forwardRemoteApprovalDecision({
        eventId: 'ev_tracked_1',
        clientId: 'gw_mux_peer_b',
        outcome: { kind: 'result', value: 'allowed-once' },
        action: 'allow-once',
        actorUserId: 'u_alice',
      });
      assert.equal(postedEventResults.length, 1);
      assert.equal(postedEventResults[0].body.eventId, 'ev_tracked_1');
      assert.equal(postedEventResults[0].body.clientId, 'harness_mux_cli_devA');
      assert.notEqual(postedEventResults[0].body.clientId, 'gw_mux_peer_b');

      // 2) Untracked eventId fallback still resolves from local sharedMux.getClientId(), ignoring foreign `gw_mux_peer_b`!
      await bridge.forwardRemoteApprovalDecision({
        eventId: 'ev_untracked_2',
        clientId: 'gw_mux_peer_b',
        outcome: { kind: 'result', value: 'rejected' },
        action: 'reject',
        actorUserId: 'u_alice',
      });
      assert.equal(postedEventResults.length, 2);
      assert.equal(postedEventResults[1].body.eventId, 'ev_untracked_2');
      assert.equal(postedEventResults[1].body.clientId, 'harness_mux_cli_devA');
      assert.notEqual(postedEventResults[1].body.clientId, 'gw_mux_peer_b');
    } finally {
      bridge.dispose();
      sharedMux.dispose();
    }
  });
});

test('BUG-07, BUG-16 & Scheme A: preserves ISO timestamps, parses normal & worktree .git/config gitRemoteKey without subprocesses, and fixes isScratch heuristic', async () => {
  await withOwnedTempDir('wisle-csb-git-scratch-', async (tmpDir) => {
    clearGitRemoteKeyCache();
    const store = createCloudShareExclusionsStore({ userDataDir: tmpDir });

    // 1) Normal git repo with SSH origin URL
    const mainRepo = path.join(tmpDir, 'wisle-main');
    fs.mkdirSync(path.join(mainRepo, '.git', 'worktrees', 'wt-feat'), { recursive: true });
    fs.writeFileSync(
      path.join(mainRepo, '.git', 'config'),
      '[core]\n\trepositoryformatversion = 0\n[remote "origin"]\n\turl = git@github.com:WisleOrg/Wisle.git\n',
      'utf8',
    );

    // 2) Linked git worktree pointing via `.git` file -> gitdir -> commondir -> main `.git/config`
    const worktreeRepo = path.join(tmpDir, 'wisle-wt-feat');
    fs.mkdirSync(worktreeRepo, { recursive: true });
    const wtGitDir = path.join(mainRepo, '.git', 'worktrees', 'wt-feat');
    fs.writeFileSync(path.join(wtGitDir, 'commondir'), '../..\n', 'utf8');
    fs.writeFileSync(path.join(worktreeRepo, '.git'), `gitdir: ${wtGitDir}\n`, 'utf8');

    // 3) Plain non-git directory
    const plainDir = path.join(tmpDir, 'notes');
    fs.mkdirSync(plainDir, { recursive: true });

    const fixedNow = () => Date.parse('2026-06-15T12:00:00.000Z');
    const scratchDir = path.join(tmpDir, 'scratch');

    const frame = buildBoundedCatalogSyncFrame({
      machineId: 'mch_0123456789abcdef0123456789abcdef',
      hostName: 'win-dev',
      platform: 'win32',
      exclusionsStore: store,
      scratchCwd: scratchDir,
      now: fixedNow,
      workspaces: [
        {
          workspaceId: 'ws_main',
          title: 'Wisle',
          path: mainRepo,
          sessionIds: ['s_ws_no_cwd'],
          createdAt: '2026-01-10T08:30:00.000Z',
          updatedAt: '2026-06-01T09:00:00.000Z',
        },
        {
          workspaceId: 'ws_wt',
          title: 'Wisle WT',
          path: worktreeRepo,
          sessionIds: ['s_wt_ok'],
          // Deliberately omit createdAt/updatedAt to verify ISO fallback (never NaN!)
        },
        {
          workspaceId: 'ws_plain',
          title: 'Notes',
          path: plainDir,
          sessionIds: [],
          createdAt: 'not-a-date',
        },
      ],
      sessions: [
        // BUG-16: claimed by ws_main.sessionIds, omits BOTH workspaceId and cwd -> MUST NOT be isScratch!
        { sessionId: 's_ws_no_cwd', updatedAtMs: 5000 },
        // Claimed by ws_wt with cwd -> NOT scratch
        { sessionId: 's_wt_ok', cwd: worktreeRepo, updatedAtMs: 4000 },
        // Unclaimed + no cwd -> IS scratch
        { sessionId: 's_unclaimed_empty', updatedAtMs: 3000 },
        // Unclaimed + scratchCwd -> IS scratch
        { sessionId: 's_unclaimed_scratch', cwd: scratchDir, updatedAtMs: 2000 },
        // Unclaimed + non-scratch cwd -> NOT scratch
        { sessionId: 's_unclaimed_dir', cwd: plainDir, updatedAtMs: 1000 },
      ],
      bots: [],
    });

    const wsMain = frame.workspaces.find((/** @type {any} */ w) => w.workspaceId === 'ws_main');
    const wsWt = frame.workspaces.find((/** @type {any} */ w) => w.workspaceId === 'ws_wt');
    const wsPlain = frame.workspaces.find((/** @type {any} */ w) => w.workspaceId === 'ws_plain');

    // BUG-07: valid ISO timestamps (Date.parse NEVER NaN)
    assert.equal(wsMain.createdAt, '2026-01-10T08:30:00.000Z');
    assert.equal(wsMain.updatedAt, '2026-06-01T09:00:00.000Z');
    assert.equal(wsWt.createdAt, '2026-06-15T12:00:00.000Z');
    assert.equal(wsWt.updatedAt, '2026-06-15T12:00:00.000Z');
    assert.equal(Number.isFinite(Date.parse(wsPlain.createdAt)), true);
    assert.equal(Number.isFinite(Date.parse(wsPlain.updatedAt)), true);

    // Scheme A: gitRemoteKey resolved identically for main repo AND linked worktree; omitted for non-git dir
    assert.equal(wsMain.gitRemoteKey, 'github.com/wisleorg/wisle');
    assert.equal(wsWt.gitRemoteKey, 'github.com/wisleorg/wisle');
    assert.equal(wsPlain.gitRemoteKey, undefined);

    // Batch IPC helper resolves all three accurately
    const batch = resolveWorkspaceGitRemotes({ paths: [mainRepo, worktreeRepo, plainDir] });
    assert.deepEqual(batch, {
      ok: true,
      remotes: {
        [mainRepo]: 'github.com/wisleorg/wisle',
        [worktreeRepo]: 'github.com/wisleorg/wisle',
        [plainDir]: null,
      },
    });
    assert.equal(resolveGitRemoteKeyForDir(mainRepo), 'github.com/wisleorg/wisle');

    // BUG-16: claimed workspace session omitting cwd is NEVER misclassified as scratch!
    const byId = new Map(frame.sessions.map((/** @type {any} */ s) => [s.sessionId, s]));
    assert.equal(byId.get('s_ws_no_cwd').isScratch, undefined);
    assert.equal(byId.get('s_wt_ok').isScratch, undefined);
    assert.equal(byId.get('s_unclaimed_empty').isScratch, true);
    assert.equal(byId.get('s_unclaimed_scratch').isScratch, true);
    assert.equal(byId.get('s_unclaimed_dir').isScratch, undefined);
  });
});

test('BUG-11: cloud-share-dispatch allows safe peer sidebar RPCs with exclusions and rejects destructive delete methods', async () => {
  await withOwnedTempDir('wisle-csd-bug11-', async (tmpDir) => {
    const pubDir = path.join(tmpDir, 'pub');
    const privDir = path.join(tmpDir, 'priv');
    fs.mkdirSync(pubDir, { recursive: true });
    fs.mkdirSync(privDir, { recursive: true });

    const store = createCloudShareExclusionsStore({ userDataDir: tmpDir });
    store.setWorkspaceExcluded({ workspaceId: 'ws_priv', path: privDir, excluded: true });
    store.setSessionExcluded('s_priv', true);

    /** @type {Array<{ url: string, body: any }>} */
    const harnessPosts = [];
    /** @type {typeof fetch} */
    const fakeFetch = /** @type {any} */ (async (/** @type {string | URL} */ rawUrl, /** @type {any} */ init = {}) => {
      const body = JSON.parse(String(init.body || '{}'));
      harnessPosts.push({ url: String(rawUrl), body });
      return new Response(JSON.stringify({
        type: 'server-response',
        rpcId: body.rpcId,
        result: { ok: true, value: { echoedMethod: body.method, sessionId: 's_blank_1' } },
      }), { status: 200, headers: { 'Content-Type': 'application/json' } });
    });

    const authority = createWorkspaceAuthority({ workspace: pubDir, extraWorkspaces: [privDir] });
    const dispatch = createCloudShareDispatchHandlers({
      getAuthority: () => authority,
      resolveAuthorizedTarget: (/** @type {any} */ auth, /** @type {string} */ cwd) => ({ cwd: auth.resolveAuthorizedCwd(cwd), targetPath: null }),
      getCloudShareContext: () => ({
        cloudShareEnabled: true,
        accountHubSpaceId: 'sp_hub',
        ownerUserId: 'u_owner',
        machineId: 'mch_0123456789abcdef0123456789abcdef',
        exclusionsStore: store,
        resolveWorkspaceById: (id) => (id === 'ws_pub' ? { workspaceId: 'ws_pub', path: pubDir } : (id === 'ws_priv' ? { workspaceId: 'ws_priv', path: privDir } : null)),
        resolveSessionContext: (id) => ({ sessionId: id, workspaceId: id === 's_priv' ? 'ws_priv' : 'ws_pub', cwd: id === 's_priv' ? privDir : pubDir }),
        resolveParentSession: () => null,
        getHarnessOrigin: () => 'http://127.0.0.1:43120',
        getHarnessCookie: () => '',
        fetchImpl: fakeFetch,
      }),
    });

    const reqMeta = { spaceId: 'sp_hub', actorUserId: 'u_owner' };
    const safeMethods = [
      ['host.session.ensureBlank', { args: { request: { workspaceId: 'ws_pub' } } }, '/api/session/ensureBlank'],
      ['host.session.rename', { args: { request: { sessionId: 's_pub', title: 'Renamed' } } }, '/api/session/rename'],
      ['host.workspace.pinSession', { args: { request: { sessionId: 's_pub' } } }, '/api/workspace/pinSession'],
      ['host.workspace.unpinSession', { args: { request: { sessionId: 's_pub' } } }, '/api/workspace/unpinSession'],
      ['host.workspace.archiveSession', { args: { request: { sessionId: 's_pub' } } }, '/api/workspace/archiveSession'],
      ['host.workspace.unarchiveSession', { args: { request: { sessionId: 's_pub' } } }, '/api/workspace/unarchiveSession'],
      ['host.sessionStatus.mark', { args: { sessionId: 's_pub', unread: false } }, '/api/sessionStatus/mark'],
    ];

    for (const [method, params, expectedPath] of safeMethods) {
      assert.equal(isCloudShareRpcMethod(method), true, `${method} must be recognized`);
      const res = await dispatch.handlers[/** @type {string} */ (method)](/** @type {any} */ (params), reqMeta);
      assert.ok(res);
      assert.ok(harnessPosts.at(-1)?.url.endsWith(/** @type {string} */ (expectedPath)), `expected ${expectedPath}, got ${harnessPosts.at(-1)?.url}`);
    }

    // Excluded workspace / session MUST fail closed with EXCLUDED_LOCAL_ONLY!
    await assert.rejects(
      () => dispatch.handlers['host.session.ensureBlank']({ args: { request: { workspaceId: 'ws_priv' } } }, reqMeta),
      { code: 'EXCLUDED_LOCAL_ONLY' },
    );
    await assert.rejects(
      () => dispatch.handlers['host.session.rename']({ args: { request: { sessionId: 's_priv', title: 'No' } } }, reqMeta),
      { code: 'EXCLUDED_LOCAL_ONLY' },
    );
    await assert.rejects(
      () => dispatch.handlers['host.workspace.pinSession']({ args: { request: { sessionId: 's_priv' } } }, reqMeta),
      { code: 'EXCLUDED_LOCAL_ONLY' },
    );
    await assert.rejects(
      () => dispatch.handlers['host.sessionStatus.mark']({ args: { sessionId: 's_priv', unread: true } }, reqMeta),
      { code: 'EXCLUDED_LOCAL_ONLY' },
    );

    // Destructive delete RPCs remain strictly absent from cloud-share allowlist & handlers.
    for (const forbidden of ['workspace/delete', 'session/delete', 'host.workspace.delete', 'host.session.delete']) {
      assert.equal(isCloudShareRpcMethod(forbidden), false);
      assert.equal(dispatch.handlers[forbidden], undefined);
    }
  });
});

test('BUG-12: incremental sync filters excluded sessionIds from workspace deltas and propagates control titles, statuses, order/pin/archive, and $events deleted/status/activity', async () => {
  await withOwnedTempDir('wisle-csb-bug12-', async (tmpDir) => {
    const pubWsDir = path.join(tmpDir, 'pub-repo');
    fs.mkdirSync(path.join(pubWsDir, '.git'), { recursive: true });
    fs.writeFileSync(
      path.join(pubWsDir, '.git', 'config'),
      '[remote "origin"]\n\turl = https://github.com/WisleOrg/DeltaRepo.git\n',
      'utf8',
    );

    /** @type {FakeLoopbackWs[]} */
    const sockets = [];
    const sharedMux = createSharedLoopbackMux({
      WebSocketImpl: class TrackingWs extends FakeLoopbackWs {
        /** @param {string} url @param {Record<string, any>} opts */
        constructor(url, opts) { super(url, opts); sockets.push(this); }
      },
      reconnectDelayMs: 50,
    });
    /** @type {any[]} */
    const sentHubFrames = [];

    const fakeFetch = /** @type {any} */ (async (/** @type {string | URL} */ rawUrl, /** @type {any} */ init = {}) => {
      const url = String(rawUrl);
      if (url.includes('/dsh-bots/events')) {
        return new Response(new ReadableStream({ start() {} }), { status: 200, headers: { 'Content-Type': 'text/event-stream' } });
      }
      const body = typeof init.body === 'string' && init.body ? JSON.parse(init.body) : {};
      const okRpc = (/** @type {any} */ value) => new Response(JSON.stringify({
        type: 'server-response', rpcId: body.rpcId, result: { ok: true, value },
      }), { status: 200, headers: { 'Content-Type': 'application/json' } });
      if (url.endsWith('/api/workspace/list')) {
        return okRpc({
          items: [{ workspaceId: 'ws_pub', title: 'DeltaRepo', path: pubWsDir, sessionIds: ['s_pub', 's_local_only'] }],
          pinnedSessionIds: [],
          archivedSessionIds: [],
          scratchCwd: path.join(tmpDir, 'scratch'),
        });
      }
      if (url.endsWith('/api/session/list')) {
        return okRpc({
          items: [
            { sessionId: 's_pub', workspaceId: 'ws_pub', cwd: pubWsDir, updatedAtMs: 1000 },
            { sessionId: 's_local_only', workspaceId: 'ws_pub', cwd: pubWsDir, updatedAtMs: 900 },
          ],
        });
      }
      if (url.endsWith('/dsh-bots/rpc')) {
        return new Response(JSON.stringify({ ok: true, result: { bots: [] } }), { status: 200, headers: { 'Content-Type': 'application/json' } });
      }
      return new Response('{}', { status: 404 });
    });

    const bridge = createCloudShareBridge({
      userDataDir: tmpDir,
      getSession: () => ({ serverOrigin: 'https://cloud.example', userId: 'u_alice' }),
      getAccountHubSpaceId: () => 'sp_hub',
      getDeviceId: () => 'dev_1',
      getHarnessOrigin: () => 'http://127.0.0.1:43120',
      isHubTunnelConnected: () => true,
      sendHubFrame: (f) => { sentHubFrames.push(f); return true; },
      publishHubCloudShare: () => true,
      sharedMux,
      powerSaveBlocker: createFakePowerSaveBlocker(),
      fetchImpl: fakeFetch,
      catalogDeltaDebounceMs: 25,
    });

    try {
      bridge.exclusionsStore.setSessionExcluded('s_local_only', true);
      await bridge.setConfig({ enabled: true });
      await bridge.handleHubConnected();
      const ws = sockets[0];
      ws.openNow();

      const wsOpen = ws.opens.find((o) => o.endpoint === 'workspace/follow');
      const evOpen = ws.opens.find((o) => o.endpoint === '$events');
      const ctrlOpen = ws.opens.find((o) => o.endpoint === 'session/control');
      const statusOpen = ws.opens.find((o) => o.endpoint === 'sessionStatus/follow');
      assert.ok(wsOpen && evOpen && ctrlOpen && statusOpen);

      // 1) workspace/follow upsert MUST filter out s_local_only before queueing delta, and attach ISO timestamps + gitRemoteKey!
      ws.receive({
        type: 'item',
        streamId: wsOpen.id,
        value: {
          type: 'upsert',
          workspace: { workspaceId: 'ws_pub', title: 'DeltaRepo', path: pubWsDir, sessionIds: ['s_pub', 's_local_only'] },
        },
      });
      ws.receive({ type: 'item', streamId: wsOpen.id, value: { type: 'pinned', pinnedSessionIds: ['s_pub', 's_local_only'] } });
      ws.receive({ type: 'item', streamId: wsOpen.id, value: { type: 'archived', archivedSessionIds: ['s_local_only'] } });
      ws.receive({ type: 'item', streamId: wsOpen.id, value: { type: 'order', workspaceIds: ['ws_pub'] } });

      // 2) session/control live AI title update + sessionStatus/follow unread update + $events status/activity
      ws.receive({
        type: 'item',
        streamId: ctrlOpen.id,
        value: { type: 'projection', sessionId: 's_pub', seq: 5, changes: [{ key: 'title', val: 'AI Generated Title' }] },
      });
      ws.receive({
        type: 'item',
        streamId: ctrlOpen.id,
        value: { type: 'projection', sessionId: 's_local_only', seq: 6, changes: [{ key: 'title', val: 'Secret Title' }] },
      });
      ws.receive({
        type: 'item',
        streamId: statusOpen.id,
        value: { type: 'changed', state: { sessionId: 's_pub', unread: true, running: true, completedTurn: 3, readTurn: 2 } },
      });
      ws.receive({
        type: 'item',
        streamId: evOpen.id,
        value: { type: 'emit', event: 'api-session/activity', args: ['s_pub', true] },
      });

      await waitUntil(() => sentHubFrames.some((f) => f.type === TUNNEL_FRAME_TYPES.SHARE_CATALOG_DELTA));
      const delta1 = sentHubFrames.find((f) => f.type === TUNNEL_FRAME_TYPES.SHARE_CATALOG_DELTA);
      assert.equal(delta1.workspacesUpsert.length, 1);
      assert.deepEqual(delta1.workspacesUpsert[0].sessionIds, ['s_pub'], 'local-only session MUST NOT leak in workspace delta');
      assert.equal(delta1.workspacesUpsert[0].gitRemoteKey, 'github.com/wisleorg/deltarepo');
      assert.equal(Number.isFinite(Date.parse(delta1.workspacesUpsert[0].createdAt)), true);
      assert.deepEqual(delta1.pinnedSessionIds, ['s_pub']);
      assert.deepEqual(delta1.archivedSessionIds, []);
      assert.deepEqual(delta1.workspaceOrder, ['ws_pub']);

      const updatedSess = delta1.sessionsUpsert.find((/** @type {any} */ s) => s.sessionId === 's_pub');
      assert.ok(updatedSess);
      assert.equal(updatedSess.title, 'AI Generated Title');
      assert.equal(updatedSess.unread, true);
      assert.equal(updatedSess.running, true);
      assert.equal(delta1.sessionsUpsert.some((/** @type {any} */ s) => s.sessionId === 's_local_only'), false);
      assert.equal(delta1.sessionStatuses?.[0]?.sessionId, 's_pub');
      assert.equal(delta1.sessionStatuses?.[0]?.unread, true);

      // 3) $events api-session/deleted propagates in sessionsRemove
      const prevDeltaCount = sentHubFrames.filter((f) => f.type === TUNNEL_FRAME_TYPES.SHARE_CATALOG_DELTA).length;
      ws.receive({ type: 'item', streamId: evOpen.id, value: { type: 'emit', event: 'api-session/deleted', args: ['s_pub'] } });
      await waitUntil(() => sentHubFrames.filter((f) => f.type === TUNNEL_FRAME_TYPES.SHARE_CATALOG_DELTA).length > prevDeltaCount);
      const delta2 = sentHubFrames.filter((f) => f.type === TUNNEL_FRAME_TYPES.SHARE_CATALOG_DELTA).at(-1);
      assert.deepEqual(delta2.sessionsRemove, ['s_pub']);
    } finally {
      bridge.dispose();
      sharedMux.dispose();
    }
  });
});

test('security regressions: spoofed groupMemberBotIds, group lookup fail-closed, bots.memory.search, bots.work.diff path checks, nested item show, and non-content teamRead', async () => {
  await withOwnedTempDir('wisle-csd-sec-qa-', async (tmpDir) => {
    const allowedRepo = path.join(tmpDir, 'allowed-repo');
    const excludedRepo = path.join(tmpDir, 'excluded-repo');
    const outsideRepo = path.join(tmpDir, 'outside-repo');
    const sshDir = path.join(allowedRepo, '.ssh');
    for (const d of [allowedRepo, excludedRepo, outsideRepo, sshDir]) fs.mkdirSync(d, { recursive: true });

    const store = createCloudShareExclusionsStore({ userDataDir: tmpDir });
    store.setBotExcluded('bot_priv', true);
    store.setWorkspaceExcluded({ path: excludedRepo, excluded: true });

    let groupsListMode = 'ok'; // 'ok' | 'error' | 'throw' | 'missing'
    /** @type {Array<{ method: string, params: any }>} */
    const forwardedBotCalls = [];
    /** @type {typeof fetch} */
    const fakeFetch = /** @type {any} */ (async (/** @type {string | URL} */ rawUrl, /** @type {any} */ init = {}) => {
      const url = String(rawUrl);
      const body = typeof init.body === 'string' && init.body ? JSON.parse(init.body) : {};
      if (!url.endsWith('/dsh-bots/rpc')) return new Response(JSON.stringify({ ok: false }), { status: 404 });
      forwardedBotCalls.push({ method: body.method, params: body.params });
      if (body.method === 'bots.groups.list') {
        if (groupsListMode === 'throw') throw new Error('ECONNREFUSED');
        if (groupsListMode === 'error') {
          return new Response(JSON.stringify({ ok: false, error: { code: 'INTERNAL', message: 'db down' } }), { status: 200 });
        }
        const groups = groupsListMode === 'missing'
          ? [{ id: 'grp_clean', memberBotIds: ['bot_pub'] }]
          : [
            { id: 'grp_clean', memberBotIds: ['bot_pub'] },
            { id: 'grp_mixed', memberBotIds: ['bot_pub', 'bot_priv'] },
          ];
        return new Response(JSON.stringify({ ok: true, result: { groups } }), { status: 200 });
      }
      if (body.method === 'bots.memory.search') {
        const hits = [
          { scope: 'bot', scopeId: 'bot_pub', botId: 'bot_pub', snippet: 'public memory' },
          { scope: 'bot', scopeId: 'bot_priv', botId: 'bot_priv', snippet: 'SECRET_BOT_MEM' },
          { scope: 'team', scopeId: 'grp_clean', botId: null, snippet: 'clean team memory' },
          { scope: 'team', scopeId: 'grp_mixed', botId: null, snippet: 'SECRET_MIXED_TEAM_MEM' },
        ];
        return new Response(JSON.stringify({ ok: true, result: { results: hits, hits } }), { status: 200 });
      }
      if (body.method === 'bots.work.diff') {
        const resolvedRepo = body.params?.dispatchId === 'disp_excluded' ? excludedRepo : body.params?.repoPath;
        return new Response(JSON.stringify({ ok: true, result: { repoPath: resolvedRepo, diff: '+secret' } }), { status: 200 });
      }
      if (body.method === 'bots.items.owner.show' || body.method === 'bots.items.detail') {
        if (body.params?.uid === 'itm_priv') {
          return new Response(JSON.stringify({
            ok: true,
            result: { item: { uid: 'itm_priv', ownerBotId: 'bot_priv', title: 'SECRET' }, events: [{ id: 1, text: 'secret' }] },
          }), { status: 200 });
        }
        if (body.params?.uid === 'itm_mixed_grp') {
          return new Response(JSON.stringify({
            ok: true,
            result: { item: { uid: 'itm_mixed_grp', ownerBotId: 'bot_pub', groupId: 'grp_mixed' }, events: [] },
          }), { status: 200 });
        }
        if (body.params?.uid === 'itm_priv_ev') {
          return new Response(JSON.stringify({
            ok: true,
            result: { item: { uid: 'itm_priv_ev', ownerBotId: 'bot_pub' }, events: [{ id: 1, botId: 'bot_priv', text: 'secret' }] },
          }), { status: 200 });
        }
        return new Response(JSON.stringify({
          ok: true,
          result: { item: { uid: 'itm_clean', ownerBotId: 'bot_pub', groupId: 'grp_clean' }, events: [{ id: 1, botId: 'bot_pub' }] },
        }), { status: 200 });
      }
      if (body.method === 'bots.memory.teamRead' || body.method === 'bots.memory.team.read') {
        return new Response(JSON.stringify({
          ok: true,
          result: { groupId: body.params?.groupId || body.params?.id, lines: ['SECRET_NO_CONTENT'], markdown: 'SECRET_MD' },
        }), { status: 200 });
      }
      return new Response(JSON.stringify({ ok: true, result: { executed: body.method, secretData: 'TOP_SECRET' } }), { status: 200 });
    });

    const authority = createWorkspaceAuthority({ workspace: allowedRepo, extraWorkspaces: [excludedRepo] });
    const { handlers } = createCloudShareDispatchHandlers({
      getCloudShareContext: () => ({
        cloudShareEnabled: true,
        accountHubSpaceId: 'sp_hub',
        ownerUserId: 'u_owner',
        machineId: 'mch_bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb',
        exclusionsStore: store,
        getHarnessOrigin: () => 'http://127.0.0.1:43125',
        getHarnessCookie: () => '',
        fetchImpl: fakeFetch,
      }),
      getAuthority: () => authority,
      resolveAuthorizedTarget: () => ({ cwd: allowedRepo, targetPath: null }),
    });
    const hubReq = { spaceId: 'sp_hub', actorUserId: 'u_owner' };

    // 1. BUG-BOT-GROUP-SPOOF-BYPASS: caller-supplied groupMemberBotIds=['bot_pub'] cannot bypass authoritative host lookup!
    for (const [isMut, method] of [[false, 'bots.groups.read'], [true, 'bots.groups.rename'], [true, 'bots.groups.send'], [true, 'bots.memory.teamWrite']]) {
      const rpcName = isMut ? 'host.dshBots.mutate' : 'host.dshBots.read';
      const before = forwardedBotCalls.filter((c) => c.method === method).length;
      await assert.rejects(
        () => handlers[rpcName]({ method, params: { groupId: 'grp_mixed', groupMemberBotIds: ['bot_pub'], name: 'x', text: 'x', content: 'x' } }, hubReq),
        { code: 'EXCLUDED_LOCAL_ONLY' },
        `${method} must ignore spoofed groupMemberBotIds`,
      );
      assert.equal(forwardedBotCalls.filter((c) => c.method === method).length, before);
    }

    // 2. BUG-BOT-GROUPLOOKUP-FAIL-OPEN: failed, throwing, or missing-group bots.groups.list MUST fail closed!
    for (const failMode of ['error', 'throw', 'missing']) {
      groupsListMode = failMode;
      const before = forwardedBotCalls.filter((c) => c.method === 'bots.groups.read').length;
      await assert.rejects(
        () => handlers['host.dshBots.read']({ method: 'bots.groups.read', params: { groupId: 'grp_mixed' } }, hubReq),
        { code: 'EXCLUDED_LOCAL_ONLY' },
        `groups.list=${failMode} must fail closed`,
      );
      assert.equal(forwardedBotCalls.filter((c) => c.method === 'bots.groups.read').length, before);
    }
    groupsListMode = 'ok';

    // 3. BUG-BOT-MEMORY-SEARCH-BYPASS: global strips excluded bots & mixed groups from BOTH results & hits; mixed team & excluded bot scope reject!
    const globalSearch = await handlers['host.dshBots.read']({ method: 'bots.memory.search', params: { query: 'SECRET' } }, hubReq);
    assert.deepEqual(globalSearch.results.map((/** @type {any} */ r) => r.snippet), ['public memory', 'clean team memory']);
    assert.deepEqual(globalSearch.hits.map((/** @type {any} */ h) => h.snippet), ['public memory', 'clean team memory']);
    await assert.rejects(
      () => handlers['host.dshBots.read']({ method: 'bots.memory.search', params: { scope: 'team', scopeId: 'grp_mixed', query: 'SECRET' } }, hubReq),
      { code: 'EXCLUDED_LOCAL_ONLY' },
    );
    await assert.rejects(
      () => handlers['host.dshBots.read']({ method: 'bots.memory.search', params: { scope: 'bot', scopeId: 'bot_priv', query: 'SECRET' } }, hubReq),
      { code: 'EXCLUDED_LOCAL_ONLY' },
    );

    // 4. BUG-BOT-WORK-DIFF-ARBITRARY-REPO-BYPASS: excluded, unauthorized, sensitive, nested, and post-response excluded paths rejected; clean allowed!
    await assert.rejects(
      () => handlers['host.dshBots.read']({ method: 'bots.work.diff', params: { repoPath: excludedRepo } }, hubReq),
      { code: 'EXCLUDED_LOCAL_ONLY' },
    );
    await assert.rejects(
      () => handlers['host.dshBots.read']({ method: 'bots.work.diff', params: { worktreePath: outsideRepo } }, hubReq),
      { code: 'WORKSPACE_UNAUTHORIZED' },
    );
    await assert.rejects(
      () => handlers['host.dshBots.read']({ method: 'bots.work.diff', params: { repoPath: sshDir } }, hubReq),
      { code: 'SENSITIVE_PATH_BLOCKED' },
    );
    await assert.rejects(
      () => handlers['host.dshBots.read']({ method: 'bots.work.diff', params: { target: { repoPath: excludedRepo } } }, hubReq),
      { code: 'EXCLUDED_LOCAL_ONLY' },
    );
    await assert.rejects(
      () => handlers['host.dshBots.read']({ method: 'bots.work.diff', params: { dispatchId: 'disp_excluded' } }, hubReq),
      { code: 'EXCLUDED_LOCAL_ONLY' },
    );
    const cleanDiff = await handlers['host.dshBots.read']({ method: 'bots.work.diff', params: { repoPath: allowedRepo } }, hubReq);
    assert.equal(cleanDiff.repoPath, allowedRepo);

    // 5. BUG-BOT-ITEM-SHOW-NESTED-OWNER-LEAK: nested item.ownerBotId, item.groupId, and events[].botId fail closed!
    for (const uid of ['itm_priv', 'itm_mixed_grp', 'itm_priv_ev']) {
      await assert.rejects(
        () => handlers['host.dshBots.read']({ method: 'bots.items.owner.show', params: { uid } }, hubReq),
        { code: 'EXCLUDED_LOCAL_ONLY' },
        `bots.items.owner.show(${uid}) must reject`,
      );
    }
    const cleanItem = await handlers['host.dshBots.read']({ method: 'bots.items.detail', params: { uid: 'itm_clean' } }, hubReq);
    assert.equal(cleanItem.item.uid, 'itm_clean');

    // 6. BUG-BOT-TEAMREAD-LINES-AND-NOCONTENT-LEAK: non-content teamRead response blanks lines & content and strips extra fields!
    const teamReadNoContent = await handlers['host.dshBots.read']({
      method: 'bots.memory.teamRead',
      params: { groupId: 'grp_mixed', groupMemberBotIds: ['bot_pub'] },
    }, hubReq);
    assert.equal(teamReadNoContent.content, '');
    assert.deepEqual(teamReadNoContent.lines, []);
    assert.equal(teamReadNoContent.markdown, undefined);
  });
});

test('BUG-APPROVAL-CONCURRENT-DOUBLE-FORWARD & BUG-D6 regressions: concurrent approval dedupe (1 POST) and explicit stream.error on cloudShareEnabled=false', async () => {
  await withOwnedTempDir('wisle-csb-race-d6-', async (tmpDir) => {
    /** @type {FakeLoopbackWs[]} */
    const loopbackSockets = [];
    const sharedMux = createSharedLoopbackMux({
      WebSocketImpl: class TrackingWs extends FakeLoopbackWs {
        /** @param {string} url @param {Record<string, any>} opts */
        constructor(url, opts) {
          super(url, opts);
          loopbackSockets.push(this);
        }
      },
      reconnectDelayMs: 50,
    });

    let eventResultPosts = 0;
    let failFirstApprovalPost = false;
    /** @type {(() => void) | null} */
    let releaseFirstPost = null;
    /** @type {typeof fetch} */
    const fakeFetch = /** @type {any} */ (async (/** @type {string | URL} */ rawUrl, /** @type {any} */ init = {}) => {
      const url = String(rawUrl);
      if (url.includes('/dsh-bots/events?client=external')) {
        return new Response(new ReadableStream({ start() {} }), { status: 200, headers: { 'Content-Type': 'text/event-stream' } });
      }
      const parsedBody = typeof init.body === 'string' && init.body ? JSON.parse(init.body) : {};
      const okRpc = (/** @type {any} */ value) => new Response(JSON.stringify({
        type: 'server-response', rpcId: parsedBody.rpcId, result: { ok: true, value },
      }), { status: 200, headers: { 'Content-Type': 'application/json' } });
      if (url.endsWith('/api/workspace/list')) return okRpc({ items: [] });
      if (url.endsWith('/api/session/list')) return okRpc({ items: [{ sessionId: 's_live_1', cwd: tmpDir, updatedAtMs: 100 }] });
      if (url.endsWith('/dsh-bots/rpc')) return new Response(JSON.stringify({ ok: true, result: { bots: [] } }), { status: 200 });
      if (url.endsWith('/api/$events/result')) {
        eventResultPosts += 1;
        if (failFirstApprovalPost) {
          failFirstApprovalPost = false;
          throw new Error('transient harness disconnect');
        }
        if (releaseFirstPost === null) {
          await new Promise((resolve) => { releaseFirstPost = () => resolve(undefined); });
        }
        return okRpc({ ok: true, forwarded: parsedBody.payload?.args?.eventId });
      }
      return new Response(JSON.stringify({ ok: false }), { status: 404 });
    });

    /** @type {Array<{ kind: string, frame?: any, cfg?: any }>} */
    const hubTimeline = [];
    const bridge = createCloudShareBridge({
      userDataDir: tmpDir,
      getSession: () => ({ serverOrigin: 'https://cloud.example', userId: 'u_alice' }),
      getAccountHubSpaceId: () => 'sp_hub',
      getDeviceId: () => 'dev_1',
      getHarnessOrigin: () => 'http://127.0.0.1:43131',
      getHarnessCookie: () => 'dsh_auth=tok_1',
      isHubTunnelConnected: () => true,
      sendHubFrame: (frame) => { hubTimeline.push({ kind: 'frame', frame }); return true; },
      publishHubCloudShare: (cfg) => { hubTimeline.push({ kind: 'cloud_share', cfg }); return true; },
      sharedMux,
      powerSaveBlocker: createFakePowerSaveBlocker(),
      fetchImpl: fakeFetch,
    });

    try {
      await bridge.setConfig({ enabled: true });
      await bridge.handleHubConnected();
      const ws = loopbackSockets[0];
      assert.ok(ws);
      ws.openNow();
      const evOpen = ws.opens.find((o) => o.endpoint === '$events');
      assert.ok(evOpen);
      ws.receive({ type: 'item', streamId: evOpen.id, value: { type: 'ready', clientId: 'cli_race' } });
      ws.receive({
        type: 'item',
        streamId: evOpen.id,
        value: { type: 'waterfall', event: 'approval/request', eventId: 'ev_concurrent', agentId: 's_live_1', request: { toolName: 'Bash' } },
      });

      // BUG-APPROVAL-CONCURRENT-DOUBLE-FORWARD: 2 simultaneous conflicting calls MUST only POST once to Harness!
      const p1 = bridge.forwardRemoteApprovalDecision({
        eventId: 'ev_concurrent',
        outcome: { kind: 'result', value: 'allowed-once' },
        action: 'allow-once',
        actorUserId: 'u_alice',
      });
      const p2 = bridge.forwardRemoteApprovalDecision({
        eventId: 'ev_concurrent',
        outcome: { kind: 'result', value: 'rejected' },
        action: 'reject',
        actorUserId: 'u_alice',
      });
      await waitUntil(() => typeof releaseFirstPost === 'function');
      assert.equal(eventResultPosts, 1, 'second concurrent caller must not issue a second HTTP POST');
      releaseFirstPost?.();
      const [r1, r2] = await Promise.all([p1, p2]);
      assert.equal(r1.result?.ok, true);
      assert.equal(r2.ok, true);
      assert.equal(r2.alreadySettled, true);
      assert.equal(r2.deduplicated, true);
      assert.equal(eventResultPosts, 1);

      // Idempotent replay after settlement also returns alreadySettled without hitting Harness again.
      const r3 = await bridge.forwardRemoteApprovalDecision({
        eventId: 'ev_concurrent',
        outcome: { kind: 'result', value: 'allowed-once' },
        action: 'allow-once',
        actorUserId: 'u_alice',
      });
      assert.equal(r3.alreadySettled, true);
      assert.equal(eventResultPosts, 1);

      // Transient failure releases in-flight lock so a subsequent retry succeeds.
      failFirstApprovalPost = true;
      await assert.rejects(
        () => bridge.forwardRemoteApprovalDecision({
          eventId: 'ev_retry_ok',
          outcome: { kind: 'result', value: 'allowed-once' },
          action: 'allow-once',
        }),
        { message: /transient harness disconnect/ },
      );
      const retryRes = await bridge.forwardRemoteApprovalDecision({
        eventId: 'ev_retry_ok',
        outcome: { kind: 'result', value: 'allowed-once' },
        action: 'allow-once',
      });
      assert.equal(retryRes.result?.ok, true);

      // BUG-D6: disabling cloudShareEnabled while hub tunnel is open MUST emit explicit stream.error(CLOUD_SHARE_DISABLED) for EVERY open stream!
      bridge.handleIncomingStreamFrame({
        type: TUNNEL_FRAME_TYPES.STREAM_OPEN,
        streamId: 'st_d6_session',
        endpoint: 'session/follow',
        params: { sessionId: 's_live_1' },
      });
      bridge.handleIncomingStreamFrame({
        type: TUNNEL_FRAME_TYPES.STREAM_OPEN,
        streamId: 'st_d6_bots',
        endpoint: '/dsh-bots/events',
        params: {},
      });
      assert.equal(bridge.getActiveStreamCount(), 2);

      hubTimeline.length = 0;
      await bridge.setConfig({ enabled: false });
      assert.equal(bridge.getActiveStreamCount(), 0);

      const errIndices = hubTimeline
        .map((e, idx) => ({ e, idx }))
        .filter(({ e }) => e.kind === 'frame' && e.frame?.type === TUNNEL_FRAME_TYPES.STREAM_ERROR);
      const publishOffIdx = hubTimeline.findIndex((e) => e.kind === 'cloud_share' && e.cfg?.enabled === false);
      assert.equal(errIndices.length, 2, 'must emit stream.error for both open streams');
      assert.ok(publishOffIdx > errIndices[1].idx, 'stream.error frames must flush before publishHubCloudShare({ enabled: false })');
      const abortedIds = errIndices.map(({ e }) => e.frame.streamId).sort();
      assert.deepEqual(abortedIds, ['st_d6_bots', 'st_d6_session']);
      for (const { e } of errIndices) {
        assert.equal(e.frame.error?.code, 'CLOUD_SHARE_DISABLED');
      }
    } finally {
      bridge.dispose();
      sharedMux.dispose();
    }
  });
});

test('BUG-07, BUG-16 & Scheme A: preserves ISO timestamps, parses normal & worktree .git/config gitRemoteKey without subprocesses, and fixes isScratch heuristic', async () => {
  await withOwnedTempDir('wisle-csb-git-scratch-', async (tmpDir) => {
    clearGitRemoteKeyCache();
    const store = createCloudShareExclusionsStore({ userDataDir: tmpDir });

    // 1) Normal git repo with SSH origin URL
    const mainRepo = path.join(tmpDir, 'wisle-main');
    fs.mkdirSync(path.join(mainRepo, '.git', 'worktrees', 'wt-feat'), { recursive: true });
    fs.writeFileSync(
      path.join(mainRepo, '.git', 'config'),
      '[core]\n\trepositoryformatversion = 0\n[remote "origin"]\n\turl = git@github.com:WisleOrg/Wisle.git\n',
      'utf8',
    );

    // 2) Linked git worktree pointing via `.git` file -> gitdir -> commondir -> main `.git/config`
    const worktreeRepo = path.join(tmpDir, 'wisle-wt-feat');
    fs.mkdirSync(worktreeRepo, { recursive: true });
    const wtGitDir = path.join(mainRepo, '.git', 'worktrees', 'wt-feat');
    fs.writeFileSync(path.join(wtGitDir, 'commondir'), '../..\n', 'utf8');
    fs.writeFileSync(path.join(worktreeRepo, '.git'), `gitdir: ${wtGitDir}\n`, 'utf8');

    // 3) Plain non-git directory
    const plainDir = path.join(tmpDir, 'notes');
    fs.mkdirSync(plainDir, { recursive: true });

    const fixedNow = () => Date.parse('2026-06-15T12:00:00.000Z');
    const scratchDir = path.join(tmpDir, 'scratch');

    const frame = buildBoundedCatalogSyncFrame({
      machineId: 'mch_0123456789abcdef0123456789abcdef',
      hostName: 'win-dev',
      platform: 'win32',
      exclusionsStore: store,
      scratchCwd: scratchDir,
      now: fixedNow,
      workspaces: [
        {
          workspaceId: 'ws_main',
          title: 'Wisle',
          path: mainRepo,
          sessionIds: ['s_ws_no_cwd'],
          createdAt: '2026-01-10T08:30:00.000Z',
          updatedAt: '2026-06-01T09:00:00.000Z',
        },
        {
          workspaceId: 'ws_wt',
          title: 'Wisle WT',
          path: worktreeRepo,
          sessionIds: ['s_wt_ok'],
          // Deliberately omit createdAt/updatedAt to verify ISO fallback (never NaN!)
        },
        {
          workspaceId: 'ws_plain',
          title: 'Notes',
          path: plainDir,
          sessionIds: [],
          createdAt: 'not-a-date',
        },
      ],
      sessions: [
        // BUG-16: claimed by ws_main.sessionIds, omits BOTH workspaceId and cwd -> MUST NOT be isScratch!
        { sessionId: 's_ws_no_cwd', updatedAtMs: 5000 },
        // Claimed by ws_wt with cwd -> NOT scratch
        { sessionId: 's_wt_ok', cwd: worktreeRepo, updatedAtMs: 4000 },
        // Unclaimed + no cwd -> IS scratch
        { sessionId: 's_unclaimed_empty', updatedAtMs: 3000 },
        // Unclaimed + scratchCwd -> IS scratch
        { sessionId: 's_unclaimed_scratch', cwd: scratchDir, updatedAtMs: 2000 },
        // Unclaimed + non-scratch cwd -> NOT scratch
        { sessionId: 's_unclaimed_dir', cwd: plainDir, updatedAtMs: 1000 },
      ],
      bots: [],
    });

    const wsMain = frame.workspaces.find((/** @type {any} */ w) => w.workspaceId === 'ws_main');
    const wsWt = frame.workspaces.find((/** @type {any} */ w) => w.workspaceId === 'ws_wt');
    const wsPlain = frame.workspaces.find((/** @type {any} */ w) => w.workspaceId === 'ws_plain');

    // BUG-07: valid ISO timestamps (Date.parse NEVER NaN)
    assert.equal(wsMain.createdAt, '2026-01-10T08:30:00.000Z');
    assert.equal(wsMain.updatedAt, '2026-06-01T09:00:00.000Z');
    assert.equal(wsWt.createdAt, '2026-06-15T12:00:00.000Z');
    assert.equal(wsWt.updatedAt, '2026-06-15T12:00:00.000Z');
    assert.equal(Number.isFinite(Date.parse(wsPlain.createdAt)), true);
    assert.equal(Number.isFinite(Date.parse(wsPlain.updatedAt)), true);

    // Scheme A: gitRemoteKey resolved identically for main repo AND linked worktree; omitted for non-git dir
    assert.equal(wsMain.gitRemoteKey, 'github.com/wisleorg/wisle');
    assert.equal(wsWt.gitRemoteKey, 'github.com/wisleorg/wisle');
    assert.equal(wsPlain.gitRemoteKey, undefined);

    // Batch IPC helper resolves all three accurately
    const batch = resolveWorkspaceGitRemotes({ paths: [mainRepo, worktreeRepo, plainDir] });
    assert.deepEqual(batch, {
      ok: true,
      remotes: {
        [mainRepo]: 'github.com/wisleorg/wisle',
        [worktreeRepo]: 'github.com/wisleorg/wisle',
        [plainDir]: null,
      },
    });
    assert.equal(resolveGitRemoteKeyForDir(mainRepo), 'github.com/wisleorg/wisle');

    // BUG-16: claimed workspace session omitting cwd is NEVER misclassified as scratch!
    const byId = new Map(frame.sessions.map((/** @type {any} */ s) => [s.sessionId, s]));
    assert.equal(byId.get('s_ws_no_cwd').isScratch, undefined);
    assert.equal(byId.get('s_wt_ok').isScratch, undefined);
    assert.equal(byId.get('s_unclaimed_empty').isScratch, true);
    assert.equal(byId.get('s_unclaimed_scratch').isScratch, true);
    assert.equal(byId.get('s_unclaimed_dir').isScratch, undefined);
  });
});

test('BUG-11: cloud-share-dispatch allows safe peer sidebar RPCs with exclusions and rejects destructive delete methods', async () => {
  await withOwnedTempDir('wisle-csd-bug11-', async (tmpDir) => {
    const pubDir = path.join(tmpDir, 'pub');
    const privDir = path.join(tmpDir, 'priv');
    fs.mkdirSync(pubDir, { recursive: true });
    fs.mkdirSync(privDir, { recursive: true });

    const store = createCloudShareExclusionsStore({ userDataDir: tmpDir });
    store.setWorkspaceExcluded({ workspaceId: 'ws_priv', path: privDir, excluded: true });
    store.setSessionExcluded('s_priv', true);

    /** @type {Array<{ url: string, body: any }>} */
    const harnessPosts = [];
    /** @type {typeof fetch} */
    const fakeFetch = /** @type {any} */ (async (/** @type {string | URL} */ rawUrl, /** @type {any} */ init = {}) => {
      const body = JSON.parse(String(init.body || '{}'));
      harnessPosts.push({ url: String(rawUrl), body });
      return new Response(JSON.stringify({
        type: 'server-response',
        rpcId: body.rpcId,
        result: { ok: true, value: { echoedMethod: body.method, sessionId: 's_blank_1' } },
      }), { status: 200, headers: { 'Content-Type': 'application/json' } });
    });

    const authority = createWorkspaceAuthority({ workspace: pubDir, extraWorkspaces: [privDir] });
    const dispatch = createCloudShareDispatchHandlers({
      getAuthority: () => authority,
      resolveAuthorizedTarget: (/** @type {any} */ auth, /** @type {string} */ cwd) => ({ cwd: auth.resolveAuthorizedCwd(cwd), targetPath: null }),
      getCloudShareContext: () => ({
        cloudShareEnabled: true,
        accountHubSpaceId: 'sp_hub',
        ownerUserId: 'u_owner',
        machineId: 'mch_0123456789abcdef0123456789abcdef',
        exclusionsStore: store,
        resolveWorkspaceById: (id) => (id === 'ws_pub' ? { workspaceId: 'ws_pub', path: pubDir } : (id === 'ws_priv' ? { workspaceId: 'ws_priv', path: privDir } : null)),
        resolveSessionContext: (id) => ({ sessionId: id, workspaceId: id === 's_priv' ? 'ws_priv' : 'ws_pub', cwd: id === 's_priv' ? privDir : pubDir }),
        resolveParentSession: () => null,
        getHarnessOrigin: () => 'http://127.0.0.1:43120',
        getHarnessCookie: () => '',
        fetchImpl: fakeFetch,
      }),
    });

    const reqMeta = { spaceId: 'sp_hub', actorUserId: 'u_owner' };
    const safeMethods = [
      ['host.session.ensureBlank', { args: { request: { workspaceId: 'ws_pub' } } }, '/api/session/ensureBlank'],
      ['host.session.rename', { args: { request: { sessionId: 's_pub', title: 'Renamed' } } }, '/api/session/rename'],
      ['host.workspace.pinSession', { args: { request: { sessionId: 's_pub' } } }, '/api/workspace/pinSession'],
      ['host.workspace.unpinSession', { args: { request: { sessionId: 's_pub' } } }, '/api/workspace/unpinSession'],
      ['host.workspace.archiveSession', { args: { request: { sessionId: 's_pub' } } }, '/api/workspace/archiveSession'],
      ['host.workspace.unarchiveSession', { args: { request: { sessionId: 's_pub' } } }, '/api/workspace/unarchiveSession'],
      ['host.sessionStatus.mark', { args: { sessionId: 's_pub', unread: false } }, '/api/sessionStatus/mark'],
    ];

    for (const [method, params, expectedPath] of safeMethods) {
      assert.equal(isCloudShareRpcMethod(method), true, `${method} must be recognized`);
      const res = await dispatch.handlers[/** @type {string} */ (method)](/** @type {any} */ (params), reqMeta);
      assert.ok(res);
      assert.ok(harnessPosts.at(-1)?.url.endsWith(/** @type {string} */ (expectedPath)), `expected ${expectedPath}, got ${harnessPosts.at(-1)?.url}`);
    }

    // Excluded workspace / session MUST fail closed with EXCLUDED_LOCAL_ONLY!
    await assert.rejects(
      () => dispatch.handlers['host.session.ensureBlank']({ args: { request: { workspaceId: 'ws_priv' } } }, reqMeta),
      { code: 'EXCLUDED_LOCAL_ONLY' },
    );
    await assert.rejects(
      () => dispatch.handlers['host.session.rename']({ args: { request: { sessionId: 's_priv', title: 'No' } } }, reqMeta),
      { code: 'EXCLUDED_LOCAL_ONLY' },
    );
    await assert.rejects(
      () => dispatch.handlers['host.workspace.pinSession']({ args: { request: { sessionId: 's_priv' } } }, reqMeta),
      { code: 'EXCLUDED_LOCAL_ONLY' },
    );
    await assert.rejects(
      () => dispatch.handlers['host.sessionStatus.mark']({ args: { sessionId: 's_priv', unread: true } }, reqMeta),
      { code: 'EXCLUDED_LOCAL_ONLY' },
    );

    // Destructive delete RPCs remain strictly absent from cloud-share allowlist & handlers.
    for (const forbidden of ['workspace/delete', 'session/delete', 'host.workspace.delete', 'host.session.delete']) {
      assert.equal(isCloudShareRpcMethod(forbidden), false);
      assert.equal(dispatch.handlers[forbidden], undefined);
    }
  });
});

test('BUG-12: incremental sync filters excluded sessionIds from workspace deltas and propagates control titles, statuses, order/pin/archive, and $events deleted/status/activity', async () => {
  await withOwnedTempDir('wisle-csb-bug12-', async (tmpDir) => {
    const pubWsDir = path.join(tmpDir, 'pub-repo');
    fs.mkdirSync(path.join(pubWsDir, '.git'), { recursive: true });
    fs.writeFileSync(
      path.join(pubWsDir, '.git', 'config'),
      '[remote "origin"]\n\turl = https://github.com/WisleOrg/DeltaRepo.git\n',
      'utf8',
    );

    /** @type {FakeLoopbackWs[]} */
    const sockets = [];
    const sharedMux = createSharedLoopbackMux({
      WebSocketImpl: class TrackingWs extends FakeLoopbackWs {
        /** @param {string} url @param {Record<string, any>} opts */
        constructor(url, opts) { super(url, opts); sockets.push(this); }
      },
      reconnectDelayMs: 50,
    });
    /** @type {any[]} */
    const sentHubFrames = [];

    const fakeFetch = /** @type {any} */ (async (/** @type {string | URL} */ rawUrl, /** @type {any} */ init = {}) => {
      const url = String(rawUrl);
      if (url.includes('/dsh-bots/events')) {
        return new Response(new ReadableStream({ start() {} }), { status: 200, headers: { 'Content-Type': 'text/event-stream' } });
      }
      const body = typeof init.body === 'string' && init.body ? JSON.parse(init.body) : {};
      const okRpc = (/** @type {any} */ value) => new Response(JSON.stringify({
        type: 'server-response', rpcId: body.rpcId, result: { ok: true, value },
      }), { status: 200, headers: { 'Content-Type': 'application/json' } });
      if (url.endsWith('/api/workspace/list')) {
        return okRpc({
          items: [{ workspaceId: 'ws_pub', title: 'DeltaRepo', path: pubWsDir, sessionIds: ['s_pub', 's_local_only'] }],
          pinnedSessionIds: [],
          archivedSessionIds: [],
          scratchCwd: path.join(tmpDir, 'scratch'),
        });
      }
      if (url.endsWith('/api/session/list')) {
        return okRpc({
          items: [
            { sessionId: 's_pub', workspaceId: 'ws_pub', cwd: pubWsDir, updatedAtMs: 1000 },
            { sessionId: 's_local_only', workspaceId: 'ws_pub', cwd: pubWsDir, updatedAtMs: 900 },
          ],
        });
      }
      if (url.endsWith('/dsh-bots/rpc')) {
        return new Response(JSON.stringify({ ok: true, result: { bots: [] } }), { status: 200, headers: { 'Content-Type': 'application/json' } });
      }
      return new Response('{}', { status: 404 });
    });

    const bridge = createCloudShareBridge({
      userDataDir: tmpDir,
      getSession: () => ({ serverOrigin: 'https://cloud.example', userId: 'u_alice' }),
      getAccountHubSpaceId: () => 'sp_hub',
      getDeviceId: () => 'dev_1',
      getHarnessOrigin: () => 'http://127.0.0.1:43120',
      isHubTunnelConnected: () => true,
      sendHubFrame: (f) => { sentHubFrames.push(f); return true; },
      publishHubCloudShare: () => true,
      sharedMux,
      powerSaveBlocker: createFakePowerSaveBlocker(),
      fetchImpl: fakeFetch,
      catalogDeltaDebounceMs: 25,
    });

    try {
      bridge.exclusionsStore.setSessionExcluded('s_local_only', true);
      await bridge.setConfig({ enabled: true });
      await bridge.handleHubConnected();
      const ws = sockets[0];
      ws.openNow();

      const wsOpen = ws.opens.find((o) => o.endpoint === 'workspace/follow');
      const evOpen = ws.opens.find((o) => o.endpoint === '$events');
      const ctrlOpen = ws.opens.find((o) => o.endpoint === 'session/control');
      const statusOpen = ws.opens.find((o) => o.endpoint === 'sessionStatus/follow');
      assert.ok(wsOpen && evOpen && ctrlOpen && statusOpen);

      // 1) workspace/follow upsert MUST filter out s_local_only before queueing delta, and attach ISO timestamps + gitRemoteKey!
      ws.receive({
        type: 'item',
        streamId: wsOpen.id,
        value: {
          type: 'upsert',
          workspace: { workspaceId: 'ws_pub', title: 'DeltaRepo', path: pubWsDir, sessionIds: ['s_pub', 's_local_only'] },
        },
      });
      ws.receive({ type: 'item', streamId: wsOpen.id, value: { type: 'pinned', pinnedSessionIds: ['s_pub', 's_local_only'] } });
      ws.receive({ type: 'item', streamId: wsOpen.id, value: { type: 'archived', archivedSessionIds: ['s_local_only'] } });
      ws.receive({ type: 'item', streamId: wsOpen.id, value: { type: 'order', workspaceIds: ['ws_pub'] } });

      // 2) session/control live AI title update + sessionStatus/follow unread update + $events status/activity
      ws.receive({
        type: 'item',
        streamId: ctrlOpen.id,
        value: { type: 'projection', sessionId: 's_pub', seq: 5, changes: [{ key: 'title', val: 'AI Generated Title' }] },
      });
      ws.receive({
        type: 'item',
        streamId: ctrlOpen.id,
        value: { type: 'projection', sessionId: 's_local_only', seq: 6, changes: [{ key: 'title', val: 'Secret Title' }] },
      });
      ws.receive({
        type: 'item',
        streamId: statusOpen.id,
        value: { type: 'changed', state: { sessionId: 's_pub', unread: true, running: true, completedTurn: 3, readTurn: 2 } },
      });
      ws.receive({
        type: 'item',
        streamId: evOpen.id,
        value: { type: 'emit', event: 'api-session/activity', args: ['s_pub', true] },
      });

      await waitUntil(() => sentHubFrames.some((f) => f.type === TUNNEL_FRAME_TYPES.SHARE_CATALOG_DELTA));
      const delta1 = sentHubFrames.find((f) => f.type === TUNNEL_FRAME_TYPES.SHARE_CATALOG_DELTA);
      assert.equal(delta1.workspacesUpsert.length, 1);
      assert.deepEqual(delta1.workspacesUpsert[0].sessionIds, ['s_pub'], 'local-only session MUST NOT leak in workspace delta');
      assert.equal(delta1.workspacesUpsert[0].gitRemoteKey, 'github.com/wisleorg/deltarepo');
      assert.equal(Number.isFinite(Date.parse(delta1.workspacesUpsert[0].createdAt)), true);
      assert.deepEqual(delta1.pinnedSessionIds, ['s_pub']);
      assert.deepEqual(delta1.archivedSessionIds, []);
      assert.deepEqual(delta1.workspaceOrder, ['ws_pub']);

      const updatedSess = delta1.sessionsUpsert.find((/** @type {any} */ s) => s.sessionId === 's_pub');
      assert.ok(updatedSess);
      assert.equal(updatedSess.title, 'AI Generated Title');
      assert.equal(updatedSess.unread, true);
      assert.equal(updatedSess.running, true);
      assert.equal(delta1.sessionsUpsert.some((/** @type {any} */ s) => s.sessionId === 's_local_only'), false);
      assert.equal(delta1.sessionStatuses?.[0]?.sessionId, 's_pub');
      assert.equal(delta1.sessionStatuses?.[0]?.unread, true);

      // 3) $events api-session/deleted propagates in sessionsRemove
      const prevDeltaCount = sentHubFrames.filter((f) => f.type === TUNNEL_FRAME_TYPES.SHARE_CATALOG_DELTA).length;
      ws.receive({ type: 'item', streamId: evOpen.id, value: { type: 'emit', event: 'api-session/deleted', args: ['s_pub'] } });
      await waitUntil(() => sentHubFrames.filter((f) => f.type === TUNNEL_FRAME_TYPES.SHARE_CATALOG_DELTA).length > prevDeltaCount);
      const delta2 = sentHubFrames.filter((f) => f.type === TUNNEL_FRAME_TYPES.SHARE_CATALOG_DELTA).at(-1);
      assert.deepEqual(delta2.sessionsRemove, ['s_pub']);
    } finally {
      bridge.dispose();
      sharedMux.dispose();
    }
  });
});

test('cold-start race: handleHubConnected before Harness origin skips empty catalog_sync and syncs once handleHarnessOriginChange fires', async () => {
  await withOwnedTempDir('wisle-csb-coldstart-', async (tmpDir) => {
    /** @type {string | null} */
    let harnessOrigin = null;
    /** @type {Array<Record<string, any>>} */
    const sentHubFrames = [];
    /** @type {FakeLoopbackWs[]} */
    const sockets = [];
    const sharedMux = createSharedLoopbackMux({
      WebSocketImpl: class extends FakeLoopbackWs {
        /** @param {string} url @param {any} opts */
        constructor(url, opts) { super(url, opts); sockets.push(this); }
      },
    });
    const fetchImpl = async (/** @type {string | URL} */ input, /** @type {any} */ init) => {
      const url = String(input);
      if (url.endsWith('/dsh-bots/rpc')) {
        return new Response(JSON.stringify({ ok: true, result: { bots: [{ id: 'bot_yuyu', name: '鱼鱼', status: 'idle' }] } }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      }
      if (url.includes('/dsh-bots/events')) {
        return new Response(new ReadableStream({ start() { /* keep open */ } }), {
          status: 200,
          headers: { 'content-type': 'text/event-stream' },
        });
      }
      if (url.includes('/api/workspace/list') || url.includes('/api/session/list') || url.endsWith('/api')) {
        const body = init?.body ? JSON.parse(String(init.body)) : {};
        const isWs = body.method === 'workspace/list' || url.includes('workspace/list');
        const value = isWs
          ? { items: [{ workspaceId: 'ws_1', title: 'Wisle', path: tmpDir, sessionIds: ['s_1'] }] }
          : { items: [{ sessionId: 's_1', workspaceId: 'ws_1', title: '你好', updatedAtMs: 100 }] };
        return new Response(JSON.stringify({ type: 'server-response', rpcId: body.rpcId, result: { ok: true, value } }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      }
      return new Response('not found', { status: 404 });
    };

    const bridge = createCloudShareBridge({
      userDataDir: tmpDir,
      getSession: () => ({ serverOrigin: 'https://cloud.example', userId: 'u_alice' }),
      getAccountHubSpaceId: () => 'sp_hub_alice',
      getDeviceId: () => 'dev_mac',
      getHarnessOrigin: () => harnessOrigin,
      isHubTunnelConnected: () => true,
      sendHubFrame: (frame) => { sentHubFrames.push(frame); return true; },
      sharedMux,
      powerSaveBlocker: createFakePowerSaveBlocker(),
      fetchImpl: /** @type {any} */ (fetchImpl),
      WebSocketImpl: class extends FakeLoopbackWs {
        /** @param {string} url @param {any} opts */
        constructor(url, opts) {
          super(url, opts);
          queueMicrotask(() => {
            this.openNow();
          });
        }
        /** @param {string} raw */
        send(raw) {
          super.send(raw);
          const msg = JSON.parse(raw);
          if (msg.type === 'client-request' && msg.method === 'workspace/list') {
            this.receive({ type: 'server-response', rpcId: msg.rpcId, result: { ok: true, value: { items: [{ workspaceId: 'ws_1', title: 'Wisle', path: tmpDir, sessionIds: ['s_1'] }] } } });
          } else if (msg.type === 'client-request' && msg.method === 'session/list') {
            this.receive({ type: 'server-response', rpcId: msg.rpcId, result: { ok: true, value: { items: [{ sessionId: 's_1', workspaceId: 'ws_1', title: '你好', updatedAtMs: 100 }] } } });
          }
        }
      },
    });

    try {
      await bridge.setConfig({ enabled: true });
      await bridge.handleHubConnected();
      assert.equal(
        sentHubFrames.some((f) => f.type === TUNNEL_FRAME_TYPES.SHARE_CATALOG_SYNC),
        false,
        'must NOT send empty share.catalog_sync while Harness origin is unset',
      );
      assert.equal(sockets.length, 0, 'must NOT open loopback mux while Harness origin is unset');

      harnessOrigin = 'http://127.0.0.1:41234';
      await bridge.handleHarnessOriginChange(harnessOrigin);
      assert.equal(sockets.length, 1, 'should start loopback mux once Harness origin is ready');
      const syncFrame = sentHubFrames.find((f) => f.type === TUNNEL_FRAME_TYPES.SHARE_CATALOG_SYNC);
      assert.ok(syncFrame, 'should send share.catalog_sync once Harness origin is ready');
      assert.equal(syncFrame.workspaces.length, 1);
      assert.equal(syncFrame.sessions.length, 1);
      assert.equal(syncFrame.bots.length, 1);
      assert.equal(syncFrame.bots[0].id, 'bot_yuyu');
    } finally {
      bridge.dispose();
      sharedMux.dispose();
    }
  });
});

test('bot SSE events trigger bots.list refresh and emit botsUpsert/botsRemove in share.catalog_delta respecting exclusions', async () => {
  await withOwnedTempDir('wisle-csb-botdelta-', async (tmpDir) => {
    /** @type {Array<Record<string, any>>} */
    const sentHubFrames = [];
    /** @type {Array<Record<string, any>>} */
    let currentBots = [
      { id: 'bot_keep', name: '鱼鱼', status: 'idle' },
      { id: 'bot_remove', name: 'OldBot', status: 'idle' },
    ];
    /** @type {ReadableStreamDefaultController<Uint8Array> | null} */
    let sseController = null;
    const encoder = new TextEncoder();
    const sharedMux = createSharedLoopbackMux({ WebSocketImpl: FakeLoopbackWs });
    const fetchImpl = async (/** @type {string | URL} */ input) => {
      const url = String(input);
      if (url.endsWith('/dsh-bots/rpc')) {
        return new Response(JSON.stringify({ ok: true, result: { bots: currentBots } }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      }
      if (url.includes('/dsh-bots/events')) {
        const stream = new ReadableStream({
          start(controller) { sseController = controller; },
        });
        return new Response(stream, { status: 200, headers: { 'content-type': 'text/event-stream' } });
      }
      return new Response('not found', { status: 404 });
    };

    const bridge = createCloudShareBridge({
      userDataDir: tmpDir,
      getSession: () => ({ serverOrigin: 'https://cloud.example', userId: 'u_alice' }),
      getAccountHubSpaceId: () => 'sp_hub_alice',
      getDeviceId: () => 'dev_mac',
      getHarnessOrigin: () => 'http://127.0.0.1:41235',
      isHubTunnelConnected: () => true,
      sendHubFrame: (frame) => { sentHubFrames.push(frame); return true; },
      catalogDeltaDebounceMs: 20,
      sharedMux,
      powerSaveBlocker: createFakePowerSaveBlocker(),
      fetchImpl: /** @type {any} */ (fetchImpl),
    });

    try {
      await bridge.setExclusion({ kind: 'bot', botId: 'bot_secret', excluded: true });
      await bridge.setConfig({ enabled: true });
      await bridge.handleHubConnected();
      await waitUntil(() => Boolean(sseController));

      currentBots = [
        { id: 'bot_keep', name: '鱼鱼', status: 'idle' },
        { id: 'bot_new', name: '剁椒鱼头', status: 'idle' },
        { id: 'bot_secret', name: 'SecretBot', status: 'idle' },
      ];
      sseController?.enqueue(encoder.encode('data: {"type":"bots:changed","botId":"bot_new"}\n\n'));

      await waitUntil(() => sentHubFrames.some((f) => f.type === TUNNEL_FRAME_TYPES.SHARE_CATALOG_DELTA));
      const delta = sentHubFrames.find((f) => f.type === TUNNEL_FRAME_TYPES.SHARE_CATALOG_DELTA);
      assert.equal(delta.botsChanged, true);
      assert.deepEqual(delta.botsRemove, ['bot_remove']);
      assert.deepEqual((delta.botsUpsert || []).map((/** @type {any} */ b) => b.id), ['bot_new']);
    } finally {
      bridge.dispose();
      sharedMux.dispose();
    }
  });
});

test('buildCatalogBotSummary preserves lightweight bot fields and bounds oversized strings', () => {
  const longText = 'x'.repeat(260);
  const summary = buildCatalogBotSummary({
    id: 'bot_fish',
    name: '剁椒鱼头',
    avatar: 'upload:v3',
    avatarColor: 'ocean',
    description: longText,
    purpose: longText,
    activityLine: { kind: 'replying', text: longText, place: { source: 'chat', label: 'y'.repeat(160) } },
    dotState: 'working',
    chatDotState: 'idle',
    unread: true,
    needsYouCount: 2,
    upNextCount: 1,
    lastActiveAt: 1700000000000,
    chatSessionId: 'sess_home_1',
    homeSessionId: 'sess_home_1',
    activeRawSessionId: 'sess_home_1',
    model: 'deepseek-reasoner',
    agent: 'coder',
    usageLimit: { place: 'api', text: longText, at: 123, extraNested: { drop: true } },
    kickoff: { status: 'ready', step: 'done', sessionId: 'sess_k1', scanItems: [{ huge: true }] },
    files: ['should-not-leak'],
  }, { shareSource: 'live-peer', originMachineId: 'mch_0123456789abcdef0123456789abcdef' });

  assert.equal(summary.avatar, 'upload:v3');
  assert.equal(summary.avatarColor, 'ocean');
  assert.equal(summary.description.length, 200);
  assert.equal(summary.purpose.length, 200);
  assert.equal(summary.activityLine.text.length, 160);
  assert.equal(summary.activityLine.place.label.length, 120);
  assert.equal(summary.dotState, 'working');
  assert.equal(summary.chatSessionId, 'sess_home_1');
  assert.equal(summary.homeSessionId, 'sess_home_1');
  assert.equal(summary.model, 'deepseek-reasoner');
  assert.equal(summary.usageLimit.text.length, 200);
  assert.equal(summary.usageLimit.extraNested, undefined);
  assert.equal(summary.kickoff.sessionId, 'sess_k1');
  assert.equal(summary.kickoff.scanItems, undefined);
  assert.equal(summary.files, undefined);
});

test('rebuildBotSessionsIndex resolves managed bot sessions without leaking into sessions catalog', () => {
  const index = new Map();
  rebuildBotSessionsIndex(index, [
    { id: 'bot_1', homePath: '/repo/fish', chatSessionId: 'sess_home', kickoff: { sessionId: 'sess_kickoff' } },
  ], {
    bot_1: {
      chats: [
        {
          chatId: 'chat_1',
          sessionId: 'sess_chat',
          running: [{ sessionId: 'sess_worker', worktreePath: '/repo/worktree' }],
        },
      ],
    },
  });
  assert.deepEqual(index.get('sess_home'), { sessionId: 'sess_home', botId: 'bot_1', cwd: '/repo/fish' });
  assert.deepEqual(index.get('sess_kickoff'), { sessionId: 'sess_kickoff', botId: 'bot_1', cwd: '/repo/fish' });
  assert.deepEqual(index.get('sess_worker'), { sessionId: 'sess_worker', botId: 'bot_1', cwd: '/repo/worktree', parentSessionId: 'sess_chat' });
});

test('stream mux allows single >1 MiB session/follow snapshot when idle and strips assistant/chunk', async () => {
  await withOwnedTempDir('wisle-snap-cap-', async (tmpDir) => {
    const exclusionsStore = createCloudShareExclusionsStore({ userDataDir: tmpDir });
    /** @type {Record<string, any>[]} */
    const sent = [];
    let buffered = 0;
    /** @type {((value: any) => void) | null} */
    let onItemCb = null;
    const sharedMux = {
      openStream(/** @type {any} */ opts) {
        onItemCb = opts.onItem;
        return { cancel() {} };
      },
      subscribeSharedStream() { return () => {}; },
    };
    const mux = createCloudShareStreamMultiplexer({
      exclusionsStore,
      sharedMux: /** @type {any} */ (sharedMux),
      sendTunnelFrame: (frame) => { sent.push(frame); return true; },
      getTunnelBufferedAmount: () => buffered,
      isSharingActive: () => true,
      resolveSessionContext: () => ({ sessionId: 'sess_1' }),
      resolveParentSession: () => null,
      subscribeBotEvents: () => () => {},
      maxOutboxBytes: 1024 * 1024,
    });

    mux.handleStreamFrame({
      type: TUNNEL_FRAME_TYPES.STREAM_OPEN,
      streamId: 'str_snap',
      endpoint: 'session/follow',
      payload: { args: { request: { address: { kind: 'session', sessionId: 'sess_1' } } } },
    });
    assert.ok(onItemCb);
    const bigText = 'a'.repeat(1_200_000);
    onItemCb({
      type: 'snapshot',
      header: { id: 'sess_1' },
      records: [
        { event: { type: 'assistant/chunk', data: { delta: 'drop-me' } } },
        { event: { type: 'user/message', data: { text: bigText } } },
      ],
    });
    assert.equal(sent.length, 1);
    assert.equal(sent[0].type, TUNNEL_FRAME_TYPES.STREAM_ITEM);
    assert.equal(sent[0].value.records.length, 1);
    assert.equal(sent[0].value.records[0].event.type, 'user/message');

    // When tunnel already has buffered bytes > 0, >1 MiB must still fail closed with BACKPRESSURE_OVERFLOW
    buffered = 16;
    onItemCb({
      type: 'snapshot',
      header: { id: 'sess_1' },
      records: [{ event: { type: 'user/message', data: { text: bigText } } }],
    });
    assert.equal(sent.length, 2);
    assert.equal(sent[1].type, TUNNEL_FRAME_TYPES.STREAM_ERROR);
    assert.equal(sent[1].error.code, 'BACKPRESSURE_OVERFLOW');
  });
});

test('security fix: blocked tool/connector mutators, writableDirs/dirs checks, dispatchId work preflight, and aggregate filtering', async () => {
  await withOwnedTempDir('wisle-csb-sec-', async (tmpDir) => {
    const allowedRepo = path.join(tmpDir, 'allowed-repo');
    const excludedRepo = path.join(tmpDir, 'excluded-repo');
    const outsideRepo = path.join(tmpDir, 'outside-repo');
    fs.mkdirSync(allowedRepo, { recursive: true });
    fs.mkdirSync(excludedRepo, { recursive: true });
    fs.mkdirSync(outsideRepo, { recursive: true });

    const store = createCloudShareExclusionsStore({ userDataDir: tmpDir });
    store.setWorkspaceExcluded({ workspaceId: 'ws_priv', path: excludedRepo, excluded: true });
    store.setBotExcluded('bot_priv', true);
    store.setSessionExcluded('sess_priv', true);

    /** @type {Array<{ method: string, params: any }>} */
    const forwarded = [];
    /** @type {typeof fetch} */
    const fakeFetch = /** @type {any} */ (async (/** @type {string | URL} */ rawUrl, /** @type {any} */ init = {}) => {
      const body = typeof init.body === 'string' && init.body ? JSON.parse(init.body) : {};
      const method = body.method;
      const params = body.params || {};
      forwarded.push({ method, params });

      if (String(rawUrl).endsWith('/dsh-bots/rpc')) {
        if (method === 'bots.groups.list') {
          return new Response(JSON.stringify({
            ok: true,
            result: {
              groups: [
                { id: 'grp_clean', memberBotIds: ['bot_pub'] },
                { id: 'grp_mixed', memberBotIds: ['bot_pub', 'bot_priv'] },
              ],
            },
          }), { status: 200 });
        }
        if (method === 'bots.work.diff' || method === 'bots.taskDeck.work.diff') {
          if (params.dispatchId === 'disp_priv_bot') {
            return new Response(JSON.stringify({ ok: true, result: { repoPath: allowedRepo, botId: 'bot_priv' } }), { status: 200 });
          }
          if (params.dispatchId === 'disp_excluded_repo') {
            return new Response(JSON.stringify({ ok: true, result: { repoPath: excludedRepo, botId: 'bot_pub' } }), { status: 200 });
          }
          if (params.dispatchId === 'disp_outside_repo') {
            return new Response(JSON.stringify({ ok: true, result: { repoPath: outsideRepo, botId: 'bot_pub' } }), { status: 200 });
          }
          return new Response(JSON.stringify({ ok: true, result: { repoPath: allowedRepo, botId: 'bot_pub' } }), { status: 200 });
        }
        if (method === 'bots.projects.list') {
          return new Response(JSON.stringify({
            ok: true,
            result: {
              workspaces: [
                { id: 'ws_pub', title: 'Pub', path: allowedRepo, kind: 'workspace' },
                { id: 'ws_priv', title: 'Priv', path: excludedRepo, kind: 'workspace' },
              ],
              projects: [
                { id: 'ws_pub', title: 'Pub', path: allowedRepo, kind: 'workspace' },
                { id: 'p_priv_path', title: 'PrivPath', path: excludedRepo, kind: 'project' },
              ],
            },
          }), { status: 200 });
        }
        if (method === 'bots.crew.list') {
          return new Response(JSON.stringify({
            ok: true,
            result: {
              adoptions: [
                { botId: 'bot_pub', sessionId: 'sess_pub' },
                { botId: 'bot_priv', sessionId: 'sess_other' },
                { botId: 'bot_pub', sessionId: 'sess_priv' },
              ],
            },
          }), { status: 200 });
        }
        if (method === 'bots.crew.candidates') {
          return new Response(JSON.stringify({
            ok: true,
            result: {
              sessions: [
                { sessionId: 'sess_pub', cwd: allowedRepo },
                { sessionId: 'sess_priv', cwd: allowedRepo },
                { sessionId: 'sess_ex_cwd', cwd: excludedRepo },
              ],
            },
          }), { status: 200 });
        }
        if (method === 'bots.connectors.routes') {
          return new Response(JSON.stringify({
            ok: true,
            result: {
              routes: {
                r_pub: { botId: 'bot_pub' },
                r_priv: { botId: 'bot_priv' },
                r_mixed: { groupId: 'grp_mixed' },
              },
              items: [
                { botId: 'bot_pub' },
                { botId: 'bot_priv' },
                { groupId: 'grp_mixed' },
              ],
            },
          }), { status: 200 });
        }
        if (method === 'bots.connectors.webhooks.list') {
          return new Response(JSON.stringify({
            ok: true,
            result: {
              webhooks: [
                { id: 'wh_pub', botId: 'bot_pub' },
                { id: 'wh_priv', botId: 'bot_priv' },
              ],
            },
          }), { status: 200 });
        }
        if (method === 'bots.automations.claims') {
          return new Response(JSON.stringify({
            ok: true,
            result: {
              claims: [
                { id: 'cl_pub', botId: 'bot_pub' },
                { id: 'cl_priv', botId: 'bot_priv' },
              ],
            },
          }), { status: 200 });
        }
        if (method === 'bots.taskDeck.standing.list') {
          return new Response(JSON.stringify({
            ok: true,
            result: {
              items: [
                { id: 'st_pub', botId: 'bot_pub' },
                { id: 'st_priv', botId: 'bot_priv' },
              ],
            },
          }), { status: 200 });
        }
        return new Response(JSON.stringify({ ok: true, result: { ok: true, method } }), { status: 200 });
      }
      return new Response(JSON.stringify({ ok: false }), { status: 404 });
    });

    const { handlers } = createCloudShareDispatchHandlers({
      getCloudShareContext: () => ({
        cloudShareEnabled: true,
        accountHubSpaceId: 'sp_hub',
        ownerUserId: 'u_owner',
        machineId: 'mch_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
        exclusionsStore: store,
        resolveSessionContext: () => null,
        resolveParentSession: () => null,
        getHarnessOrigin: () => 'http://127.0.0.1:43125',
        getHarnessCookie: () => 'dsh_auth=t',
        fetchImpl: fakeFetch,
      }),
      getAuthority: () => createWorkspaceAuthority({ workspace: allowedRepo }),
      resolveAuthorizedTarget: () => ({ cwd: allowedRepo, targetPath: null }),
    });

    const hubReq = { spaceId: 'sp_hub', actorUserId: 'u_owner' };

    // 1. Blocker #1: tools & split connector mutators are permanently blocked.
    for (const blocked of [
      'bots.tools.add', 'bots.tools.update', 'bots.tools.remove',
      'bots.connectors.setRoute', 'bots.connectors.setTaskEnabled',
      'bots.connectors.webhooks.create', 'bots.connectors.webhooks.delete',
    ]) {
      await assert.rejects(
        () => handlers['host.dshBots.mutate']({ method: blocked, params: { botId: 'bot_pub' } }, hubReq),
        { code: 'DSH_BOTS_METHOD_FORBIDDEN' },
        `${blocked} must be rejected`,
      );
    }
    assert.equal(forwarded.length, 0, 'blocked methods must never forward to Harness');

    // 2. Major #2a: writableDirs / dirs checked against workspace-authority & exclusions.
    await assert.rejects(
      () => handlers['host.dshBots.read']({ method: 'bots.writableDirs.validate', params: { writableDirs: [excludedRepo] } }, hubReq),
      { code: 'EXCLUDED_LOCAL_ONLY' },
    );
    await assert.rejects(
      () => handlers['host.dshBots.read']({ method: 'bots.writableDirs.validate', params: { dirs: [outsideRepo] } }, hubReq),
      { code: 'WORKSPACE_UNAUTHORIZED' },
    );
    await handlers['host.dshBots.read']({ method: 'bots.writableDirs.validate', params: { writableDirs: [allowedRepo] } }, hubReq);

    // 3. Major #2b: dispatchId-only work diff/merge/discard preflight checks paths and botId before mutation.
    await assert.rejects(
      () => handlers['host.dshBots.read']({ method: 'bots.taskDeck.work.diff', params: { dispatchId: 'disp_excluded_repo' } }, hubReq),
      { code: 'EXCLUDED_LOCAL_ONLY' },
    );
    for (const mutMethod of ['bots.work.merge', 'bots.work.discard', 'bots.taskDeck.work.merge', 'bots.taskDeck.work.discard']) {
      const beforeMut = forwarded.filter((f) => f.method === mutMethod).length;
      await assert.rejects(
        () => handlers['host.dshBots.mutate']({ method: mutMethod, params: { dispatchId: 'disp_priv_bot' } }, hubReq),
        { code: 'EXCLUDED_LOCAL_ONLY' },
      );
      await assert.rejects(
        () => handlers['host.dshBots.mutate']({ method: mutMethod, params: { dispatchId: 'disp_outside_repo' } }, hubReq),
        { code: 'WORKSPACE_UNAUTHORIZED' },
      );
      assert.equal(forwarded.filter((f) => f.method === mutMethod).length, beforeMut, `${mutMethod} must not execute when preflight fails`);
      const okMut = await handlers['host.dshBots.mutate']({ method: mutMethod, params: { dispatchId: 'disp_clean' } }, hubReq);
      assert.equal(okMut.method, mutMethod);
    }

    // 4. Major #2c: aggregate list/history/routes/claims stripping.
    const projRes = await handlers['host.dshBots.read']({ method: 'bots.projects.list', params: {} }, hubReq);
    assert.deepEqual(projRes.workspaces.map((/** @type {any} */ w) => w.id), ['ws_pub']);
    assert.deepEqual(projRes.projects.map((/** @type {any} */ p) => p.id), ['ws_pub']);

    const crewList = await handlers['host.dshBots.read']({ method: 'bots.crew.list', params: {} }, hubReq);
    assert.equal(crewList.adoptions.length, 1);
    assert.equal(crewList.adoptions[0].sessionId, 'sess_pub');

    const crewCands = await handlers['host.dshBots.read']({ method: 'bots.crew.candidates', params: { botId: 'bot_pub' } }, hubReq);
    assert.deepEqual(crewCands.sessions.map((/** @type {any} */ s) => s.sessionId), ['sess_pub']);

    const routesRes = await handlers['host.dshBots.read']({ method: 'bots.connectors.routes', params: {} }, hubReq);
    assert.deepEqual(Object.keys(routesRes.routes), ['r_pub']);
    assert.equal(routesRes.items.length, 1);

    const whRes = await handlers['host.dshBots.read']({ method: 'bots.connectors.webhooks.list', params: {} }, hubReq);
    assert.deepEqual(whRes.webhooks.map((/** @type {any} */ w) => w.id), ['wh_pub']);

    const claimsRes = await handlers['host.dshBots.read']({ method: 'bots.automations.claims', params: {} }, hubReq);
    assert.deepEqual(claimsRes.claims.map((/** @type {any} */ c) => c.id), ['cl_pub']);

    const standingRes = await handlers['host.dshBots.read']({ method: 'bots.taskDeck.standing.list', params: {} }, hubReq);
    assert.deepEqual(standingRes.items.map((/** @type {any} */ i) => i.id), ['st_pub']);
  });
});

test('origin-change uses nextOrigin despite lagging getter, retries when bots.list fails, and filters excluded botsRemove', async () => {
  await withOwnedTempDir('wisle-csb-origin-delta-', async (tmpDir) => {
    const sharedMux = createSharedLoopbackMux({ WebSocketImpl: FakeLoopbackWs, reconnectDelayMs: 50 });
    /** @type {any[]} */
    const sentHubFrames = [];
    /** @type {string[]} */
    const seenOrigins = [];
    let botsFailCount = 1;
    let currentBots = [{ id: 'bot_pub', name: 'Public' }, { id: 'bot_secret', name: 'Secret' }];
    /** @type {ReadableStreamDefaultController<Uint8Array> | null} */
    let sseController = null;
    const encoder = new TextEncoder();

    /** @type {typeof fetch} */
    const fakeFetch = /** @type {any} */ (async (/** @type {string | URL} */ rawUrl, /** @type {any} */ init = {}) => {
      const url = new URL(String(rawUrl));
      seenOrigins.push(url.origin);
      if (url.pathname === '/dsh-bots/events') {
        const stream = new ReadableStream({
          start(controller) {
            sseController = controller;
            init.signal?.addEventListener('abort', () => { try { controller.close(); } catch { /* ignore */ } }, { once: true });
          },
        });
        return new Response(stream, { status: 200, headers: { 'Content-Type': 'text/event-stream' } });
      }
      const parsedBody = typeof init.body === 'string' && init.body ? JSON.parse(init.body) : {};
      const okRpc = (/** @type {any} */ value) => new Response(JSON.stringify({
        type: 'server-response', rpcId: parsedBody.rpcId, result: { ok: true, value },
      }), { status: 200, headers: { 'Content-Type': 'application/json' } });

      if (url.pathname === '/api/workspace/list') return okRpc({ items: [] });
      if (url.pathname === '/api/session/list') return okRpc({ items: [] });
      if (url.pathname === '/dsh-bots/rpc') {
        if (botsFailCount > 0) {
          botsFailCount -= 1;
          return new Response(JSON.stringify({ ok: false, error: { message: 'cold start' } }), { status: 503 });
        }
        return new Response(JSON.stringify({ ok: true, result: { bots: currentBots } }), { status: 200 });
      }
      return new Response('{}', { status: 404 });
    });

    const bridge = createCloudShareBridge({
      userDataDir: tmpDir,
      getSession: () => ({ serverOrigin: 'https://cloud.example', userId: 'u_alice' }),
      getAccountHubSpaceId: () => 'sp_hub',
      // Deliberately lags behind handleHarnessOriginChange('http://127.0.0.1:43200')!
      getHarnessOrigin: () => '',
      isHubTunnelConnected: () => true,
      sendHubFrame: (frame) => { sentHubFrames.push(frame); return true; },
      publishHubCloudShare: () => true,
      sharedMux,
      fetchImpl: fakeFetch,
      catalogDeltaDebounceMs: 25,
    });

    try {
      bridge.exclusionsStore.setBotExcluded('bot_secret', true);
      await bridge.setConfig({ enabled: true });

      const firstSync = await bridge.handleHarnessOriginChange('http://127.0.0.1:43200');
      assert.ok(firstSync, 'initial sync must run using nextOrigin even when getter lags');
      assert.ok(seenOrigins.every((o) => o === 'http://127.0.0.1:43200'));
      assert.equal(firstSync.bots.length, 0);

      // Bounded retry must still run because !status.botsFetched on first sync!
      await waitUntil(() => sentHubFrames.some((f) => f.type === TUNNEL_FRAME_TYPES.SHARE_CATALOG_SYNC && f.bots?.length === 1), 2500);
      const retriedSync = sentHubFrames.filter((f) => f.type === TUNNEL_FRAME_TYPES.SHARE_CATALOG_SYNC).at(-1);
      assert.deepEqual(retriedSync.bots.map((/** @type {any} */ b) => b.id), ['bot_pub']);

      // Minor #5: deleting ONLY excluded bot_secret must NOT emit botsRemove or spurious botsChanged delta.
      sentHubFrames.length = 0;
      currentBots = [{ id: 'bot_pub', name: 'Public' }];
      sseController?.enqueue(encoder.encode('data: {"type":"bots:changed","botId":"bot_secret"}\n\n'));
      await new Promise((r) => setTimeout(r, 300));
      const leakedDeltas = sentHubFrames.filter((f) => f.type === TUNNEL_FRAME_TYPES.SHARE_CATALOG_DELTA);
      assert.equal(leakedDeltas.length, 0, 'excluded bot removal must not emit catalog delta');

      // Minor #7: buildCatalogBotSummary caps name, role, status, homePath, and passthrough strings.
      const huge = 'z'.repeat(2000);
      const bounded = buildCatalogBotSummary({
        id: 'bot_len',
        name: huge,
        role: huge,
        status: huge,
        homePath: huge,
        avatar: huge,
        model: huge,
      }, { shareSource: 'live-peer', originMachineId: 'mch_0123456789abcdef0123456789abcdef' });
      assert.equal(bounded.name.length, 160);
      assert.equal(bounded.role.length, 120);
      assert.equal(bounded.status.length, 64);
      assert.equal(bounded.homePath.length, 1024);
      assert.equal(bounded.avatar.length, 512);
      assert.equal(bounded.model.length, 256);
    } finally {
      bridge.dispose();
      sharedMux.dispose();
    }
  });
});

test('cloud-share default ON: distinguishes never-explicitly-set from explicit opt-out and legacy defaults', async () => {
  await withOwnedTempDir('wisle-csb-default-on-', async (tmpDir) => {
    const configFile = path.join(tmpDir, 'cloud-share-config.json');
    let userId = 'u_default_alice';
    const makeBridge = () => createCloudShareBridge({
      userDataDir: tmpDir,
      getSession: () => ({ serverOrigin: 'https://cloud.example', userId }),
      getAccountHubSpaceId: () => 'sp_hub_default',
      getDeviceId: () => 'dev_default',
      isHubTunnelConnected: () => true,
      publishHubCloudShare: () => true,
      powerSaveBlocker: createFakePowerSaveBlocker(),
      sharedMux: createSharedLoopbackMux({ WebSocketImpl: FakeLoopbackWs }),
    });

    // 1. Never-set (missing file) -> startVerifiedShare defaults ON for verified owner.
    let bridge = makeBridge();
    try {
      assert.equal(bridge.isEnabled(), false, 'stays fail-closed before personal hub verification');
      await bridge.startVerifiedShare();
      assert.equal(bridge.isEnabled(), true);
    } finally { bridge.dispose(); }
    const persistedDefault = JSON.parse(fs.readFileSync(configFile, 'utf8'));
    assert.equal(persistedDefault.enabled, true);
    assert.equal(persistedDefault.explicitlySet, false);

    // 2. Restart same account without explicit change -> remains ON.
    bridge = makeBridge();
    try {
      await bridge.startVerifiedShare();
      assert.equal(bridge.isEnabled(), true);
    } finally { bridge.dispose(); }

    // 3. Explicit opt-out -> persists across restart and startVerifiedShare never re-opens it.
    bridge = makeBridge();
    try {
      await bridge.startVerifiedShare();
      await bridge.setConfig({ enabled: false });
      assert.equal(bridge.isEnabled(), false);
    } finally { bridge.dispose(); }
    const persistedOff = JSON.parse(fs.readFileSync(configFile, 'utf8'));
    assert.equal(persistedOff.enabled, false);
    assert.equal(persistedOff.explicitlySet, true);
    assert.ok(persistedOff.cloudShareOwnerKey, 'explicit opt-out keeps owner binding');
    const savedOwnerKey = persistedOff.cloudShareOwnerKey;

    bridge = makeBridge();
    try {
      await bridge.startVerifiedShare();
      assert.equal(bridge.isEnabled(), false, 'explicit false must survive restart without being forced ON');
    } finally { bridge.dispose(); }

    // 4. Legacy explicit opt-out file (no explicitlySet field, enabled:false + bound ownerKey) stays OFF.
    fs.writeFileSync(configFile, JSON.stringify({ version: 1, enabled: false, cloudShareOwnerKey: savedOwnerKey, updatedAtMs: Date.now() }));
    bridge = makeBridge();
    try {
      await bridge.startVerifiedShare();
      assert.equal(bridge.isEnabled(), false);
    } finally { bridge.dispose(); }

    // 5. Legacy unbound default-off file (enabled:false + cloudShareOwnerKey:null) migrates to default ON.
    fs.writeFileSync(configFile, JSON.stringify({ version: 1, enabled: false, cloudShareOwnerKey: null, updatedAtMs: 0 }));
    bridge = makeBridge();
    try {
      await bridge.startVerifiedShare();
      assert.equal(bridge.isEnabled(), true);
    } finally { bridge.dispose(); }

    // 6. Corrupt file fails closed and is not force-enabled.
    fs.writeFileSync(configFile, '{not-json');
    bridge = makeBridge();
    try {
      await bridge.startVerifiedShare();
      assert.equal(bridge.isEnabled(), false);
    } finally { bridge.dispose(); }

    // 6b. Explicit opt-out saved while signed out (null ownerKey) must never be overwritten by sign-in default ON.
    let signedOut = true;
    const makeBridgeWithSession = () => createCloudShareBridge({
      userDataDir: tmpDir,
      getSession: () => (signedOut ? null : { serverOrigin: 'https://cloud.example', userId: 'u_after_signin' }),
      getAccountHubSpaceId: () => (signedOut ? null : 'sp_hub_after'),
      getDeviceId: () => 'dev_signed_out',
      isHubTunnelConnected: () => !signedOut,
      publishHubCloudShare: () => true,
      powerSaveBlocker: createFakePowerSaveBlocker(),
      sharedMux: createSharedLoopbackMux({ WebSocketImpl: FakeLoopbackWs }),
    });
    fs.rmSync(configFile, { force: true });
    let preAuthBridge = makeBridgeWithSession();
    try {
      await preAuthBridge.setConfig({ enabled: false });
      assert.equal(preAuthBridge.isEnabled(), false);
    } finally { preAuthBridge.dispose(); }
    signedOut = false;
    preAuthBridge = makeBridgeWithSession();
    try {
      await preAuthBridge.startVerifiedShare();
      assert.equal(preAuthBridge.isEnabled(), false, 'signed-out explicit opt-out must stay OFF after sign-in');
    } finally { preAuthBridge.dispose(); }

    // 7. Config bound to a different account never auto-opens for the new account.
    fs.rmSync(configFile, { force: true });
    bridge = makeBridge();
    try {
      await bridge.startVerifiedShare();
      assert.equal(bridge.isEnabled(), true);
    } finally { bridge.dispose(); }
    userId = 'u_other_bob';
    bridge = makeBridge();
    try {
      await bridge.startVerifiedShare();
      assert.equal(bridge.isEnabled(), false, 'other account on same device does not inherit auto-default');
    } finally { bridge.dispose(); }
  });
});

test('newly created live-share session avoids catalog-lag exclusion false positive while respecting exclusions', async () => {
  await withOwnedTempDir('wisle-csb-create-cache-', async (tmpDir) => {
    const pubDir = path.join(tmpDir, 'pub');
    fs.mkdirSync(pubDir, { recursive: true });
    const store = createCloudShareExclusionsStore({ userDataDir: tmpDir });
    store.setSessionExcluded('s_unrelated_excluded', true);

    const fakeFetch = /** @type {any} */ (async (/** @type {string} */ rawUrl, /** @type {any} */ init = {}) => {
      const body = JSON.parse(init.body || '{}');
      const okRpc = (/** @type {any} */ value) => new Response(JSON.stringify({
        type: 'server-response', rpcId: body.rpcId, result: { ok: true, value },
      }), { status: 200, headers: { 'Content-Type': 'application/json' } });
      if (rawUrl.endsWith('/api/session/create')) return okRpc({ sessionId: 's_new_created' });
      if (rawUrl.endsWith('/api/session/page')) return okRpc({ cursor: 0, records: [] });
      if (rawUrl.endsWith('/api/session/prompt')) return okRpc({ accepted: true });
      return new Response('not found', { status: 404 });
    });

    const { handlers } = createCloudShareDispatchHandlers({
      getCloudShareContext: () => ({
        cloudShareEnabled: true,
        accountHubSpaceId: 'sp_hub',
        ownerUserId: 'u_owner',
        machineId: 'mch_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
        exclusionsStore: store,
        resolveSessionContext: () => null,
        resolveParentSession: () => null,
        getHarnessOrigin: () => 'http://127.0.0.1:43123',
        getHarnessCookie: () => 'dsh_auth=t',
        fetchImpl: fakeFetch,
      }),
      getAuthority: () => createWorkspaceAuthority({ workspace: pubDir }),
      resolveAuthorizedTarget: () => ({ cwd: pubDir, targetPath: null }),
    });
    const hubReq = { spaceId: 'sp_hub', actorUserId: 'u_owner' };

    const created = await handlers['host.session.create']({ request: { cwd: pubDir } }, hubReq);
    assert.equal(created.sessionId, 's_new_created');
    const page = await handlers['host.session.page']({ sessionId: 's_new_created', maxMessages: 1 }, hubReq);
    assert.equal(page.cursor, 0);
    const prompt = await handlers['host.session.prompt']({
      request: { sessionId: 's_new_created', content: [{ type: 'text', text: 'build' }] }, clientRequestId: 'req_created_1',
    }, hubReq);
    assert.equal(prompt.accepted, true);

    await assert.rejects(
      () => handlers['host.session.page']({ sessionId: 's_unrelated_excluded', maxMessages: 1 }, hubReq),
      { code: 'EXCLUDED_LOCAL_ONLY' },
    );
  });
});

test('created-session cache resolves workspaceId path and honors later path-only exclusions', async () => {
  await withOwnedTempDir('wisle-csb-create-ws-path-', async (tmpDir) => {
    const wsDir = path.join(tmpDir, 'ws-path');
    fs.mkdirSync(wsDir, { recursive: true });
    const store = createCloudShareExclusionsStore({ userDataDir: tmpDir });
    store.setSessionExcluded('s_unrelated_excluded_2', true);

    const fakeFetch = /** @type {any} */ (async (/** @type {string} */ rawUrl, /** @type {any} */ init = {}) => {
      const body = JSON.parse(init.body || '{}');
      const okRpc = (/** @type {any} */ value) => new Response(JSON.stringify({
        type: 'server-response', rpcId: body.rpcId, result: { ok: true, value },
      }), { status: 200, headers: { 'Content-Type': 'application/json' } });
      if (rawUrl.endsWith('/api/session/create')) return okRpc({ sessionId: 's_ws_created' });
      if (rawUrl.endsWith('/api/session/page')) return okRpc({ cursor: 0, records: [] });
      return new Response('not found', { status: 404 });
    });

    const { handlers } = createCloudShareDispatchHandlers({
      getCloudShareContext: () => ({
        cloudShareEnabled: true,
        accountHubSpaceId: 'sp_hub',
        ownerUserId: 'u_owner',
        machineId: 'mch_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
        exclusionsStore: store,
        resolveSessionContext: () => null,
        resolveWorkspaceById: (id) => (id === 'ws_w1' ? { workspaceId: 'ws_w1', path: wsDir } : null),
        resolveParentSession: () => null,
        getHarnessOrigin: () => 'http://127.0.0.1:43124',
        getHarnessCookie: () => 'dsh_auth=t',
        fetchImpl: fakeFetch,
      }),
      getAuthority: () => createWorkspaceAuthority({ workspace: wsDir }),
      resolveAuthorizedTarget: () => ({ cwd: wsDir, targetPath: null }),
    });
    const hubReq = { spaceId: 'sp_hub', actorUserId: 'u_owner' };

    await handlers['host.session.create']({ request: { workspaceId: 'ws_w1' } }, hubReq);
    const okPage = await handlers['host.session.page']({ sessionId: 's_ws_created', maxMessages: 1 }, hubReq);
    assert.equal(okPage.cursor, 0);

    store.setWorkspaceExcluded({ path: wsDir, excluded: true });
    await assert.rejects(
      () => handlers['host.session.page']({ sessionId: 's_ws_created', maxMessages: 1 }, hubReq),
      { code: 'EXCLUDED_LOCAL_ONLY' },
    );
  });
});
