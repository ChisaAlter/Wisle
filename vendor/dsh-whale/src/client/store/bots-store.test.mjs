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

  const toastId = botsStore.pushToast({ message: 'Saved', tone: 'success' });
  botsStore.dismissToast(toastId);
  botsStore.setRightPanelTab('chats');
  botsStore.openModal({ kind: 'templates' });
  botsStore.closeModal();
  botsStore.setSectionCollapsed(true);

  assert.equal(mounted.renderCount, 1, 'unrelated store mutations must not trigger re-renders');
  assert.equal(mounted.value, null);

  botsStore.setActiveSelection({ botId: 'bot-1' });
  assert.equal(mounted.renderCount, 2);
  assert.equal(mounted.value, 'bot-1');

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

  botsStore.applyListPayload({
    bots: [botA, botB],
    groups: [group1, group2],
    needsYou: { 'bot-a': 2, 'bot-b': 5 },
    chatsByBot: {
      'bot-a': { botId: 'bot-a', chats: [{ chatId: 'chat-a1', sessionId: 'sess-a-side' }] },
    },
  });

  const needsYouHook = mount(({ botId }) => useBotsState((s) => s.needsYou[botId] ?? 0), { botId: 'bot-a' });
  assert.equal(needsYouHook.value, 2);
  assert.equal(needsYouHook.renderCount, 1);

  botsStore.setRightPanelTab('files');
  assert.equal(needsYouHook.renderCount, 1);

  needsYouHook.rerender({ botId: 'bot-b' });
  assert.equal(needsYouHook.value, 5);
  assert.equal(needsYouHook.renderCount, 2);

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

  botsStore.pushToast({ message: 'Notification' });
  botsStore.openModal({ kind: 'group' });
  botsStore.setRightPanelTab('chats');
  botsStore.setRightPanelItemId('item-42');
  botsStore.openBotSettings('bot-1', { page: 'general' });
  botsStore.closeBotSettings();
  botsStore.handleSseChange({ kinds: ['items'] });
  assert.equal(mounted.renderCount, 1, 'unrelated mutations must not re-render shallowEqual multi-field selector');
  assert.equal(mounted.value, initialSlice);

  botsStore.setSectionCollapsed(true);
  assert.equal(mounted.renderCount, 2);
  assert.notEqual(mounted.value, initialSlice);
  assert.equal(mounted.value.sectionCollapsed, true);

  mounted.unmount();
});

