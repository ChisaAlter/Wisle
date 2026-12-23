import test from 'node:test';
import assert from 'node:assert/strict';
import { createCloudStore } from '../client-src/cloud-store.js';
import { bootstrapCloudMultiplexer, createHttpBackendDescriptor, settleSessionCreateCall } from '../client-src/multiplexer-boot.js';

function createMockCloudApi(initialState) {
  let state = { ...initialState };
  const listeners = new Set();
  const calls = [];
  return {
    calls,
    emit(next) {
      state = { ...state, ...next };
      for (const fn of [...listeners]) fn(state);
    },
    api: {
      async getState() {
        return { ...state };
      },
      async setServer(payload) {
        calls.push(['setServer', payload]);
        state = { ...state, serverMode: payload.mode, serverOrigin: payload.serverOrigin || state.serverOrigin };
        return { ...state };
      },
      async signInOAuth(opts) {
        calls.push(['signInOAuth', opts]);
        return { ok: true };
      },
      async signInPassword(payload) {
        calls.push(['signInPassword', payload]);
        return { ok: true };
      },
      async signOut() {
        calls.push(['signOut']);
        state = {
          ...state,
          signedIn: false,
          user: null,
          activeSpaceId: '',
          spaces: [],
          deviceState: { state: 'signed-out', canConnect: false, deviceId: null, reason: null },
          activeTunnelTasks: [],
          proxyBaseUrl: null,
        };
        for (const fn of [...listeners]) fn(state);
        return { ok: true };
      },
      async confirmForeignDevice(payload) { calls.push(['confirmForeignDevice', payload]); return { ok: true }; },
      async listDevices(opts) {
        calls.push(['listDevices', opts]);
        return {
          localDevices: Array.isArray(state.localDevices) ? state.localDevices : [],
          serverDevices: Array.isArray(state.serverDevices)
            ? state.serverDevices
            : (Array.isArray(state.devices) ? state.devices : []),
        };
      },
      async revokeDevice(payload) { calls.push(['revokeDevice', payload]); return { ok: true }; },
      async setTrustMode(payload) { calls.push(['setTrustMode', payload]); return { ok: true }; },
      async grantStanding(payload) { calls.push(['grantStanding', payload]); return { ok: true }; },
      async revokeStanding(payload) { calls.push(['revokeStanding', payload]); return { ok: true }; },
      async listSyncedCredentials(opts) {
        calls.push(['listSyncedCredentials', opts]);
        return { items: [], routingPolicy: { tierOrder: ['personal', 'space', 'server_default'], blockServerFallback: false } };
      },
      async setCredentialSync(payload) { calls.push(['setCredentialSync', payload]); return { ok: true }; },
      async setModelRouting(payload) { calls.push(['setModelRouting', payload]); return { ok: true }; },
      async handoffToLocal(payload) { calls.push(['handoffToLocal', payload]); return { ok: true }; },
      async handoffToCloud(payload) { calls.push(['handoffToCloud', payload]); return { ok: true }; },
      onStateChanged(listener) {
        listeners.add(listener);
        return () => listeners.delete(listener);
      },
    },
  };
}

function createFakeStreamBackend(spaceId, handler) {
  const rpcCalls = [];
  return {
    spaceId,
    rpcCalls,
    isAvailable: () => true,
    fetch: async (input) => new Response(JSON.stringify({ ok: true, value: { input, spaceId } }), { status: 200 }),
    rpc: {
      async call(_channel, endpoint, payload) {
        rpcCalls.push({ endpoint, payload });
        return handler(endpoint, payload);
      },
      open() {
        return (async function* empty() {
          await Promise.resolve();
        }());
      },
    },
  };
}

test('multiplexer-boot keeps pure local dsh web untouched when window.shell.cloud is missing or signed out', async () => {
  const markerTransport = { rpc: { call: async () => ({ ok: true, value: { localOnly: true } }), open: () => (async function* () {})() } };
  const fakeWin = { __DSH_TRANSPORT__: markerTransport };

  const webBoot = bootstrapCloudMultiplexer({ windowObj: fakeWin });
  assert.equal(webBoot.isActive(), false);
  assert.equal(fakeWin.__DSH_TRANSPORT__, markerTransport);
  assert.equal(Object.hasOwn(fakeWin, '__DSH_FILE_UPLOAD__'), false);
  webBoot.dispose();

  const mock = createMockCloudApi({
    signedIn: false,
    serverMode: 'official',
    serverOrigin: '',
    user: null,
    activeSpaceId: '',
    spaces: [],
    deviceState: { state: 'unpaired', canConnect: false, deviceId: null, reason: null },
    trustMode: { mode: 'enforce', effectiveMode: 'enforce', sealIntact: true, tamperDetected: false, lockedToEnforce: false, canDowngrade: true, canIssueStandingGrant: true, reason: null },
    standingGrants: [],
    tunnelConnected: false,
    activeTunnelTasks: [],
    proxyBaseUrl: null,
  });
  const store = createCloudStore({ cloudApi: mock.api });
  const signedOutBoot = bootstrapCloudMultiplexer({
    cloudApi: mock.api,
    cloudStore: store,
    windowObj: fakeWin,
  });
  await store.start();
  const active = await signedOutBoot.sync();
  assert.equal(active, false);
  assert.equal(signedOutBoot.isActive(), false);
  assert.equal(fakeWin.__DSH_TRANSPORT__, markerTransport);
  signedOutBoot.dispose();
  store.dispose();
});

test('multiplexer-boot consumes object deviceState/trustMode/activeTunnelTasks, enforces tombstone/foreign isolation, and restores globals on sign-out', async () => {
  const originalTransport = { loadBundle: () => {}, rpc: { call: async () => ({ ok: true, value: { orig: true } }), open: () => (async function* () {})() } };
  const fakeWin = { __DSH_TRANSPORT__: originalTransport };
  const localBackend = createFakeStreamBackend(null, (endpoint, payload) => ({
    ok: true,
    value: endpoint === 'session/create' ? { sessionId: 'loc-1', received: payload } : { items: [] },
  }));
  const mock = createMockCloudApi({
    signedIn: false,
    serverMode: 'official',
    serverOrigin: 'https://wisle.example',
    user: null,
    activeSpaceId: '',
    spaces: [],
    deviceState: { state: 'unpaired', canConnect: false, deviceId: null, reason: null },
    trustMode: { mode: 'enforce', effectiveMode: 'enforce', sealIntact: true, tamperDetected: false, lockedToEnforce: false, canDowngrade: true, canIssueStandingGrant: true, reason: null },
    standingGrants: [],
    tunnelConnected: false,
    activeTunnelTasks: [],
    proxyBaseUrl: null,
  });
  const store = createCloudStore({ cloudApi: mock.api });
  await store.start();

  const boot = bootstrapCloudMultiplexer({
    cloudApi: mock.api,
    cloudStore: store,
    windowObj: fakeWin,
    createLocalBackend: () => localBackend,
    createCloudBackend: (spaceId) => createFakeStreamBackend(spaceId, (endpoint, payload) => {
      if (endpoint === 'session/create') {
        return { ok: true, value: { sessionId: `cld-${spaceId}-1`, received: payload } };
      }
      return { ok: true, value: { items: [] } };
    }),
  });

  assert.equal(await boot.sync(), false);
  assert.equal(fakeWin.__DSH_TRANSPORT__, originalTransport);

  mock.emit({
    signedIn: true,
    user: { id: 'u-1', displayName: 'Alice' },
    activeSpaceId: 'sp-alpha',
    spaces: [{ spaceId: 'sp-alpha', name: 'Alpha' }],
    deviceState: { state: 'active', canConnect: true, deviceId: 'dev-local-99', reason: null },
    tunnelConnected: true,
    activeTunnelTasks: [{ id: 't-1' }],
    proxyBaseUrl: 'http://127.0.0.1:43120/cloud-proxy',
  });
  await new Promise((resolve) => setTimeout(resolve, 10));

  assert.equal(boot.isActive(), true);
  assert.notEqual(fakeWin.__DSH_TRANSPORT__, originalTransport);

  // 1) local execution target -> routes to local backend
  store.setExecutionTarget('local');
  const locCreate = await fakeWin.__DSH_TRANSPORT__.rpc.call('/api', 'session/create', { args: { request: { cwd: 'C:\\repo' } } });
  assert.equal(locCreate.ok, true);
  assert.equal(locCreate.value.sessionId, 'loc-1');

  // 2) cloud-sandbox -> routes to cloud backend
  store.setExecutionTarget('cloud-sandbox');
  const cloudCreate = await fakeWin.__DSH_TRANSPORT__.rpc.call('/api', 'session/create', { args: { request: {} } });
  assert.equal(cloudCreate.ok, true);
  assert.equal(cloudCreate.value.sessionId, 'cloud:sp-alpha:cld-sp-alpha-1');

  // 3) cloud-local-target -> passes real deviceState.deviceId into executionTarget
  store.setExecutionTarget('cloud-local-target');
  const hybridCreate = await fakeWin.__DSH_TRANSPORT__.rpc.call('/api', 'session/create', { args: { request: {} } });
  assert.equal(hybridCreate.ok, true);
  assert.equal(hybridCreate.value.targetMode, undefined);
  assert.equal(store.getSnapshot().sessionTargets[hybridCreate.value.sessionId], 'cloud-unconfirmed');
  assert.deepEqual(hybridCreate.value.received.args.request.executionTarget, {
    kind: 'local-daemon',
    deviceId: 'dev-local-99',
  });

  const previousMux = boot.getMux();
  mock.emit({ user: { id: 'u-2' } });
  assert.notEqual(boot.getMux(), previousMux);
  assert.deepEqual(store.getSnapshot().sessionTargets, {});
  assert.equal(store.getSnapshot().executionTarget, 'local');

  // 4) deviceState object transitioning to tombstone or foreign immediately detaches cloud transport
  mock.emit({
    deviceState: { state: 'tombstone', canConnect: false, deviceId: 'dev-local-99', reason: 'revoked' },
  });
  await new Promise((resolve) => setTimeout(resolve, 10));
  assert.equal(boot.isActive(), false);
  assert.equal(fakeWin.__DSH_TRANSPORT__, originalTransport);

  // Recover active, then test foreign block and signOut cleanup
  mock.emit({
    deviceState: { state: 'active', canConnect: true, deviceId: 'dev-local-99', reason: null },
  });
  await new Promise((resolve) => setTimeout(resolve, 10));
  assert.equal(boot.isActive(), true);

  mock.emit({
    deviceState: { state: 'foreign', canConnect: false, deviceId: 'dev-local-99', reason: 'foreign' },
  });
  await new Promise((resolve) => setTimeout(resolve, 10));
  assert.equal(boot.isActive(), false);
  assert.equal(fakeWin.__DSH_TRANSPORT__, originalTransport);

  await store.signOut();
  assert.equal(boot.isActive(), false);
  assert.equal(fakeWin.__DSH_TRANSPORT__, originalTransport);
  assert.equal(Object.hasOwn(fakeWin, '__DSH_FILE_UPLOAD__'), false);

  boot.dispose();
  store.dispose();
});

