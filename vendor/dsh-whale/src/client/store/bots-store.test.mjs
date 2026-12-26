import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import vm from 'node:vm';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const REPO_ROOT = path.resolve(__dirname, '..', '..', '..', '..', '..');
const STORE_ENTRY = path.join(__dirname, 'bots-store.ts');
const RPC_ENTRY = path.join(__dirname, 'rpc.ts');

const require = createRequire(path.join(REPO_ROOT, 'package.json'));
const esbuild = require('esbuild');

let cachedBundleText = null;
async function getStoreBundleText() {
  if (!cachedBundleText) {
    const built = await esbuild.build({
      entryPoints: [STORE_ENTRY],
      bundle: true,
      format: 'cjs',
      platform: 'browser',
      target: ['chrome120', 'es2022'],
      external: ['react'],
      write: false,
    });
    cachedBundleText = built.outputFiles[0].text;
  }
  return cachedBundleText;
}

let cachedRpcBundleText = null;
async function getRpcBundleText() {
  if (!cachedRpcBundleText) {
    const built = await esbuild.build({
      entryPoints: [RPC_ENTRY],
      bundle: true,
      format: 'cjs',
      platform: 'browser',
      target: ['chrome120', 'es2022'],
      write: false,
    });
    cachedRpcBundleText = built.outputFiles[0].text;
  }
  return cachedRpcBundleText;
}

function depsEqual(prev, next) {
  if (!prev || !next || prev.length !== next.length) return false;
  for (let i = 0; i < prev.length; i += 1) {
    if (!Object.is(prev[i], next[i])) return false;
  }
  return true;
}

/**
 * Minimal React hooks + useSyncExternalStore harness for deterministic unit testing.
 * Mirrors React's commit-time subscription check (Object.is bailout) and dev-mode
 * double getSnapshot stability invariant.
 */
function createReactHarness() {
  let activeFiber = null;

  const React = {
    useRef(initialValue) {
      const fiber = activeFiber;
      const idx = fiber.cursor++;
      if (!(idx in fiber.hooks)) {
        fiber.hooks[idx] = { current: initialValue };
      }
      return fiber.hooks[idx];
    },
    useCallback(fn, deps) {
      const fiber = activeFiber;
      const idx = fiber.cursor++;
      const prev = fiber.hooks[idx];
      if (prev && depsEqual(prev.deps, deps)) {
        return prev.fn;
      }
      fiber.hooks[idx] = { fn, deps };
      return fn;
    },
    useMemo(factory, deps) {
      const fiber = activeFiber;
      const idx = fiber.cursor++;
      const prev = fiber.hooks[idx];
      if (prev && depsEqual(prev.deps, deps)) {
        return prev.value;
      }
      const value = factory();
      fiber.hooks[idx] = { value, deps };
      return value;
    },
    useState(initial) {
      const fiber = activeFiber;
      const idx = fiber.cursor++;
      if (!(idx in fiber.hooks)) {
        const value = typeof initial === 'function' ? initial() : initial;
        fiber.hooks[idx] = { value };
      }
      const slot = fiber.hooks[idx];
      const setState = (updater) => {
        const next = typeof updater === 'function' ? updater(slot.value) : updater;
        if (!Object.is(slot.value, next)) {
          slot.value = next;
          fiber.rerender();
        }
      };
      return [slot.value, setState];
    },
    useEffect() {},
    useSyncExternalStore(subscribe, getSnapshot) {
      const fiber = activeFiber;
      const idx = fiber.cursor++;
      const snapshot = getSnapshot();
      // Mirror React's dev-mode check: calling getSnapshot twice without intervening
      // store mutations must return an Object.is-identical reference.
      const secondSnapshot = getSnapshot();
      if (!Object.is(snapshot, secondSnapshot)) {
        throw new Error('The result of getSnapshot should be cached to avoid an infinite loop');
      }
      let slot = fiber.hooks[idx];
      if (!slot) {
        slot = {
          subscribe,
          getSnapshot,
          snapshot,
          unsubscribe: null,
        };
        fiber.hooks[idx] = slot;
        slot.unsubscribe = subscribe(() => {
          const nextSnapshot = slot.getSnapshot();
          if (!Object.is(slot.snapshot, nextSnapshot)) {
            fiber.rerender();
          }
        });
      } else {
        slot.getSnapshot = getSnapshot;
        slot.snapshot = snapshot;
        if (slot.subscribe !== subscribe) {
          slot.unsubscribe?.();
          slot.subscribe = subscribe;
          slot.unsubscribe = subscribe(() => {
            const nextSnapshot = slot.getSnapshot();
            if (!Object.is(slot.snapshot, nextSnapshot)) {
              fiber.rerender();
            }
          });
        }
      }
      return snapshot;
    },
  };

  function mount(renderHook, initialProps) {
    const fiber = {
      hooks: [],
      cursor: 0,
      props: initialProps,
      renderCount: 0,
      lastValue: undefined,
      unmounted: false,
      rerender() {
        if (fiber.unmounted) return;
        fiber.cursor = 0;
        fiber.renderCount += 1;
        const prevFiber = activeFiber;
        activeFiber = fiber;
        try {
          fiber.lastValue = renderHook(fiber.props);
        } finally {
          activeFiber = prevFiber;
        }
      },
    };
    fiber.rerender();
    return {
      get renderCount() {
        return fiber.renderCount;
      },
      get value() {
        return fiber.lastValue;
      },
      rerender(nextProps = fiber.props) {
        fiber.props = nextProps;
        fiber.rerender();
      },
      unmount() {
        fiber.unmounted = true;
        for (const hook of fiber.hooks) {
          hook?.unsubscribe?.();
        }
      },
    };
  }

  return { React, mount };
}

async function createStoreTestEnv() {
  const bundleText = await getStoreBundleText();
  const harness = createReactHarness();
  const mod = { exports: {} };
  vm.runInNewContext(
    `(function(require, module, exports) { ${bundleText} })`,
    {
      console,
      setTimeout,
      clearTimeout,
      setInterval,
      clearInterval,
      queueMicrotask,
      URL,
      URLSearchParams,
    },
    { filename: STORE_ENTRY },
  )((id) => (id === 'react' ? harness.React : {}), mod, mod.exports);

  return {
    ...mod.exports,
    mount: harness.mount,
  };
}

test('shallowEqual compares primitives, arrays, and plain objects with Object.is semantics', async () => {
  const { shallowEqual } = await createStoreTestEnv();

  assert.equal(shallowEqual(1, 1), true);
  assert.equal(shallowEqual(NaN, NaN), true);
  assert.equal(shallowEqual(+0, -0), false);
  assert.equal(shallowEqual(null, null), true);
  assert.equal(shallowEqual(null, {}), false);
  assert.equal(shallowEqual(undefined, {}), false);

  const shared = { id: 'b1' };
  assert.equal(shallowEqual({ a: 1, b: shared }, { a: 1, b: shared }), true);
  assert.equal(shallowEqual({ a: 1, b: shared }, { a: 1, b: { id: 'b1' } }), false);
  assert.equal(shallowEqual({ a: 1 }, { a: 1, b: undefined }), false);
  assert.equal(shallowEqual({ a: 1, b: undefined }, { a: 1, c: undefined }), false);

  assert.equal(shallowEqual([1, shared], [1, shared]), true);
  assert.equal(shallowEqual([1, 2], [1, 3]), false);
  assert.equal(shallowEqual([1, 2], [1]), false);
  assert.equal(shallowEqual([1], { 0: 1 }), false);
});

test('useBotsState skips re-renders and preserves snapshot references on unrelated store mutations', async () => {
  const { botsStore, useBotsState, mount } = await createStoreTestEnv();

  const mounted = mount(() => useBotsState((s) => s.activeBotId));
  assert.equal(mounted.renderCount, 1);
  assert.equal(mounted.value, null);

  // Unrelated mutations: toast push/dismiss, modal, rightPanelTab, sectionCollapsed.
  const toastId = botsStore.pushToast({ message: 'Saved', tone: 'success' });
  botsStore.dismissToast(toastId);
  botsStore.setRightPanelTab('chats');
  botsStore.openModal({ kind: 'templates' });
  botsStore.closeModal();
  botsStore.setSectionCollapsed(true);

  assert.equal(mounted.renderCount, 1, 'unrelated store mutations must not trigger re-renders');
  assert.equal(mounted.value, null);

  // Matching slice update delivers fresh value and re-renders once.
  botsStore.setActiveSelection({ botId: 'bot-1' });
  assert.equal(mounted.renderCount, 2);
  assert.equal(mounted.value, 'bot-1');

  // Another unrelated mutation after slice change still skips re-render.
  botsStore.pushToast({ message: 'Another toast' });
  assert.equal(mounted.renderCount, 2);
  assert.equal(mounted.value, 'bot-1');

  mounted.unmount();
});

test('prop-dependent inline selectors and wrapper hooks recompute when arguments change even if root state is unchanged', async () => {
  const { botsStore, useBotsState, useBotById, useBotBySessionId, useGroupById, mount } = await createStoreTestEnv();

  const botA = { id: 'bot-a', name: 'Alpha', chatSessionId: 'sess-a', homeSessionId: 'sess-a' };
  const botB = { id: 'bot-b', name: 'Beta', chatSessionId: 'sess-b', homeSessionId: 'sess-b' };
  const group1 = { id: 'grp-1', name: 'Room 1' };
  const group2 = { id: 'grp-2', name: 'Room 2' };

  // Seed store state via internal applyListPayload (same path as bots.list refresh).
  botsStore.applyListPayload({
    bots: [botA, botB],
    groups: [group1, group2],
    needsYou: { 'bot-a': 2, 'bot-b': 5 },
    chatsByBot: {
      'bot-a': { botId: 'bot-a', chats: [{ chatId: 'chat-a1', sessionId: 'sess-a-side' }] },
    },
  });

  // 1. Inline selector capturing a prop (like BotSidebarCard).
  const needsYouHook = mount(({ botId }) => useBotsState((s) => s.needsYou[botId] ?? 0), { botId: 'bot-a' });
  assert.equal(needsYouHook.value, 2);
  assert.equal(needsYouHook.renderCount, 1);

  // Unrelated mutation does not re-render.
  botsStore.setRightPanelTab('files');
  assert.equal(needsYouHook.renderCount, 1);

  // Prop change without any root state mutation recomputes immediately.
  needsYouHook.rerender({ botId: 'bot-b' });
  assert.equal(needsYouHook.value, 5);
  assert.equal(needsYouHook.renderCount, 2);

  // 2. Wrapper hooks: useBotById, useBotBySessionId, useGroupById.
  const botByIdHook = mount(({ id }) => useBotById(id), { id: 'bot-a' });
  assert.equal(botByIdHook.value?.id, 'bot-a');
  botsStore.pushToast({ message: 'toast' });
  assert.equal(botByIdHook.renderCount, 1);
  botByIdHook.rerender({ id: 'bot-b' });
  assert.equal(botByIdHook.value?.id, 'bot-b');

  const botBySessionHook = mount(({ sid }) => useBotBySessionId(sid), { sid: 'sess-a-side' });
  assert.equal(botBySessionHook.value?.id, 'bot-a');
  botsStore.openModal({ kind: 'templates' });
  assert.equal(botBySessionHook.renderCount, 1);
  botBySessionHook.rerender({ sid: 'sess-b' });
  assert.equal(botBySessionHook.value?.id, 'bot-b');

  const groupByIdHook = mount(({ gid }) => useGroupById(gid), { gid: 'grp-1' });
  assert.equal(groupByIdHook.value?.id, 'grp-1');
  botsStore.setRightPanelTab('connectors');
  assert.equal(groupByIdHook.renderCount, 1);
  groupByIdHook.rerender({ gid: 'grp-2' });
  assert.equal(groupByIdHook.value?.id, 'grp-2');

  needsYouHook.unmount();
  botByIdHook.unmount();
  botBySessionHook.unmount();
  groupByIdHook.unmount();
});