test('useBotsState caches un-memoized object-allocating selectors while root state is unchanged and caches undefined values', async () => {
  const { botsStore, useBotsState, mount } = await createStoreTestEnv();

  const objHook = mount(() => useBotsState((s) => ({ active: s.activeBotId })));
  assert.equal(objHook.renderCount, 1);
  assert.deepEqual(objHook.value, { active: null });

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

  const feiyuBefore = botsStore.getState().bots.find((b) => b.id === 'bot-feiyu');
  const legacyBefore = botsStore.getState().bots.find((b) => b.id === 'bot-legacy');
  const chatPermBefore = botsStore.getState().bots.find((b) => b.id === 'bot-chat-perm');
  assert.equal(resolveBotAvatarDotState(feiyuBefore, 1), 'attention');
  assert.equal(resolveConversationAvatarStatus(feiyuBefore, 1), 'idle', 'conversation header must suppress workbench-only permission');
  assert.equal(resolveConversationAvatarStatus(legacyBefore, 1), 'idle', 'legacy fallback must suppress workbench-only permission');
  assert.equal(resolveConversationAvatarStatus(chatPermBefore, 1), 'permission', 'real chat permission must stay visible on conversation header');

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
    id: 'bot-peer-1',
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
    id: 'bot-peer-1',
    name: 'Fish',
    activeHostKind: 'device-shared',
    spaceId: 'sp_1',
    avatar: 'upload:v9',
    chatSessionId: 'sess-peer-1',
    homeSessionId: 'sess-peer-1',
    description: 'Remote teammate',
    dotState: 'idle',
    activityLine: { kind: 'idle', text: 'Stale idle' },
    needsYouCount: 0,
    updatedAt: 1000,
  };

  const merged = mergeHydratedPeerBot(existing, staleHydration);
  assert.equal(merged.avatar, 'upload:v9');
  assert.equal(merged.chatSessionId, 'sess-peer-1');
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

test('rpc.ts delegates remote bot RPC and SSE cleanly through unified EnvironmentRegistry without parallel cloud router', async () => {
  const rpcBundle = await getRpcBundleText();
  const rpcCalls = [];
  const sseCalls = [];
  const registryTargets = new Map([
    [
      'primary-cloud:sp_team',
      {
        targetKey: 'primary-cloud:sp_team',
        targetRef: { kind: 'primary-cloud', spaceId: 'sp_team' },
        async botsRpc(method, params) {
          rpcCalls.push({ method, params });
          return { ok: true, result: { method, botId: params?.botId } };
        },
        botsEvents(opts) {
          sseCalls.push({ opts });
          return {
            close() {
              sseCalls.push({ closed: true });
            },
          };
        },
      },
    ],
  ]);

  const fakeWindow = {
    location: { origin: 'http://127.0.0.1:3123', protocol: 'http:', host: '127.0.0.1:3123' },
  };
  const ctx = {
    console,
    setTimeout,
    clearTimeout,
    URL,
    URLSearchParams,
    AbortController,
    Response,
    window: fakeWindow,
    fetch: async () => new Response(JSON.stringify({ ok: true, result: { local: true } }), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    }),
    __DSH_ENV_REGISTRY__: {
      get: (key) => registryTargets.get(key) ?? null,
      list: () => [...registryTargets.values()],
    },
  };
  ctx.globalThis = ctx;

  const rpcMod = { exports: {} };
  vm.runInNewContext(
    `(function(require, module, exports) { ${rpcBundle} })`,
    ctx,
  )(() => ({}), rpcMod, rpcMod.exports);

  const { bindBotTargetKey, callBotRpc, subscribeBotEvents, clearBotTargetKeys } = rpcMod.exports;

  // Bind bot to remote targetKey -> delegates to EnvironmentRegistry.botsRpc
  bindBotTargetKey('bot-cloud-1', 'primary-cloud:sp_team');
  const res = await callBotRpc('bots.get', { botId: 'bot-cloud-1' });
  assert.equal(res.botId, 'bot-cloud-1');
  assert.equal(rpcCalls.length, 1);
  assert.equal(rpcCalls[0].method, 'bots.get');

  // Unbound bot -> falls back cleanly to local /bots/rpc
  const localRes = await callBotRpc('bots.get', { botId: 'bot-local-1' });
  assert.deepEqual(localRes, { local: true });

  // Remote SSE delegates through EnvironmentRegistry.botsEvents
  let received = null;
  const unsub = subscribeBotEvents(
    {
      onChanged: (payload) => { received = payload; },
    },
    { hosts: [{ hostKind: 'cloud-sandbox', targetKey: 'primary-cloud:sp_team', spaceId: 'sp_team' }] },
  );
  assert.equal(sseCalls.length, 1);
  sseCalls[0].opts.onEvent({
    event: 'bots:changed',
    data: JSON.stringify({ botIds: ['bot-cloud-1'], kinds: ['bots'] }),
  });
  assert.deepEqual([...received.botIds], ['bot-cloud-1']);
  assert.equal(received.spaceId, 'sp_team');
  unsub();
  assert.equal(sseCalls.at(-1).closed, true);

  sseCalls[0].opts.onEvent({ event: 'bots:changed', data: JSON.stringify({ botIds: ['stale'] }) });
  assert.deepEqual([...received.botIds], ['bot-cloud-1'], 'closed events cannot mutate the new host');

  const localOverride = await callBotRpc('bots.get', { botId: 'bot-cloud-1' }, { targetKey: 'local' });
  assert.deepEqual(localOverride, { local: true });
  assert.equal(rpcCalls.length, 1);
  bindBotTargetKey('offline', 'missing');
  await assert.rejects(callBotRpc('bots.get', { botId: 'offline' }), { code: 'TARGET_UNAVAILABLE' });
  await assert.rejects(callBotRpc('bots.items.add', { ownerBotId: 'offline' }), { code: 'TARGET_UNAVAILABLE' });
  await assert.rejects(callBotRpc('bots.list', {}, { hostKind: 'other-cloud' }), { code: 'TARGET_UNAVAILABLE' });
  await assert.rejects(callBotRpc('bots.list', {}, { targetKey: 'primary-cloud:sp_team', spaceId: 'elsewhere' }),
    { code: 'TARGET_MISMATCH' });
  const other = { ...registryTargets.get('primary-cloud:sp_team'), targetKey: 'another-account' };
  registryTargets.set(other.targetKey, other);
  await assert.rejects(callBotRpc('bots.list', {}, { hostKind: 'primary-cloud', spaceId: 'sp_team' }),
    { code: 'TARGET_AMBIGUOUS' });
  const pending = callBotRpc('bots.list', {}, { targetKey: other.targetKey });
  registryTargets.set(other.targetKey, { ...other, generationId: 2 });
  await assert.rejects(pending, { code: 'TARGET_CHANGED' });
  assert.equal(rpcCalls.length, 2);
  clearBotTargetKeys();
});