test('createHttpBackendDescriptor omits credentials and sends requests under proxy baseUrl', async () => {
  const requests = [];
  const descriptor = createHttpBackendDescriptor({
    spaceId: 'sp-1',
    baseUrl: 'http://127.0.0.1:45555/spaces/sp-1/',
    isAvailable: () => true,
    fetchImpl: async (url, init) => {
      requests.push({ url, init });
      return new Response(JSON.stringify({ ok: true, value: { ping: true } }), { status: 200 });
    },
  });

  const rpcRes = await descriptor.rpc.call('/api', 'session/list', { args: {} });
  assert.equal(rpcRes.ok, true);
  assert.equal(requests[0].url, 'http://127.0.0.1:45555/spaces/sp-1/api/session/list');
  assert.equal(requests[0].init.credentials, 'omit');

  await descriptor.fetch('/api/session/uploadFileBinary?sessionId=s1', { method: 'POST' });
  assert.equal(requests[1].url, 'http://127.0.0.1:45555/spaces/sp-1/api/session/uploadFileBinary?sessionId=s1');
  assert.equal(requests[1].init.credentials, 'omit');
});

test('multiplexer-boot triggers connection.reconnect() only on first mount and detach, keeping local WS intact on Space switch', async () => {
  const originalTransport = {
    rpc: {
      call: async () => ({ ok: true, value: { localOnly: true } }),
      open: () => (async function* () {})(),
    },
  };
  const fakeWin = { __DSH_TRANSPORT__: originalTransport };
  let reconnectCount = 0;
  let activeConnection = null;
  let cloudReconnectCalls = 0;
  let refreshes = 0;

  const mock = createMockCloudApi({
    signedIn: false,
    user: null,
    activeSpaceId: '',
    spaces: [],
    deviceState: { state: 'signed-out', canConnect: false, deviceId: null, reason: null },
    proxyBaseUrl: null,
  });
  const store = createCloudStore({ cloudApi: mock.api });
  const boot = bootstrapCloudMultiplexer({
    cloudStore: store,
    cloudApi: mock.api,
    windowObj: fakeWin,
    getConnection: () => activeConnection,
    refreshSessions: () => { refreshes++; },
    createCloudBackend: (spaceId) => createFakeStreamBackend(spaceId, async () => ({ ok: true, value: { spaceId } })),
  });

  // Still signed out: no attach and no reconnect
  activeConnection = {
    reconnect() {
      reconnectCount += 1;
    },
  };
  await boot.sync();
  assert.equal(boot.isActive(), false);
  assert.equal(reconnectCount, 0);

  // Initial mount triggers local reconnect once (native -> mux)
  mock.emit({
    signedIn: true,
    user: { id: 'usr-1' },
    activeSpaceId: 'sp-alpha',
    spaces: [{ spaceId: 'sp-alpha' }, { spaceId: 'sp-beta' }],
    deviceState: { state: 'active', canConnect: true, deviceId: 'dev-1', reason: null },
    proxyBaseUrl: 'http://127.0.0.1:41000/spaces/sp-alpha',
  });
  assert.equal(boot.isActive(), true);
  assert.equal(reconnectCount, 1);

  const origReconnectCloud = boot.getMux().$mux.reconnectCloud;
  boot.getMux().$mux.reconnectCloud = (...args) => {
    cloudReconnectCalls += 1;
    return origReconnectCloud.apply(boot.getMux().$mux, args);
  };

  // Non-routing state update keeps current multiplexer without redundant reconnect
  mock.emit({
    tunnelConnected: true,
    activeTunnelTasks: [{ id: 'task-1' }],
  });
  assert.equal(reconnectCount, 1);
  assert.equal(cloudReconnectCalls, 0);

  // Switching Space while mux is already active hot-swaps cloud backends & calls reconnectCloud(), NEVER interrupting local WS
  mock.emit({
    activeSpaceId: 'sp-beta',
    proxyBaseUrl: 'http://127.0.0.1:41000/spaces/sp-beta',
  });
  assert.equal(reconnectCount, 1);
  assert.equal(cloudReconnectCalls, 1);
  assert.deepEqual([...boot.getMux().$mux.cloudBackends.keys()], ['sp-beta']);
  assert.equal(refreshes, 1);

  // A Space never used on this desktop registers its device before connecting.
  mock.emit({ activeSpaceId: 'sp-alpha', deviceState: { state: 'unpaired', canConnect: false } });
  assert.equal(reconnectCount, 1);
  assert.equal(boot.getMux().$mux.cloudBackends.size, 0);
  mock.emit({ deviceState: { state: 'active', canConnect: true, deviceId: 'dev-1' } });
  assert.equal(reconnectCount, 1);
  assert.deepEqual([...boot.getMux().$mux.cloudBackends.keys()], ['sp-alpha']);
  assert.equal(refreshes, 3);

  // Device block restores global transport and triggers reconnect (mux -> native)
  mock.emit({
    deviceState: { state: 'tombstone', canConnect: false, deviceId: 'dev-1', reason: 'revoked' },
  });
  assert.equal(boot.isActive(), false);
  assert.equal(fakeWin.__DSH_TRANSPORT__, originalTransport);
  assert.equal(reconnectCount, 2);

  // Recover active -> re-mounts (native -> mux) and triggers reconnect
  mock.emit({
    deviceState: { state: 'active', canConnect: true, deviceId: 'dev-1', reason: null },
  });
  assert.equal(boot.isActive(), true);
  assert.equal(reconnectCount, 3);

  // Sign out -> restores original globals (mux -> native) and triggers reconnect
  await store.signOut();
  assert.equal(boot.isActive(), false);
  assert.equal(fakeWin.__DSH_TRANSPORT__, originalTransport);
  assert.equal(reconnectCount, 4);

  boot.dispose();
  store.dispose();
});

function createMockMuxWebSocket(url, protocols, socketsOut) {
  const listeners = new Map();
  const sentFrames = [];
  const socket = {
    url,
    protocols,
    sentFrames,
    readyState: 0,
    addEventListener(type, fn) {
      const list = listeners.get(type) || [];
      list.push(fn);
      listeners.set(type, list);
    },
    removeEventListener(type, fn) {
      const list = listeners.get(type) || [];
      listeners.set(type, list.filter((f) => f !== fn));
    },
    send(raw) {
      sentFrames.push(JSON.parse(raw));
    },
    close() {
      socket.readyState = 3;
      for (const fn of [...(listeners.get('close') || [])]) fn({});
    },
    emitOpen() {
      socket.readyState = 1;
      for (const fn of [...(listeners.get('open') || [])]) fn({});
    },
    emitMessage(obj) {
      for (const fn of [...(listeners.get('message') || [])]) fn({ data: JSON.stringify(obj) });
    },
  };
  socketsOut.push(socket);
  queueMicrotask(() => socket.emitOpen());
  return socket;
}

