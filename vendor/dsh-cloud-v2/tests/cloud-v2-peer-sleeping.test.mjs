import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import vm from 'node:vm';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { createDataRelay } from '../../../src/main/cloud-v2/ipc/data-relay.js';
import { buildPeerDeviceTargets } from '../../../src/main/cloud-v2/ipc/peer-ipc-helpers.js';
import { peerTargetOnline, resolveSessionTargetView } from '../src/client/peer-session.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PLUGIN_ROOT = path.resolve(__dirname, '..');
const REPO_ROOT = path.resolve(PLUGIN_ROOT, '..', '..');
const require = createRequire(path.join(REPO_ROOT, 'package.json'));
const esbuild = require('esbuild');

let cachedBundleText = null;
async function getBundleText() {
  if (cachedBundleText) return cachedBundleText;
  const built = await esbuild.build({
    absWorkingDir: REPO_ROOT,
    entryPoints: [path.join(PLUGIN_ROOT, 'src', 'client', 'index.jsx')],
    bundle: true,
    format: 'cjs',
    platform: 'browser',
    target: ['chrome120', 'es2022'],
    jsx: 'automatic',
    external: ['react', 'react/jsx-runtime'],
    alias: { '@deepseek-ai/dsh-client-ui-primitives': path.resolve(REPO_ROOT, 'src/main/test-fixtures/cloud-host-primitives.mjs') },
    plugins: [
      {
        name: 'ignore-css',
        setup(b) {
          b.onLoad({ filter: /\.css$/ }, () => ({ contents: 'export default "";', loader: 'js' }));
        },
      },
    ],
    write: false,
  });
  cachedBundleText = built.outputFiles[0].text;
  return cachedBundleText;
}

function createHookReact() {
  const Fragment = Symbol('Fragment');
  let cursor = 0;
  let hooks = [];
  const React = {
    Fragment,
    createElement: (type, props, ...children) => ({ type, props: { ...(props || {}), children: children.length <= 1 ? children[0] : children } }),
    useSyncExternalStore: (_sub, getSnap) => getSnap(),
    useState: (init) => {
      const idx = cursor++;
      if (!(idx in hooks)) hooks[idx] = typeof init === 'function' ? init() : init;
      return [hooks[idx], (v) => { hooks[idx] = typeof v === 'function' ? v(hooks[idx]) : v; }];
    },
    useEffect: () => {},
    useLayoutEffect: () => {},
    useMemo: (fn) => fn(),
    useRef: (init) => {
      const idx = cursor++;
      if (!(idx in hooks)) hooks[idx] = { current: init };
      return hooks[idx];
    },
    useCallback: (fn) => fn,
    useId: () => 'hook-id',
  };
  const jsxRuntime = { Fragment, jsx: (type, props) => ({ type, props }), jsxs: (type, props) => ({ type, props }) };
  return {
    React,
    jsxRuntime,
    render(Component, props) {
      hooks = [];
      const run = () => {
        cursor = 0;
        return renderTree(Component(props), hooks);
      };
      return run();
    },
  };
}

function renderTree(node, hooks) {
  if (node === null || node === undefined || typeof node === 'boolean') return null;
  if (typeof node === 'string' || typeof node === 'number') return String(node);
  if (Array.isArray(node)) return node.map((n) => renderTree(n, hooks)).filter(Boolean);
  if (typeof node.type === 'function') return renderTree(node.type(node.props || {}), hooks);
  return { tag: node.type, props: node.props || {}, children: renderTree(node.props?.children, hooks) };
}

function collectText(node) {
  if (node === null || node === undefined || typeof node === 'boolean') return '';
  if (typeof node === 'string' || typeof node === 'number') return String(node);
  if (Array.isArray(node)) return node.map(collectText).join('');
  return collectText(node.children ?? node.props?.children);
}

function findNodes(node, predicate, out = []) {
  if (!node || typeof node !== 'object') return out;
  if (Array.isArray(node)) {
    for (const item of node) findNodes(item, predicate, out);
    return out;
  }
  if (predicate(node)) out.push(node);
  findNodes(node.children, predicate, out);
  return out;
}

async function loadModule(extraSandbox = {}) {
  const code = await getBundleText();
  const mini = createHookReact();
  const sandbox = {
    console, setTimeout, clearTimeout, setInterval, clearInterval, queueMicrotask,
    URL, URLSearchParams, AbortController, AbortSignal, TextEncoder, Response, Headers,
    setImmediate,
    fetch: async () => new Response('{}', { status: 200 }),
    window: { innerWidth: 1280, innerHeight: 800, shell: {}, addEventListener() {}, removeEventListener() {} },
    ...extraSandbox,
  };
  sandbox.globalThis = sandbox;
  const mod = { exports: {} };
  vm.runInNewContext(`(function(require, module, exports) { ${code}\n})`, sandbox)((id) => {
    if (id === 'react') return mini.React;
    if (id === 'react/jsx-runtime') return mini.jsxRuntime;
    throw new Error(`Unexpected external: ${id}`);
  }, mod, mod.exports);
  return { mod: mod.exports, sandbox, mini };
}