test('botsStore delegates target switches to Cloud v2 switch controller and consumes cloudV2 device updates', async () => {
  const storeBundle = await getStoreBundleText();
  const harness = createReactHarness();
  let stateListener = null;
  const switchRequests = [];

  class FakeEventSource {
    constructor() { this.listeners = new Map(); }
    addEventListener() {}
    close() {}
  }

  const fakeWindow = {
    location: { origin: 'http://127.0.0.1:3123', protocol: 'http:', host: '127.0.0.1:3123' },
    localStorage: { getItem: () => null, setItem: () => {}, removeItem: () => {} },
    addEventListener: () => {},
    removeEventListener: () => {},
    setTimeout: () => 1,
    clearTimeout: () => {},
    EventSource: FakeEventSource,
    shell: {
      cloudV2: {
        getState: async () => ({
          signedIn: true,
          devices: [{ deviceId: 'dev-mac', name: 'Studio Mac', online: true }],
        }),
        onStateChanged: (fn) => {
          stateListener = fn;
          return () => { stateListener = null; };
        },
      },
    },
  };

  const ctx = {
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
    fetch: async () => new Response(JSON.stringify({ ok: true, result: { bots: [] } }), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    }),
    __DSH_CLOUD_V2_SWITCH__: {
      switchEntity: async (req) => {
        switchRequests.push(req);
        return { ok: true, state: 'COMMITTED', opId: 'op-bot-1' };
      },
    },
  };
  ctx.globalThis = ctx;

  const storeMod = { exports: {} };
  vm.runInNewContext(
    `(function(require, module, exports) { ${storeBundle} })`,
    ctx,
  )((id) => (id === 'react' ? harness.React : {}), storeMod, storeMod.exports);

  const { botsStore, isBotHostSwitchAvailable } = storeMod.exports;
  assert.equal(isBotHostSwitchAvailable(), true);

  botsStore.start();
  await new Promise((r) => setTimeout(r, 20));

  // CloudV2 devices populated cleanly
  assert.equal(botsStore.getState().cloudDevices.length, 1);
  assert.equal(botsStore.getState().cloudDevices[0].name, 'Studio Mac');

  // Seed a bot and request target switch -> delegated to __DSH_CLOUD_V2_SWITCH__
  botsStore.applyListPayload({
    bots: [{ id: 'bot-fish', name: '剁椒鱼头', workers: { working: 2 }, automationState: { activeImRoutes: 1 }, target: { kind: 'local', targetKey: 'local', displayName: '本机' } }],
  });
  const result = await botsStore.requestBotTargetSwitch('bot-fish', { kind: 'primary-cloud', spaceId: 'sp_1' });
  assert.equal(result.ok, true);
  assert.equal(switchRequests.length, 1);
  assert.equal(switchRequests[0].entityKind, 'bot');
  assert.equal(switchRequests[0].entityId, 'bot-fish');
  assert.equal(switchRequests[0].dstTarget.kind, 'primary-cloud');
  assert.equal(switchRequests[0].botAutomationState.runningWorkers, 2);
  assert.equal(switchRequests[0].botAutomationState.activeImRoutes, 1);

  // Sign-out via cloudV2 state listener clears cloudDevices
  stateListener?.({ signedIn: false, devices: [] });
  assert.deepEqual([...botsStore.getState().cloudDevices], []);

  botsStore.stop();
});