test('multiplexer-boot uses credentials:include + Harness envelopes + shared /api/remote.mux WS locally and /{space}/spaces/{space} + wisle.v1 in cloud', async () => {
  const httpRequests = [];
  const sockets = [];
  const fakeWin = {
    location: { protocol: 'http:', host: '127.0.0.1:41901' },
  };
  const mock = createMockCloudApi({
    signedIn: true,
    user: { id: 'usr-live' },
    activeSpaceId: 'sp-alpha',
    spaces: [{ spaceId: 'sp-alpha', name: 'Alpha' }],
    deviceState: { state: 'active', canConnect: true, deviceId: 'dev-1', reason: null },
    proxyBaseUrl: 'http://127.0.0.1:41900/cloud-proxy',
  });
  const store = createCloudStore({ cloudApi: mock.api });
  const boot = bootstrapCloudMultiplexer({
    cloudStore: store,
    cloudApi: mock.api,
    windowObj: fakeWin,
    fetchImpl: async (url, init = {}) => {
      const parsedBody = typeof init.body === 'string' ? JSON.parse(init.body) : init.body;
      httpRequests.push({ url, credentials: init.credentials, body: parsedBody });
      if (String(url).startsWith('http://127.0.0.1:41900/cloud-proxy/sp-alpha/spaces/sp-alpha/api/session/list')) {
        return new Response(JSON.stringify({
          type: 'server-response',
          rpcId: parsedBody.rpcId,
          result: { ok: true, value: { items: [{ sessionId: 'c-1', updatedAt: 200, running: false, blank: false }] } },
        }), { status: 200, headers: { 'content-type': 'application/json' } });
      }
      if (String(url) === '/api/session/list') {
        return new Response(JSON.stringify({
          type: 'server-response',
          rpcId: parsedBody.rpcId,
          result: { ok: true, value: { items: [{ sessionId: 'l-1', updatedAt: 100, running: false, blank: false }] } },
        }), { status: 200, headers: { 'content-type': 'application/json' } });
      }
      return new Response(JSON.stringify({ ok: true, value: { ok: true } }), { status: 200 });
    },
    wsFactory: (url, protocols) => createMockMuxWebSocket(url, protocols, sockets),
  });

  await store.start();
  await boot.sync();
  assert.equal(boot.isActive(), true);

  // 1) Unary session/list routes BOTH local (credentials:'include') and cloud (/sp-alpha/spaces/sp-alpha, credentials:'omit')
  const listRes = await fakeWin.__DSH_TRANSPORT__.rpc.call('/api', 'session/list', { args: {} });
  assert.equal(listRes.ok, true);
  assert.deepEqual(listRes.value.items.map((i) => i.sessionId), ['cloud:sp-alpha:c-1', 'l-1']);

  const localHttp = httpRequests.find((r) => r.url === '/api/session/list');
  const cloudHttp = httpRequests.find((r) => r.url === 'http://127.0.0.1:41900/cloud-proxy/sp-alpha/spaces/sp-alpha/api/session/list');
  assert.equal(localHttp.credentials, 'include');
  assert.equal(localHttp.body.type, 'client-request');
  assert.equal(localHttp.body.method, 'session/list');
  assert.equal(cloudHttp.credentials, 'omit');
  assert.equal(cloudHttp.body.type, 'client-request');
  assert.equal(cloudHttp.body.method, 'session/list');

  // 2) Streaming $events uses shared WebSocket /api/remote.mux locally and /cloud-proxy/<sp>/spaces/<sp>/api/remote.mux with wisle.v1 in cloud
  const ac = new AbortController();
  const eventsIter = fakeWin.__DSH_TRANSPORT__.rpc.open('/api', '$events', { args: {} }, ac.signal)[Symbol.asyncIterator]();
  const followIter = fakeWin.__DSH_TRANSPORT__.rpc.open('/api', 'sessionStatus/follow', { args: {} }, ac.signal)[Symbol.asyncIterator]();
  await new Promise((r) => setTimeout(r, 15));

  // Verify NEVER sent HTTP POST /api/$events
  assert.equal(httpRequests.some((r) => String(r.url).includes('$events')), false);

  const localWs = sockets.find((s) => s.url === 'ws://127.0.0.1:41901/api/remote.mux');
  const cloudWs = sockets.find((s) => s.url === 'ws://127.0.0.1:41900/cloud-proxy/sp-alpha/spaces/sp-alpha/api/remote.mux');
  assert.ok(localWs);
  assert.ok(cloudWs);
  assert.equal(localWs.protocols, undefined);
  assert.deepEqual(cloudWs.protocols, ['wisle.v1']);

  // Multiple local logical streams reuse the single /api/remote.mux WebSocket (Token 1-socket limit)
  assert.equal(sockets.filter((s) => s.url === 'ws://127.0.0.1:41901/api/remote.mux').length, 1);
  assert.equal(localWs.sentFrames.some((f) => f.type === 'open' && f.endpoint === '$events'), true);
  assert.equal(localWs.sentFrames.some((f) => f.type === 'open' && f.endpoint === 'sessionStatus/follow'), true);
  const localEvOpen = localWs.sentFrames.find((f) => f.endpoint === '$events');
  const cloudEvOpen = cloudWs.sentFrames.find((f) => f.endpoint === '$events');
  assert.ok(localEvOpen && cloudEvOpen);

  localWs.emitMessage({ type: 'item', streamId: localEvOpen.streamId, value: { type: 'ready', clientId: 'loc-1', host: { home: 'C:\\' } } });
  cloudWs.emitMessage({ type: 'item', streamId: cloudEvOpen.streamId, value: { type: 'ready', clientId: 'cld-1', host: { home: '/s' } } });
  const readyFrame = (await eventsIter.next()).value;
  assert.equal(readyFrame.type, 'ready');
  assert.equal(readyFrame.clientId, 'loc-1');

  ac.abort();
  await eventsIter.return?.();
  await followIter.return?.();
  boot.dispose();
  store.dispose();
});

test('multiplexer-boot routes cloud-local-target to explicit targetDeviceId when selected', async () => {
  const mock = createMockCloudApi({
    signedIn: true,
    serverMode: 'official',
    serverOrigin: 'https://wisle.example',
    user: { id: 'u-1' },
    activeSpaceId: 'sp-alpha',
    spaces: [{ spaceId: 'sp-alpha', name: 'Alpha' }],
    deviceState: { state: 'active', canConnect: true, deviceId: 'dev-local-99', reason: null },
    devices: [
      { deviceId: 'dev-local-99', isCurrent: true, online: true },
      { deviceId: 'dev-remote-42', isCurrent: false, online: true },
    ],
    trustMode: { mode: 'enforce', effectiveMode: 'enforce', sealIntact: true, tamperDetected: false, lockedToEnforce: false, canDowngrade: true, canIssueStandingGrant: true, reason: null },
    standingGrants: [],
    tunnelConnected: true,
    activeTunnelTasks: [],
    proxyBaseUrl: 'http://127.0.0.1:41900',
  });
  const store = createCloudStore({ cloudApi: mock.api });
  await store.start();
  let capturedPayload = null;
  const fakeWin = { __DSH_TRANSPORT__: { loadBundle: () => {}, rpc: { call: async () => ({ ok: true }), open: () => (async function* () {})() } } };
  const boot = bootstrapCloudMultiplexer({
    cloudApi: mock.api,
    cloudStore: store,
    windowObj: fakeWin,
    createLocalBackend: () => createFakeStreamBackend(null, () => ({ ok: true })),
    createCloudBackend: (spaceId) => createFakeStreamBackend(spaceId, (_ep, payload) => {
      capturedPayload = payload;
      return { ok: true, value: { sessionId: 'cld-dev-1' } };
    }),
  });
  await boot.sync();

  store.setExecutionTarget('cloud-local-target', { targetDeviceId: 'dev-remote-42' });
  await fakeWin.__DSH_TRANSPORT__.rpc.call('/api', 'session/create', { args: {} });
  assert.deepEqual(capturedPayload.args.executionTarget, { kind: 'local-daemon', deviceId: 'dev-remote-42' });

  store.setExecutionTarget('local');
  assert.equal(store.getSnapshot().targetDeviceId, '');

  boot.dispose();
  store.dispose();
});

test('multiplexer-boot clears stale targetDeviceId and reverts to local across node, account, and Space switches', async () => {
  const sentPayloads = [];
  const mock = createMockCloudApi({
    signedIn: true,
    serverMode: 'official',
    serverOrigin: 'https://official.example',
    user: { id: 'u-1' },
    activeSpaceId: 'sp-alpha',
    spaces: [{ spaceId: 'sp-alpha', name: 'Alpha' }, { spaceId: 'sp-beta', name: 'Beta' }],
    deviceState: { state: 'active', canConnect: true, deviceId: 'dev-local-1', reason: null },
    devices: [
      { deviceId: 'dev-local-1', isCurrent: true, online: true },
      { deviceId: 'dev-from-official', isCurrent: false, online: true },
    ],
    trustMode: { mode: 'enforce', effectiveMode: 'enforce', sealIntact: true, tamperDetected: false, lockedToEnforce: false, canDowngrade: true, canIssueStandingGrant: true, reason: null },
    standingGrants: [],
    tunnelConnected: true,
    activeTunnelTasks: [],
    proxyBaseUrl: 'http://127.0.0.1:41901/spaces/sp-alpha',
  });
  const store = createCloudStore({ cloudApi: mock.api });
  await store.start();
  const fakeWin = { __DSH_TRANSPORT__: { loadBundle: () => {}, rpc: { call: async () => ({ ok: true }), open: () => (async function* () {})() } } };
  const boot = bootstrapCloudMultiplexer({
    cloudApi: mock.api,
    cloudStore: store,
    windowObj: fakeWin,
    createLocalBackend: () => createFakeStreamBackend(null, (_ep, payload) => {
      sentPayloads.push({ backend: 'local', payload });
      return { ok: true, value: { sessionId: 'loc-s1' } };
    }),
    createCloudBackend: (spaceId) => createFakeStreamBackend(spaceId, (_ep, payload) => {
      sentPayloads.push({ backend: 'cloud', spaceId, payload });
      return { ok: true, value: { sessionId: 'cld-s1' } };
    }),
  });
  await boot.sync();

  store.setExecutionTarget('cloud-local-target', { targetDeviceId: 'dev-from-official' });
  assert.equal(store.getSnapshot().targetDeviceId, 'dev-from-official');

  // Switch federated node origin -> must clear executionTarget & targetDeviceId immediately
  mock.emit({
    serverMode: 'self-hosted',
    serverOrigin: 'https://node-two.example',
    activeSpaceId: 'sp-node2',
    proxyBaseUrl: 'http://127.0.0.1:41902/spaces/sp-node2',
  });
  assert.equal(store.getSnapshot().executionTarget, 'local');
  assert.equal(store.getSnapshot().targetDeviceId, '');
  await fakeWin.__DSH_TRANSPORT__.rpc.call('/api', 'session/create', { args: {} });
  assert.equal(sentPayloads[sentPayloads.length - 1].backend, 'local');
  assert.equal(sentPayloads[sentPayloads.length - 1].payload?.args?.executionTarget, undefined);

  // Switch Space -> must clear previous Space's targetDeviceId as well
  mock.emit({
    serverDevices: [
      { deviceId: 'dev-local-1', isCurrent: true, online: true },
      { deviceId: 'dev-node2-peer', isCurrent: false, online: true },
    ],
  });
  await store.refreshDetails();
  store.setExecutionTarget('cloud-local-target', { targetDeviceId: 'dev-node2-peer' });
  assert.equal(store.getSnapshot().targetDeviceId, 'dev-node2-peer');
  mock.emit({
    activeSpaceId: 'sp-node2-other',
    proxyBaseUrl: 'http://127.0.0.1:41902/spaces/sp-node2-other',
  });
  assert.equal(store.getSnapshot().executionTarget, 'local');
  assert.equal(store.getSnapshot().targetDeviceId, '');

  // Empty serverDevices with historical localDevices must NEVER allow cloud-local-target to Space A device
  mock.emit({
    localDevices: [{ deviceId: 'dev-from-official', isCurrent: false, online: true }],
    serverDevices: [],
  });
  await store.refreshDetails();
  store.setExecutionTarget('cloud-local-target', { targetDeviceId: 'dev-from-official' });
  const beforeUnavailable = sentPayloads.length;
  const unavailable = await fakeWin.__DSH_TRANSPORT__.rpc.call('/api', 'session/create', { args: {} });
  assert.equal(unavailable.ok, false);
  assert.equal(sentPayloads.length, beforeUnavailable);

  // A disappearing device must never silently redirect the next request to this computer.
  mock.emit({
    serverDevices: [
      { deviceId: 'dev-local-1', isCurrent: true, online: true },
      { deviceId: 'dev-ghost', isCurrent: false, online: true },
    ],
  });
  await store.refreshDetails();
  store.setExecutionTarget('cloud-local-target', { targetDeviceId: 'dev-ghost' });
  assert.equal(store.getSnapshot().executionTarget, 'cloud-local-target');
  assert.equal(store.getSnapshot().targetDeviceId, 'dev-ghost');
  mock.emit({
    serverDevices: [{ deviceId: 'dev-local-1', isCurrent: true, online: true }],
  });
  await store.refreshDetails();
  assert.equal(store.getSnapshot().executionTarget, 'cloud-local-target');
  assert.equal(store.getSnapshot().targetDeviceId, 'dev-ghost');
  const missing = await fakeWin.__DSH_TRANSPORT__.rpc.call('/api', 'session/create', { args: {} });
  assert.equal(missing.ok, false);
  assert.equal(sentPayloads.length, beforeUnavailable);

  boot.dispose();
  store.dispose();
});