test('useBotsState with shallowEqual avoids redundant renders for multi-field object slices', async () => {
  const { botsStore, shallowEqual, useBotsState, mount } = await createStoreTestEnv();

  const selectSidebarSlice = (s) => ({
    botsEnabled: s.botsEnabled,
    bots: s.bots,
    groups: s.groups,
    needsYou: s.needsYou,
    botSidebarView: s.botSidebarView,
    sectionCollapsed: s.sectionCollapsed,
    collapsedBotIds: s.collapsedBotIds,
    activeBotId: s.activeBotId,
    sidebarBotsHeight: s.sidebarBotsHeight,
    sidebarProjectsFirst: s.sidebarProjectsFirst,
    chatsByBot: s.chatsByBot,
  });

  botsStore.setActiveSelection({ botId: 'bot-1' });
  const mounted = mount(() => useBotsState(selectSidebarSlice, shallowEqual));
  const initialSlice = mounted.value;
  assert.equal(mounted.renderCount, 1);

  // Mutations outside the 11 sidebar fields must keep the exact same slice reference and skip re-render.
  botsStore.pushToast({ message: 'Notification' });
  botsStore.openModal({ kind: 'group' });
  botsStore.setRightPanelTab('chats');
  botsStore.setRightPanelItemId('item-42');
  botsStore.openBotSettings('bot-1', { page: 'general' });
  botsStore.closeBotSettings();
  botsStore.handleSseChange({ kinds: ['items'] });
  assert.equal(mounted.renderCount, 1, 'unrelated mutations must not re-render shallowEqual multi-field selector');
  assert.equal(mounted.value, initialSlice);

  // Mutating one of the selected fields triggers a re-render and delivers a fresh slice.
  botsStore.setSectionCollapsed(true);
  assert.equal(mounted.renderCount, 2);
  assert.notEqual(mounted.value, initialSlice);
  assert.equal(mounted.value.sectionCollapsed, true);

  mounted.unmount();
});

test('useBotsState caches un-memoized object-allocating selectors while root state is unchanged and caches undefined values', async () => {
  const { botsStore, useBotsState, mount } = await createStoreTestEnv();

  // Selector allocates a fresh object every time without shallowEqual.
  // The harness checks React's double-getSnapshot invariant on every render,
  // ensuring no infinite useSyncExternalStore render loop occurs.
  const objHook = mount(() => useBotsState((s) => ({ active: s.activeBotId })));
  assert.equal(objHook.renderCount, 1);
  assert.deepEqual(objHook.value, { active: null });

  // Selector returning undefined is properly cached and skips unrelated updates.
  let selectorCalls = 0;
  const undefHook = mount(() => useBotsState((s) => {
    selectorCalls += 1;
    return s.chatsByBot['missing-bot'];
  }));
  assert.equal(undefHook.value, undefined);
  assert.equal(undefHook.renderCount, 1);
  const callsAfterMount = selectorCalls;

  botsStore.pushToast({ message: 'unrelated' });
  assert.equal(undefHook.renderCount, 1, 'undefined snapshot must be cached and not re-render on unrelated mutation');
  assert.equal(selectorCalls, callsAfterMount + 1);

  objHook.unmount();
  undefHook.unmount();
});

test('multi-host Bot RPC/SSE router routes by placement, aborts stale inflight calls, closes old SSE streams on switch, and deduplicates bots by highest epoch', async () => {
  const rpcBundle = await getRpcBundleText();
  const storeBundle = await getStoreBundleText();

  const fetchCalls = [];
  const pendingResolvers = [];
  const eventSources = [];

  class FakeEventSource {
    constructor(url, init) {
      this.url = url;
      this.init = init;
      this.listeners = new Map();
      this.closed = false;
      eventSources.push(this);
    }
    addEventListener(type, fn) {
      if (!this.listeners.has(type)) this.listeners.set(type, new Set());
      this.listeners.get(type).add(fn);
    }
    close() {
      this.closed = true;
    }
    emit(type, evt = {}) {
      for (const fn of this.listeners.get(type) ?? []) fn(evt);
    }
  }

  const fakeFetch = (url, init = {}) => {
    fetchCalls.push({ url: String(url), init });
    return new Promise((resolve, reject) => {
      if (init.signal) {
        if (init.signal.aborted) {
          reject(init.signal.reason || new Error('aborted'));
          return;
        }
        init.signal.addEventListener('abort', () => reject(init.signal.reason || new Error('aborted')), { once: true });
      }
      pendingResolvers.push({ url: String(url), init, resolve });
    });
  };

  const windowObj = {
    setTimeout,
    clearTimeout,
    setInterval,
    clearInterval,
    EventSource: FakeEventSource,
    fetch: fakeFetch,
  };
  const docObj = {
    visibilityState: 'visible',
    documentElement: { dataset: {} },
    addEventListener() {},
    removeEventListener() {},
  };

  const rpcMod = { exports: {} };
  vm.runInNewContext(
    `(function(require, module, exports) { ${rpcBundle} })`,
    {
      window: windowObj,
      document: docObj,
      EventSource: FakeEventSource,
      fetch: fakeFetch,
      AbortController,
      Headers,
      console,
      setTimeout,
      clearTimeout,
    },
    { filename: RPC_ENTRY },
  )(() => ({}), rpcMod, rpcMod.exports);

  const rpc = rpcMod.exports;

  // 1. Local vs cloud placement routing + X-Wisle-Placement-Epoch / Snapshot-Revision headers
  rpc.setBotCloudProxyConfig({
    proxyBaseUrl: 'http://127.0.0.1:41999/cloud-proxy/tok',
    activeSpaceId: 'spc_alpha',
    accountKey: 'https://cloud.example|u1',
  });
  rpc.setBotHostPlacement('bot_cloud', {
    botId: 'bot_cloud',
    hostKind: 'cloud-sandbox',
    spaceId: 'spc_alpha',
    placementEpoch: 4,
    snapshotRevision: 9,
  });
  assert.equal(rpc.resolveBotApiBase({ botId: 'bot_local' }).isCloud, false);
  assert.equal(
    rpc.resolveBotApiBase({ botId: 'bot_cloud' }).apiBase,
    'http://127.0.0.1:41999/cloud-proxy/tok/spc_alpha/spaces/spc_alpha',
  );

  const cloudReq = rpc.callBotRpc('bots.chat.open', { botId: 'bot_cloud' });
  assert.equal(fetchCalls.length, 1);
  assert.equal(fetchCalls[0].url, 'http://127.0.0.1:41999/cloud-proxy/tok/spc_alpha/spaces/spc_alpha/dsh-bots/rpc');
  assert.equal(fetchCalls[0].init.credentials, 'omit');
  assert.equal(fetchCalls[0].init.headers['x-wisle-placement-epoch'], '4');
  assert.equal(fetchCalls[0].init.headers['x-wisle-snapshot-revision'], '9');

  // 2. Host placement transition immediately aborts inflight RPC to old host
  rpc.setBotHostPlacement('bot_cloud', {
    botId: 'bot_cloud',
    hostKind: 'local',
    spaceId: null,
    placementEpoch: 5,
  });
  await assert.rejects(cloudReq, (err) => err && err.code === 'stale_host_request');

  // 3. Multi-host SSE subscribes both local & cloud, detects epoch drift, and closes old EventSource on dispose
  const drifts = [];
  const unsub = rpc.subscribeBotEvents({
    onChanged() {},
    onEpochDrift(info) { drifts.push(info); },
  }, {
    hosts: [
      { hostKind: 'local', spaceId: null },
      { hostKind: 'cloud-sandbox', spaceId: 'spc_alpha' },
    ],
  });
  assert.equal(eventSources.length, 2);
  assert.equal(eventSources[0].url, '/dsh-bots/events');
  assert.equal(eventSources[0].init.withCredentials, true);
  assert.equal(eventSources[1].url, 'http://127.0.0.1:41999/cloud-proxy/tok/spc_alpha/spaces/spc_alpha/dsh-bots/events');
  assert.equal(eventSources[1].init.withCredentials, false);

  eventSources[1].emit('ready', { data: JSON.stringify({ placementEpoch: 4, snapshotRevision: 9 }) });
  eventSources[1].emit('bots:changed', { data: JSON.stringify({ botIds: ['bot_cloud'], placementEpoch: 5, snapshotRevision: 10 }) });
  assert.equal(drifts.length, 1);
  assert.equal(drifts[0].placementEpoch, 5);

  unsub();
  assert.equal(eventSources[0].closed, true);
  assert.equal(eventSources[1].closed, true);

  // 4. mergeHostBotLists keeps exactly one card per botId governed by highest placementEpoch
  const harness = createReactHarness();
  const storeMod = { exports: {} };
  vm.runInNewContext(
    `(function(require, module, exports) { ${storeBundle} })`,
    {
      console,
      setTimeout,
      clearTimeout,
      setInterval,
      clearInterval,
      queueMicrotask,
      URL,
      URLSearchParams,
    },
    { filename: STORE_ENTRY },
  )((id) => (id === 'react' ? harness.React : {}), storeMod, storeMod.exports);

  const merged = storeMod.exports.mergeHostBotLists([
    {
      hostKind: 'local',
      spaceId: null,
      payload: {
        bots: [
          { id: 'bot-duojiao', name: '剁椒', placementEpoch: 2, chatSessionId: 'loc-home-old' },
          { id: 'bot-local-only', name: '本地鱼', placementEpoch: 1, chatSessionId: 'loc-only-1' },
        ],
        chatsByBot: {
          'bot-duojiao': { botId: 'bot-duojiao', chats: [{ chatId: 'c1', sessionId: 'loc-home-old', origin: 'home' }] },
        },
      },
    },
    {
      hostKind: 'cloud-sandbox',
      spaceId: 'spc_alpha',
      payload: {
        bots: [
          { id: 'bot-duojiao', name: '剁椒', placementEpoch: 3, chatSessionId: 'cld-home-new', homeSessionId: 'cld-home-new' },
        ],
        chatsByBot: {
          'bot-duojiao': { botId: 'bot-duojiao', chats: [{ chatId: 'c1', sessionId: 'cld-home-new', origin: 'home' }] },
        },
      },
    },
  ]);

  assert.equal(merged.bots.length, 2, 'duplicate botId across local and cloud must merge into one card');
  const duojiao = merged.bots.find((b) => b.id === 'bot-duojiao');
  assert.equal(duojiao.activeHostKind, 'cloud-sandbox');
  assert.equal(duojiao.placementEpoch, 3);
  assert.equal(duojiao.chatSessionId, 'cloud:spc_alpha:cld-home-new');
  assert.equal(merged.chatsByBot['bot-duojiao'].chats[0].sessionId, 'cloud:spc_alpha:cld-home-new');
  const localOnly = merged.bots.find((b) => b.id === 'bot-local-only');
  assert.equal(localOnly.activeHostKind, 'local');
});