test('botsStore tracks per-targetKey remoteTargetHealth, preserves last-known remote bots in read-only offline state on transient outage, and recovers on retry', async () => {
  const storeBundle = await getStoreBundleText();
  const harness = createReactHarness();
  let remoteShouldFail = false;

  const fakeWindow = {
    location: { origin: 'http://127.0.0.1:3123', protocol: 'http:', host: '127.0.0.1:3123' },
    localStorage: { getItem: () => null, setItem: () => {}, removeItem: () => {} },
    addEventListener: () => {},
    removeEventListener: () => {},
    setTimeout: () => 1,
    clearTimeout: () => {},
  };

  const remoteClient = {
    targetKey: 'tk-cloud-1',
    generationId: 1,
    targetRef: {
      kind: 'primary-cloud',
      targetKey: 'tk-cloud-1',
      displayName: 'Wisle 云端',
      spaceId: 'sp-1',
      available: true,
      authenticated: true,
    },
    async botsRpc() {
      if (remoteShouldFail) {
        throw new Error('network timeout');
      }
      return {
        ok: true,
        result: {
          bots: [{ id: 'bot-cloud-1', name: '云端小鱼', dotState: 'idle', activeHostKind: 'primary-cloud', spaceId: 'sp-1' }],
        },
      };
    },
  };

  const ctx = {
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
    window: fakeWindow,
    __DSH_ENV_REGISTRY__: {
      get: (key) => (key === 'tk-cloud-1' ? remoteClient : null),
      list: () => [remoteClient],
    },
    fetch: async () => new Response(JSON.stringify({
      ok: true,
      result: {
        bots: [{ id: 'bot-local-1', name: '本机小鱼', dotState: 'idle', activeHostKind: 'local' }],
      },
    }), { status: 200, headers: { 'content-type': 'application/json' } }),
  };
  ctx.globalThis = ctx;

  const storeMod = { exports: {} };
  vm.runInNewContext(
    `(function(require, module, exports) { ${storeBundle} })`,
    ctx,
  )((id) => (id === 'react' ? harness.React : {}), storeMod, storeMod.exports);

  const { botsStore } = storeMod.exports;

  // 1. Initial refresh succeeds for both local and remote target
  await botsStore.refresh();
  let state = botsStore.getState();
  assert.equal(state.bots.length, 2);
  assert.equal(state.remoteTargetHealth['tk-cloud-1']?.offline, false);
  const initialCloudBot = state.bots.find((b) => b.id === 'bot-cloud-1');
  assert.ok(initialCloudBot);
  assert.notEqual(initialCloudBot.disconnected, true);

  // 2. Transient remote outage preserves last-known remote bot in read-only offline state
  remoteShouldFail = true;
  await botsStore.refresh();
  state = botsStore.getState();
  assert.equal(state.bots.length, 2, 'remote bot must NOT silently vanish on transient bots.list failure');
  assert.equal(state.remoteTargetHealth['tk-cloud-1']?.offline, true);
  const offlineCloudBot = state.bots.find((b) => b.id === 'bot-cloud-1');
  assert.ok(offlineCloudBot);
  assert.equal(offlineCloudBot.disconnected, true);
  assert.equal(offlineCloudBot.dotState, 'disconnected');

  // 3. Recovery clears offline state on retry
  remoteShouldFail = false;
  await botsStore.refresh();
  state = botsStore.getState();
  assert.equal(state.remoteTargetHealth['tk-cloud-1']?.offline, false);
  const recoveredCloudBot = state.bots.find((b) => b.id === 'bot-cloud-1');
  assert.ok(recoveredCloudBot);
  assert.notEqual(recoveredCloudBot.disconnected, true);

  botsStore.stop();
});