test('multiplexer-boot honors per-call local workspace override and inferred local backend without mutating global executionTarget', async () => {
  const calls = [];
  const state = {
    signedIn: true,
    serverMode: 'official',
    serverOrigin: 'https://wisle.test',
    user: { id: 'u-boot' },
    activeSpaceId: 'sp-alpha',
    spaces: [{ spaceId: 'sp-alpha', name: 'Alpha' }],
    deviceState: { state: 'active', canConnect: true, deviceId: 'dev-local', reason: null },
    serverDevices: [{ deviceId: 'dev-local', isCurrent: true }, { deviceId: 'dev-remote', isCurrent: false, online: true }],
    proxyBaseUrl: 'http://127.0.0.1:43120/cloud-proxy',
  };
  const mock = createMockCloudApi(state);
  const store = createCloudStore({ cloudApi: mock.api });
  await store.start();
  const fakeWin = { __DSH_TRANSPORT__: { loadBundle: () => {}, rpc: { call: async () => ({ ok: true }), open: () => (async function* () {})() } } };
  const boot = bootstrapCloudMultiplexer({
    cloudApi: mock.api,
    cloudStore: store,
    windowObj: fakeWin,
    createLocalBackend: () => createFakeStreamBackend(null, (ep) => {
      calls.push(['local', ep]);
      if (ep === 'workspace/create') return { ok: true, value: { workspace: { workspaceId: 'lw-local', path: 'D:\\app' } } };
      return { ok: true, value: { sessionId: 'loc-session' } };
    }),
    createCloudBackend: (spaceId) => createFakeStreamBackend(spaceId, (ep) => {
      calls.push(['cloud', ep]);
      if (ep === 'workspace/create') return { ok: true, value: { workspace: { workspaceId: 'cw-cloud', path: '/app' } } };
      return { ok: true, value: { sessionId: 'cld-session', executionTarget: { kind: 'local-daemon', deviceId: 'dev-remote' }, targetMode: 'local-target' } };
    }),
  });
  await boot.sync();

  store.setExecutionTarget('cloud-sandbox');
  // 1) Explicit scoped override forces workspace/create to local while global executionTarget remains cloud-sandbox.
  const wsRes = await store.runWithCreateTarget(
    { backend: 'local', mode: 'local', endpoint: 'workspace/create', path: 'D:\\app' },
    () => fakeWin.__DSH_TRANSPORT__.rpc.call('/api', 'workspace/create', { args: { request: { path: 'D:\\app' } } }),
  );
  assert.equal(wsRes.ok, true);
  assert.equal(wsRes.value.workspace.workspaceId, 'lw-local');
  assert.equal(store.getSnapshot().executionTarget, 'cloud-sandbox');

  // 2) Creating a session inside a registered local workspace routes locally even while global executionTarget is cloud-sandbox.
  const localSes = await fakeWin.__DSH_TRANSPORT__.rpc.call('/api', 'session/create', { args: { request: { workspaceId: 'lw-local' } } });
  assert.equal(localSes.ok, true);
  assert.equal(localSes.value.sessionId, 'loc-session');

  // 3) Wrapped rpc records targetDeviceId in sessionTargetMeta for cloud-local-target responses.
  store.setExecutionTarget('cloud-local-target', { targetDeviceId: 'dev-remote' });
  const cldSes = await fakeWin.__DSH_TRANSPORT__.rpc.call('/api', 'session/create', { args: { request: {} } });
  assert.equal(cldSes.value.sessionId, 'cloud:sp-alpha:cld-session');
  assert.equal(store.getSnapshot().sessionTargets['cloud:sp-alpha:cld-session'], 'cloud-local-target');
  assert.equal(store.getSnapshot().sessionTargetMeta['cloud:sp-alpha:cld-session']?.deviceId, 'dev-remote');

  boot.dispose();
  store.dispose();
});

test('multiplexer-boot preserves active cloud WebSocket/backends on profile or subscription updates with unchanged signature', async () => {
  let reconnectCount = 0;
  const sockets = [];
  const fakeWin = { location: { protocol: 'http:', host: '127.0.0.1:41955' } };

  const mock = createMockCloudApi({
    signedIn: true,
    user: { id: 'usr-ws', displayName: 'Initial', avatarUrl: 'https://wisle.example/a1.png', updatedAtMs: 100 },
    activeSpaceId: 'sp-alpha',
    spaces: [{ spaceId: 'sp-alpha', name: 'Alpha' }],
    deviceState: { state: 'active', canConnect: true, deviceId: 'dev-1', reason: null },
    proxyBaseUrl: 'http://127.0.0.1:41950/cloud-proxy',
  });
  const store = createCloudStore({ cloudApi: mock.api });
  const boot = bootstrapCloudMultiplexer({
    cloudStore: store,
    cloudApi: mock.api,
    windowObj: fakeWin,
    connection: { reconnect() { reconnectCount += 1; } },
    fetchImpl: async () => new Response(JSON.stringify({ ok: true, value: {} }), { status: 200 }),
    wsFactory: (url, protocols) => createMockMuxWebSocket(url, protocols, sockets),
  });

  await store.start();
  await boot.sync();
  assert.equal(reconnectCount, 1);

  const ac = new AbortController();
  const eventsIter = fakeWin.__DSH_TRANSPORT__.rpc.open('/api', '$events', { args: {} }, ac.signal)[Symbol.asyncIterator]();
  await new Promise((r) => setTimeout(r, 15));
  const cloudWs = sockets.find((s) => s.url === 'ws://127.0.0.1:41950/cloud-proxy/sp-alpha/spaces/sp-alpha/api/remote.mux');
  assert.ok(cloudWs);
  assert.equal(cloudWs.readyState, 1);

  // Profile avatar/displayName push must NOT close active cloud WebSocket or trigger reconnect.
  mock.emit({
    user: { id: 'usr-ws', displayName: 'Renamed', avatarUrl: 'https://wisle.example/a2.png', updatedAtMs: 200 },
    subscriptionSyncVersion: 1,
  });
  await new Promise((r) => setTimeout(r, 15));
  assert.equal(cloudWs.readyState, 1, 'active cloud /api/remote.mux WebSocket must stay open on profile push');
  assert.equal(reconnectCount, 1);
  assert.equal(store.getSnapshot().user.displayName, 'Renamed');
  assert.equal(store.getSnapshot().user.avatarUrl, 'https://wisle.example/a2.png');

  ac.abort();
  await eventsIter.return?.();
  boot.dispose();
  store.dispose();
});