test('409 STALE_LEASE_EPOCH & OUTBOUND_PENDING_RECONCILE auto-converge routing, discard late old-host responses, and project Phase 3 reconcile state', async () => {
  const rpcBundle = await getRpcBundleText();
  const storeBundle = await getStoreBundleText();

  const fetchCalls = [];
  const deferredOldHost = [];
  const switchCalls = [];

  class NoopEventSource {
    constructor(url) { this.url = url; this.closed = false; }
    addEventListener() {}
    close() { this.closed = true; }
  }

  const fakeFetch = (url, init = {}) => {
    const body = typeof init.body === 'string' ? JSON.parse(init.body) : {};
    fetchCalls.push({ url: String(url), init, body });
    if (body.method === 'bots.list') {
      return Promise.resolve({
        ok: true,
        status: 200,
        statusText: 'OK',
        headers: new Headers(),
        json: async () => ({
          ok: true,
          result: {
            bots: [
              {
                id: 'bot-takeover',
                name: '接管鱼',
                activeHostKind: String(url).includes('/spaces/spc_p3/') ? 'cloud-sandbox' : 'local',
                spaceId: String(url).includes('/spaces/spc_p3/') ? 'spc_p3' : null,
                placementEpoch: String(url).includes('/spaces/spc_p3/') ? 6 : 2,
                hostState: String(url).includes('/spaces/spc_p3/') ? 'taken_over' : 'active',
                pendingDraftCount: String(url).includes('/spaces/spc_p3/') ? 2 : 0,
                pendingConflictCount: String(url).includes('/spaces/spc_p3/') ? 1 : 0,
                pendingReconcileOutboundCount: String(url).includes('/spaces/spc_p3/') ? 1 : 0,
                lastConfirmedCheckpointAtMs: 1_750_000_000_000,
              },
            ],
            chatsByBot: {},
            groups: [],
            needsYou: {},
          },
        }),
      });
    }
    if (body.method === 'bots.chat.slowOld') {
      return new Promise((resolve, reject) => {
        if (init.signal) {
          init.signal.addEventListener('abort', () => reject(init.signal.reason || new Error('aborted')), { once: true });
        }
        deferredOldHost.push({ resolve });
      });
    }
    if (body.method === 'bots.chat.staleWrite') {
      return Promise.resolve({
        ok: false,
        status: 409,
        statusText: 'Conflict',
        headers: new Headers({ 'x-wisle-placement-epoch': '6' }),
        json: async () => ({
          ok: false,
          error: {
            code: 'STALE_LEASE_EPOCH',
            message: 'Stale lease epoch',
            details: {
              authoritativeEpoch: 6,
              activeHostKind: 'cloud-sandbox',
              spaceId: 'spc_p3',
              activeRawSessionId: 'ses_cld_6',
              hostState: 'taken_over',
            },
          },
        }),
      });
    }
    if (body.method === 'bots.im.outbound') {
      return Promise.resolve({
        ok: false,
        status: 409,
        statusText: 'Conflict',
        headers: new Headers(),
        json: async () => ({
          ok: false,
          error: {
            code: 'OUTBOUND_PENDING_RECONCILE',
            message: 'Outbound pending reconcile',
            details: {
              botId: 'bot-takeover',
              receiptId: 'rcpt_unknown_1',
              businessKey: 'bk_1',
              channel: 'telegram',
              pendingCount: 2,
            },
          },
        }),
      });
    }
    return Promise.resolve({
      ok: true,
      status: 200,
      statusText: 'OK',
      headers: new Headers(),
      json: async () => ({ ok: true, result: { ok: true } }),
    });
  };

  const windowObj = {
    setTimeout,
    clearTimeout,
    setInterval,
    clearInterval,
    EventSource: NoopEventSource,
    fetch: fakeFetch,
    shell: {
      cloud: {
        startCloudSwitch: async (payload) => {
          switchCalls.push(payload);
          return {
            ok: true,
            state: 'COMMITTED',
            operationId: 'sw_p3_1',
            spaceId: payload.spaceId,
            placement: {
              activeHostKind: payload.target,
              spaceId: payload.target === 'local' ? null : payload.spaceId,
              leaseEpoch: 7,
              activeRawSessionId: 'ses_loc_7',
            },
          };
        },
      },
    },
  };
  const docObj = {
    visibilityState: 'visible',
    documentElement: { dataset: {} },
    addEventListener() {},
    removeEventListener() {},
  };

  // 1. Standalone rpc.ts verification: 409 STALE_LEASE_EPOCH re-routes and aborts inflight old-host RPC.
  const rpcMod = { exports: {} };
  vm.runInNewContext(
    `(function(require, module, exports) { ${rpcBundle} })`,
    {
      window: windowObj,
      document: docObj,
      EventSource: NoopEventSource,
      fetch: fakeFetch,
      AbortController,
      Headers,
      console,
      setTimeout,
      clearTimeout,
    },
    { filename: RPC_ENTRY },
  )(() => ({}), rpcMod, rpcMod.exports);

  const rpc = rpcMod.exports;
  rpc.setBotCloudProxyConfig({
    proxyBaseUrl: 'http://127.0.0.1:41999/cloud-proxy/tok',
    activeSpaceId: 'spc_p3',
    accountKey: 'https://cloud.example|u1',
  });
  rpc.setBotHostPlacement('bot-takeover', {
    botId: 'bot-takeover',
    hostKind: 'local',
    spaceId: null,
    placementEpoch: 2,
  });

  const staleEvents = [];
  const outboundEvents = [];
  rpc.onStaleLeaseEpoch((info) => staleEvents.push(info));
  rpc.onOutboundPendingReconcile((info) => outboundEvents.push(info));

  const slowOldReq = rpc.callBotRpc('bots.chat.slowOld', { botId: 'bot-takeover' });
  await assert.rejects(
    rpc.callBotRpc('bots.chat.staleWrite', { botId: 'bot-takeover' }),
    (err) => err && err.code === 'STALE_LEASE_EPOCH' && err.status === 409,
  );
  // Concurrent inflight old-host request must be immediately aborted/discarded.
  await assert.rejects(slowOldReq, (err) => err && err.code === 'stale_host_request');

  assert.equal(staleEvents.length, 1);
  assert.equal(staleEvents[0].authoritativeHostKind, 'cloud-sandbox');
  assert.equal(staleEvents[0].authoritativeEpoch, 6);
  // Next route lookup automatically points to cloud-sandbox epoch 6.
  const updatedRoute = rpc.resolveBotApiBase({ botId: 'bot-takeover' });
  assert.equal(updatedRoute.isCloud, true);
  assert.equal(updatedRoute.hostKind, 'cloud-sandbox');
  assert.equal(updatedRoute.placement.placementEpoch, 6);

  // 409 OUTBOUND_PENDING_RECONCILE notifies listeners.
  await assert.rejects(
    rpc.callBotRpc('bots.im.outbound', { botId: 'bot-takeover' }),
    (err) => err && err.code === 'OUTBOUND_PENDING_RECONCILE' && err.status === 409,
  );
  assert.equal(outboundEvents.length, 1);
  assert.equal(outboundEvents[0].pendingCount, 2);

  // 2. bots-store.ts verification: applyReconcileSummary, mergeHostBotLists Phase 3 fields, and triggerBotHostSwitch.
  const harness = createReactHarness();
  const storeMod = { exports: {} };
  vm.runInNewContext(
    `(function(require, module, exports) { ${storeBundle} })`,
    {
      window: windowObj,
      document: docObj,
      EventSource: NoopEventSource,
      fetch: fakeFetch,
      AbortController,
      Headers,
      console,
      setTimeout,
      clearTimeout,
      setInterval,
      clearInterval,
      queueMicrotask,
      URL,
      URLSearchParams,
    },
    { filename: STORE_ENTRY },
  )((id) => (id === 'react' ? harness.React : {}), storeMod, storeMod.exports);

  const { botsStore, mergeHostBotLists } = storeMod.exports;
  botsStore.applyCloudRuntimeState({
    signedIn: true,
    serverOrigin: 'https://cloud.example',
    user: { id: 'u1' },
    activeSpaceId: 'spc_p3',
    proxyBaseUrl: 'http://127.0.0.1:41999/cloud-proxy/tok',
    deviceState: { canConnect: true },
  });
  await botsStore.refresh();

  const botAfterRefresh = botsStore.getState().bots.find((b) => b.id === 'bot-takeover');
  assert.equal(botAfterRefresh.activeHostKind, 'cloud-sandbox');
  assert.equal(botAfterRefresh.placementEpoch, 6);
  assert.equal(botAfterRefresh.hostState, 'taken_over');
  assert.equal(botAfterRefresh.pendingDraftCount, 2);
  assert.equal(botAfterRefresh.pendingConflictCount, 1);
  assert.equal(botAfterRefresh.pendingReconcileOutboundCount, 1);
  assert.equal(botAfterRefresh.lastConfirmedCheckpointAtMs, 1_750_000_000_000);

  const updated = botsStore.applyReconcileSummary({
    botId: 'bot-takeover',
    hostState: 'reconcile_pending',
    pendingDraftCount: 3,
    pendingConflictCount: 2,
    pendingReconcileOutboundCount: 4,
    lastConfirmedCheckpointAtMs: 1_750_000_090_000,
  });
  assert.equal(updated.hostState, 'reconcile_pending');
  assert.equal(updated.pendingDraftCount, 3);
  assert.equal(updated.pendingConflictCount, 2);
  assert.equal(updated.pendingReconcileOutboundCount, 4);
  assert.equal(updated.lastConfirmedCheckpointAtMs, 1_750_000_090_000);

  // mergeHostBotLists preserves Phase 3 metadata from the highest epoch host.
  const mergedP3 = mergeHostBotLists([
    {
      hostKind: 'local',
      spaceId: null,
      payload: {
        bots: [{ id: 'bot-m', name: 'M', placementEpoch: 1, hostState: 'active' }],
      },
    },
    {
      hostKind: 'cloud-sandbox',
      spaceId: 'spc_p3',
      payload: {
        bots: [{
          id: 'bot-m',
          name: 'M',
          placementEpoch: 5,
          hostState: 'taken_over',
          pendingDraftCount: 1,
          pendingConflictCount: 0,
          pendingReconcileOutboundCount: 2,
          lastConfirmedCheckpointAtMs: 1_750_000_123_000,
        }],
      },
    },
  ]);
  assert.equal(mergedP3.bots[0].hostState, 'taken_over');
  assert.equal(mergedP3.bots[0].pendingDraftCount, 1);
  assert.equal(mergedP3.bots[0].pendingReconcileOutboundCount, 2);
  assert.equal(mergedP3.bots[0].lastConfirmedCheckpointAtMs, 1_750_000_123_000);

  // triggerBotHostSwitch delegates cleanly to window.shell.cloud.startCloudSwitch.
  const swRes = await botsStore.triggerBotHostSwitch('bot-takeover', 'local');
  assert.equal(swRes.ok, true);
  assert.equal(swRes.state, 'COMMITTED');
  assert.equal(switchCalls.length, 1);
  assert.equal(switchCalls[0].resourceKind, 'bot');
  assert.equal(switchCalls[0].resourceId, 'bot-takeover');
  assert.equal(switchCalls[0].target, 'local');

  // openBotHome on a cloud-sandbox bot must encode raw CHAT_OPEN sessionId with cloud:<spaceId>: prefix.
  const openedSessions = [];
  botsStore.bindHost({
    openSession: (sid, opts) => { openedSessions.push({ sid, opts }); },
  });
  botsStore.setState({
    bots: [{
      id: 'bot-cloud-open',
      name: '云端剁椒鱼',
      activeHostKind: 'cloud-sandbox',
      spaceId: 'spc_open_1',
      placementEpoch: 2,
      chatSessionId: 'cloud:spc_open_1:ses_raw_home_1',
      homeSessionId: 'cloud:spc_open_1:ses_raw_home_1',
    }],
  });
  globalThis.fetch = async (url, init) => {
    const body = init?.body ? JSON.parse(String(init.body)) : {};
    if (body.method === 'bots/chat/open') {
      return new Response(JSON.stringify({ ok: true, result: { sessionId: 'ses_raw_home_1' } }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    }
    return new Response(JSON.stringify({ ok: true, result: {} }), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    });
  };
  await botsStore.openBotHome('bot-cloud-open');
  assert.equal(openedSessions.length, 1, 'should not re-open with unencoded raw sessionId');
  assert.equal(openedSessions[0].sid, 'cloud:spc_open_1:ses_raw_home_1');
  assert.equal(openedSessions[0].opts?.owner, 'dsh-bots:home');
  assert.equal(openedSessions[0].opts?.spaceId, 'spc_open_1');
});

test('Phase 2 P0-2 / P1-5 / P2-12: active cloud beats retired local, cloud prefix stripped on RPC & restored on refreshBotChatTree, quick-switch & field-scoped rollback', async () => {
  const storeBundle = await getStoreBundleText();
  const harness = createReactHarness();
  let activeFetch = async () => new Response(JSON.stringify({ ok: true, result: {} }), {
    status: 200,
    headers: { 'content-type': 'application/json' },
  });
  const storeMod = { exports: {} };
  vm.runInNewContext(
    `(function(require, module, exports) { ${storeBundle} })`,
    {
      fetch: (...args) => activeFetch(...args),
      AbortController,
      Headers,
      Response,
      console,
      setTimeout,
      clearTimeout,
      setInterval,
      clearInterval,
      queueMicrotask,
      URL,
      URLSearchParams,
    },
    { filename: STORE_ENTRY },
  )((id) => (id === 'react' ? harness.React : {}), storeMod, storeMod.exports);

  const { botsStore, mergeHostBotLists } = storeMod.exports;

  // 1. P0-2: Active cloud bot at epoch 2 rev 1 must beat retired local copy at epoch 2 rev 3.
  const merged = mergeHostBotLists([
    {
      hostKind: 'local',
      spaceId: null,
      payload: {
        bots: [{
          id: 'bot-migrated',
          name: '云迁鱼',
          placementEpoch: 2,
          snapshotRevision: 3,
          hostState: 'retired',
          retired: true,
          chatSessionId: 'ses_old_local',
        }],
      },
    },
    {
      hostKind: 'cloud-sandbox',
      spaceId: 'spc_live',
      payload: {
        bots: [{
          id: 'bot-migrated',
          name: '云迁鱼',
          placementEpoch: 2,
          snapshotRevision: 1,
          hostState: 'active',
          chatSessionId: 'ses_cloud_live',
        }],
      },
    },
  ]);
  assert.equal(merged.bots.length, 1);
  assert.equal(merged.bots[0].activeHostKind, 'cloud-sandbox');
  assert.equal(merged.bots[0].spaceId, 'spc_live');
  assert.equal(merged.bots[0].chatSessionId, 'cloud:spc_live:ses_cloud_live');

  // 2. P1-5: Cloud RPC wire params strip cloud:<spaceId>: prefix & refreshBotChatTree maps cloud prefix back.
  botsStore.applyCloudRuntimeState({
    signedIn: true,
    serverOrigin: 'https://cloud.example',
    user: { id: 'u1' },
    activeSpaceId: 'spc_live',
    proxyBaseUrl: 'http://127.0.0.1:41999/cloud-proxy/tok',
    deviceState: { canConnect: true },
  });
  botsStore.applyListPayload(merged);

  const capturedBodies = [];
  activeFetch = async (url, init) => {
    const body = init?.body ? JSON.parse(String(init.body)) : {};
    capturedBodies.push({ url: String(url), body });
    if (body.method === 'bots.chatTree') {
      return new Response(JSON.stringify({
        ok: true,
        result: { botId: 'bot-migrated', chats: [{ sessionId: 'ses_cloud_live', kind: 'home', title: 'Home' }] },
      }), { status: 200, headers: { 'content-type': 'application/json' } });
    }
    if (String(url).includes('cloud-proxy') && body.method === 'bots.list') {
      return new Response('gateway timeout', { status: 504 });
    }
    if (body.method === 'bots.list') {
      return new Response(JSON.stringify({
        ok: true,
        result: { bots: [{ id: 'bot-migrated', name: '云迁鱼', placementEpoch: 2, snapshotRevision: 3, hostState: 'retired', retired: true }] },
      }), { status: 200, headers: { 'content-type': 'application/json' } });
    }
    return new Response(JSON.stringify({ ok: true, result: { sessionId: 'ses_side_slow' } }), { status: 200, headers: { 'content-type': 'application/json' } });
  };

  await botsStore.markChatSeen('bot-migrated', 'cloud:spc_live:ses_cloud_live', true);
  const seenCall = capturedBodies.find((c) => c.body.method === 'bots.chats.seen');
  assert.ok(seenCall, 'bots.chats.seen RPC must be issued');
  assert.equal(seenCall.body.params.sessionId, 'ses_cloud_live', 'cloud prefix must be stripped on wire');

  const tree = await botsStore.refreshBotChatTree('bot-migrated');
  assert.equal(tree?.chats[0]?.sessionId, 'cloud:spc_live:ses_cloud_live', 'refreshBotChatTree must preserve cloud prefix');

  // Transient cloud bots.list failure preserves existing cloud bots instead of wiping them.
  await botsStore.refresh();
  const afterOutage = botsStore.getState().bots.find((b) => b.id === 'bot-migrated');
  assert.equal(afterOutage?.activeHostKind, 'cloud-sandbox');

  // 3. P2-12: Field-scoped rollback in updateBot preserves concurrent updates to other fields.
  botsStore.applyListPayload({ bots: [{ id: 'bot-local', name: '原名', muted: false }] });
  let failUpdateResolve;
  activeFetch = async (_url, init) => {
    const body = init?.body ? JSON.parse(String(init.body)) : {};
    if (body.method === 'bots.update' && body.params.name === '失败新名') {
      await new Promise((r) => { failUpdateResolve = r; });
      return new Response(JSON.stringify({ ok: false, error: { message: 'denied' } }), { status: 500, headers: { 'content-type': 'application/json' } });
    }
    return new Response(JSON.stringify({ ok: true, result: { sessionId: 'ses_slow_side' } }), { status: 200, headers: { 'content-type': 'application/json' } });
  };
  const p1 = botsStore.updateBot('bot-local', { name: '失败新名' });
  botsStore.applyBotPatchLocal('bot-local', { muted: true });
  failUpdateResolve();
  await p1;
  const afterRollback = botsStore.getState().bots.find((b) => b.id === 'bot-local');
  assert.equal(afterRollback?.name, '原名', 'failed field should roll back');
  assert.equal(afterRollback?.muted, true, 'concurrent unrelated field patch must survive rollback');

  // 4. P2-12: Quick-switch away during startSideChat prevents hijacking activeBotId/openSession.
  const opened = [];
  botsStore.bindHost({ openSession: (sid, opts) => opened.push({ sid, opts }) });
  let sideResolve;
  activeFetch = async () => {
    await new Promise((r) => { sideResolve = r; });
    return new Response(JSON.stringify({ ok: true, result: { sessionId: 'ses_late_side' } }), { status: 200, headers: { 'content-type': 'application/json' } });
  };
  const sidePromise = botsStore.startSideChat('bot-local', { title: 'Slow side' });
  botsStore.openGroup('grp-target');
  sideResolve();
  await sidePromise;
  assert.equal(botsStore.getState().activeGroupId, 'grp-target', 'late sideChat must not hijack activeGroupId');
  assert.equal(opened.length, 0, 'late sideChat must not call host.openSession after switching away');
});

test('Phase 2 Online Bot Live Federation: dual-Space preservation, peer~ routing, 409 device-shared, self-echo, deviceState decoupling, group dedupe & offline active banner', async () => {
  const rpcBundle = await getRpcBundleText();
  const storeBundle = await getStoreBundleText();

  const SELF_MCH = 'mch_11111111111111111111111111111111';
  const PEER_A_MCH = 'mch_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
  const PEER_B_MCH = 'mch_bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb';

  const fetchCalls = [];
  const pendingResolvers = [];
  const eventSources = [];
  const exclusionCalls = [];

  class FakeEventSource {
    constructor(url, init) {
      this.url = url;
      this.init = init;
      this.listeners = new Map();
      this.closed = false;
      eventSources.push(this);
    }
    addEventListener(type, fn) {
      if (!this.listeners.has(type)) this.listeners.set(type, new Set());
      this.listeners.get(type).add(fn);
    }
    emit(type, evt = {}) {
      for (const fn of this.listeners.get(type) ?? []) fn(evt);
    }
    close() {
      this.closed = true;
    }
  }

  let fetchHandler = (url, init = {}) => {
    const body = typeof init.body === 'string' ? JSON.parse(init.body) : {};
    fetchCalls.push({ url: String(url), init, body });
    return Promise.resolve({
      ok: true,
      status: 200,
      statusText: 'OK',
      headers: new Headers(),
      json: async () => ({ ok: true, result: { ok: true } }),
    });
  };

  const windowObj = {
    setTimeout,
    clearTimeout,
    setInterval,
    clearInterval,
    EventSource: FakeEventSource,
    fetch: (...args) => fetchHandler(...args),
    shell: {
      cloud: {
        cloudShareSetExclusion: async (payload) => {
          exclusionCalls.push(payload);
          return {
            ok: true,
            cloudShare: {
              enabled: true,
              machineId: SELF_MCH,
              excludedBotIds: payload.excluded ? [payload.botId] : [],
            },
          };
        },
      },
    },
  };
  const docObj = {
    visibilityState: 'visible',
    documentElement: { dataset: {} },
    addEventListener() {},
    removeEventListener() {},
  };

  // --- 1. rpc.ts: Dual-Space config preserves Account Hub placements & inflight across Team Space switch ---
  const rpcMod = { exports: {} };
  vm.runInNewContext(
    `(function(require, module, exports) { ${rpcBundle} })`,
    {
      window: windowObj,
      document: docObj,
      EventSource: FakeEventSource,
      fetch: (...args) => fetchHandler(...args),
      AbortController,
      Headers,
      console,
      setTimeout,
      clearTimeout,
    },
    { filename: RPC_ENTRY },
  )(() => ({}), rpcMod, rpcMod.exports);

  const rpc = rpcMod.exports;

  // Strict peer~ parsing: splits strictly on first 2 ~, validates ^mch_[0-9a-f]{32}$
  assert.deepEqual({ ...rpc.parsePeerEntityId(`peer~${PEER_A_MCH}~bot~with~tildes`) }, {
    machineId: PEER_A_MCH,
    localRawId: 'bot~with~tildes',
  });
  assert.equal(rpc.parsePeerEntityId('peer~mch_short~bot1'), null);
  assert.equal(rpc.parsePeerEntityId('peer~not_mch_123~bot1'), null);
  assert.equal(rpc.parsePeerEntityId(`peer~${PEER_A_MCH}~`), null);
  assert.deepEqual({ ...rpc.parsePeerEntityId(`cloud:spc_hub:peer~${PEER_A_MCH}~ses~1`) }, {
    machineId: PEER_A_MCH,
    localRawId: 'ses~1',
  });

  rpc.setBotCloudProxyConfig({
    proxyBaseUrl: 'http://127.0.0.1:41999/cloud-proxy/tok',
    accountHubSpaceId: 'spc_hub',
    activeTeamSpaceId: 'spc_team_1',
    activeSpaceId: 'spc_team_1',
    accountKey: 'https://cloud.example|u1',
  });
  rpc.setBotHostPlacement(`peer~${PEER_A_MCH}~b1`, {
    botId: `peer~${PEER_A_MCH}~b1`,
    hostKind: 'device-shared',
    spaceId: 'spc_hub',
    placementEpoch: 1,
  });
  rpc.setBotHostPlacement('bot_team_1', {
    botId: 'bot_team_1',
    hostKind: 'cloud-sandbox',
    spaceId: 'spc_team_1',
    placementEpoch: 2,
  });

  // Start concurrent inflight RPCs on Hub and Team 1
  fetchHandler = (url, init = {}) => {
    const body = typeof init.body === 'string' ? JSON.parse(init.body) : {};
    fetchCalls.push({ url: String(url), init, body });
    return new Promise((resolve, reject) => {
      if (init.signal) {
        init.signal.addEventListener('abort', () => reject(init.signal.reason || new Error('aborted')), { once: true });
      }
      pendingResolvers.push({ url: String(url), resolve });
    });
  };
  const hubInflight = rpc.callBotRpc('bots.chat.open', { botId: `peer~${PEER_A_MCH}~b1` });
  const team1Inflight = rpc.callBotRpc('bots.chat.open', { botId: 'bot_team_1' });

  // Switch activeTeamSpaceId from spc_team_1 -> spc_team_2
  const genBefore = rpc.getBotRoutingGeneration();
  rpc.setBotCloudProxyConfig({
    proxyBaseUrl: 'http://127.0.0.1:41999/cloud-proxy/tok',
    accountHubSpaceId: 'spc_hub',
    activeTeamSpaceId: 'spc_team_2',
    activeSpaceId: 'spc_team_2',
    accountKey: 'https://cloud.example|u1',
  });
  assert.equal(rpc.getBotRoutingGeneration(), genBefore, 'Team Space switch must NOT bump global routingGeneration');
  assert.ok(rpc.getBotHostPlacement(`peer~${PEER_A_MCH}~b1`), 'Account Hub peer placement must survive Team Space switch');
  assert.equal(rpc.getBotHostPlacement('bot_team_1'), null, 'Unmounted Team Space placement must be cleared');
  await assert.rejects(team1Inflight, (err) => err && err.code === 'stale_host_request');
  pendingResolvers[0].resolve({
    ok: true,
    status: 200,
    statusText: 'OK',
    headers: new Headers(),
    json: async () => ({ ok: true, result: { sessionId: 'ses_hub_ok' } }),
  });
  const hubRes = await hubInflight;
  assert.equal(hubRes.sessionId, 'ses_hub_ok', 'Inflight Account Hub RPC must complete across Team Space switch');

  // Non-botId peer entity routing (groupId, itemUid, automationId, workId) -> Account Hub proxy
  fetchCalls.length = 0;
  fetchHandler = (url, init = {}) => {
    const body = typeof init.body === 'string' ? JSON.parse(init.body) : {};
    fetchCalls.push({ url: String(url), init, body });
    if (body.method === 'bots.peer.stale') {
      return Promise.resolve({
        ok: false,
        status: 409,
        statusText: 'Conflict',
        headers: new Headers({ 'x-wisle-placement-epoch': '3' }),
        json: async () => ({
          ok: false,
          error: {
            code: 'STALE_LEASE_EPOCH',
            message: 'stale',
            details: {
              authoritativeEpoch: 3,
              activeHostKind: 'device-shared',
              spaceId: 'spc_hub',
            },
          },
        }),
      });
    }
    return Promise.resolve({
      ok: true,
      status: 200,
      statusText: 'OK',
      headers: new Headers(),
      json: async () => ({ ok: true, result: { ok: true } }),
    });
  };

  await rpc.callBotRpc('bots.groups.messages', { groupId: `peer~${PEER_A_MCH}~grp~room` });
  await rpc.callBotRpc('bots.items.detail', { itemUid: `peer~${PEER_A_MCH}~itm_1` });
  await rpc.callBotRpc('bots.automations.update', { automationId: `peer~${PEER_A_MCH}~auto_1`, enabled: false });
  await rpc.callBotRpc('bots.work.diff', { workId: `peer~${PEER_A_MCH}~work_1` });
  await rpc.callBotRpc('bots.groups.create', { name: 'Peer Group', botIds: [`peer~${PEER_A_MCH}~b1`] });

  assert.equal(fetchCalls.length, 5);
  for (const call of fetchCalls) {
    assert.equal(
      call.url,
      'http://127.0.0.1:41999/cloud-proxy/tok/spc_hub/spaces/spc_hub/dsh-bots/rpc',
      `non-botId peer RPC ${call.body.method} must route to Account Hub proxy`,
    );
    assert.equal(call.init.credentials, 'omit');
  }
  assert.equal(fetchCalls[0].body.params.groupId, `peer~${PEER_A_MCH}~grp~room`);

  // 409 STALE_LEASE_EPOCH preserves 'device-shared' hostKind
  await assert.rejects(
    rpc.callBotRpc('bots.peer.stale', { botId: `peer~${PEER_A_MCH}~b1` }),
    (err) => err && err.code === 'STALE_LEASE_EPOCH',
  );
  const recoveredPeer = rpc.getBotHostPlacement(`peer~${PEER_A_MCH}~b1`);
  assert.equal(recoveredPeer?.hostKind, 'device-shared');
  assert.equal(recoveredPeer?.spaceId, 'spc_hub');
  assert.equal(recoveredPeer?.placementEpoch, 3);

  // --- 2. bots-store.ts: self-echo, group dedupe, deviceState decoupling, dual-Space SSE, preservedCloudBots & offline banner ---
  const harness = createReactHarness();
  const storeMod = { exports: {} };
  eventSources.length = 0;

  let hubBotsPayload = {
    bots: [
      {
        id: `peer~${SELF_MCH}~local-bot`,
        name: '自回声鱼',
        shareSource: 'live-peer',
        originMachineId: SELF_MCH,
        originHostName: 'My Mac',
      },
      {
        id: 'bot-promoted-sandbox',
        name: '云迁沙箱鱼',
        activeHostKind: 'cloud-sandbox',
        originMachineId: SELF_MCH,
        placementEpoch: 2,
      },
      {
        id: `peer~${PEER_A_MCH}~office-bot`,
        name: '办公室队友',
        activeHostKind: 'device-shared',
        shareSource: 'live-peer',
        originMachineId: PEER_A_MCH,
        originDeviceId: 'dev_office',
        originHostName: 'Office Win',
        originPlatform: 'win32',
        chatSessionId: `peer~${PEER_A_MCH}~ses_office_1`,
        homePath: 'C:\\Users\\demo\\.dsh\\bots\\office',
      },
    ],
    groups: [
      { id: 'grp_shared', name: '云端群', members: [] },
      { id: `peer~${PEER_A_MCH}~grp_shared`, name: '对端群', shareSource: 'live-peer', originMachineId: PEER_A_MCH, members: [] },
      { id: `peer~${SELF_MCH}~grp_self`, name: '自回声群', shareSource: 'live-peer', originMachineId: SELF_MCH, members: [] },
    ],
  };
  let team1Fail = false;
  let hubFail = false;

  fetchHandler = (url, init = {}) => {
    const body = typeof init.body === 'string' ? JSON.parse(init.body) : {};
    const urlStr = String(url);
    if (body.method === 'bots.list') {
      if (urlStr.includes('/spaces/spc_hub/')) {
        if (hubFail) {
          return Promise.resolve({ ok: false, status: 504, statusText: 'Gateway Timeout', headers: new Headers(), json: async () => ({}) });
        }
        return Promise.resolve({ ok: true, status: 200, statusText: 'OK', headers: new Headers(), json: async () => ({ ok: true, result: hubBotsPayload }) });
      }
      if (urlStr.includes('/spaces/spc_team_1/')) {
        if (team1Fail) {
          return Promise.resolve({ ok: false, status: 504, statusText: 'Gateway Timeout', headers: new Headers(), json: async () => ({}) });
        }
        return Promise.resolve({
          ok: true,
          status: 200,
          statusText: 'OK',
          headers: new Headers(),
          json: async () => ({
            ok: true,
            result: {
              bots: [{ id: 'bot-team-only', name: '团队鱼', activeHostKind: 'cloud-sandbox', placementEpoch: 1 }],
              groups: [{ id: 'grp_shared', name: '团队同名群', members: [] }],
            },
          }),
        });
      }
      if (urlStr.includes('/spaces/spc_team_2/')) {
        return Promise.resolve({
          ok: true,
          status: 200,
          statusText: 'OK',
          headers: new Headers(),
          json: async () => ({
            ok: true,
            result: {
              bots: [{ id: 'bot-team-2', name: '团队二鱼', activeHostKind: 'cloud-sandbox', placementEpoch: 1 }],
              groups: [],
            },
          }),
        });
      }
      return Promise.resolve({
        ok: true,
        status: 200,
        statusText: 'OK',
        headers: new Headers(),
        json: async () => ({
          ok: true,
          result: {
            bots: [{ id: 'local-bot', name: '本地鱼', homePath: '/Users/me/.dsh/bots/local' }],
            groups: [{ id: 'grp_shared', name: '本地群', members: [] }],
          },
        }),
      });
    }
    return Promise.resolve({ ok: true, status: 200, statusText: 'OK', headers: new Headers(), json: async () => ({ ok: true, result: { ok: true } }) });
  };

  vm.runInNewContext(
    `(function(require, module, exports) { ${storeBundle} })`,
    {
      window: windowObj,
      document: docObj,
      EventSource: FakeEventSource,
      fetch: (...args) => fetchHandler(...args),
      AbortController,
      Headers,
      console,
      setTimeout,
      clearTimeout,
      setInterval,
      clearInterval,
      queueMicrotask,
      URL,
      URLSearchParams,
    },
    { filename: STORE_ENTRY },
  )((id) => (id === 'react' ? harness.React : {}), storeMod, storeMod.exports);

  const { botsStore, mergeHostBotLists } = storeMod.exports;

  // Direct mergeHostBotLists checks: exact self-echo suppression & (spaceId, hostScope, id) group dedupe
  const mergedDirect = mergeHostBotLists(
    [
      {
        hostKind: 'local',
        spaceId: null,
        payload: {
          bots: [{ id: 'local-bot', name: '本地鱼' }],
          groups: [{ id: 'grp_dup', name: 'Local Group', members: [] }],
        },
      },
      {
        hostKind: 'cloud-sandbox',
        spaceId: 'spc_hub',
        payload: {
          bots: [
            { id: `peer~${SELF_MCH}~local-bot`, name: 'Self Echo', shareSource: 'live-peer', originMachineId: SELF_MCH },
            { id: 'bot-promoted', name: 'Promoted Sandbox', activeHostKind: 'cloud-sandbox', originMachineId: SELF_MCH },
            { id: `peer~${PEER_B_MCH}~remote`, name: 'Remote Peer', shareSource: 'live-peer', originMachineId: PEER_B_MCH, originHostName: 'Studio' },
          ],
          groups: [
            { id: 'grp_dup', name: 'Hub Group', members: [] },
            { id: `peer~${PEER_B_MCH}~grp_dup`, name: 'Peer Group', shareSource: 'live-peer', originMachineId: PEER_B_MCH, members: [] },
          ],
        },
      },
      {
        hostKind: 'cloud-sandbox',
        spaceId: 'spc_team_1',
        payload: {
          bots: [],
          groups: [{ id: 'grp_dup', name: 'Team Group', members: [] }],
        },
      },
    ],
    { selfMachineId: SELF_MCH },
  );
  assert.equal(mergedDirect.bots.some((b) => b.id === `peer~${SELF_MCH}~local-bot`), false, 'live-peer self-echo must be suppressed');
  assert.equal(mergedDirect.bots.some((b) => b.id === 'bot-promoted'), true, 'promoted cloud-sandbox bot with bare originMachineId MUST NOT be suppressed');
  assert.equal(mergedDirect.bots.some((b) => b.id === `peer~${PEER_B_MCH}~remote`), true, 'remote live-peer bot must be kept');
  assert.equal(mergedDirect.groups.length, 4, 'groups must deduplicate by (spaceId, hostScope, id), not bare id');

  // deviceState decoupling: broken/unpaired/orphaned allow read-only Account Hub browsing; tombstone/foreign/stopped strictly blocked
  for (const allowedState of ['broken', 'unpaired', 'orphaned']) {
    botsStore.applyCloudRuntimeState({
      signedIn: true,
      serverOrigin: 'https://cloud.example',
      user: { id: 'u1' },
      proxyBaseUrl: 'http://127.0.0.1:41999/cloud-proxy/tok',
      accountHubSpaceId: 'spc_hub',
      activeSpaceId: 'spc_team_1',
      spaces: [
        { id: 'spc_hub', kind: 'personal', ownerUserId: 'u1' },
        { id: 'spc_team_1', kind: 'team' },
      ],
      deviceState: { state: allowedState, canConnect: false },
    });
    assert.equal(botsStore.getState().accountHubSpaceId, 'spc_hub', `state=${allowedState} must allow read-only Account Hub browsing`);
    assert.equal(botsStore.getState().activeTeamSpaceId, null, `state=${allowedState} keeps Team Space gated`);
  }
  for (const blockedState of ['tombstone', 'foreign', 'stopped']) {
    botsStore.applyCloudRuntimeState({
      signedIn: true,
      serverOrigin: 'https://cloud.example',
      user: { id: 'u1' },
      proxyBaseUrl: 'http://127.0.0.1:41999/cloud-proxy/tok',
      accountHubSpaceId: 'spc_hub',
      activeSpaceId: 'spc_team_1',
      spaces: [
        { id: 'spc_hub', kind: 'personal', ownerUserId: 'u1' },
        { id: 'spc_team_1', kind: 'team' },
      ],
      deviceState: { state: blockedState, canConnect: false },
    });
    assert.equal(botsStore.getState().accountHubSpaceId, null, `state=${blockedState} MUST be strictly blocked`);
    assert.equal(botsStore.getState().activeCloudSpaceId, null, `state=${blockedState} MUST clear activeCloudSpaceId`);
  }

  // Start store with active dual-Space config: Hub + Team 1
  botsStore.start();
  botsStore.applyCloudRuntimeState({
    signedIn: true,
    serverOrigin: 'https://cloud.example',
    user: { id: 'u1' },
    proxyBaseUrl: 'http://127.0.0.1:41999/cloud-proxy/tok',
    accountHubSpaceId: 'spc_hub',
    activeSpaceId: 'spc_team_1',
    selfMachineId: SELF_MCH,
    cloudShare: { enabled: true, machineId: SELF_MCH, excludedBotIds: [] },
    spaces: [
      { id: 'spc_hub', kind: 'personal', ownerUserId: 'u1' },
      { id: 'spc_team_1', kind: 'team' },
      { id: 'spc_team_2', kind: 'team' },
    ],
    deviceState: { state: 'active', canConnect: true },
  });
  await botsStore.refresh();

  const hubSse = eventSources.find((es) => es.url.includes('/spaces/spc_hub/dsh-bots/events'));
  const team1Sse = eventSources.find((es) => es.url.includes('/spaces/spc_team_1/dsh-bots/events'));
  assert.ok(hubSse && !hubSse.closed, 'Account Hub SSE must be open');
  assert.ok(team1Sse && !team1Sse.closed, 'Team 1 SSE must be open');

  // Verify self-echo suppressed, promoted cloud-sandbox & peer bot present
  const botIdsAfterLoad = botsStore.getState().bots.map((b) => b.id);
  assert.equal(botIdsAfterLoad.includes(`peer~${SELF_MCH}~local-bot`), false);
  assert.equal(botIdsAfterLoad.includes('bot-promoted-sandbox'), true);
  assert.equal(botIdsAfterLoad.includes(`peer~${PEER_A_MCH}~office-bot`), true);
  assert.equal(botIdsAfterLoad.includes('bot-team-only'), true);

  // Switch activeTeamSpaceId to spc_team_2: Hub SSE must stay open & Hub bots survive!
  botsStore.applyCloudRuntimeState({
    signedIn: true,
    serverOrigin: 'https://cloud.example',
    user: { id: 'u1' },
    proxyBaseUrl: 'http://127.0.0.1:41999/cloud-proxy/tok',
    accountHubSpaceId: 'spc_hub',
    activeSpaceId: 'spc_team_2',
    selfMachineId: SELF_MCH,
    cloudShare: { enabled: true, machineId: SELF_MCH, excludedBotIds: [] },
    spaces: [
      { id: 'spc_hub', kind: 'personal', ownerUserId: 'u1' },
      { id: 'spc_team_1', kind: 'team' },
      { id: 'spc_team_2', kind: 'team' },
    ],
    deviceState: { state: 'active', canConnect: true },
  });
  await botsStore.refresh();

  assert.equal(hubSse.closed, false, 'Account Hub SSE MUST stay open when switching activeTeamSpaceId');
  assert.equal(team1Sse.closed, true, 'Old Team 1 SSE must close');
  const team2Sse = eventSources.find((es) => es.url.includes('/spaces/spc_team_2/dsh-bots/events'));
  assert.ok(team2Sse && !team2Sse.closed, 'New Team 2 SSE must open');
  assert.equal(botsStore.getState().bots.some((b) => b.id === `peer~${PEER_A_MCH}~office-bot`), true);
  assert.equal(botsStore.getState().bots.some((b) => b.id === 'bot-team-2'), true);

  // Open peer bot, then simulate peer going offline: drop from bots immediately + set offlineActiveBotBanner
  const openedSessions = [];
  botsStore.bindHost({ openSession: (sid, opts) => openedSessions.push({ sid, opts }) });
  await botsStore.openBotHome(`peer~${PEER_A_MCH}~office-bot`);
  assert.equal(openedSessions[0].opts.hostKind, 'device-shared');
  assert.equal(openedSessions[0].opts.originMachineId, PEER_A_MCH);
  assert.equal(openedSessions[0].opts.originHostName, 'Office Win');

  // Simulate Hub transient outage: cloud-sandbox bot is preserved, device-shared bot is NEVER retained!
  hubFail = true;
  await botsStore.refresh();
  assert.equal(botsStore.getState().bots.some((b) => b.id === 'bot-promoted-sandbox'), true, 'cloud-sandbox bot preserved on transient outage');
  assert.equal(botsStore.getState().bots.some((b) => b.id === `peer~${PEER_A_MCH}~office-bot`), false, 'device-shared bot MUST NEVER be retained on outage/offline');
  assert.equal(botsStore.getState().offlineActiveBotBanner?.botId, `peer~${PEER_A_MCH}~office-bot`);
  assert.equal(botsStore.getState().offlineActiveBotBanner?.originHostName, 'Office Win');

  // Reconnect Hub & peer bot returns -> offlineActiveBotBanner auto-restores & clears!
  hubFail = false;
  await botsStore.refresh();
  assert.equal(botsStore.getState().bots.some((b) => b.id === `peer~${PEER_A_MCH}~office-bot`), true);
  assert.equal(botsStore.getState().offlineActiveBotBanner, null, 'offlineActiveBotBanner must auto-clear on reconnect');
  assert.equal(botsStore.getState().activeBotId, `peer~${PEER_A_MCH}~office-bot`);

  // Also test devices.updated offline eviction -> banner -> reconnect
  botsStore.applyCloudRuntimeState({
    signedIn: true,
    serverOrigin: 'https://cloud.example',
    user: { id: 'u1' },
    proxyBaseUrl: 'http://127.0.0.1:41999/cloud-proxy/tok',
    accountHubSpaceId: 'spc_hub',
    activeSpaceId: 'spc_team_2',
    selfMachineId: SELF_MCH,
    devices: [{ machineId: PEER_A_MCH, name: 'Office Win', online: false, cloudShareEnabled: true }],
    deviceState: { state: 'active', canConnect: true },
  });
  assert.equal(botsStore.getState().bots.some((b) => b.id === `peer~${PEER_A_MCH}~office-bot`), false);
  assert.equal(botsStore.getState().offlineActiveBotBanner?.originMachineId, PEER_A_MCH);

  // Cloud share exclusion IPC helper
  const okExcl = await botsStore.setBotCloudShareExclusion('local-bot', true);
  assert.equal(okExcl, true);
  assert.deepEqual({ ...exclusionCalls[0] }, { kind: 'bot', botId: 'local-bot', excluded: true });
  assert.deepEqual([...botsStore.getState().cloudShareExcludedBotIds], ['local-bot']);

  botsStore.stop();
});

test('bots-store populates cloudDevices via listDevices({ spaceId: accountHubSpaceId }) when Electron getState/onStateChanged omits devices', async () => {
  const storeBundle = await getStoreBundleText();
  const harness = createReactHarness();
  const listDevicesCalls = [];
  const PEER_A_MCH = 'mch_1111111111111111111111111111aaaa';
  let stateListener = null;

  const electronRuntimeSnapshot = {
    signedIn: true,
    serverOrigin: 'https://cloud.example',
    user: { id: 'u1' },
    proxyBaseUrl: 'http://127.0.0.1:41999/cloud-proxy/tok',
    accountHubSpaceId: 'spc_hub',
    activeSpaceId: 'spc_team_1',
    spaces: [
      { id: 'spc_hub', kind: 'personal', ownerUserId: 'u1' },
      { id: 'spc_team_1', kind: 'team', ownerUserId: 'u9' },
    ],
    deviceState: { state: 'active', canConnect: true, deviceId: 'dev_self' },
  };

  class FakeEventSource {
    constructor(url) { this.url = url; this.closed = false; }
    addEventListener() {}
    removeEventListener() {}
    close() { this.closed = true; }
  }

  const windowObj = {
    localStorage: { getItem: () => null, setItem: () => {}, removeItem: () => {} },
    navigator: { language: 'zh-CN' },
    addEventListener() {},
    removeEventListener() {},
    setTimeout,
    clearTimeout,
    shell: {
      cloud: {
        getState: async () => electronRuntimeSnapshot,
        onStateChanged: (fn) => { stateListener = fn; return () => { stateListener = null; }; },
        listDevices: async (opts) => {
          listDevicesCalls.push(opts);
          return {
            localDevices: [],
            serverDevices: [
              {
                deviceId: 'dev_peer_a',
                machineId: PEER_A_MCH,
                name: 'Studio Mac',
                platform: 'darwin',
                online: true,
                cloudShareEnabled: true,
              },
            ],
          };
        },
      },
    },
  };
  const docObj = {
    visibilityState: 'visible',
    documentElement: { dataset: {} },
    addEventListener() {},
    removeEventListener() {},
  };

  const storeMod = { exports: {} };
  vm.runInNewContext(
    `(function(require, module, exports) { ${storeBundle} })`,
    {
      window: windowObj,
      document: docObj,
      EventSource: FakeEventSource,
      fetch: async () => ({
        ok: true,
        status: 200,
        statusText: 'OK',
        headers: new Headers(),
        json: async () => ({ ok: true, result: { bots: [], groups: [], chatsByBot: {}, needsYou: {} } }),
      }),
      AbortController,
      Headers,
      console,
      setTimeout,
      clearTimeout,
      setInterval,
      clearInterval,
    },
    { filename: STORE_ENTRY },
  )((id) => (id === 'react' ? harness.react : {}), storeMod, storeMod.exports);

  const { botsStore } = storeMod.exports;
  botsStore.start();
  await new Promise((resolve) => setTimeout(resolve, 30));

  assert.equal(listDevicesCalls.length, 1, 'should call cloudBridge.listDevices once when getState omits devices');
  assert.deepEqual({ ...listDevicesCalls[0] }, { spaceId: 'spc_hub' }, 'must query accountHubSpaceId even when activeSpaceId is Team Space');
  assert.equal(botsStore.getState().cloudDevices.length, 1, 'cloudDevices must be populated from listDevices().serverDevices');
  assert.equal(botsStore.getState().cloudDevices[0].machineId, PEER_A_MCH);
  assert.equal(botsStore.getState().cloudDevices[0].name, 'Studio Mac');

  // Sign-out clears cloudDevices cleanly
  stateListener?.({ signedIn: false });
  assert.deepEqual([...botsStore.getState().cloudDevices], [], 'sign-out must clear cloudDevices');

  botsStore.stop();
});

test('items-only SSE reconciles bot dotState/activityLine when needsYou changes and avatar status helpers stay accurate', async () => {
  const storeBundle = await getStoreBundleText();
  const harness = createReactHarness();
  const eventSources = [];
  const fetchMethods = [];

  class FakeEventSource {
    constructor(url) {
      this.url = url;
      this.listeners = new Map();
      this.closed = false;
      eventSources.push(this);
    }

    addEventListener(type, fn) {
      const list = this.listeners.get(type) ?? [];
      list.push(fn);
      this.listeners.set(type, list);
    }

    emit(type, evt) {
      for (const fn of this.listeners.get(type) ?? []) fn(evt);
    }

    close() {
      this.closed = true;
    }
  }

  let listPayload = {
    bots: [
      {
        id: 'bot-feiyu',
        name: '鱼鱼',
        needsYouCount: 1,
        dotState: 'permission',
        chatDotState: 'idle',
        activityLine: { kind: 'needYouElsewhere', count: 1 },
      },
      {
        id: 'bot-legacy',
        name: '旧协议鱼',
        needsYouCount: 1,
        dotState: 'permission',
        activityLine: { kind: 'needYouElsewhere', count: 1 },
      },
      {
        id: 'bot-chat-perm',
        name: '审批中鱼',
        needsYouCount: 1,
        dotState: 'permission',
        chatDotState: 'permission',
        activityLine: { kind: 'needYouElsewhere', count: 1 },
      },
    ],
    needsYou: {
      counts: { 'bot-feiyu': 1, 'bot-legacy': 1, 'bot-chat-perm': 1 },
      at: Date.now(),
      staleInMs: null,
    },
  };

  const timers = [];
  const fakeWindow = {
    location: { origin: 'http://127.0.0.1:3123', protocol: 'http:', host: '127.0.0.1:3123' },
    localStorage: { getItem: () => null, setItem: () => {}, removeItem: () => {} },
    addEventListener: () => {},
    removeEventListener: () => {},
    setTimeout: (fn) => {
      timers.push(fn);
      return timers.length;
    },
    clearTimeout: () => {},
    EventSource: FakeEventSource,
  };

  const storeMod = { exports: {} };
  vm.runInNewContext(
    `(function(require, module, exports) { ${storeBundle} })`,
    {
      console,
      setTimeout,
      clearTimeout,
      setInterval,
      clearInterval,
      queueMicrotask,
      URL,
      URLSearchParams,
      AbortController,
      Response,
      EventSource: FakeEventSource,
      window: fakeWindow,
      fetch: async (_url, init) => {
        const body = init?.body ? JSON.parse(String(init.body)) : {};
        fetchMethods.push(body.method);
        if (body.method === 'bots.list') {
          return new Response(JSON.stringify({ ok: true, result: listPayload }), {
            status: 200,
            headers: { 'content-type': 'application/json' },
          });
        }
        return new Response(JSON.stringify({ ok: true, result: {} }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      },
    },
  )((id) => {
    if (id === 'react') return harness.React;
    throw new Error(`Unexpected require: ${id}`);
  }, storeMod, storeMod.exports);

  const {
    botsStore,
    resolveBotAvatarDotState,
    resolveConversationAvatarStatus,
  } = storeMod.exports;

  botsStore.start();
  await botsStore.refresh();
  fetchMethods.length = 0;
  timers.length = 0;

  // 1. Pure helpers distinguish workbench-only pending state vs real active-chat permission.
  const feiyuBefore = botsStore.getState().bots.find((b) => b.id === 'bot-feiyu');
  const legacyBefore = botsStore.getState().bots.find((b) => b.id === 'bot-legacy');
  const chatPermBefore = botsStore.getState().bots.find((b) => b.id === 'bot-chat-perm');
  assert.equal(resolveBotAvatarDotState(feiyuBefore, 1), 'attention');
  assert.equal(resolveConversationAvatarStatus(feiyuBefore, 1), 'idle', 'conversation header must suppress workbench-only permission');
  assert.equal(resolveConversationAvatarStatus(legacyBefore, 1), 'idle', 'legacy fallback must suppress workbench-only permission');
  assert.equal(resolveConversationAvatarStatus(chatPermBefore, 1), 'permission', 'real chat permission must stay visible on conversation header');

  // 2. items-only SSE dropping needsYou 1 -> 0 immediately reconciles bot records and schedules refresh.
  eventSources.at(-1).emit('bots:changed', {
    data: JSON.stringify({
      botIds: ['bot-feiyu', 'bot-legacy', 'bot-chat-perm'],
      kinds: ['items'],
      needsYou: {
        counts: { 'bot-feiyu': 0, 'bot-legacy': 0, 'bot-chat-perm': 0 },
        at: Date.now(),
        staleInMs: null,
      },
    }),
  });

  const feiyuAfter = botsStore.getState().bots.find((b) => b.id === 'bot-feiyu');
  const legacyAfter = botsStore.getState().bots.find((b) => b.id === 'bot-legacy');
  const chatPermAfter = botsStore.getState().bots.find((b) => b.id === 'bot-chat-perm');
  assert.equal(feiyuAfter.needsYouCount, 0);
  assert.equal(feiyuAfter.dotState, 'idle', 'items-only SSE must clear stale permission dotState');
  assert.equal(feiyuAfter.activityLine, null, 'items-only SSE must clear stale needYouElsewhere activityLine');
  assert.equal(legacyAfter.dotState, 'idle', 'legacy bot without chatDotState must also clear stale permission dotState');
  assert.equal(legacyAfter.activityLine, null);
  assert.equal(chatPermAfter.dotState, 'permission', 'bot with live chat permission keeps permission dotState');
  assert.ok(timers.length >= 1, 'items-only SSE with needsYou change must schedule bots.list refresh');

  // 3. Running scheduled refresh fetches authoritative bots.list; unchanged items-only SSE skips extra refresh.
  listPayload = {
    ...listPayload,
    bots: listPayload.bots.map((b) => ({
      ...b,
      needsYouCount: 0,
      dotState: b.chatDotState ?? 'idle',
      activityLine: { kind: 'idle' },
    })),
    needsYou: { counts: { 'bot-feiyu': 0, 'bot-legacy': 0, 'bot-chat-perm': 0 }, at: Date.now(), staleInMs: null },
  };
  await timers.shift()();
  assert.ok(fetchMethods.includes('bots.list'), 'scheduled refresh must invoke bots.list');

  timers.length = 0;
  eventSources.at(-1).emit('bots:changed', {
    data: JSON.stringify({
      botIds: ['bot-feiyu'],
      kinds: ['items'],
      needsYou: {
        counts: { 'bot-feiyu': 0, 'bot-legacy': 0, 'bot-chat-perm': 0 },
        at: Date.now(),
        staleInMs: null,
      },
    }),
  });
  assert.equal(timers.length, 0, 'unchanged items-only SSE should not trigger redundant refresh');

  botsStore.stop();
});

test('device-shared peer bots lazily hydrate missing avatar and session bindings via bots.get and preserve them across slim refreshes', async () => {
  const storeBundle = await getStoreBundleText();
  const harness = createReactHarness();
  const peerBotId = 'peer~mch_0fb2670220284d4284a62a3d8730d9ea~bot_fish';
  const calls = [];
  let stateListener = null;

  class FakeEventSource {
    constructor() { this.listeners = new Map(); }
    addEventListener(type, fn) {
      const list = this.listeners.get(type) ?? [];
      list.push(fn);
      this.listeners.set(type, list);
    }
    close() {}
  }

  const fakeWindow = {
    location: { origin: 'http://127.0.0.1:3123', protocol: 'http:', host: '127.0.0.1:3123' },
    localStorage: { getItem: () => null, setItem: () => {}, removeItem: () => {} },
    navigator: { language: 'zh-CN' },
    addEventListener: () => {},
    removeEventListener: () => {},
    setTimeout: () => 1,
    clearTimeout: () => {},
    EventSource: FakeEventSource,
    shell: {
      cloud: {
        getState: async () => ({
          signedIn: true,
          serverOrigin: 'https://wisle.net',
          user: { id: 'u1' },
          proxyBaseUrl: 'http://127.0.0.1:41999/cloud-proxy/tok',
          accountHubSpaceId: 'sp_hub',
          activeSpaceId: 'sp_hub',
          spaces: [{ id: 'sp_hub', spaceId: 'sp_hub', kind: 'personal', ownerUserId: 'u1' }],
          deviceState: { state: 'active', canConnect: true, deviceId: 'dev_self' },
        }),
        onStateChanged: (fn) => { stateListener = fn; return () => {}; },
        cloudShareGet: async () => ({ enabled: true, machineId: 'mch_98db5951e68d4d1db7d14834273385d7' }),
      },
    },
  };

  const storeMod = { exports: {} };
  vm.runInNewContext(
    `(function(require, module, exports) { ${storeBundle} })`,
    {
      console,
      setTimeout,
      clearTimeout,
      setInterval,
      clearInterval,
      queueMicrotask,
      URL,
      URLSearchParams,
      AbortController,
      Response,
      EventSource: FakeEventSource,
      window: fakeWindow,
      fetch: async (url, init) => {
        const body = init?.body ? JSON.parse(String(init.body)) : {};
        const urlStr = String(url);
        calls.push({ url: urlStr, method: body.method, params: body.params });
        if (urlStr.includes('/spaces/sp_hub/') && body.method === 'bots.list') {
          return new Response(JSON.stringify({
            ok: true,
            result: {
              bots: [{
                id: peerBotId,
                name: '剁椒鱼头',
                shareSource: 'live-peer',
                hostKind: 'device-shared',
                originMachineId: 'mch_0fb2670220284d4284a62a3d8730d9ea',
                originHostName: 'Ayase',
              }],
            },
          }), { status: 200, headers: { 'content-type': 'application/json' } });
        }
        if (body.method === 'bots.list') {
          return new Response(JSON.stringify({ ok: true, result: { bots: [] } }), {
            status: 200,
            headers: { 'content-type': 'application/json' },
          });
        }
        if (body.method === 'bots.get') {
          return new Response(JSON.stringify({
            ok: true,
            result: {
              id: peerBotId,
              name: '剁椒鱼头',
              avatar: 'upload:v7',
              chatSessionId: 'peer~mch_0fb2670220284d4284a62a3d8730d9ea~sess_home',
              homeSessionId: 'peer~mch_0fb2670220284d4284a62a3d8730d9ea~sess_home',
              description: 'Windows peer bot',
            },
          }), { status: 200, headers: { 'content-type': 'application/json' } });
        }
        return new Response(JSON.stringify({ ok: true, result: {} }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      },
    },
  )((id) => {
    if (id === 'react') return harness.React;
    throw new Error(`Unexpected require: ${id}`);
  }, storeMod, storeMod.exports);

  const { botsStore } = storeMod.exports;
  botsStore.start();
  await new Promise((resolve) => setTimeout(resolve, 25));
  await botsStore.refresh();
  await new Promise((resolve) => setTimeout(resolve, 25));

  const hydrated = botsStore.getState().bots.find((b) => b.id === peerBotId);
  assert.ok(hydrated, 'peer bot should be present');
  assert.equal(hydrated.avatar, 'upload:v7', 'lazy bots.get must populate missing avatar');
  assert.equal(
    hydrated.chatSessionId,
    'cloud:sp_hub:peer~mch_0fb2670220284d4284a62a3d8730d9ea~sess_home',
    'lazy bots.get must project chatSessionId into cloud:<spaceId>:...',
  );
  assert.equal(
    botsStore.getBotBySessionId('cloud:sp_hub:peer~mch_0fb2670220284d4284a62a3d8730d9ea~sess_home')?.id,
    peerBotId,
    'sessionToBotIndex must resolve hydrated peer bot session',
  );

  // Subsequent slim bots.list omitting avatar/chatSessionId must preserve hydrated values and NOT spam bots.get.
  const getCallsBefore = calls.filter((c) => c.method === 'bots.get').length;
  await botsStore.refresh();
  await new Promise((resolve) => setTimeout(resolve, 25));
  const afterSlim = botsStore.getState().bots.find((b) => b.id === peerBotId);
  assert.equal(afterSlim.avatar, 'upload:v7');
  assert.equal(afterSlim.chatSessionId, 'cloud:sp_hub:peer~mch_0fb2670220284d4284a62a3d8730d9ea~sess_home');
  assert.equal(calls.filter((c) => c.method === 'bots.get').length, getCallsBefore, 'should not re-fetch bots.get redundantly');
  assert.ok(typeof stateListener === 'function' || stateListener === null);

  botsStore.stop();
});

test('mergeHydratedPeerBot fills missing static metadata without clobbering fresher SSE live state', async () => {
  const storeBundle = await getStoreBundleText();
  const harness = createReactHarness();
  const storeMod = { exports: {} };
  new Function(
    'require',
    'module',
    'exports',
    storeBundle,
  )((id) => {
    if (id === 'react') return harness.React;
    throw new Error(`Unexpected require: ${id}`);
  }, storeMod, storeMod.exports);

  const { mergeHydratedPeerBot } = storeMod.exports;
  assert.equal(typeof mergeHydratedPeerBot, 'function');

  const existing = {
    id: 'peer~m1~b1',
    name: 'Fish',
    activeHostKind: 'device-shared',
    spaceId: 'sp_1',
    avatar: null,
    chatSessionId: null,
    dotState: 'working',
    activityLine: { kind: 'working', text: 'Running tests…' },
    needsYouCount: 2,
    updatedAt: 2000,
  };
  const staleHydration = {
    id: 'peer~m1~b1',
    name: 'Fish',
    activeHostKind: 'device-shared',
    spaceId: 'sp_1',
    avatar: 'upload:v9',
    chatSessionId: 'cloud:sp_1:peer~m1~s1',
    homeSessionId: 'cloud:sp_1:peer~m1~s1',
    description: 'Remote teammate',
    dotState: 'idle',
    activityLine: { kind: 'idle', text: 'Stale idle' },
    needsYouCount: 0,
    updatedAt: 1000,
  };

  const merged = mergeHydratedPeerBot(existing, staleHydration);
  assert.equal(merged.avatar, 'upload:v9');
  assert.equal(merged.chatSessionId, 'cloud:sp_1:peer~m1~s1');
  assert.equal(merged.description, 'Remote teammate');
  assert.equal(merged.dotState, 'working', 'must keep fresher SSE dotState');
  assert.equal(merged.activityLine.text, 'Running tests…', 'must keep fresher SSE activityLine');
  assert.equal(merged.needsYouCount, 2, 'must keep fresher SSE needsYouCount');
  assert.equal(merged.updatedAt, 2000, 'must keep fresher updatedAt');

  const newerHydration = {
    ...staleHydration,
    dotState: 'idle',
    activityLine: { kind: 'idle', text: 'Done' },
    needsYouCount: 0,
    updatedAt: 3000,
  };
  const mergedNewer = mergeHydratedPeerBot(existing, newerHydration);
  assert.equal(mergedNewer.dotState, 'idle', 'newer response updates live state');
  assert.equal(mergedNewer.activityLine.text, 'Done');
  assert.equal(mergedNewer.needsYouCount, 0);
  assert.equal(mergedNewer.updatedAt, 3000);
});

test('hydratePeerBotDetails clears retry timers on stop() and ignores stale in-flight completions', async () => {
  const storeBundle = await getStoreBundleText();
  const harness = createReactHarness();
  const peerBotId = 'peer~mch_stale~bot_1';
  let getAttempt = 0;
  let resolveStaleGet = null;
  const scheduled = new Map();
  let nextTimerId = 1;
  const clearedIds = new Set();

  class FakeEventSource {
    constructor() { this.readyState = 1; }
    addEventListener() {}
    close() {}
  }

  const fakeSetTimeout = (fn, delay) => {
    const id = nextTimerId++;
    scheduled.set(id, { fn, delay });
    return id;
  };
  const fakeClearTimeout = (id) => {
    clearedIds.add(id);
    scheduled.delete(id);
  };
  const fakeWindow = {
    location: { origin: 'http://127.0.0.1:3123', protocol: 'http:', host: '127.0.0.1:3123' },
    localStorage: { getItem: () => null, setItem() {}, removeItem() {} },
    navigator: { language: 'zh-CN' },
    addEventListener() {},
    removeEventListener() {},
    setTimeout: fakeSetTimeout,
    clearTimeout: fakeClearTimeout,
    setInterval: () => 0,
    clearInterval() {},
    EventSource: FakeEventSource,
    shell: {
      cloud: {
        getState: async () => ({
          signedIn: true,
          serverOrigin: 'https://wisle.net',
          user: { id: 'u1' },
          proxyBaseUrl: 'http://127.0.0.1:41999/cloud-proxy/tok',
          accountHubSpaceId: 'sp_hub',
          activeSpaceId: 'sp_hub',
          spaces: [{ id: 'sp_hub', spaceId: 'sp_hub', kind: 'personal', ownerUserId: 'u1' }],
          deviceState: { state: 'active', canConnect: true, deviceId: 'dev_self' },
        }),
        onStateChanged: () => () => {},
        cloudShareGet: async () => ({ enabled: true, machineId: 'mch_self' }),
      },
    },
  };

  const storeMod = { exports: {} };
  vm.runInNewContext(
    `(function(require, module, exports) {\n${storeBundle}\n})`,
    {
      console,
      setTimeout: fakeSetTimeout,
      clearTimeout: fakeClearTimeout,
      setInterval: () => 0,
      clearInterval() {},
      queueMicrotask,
      URL,
      URLSearchParams,
      AbortController,
      Response,
      EventSource: FakeEventSource,
      window: fakeWindow,
      fetch: async (url, init) => {
        const body = init?.body ? JSON.parse(String(init.body)) : {};
        const urlStr = String(url);
        if (urlStr.includes('/spaces/sp_hub/') && body.method === 'bots.list') {
          return new Response(JSON.stringify({
            ok: true,
            result: {
              bots: [{
                id: peerBotId,
                name: 'PeerStale',
                shareSource: 'live-peer',
                hostKind: 'device-shared',
                originMachineId: 'mch_stale',
                originHostName: 'Box',
              }],
            },
          }), { status: 200, headers: { 'content-type': 'application/json' } });
        }
        if (body.method === 'bots.list') {
          return new Response(JSON.stringify({ ok: true, result: { bots: [] } }), {
            status: 200,
            headers: { 'content-type': 'application/json' },
          });
        }
        if (body.method === 'bots.get') {
          getAttempt += 1;
          if (getAttempt === 1) {
            return new Response(JSON.stringify({ ok: false, error: 'transient' }), {
              status: 500,
              headers: { 'content-type': 'application/json' },
            });
          }
          return new Promise((resolve) => {
            resolveStaleGet = () => resolve(new Response(JSON.stringify({
              ok: true,
              result: { id: peerBotId, name: 'PeerStale', avatar: 'upload:stale' },
            }), { status: 200, headers: { 'content-type': 'application/json' } }));
          });
        }
        return new Response(JSON.stringify({ ok: true, result: {} }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      },
    },
  )((id) => {
    if (id === 'react') return harness.React;
    throw new Error(`Unexpected require: ${id}`);
  }, storeMod, storeMod.exports);

  const { botsStore } = storeMod.exports;
  botsStore.start();
  await new Promise((r) => setTimeout(r, 25));
  await botsStore.refresh();
  await new Promise((r) => setTimeout(r, 25));

  const retryEntries = [...scheduled.entries()].filter(([, v]) => v.delay === 2500);
  assert.equal(retryEntries.length, 1, 'should schedule one 2.5s retry timer on transient bots.get failure');
  const [retryId] = retryEntries[0];

  botsStore.stop();
  assert.equal(clearedIds.has(retryId), true, 'stop() must clear pending 2.5s hydrate retry timer');

  // Restart and verify a stale in-flight bots.get resolving after stop() does not mutate state
  botsStore.start();
  await new Promise((r) => setTimeout(r, 25));
  await botsStore.refresh();
  await new Promise((r) => setTimeout(r, 25));
  assert.equal(typeof resolveStaleGet, 'function');
  botsStore.stop();
  resolveStaleGet();
  await new Promise((r) => setTimeout(r, 25));
  const afterStale = botsStore.getState().bots.find((b) => b.id === peerBotId);
  assert.equal(afterStale?.avatar ?? null, null, 'stale bots.get after stop() must not mutate bot avatar');
});