test('requestBotTargetSwitch fallback blocks active workers cleanly before starting a doomed transfer', async () => {
  const storeBundle = await getStoreBundleText();
  const harness = createReactHarness();
  let transferStartCalls = 0;

  const fakeWindow = {
    location: { origin: 'http://127.0.0.1:3123', protocol: 'http:', host: '127.0.0.1:3123' },
    localStorage: { getItem: () => null, setItem: () => {}, removeItem: () => {} },
    addEventListener: () => {},
    removeEventListener: () => {},
    setTimeout: () => 1,
    clearTimeout: () => {},
    shell: {
      cloudV2: {
        listTargets: async () => [
          { kind: 'primary-cloud', connectionId: 'conn-1', targetKey: 'tk-1', spaceId: 'sp-1', available: true, authenticated: true },
        ],
        transferStart: async () => {
          transferStartCalls += 1;
          return { ok: true, state: 'COMMITTED', opId: 'op-1' };
        },
      },
    },
  };

  const ctx = {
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
    window: fakeWindow,
    fetch: async () => new Response(JSON.stringify({ ok: true, result: { bots: [] } }), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    }),
  };
  ctx.globalThis = ctx;

  const storeMod = { exports: {} };
  vm.runInNewContext(
    `(function(require, module, exports) { ${storeBundle} })`,
    ctx,
  )((id) => (id === 'react' ? harness.React : {}), storeMod, storeMod.exports);

  const { botsStore } = storeMod.exports;
  botsStore.applyListPayload({
    bots: [{ id: 'bot-busy', name: '忙碌鱼', workers: { working: 1 }, target: { kind: 'local', targetKey: 'local' } }],
  });

  const blocked = await botsStore.requestBotTargetSwitch('bot-busy', { kind: 'primary-cloud', spaceId: 'sp-1' });
  assert.equal(blocked.ok, false);
  assert.equal(blocked.state, 'ABORTED');
  assert.equal(transferStartCalls, 0, 'fallback must block before transferStart when workers are active');
  assert.ok(botsStore.getState().toasts.some((t) => t.message.includes('后台任务') || t.message.includes('background workers')));

  botsStore.stop();
});