test('BUG-08: multiplexer-boot triggers non-blocking session refresh on late cloud attach and when peer devices come online', async () => {
  let refreshes = 0;
  let reconnectCount = 0;
  const fakeWin = {};
  const mock = createMockCloudApi({
    signedIn: false,
    user: null,
    activeSpaceId: '',
    spaces: [],
    deviceState: { state: 'signed-out', canConnect: false, deviceId: null, reason: null },
    serverDevices: [],
    proxyBaseUrl: null,
  });
  const store = createCloudStore({ cloudApi: mock.api });
  const boot = bootstrapCloudMultiplexer({
    cloudStore: store,
    cloudApi: mock.api,
    windowObj: fakeWin,
    connection: { reconnect() { reconnectCount += 1; } },
    refreshSessions: () => { refreshes += 1; },
    createLocalBackend: () => createFakeStreamBackend(null, () => ({ ok: true, value: { items: [] } })),
    createCloudBackend: (spaceId) => createFakeStreamBackend(spaceId, () => ({ ok: true, value: { items: [] } })),
  });

  await store.start();
  await boot.sync();
  assert.equal(refreshes, 0);

  // 1) Late cloud backend attach schedules a non-blocking session refresh
  mock.emit({
    signedIn: true,
    user: { id: 'u-late' },
    activeSpaceId: 'sp-hub',
    accountHubSpaceId: 'sp-hub',
    spaces: [{ spaceId: 'sp-hub', kind: 'personal', ownerUserId: 'u-late' }],
    deviceState: { state: 'active', canConnect: true, deviceId: 'dev-self' },
    serverDevices: [
      { deviceId: 'dev-self', machineId: 'mch-self', isCurrent: true, online: true },
      { deviceId: 'dev-mac', machineId: 'mch-mac', isCurrent: false, online: false },
    ],
    proxyBaseUrl: 'http://127.0.0.1:41960/cloud-proxy',
  });
  await new Promise((r) => setTimeout(r, 15));
  assert.equal(boot.isActive(), true);
  assert.equal(reconnectCount, 1);
  assert.equal(refreshes, 1, 'late cloud attach must trigger a non-blocking session refresh');

  // 2) Peer device coming online later (via cloudStore listDevices refresh) triggers session refresh without reconnecting WS
  mock.emit({
    serverDevices: [
      { deviceId: 'dev-self', machineId: 'mch-self', isCurrent: true, online: true },
      { deviceId: 'dev-mac', machineId: 'mch-mac', isCurrent: false, online: true },
    ],
  });
  await store.refreshDetails();
  await new Promise((r) => setTimeout(r, 15));
  assert.equal(reconnectCount, 1, 'peer coming online must NOT force local connection reconnect');
  assert.equal(refreshes, 2, 'newly online peer device must trigger a non-blocking session refresh');

  // 3) Steady state with same online peer does NOT spam redundant refreshes
  await store.refreshDetails();
  await new Promise((r) => setTimeout(r, 15));
  assert.equal(refreshes, 2);

  // 4) Peer goes offline then comes back online -> refreshes again cleanly
  mock.emit({
    serverDevices: [
      { deviceId: 'dev-self', machineId: 'mch-self', isCurrent: true, online: true },
      { deviceId: 'dev-mac', machineId: 'mch-mac', isCurrent: false, online: false },
    ],
  });
  await store.refreshDetails();
  await new Promise((r) => setTimeout(r, 15));
  assert.equal(refreshes, 2);

  mock.emit({
    serverDevices: [
      { deviceId: 'dev-self', machineId: 'mch-self', isCurrent: true, online: true },
      { deviceId: 'dev-mac', machineId: 'mch-mac', isCurrent: false, online: true },
    ],
  });
  await store.refreshDetails();
  await new Promise((r) => setTimeout(r, 15));
  assert.equal(refreshes, 3);

  boot.dispose();
  store.dispose();
});

test('multiplexer-boot forwards cloudApi.resolveWorkspaceGitRemotes({ paths }) into workspace/follow local enrichment', async () => {
  const remoteCalls = [];
  const fakeWin = {};
  const mock = createMockCloudApi({
    signedIn: true,
    user: { id: 'u-git' },
    activeSpaceId: 'sp-hub',
    accountHubSpaceId: 'sp-hub',
    spaces: [{ spaceId: 'sp-hub', kind: 'personal', ownerUserId: 'u-git' }],
    deviceState: { state: 'active', canConnect: true, deviceId: 'dev-self' },
    proxyBaseUrl: 'http://127.0.0.1:41965/cloud-proxy',
  });
  const cloudApiWithGit = {
    ...mock.api,
    async resolveWorkspaceGitRemotes(payload) {
      remoteCalls.push(payload);
      return {
        ok: true,
        remotes: {
          'C:\\repos\\Wisle': 'github.com/wisle/wisle',
        },
      };
    },
  };
  const store = createCloudStore({ cloudApi: cloudApiWithGit });
  await store.start();

  const localBackend = {
    isAvailable: () => true,
    rpc: {
      call: async () => ({ ok: true, value: { items: [] } }),
      open(_channel, endpoint, _payload, signal) {
        return (async function* stream() {
          if (endpoint === 'workspace/follow') {
            yield {
              type: 'baseline',
              value: {
                items: [{ workspaceId: 'ws-local-1', title: 'Wisle', path: 'C:\\repos\\Wisle', sessionIds: [] }],
                archivedSessionIds: [],
                pinnedSessionIds: [],
              },
            };
          }
          await new Promise((resolve) => {
            if (signal?.aborted) resolve();
            else signal?.addEventListener('abort', () => resolve(), { once: true });
          });
        }());
      },
    },
  };

  const boot = bootstrapCloudMultiplexer({
    cloudStore: store,
    cloudApi: cloudApiWithGit,
    windowObj: fakeWin,
    createLocalBackend: () => localBackend,
    createCloudBackend: (spaceId) => createFakeStreamBackend(spaceId, () => ({ ok: true, value: { items: [] } })),
  });

  await boot.sync();
  assert.equal(boot.isActive(), true);

  const ac = new AbortController();
  const iter = fakeWin.__DSH_TRANSPORT__.rpc.open('/api', 'workspace/follow', { args: {} }, ac.signal)[Symbol.asyncIterator]();
  const baselineFrame = (await iter.next()).value;
  assert.equal(baselineFrame.type, 'baseline');
  const enrichedFrame = (await iter.next()).value;
  assert.equal(enrichedFrame.type, 'replace');
  const localItem = enrichedFrame.value.items.find((item) => item.workspaceId === 'ws-local-1');
  assert.equal(localItem?.gitRemoteKey, 'github.com/wisle/wisle');
  assert.deepEqual(remoteCalls, [{ paths: ['C:\\repos\\Wisle'] }]);

  ac.abort();
  await iter.return?.();
  boot.dispose();
  store.dispose();
});

test('cloud-store avoids refreshDetails storm on profile updates and throttles focus/visibility syncProfile', async () => {
  let clockMs = 1_750_000_000_000;
  let syncProfileCalls = 0;
  let billingCalls = 0;
  const winListeners = new Map();
  const docListeners = new Map();
  const fakeWindow = {
    addEventListener(type, fn) { winListeners.set(type, fn); },
    removeEventListener(type, fn) { if (winListeners.get(type) === fn) winListeners.delete(type); },
  };
  const fakeDocument = {
    visibilityState: 'hidden',
    addEventListener(type, fn) { docListeners.set(type, fn); },
    removeEventListener(type, fn) { if (docListeners.get(type) === fn) docListeners.delete(type); },
  };

  const mock = createMockCloudApi({
    signedIn: true,
    serverOrigin: 'https://wisle.example',
    user: { id: 'usr-1', displayName: 'A', avatarUrl: null, updatedAtMs: 1 },
    activeSpaceId: 'sp-1',
    spaces: [{ spaceId: 'sp-1', name: 'Personal' }],
    deviceState: { state: 'active', canConnect: true, deviceId: 'dev-1', reason: null },
    proxyBaseUrl: 'http://127.0.0.1:41960/cloud-proxy',
  });
  mock.api.syncProfile = async () => {
    syncProfileCalls += 1;
    return {
      ok: true,
      changed: true,
      state: {
        ...(await mock.api.getState()),
        user: { id: 'usr-1', displayName: `Synced-${syncProfileCalls}`, avatarUrl: `https://wisle.example/av${syncProfileCalls}.png`, updatedAtMs: 100 + syncProfileCalls },
      },
    };
  };
  mock.api.getBillingSummary = async () => {
    billingCalls += 1;
    return { ok: true, account: { balanceCents: 100, currency: 'USD', status: 'active' }, items: [] };
  };

  const store = createCloudStore({
    cloudApi: mock.api,
    windowObj: fakeWindow,
    documentObj: fakeDocument,
    now: () => clockMs,
    profileSyncCooldownMs: 10_000,
  });

  await store.start();
  const listDevicesAfterBoot = mock.calls.filter(([m]) => m === 'listDevices').length;
  assert.equal(listDevicesAfterBoot, 1);
  assert.equal(billingCalls, 1);

  // 1) Profile-only state push does NOT re-enter refreshDetails().
  mock.emit({ user: { id: 'usr-1', displayName: 'Pushed', avatarUrl: 'https://wisle.example/push.png', updatedAtMs: 50 } });
  await new Promise((r) => setTimeout(r, 15));
  assert.equal(mock.calls.filter(([m]) => m === 'listDevices').length, 1);
  assert.equal(store.getSnapshot().user.displayName, 'Pushed');

  // 2) subscriptionSyncVersion increment triggers lightweight getBillingSummary only, not refreshDetails.
  mock.emit({ subscriptionSyncVersion: 1 });
  await new Promise((r) => setTimeout(r, 15));
  assert.equal(billingCalls, 2);
  assert.equal(mock.calls.filter(([m]) => m === 'listDevices').length, 1);

  // 3) window.focus calls syncProfile + billing (never refreshDetails) and throttles within 10s cooldown.
  winListeners.get('focus')();
  await new Promise((r) => setTimeout(r, 15));
  assert.equal(syncProfileCalls, 1);
  assert.equal(billingCalls, 3);
  assert.equal(mock.calls.filter(([m]) => m === 'listDevices').length, 1);
  assert.equal(store.getSnapshot().user.displayName, 'Synced-1');

  // Within 10s cooldown -> visibilitychange('visible') is throttled.
  clockMs += 5_000;
  fakeDocument.visibilityState = 'visible';
  docListeners.get('visibilitychange')();
  await new Promise((r) => setTimeout(r, 15));
  assert.equal(syncProfileCalls, 1);

  // After 10s cooldown -> visibilitychange('visible') triggers syncProfile again.
  clockMs += 6_000;
  docListeners.get('visibilitychange')();
  await new Promise((r) => setTimeout(r, 15));
  assert.equal(syncProfileCalls, 2);
  assert.equal(store.getSnapshot().user.displayName, 'Synced-2');

  // 4) dispose() detaches window/document listeners cleanly.
  store.dispose();
  assert.equal(winListeners.size, 0);
  assert.equal(docListeners.size, 0);
});