async function waitFor(predicate, timeoutMs = 2000, label = 'condition') {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    if (predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error(`Timed out waiting for ${label}`);
}

function pushQueue() {
  const items = [];
  const waiters = [];
  let closed = false;
  return {
    push(item) {
      if (closed) return;
      const w = waiters.shift();
      if (w) w(item);
      else items.push(item);
    },
    close() {
      closed = true;
      for (const w of waiters.splice(0)) w(null);
    },
    async next(signal) {
      if (items.length) return items.shift();
      if (closed || signal?.aborted) return null;
      return new Promise((resolve) => {
        const onAbort = () => {
          const i = waiters.indexOf(done);
          if (i >= 0) waiters.splice(i, 1);
          resolve(null);
        };
        const done = (value) => { signal?.removeEventListener('abort', onAbort); resolve(value); };
        signal?.addEventListener('abort', onAbort, { once: true });
        waiters.push(done);
      });
    },
  };
}

function setupFixture() {
  const cloudKey = 'a'.repeat(64);
  const localKey = 'c'.repeat(64);
  const macMachineId = 'mch_' + 'b'.repeat(32);
  const winMachineId = 'mch_' + 'c'.repeat(32);
  const conn = { connectionId: 'owner', userId: 'user', spaceId: 'personal', origin: 'https://wisle.net', kind: 'primary-cloud', authState: 'authenticated' };
  const devices = [
    { deviceId: 'dev_mac', machineId: macMachineId, name: 'Mac mini', alias: 'Mac mini', platform: 'darwin', ownerUserId: 'user', online: true, status: 'online', cloudSharing: true },
    { deviceId: 'dev_win', machineId: winMachineId, name: 'Windows PC', alias: 'Windows PC', platform: 'win32', ownerUserId: 'user', online: true, status: 'online', cloudSharing: true },
  ];
  const [macPeerTarget, winPeerTarget] = buildPeerDeviceTargets({ accounts: { current: () => ({ conn, devices }) } });
  assert.ok(macPeerTarget && !macPeerTarget.generationId);
  assert.equal(macPeerTarget.capabilities.bots, true, 'peer-device target declares space-served bot capability');

  const macPrefix = `peer~${macMachineId}~`;
  const macRows = [
    { sessionId: `${macPrefix}session-1`, title: 'MAC-INIT live sync', cwd: '/Users/chisa/Wisle-Mac-Share-Test-1231', workspaceId: `${macPrefix}ws~root`, shareSource: 'live-peer', originMachineId: macMachineId, originDeviceId: 'dev_mac', originHostName: 'Mac mini', originPlatform: 'darwin' },
    { sessionId: `${macPrefix}session-2`, title: 'MAC-DEV-OK-K9P4', cwd: '/Users/chisa/Second', workspaceId: `${macPrefix}ws~second`, shareSource: 'live-peer', originMachineId: macMachineId, originDeviceId: 'dev_mac', originHostName: 'Mac mini', originPlatform: 'darwin' },
  ];
  const macWorkspaces = [
    { workspaceId: `${macPrefix}ws~root`, title: 'Wisle-Mac-Share-Test-1231', path: '/Users/chisa/Wisle-Mac-Share-Test-1231', sessionIds: [macRows[0].sessionId], createdAt: '2026-12-31T00:00:00.000Z', updatedAt: '2026-12-31T00:00:00.000Z', shareSource: 'live-peer', originMachineId: macMachineId, originDeviceId: 'dev_mac', originHostName: 'Mac mini', originPlatform: 'darwin' },
    { workspaceId: `${macPrefix}ws~empty`, title: 'Mac-Empty-Dir', path: '/Users/chisa/Mac-Empty-Dir', sessionIds: [], createdAt: '2026-12-31T00:00:00.000Z', updatedAt: '2026-12-31T00:00:00.000Z', shareSource: 'live-peer', originMachineId: macMachineId, originDeviceId: 'dev_mac', originHostName: 'Mac mini', originPlatform: 'darwin' },
  ];

  const wsQueue = pushQueue();
  const evQueue = pushQueue();
  const state = {
    sessions: [...macRows],
    workspaces: [...macWorkspaces],
    followSessions: [],
    offlineReads: [],
    ensureCalls: [],
    wakes: [],
    sandboxSessions: [{ sessionId: 'sandbox-cached-1', title: 'Cached sandbox chat', cwd: '/workspace/demo' }],
    history: [
      { type: 'event', event: { seq: 1, type: 'user/message', data: { content: 'MAC-INIT' } } },
      { type: 'event', event: { seq: 2, type: 'assistant/message', data: { content: 'MAC-DEV-OK-K9P4' } } },
    ],
    streamOpens: [],
  };

  const baseTargets = () => [
    { targetKey: localKey, connectionId: 'local', kind: 'local', displayName: '本机', runtimeState: 'online', state: 'Connected', authState: 'authenticated' },
    {
      targetKey: cloudKey, connectionId: 'owner', kind: 'primary-cloud', spaceId: 'personal', origin: 'https://wisle.net',
      displayName: 'Wisle 云端', generationId: 4, transport: 'desktop-ipc', available: true, authenticated: true,
      authState: 'authenticated', runtimeState: 'sleeping', state: 'Sleeping', connectionState: 'Sleeping', linkState: 'online',
      accessGates: { known: true, canControl: true, canDispatch: false }, capabilities: { sessionReadMode: 'legacyFollow' },
    },
    macPeerTarget, winPeerTarget,
  ];
  const snapshot = (stateSeq = 1, overrides = {}) => ({
    stateSeq,
    signedIn: true,
    connections: [conn],
    selfMachineId: winMachineId,
    devices,
    cloudShare: { enabled: true, online: true },
    targets: baseTargets(),
    ...overrides,
  });

  const spaceClient = {
    generationId: 4,
    rpc: {
      async call(_channel, endpoint, payload, signal) {
        signal?.throwIfAborted();
        if (endpoint === 'session/list') return { ok: true, value: { items: state.sessions.map((s) => ({ ...s })) } };
        if (endpoint === 'session/page') {
          const sid = payload?.args?.request?.address?.sessionId ?? payload?.args?.request?.sessionId;
          assert.ok(sid?.startsWith('peer~'), `session/page must use native peer id, got ${sid}`);
          return { ok: true, value: { records: state.history, cursor: 32, hasMore: false, sessionId: sid } };
        }
        if (endpoint === 'session/projections') return { ok: true, value: {} };
        throw new Error(`Unexpected unary endpoint ${endpoint}`);
      },
      open(_channel, endpoint, payload, signal) {
        return (async function* stream() {
          state.streamOpens.push({ endpoint, payload });
          if (endpoint === 'session/follow') {
            const sid = payload?.args?.request?.address?.sessionId ?? payload?.args?.request?.sessionId;
            assert.ok(sid?.startsWith('peer~'), `session/follow must use native peer id, got ${sid}`);
            state.followSessions.push(sid);
            yield { type: 'snapshot', header: { id: sid }, cursor: 32, records: state.history, hasMore: false };
            await new Promise((resolve) => signal?.addEventListener('abort', resolve, { once: true }));
            return;
          }
          if (endpoint === 'workspace/follow') {
            yield { type: 'baseline', value: { items: state.workspaces, scratchCwd: '/sandbox/scratch', archivedSessionIds: [], pinnedSessionIds: [] } };
            while (!signal?.aborted) {
              const frame = await wsQueue.next(signal);
              if (frame === null) return;
              yield frame;
            }
            return;
          }
          if (endpoint === '$events') {
            while (!signal?.aborted) {
              const frame = await evQueue.next(signal);
              if (frame === null) return;
              yield frame;
            }
            return;
          }
          throw new Error(`Unexpected stream endpoint ${endpoint}`);
        })();
      },
      resetStreams() {},
    },
    getSessionReadMode: () => 'legacyFollow',
  };

  const relay = createDataRelay();
  const mainRegistry = new Map([[cloudKey, spaceClient]]);
  const shown = new Map();
  const folders = new Map();
  const byId = {};
  const bridge = {
    getState: async () => snapshot(state.currentSeq || 1),
    onStateChanged() { return () => {}; },
    async ensureReady(input) {
      state.ensureCalls.push(input);
      if (input.wake) state.wakes.push(input);
      return { ok: false, code: 'RUNTIME_SLEEPING', error: { code: 'RUNTIME_SLEEPING', message: 'Space runtime is sleeping' }, probe: { reasonCode: 'RUNTIME_SLEEPING' } };
    },
    async readOffline(input) {
      if (input.sessionId) {
        state.offlineReads.push(input.sessionId);
        return { ok: false, code: 'RUNTIME_NOT_RUNNING' };
      }
      return {
        ok: true,
        value: {
          sessions: state.sandboxSessions,
          workspace: { items: [{ workspaceId: 'ws_offline_sandbox', path: '/workspace/demo', title: 'Offline Sandbox Folder', sessionIds: ['sandbox-cached-1'] }], archivedSessionIds: [], pinnedSessionIds: [] },
        },
      };
    },
    async dataRequest(msg) {
      try {
        return { ok: true, value: await relay.handle(mainRegistry, msg) };
      } catch (error) {
        return { ok: false, code: error.code || 'CLOUD_REQUEST_FAILED', message: error.message };
      }
    },
  };

  return {
    cloudKey, localKey, macMachineId, winMachineId, conn, devices, macRows, macWorkspaces, macPrefix, state, snapshot, wsQueue, evQueue,
    bridge, shown, folders, byId, relay,
    pushState(store, next) { store.applySnapshot(next); },
    host() {
      return {
        sessions: {
          handleSessionAdded: (row) => { shown.set(row.sessionId, row); byId[row.sessionId] = row; },
          handleSessionRemoved: (id) => { shown.delete(id); delete byId[id]; },
          handleSessionStatus: () => {},
          handleControlFrame: () => {},
        },
        workspaces: {
          list: {
            upsertView: (row) => folders.set(row.workspaceId, row),
            removeView: (id) => folders.delete(id),
            getSnapshot: () => ({ items: [...folders.values()] }),
          },
        },
      };
    },
    cleanup() {
      wsQueue.close();
      evQueue.close();
      relay.prune();
    },
  };
}

test('Sleeping sandbox + peer-device without generationId aggregates live peer folders/sessions, updates via streams, and never labels peer sleeping', async (t) => {
  const { mod, mini } = await loadModule();
  const fx = setupFixture();
  const store = mod.createCloudV2Store({ host: fx.host(), bridge: fx.bridge });
  t.after(() => { store.stop(); fx.cleanup(); });
  store.start();
  await store.refresh();

  await waitFor(() => fx.shown.size >= 2 && fx.folders.size >= 3, 2500, 'peer sessions and workspaces in sidebar stores');

  // peer-device targets without generationId do not register duplicate independent observers.
  const peerTargetKeys = store.getState().targets.filter((x) => x.kind === 'peer-device').map((x) => x.targetKey);
  assert.ok(peerTargetKeys.length === 2 && peerTargetKeys.every((k) => !store.registry.get(k)));

  const rows = [...fx.shown.values()].filter((r) => r.shareSource === 'live-peer');
  assert.equal(rows.length, 2);
  assert.ok(rows.every((r) => r.target.kind === 'peer-device' && r.target.originMachineId === fx.macMachineId));
  assert.ok(rows.some((r) => r.title === 'MAC-INIT live sync'), 'sidebar search indexes peer title');
  assert.ok([...fx.folders.values()].some((w) => w.path === '/Users/chisa/Mac-Empty-Dir'), 'empty live-peer folder visible');
  assert.ok([...fx.folders.values()].some((w) => w.path === '/workspace/demo'), 'sandbox offline folder preserved alongside peers');

  // Merged session/list via router transport includes live-peer rows for search/refresh.
  const merged = await store.router.call({ call: async () => ({ ok: true, value: { items: [] } }) }, '/api', 'session/list', { args: {} });
  assert.equal(merged.ok, true);
  assert.equal(merged.value.items.filter((r) => r.shareSource === 'live-peer').length, 2);

  // Neither the status strip nor the target switcher shows sandbox "休眠中" for a peer row.
  const row = rows[0];
  const stripEl = mini.React.createElement(mod.ComposerStatusStrip, { store, sessionId: row.sessionId, sessionTarget: row.target });
  const stripText = collectText(renderTree(stripEl, []));
  assert.ok(!stripText.includes('休眠中'), `status strip must not show 休眠中, got: ${stripText}`);
  assert.equal(findNodes(renderTree(stripEl, []), (n) => n.props?.['data-dshc-strip'] === 'runtime-paused').length, 0);

  const triggerEl = mini.React.createElement(mod.ComposerTargetTrigger, { store, sessionId: row.sessionId, sessionTarget: row.target });
  const triggerText = collectText(renderTree(triggerEl, []));
  assert.ok(!triggerText.includes('休眠中'), `target trigger must not show 休眠中, got: ${triggerText}`);

  // Live subscription updates: workspace upsert/remove and session added/removed over space streams.
  const newSessionNative = `${fx.macPrefix}session-3`;
  fx.state.sessions = [...fx.state.sessions, { ...fx.macRows[0], sessionId: newSessionNative, title: 'LIVE-ARRIVED-SESSION' }];
  fx.wsQueue.push({ type: 'upsert', workspace: { ...fx.macWorkspaces[0], workspaceId: `${fx.macPrefix}ws~live`, title: 'Live-New-Folder', path: '/Users/chisa/Live-New', sessionIds: [newSessionNative] } });
  fx.evQueue.push({ type: 'emit', event: 'api-session/added', args: [{ ...fx.macRows[0], sessionId: newSessionNative, title: 'LIVE-ARRIVED-SESSION' }] });
  await waitFor(() => [...fx.shown.values()].some((r) => r.title === 'LIVE-ARRIVED-SESSION') && [...fx.folders.values()].some((w) => w.path === '/Users/chisa/Live-New'), 2000, 'live peer stream increments');

  // Unshare / peer rows disappear from space session/list and workspace follow remove frames: no dead rows remain.
  for (const s of [...fx.state.sessions]) {
    fx.evQueue.push({ type: 'emit', event: 'api-session/removed', args: [s.sessionId] });
  }
  for (const w of fx.macWorkspaces) {
    fx.wsQueue.push({ type: 'remove', workspaceId: w.workspaceId });
  }
  fx.wsQueue.push({ type: 'remove', workspaceId: `${fx.macPrefix}ws~live` });
  await waitFor(() => {
    const remainingPeers = [...fx.shown.values()].filter((r) => r.shareSource === 'live-peer');
    const remainingPeerWs = [...fx.folders.values()].filter((w) => w.originMachineId === fx.macMachineId);
    return remainingPeers.length === 0 && remainingPeerWs.length === 0;
  }, 2500, 'unshared peer rows and workspaces cleaned up');
  assert.ok(fx.shown.size >= 1, 'sandbox offline session still present');
  assert.equal(fx.state.wakes.length, 0, 'sandbox never woken during peer catalog lifecycle');
});

test('Cold-open unknown peer sessionId via uiWorkspace.openSession auto-hydrates and loads full history first try without retry', async (t) => {
  const fx = setupFixture();
  const nativePeerId = fx.macRows[0].sessionId;
  const opened = [];
  const openedTargets = [];

  class FakeUiWorkspace {
    openSession(id, beforeOpen) {
      if (!fx.byId[id]) throw new Error(`sessions.retain: unknown session ${id}`);
      beforeOpen?.(id);
      opened.push(id);
      openedTargets.push('main');
      return id;
    }
  }
  const uiWorkspace = new FakeUiWorkspace();
  const ctx = {
    on: () => {},
    get: () => null,
    slots: { inject: (_name, fn) => { fn(); return () => {}; }, register: () => () => {} },
    sessions: {
      mainSessionId: { getSnapshot: () => null, subscribe: () => () => {} },
      list: { getSnapshot: () => ({ byId: fx.byId }) },
      handleSessionAdded: (row) => { fx.shown.set(row.sessionId, row); fx.byId[row.sessionId] = row; },
      handleSessionRemoved: (id) => { fx.shown.delete(id); delete fx.byId[id]; },
      handleControlFrame: () => {},
      retain: (id) => {
        if (!fx.byId[id]) throw new Error(`sessions.retain: unknown session ${id}`);
        return { sessionId: id };
      },
      refresh: async () => {},
    },
    workspaces: {
      list: {
        getSnapshot: () => ({ items: [...fx.folders.values()] }),
        upsertView: (row) => fx.folders.set(row.workspaceId, row),
        removeView: (id) => fx.folders.delete(id),
      },
    },
    uiWorkspace,
    modelDirectories: {},
    effect: (fn) => { ctx.__dispose = fn(); },
  };
  const { mod, sandbox } = await loadModule({
    window: { innerWidth: 1280, innerHeight: 800, shell: { cloudV2: fx.bridge }, addEventListener() {}, removeEventListener() {} },
  });
  mod.apply(ctx);
  t.after(() => { ctx.__dispose?.(); fx.cleanup(); });

  await waitFor(() => sandbox.__DSH_ENV_REGISTRY__?.list?.().some((c) => c.targetKey === fx.cloudKey), 2000, 'hub client registered');

  // Known local session path stays synchronous and untouched.
  fx.byId['local-known'] = { sessionId: 'local-known' };
  const syncRes = uiWorkspace.openSession('local-known');
  assert.equal(syncRes, 'local-known', 'known sessions keep synchronous openSession behavior');

  // Clear rows to simulate a brand-new cold open of a peer session not yet in directory store.
  fx.shown.clear();
  for (const k of Object.keys(fx.byId)) delete fx.byId[k];
  opened.length = 0;

  const result = uiWorkspace.openSession(nativePeerId);
  assert.ok(result && typeof result.then === 'function', 'unknown peer open returns a promise');
  await result;
  await waitFor(() => opened.length === 1, 2000, 'session opened once');

  const canonicalId = opened[0];
  assert.notEqual(canonicalId, nativePeerId, 'store row uses canonical client key');
  assert.equal(sandbox.__DSH_ENV_REGISTRY__.nativeSessionId(canonicalId), nativePeerId);

  const transport = sandbox.__DSH_TRANSPORT__;
  assert.equal(transport.getSessionReadMode(canonicalId), 'legacyFollow');

  // First session/follow loads full history directly from source via space connection (no offline cache, no sandbox wake).
  const stream = transport.routes.open(
    () => { throw new Error('must not fall back to local next'); },
    'session/follow',
    { args: { request: { address: { kind: 'session', sessionId: canonicalId }, activate: false } } },
    new AbortController().signal,
  );
  const frames = [];
  for await (const frame of stream) {
    frames.push(frame);
    break;
  }
  assert.equal(frames.length, 1);
  assert.equal(frames[0].type, 'snapshot');
  assert.equal(frames[0].records.length, 2);
  assert.equal(frames[0].header.id, canonicalId);
  assert.deepEqual(fx.state.offlineReads, [], 'peer history never reads sandbox offline cache');
  assert.equal(fx.state.wakes.length, 0, 'cold peer open never wakes sleeping sandbox');

  const page = await transport.routes.call(
    { call: () => { throw new Error('must not call local next'); } },
    '/api',
    'session/page',
    { args: { request: { address: { kind: 'session', sessionId: canonicalId }, fromCursor: 0 } } },
  );
  assert.equal(page.ok, true);
  assert.equal(page.value.records.length, 2);
  assert.equal(page.value.cursor, 32);

  // Raw peer~ sessionId transport calls also resolve to space hub and validate header identity.
  const rawStream = transport.routes.open(
    () => { throw new Error('must not fall back to local next'); },
    'session/follow',
    { args: { request: { address: { kind: 'session', sessionId: fx.macRows[1].sessionId }, activate: false } } },
    new AbortController().signal,
  );
  for await (const frame of rawStream) {
    assert.equal(frame.type, 'snapshot');
    break;
  }

  // Cold open by canonical client key also hydrates before first retain.
  const nativeSecond = fx.macRows[1].sessionId;
  const targetAddresses = await import('../src/client/target-addresses.js');
  const canonicalSecond = targetAddresses.clientKey(fx.cloudKey, nativeSecond);
  opened.length = 0;
  await uiWorkspace.openSession(canonicalSecond);
  await waitFor(() => opened.length === 1, 2000, 'second canonical peer session opened');
  assert.equal(opened[0], canonicalSecond);

  // Origin device online state (not sandbox sleeping) drives peer online badges.
  assert.equal(peerTargetOnline({ kind: 'peer-device', originMachineId: fx.macMachineId, online: true }, fx.devices), true);
  const offlineDevices = fx.devices.map((d) => (d.machineId === fx.macMachineId ? { ...d, online: false } : d));
  assert.equal(peerTargetOnline({ kind: 'peer-device', originMachineId: fx.macMachineId, online: false }, offlineDevices), false);
  const view = resolveSessionTargetView({ kind: 'peer-device', targetKey: fx.cloudKey, nativeSessionId: nativePeerId, originMachineId: fx.macMachineId, online: true }, { kind: 'primary-cloud', runtimeState: 'sleeping' }, fx.devices);
  assert.equal(view.kind, 'peer-device');
  assert.equal(view.online, true);

  // Bogus peer id is never fabricated into a store row.
  await assert.rejects(async () => uiWorkspace.openSession(`${fx.macPrefix}does-not-exist`), /unknown session/);
  assert.ok(![...Object.values(fx.byId)].some((r) => r.nativeSessionId === `${fx.macPrefix}does-not-exist` || r.sessionId === `${fx.macPrefix}does-not-exist`));
});

test('Hub disconnect or target removal while Sleeping removes peer sessions and workspaces cleanly', async (t) => {
  const { mod } = await loadModule();
  const fx = setupFixture();
  const store = mod.createCloudV2Store({ host: fx.host(), bridge: fx.bridge });
  t.after(() => { store.stop(); fx.cleanup(); });
  store.start();
  await store.refresh();
  await waitFor(() => fx.shown.size >= 2 && fx.folders.size >= 3, 2500, 'peer rows loaded');

  const next = fx.snapshot(2, { targets: fx.snapshot(2).targets.filter((x) => x.targetKey !== fx.cloudKey) });
  store.applySnapshot(next);
  await waitFor(() => {
    const peers = [...fx.shown.values()].filter((r) => r.shareSource === 'live-peer');
    const peerWs = [...fx.folders.values()].filter((w) => w.originMachineId === fx.macMachineId);
    return peers.length === 0 && peerWs.length === 0 && !store.registry.get(fx.cloudKey);
  }, 2000, 'hub disconnect cleans peer rows, folders, and client registration');
});

test('Scoped peer sync preserves transfer quarantine and sandbox pins/archives across both baseline orders', async (t) => {
  const { createTargetRouter } = await import('../src/client/target-router.js');
  const { clientKey } = await import('../src/client/target-addresses.js');
  const cloudKey = '7'.repeat(64);
  const peerM = 'mch_' + '9'.repeat(32);
  const peerNatA = `peer~${peerM}~sA`;
  const peerNatPin = `peer~${peerM}~pinPeer`;
  const peerNatArc = `peer~${peerM}~arcPeer`;
  const peerRow = (sessionId) => ({ sessionId, title: sessionId, cwd: '/mac/dir', shareSource: 'live-peer', originMachineId: peerM, originHostName: 'Mac' });

  let listCalls = 0;
  let releaseStaleList;
  const staleListGate = new Promise((resolve) => { releaseStaleList = resolve; });
  const wsQueue = pushQueue();
  const evQueue = pushQueue();
  const added = new Map();
  const removed = [];
  let pinned = [];
  let archived = [];

  const client = {
    targetKey: cloudKey, generationId: 1,
    state: 'Sleeping', runtimeState: 'sleeping', linkState: 'online',
    targetRef: { kind: 'primary-cloud', spaceId: 'sp1', connectionId: 'conn1' },
    setState(s) { this.state = s; },
    updateTargetRef(p) { Object.assign(this, p); },
    updateCapabilities() {},
    setModelCatalogHandler() {},
    getSessionReadMode: () => 'legacyFollow',
    rpc: {
      resetStreams() {},
      async call(_ch, endpoint) {
        assert.equal(endpoint, 'session/list');
        listCalls += 1;
        if (listCalls === 1) {
          await staleListGate;
          return { ok: true, value: { items: [peerRow(peerNatA)] } };
        }
        return { ok: true, value: { items: [peerRow(peerNatA)] } };
      },
      open(_ch, endpoint, _p, signal) {
        return (async function* gen() {
          if (endpoint === 'workspace/follow') {
            yield { type: 'baseline', value: { items: [], archivedSessionIds: [peerNatArc], pinnedSessionIds: [peerNatPin] } };
            while (!signal.aborted) {
              const f = await wsQueue.next(signal);
              if (f === null) return;
              yield f;
            }
          } else if (endpoint === '$events') {
            while (!signal.aborted) {
              const f = await evQueue.next(signal);
              if (f === null) return;
              yield f;
            }
          } else {
            await createDeferredStream(signal);
          }
        })();
      },
    },
  };
  function createDeferredStream(signal) {
    return new Promise((resolve) => signal.addEventListener('abort', resolve, { once: true }));
  }
  const sessionTarget = new Map();
  const sessionNative = new Map();
  const registry = {
    get: (k) => (k === cloudKey ? client : null),
    list: () => [client],
    requireClient: (k) => client,
    bindSession: (ck, tk, n) => { sessionTarget.set(ck, tk); sessionNative.set(ck, n); },
    resolveSessionTarget: (ck) => sessionTarget.get(ck) ?? null,
    nativeSessionId: (ck) => sessionNative.get(ck) ?? null,
    unregister: () => {},
  };
  const router = createTargetRouter({
    registry,
    bridge: {
      async ensureReady() { return { ok: false, code: 'RUNTIME_SLEEPING', probe: { reasonCode: 'RUNTIME_SLEEPING' } }; },
      async readOffline() {
        return { ok: true, value: {
          sessions: [{ sessionId: 'sandbox-arc', title: 'sa', cwd: '/s' }, { sessionId: 'sandbox-pin', title: 'sp', cwd: '/s' }],
          workspace: { items: [], archivedSessionIds: ['sandbox-arc'], pinnedSessionIds: ['sandbox-pin'] },
        } };
      },
    },
    getState: () => ({ targets: [{ targetKey: cloudKey, kind: 'primary-cloud', runtimeState: 'sleeping', state: 'Sleeping' }] }),
    host: {
      sessions: {
        handleSessionAdded: (row) => { added.set(row.sessionId, row); },
        handleSessionRemoved: (id) => { added.delete(id); removed.push(id); },
      },
      workspaces: {
        list: {
          upsertView() {}, removeView() {},
          replaceArchived: (v) => { archived = v; },
          replacePinned: (v) => { pinned = v; },
        },
      },
    },
  });
  router.attach(client);
  t.after(() => { wsQueue.close(); evQueue.close(); router.detach(cloudKey); });
  await waitFor(() => pinned.includes(clientKey(cloudKey, peerNatPin)), 1500, 'peer pinned baseline applied');

  // Offline cache also arrives (triggered in parallel) and peer archived/pinned + sandbox offline pinned/archived both retained.
  await waitFor(() => archived.includes(clientKey(cloudKey, 'sandbox-arc')) && archived.includes(clientKey(cloudKey, peerNatArc))
    && pinned.includes(clientKey(cloudKey, 'sandbox-pin')) && pinned.includes(clientKey(cloudKey, peerNatPin)), 1500, 'union of sandbox offline and peer pins/archives');

  // Quarantine peerNatA while first list is still in flight, then release stale list snapshot containing it.
  const canonicalA = clientKey(cloudKey, peerNatA);
  router.reconcileRetired({ pendingDestinationIds: [canonicalA] });
  releaseStaleList();
  await waitFor(() => listCalls >= 1 && added.size >= 2, 1500, 'scoped list merged after stale response');
  await new Promise((r) => setTimeout(r, 30));

  const merged = await router.call({ call: async () => ({ ok: true, value: { items: [] } }) }, '/api', 'session/list', { args: {} });
  assert.ok(!merged.value.items.some((r) => r.sessionId === canonicalA), 'pending destination never leaks into ordinary session/list merge');

  // Release quarantine without COMPLETED drop? Dropped on aborted destination: verify release path uses staged map cleanly.
  router.reconcileRetired({ pendingDestinationIds: [] });
  assert.equal(router.proof(canonicalA), null);
});

test('Peer poll reconciles $events additions and removals that arrive after snapshot capture', async (t) => {
  const { createTargetRouter } = await import('../src/client/target-router.js');
  const { clientKey } = await import('../src/client/target-addresses.js');
  const cloudKey = '8'.repeat(64);
  const peerM = 'mch_' + '6'.repeat(32);
  const natA = `peer~${peerM}~keepOrRemove`;
  const natB = `peer~${peerM}~brandNew`;
  const rowA = { sessionId: natA, title: 'A', cwd: '/mac', shareSource: 'live-peer', originMachineId: peerM };
  const rowB = { sessionId: natB, title: 'B', cwd: '/mac', shareSource: 'live-peer', originMachineId: peerM };

  let listCalls = 0;
  let releaseList;
  const listGate = new Promise((r) => { releaseList = r; });
  let markListStarted;
  const listStarted = new Promise((resolve) => { markListStarted = resolve; });
  const evQueue = pushQueue();
  const added = new Map();
  const client = {
    targetKey: cloudKey, generationId: 1,
    state: 'Sleeping', runtimeState: 'sleeping', linkState: 'online',
    targetRef: { kind: 'primary-cloud', spaceId: 'sp1', connectionId: 'conn1' },
    setState(s) { this.state = s; },
    updateTargetRef(p) { Object.assign(this, p); },
    updateCapabilities() {},
    setModelCatalogHandler() {},
    getSessionReadMode: () => 'legacyFollow',
    rpc: {
      resetStreams() {},
      async call() {
        listCalls += 1;
        if (listCalls === 1) {
          markListStarted();
          await listGate;
          return { ok: true, value: { items: [rowA] } };
        }
        return { ok: true, value: { items: [] } };
      },
      open(_ch, endpoint, _p, signal) {
        return (async function* gen() {
          if (endpoint === '$events') {
            while (!signal.aborted) {
              const f = await evQueue.next(signal);
              if (f === null) return;
              yield f;
            }
          }
          await new Promise((r) => signal.addEventListener('abort', r, { once: true }));
        })();
      },
    },
  };
  const sessionTarget = new Map(), sessionNative = new Map();
  const registry = {
    get: (k) => (k === cloudKey ? client : null), list: () => [client], requireClient: () => client,
    bindSession: (ck, tk, n) => { sessionTarget.set(ck, tk); sessionNative.set(ck, n); },
    resolveSessionTarget: (ck) => sessionTarget.get(ck) ?? null,
    nativeSessionId: (ck) => sessionNative.get(ck) ?? null,
    unregister: () => {},
  };
  const router = createTargetRouter({
    registry,
    bridge: {
      async ensureReady() { return { ok: false, code: 'RUNTIME_SLEEPING' }; },
      readOffline: null,
    },
    getState: () => ({ targets: [] }),
    host: {
      sessions: {
        handleSessionAdded: (row) => added.set(row.sessionId, row),
        handleSessionRemoved: (id) => added.delete(id),
      },
    },
  });
  t.after(() => { evQueue.close(); router.detach(cloudKey); });
  router.attach(client);
  await listStarted;
  // Ensure $events stream loop subscribed by pushing events; they are processed after stream generator starts.
  evQueue.push({ type: 'emit', event: 'api-session/added', args: [rowB] });
  evQueue.push({ type: 'emit', event: 'api-session/removed', args: [natA] });
  await new Promise((r) => setTimeout(r, 40));
  releaseList();
  await new Promise((r) => setTimeout(r, 40));

  assert.ok(added.has(clientKey(cloudKey, natB)), 'newer $events added session survives older poll snapshot');
  assert.ok(!added.has(clientKey(cloudKey, natA)), 'newer $events removed session is not resurrected by older poll snapshot');
});

test('installPeerSessionOpener never lets a delayed peer hydration override newer navigation', async () => {
  const { installPeerSessionOpener } = await import('../src/client/peer-session.js');
  const peerA = `peer~${'mch_' + '5'.repeat(32)}~A`;
  const peerB = `peer~${'mch_' + '5'.repeat(32)}~B`;
  const byId = { knownB: { sessionId: 'knownB' } };
  let currentMain = null;
  const sessions = { list: { getSnapshot: () => ({ byId }) }, mainSessionId: { getSnapshot: () => currentMain } };
  const opened = [];
  class FakeUi {
    openSession(id, beforeOpen) { beforeOpen?.(id); opened.push(id); currentMain = id; return id; }
  }
  const ui = new FakeUi();
  const gates = new Map();
  const router = {
    ensurePeerSessionRegistered: (id) => new Promise((resolve) => gates.set(id, () => resolve(id))),
  };
  const activeNav = new Set();
  const beginNavigation = () => {
    const ac = new AbortController();
    for (const prev of activeNav) prev.abort();
    activeNav.clear();
    activeNav.add(ac);
    return ac.signal;
  };
  const dispose = installPeerSessionOpener(ui, sessions, router, { mainSessionId: sessions.mainSessionId, beginNavigation });
  try {
    // Case 1: cold A pending, then user opens known B synchronously.
    const pA = ui.openSession(peerA);
    ui.openSession('knownB');
    gates.get(peerA)();
    await pA;
    assert.deepEqual(opened, ['knownB'], 'late cold A cannot replace known B');

    // Case 2: cold A then cold B; B resolves first, A resolves later -> only B opens.
    opened.length = 0;
    const p1 = ui.openSession(peerA);
    const p2 = ui.openSession(peerB);
    gates.get(peerB)();
    await p2;
    gates.get(peerA)();
    await p1;
    assert.deepEqual(opened, [peerB], 'out-of-order cold opens only open the latest intent');
  } finally {
    dispose();
  }
});