test('requestBotTargetSwitch direct-bridge fallback obeys strict IPC endpoint schema, rejects cloud-to-cloud, and never sends invalid transferRespond', async () => {
  const storeBundle = await getStoreBundleText();
  const harness = createReactHarness();
  const transferStarts = [];
  const transferResponds = [];

  const cloudTargets = [
    { kind: 'primary-cloud', connectionId: 'conn-1', targetKey: 'tk-cloud-1', spaceId: 'sp-1', generationId: 3, displayName: 'Wisle 云端', available: true, authenticated: true },
    { kind: 'other-cloud', connectionId: 'conn-2', targetKey: 'tk-other-2', spaceId: 'sp-2', generationId: 0, displayName: '自建云', available: true, authenticated: true },
  ];

  const remoteClient1 = {
    targetKey: 'tk-cloud-1',
    generationId: 3,
    targetRef: cloudTargets[0],
    async botsRpc() {
      return {
        ok: true,
        result: {
          bots: [{ id: 'bot-local-ok', name: '小鱼', chatSessionId: 'sess-new-1', homeSessionId: 'sess-new-1' }],
        },
      };
    },
  };

  const fakeWindow = {
    location: { origin: 'http://127.0.0.1:3123', protocol: 'http:', host: '127.0.0.1:3123' },
    localStorage: { getItem: () => null, setItem: () => {}, removeItem: () => {} },
    addEventListener: () => {},
    removeEventListener: () => {},
    setTimeout: () => 1,
    clearTimeout: () => {},
    shell: {
      cloudV2: {
        listTargets: async () => cloudTargets,
        transferStart: async (payload) => {
          transferStarts.push(payload);
          return { ok: true, state: 'COMMITTED', opId: 'op-direct-1', newSessionId: 'sess-new-1' };
        },
        transferRespond: async (payload) => {
          transferResponds.push(payload);
          return { ok: true };
        },
      },
    },
  };

  const ctx = {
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
    window: fakeWindow,
    __DSH_ENV_REGISTRY__: {
      get: (key) => (key === 'tk-cloud-1' ? remoteClient1 : null),
      list: () => [remoteClient1],
    },
    fetch: async () => new Response(JSON.stringify({ ok: true, result: { bots: [] } }), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    }),
  };
  ctx.globalThis = ctx;

  const storeMod = { exports: {} };
  vm.runInNewContext(
    `(function(require, module, exports) { ${storeBundle} })`,
    ctx,
  )((id) => (id === 'react' ? harness.React : {}), storeMod, storeMod.exports);

  const { botsStore } = storeMod.exports;
  const registeredSessions = [];
  botsStore.bindHost({
    ensureSessionRegistered: (sid, opts) => registeredSessions.push({ sid, opts }),
  });

  // 1. local -> primary-cloud (generationId: 3)
  botsStore.applyListPayload({
    bots: [
      { id: 'bot-local-ok', name: '小鱼', target: { kind: 'local', connectionId: 'local', targetKey: 'local', generationId: 0 } },
      { id: 'bot-cloud-src', name: '云鱼', activeHostKind: 'primary-cloud', spaceId: 'sp-1', target: { kind: 'primary-cloud', connectionId: 'conn-1', targetKey: 'tk-cloud-1', spaceId: 'sp-1', generationId: 3 } },
      { id: 'bot-local-gen0', name: '零代鱼', target: { kind: 'local', connectionId: 'local', targetKey: 'local' } },
    ],
  });

  const okRes = await botsStore.requestBotTargetSwitch('bot-local-ok', { kind: 'primary-cloud', spaceId: 'sp-1' });
  assert.equal(okRes.ok, true);
  assert.equal(transferStarts.length, 1);
  const allowedEndpointKeys = new Set(['connectionId', 'generationId', 'spaceId', 'modelSource', 'displayName']);
  for (const key of Object.keys(transferStarts[0].srcTarget)) {
    assert.ok(allowedEndpointKeys.has(key), `srcTarget must not contain disallowed key "${key}"`);
  }
  for (const key of Object.keys(transferStarts[0].dstTarget)) {
    assert.ok(allowedEndpointKeys.has(key), `dstTarget must not contain disallowed key "${key}"`);
  }
  assert.equal('targetKey' in transferStarts[0].srcTarget, false, 'srcTarget must omit targetKey');
  assert.equal('targetKey' in transferStarts[0].dstTarget, false, 'dstTarget must omit targetKey');
  assert.equal('generationId' in transferStarts[0].srcTarget, false, 'srcTarget must omit generationId when 0/unset');
  assert.equal(transferStarts[0].dstTarget.generationId, 3, 'dstTarget must keep positive generationId');
  assert.equal(transferResponds.length, 0, 'direct fallback must NEVER send invalid transferRespond({ opId, action: "ui_hydrated" })');
  assert.equal(registeredSessions.length, 1);

  // 2. local -> other-cloud with generationId: 0 -> must omit generationId: 0
  await botsStore.requestBotTargetSwitch('bot-local-gen0', { kind: 'other-cloud', connectionId: 'conn-2', spaceId: 'sp-2' });
  assert.equal(transferStarts.length, 2);
  assert.equal('generationId' in transferStarts[1].dstTarget, false, 'dstTarget must omit generationId: 0');
  assert.equal('targetKey' in transferStarts[1].dstTarget, false, 'dstTarget must omit targetKey');

  // 3. cloud -> cloud must be rejected without calling transferStart
  const c2c = await botsStore.requestBotTargetSwitch('bot-cloud-src', { kind: 'other-cloud', connectionId: 'conn-2', spaceId: 'sp-2' });
  assert.equal(c2c.ok, false);
  assert.equal(c2c.state, 'ABORTED');
  assert.equal(transferStarts.length, 2, 'cloud-to-cloud must be rejected before transferStart');

  botsStore.stop();
});