test('multiplexer-boot ignores spaceIds order permutations without rebuilding cloud backends or triggering reconnect', async () => {
  let reconnectCount = 0;
  let cloudFactoryCalls = 0;
  const fakeWin = { location: { protocol: 'http:', host: '127.0.0.1:41965' } };

  const mock = createMockCloudApi({
    signedIn: true,
    user: { id: 'usr-order' },
    activeSpaceId: 'sp-alpha',
    spaces: [{ spaceId: 'sp-beta' }, { spaceId: 'sp-alpha' }, { spaceId: 'sp-gamma' }],
    deviceState: { state: 'active', canConnect: true, deviceId: 'dev-1', reason: null },
    proxyBaseUrl: 'http://127.0.0.1:41966/cloud-proxy',
  });
  const store = createCloudStore({ cloudApi: mock.api });
  const boot = bootstrapCloudMultiplexer({
    cloudStore: store,
    cloudApi: mock.api,
    windowObj: fakeWin,
    connection: { reconnect() { reconnectCount += 1; } },
    createCloudBackend: (spaceId) => {
      cloudFactoryCalls += 1;
      return createFakeStreamBackend(spaceId, async () => ({ ok: true, value: { spaceId } }));
    },
  });

  await store.start();
  await boot.sync();
  assert.equal(boot.isActive(), true);
  assert.equal(reconnectCount, 1);
  assert.equal(cloudFactoryCalls, 1);
  assert.deepEqual([...boot.getMux().$mux.cloudBackends.keys()], ['sp-alpha']);

  // Membership order changes do not affect the currently chosen Space.
  mock.emit({
    spaces: [{ spaceId: 'sp-gamma' }, { spaceId: 'sp-alpha' }, { spaceId: 'sp-beta' }],
  });
  assert.equal(reconnectCount, 1);
  assert.equal(cloudFactoryCalls, 1);
  assert.deepEqual([...boot.getMux().$mux.cloudBackends.keys()], ['sp-alpha']);

  boot.dispose();
  store.dispose();
});

test('harness-rpc-backend resetStreams() closes half-open/in-flight sockets with carrier error, enforces connect timeout, and prevents dispose leaks', async () => {
  // 1) Half-open active socket reset through wrappedRpc.resetStreams()
  const sockets = [];
  const fakeWin = { location: { protocol: 'http:', host: '127.0.0.1:41970' } };
  const mock = createMockCloudApi({
    signedIn: true,
    user: { id: 'usr-rst' },
    activeSpaceId: 'sp-alpha',
    spaces: [{ spaceId: 'sp-alpha' }],
    deviceState: { state: 'active', canConnect: true, deviceId: 'dev-1', reason: null },
    proxyBaseUrl: 'http://127.0.0.1:41971/cloud-proxy',
  });
  const store = createCloudStore({ cloudApi: mock.api });
  const boot = bootstrapCloudMultiplexer({
    cloudStore: store,
    cloudApi: mock.api,
    windowObj: fakeWin,
    fetchImpl: async () => new Response(JSON.stringify({ ok: true, value: {} }), { status: 200 }),
    wsFactory: (url, protocols) => createMockMuxWebSocket(url, protocols, sockets),
  });
  await store.start();
  await boot.sync();

  const ac1 = new AbortController();
  const stream1 = fakeWin.__DSH_TRANSPORT__.rpc.open('/api', '$events', { args: {} }, ac1.signal)[Symbol.asyncIterator]();
  await new Promise((r) => setTimeout(r, 15));
  const localSocketsBefore = sockets.filter((s) => s.url === 'ws://127.0.0.1:41970/api/remote.mux');
  assert.equal(localSocketsBefore.length, 1);
  const firstLocalWs = localSocketsBefore[0];
  assert.equal(firstLocalWs.readyState, 1);

  // Simulate half-open reset requested by gateway: physical WS must close and a new open creates a fresh WS
  fakeWin.__DSH_TRANSPORT__.rpc.resetStreams('reconnect-requested');
  assert.equal(firstLocalWs.readyState, 3);
  ac1.abort();
  await stream1.return?.().catch(() => { /* stream already aborted during test teardown */ });

  const ac2 = new AbortController();
  const stream2 = fakeWin.__DSH_TRANSPORT__.rpc.open('/api', '$events', { args: {} }, ac2.signal)[Symbol.asyncIterator]();
  await new Promise((r) => setTimeout(r, 15));
  const localSocketsAfter = sockets.filter((s) => s.url === 'ws://127.0.0.1:41970/api/remote.mux');
  assert.equal(localSocketsAfter.length, 2);
  assert.equal(localSocketsAfter[1].readyState, 1);
  ac2.abort();
  await stream2.return?.().catch(() => { /* stream already aborted during test teardown */ });
  boot.dispose();
  store.dispose();

  // 2) Direct harness-rpc-backend: connect timeout, in-flight dispose cleanup, and readyState guard on sendOpenFrame
  const manualSockets = [];
  const createManualSocket = (url, protocols) => {
    const listeners = new Map();
    const sock = {
      url,
      protocols,
      readyState: 0,
      closedCount: 0,
      sentFrames: [],
      addEventListener(type, fn) {
        const list = listeners.get(type) || [];
        list.push(fn);
        listeners.set(type, list);
      },
      send(raw) { sock.sentFrames.push(JSON.parse(raw)); },
      close() {
        sock.closedCount += 1;
        sock.readyState = 3;
        for (const fn of [...(listeners.get('close') || [])]) fn({});
      },
      emitOpen() {
        sock.readyState = 1;
        for (const fn of [...(listeners.get('open') || [])]) fn({});
      },
    };
    manualSockets.push(sock);
    return sock;
  };

  // 2a) Connect timeout rejects with gateway/carrier-lost and closes stalled socket
  const timeoutBackend = createHttpBackendDescriptor({
    spaceId: null,
    baseUrl: 'http://127.0.0.1:41972',
    isAvailable: () => true,
    wsConnectTimeoutMs: 25,
    wsFactory: createManualSocket,
  });
  const timedIter = timeoutBackend.rpc.open('/api', '$events', {})[Symbol.asyncIterator]();
  await assert.rejects(
    () => timedIter.next(),
    (err) => err?.code === 'gateway/carrier-lost' && err?.dshRemoteStreamFailure?.kind === 'carrier',
  );
  assert.equal(manualSockets[0].closedCount >= 1, true);
  timeoutBackend.dispose();

  // 2b) dispose() while socket is still connecting closes the in-flight socket and prevents orphan leak
  const disposeBackend = createHttpBackendDescriptor({
    spaceId: null,
    baseUrl: 'http://127.0.0.1:41973',
    isAvailable: () => true,
    wsConnectTimeoutMs: 5_000,
    wsFactory: createManualSocket,
  });
  const inFlightIter = disposeBackend.rpc.open('/api', '$events', {})[Symbol.asyncIterator]();
  const pendingNext = inFlightIter.next();
  assert.equal(manualSockets.length, 2);
  disposeBackend.dispose();
  await assert.rejects(
    () => pendingNext,
    (err) => err?.code === 'gateway/carrier-lost',
  );
  assert.equal(manualSockets[1].closedCount >= 1, true);

  // 2c) readyState !== 1 right before sendOpenFrame throws carrier error immediately
  const guardBackend = createHttpBackendDescriptor({
    spaceId: null,
    baseUrl: 'http://127.0.0.1:41974',
    isAvailable: () => true,
    wsConnectTimeoutMs: 5_000,
    wsFactory: (url, protocols) => {
      const sock = createManualSocket(url, protocols);
      queueMicrotask(() => {
        sock.emitOpen();
        sock.readyState = 2; // CLOSING before sendOpenFrame executes
      });
      return sock;
    },
  });
  const guardIter = guardBackend.rpc.open('/api', '$events', {})[Symbol.asyncIterator]();
  await assert.rejects(
    () => guardIter.next(),
    (err) => err?.code === 'gateway/carrier-lost' && err?.dshRemoteStreamFailure?.kind === 'carrier',
  );
  guardBackend.dispose();
});

test('cloud-store normalizes tunnelState/tunnelError/tunnelReconnectAttempt and reconnect() uses bridge.reconnect or falls back to syncProfile', async () => {
  let reconnectCalls = 0;
  let syncProfileCalls = 0;
  const mock = createMockCloudApi({
    signedIn: true,
    user: { id: 'usr-tun' },
    activeSpaceId: 'sp-1',
    spaces: [{ spaceId: 'sp-1' }],
    deviceState: { state: 'active', canConnect: true, deviceId: 'dev-1', reason: null },
    tunnelConnected: false,
    tunnelState: 'reconnecting',
    tunnelError: 'ETIMEDOUT',
    tunnelReconnectAttempt: 3,
    proxyBaseUrl: 'http://127.0.0.1:41980',
  });
  mock.api.reconnect = async (payload) => {
    reconnectCalls += 1;
    mock.emit({
      tunnelConnected: true,
      tunnelState: 'connected',
      tunnelError: '',
      tunnelReconnectAttempt: 0,
    });
    return { ok: true, payload };
  };

  const store = createCloudStore({ cloudApi: mock.api });
  await store.start();
  assert.equal(store.getSnapshot().tunnelState, 'reconnecting');
  assert.equal(store.getSnapshot().tunnelError, 'ETIMEDOUT');
  assert.equal(store.getSnapshot().tunnelReconnectAttempt, 3);

  const res = await store.reconnect({ reason: 'user-click' });
  assert.equal(res.ok, true);
  assert.equal(reconnectCalls, 1);
  assert.equal(store.getSnapshot().tunnelConnected, true);
  assert.equal(store.getSnapshot().tunnelState, 'connected');
  assert.equal(store.getSnapshot().tunnelError, '');
  assert.equal(store.getSnapshot().tunnelReconnectAttempt, 0);
  store.dispose();

  // Legacy bridge without reconnect() gracefully falls back to syncProfile()
  const legacyMock = createMockCloudApi({
    signedIn: true,
    user: { id: 'usr-legacy' },
    activeSpaceId: 'sp-1',
    spaces: [{ spaceId: 'sp-1' }],
    deviceState: { state: 'active', canConnect: true, deviceId: 'dev-1', reason: null },
    tunnelConnected: false,
  });
  legacyMock.api.syncProfile = async () => {
    syncProfileCalls += 1;
    return { ok: true, changed: true, state: { ...(await legacyMock.api.getState()), tunnelConnected: true } };
  };
  const legacyStore = createCloudStore({ cloudApi: legacyMock.api });
  await legacyStore.start();
  assert.equal(legacyStore.getSnapshot().tunnelState, 'disconnected');
  const legacyRes = await legacyStore.reconnect();
  assert.equal(legacyRes.ok, true);
  assert.equal(syncProfileCalls, 1);
  assert.equal(legacyStore.getSnapshot().tunnelConnected, true);
  assert.equal(legacyStore.getSnapshot().tunnelState, 'connected');
  legacyStore.dispose();
});

