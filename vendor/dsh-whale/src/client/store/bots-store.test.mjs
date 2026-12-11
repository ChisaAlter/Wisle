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