test('botsStore preserves lastRemoteSnapshots read-only across full transient disconnects when unregistered and evicts only on explicit logout or target removal', async () => {
  const storeBundle = await getStoreBundleText();
  const harness = createReactHarness();
  let registeredClients = [];
  let stateListener = null;

  const remoteClient = {
    targetKey: 'tk-cloud-1',
    generationId: 1,
    targetRef: {
      kind: 'primary-cloud',
      connectionId: 'conn-1',
      targetKey: 'tk-cloud-1',
      displayName: 'Wisle 云端',
      spaceId: 'sp-1',
      available: true,
      authenticated: true,
    },
    async botsRpc() {
      return {
        ok: true,
        result: {
          bots: [{ id: 'bot-cloud-1', name: '云端小鱼', dotState: 'idle', activeHostKind: 'primary-cloud', spaceId: 'sp-1' }],
        },
      };
    },
    botsEvents() {
      return { close() {} };
    },
  };
  registeredClients = [remoteClient];

  const fakeWindow = {
    location: { origin: 'http://127.0.0.1:3123', protocol: 'http:', host: '127.0.0.1:3123' },
    localStorage: { getItem: () => null, setItem: () => {}, removeItem: () => {} },
    addEventListener: () => {},
    removeEventListener: () => {},
    setTimeout: () => 1,
    clearTimeout: () => {},
    shell: {
      cloudV2: {
        getState: async () => ({
          stateSeq: 1,
          signedIn: true,
          connections: [{ connectionId: 'conn-1', kind: 'primary-cloud', targetKey: 'tk-cloud-1', available: true, authenticated: true, connectionState: 'Connected' }],
          targets: [{ kind: 'local', targetKey: 'local' }, { kind: 'primary-cloud', connectionId: 'conn-1', targetKey: 'tk-cloud-1', available: true, connectionState: 'Connected' }],
        }),
        onStateChanged: (fn) => {
          stateListener = fn;
          return () => { stateListener = null; };
        },
      },
    },
  };

  const ctx = {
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
    window: fakeWindow,
    __DSH_ENV_REGISTRY__: {
      get: (key) => registeredClients.find((c) => c.targetKey === key) ?? null,
      list: () => [...registeredClients],
    },
    fetch: async () => new Response(JSON.stringify({
      ok: true,
      result: {
        bots: [{ id: 'bot-local-1', name: '本机小鱼', dotState: 'idle', activeHostKind: 'local' }],
      },
    }), { status: 200, headers: { 'content-type': 'application/json' } }),
  };
  ctx.globalThis = ctx;

  const storeMod = { exports: {} };
  vm.runInNewContext(
    `(function(require, module, exports) { ${storeBundle} })`,
    ctx,
  )((id) => (id === 'react' ? harness.React : {}), storeMod, storeMod.exports);

  const { botsStore } = storeMod.exports;
  botsStore.start();
  await botsStore.refresh();
  assert.equal(botsStore.getState().bots.length, 2);

  // Full transient disconnect: cloud-v2 unregisters the client from __DSH_ENV_REGISTRY__
  // and pushes Reconnecting/Disconnected snapshot with the saved target still present.
  registeredClients = [];
  stateListener?.({
    stateSeq: 2,
    signedIn: false,
    connections: [{ connectionId: 'conn-1', kind: 'primary-cloud', targetKey: 'tk-cloud-1', available: false, authenticated: false, connectionState: 'Reconnecting' }],
    targets: [{ kind: 'local', targetKey: 'local' }, { kind: 'primary-cloud', connectionId: 'conn-1', targetKey: 'tk-cloud-1', available: false, connectionState: 'Reconnecting' }],
  });
  await botsStore.refresh();

  let state = botsStore.getState();
  assert.equal(state.bots.length, 2, 'cached remote bot must stay preserved read-only across full transient disconnect');
  assert.equal(state.remoteTargetHealth['tk-cloud-1']?.offline, true);
  const offlineBot = state.bots.find((b) => b.id === 'bot-cloud-1');
  assert.equal(offlineBot?.disconnected, true);
  assert.equal(offlineBot?.dotState, 'disconnected');

  // Explicit logout / target removal removes the target from targets & connections -> evicts cached snapshot
  stateListener?.({
    stateSeq: 3,
    trigger: 'auth:logout',
    signedIn: false,
    connections: [],
    targets: [{ kind: 'local', targetKey: 'local' }],
  });
  await botsStore.refresh();

  state = botsStore.getState();
  assert.equal(state.bots.length, 1, 'explicit logout must evict cached remote bots');
  assert.equal(state.bots[0].id, 'bot-local-1');
  assert.equal(state.remoteTargetHealth['tk-cloud-1'], undefined);

  botsStore.stop();
});