test('multiplexer-boot syncs cloud execution target metadata from session/list and $events api-session/added into cloudStore', async () => {
  const fakeWin = {};
  const mock = createMockCloudApi({
    signedIn: true,
    user: { id: 'usr-meta' },
    activeSpaceId: 'sp-meta',
    spaces: [{ spaceId: 'sp-meta', name: 'Meta Space' }],
    deviceState: { state: 'active', canConnect: true, deviceId: 'dev-pc', reason: null },
    proxyBaseUrl: 'http://127.0.0.1:41990/cloud-proxy',
  });
  const store = createCloudStore({ cloudApi: mock.api });
  const boot = bootstrapCloudMultiplexer({
    cloudStore: store,
    cloudApi: mock.api,
    windowObj: fakeWin,
    createLocalBackend: () => ({
      isAvailable: () => true,
      fetch: async () => new Response('ok'),
      rpc: {
        call: async (_ch, ep) => (ep === 'session/list' ? { ok: true, value: { items: [] } } : { ok: true, value: {} }),
        open: async function* (_ch, ep) {
          if (ep === '$events') {
            yield { type: 'ready', clientId: 'local-1', host: {} };
            await new Promise((r) => setTimeout(r, 30));
          }
        },
      },
    }),
    createCloudBackend: (spaceId) => ({
      spaceId,
      isAvailable: () => true,
      fetch: async () => new Response('ok'),
      rpc: {
        call: async (_ch, ep) => {
          if (ep === 'session/list') {
            return {
              ok: true,
              value: {
                items: [
                  { sessionId: 'ses-box-1', updatedAt: 200, running: false, blank: false, targetMode: 'cloud-sandbox', executionTarget: { kind: 'sandbox' } },
                  { sessionId: 'ses-dev-1', updatedAt: 100, running: false, blank: false, targetMode: 'cloud-local-target', targetDeviceId: 'dev-pc', executionTarget: { kind: 'local-daemon', deviceId: 'dev-pc' } },
                ],
              },
            };
          }
          return { ok: true, value: {} };
        },
        open: async function* (_ch, ep) {
          if (ep === '$events') {
            yield { type: 'ready', clientId: 'cloud-1', host: {} };
            yield {
              type: 'emit',
              event: 'api-session/added',
              args: [{ sessionId: 'ses-added-1', updatedAt: 300, running: false, blank: false, targetMode: 'cloud-sandbox', executionTarget: { kind: 'sandbox' } }],
            };
            await new Promise((r) => setTimeout(r, 30));
          }
        },
      },
    }),
  });

  await store.start();
  await boot.sync();

  const listRes = await fakeWin.__DSH_TRANSPORT__.rpc.call('/api', 'session/list', { args: {} });
  assert.equal(listRes.ok, true);
  assert.equal(store.getSnapshot().sessionTargets['cloud:sp-meta:ses-box-1'], 'cloud-sandbox');
  assert.equal(store.getSnapshot().sessionTargets['cloud:sp-meta:ses-dev-1'], 'cloud-local-target');
  assert.equal(store.getSnapshot().sessionTargetMeta['cloud:sp-meta:ses-dev-1']?.deviceId, 'dev-pc');

  const controller = new AbortController();
  for await (const frame of fakeWin.__DSH_TRANSPORT__.rpc.open('/api', '$events', {}, controller.signal)) {
    if (frame?.type === 'emit' && frame.event === 'api-session/added') {
      controller.abort();
      break;
    }
  }
  assert.equal(store.getSnapshot().sessionTargets['cloud:sp-meta:ses-added-1'], 'cloud-sandbox');

  boot.dispose();
  store.dispose();
});

test('multiplexer-boot routes session/create inside a cloud workspace parent even while global executionTarget is local', async () => {
  const cloudCalls = [];
  const localCalls = [];
  const mock = createMockCloudApi({
    signedIn: true,
    serverMode: 'official',
    serverOrigin: 'https://wisle.test',
    user: { id: 'u-cloud-parent' },
    activeSpaceId: 'sp-alpha',
    spaces: [{ spaceId: 'sp-alpha', name: 'Ayase Personal', role: 'owner' }],
    deviceState: { state: 'active', canConnect: true, deviceId: 'dev-local', reason: null },
    serverDevices: [
      { deviceId: 'dev-local', isCurrent: true, online: true },
      { deviceId: 'dev-remote', isCurrent: false, online: true },
    ],
    tunnelConnected: true,
    proxyBaseUrl: 'http://127.0.0.1:43120/cloud-proxy',
  });
  const store = createCloudStore({ cloudApi: mock.api });
  await store.start();
  const fakeWin = {
    __DSH_TRANSPORT__: { loadBundle: () => {}, rpc: { call: async () => ({ ok: true }), open: () => (async function* () {})() } },
  };
  const boot = bootstrapCloudMultiplexer({
    cloudApi: mock.api,
    cloudStore: store,
    windowObj: fakeWin,
    createLocalBackend: () => createFakeStreamBackend(null, (ep, payload) => {
      localCalls.push({ ep, payload });
      return { ok: true, value: { sessionId: 'loc-ses' } };
    }),
    createCloudBackend: (spaceId) => createFakeStreamBackend(spaceId, (ep, payload) => {
      cloudCalls.push({ spaceId, ep, payload });
      return { ok: true, value: { sessionId: 'cld-in-ws' } };
    }),
  });
  await boot.sync();

  // 1) Default global executionTarget is 'local'; creating inside a cloud parent workspace must route to that cloud space without Target mismatch.
  assert.equal(store.getSnapshot().executionTarget, 'local');
  const fromLocalTarget = await fakeWin.__DSH_TRANSPORT__.rpc.call('/api', 'session/create', {
    args: { request: { workspaceId: 'cloud:sp-alpha:ws_space_sp-alpha' } },
  });
  assert.equal(fromLocalTarget.ok, true);
  assert.equal(fromLocalTarget.value.sessionId, 'cloud:sp-alpha:cld-in-ws');
  assert.equal(localCalls.length, 0);
  assert.equal(cloudCalls.length, 1);
  assert.equal(cloudCalls[0].spaceId, 'sp-alpha');
  assert.equal(cloudCalls[0].payload.args.request.workspaceId, 'ws_space_sp-alpha');
  assert.equal(cloudCalls[0].payload.args.request.executionTarget, undefined);
  assert.equal(store.getSnapshot().executionTarget, 'local');

  // 2) Active cloud-local-target still propagates executionTarget when creating inside the matching active space's cloud workspace.
  store.setExecutionTarget('cloud-local-target', { targetDeviceId: 'dev-remote' });
  const fromHybridTarget = await fakeWin.__DSH_TRANSPORT__.rpc.call('/api', 'session/create', {
    args: { request: { workspaceId: 'cloud:sp-alpha:ws_space_sp-alpha' } },
  });
  assert.equal(fromHybridTarget.ok, true);
  assert.deepEqual(cloudCalls[1].payload.args.request.executionTarget, {
    kind: 'local-daemon',
    deviceId: 'dev-remote',
  });

  // 3) Stale cloud workspace from an inactive space fails cleanly as carrier-lost (unavailable space) without leaking active space's deviceId or raising Target mismatch.
  const otherSpaceRes = await fakeWin.__DSH_TRANSPORT__.rpc.call('/api', 'session/create', {
    args: { request: { workspaceId: 'cloud:sp-stale:ws_space_sp-stale' } },
  });
  assert.equal(otherSpaceRes.ok, false);
  assert.equal(otherSpaceRes.error.code, 'gateway/carrier-lost');
  assert.match(otherSpaceRes.error.message, /sp-stale/);

  // 4) Readonly / unavailable cloud sandbox still rejects with localized unavailability rather than bypassing checks or raising Target mismatch.
  store.setExecutionTarget('local');
  mock.emit({ spaces: [{ spaceId: 'sp-alpha', name: 'Ayase Personal', role: 'viewer' }] });
  const viewerRes = await fakeWin.__DSH_TRANSPORT__.rpc.call('/api', 'session/create', {
    args: { request: { workspaceId: 'cloud:sp-alpha:ws_space_sp-alpha' } },
  });
  assert.equal(viewerRes.ok, false);
  assert.equal(viewerRes.error.code, 'gateway/carrier-lost');
  assert.doesNotMatch(viewerRes.error.message, /Target mismatch/i);

  boot.dispose();
  store.dispose();
});

