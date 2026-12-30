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
const HOST_DISPLAY_ENTRY = path.join(__dirname, '..', 'components', 'bot-host-display.ts');

const require = createRequire(path.join(REPO_ROOT, 'package.json'));
const esbuild = require('esbuild');
const { computeTargetKey, deriveCloudEndpointId } = require(path.join(REPO_ROOT, 'src', 'shared', 'env-contract', 'target-ref.js'));

function realCloudTargetKey(connectionId, spaceId) {
  return computeTargetKey({
    connectionId,
    spaceId,
    endpointId: deriveCloudEndpointId(spaceId),
  });
}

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

let cachedHostDisplayBundleText = null;
async function getHostDisplayBundleText() {
  if (!cachedHostDisplayBundleText) {
    const built = await esbuild.build({
      entryPoints: [HOST_DISPLAY_ENTRY],
      bundle: true,
      format: 'cjs',
      platform: 'browser',
      target: ['chrome120', 'es2022'],
      write: false,
    });
    cachedHostDisplayBundleText = built.outputFiles[0].text;
  }
  return cachedHostDisplayBundleText;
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
  const cloudTargetKey = realCloudTargetKey('conn_primary', 'sp_team');
  const otherAccountKey = realCloudTargetKey('conn_other', 'sp_team');
  const rpcCalls = [];
  const sseCalls = [];
  const registryTargets = new Map([
    [
      cloudTargetKey,
      {
        targetKey: cloudTargetKey,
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
  bindBotTargetKey('bot-cloud-1', cloudTargetKey);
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
    { hosts: [{ hostKind: 'cloud-sandbox', targetKey: cloudTargetKey, spaceId: 'sp_team' }] },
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
  await assert.rejects(callBotRpc('bots.list', {}, { targetKey: cloudTargetKey, spaceId: 'elsewhere' }),
    { code: 'TARGET_MISMATCH' });
  const other = { ...registryTargets.get(cloudTargetKey), targetKey: otherAccountKey };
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

  const cloudTargetKey = realCloudTargetKey('conn-1', 'sp-1');
  const remoteClient = {
    targetKey: cloudTargetKey,
    generationId: 1,
    targetRef: {
      kind: 'primary-cloud',
      targetKey: cloudTargetKey,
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
      get: (key) => (key === cloudTargetKey ? remoteClient : null),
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
  assert.equal(state.remoteTargetHealth[cloudTargetKey]?.offline, false);
  const initialCloudBot = state.bots.find((b) => b.id === 'bot-cloud-1');
  assert.ok(initialCloudBot);
  assert.notEqual(initialCloudBot.disconnected, true);

  // 2. Transient remote outage preserves last-known remote bot in read-only offline state
  remoteShouldFail = true;
  await botsStore.refresh();
  state = botsStore.getState();
  assert.equal(state.bots.length, 2, 'remote bot must NOT silently vanish on transient bots.list failure');
  assert.equal(state.remoteTargetHealth[cloudTargetKey]?.offline, true);
  const offlineCloudBot = state.bots.find((b) => b.id === 'bot-cloud-1');
  assert.ok(offlineCloudBot);
  assert.equal(offlineCloudBot.disconnected, true);
  assert.equal(offlineCloudBot.dotState, 'disconnected');

  // 3. Recovery clears offline state on retry
  remoteShouldFail = false;
  await botsStore.refresh();
  state = botsStore.getState();
  assert.equal(state.remoteTargetHealth[cloudTargetKey]?.offline, false);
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
          { kind: 'primary-cloud', connectionId: 'conn-1', targetKey: realCloudTargetKey('conn-1', 'sp-1'), spaceId: 'sp-1', available: true, authenticated: true },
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

  const cloudTargetKey = realCloudTargetKey('conn-1', 'sp-1');
  const otherTargetKey = realCloudTargetKey('conn-2', 'sp-2');
  const cloudTargets = [
    { kind: 'primary-cloud', connectionId: 'conn-1', targetKey: cloudTargetKey, spaceId: 'sp-1', generationId: 3, displayName: 'Wisle 云端', available: true, authenticated: true },
    { kind: 'other-cloud', connectionId: 'conn-2', targetKey: otherTargetKey, spaceId: 'sp-2', generationId: 0, displayName: '自建云', available: true, authenticated: true },
  ];

  const remoteClient1 = {
    targetKey: cloudTargetKey,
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
      get: (key) => (key === cloudTargetKey ? remoteClient1 : null),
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
      { id: 'bot-cloud-src', name: '云鱼', activeHostKind: 'primary-cloud', spaceId: 'sp-1', target: { kind: 'primary-cloud', connectionId: 'conn-1', targetKey: cloudTargetKey, spaceId: 'sp-1', generationId: 3 } },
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

  const cloudTargetKey = realCloudTargetKey('conn-1', 'sp-1');
  const remoteClient = {
    targetKey: cloudTargetKey,
    generationId: 1,
    targetRef: {
      kind: 'primary-cloud',
      connectionId: 'conn-1',
      targetKey: cloudTargetKey,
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
          connections: [{ connectionId: 'conn-1', kind: 'primary-cloud', targetKey: cloudTargetKey, available: true, authenticated: true, connectionState: 'Connected' }],
          targets: [{ kind: 'local', targetKey: 'local' }, { kind: 'primary-cloud', connectionId: 'conn-1', targetKey: cloudTargetKey, available: true, connectionState: 'Connected' }],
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
    connections: [{ connectionId: 'conn-1', kind: 'primary-cloud', targetKey: cloudTargetKey, available: false, authenticated: false, connectionState: 'Reconnecting' }],
    targets: [{ kind: 'local', targetKey: 'local' }, { kind: 'primary-cloud', connectionId: 'conn-1', targetKey: cloudTargetKey, available: false, connectionState: 'Reconnecting' }],
  });
  await botsStore.refresh();

  let state = botsStore.getState();
  assert.equal(state.bots.length, 2, 'cached remote bot must stay preserved read-only across full transient disconnect');
  assert.equal(state.remoteTargetHealth[cloudTargetKey]?.offline, true);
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
  assert.equal(state.remoteTargetHealth[cloudTargetKey], undefined);

  botsStore.stop();
});

test('bot-host-display never fabricates synthetic targetKey, keeps botHostScopeOf intact, and separates provenanceKind', async () => {
  const hostBundle = await getHostDisplayBundleText();
  const mod = { exports: {} };
  vm.runInNewContext(`(function(require, module, exports) { ${hostBundle} })`, { console })(() => ({}), mod, mod.exports);
  const { resolveBotTargetRef, botHostScopeOf, provenanceKindOf } = mod.exports;

  const realKey = realCloudTargetKey('conn-1', 'sp-alpha');
  const cloudNoTarget = { id: 'c1', activeHostKind: 'primary-cloud', spaceId: 'sp-alpha' };
  const refNoTarget = resolveBotTargetRef(cloudNoTarget);
  assert.equal(refNoTarget.kind, 'primary-cloud');
  assert.equal(refNoTarget.provenanceKind, 'primary-cloud');
  assert.equal(refNoTarget.targetKey, null, 'must never fabricate primary-cloud:<spaceId>');
  assert.equal(botHostScopeOf(cloudNoTarget), 'primary-cloud:sp-alpha', 'display/fold scope key stays intact');

  const cloudFakeTarget = { id: 'c2', activeHostKind: 'primary-cloud', spaceId: 'sp-alpha', target: { kind: 'primary-cloud', targetKey: 'primary-cloud:sp-alpha' } };
  assert.equal(resolveBotTargetRef(cloudFakeTarget).targetKey, null, 'synthetic non-SHA-256 targetKey must be rejected as null');

  const peerViaHub = {
    id: 'p1',
    shareSource: 'live-peer',
    originMachineId: 'mach-mac',
    spaceId: 'sp-hub',
    target: { kind: 'primary-cloud', targetKey: realKey, spaceId: 'sp-hub' },
  };
  const peerRef = resolveBotTargetRef(peerViaHub);
  assert.equal(peerRef.kind, 'peer-device');
  assert.equal(peerRef.provenanceKind, 'peer-device');
  assert.equal(peerRef.targetKey, realKey, 'relayed peer-device preserves real hub transport targetKey');
  assert.equal(provenanceKindOf(peerViaHub), 'peer-device');
  assert.equal(botHostScopeOf(peerViaHub), realKey);

  const localRef = resolveBotTargetRef({ id: 'l1', activeHostKind: 'local' });
  assert.equal(localRef.targetKey, 'local');
  assert.equal(localRef.provenanceKind, 'local');
});

test('rpc.ts enforces 3-state bindings, exact Chinese error messages, peer-device relay via primary-cloud, explicit options, and passive sleep guard', async () => {
  const rpcBundle = await getRpcBundleText();
  const hubKey = realCloudTargetKey('conn-hub', 'sp-hub');
  const localFetches = [];
  const remoteCalls = [];
  let sseOpens = 0;
  const registryMap = new Map();

  const makeClient = (key, overrides = {}) => ({
    targetKey: key,
    generationId: 1,
    targetRef: {
      kind: 'primary-cloud',
      targetKey: key,
      spaceId: 'sp-hub',
      available: true,
      authenticated: true,
      ...(overrides.targetRef ?? {}),
    },
    ...(overrides.authState ? { authState: overrides.authState } : {}),
    ...(overrides.runtimeState ? { runtimeState: overrides.runtimeState } : {}),
    ...(overrides.linkState ? { linkState: overrides.linkState } : {}),
    ...(overrides.accessGates ? { accessGates: overrides.accessGates } : {}),
    async botsRpc(method, params) {
      remoteCalls.push({ key, method, params });
      return { ok: true, result: { ok: true, key, method, params, projects: [], workers: [] } };
    },
    botsEvents(opts) {
      sseOpens += 1;
      const done = Promise.resolve();
      opts?.onOpen?.();
      return { close() {}, done };
    },
  });

  const activeHub = makeClient(hubKey);
  registryMap.set(hubKey, activeHub);

  const ctx = {
    console,
    setTimeout: (fn) => {
      ctx.__timers.push(fn);
      return ctx.__timers.length;
    },
    clearTimeout: () => {},
    __timers: [],
    URL,
    URLSearchParams,
    AbortController,
    Response,
    window: { location: { origin: 'http://127.0.0.1:3123', protocol: 'http:', host: '127.0.0.1:3123' } },
    fetch: async (_url, init) => {
      localFetches.push(JSON.parse(String(init?.body ?? '{}')));
      return new Response(JSON.stringify({ ok: true, result: { projects: [], workers: [] } }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    },
    __DSH_ENV_REGISTRY__: {
      get: (k) => registryMap.get(k) ?? null,
      list: () => [...registryMap.values()],
    },
  };
  ctx.globalThis = ctx;
  const rpcMod = { exports: {} };
  vm.runInNewContext(`(function(require, module, exports) { ${rpcBundle} })`, ctx)(() => ({}), rpcMod, rpcMod.exports);

  const {
    bindBotTargetBinding,
    bindBotTargetKey,
    callBotRpc,
    clearBotTargetKeys,
    registeredActiveBotTargets,
    registeredBotTargets,
    subscribeBotEvents,
    listBotProjects,
    listBotWorkerAgents,
    approveGroupPlan,
    setConnectorChannelRoute,
    setConnectorChannelTaskEnabled,
    sweepQuietBotChats,
  } = rpcMod.exports;

  // Unresolved bindings must throw TARGET_UNRESOLVED with ZERO local fetch
  bindBotTargetBinding('bot-unresolved', 'unresolved');
  bindBotTargetKey('bot-empty-key', '');
  await assert.rejects(callBotRpc('bots.get', { botId: 'bot-unresolved' }), {
    code: 'TARGET_UNRESOLVED',
    message: '暂未定位到该队友所在环境，请稍候或刷新',
  });
  await assert.rejects(callBotRpc('bots.get', { botId: 'bot-empty-key' }), { code: 'TARGET_UNRESOLVED' });
  assert.equal(localFetches.length, 0, 'unresolved bots must NEVER fall back to local fetch');

  // Relayed peer-device matches primary-cloud hub transport client; other-cloud rejects
  const relayed = await callBotRpc('bots.get', { botId: 'peer-1' }, { hostKind: 'peer-device', targetKey: hubKey, spaceId: 'sp-hub' });
  assert.equal(relayed.key, hubKey);
  await assert.rejects(
    callBotRpc('bots.get', { botId: 'other-1' }, { hostKind: 'other-cloud', targetKey: hubKey, spaceId: 'sp-hub' }),
    { code: 'TARGET_MISMATCH', message: '队友与当前环境不匹配，请刷新后重试' },
  );

  // Explicit options forwarded on all 6 helper RPC wrappers
  await listBotProjects('cloud-b1', { targetKey: hubKey, hostKind: 'primary-cloud' });
  await listBotWorkerAgents('cloud-b1', { targetKey: hubKey, hostKind: 'primary-cloud' });
  await approveGroupPlan('grp-1', 'msg-1', 'thr-1', { targetKey: hubKey, hostKind: 'primary-cloud' });
  await setConnectorChannelRoute({ channel: 'telegram', botId: 'cloud-b1' }, { targetKey: hubKey, hostKind: 'primary-cloud' });
  await setConnectorChannelTaskEnabled({ channel: 'telegram', enabled: true }, { targetKey: hubKey, hostKind: 'primary-cloud' });
  await sweepQuietBotChats(['sess-1'], { targetKey: hubKey, hostKind: 'primary-cloud' });
  assert.deepEqual(
    remoteCalls.slice(-6).map((c) => c.method),
    ['bots.projects.list', 'bots.workerAgents', 'bots.groups.approvePlan', 'bots.connectors.setRoute', 'bots.connectors.setTaskEnabled', 'bots.chats.sweepQuiet'],
  );
  assert.equal(localFetches.length, 0);

  // Target state error codes & messages + passive SSE/polling suppression
  registryMap.set(hubKey, makeClient(hubKey, { authState: 'authenticated', runtimeState: 'sleeping', linkState: 'online' }));
  assert.equal(registeredBotTargets().length, 1);
  assert.equal(registeredActiveBotTargets().length, 0);
  await assert.rejects(callBotRpc('bots.list', {}, { targetKey: hubKey }), {
    code: 'TARGET_SLEEPING',
    message: '云端空间休眠中，正在等待唤醒',
  });
  const unsubPassive = subscribeBotEvents({ onChanged: () => {}, onError: () => { throw new Error('must not error when sleeping'); } }, {
    hosts: [{ hostKind: 'primary-cloud', targetKey: hubKey, spaceId: 'sp-hub' }],
    intent: 'passive',
  });
  assert.equal(sseOpens, 0, 'passive SSE must not connect to sleeping target');
  assert.equal(ctx.__timers.length, 0, 'passive SSE must not schedule retry storm');
  unsubPassive();

  registryMap.set(hubKey, makeClient(hubKey, { authState: 'authenticated', runtimeState: 'warming', linkState: 'online' }));
  await assert.rejects(callBotRpc('bots.list', {}, { targetKey: hubKey }), {
    code: 'TARGET_WARMING',
    message: '云端空间启动中，请稍候',
  });

  registryMap.set(hubKey, makeClient(hubKey, { authState: 'auth_expired', runtimeState: 'unknown', linkState: 'online' }));
  await assert.rejects(callBotRpc('bots.list', {}, { targetKey: hubKey }), {
    code: 'TARGET_AUTH_EXPIRED',
    message: '云端登录已过期，请重新登录',
  });

  registryMap.set(hubKey, makeClient(hubKey, { authState: 'authenticated', runtimeState: 'active', linkState: 'reconnecting' }));
  assert.equal(registeredActiveBotTargets().length, 0);
  await assert.rejects(callBotRpc('bots.list', {}, { targetKey: hubKey }), {
    code: 'TARGET_UNAVAILABLE',
    message: '队友所在环境暂不可用，请检查连接后重试',
  });

  // SSE scope preserves targetKey on onChanged
  registryMap.set(hubKey, makeClient(hubKey, { authState: 'authenticated', runtimeState: 'active', linkState: 'online' }));
  let capturedScope = null;
  let capturedOnEvent = null;
  registryMap.get(hubKey).botsEvents = (opts) => {
    capturedOnEvent = opts.onEvent;
    return { close() {} };
  };
  const unsubActive = subscribeBotEvents({ onChanged: (s) => { capturedScope = s; } }, {
    hosts: [{ hostKind: 'primary-cloud', targetKey: hubKey, spaceId: 'sp-hub' }],
    intent: 'passive',
  });
  capturedOnEvent({ event: 'bots:changed', data: JSON.stringify({ botIds: ['b1'], kinds: ['items'], needsYou: { counts: { b1: 2 }, at: 1 } }) });
  assert.equal(capturedScope.targetKey, hubKey);
  unsubActive();
  clearBotTargetKeys();
});

test('tombstone + epoch barrier suppresses stale active caches, hides single-source tombstones, and filters self-echo', async () => {
  const { botsStore, mergeHostBotLists, projectBotSnapshots } = await createStoreTestEnv();
  const cloudKey = realCloudTargetKey('conn-1', 'sp-1');

  // Higher-epoch retired tombstone suppresses stale lower-epoch active cache
  const mergedCase1 = mergeHostBotLists([
    {
      hostKind: 'local',
      payload: {
        bots: [{ id: 'b-moved', name: 'Moved', activeHostKind: 'local', placementEpoch: 2, retired: true, hostState: 'retired' }],
        chatsByBot: { 'b-moved': { botId: 'b-moved', chats: [{ chatId: 'c1', sessionId: 's1', origin: 'home' }] } },
        needsYou: { counts: { 'b-moved': 3 }, at: 10 },
      },
    },
    {
      hostKind: 'primary-cloud',
      target: { kind: 'primary-cloud', targetKey: cloudKey, spaceId: 'sp-1' },
      payload: {
        bots: [{ id: 'b-moved', name: 'Moved', activeHostKind: 'primary-cloud', spaceId: 'sp-1', placementEpoch: 1, hostState: 'active' }],
        chatsByBot: { 'b-moved': { botId: 'b-moved', chats: [{ chatId: 'c1', sessionId: 's1', origin: 'home' }] } },
        needsYou: { counts: { 'b-moved': 5 }, at: 11 },
      },
    },
  ]);
  assert.equal(mergedCase1.bots.length, 0, 'higher-epoch tombstone must suppress stale active cache');
  assert.equal(mergedCase1.chatsByBot['b-moved'], undefined);
  assert.equal(mergedCase1.needsYou.counts['b-moved'], undefined);

  // Single-source retired tombstone hidden across projectBotSnapshots, applyListPayload, and applyReconcileSummary
  assert.equal(projectBotSnapshots([{ id: 'b-only-dead', name: 'Dead', placementEpoch: 3, retired: true }]).length, 0);
  botsStore.applyListPayload({
    bots: [
      { id: 'b-alive', name: 'Alive', placementEpoch: 1, chatSessionId: 'sess-alive' },
      { id: 'b-only-dead', name: 'Dead', placementEpoch: 3, retired: true, chatSessionId: 'sess-dead' },
    ],
    chatsByBot: {
      'b-alive': { botId: 'b-alive', chats: [] },
      'b-only-dead': { botId: 'b-only-dead', chats: [{ chatId: 'cd', sessionId: 'sess-dead', origin: 'home' }] },
    },
    needsYou: { counts: { 'b-alive': 1, 'b-only-dead': 4 }, at: 1 },
  });
  assert.deepEqual([...botsStore.getState().bots.map((b) => b.id)], ['b-alive']);
  assert.equal(botsStore.getState().chatsByBot['b-only-dead'], undefined);
  assert.equal(botsStore.getState().needsYou['b-only-dead'], undefined);
  assert.equal(botsStore.getBotBySessionId('sess-dead'), null);

  botsStore.applyReconcileSummary({ botId: 'b-alive', hostState: 'retired', retired: true, placementEpoch: 2 });
  assert.equal(botsStore.getState().bots.length, 0);

  // Self-echo filtering strictly for shareSource === 'live-peer' && originMachineId === selfMachineId
  const selfFiltered = mergeHostBotLists([
    {
      hostKind: 'primary-cloud',
      target: { kind: 'primary-cloud', targetKey: cloudKey, spaceId: 'sp-1' },
      payload: {
        bots: [
          { id: 'echo', name: 'Echo', shareSource: 'live-peer', originMachineId: 'self-m1' },
          { id: 'other-peer', name: 'Peer', shareSource: 'live-peer', originMachineId: 'other-m2' },
          { id: 'cloud-same-machine', name: 'Cloud', originMachineId: 'self-m1', activeHostKind: 'primary-cloud' },
        ],
        groups: [{ id: 'g-cloud', name: 'Cloud Group', members: [] }],
      },
    },
  ], { selfMachineId: 'self-m1' });
  assert.deepEqual([...selfFiltered.bots.map((b) => b.id)], ['other-peer', 'cloud-same-machine']);
  assert.equal(selfFiltered.groups[0].targetKey, cloudKey, 'mergeHostBotLists must persist real targetKey on BotGroupRecord');
});

test('botsStore handles late registry subscribe, same-gen client replacement SSE, onReady refresh, scoped needsYou, and auth_expired eviction', async () => {
  const storeBundle = await getStoreBundleText();
  const harness = createReactHarness();
  const cloudKey = realCloudTargetKey('conn-a', 'sp-a');
  const registryListeners = new Set();
  const sseLog = [];
  const remoteListCalls = [];
  let stateListener = null;

  const queuedTimers = [];
  const fakeWindow = {
    location: { origin: 'http://127.0.0.1:3123', protocol: 'http:', host: '127.0.0.1:3123' },
    localStorage: { getItem: () => null, setItem: () => {}, removeItem: () => {} },
    addEventListener: () => {},
    removeEventListener: () => {},
    setTimeout: (fn) => {
      queuedTimers.push(fn);
      return queuedTimers.length;
    },
    clearTimeout: () => {},
    shell: {
      cloudV2: {
        getState: async () => ({
          stateSeq: 1,
          signedIn: true,
          connections: [{ connectionId: 'conn-a', kind: 'primary-cloud', targetKey: cloudKey, authState: 'authenticated', runtimeState: 'active', linkState: 'online' }],
          targets: [
            { kind: 'local', targetKey: 'local' },
            { kind: 'primary-cloud', connectionId: 'conn-a', targetKey: cloudKey, spaceId: 'sp-a', authState: 'authenticated', runtimeState: 'active', linkState: 'online' },
          ],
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
    fetch: async () => new Response(JSON.stringify({
      ok: true,
      result: { bots: [{ id: 'bot-local', name: 'Local', activeHostKind: 'local' }], needsYou: { counts: { 'bot-local': 1 }, at: 1 } },
    }), { status: 200, headers: { 'content-type': 'application/json' } }),
  };
  ctx.globalThis = ctx;

  const storeMod = { exports: {} };
  vm.runInNewContext(`(function(require, module, exports) { ${storeBundle} })`, ctx)(
    (id) => (id === 'react' ? harness.React : {}),
    storeMod,
    storeMod.exports,
  );
  const { botsStore } = storeMod.exports;

  // Start BEFORE __DSH_ENV_REGISTRY__ is installed (late install case)
  botsStore.start();
  await botsStore.refresh();

  let currentClient = null;
  const makeRemoteClient = (label) => {
    const c = {
      targetKey: cloudKey,
      generationId: 1,
      authState: 'authenticated',
      runtimeState: 'active',
      linkState: 'online',
      targetRef: { kind: 'primary-cloud', connectionId: 'conn-a', targetKey: cloudKey, spaceId: 'sp-a', available: true, authenticated: true },
      async botsRpc(method) {
        if (method === 'bots.list') remoteListCalls.push(label);
        return {
          ok: true,
          result: {
            bots: [{ id: 'bot-cloud', name: 'Cloud', activeHostKind: 'primary-cloud', spaceId: 'sp-a' }],
            needsYou: { counts: { 'bot-cloud': 3 }, at: 2 },
          },
        };
      },
      botsEvents(opts) {
        const entry = { label, opts, closed: false };
        sseLog.push(entry);
        return { close() { entry.closed = true; } };
      },
    };
    return c;
  };
  const notifyRegistry = () => { for (const fn of [...registryListeners]) fn(); };
  ctx.__DSH_ENV_REGISTRY__ = {
    get: (k) => (k === cloudKey ? currentClient : null),
    list: () => (currentClient ? [currentClient] : []),
    subscribe: (fn) => {
      registryListeners.add(fn);
      return () => registryListeners.delete(fn);
    },
  };

  // Late install detected via refresh/applyCloudV2State, then registry notifications drive SSE
  await botsStore.refresh();
  assert.equal(registryListeners.size, 1, 'must subscribe to late-installed registry');
  currentClient = makeRemoteClient('c1');
  notifyRegistry();
  assert.equal(sseLog.length, 1);
  assert.equal(sseLog[0].label, 'c1');

  // Same-generation client replacement MUST replace SSE stream by object identity
  currentClient = makeRemoteClient('c2');
  notifyRegistry();
  assert.equal(sseLog[0].closed, true, 'old client SSE must close on same-gen replacement');
  assert.equal(sseLog.length, 2);
  assert.equal(sseLog[1].label, 'c2');

  // onReady triggers reconciliation refresh (flush any prior pending refresh timer first)
  while (queuedTimers.length > 0) queuedTimers.shift()();
  await new Promise((r) => setTimeout(r, 10));
  const callsBeforeReady = remoteListCalls.length;
  sseLog[1].opts.onOpen();
  assert.ok(queuedTimers.length > 0, 'SSE onReady must schedule reconciliation refresh');
  while (queuedTimers.length > 0) queuedTimers.shift()();
  await new Promise((r) => setTimeout(r, 15));
  assert.ok(remoteListCalls.length > callsBeforeReady, 'SSE onReady must reconcile stale snapshots');

  // Scoped needsYou: cloud SSE must NOT clobber local bot count
  botsStore.handleSseChange({
    hostKind: 'primary-cloud',
    targetKey: cloudKey,
    kinds: ['items'],
    needsYou: { counts: { 'bot-cloud': 9 }, at: 10 },
  });
  assert.equal(botsStore.getState().needsYou['bot-cloud'], 9);
  assert.equal(botsStore.getState().needsYou['bot-local'], 1, 'cloud SSE must not clobber local needsYou count');

  // auth_expired keeping row in snapshot.targets MUST immediately evict cached remote snapshot
  currentClient = null;
  stateListener?.({
    stateSeq: 2,
    signedIn: true,
    connections: [{ connectionId: 'conn-a', kind: 'primary-cloud', targetKey: cloudKey, authState: 'auth_expired', runtimeState: 'unknown', linkState: 'online' }],
    targets: [
      { kind: 'local', targetKey: 'local' },
      { kind: 'primary-cloud', connectionId: 'conn-a', targetKey: cloudKey, spaceId: 'sp-a', authState: 'auth_expired', runtimeState: 'unknown', linkState: 'online' },
    ],
  });
  await new Promise((r) => setTimeout(r, 15));
  assert.equal(botsStore.getState().bots.some((b) => b.id === 'bot-cloud'), false, 'auth_expired must evict cached remote bots even while row stays in targets');

  botsStore.stop();
  assert.equal(registryListeners.size, 0, 'stop() must unsubscribe from registry');
});

test('sleeping cloud bot uses zero-wake polling, calm UX state, single-flight click-to-wake, isolated reorder, publishDestination guard, and mixed-env group rejection', async () => {
  const storeBundle = await getStoreBundleText();
  const harness = createReactHarness();
  const cloudKey = realCloudTargetKey('conn-sleep', 'sp-sleep');
  let targetRuntime = 'active';
  let ensureReadyCalls = 0;
  let remoteListCalls = 0;
  const localRpcMethods = [];
  const openedSessions = [];
  const registeredSessions = [];
  const hydrateCalls = [];
  let sseOpens = 0;
  let wakeResolver = null;

  const client = {
    targetKey: cloudKey,
    generationId: 2,
    get authState() { return 'authenticated'; },
    get runtimeState() { return targetRuntime; },
    get linkState() { return 'online'; },
    targetRef: { kind: 'primary-cloud', connectionId: 'conn-sleep', targetKey: cloudKey, spaceId: 'sp-sleep', available: true, authenticated: true },
    async botsRpc(method, params) {
      if (method === 'bots.list') {
        remoteListCalls += 1;
        return {
          ok: true,
          result: {
            bots: [
              { id: 'bot-sleep', name: '云端大肥鱼', activeHostKind: 'primary-cloud', spaceId: 'sp-sleep', chatSessionId: `${cloudKey}:native-home` },
              { id: 'bot-peer-incomplete', name: 'PeerFish', shareSource: 'live-peer', originMachineId: 'mach-2', spaceId: 'sp-sleep' },
            ],
            groups: [{ id: 'grp-cloud', name: '云端群', members: [{ botId: 'bot-sleep' }] }],
          },
        };
      }
      if (method === 'bots.get') {
        hydrateCalls.push(params.botId);
        return {
          ok: true,
          result: {
            bot: {
              id: params.botId,
              avatar: 'upload:v1',
              target: { kind: 'local', targetKey: 'local' },
              hostId: 'evil-host',
              activeHostId: 'evil-active',
              placement: { leaseEpoch: 999 },
            },
          },
        };
      }
      if (method === 'bots.chat.open') {
        return { ok: true, result: { sessionId: `${cloudKey}:native-live` } };
      }
      return { ok: true, result: { ok: true } };
    },
    botsEvents() {
      sseOpens += 1;
      return { close() {} };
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
        ensureReady: (req) => {
          ensureReadyCalls += 1;
          assert.equal(req.wake, true);
          return new Promise((resolve) => {
            wakeResolver = () => {
              targetRuntime = 'active';
              resolve({ ok: true });
            };
          });
        },
        listTargets: async () => [{ kind: 'primary-cloud', connectionId: 'conn-sleep', targetKey: cloudKey, spaceId: 'sp-sleep', generationId: 2, available: true, authenticated: true }],
        transferStart: async () => ({
          ok: true,
          state: 'COMMITTED',
          opId: 'op-v2',
          entry: { targetClientSessionKey: `${cloudKey}:native-home` },
          newSessionId: 'stale-legacy-id',
        }),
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
      get: (k) => (k === cloudKey ? client : null),
      list: () => [client],
      resolveSessionTarget: (sid) => (typeof sid === 'string' && sid.startsWith(`${cloudKey}:`) ? cloudKey : null),
    },
    fetch: async (_url, init) => {
      const body = JSON.parse(String(init?.body ?? '{}'));
      localRpcMethods.push(body.method);
      if (body.method === 'bots.list') {
        return new Response(JSON.stringify({
          ok: true,
          result: { bots: [{ id: 'bot-local', name: 'Local', activeHostKind: 'local', sidebarOrder: 0 }] },
        }), { status: 200, headers: { 'content-type': 'application/json' } });
      }
      return new Response(JSON.stringify({ ok: true, result: { ok: true } }), { status: 200, headers: { 'content-type': 'application/json' } });
    },
  };
  ctx.globalThis = ctx;

  const storeMod = { exports: {} };
  vm.runInNewContext(`(function(require, module, exports) { ${storeBundle} })`, ctx)(
    (id) => (id === 'react' ? harness.React : {}),
    storeMod,
    storeMod.exports,
  );
  const { botsStore, botTargetUxState } = storeMod.exports;
  botsStore.bindHost({
    openSession: (sid, opts) => openedSessions.push({ sid, opts }),
    ensureSessionRegistered: (sid, opts) => registeredSessions.push({ sid, opts }),
  });

  // Initial active load caches bot-sleep and hydrates bot-peer-incomplete safely
  botsStore.start();
  await botsStore.refresh();
  await new Promise((r) => setTimeout(r, 10));
  const peerAfterHydrate = botsStore.getState().bots.find((b) => b.id === 'bot-peer-incomplete');
  assert.equal(peerAfterHydrate.avatar, 'upload:v1');
  assert.equal(peerAfterHydrate.target.targetKey, cloudKey, 'hydratePeerBotDetails must strip remote target');
  assert.equal(peerAfterHydrate.hostId, undefined, 'hydratePeerBotDetails must strip hostId');
  assert.equal(peerAfterHydrate.activeHostId, undefined, 'hydratePeerBotDetails must strip activeHostId');
  assert.equal(peerAfterHydrate.placement, undefined, 'hydratePeerBotDetails must strip placement');

  // Sleep transition: zero background bots.list, zero hydration, calm UX state, disconnected === false
  targetRuntime = 'sleeping';
  const listCallsBeforeSleep = remoteListCalls;
  const hydrateBeforeSleep = hydrateCalls.length;
  const sseBeforeSleep = sseOpens;
  await botsStore.refresh();
  const sleepingBot = botsStore.getState().bots.find((b) => b.id === 'bot-sleep');
  assert.ok(sleepingBot);
  assert.equal(sleepingBot.disconnected, false);
  assert.equal(botsStore.getState().remoteTargetHealth[cloudKey]?.offline, false);
  assert.deepEqual({ ...botTargetUxState(sleepingBot) }, { kind: 'sleeping', label: '休眠中', tone: 'neutral', quiet: true });
  assert.equal(remoteListCalls, listCallsBeforeSleep, 'sleeping target must not receive background bots.list');
  assert.equal(hydrateCalls.length, hydrateBeforeSleep, 'sleeping target must not trigger peer hydration');
  assert.equal(sseOpens, sseBeforeSleep);

  // Isolated reorderBots skips sleeping remote bot and succeeds for local bot
  localRpcMethods.length = 0;
  await botsStore.reorderBots(['bot-sleep', 'bot-local']);
  assert.deepEqual([...localRpcMethods], ['bots.update']);
  assert.equal(botsStore.getState().toasts.length, 0);

  // Group routing: mixed local + cloud rejected; cloud group returns real targetKey
  assert.throws(
    () => botsStore.resolveGroupRpcOptions(null, ['bot-local', 'bot-sleep']),
    { code: 'TARGET_MISMATCH' },
  );
  assert.equal(botsStore.resolveGroupRpcOptions('grp-cloud').targetKey, cloudKey);

  // Concurrent double-click openBotHome on sleeping bot -> single-flight wake, live session opened, 0 local fetch, 0 error toasts
  localRpcMethods.length = 0;
  const open1 = botsStore.openBotHome('bot-sleep');
  const open2 = botsStore.openBotHome('bot-sleep');
  assert.equal(ensureReadyCalls, 1, 'concurrent openBotHome must coalesce into single wake');
  assert.equal(openedSessions.length, 0, 'must not open stale session before wake completes');
  wakeResolver();
  await Promise.all([open1, open2]);
  const nonListLocalCalls = localRpcMethods.filter((m) => m !== 'bots.list');
  assert.equal(nonListLocalCalls.length, 0, 'sleeping click-to-wake must make 0 local bot RPCs');
  assert.equal(botsStore.getState().toasts.length, 0, 'sleeping click-to-wake must show 0 error toasts');
  assert.equal(openedSessions.at(-1)?.sid, `${cloudKey}:native-live`);

  // publishDestination rejects retired tombstone and mismatched generationId; transferStart prefers entry.targetClientSessionKey
  const publishedWrongGen = await botsStore.publishDestination('bot-sleep', `${cloudKey}:native-home`, { kind: 'primary-cloud', targetKey: cloudKey, spaceId: 'sp-sleep', generationId: 99 });
  assert.equal(publishedWrongGen, false);
  const switchRes = await botsStore.requestBotTargetSwitch('bot-local', { kind: 'primary-cloud', spaceId: 'sp-sleep' });
  assert.equal(switchRes.ok, true);

  // Unresolved bot openBotHome/openBotChat never call host.openSession or local fetch
  localRpcMethods.length = 0;
  openedSessions.length = 0;
  botsStore.applyListPayload({
    bots: [{ id: 'bot-lost', name: 'Lost', activeHostKind: 'primary-cloud', spaceId: 'sp-lost', chatSessionId: 'stale-sid' }],
  });
  await botsStore.openBotHome('bot-lost');
  await botsStore.openBotChat('bot-lost', 'stale-sid');
  assert.equal(openedSessions.length, 0, 'unresolved bot must never open session in local Harness');
  const unresolvedNonList = localRpcMethods.filter((m) => m !== 'bots.list');
  assert.equal(unresolvedNonList.length, 0, 'unresolved bot must never hit local /dsh-bots/rpc');

  botsStore.stop();
});

test('Phase 3 review fixes: openBotChat strict binding, selfMachineId echo filter, registry-first auth_expired eviction, publishDestination fail-closed, refreshModels isolation, and stale abort toast suppression', async () => {
  const storeBundle = await getStoreBundleText();
  const harness = createReactHarness();
  const cloudKey = realCloudTargetKey('conn-rev', 'sp-rev');
  let authState = 'authenticated';
  let runtimeState = 'active';
  let currentClient = null;
  let listHook = null;
  const openedSessions = [];
  const registeredSessions = [];
  const sessionOwners = new Map();
  let stateListener = null;

  const makeClient = (label, gen) => ({
    targetKey: cloudKey,
    generationId: gen,
    get authState() { return authState; },
    get runtimeState() { return runtimeState; },
    get linkState() { return 'online'; },
    targetRef: { kind: 'primary-cloud', connectionId: 'conn-rev', targetKey: cloudKey, spaceId: 'sp-rev', available: true, authenticated: true },
    async botsRpc(method) {
      if (method === 'bots.list') {
        if (listHook) listHook();
        return {
          ok: true,
          result: {
            bots: [
              { id: 'bot-r1', name: 'Remote1', activeHostKind: 'primary-cloud', spaceId: 'sp-rev', chatSessionId: `${cloudKey}:home` },
              { id: 'bot-echo', name: 'SelfEcho', shareSource: 'live-peer', originMachineId: 'mach-self', spaceId: 'sp-rev' },
              { id: 'bot-other', name: 'OtherPeer', shareSource: 'live-peer', originMachineId: 'mach-other', spaceId: 'sp-rev' },
            ],
            chatsByBot: {
              'bot-r1': { botId: 'bot-r1', chats: [{ chatId: 'c1', sessionId: `${cloudKey}:home`, origin: 'home' }] },
            },
          },
        };
      }
      if (method === 'bots.chat.tree') {
        return { ok: true, result: { botId: 'bot-r1', chats: [{ chatId: 'c1', sessionId: `${cloudKey}:home`, origin: 'home' }] } };
      }
      if (method === 'bots.agentChoices') {
        return { ok: true, result: { models: [{ id: 'cloud/model-x', label: 'Cloud Model X' }] } };
      }
      return { ok: true, result: { ok: true } };
    },
    botsEvents() { return { close() {} }; },
  });

  currentClient = makeClient('c1', 5);
  sessionOwners.set(`${cloudKey}:home`, cloudKey);

  let wakeReject = null;
  let ensureReadyCount = 0;
  let wakeResolveOk = false;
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
          localNodeId: null,
          selfMachineId: 'mach-self',
          connections: [{ connectionId: 'conn-rev', kind: 'primary-cloud', targetKey: cloudKey, authState: 'authenticated', runtimeState: 'active', linkState: 'online' }],
          targets: [
            { kind: 'local', targetKey: 'local', nodeId: 'local' },
            { kind: 'primary-cloud', connectionId: 'conn-rev', targetKey: cloudKey, spaceId: 'sp-rev', authState: 'authenticated', runtimeState: 'active', linkState: 'online' },
          ],
        }),
        onStateChanged: (fn) => {
          stateListener = fn;
          return () => { stateListener = null; };
        },
        ensureReady: () => {
          ensureReadyCount += 1;
          return new Promise((resolve) => {
            if (wakeResolveOk) {
              runtimeState = 'active';
              resolve({ ok: true });
            } else {
              wakeReject = () => resolve({ ok: false });
            }
          });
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
      get: (k) => (k === cloudKey ? currentClient : null),
      list: () => (currentClient ? [currentClient] : []),
      resolveSessionTarget: (sid) => sessionOwners.get(sid) ?? null,
    },
    fetch: async (_url, init) => {
      const body = JSON.parse(String(init?.body ?? '{}'));
      if (body.method === 'bots.list') {
        return new Response(JSON.stringify({
          ok: true,
          result: {
            bots: [{ id: 'bot-local', name: 'Local', activeHostKind: 'local' }],
            models: [{ id: 'local/model-1', label: 'Local Model 1' }],
            needsYou: { counts: { 'bot-local': 2 }, at: 1 },
          },
        }), { status: 200, headers: { 'content-type': 'application/json' } });
      }
      return new Response(JSON.stringify({ ok: true, result: { ok: true } }), { status: 200, headers: { 'content-type': 'application/json' } });
    },
  };
  ctx.globalThis = ctx;
  const storeMod = { exports: {} };
  vm.runInNewContext(`(function(require, module, exports) { ${storeBundle} })`, ctx)(
    (id) => (id === 'react' ? harness.React : {}),
    storeMod,
    storeMod.exports,
  );
  const { botsStore } = storeMod.exports;
  botsStore.bindHost({
    openSession: (sid, opts) => openedSessions.push({ sid, opts }),
    ensureSessionRegistered: (sid, opts) => registeredSessions.push({ sid, opts }),
  });

  botsStore.start();
  await new Promise((r) => setTimeout(r, 10));
  await botsStore.refresh();

  // 1. selfMachineId suppresses same-machine live-peer echo; sentinel 'local' ignored
  assert.equal(botsStore.getState().selfMachineId, 'mach-self');
  assert.equal(botsStore.getState().bots.some((b) => b.id === 'bot-echo'), false, 'self live-peer echo must be suppressed');
  assert.equal(botsStore.getState().bots.some((b) => b.id === 'bot-other'), true);

  stateListener?.({
    stateSeq: 1.5,
    signedIn: true,
    localNodeId: 'local',
    selfMachineId: 'local',
    targets: [{ kind: 'local', targetKey: 'local', nodeId: 'local' }],
  });
  assert.equal(botsStore.getState().selfMachineId, 'mach-self', 'sentinel local must never overwrite selfMachineId');

  // 2. openBotChat rejects unbound remote session ID (active AND sleeping: 0 wakes, 0 opens)
  await botsStore.openBotChat('bot-r1', 'unbound-native-id');
  assert.equal(openedSessions.length, 0, 'unbound remote session must never open in local Harness');
  runtimeState = 'sleeping';
  const wakesBeforeUnbound = ensureReadyCount;
  await botsStore.openBotChat('bot-r1', 'raw-unbound-chat-id');
  assert.equal(ensureReadyCount, wakesBeforeUnbound, 'unbound openBotChat on sleeping target must trigger 0 wakes');
  assert.equal(openedSessions.length, 0);

  // 2b. Bound client session key on sleeping target wakes, re-verifies ownership, and opens
  wakeResolveOk = true;
  await botsStore.openBotChat('bot-r1', `${cloudKey}:home`);
  assert.equal(ensureReadyCount, wakesBeforeUnbound + 1, 'bound sleeping openBotChat must wake once');
  assert.equal(openedSessions.at(-1)?.sid, `${cloudKey}:home`);
  wakeResolveOk = false;
  runtimeState = 'active';

  // 3. refreshModels({ botId: remoteBotId }) does NOT overwrite local state.models
  const localModelsBefore = botsStore.getState().models;
  const remoteModels = await botsStore.refreshModels({ botId: 'bot-r1' });
  assert.equal(remoteModels[0]?.id, 'cloud/model-x');
  assert.deepEqual([...botsStore.getState().models.map((m) => m.id)], [...localModelsBefore.map((m) => m.id)]);

  // 4. handleSseChange ignores unknown bot IDs and targetless events
  const needsBefore = { ...botsStore.getState().needsYou };
  botsStore.handleSseChange({ kinds: ['items'], needsYou: { counts: { 'other-target-bot': 99 }, at: 2 } });
  assert.deepEqual({ ...botsStore.getState().needsYou }, needsBefore, 'targetless event must not wipe or mutate needsYou');
  botsStore.handleSseChange({ hostKind: 'local', targetKey: 'local', kinds: ['items'], needsYou: { counts: { 'bot-local': 2, 'ghost-id': 7 }, at: 3 } });
  assert.equal(botsStore.getState().needsYou['ghost-id'], undefined, 'unknown botId must be ignored');

  // 5. publishDestination fails closed on missing generationId AND same-gen client replacement
  currentClient = makeClient('undef-gen', undefined);
  assert.equal(
    await botsStore.publishDestination('bot-r1', `${cloudKey}:home`, { kind: 'primary-cloud', targetKey: cloudKey, spaceId: 'sp-rev', generationId: 5 }),
    false,
    'publishDestination must fail closed when client generationId is undefined',
  );
  currentClient = makeClient('gen5-a', 5);
  listHook = () => { currentClient = makeClient('gen5-b', 5); };
  await assert.rejects(
    botsStore.publishDestination('bot-r1', `${cloudKey}:home`, { kind: 'primary-cloud', targetKey: cloudKey, spaceId: 'sp-rev', generationId: 5 }),
    { code: 'TARGET_CHANGED' },
    'publishDestination must reject when same-gen client object is replaced during LIST',
  );
  listHook = null;

  // 6. Stale wake failure after navigating away suppresses error toast
  for (const t of [...botsStore.getState().toasts]) botsStore.dismissToast(t.id);
  runtimeState = 'sleeping';
  const openPromise = botsStore.openBotHome('bot-r1');
  botsStore.openGroup('grp-nav-away');
  wakeReject();
  await openPromise;
  assert.equal(botsStore.getState().toasts.length, 0, 'aborted/navigated-away wake must not show error toast');

  // 7. Registry-first auth_expired evicts lastRemoteSnapshots even while knownCloudTargets is still authenticated
  runtimeState = 'active';
  authState = 'auth_expired';
  await botsStore.refresh();
  assert.equal(botsStore.getState().bots.some((b) => b.id === 'bot-r1'), false, 'registry-first auth_expired must evict cached remote bots immediately');
  assert.equal(botsStore.getState().remoteTargetHealth[cloudKey], undefined);

  // Restore snapshot sanity check
  stateListener?.({ stateSeq: 2, signedIn: false, devices: [], targets: [{ kind: 'local', targetKey: 'local' }] });
  botsStore.stop();
});

test('localNodeId UUID from bots.list stays separate from cloud selfMachineId and never overwrites self-echo filtering', async () => {
  const storeBundle = await getStoreBundleText();
  const harness = createReactHarness();
  const cloudKey = realCloudTargetKey('conn-node', 'sp-node');
  const realMachineId = 'mch_0123456789abcdef0123456789abcdef';
  const sqliteNodeUuid = '11111111-2222-3333-4444-555555555555';
  const client = {
    targetKey: cloudKey,
    generationId: 1,
    authState: 'authenticated',
    runtimeState: 'active',
    linkState: 'online',
    targetRef: { kind: 'primary-cloud', connectionId: 'conn-node', targetKey: cloudKey, spaceId: 'sp-node', available: true, authenticated: true },
    async botsRpc() {
      return {
        ok: true,
        result: {
          bots: [
            { id: 'bot-self-echo', name: 'Echo', shareSource: 'live-peer', originMachineId: realMachineId, spaceId: 'sp-node' },
            { id: 'bot-peer-other', name: 'Other', shareSource: 'live-peer', originMachineId: 'mch_other', spaceId: 'sp-node' },
          ],
        },
      };
    },
    botsEvents() { return { close() {} }; },
  };
  const makeCtx = (cloudV2Bridge) => {
    const c = {
      console, setTimeout, clearTimeout, setInterval, clearInterval, queueMicrotask,
      URL, URLSearchParams, AbortController, Response,
      window: {
        location: { origin: 'http://127.0.0.1:3123', protocol: 'http:', host: '127.0.0.1:3123' },
        localStorage: { getItem: () => null, setItem: () => {}, removeItem: () => {} },
        addEventListener: () => {},
        removeEventListener: () => {},
        setTimeout: () => 1,
        clearTimeout: () => {},
        ...(cloudV2Bridge ? { shell: { cloudV2: cloudV2Bridge } } : {}),
      },
      __DSH_ENV_REGISTRY__: { get: (k) => (k === cloudKey ? client : null), list: () => [client] },
      fetch: async () => new Response(JSON.stringify({
        ok: true,
        result: { localNodeId: sqliteNodeUuid, bots: [{ id: 'bot-local', name: 'Local', activeHostKind: 'local' }] },
      }), { status: 200, headers: { 'content-type': 'application/json' } }),
    };
    c.globalThis = c;
    return c;
  };

  // Case A: localNodeId-only (no cloud selfMachineId) stores localNodeId and leaves selfMachineId null
  const modA = { exports: {} };
  vm.runInNewContext(`(function(require, module, exports) { ${storeBundle} })`, makeCtx(null))(
    (id) => (id === 'react' ? harness.React : {}),
    modA,
    modA.exports,
  );
  await modA.exports.botsStore.refresh();
  assert.equal(modA.exports.botsStore.getState().localNodeId, sqliteNodeUuid);
  assert.equal(modA.exports.botsStore.getState().selfMachineId, null);
  modA.exports.botsStore.stop();

  // Case B: BOTH IPC selfMachineId (mch_...) and local bots.list localNodeId UUID exist and differ
  const modB = { exports: {} };
  vm.runInNewContext(`(function(require, module, exports) { ${storeBundle} })`, makeCtx({
    getState: async () => ({
      stateSeq: 1,
      signedIn: true,
      selfMachineId: realMachineId,
      localNodeId: '99999999-8888-7777-6666-555555555555',
      targets: [
        { kind: 'local', targetKey: 'local', nodeId: '99999999-8888-7777-6666-555555555555' },
        { kind: 'primary-cloud', targetKey: cloudKey, spaceId: 'sp-node' },
      ],
    }),
  }))(
    (id) => (id === 'react' ? harness.React : {}),
    modB,
    modB.exports,
  );
  modB.exports.botsStore.start();
  await new Promise((r) => setTimeout(r, 10));
  await modB.exports.botsStore.refresh();
  assert.equal(modB.exports.botsStore.getState().selfMachineId, realMachineId);
  assert.equal(modB.exports.botsStore.getState().localNodeId, sqliteNodeUuid);
  assert.equal(modB.exports.botsStore.getState().bots.some((b) => b.id === 'bot-self-echo'), false);
  assert.equal(modB.exports.botsStore.getState().bots.some((b) => b.id === 'bot-peer-other'), true);
  modB.exports.botsStore.stop();
});