test('settleSessionCreateCall falls back to response.value.session target metadata and session/ensureBlank records virtualized targets', async () => {
  const recorded = [];
  const state = {
    signedIn: true,
    serverOrigin: 'https://wisle.test',
    user: { id: 'u-blank' },
    activeSpaceId: 'sp-alpha',
    spaces: [{ spaceId: 'sp-alpha', name: 'Alpha', role: 'owner' }],
    deviceState: { state: 'active', canConnect: true, deviceId: 'dev-local', reason: null },
    serverDevices: [
      { deviceId: 'dev-local', isCurrent: true, online: true },
      { deviceId: 'dev-remote', isCurrent: false, online: true },
    ],
    tunnelConnected: true,
    proxyBaseUrl: 'http://127.0.0.1:43120/cloud-proxy',
  };
  const mock = createMockCloudApi(state);
  const store = createCloudStore({ cloudApi: mock.api });
  await store.start();
  const context = { signedIn: true, serverOrigin: 'https://wisle.test', userId: 'u-blank', activeSpaceId: 'sp-alpha' };
  const fakeStore = {
    recordSessionTarget(sessionId, mode, meta) {
      recorded.push({ sessionId, mode, meta });
    },
  };

  // 1) Direct unit tests on settleSessionCreateCall: top-level missing -> falls back to response.value.session
  settleSessionCreateCall({
    context,
    response: {
      ok: true,
      value: {
        sessionId: 'cloud:sp-alpha:ses-nested-local',
        session: {
          sessionId: 'cloud:sp-alpha:ses-nested-local',
          targetMode: 'local-target',
          targetDeviceId: 'dev-remote',
          executionTarget: { kind: 'local-daemon', deviceId: 'dev-remote' },
        },
      },
    },
    getEffectiveState: () => store.getSnapshot(),
    store: fakeStore,
  });
  settleSessionCreateCall({
    context,
    response: {
      ok: true,
      value: {
        sessionId: 'cloud:sp-alpha:ses-nested-sandbox',
        session: { executionTarget: { kind: 'sandbox' } },
      },
    },
    getEffectiveState: () => store.getSnapshot(),
    store: fakeStore,
  });
  settleSessionCreateCall({
    context,
    response: {
      ok: true,
      value: {
        sessionId: 'cloud:sp-alpha:ses-top-wins',
        targetMode: 'cloud-sandbox',
        session: { targetMode: 'local-target', targetDeviceId: 'dev-remote' },
      },
    },
    getEffectiveState: () => store.getSnapshot(),
    store: fakeStore,
  });
  settleSessionCreateCall({
    context,
    response: {
      ok: true,
      value: {
        sessionId: 'cloud:sp-alpha:ses-bare',
        session: null,
      },
    },
    getEffectiveState: () => store.getSnapshot(),
    store: fakeStore,
  });
  assert.deepEqual(recorded, [
    { sessionId: 'cloud:sp-alpha:ses-nested-local', mode: 'cloud-local-target', meta: { spaceId: 'sp-alpha', deviceId: 'dev-remote' } },
    { sessionId: 'cloud:sp-alpha:ses-nested-sandbox', mode: 'cloud-sandbox', meta: { spaceId: 'sp-alpha', deviceId: '' } },
    { sessionId: 'cloud:sp-alpha:ses-top-wins', mode: 'cloud-sandbox', meta: { spaceId: 'sp-alpha', deviceId: '' } },
    { sessionId: 'cloud:sp-alpha:ses-bare', mode: 'cloud-unconfirmed', meta: { spaceId: 'sp-alpha', deviceId: '' } },
  ]);

  // 2) End-to-end session/ensureBlank through bootstrapCloudMultiplexer wrappedRpc
  let nextResponse = null;
  const fakeWin = {
    __DSH_TRANSPORT__: { loadBundle: () => {}, rpc: { call: async () => ({ ok: true }), open: () => (async function* () {})() } },
  };
  const boot = bootstrapCloudMultiplexer({
    cloudApi: mock.api,
    cloudStore: store,
    windowObj: fakeWin,
    createLocalBackend: () => createFakeStreamBackend(null, () => ({ ok: true, value: { sessionId: 'loc-blank' } })),
    createCloudBackend: (spaceId) => createFakeStreamBackend(spaceId, () => ({ ok: true, value: nextResponse })),
  });
  await boot.sync();

  // 2a) Bare `{ sessionId }` without `session` or `baseline` still virtualizes ID and never leaks raw ID
  store.setExecutionTarget('cloud-sandbox');
  nextResponse = { sessionId: 'raw-blank-bare' };
  const bareRes = await fakeWin.__DSH_TRANSPORT__.rpc.call('/api', 'session/ensureBlank', { args: { request: { noDirectory: true } } });
  assert.equal(bareRes.ok, true);
  assert.equal(bareRes.value.sessionId, 'cloud:sp-alpha:raw-blank-bare');
  assert.equal(bareRes.value.backend, 'cloud');
  assert.equal(bareRes.value.spaceId, 'sp-alpha');
  assert.equal(store.getSnapshot().sessionTargets['cloud:sp-alpha:raw-blank-bare'], 'cloud-unconfirmed');

  // 2b) Top-level target metadata on `session/ensureBlank`
  store.setExecutionTarget('cloud-local-target', { targetDeviceId: 'dev-remote' });
  nextResponse = {
    sessionId: 'raw-blank-top',
    targetMode: 'local-target',
    targetDeviceId: 'dev-remote',
    executionTarget: { kind: 'local-daemon', deviceId: 'dev-remote' },
  };
  const topRes = await fakeWin.__DSH_TRANSPORT__.rpc.call('/api', 'session/ensureBlank', { args: { request: { noDirectory: true } } });
  assert.equal(topRes.ok, true);
  assert.equal(topRes.value.sessionId, 'cloud:sp-alpha:raw-blank-top');
  assert.equal(store.getSnapshot().sessionTargets['cloud:sp-alpha:raw-blank-top'], 'cloud-local-target');
  assert.equal(store.getSnapshot().sessionTargetMeta['cloud:sp-alpha:raw-blank-top']?.deviceId, 'dev-remote');

  // 2c) Nested target metadata inside `value.session` on `session/ensureBlank`
  nextResponse = {
    sessionId: 'raw-blank-nested',
    reused: true,
    session: {
      sessionId: 'raw-blank-nested',
      targetMode: 'cloud-local-target',
      targetDeviceId: 'dev-remote',
      executionTarget: { kind: 'local-daemon', deviceId: 'dev-remote' },
    },
    baseline: { type: 'baseline', header: { id: 'raw-blank-nested' } },
  };
  const nestedRes = await fakeWin.__DSH_TRANSPORT__.rpc.call('/api', 'session/ensureBlank', { args: { request: { noDirectory: true } } });
  assert.equal(nestedRes.ok, true);
  assert.equal(nestedRes.value.sessionId, 'cloud:sp-alpha:raw-blank-nested');
  assert.equal(nestedRes.value.session.sessionId, 'cloud:sp-alpha:raw-blank-nested');
  assert.equal(nestedRes.value.baseline.header.id, 'cloud:sp-alpha:raw-blank-nested');
  assert.equal(store.getSnapshot().sessionTargets['cloud:sp-alpha:raw-blank-nested'], 'cloud-local-target');
  assert.equal(store.getSnapshot().sessionTargetMeta['cloud:sp-alpha:raw-blank-nested']?.deviceId, 'dev-remote');

  // 2d) Top-level executionTarget: sandbox is NOT overridden by conflicting session.targetMode
  nextResponse = {
    sessionId: 'raw-blank-top-sandbox',
    executionTarget: { kind: 'sandbox' },
    session: {
      sessionId: 'raw-blank-top-sandbox',
      targetMode: 'local-target',
      targetDeviceId: 'dev-remote',
      executionTarget: { kind: 'local-daemon', deviceId: 'dev-remote' },
    },
  };
  const topSandboxRes = await fakeWin.__DSH_TRANSPORT__.rpc.call('/api', 'session/ensureBlank', { args: { request: { noDirectory: true } } });
  assert.equal(topSandboxRes.ok, true);
  assert.equal(topSandboxRes.value.targetMode, undefined);
  assert.equal(topSandboxRes.value.targetDeviceId, undefined);
  assert.equal(store.getSnapshot().sessionTargets['cloud:sp-alpha:raw-blank-top-sandbox'], 'cloud-sandbox');

  // 2e) Normalized endpoints (`/session/ensureBlank`, `api/session/ensureBlank`, `/api/session/create`, `/session/list`) still trigger settlement
  nextResponse = {
    sessionId: 'raw-blank-slash',
    session: { sessionId: 'raw-blank-slash', targetMode: 'cloud-local-target', targetDeviceId: 'dev-remote' },
  };
  await fakeWin.__DSH_TRANSPORT__.rpc.call('/api', '/session/ensureBlank', { args: { request: { noDirectory: true } } });
  assert.equal(store.getSnapshot().sessionTargets['cloud:sp-alpha:raw-blank-slash'], 'cloud-local-target');
  assert.equal(store.getSnapshot().sessionTargetMeta['cloud:sp-alpha:raw-blank-slash']?.deviceId, 'dev-remote');

  nextResponse = {
    sessionId: 'raw-blank-api',
    executionTarget: { kind: 'sandbox' },
  };
  await fakeWin.__DSH_TRANSPORT__.rpc.call('/api', 'api/session/ensureBlank', { args: { request: { noDirectory: true } } });
  assert.equal(store.getSnapshot().sessionTargets['cloud:sp-alpha:raw-blank-api'], 'cloud-sandbox');

  nextResponse = {
    sessionId: 'raw-create-api',
    targetMode: 'local-target',
    targetDeviceId: 'dev-remote',
  };
  await fakeWin.__DSH_TRANSPORT__.rpc.call('/api', '/api/session/create', { args: { request: {} } });
  assert.equal(store.getSnapshot().sessionTargets['cloud:sp-alpha:raw-create-api'], 'cloud-local-target');

  nextResponse = {
    items: [
      { sessionId: 'raw-listed-slash', updatedAt: 100, running: false, blank: false, targetMode: 'cloud-sandbox', executionTarget: { kind: 'sandbox' } },
    ],
  };
  await fakeWin.__DSH_TRANSPORT__.rpc.call('/api', '/session/list', { args: {} });
  assert.equal(store.getSnapshot().sessionTargets['cloud:sp-alpha:raw-listed-slash'], 'cloud-sandbox');

  boot.dispose();
  store.dispose();
});
