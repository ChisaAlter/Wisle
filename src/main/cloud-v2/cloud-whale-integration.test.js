'use strict';

// Cross-plugin Phase 1 integration test mounting REAL:
// - `src/shared/env-client/environment-registry.js` (`createEnvironmentRegistry`)
// - `vendor/dsh-cloud-v2/src/client/index.jsx` (`createCloudV2Store`, `ComposerStatusStrip`, `ComposerTargetTrigger`)
// - `vendor/dsh-whale/src/client/store/bots-store.ts` (`botsStore`)
// sharing one `globalThis.__DSH_ENV_REGISTRY__` and real 64-char SHA-256 `computeTargetKey()`.

const assert = require('node:assert/strict');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');
const esbuild = require('esbuild');

const {
  computeTargetKey,
  deriveCloudEndpointId,
  deriveCloudNodeId,
} = require('../../shared/env-contract/target-ref');
const {
  AUTH_STATES,
  LINK_STATES,
  RUNTIME_STATES,
  deriveTargetAccessGates,
  deriveTargetUxState,
} = require('../../shared/env-contract/target-state');
const { createEnvironmentRegistry } = require('../../shared/env-client/environment-registry');

const REPO_ROOT = path.resolve(__dirname, '..', '..', '..');
const CLOUD_ENTRY = path.join(REPO_ROOT, 'vendor', 'dsh-cloud-v2', 'src', 'client', 'index.jsx');
const WHALE_STORE_ENTRY = path.join(REPO_ROOT, 'vendor', 'dsh-whale', 'src', 'client', 'store', 'bots-store.ts');
const SHA256_HEX_RE = /^[0-9a-f]{64}$/;

let cachedCloudBundle = null;
let cachedWhaleBundle = null;

async function getBundles() {
  if (!cachedCloudBundle) {
    const built = await esbuild.build({
      absWorkingDir: REPO_ROOT,
      entryPoints: [CLOUD_ENTRY],
      bundle: true,
      format: 'cjs',
      platform: 'browser',
      target: ['chrome120', 'es2022'],
      jsx: 'automatic',
      external: ['react', 'react/jsx-runtime'],
      alias: {
        '@deepseek-ai/dsh-client-ui-primitives': path.resolve(
          REPO_ROOT,
          'vendor/deepseek-harness/packages/client/ui-primitives/src/client/icons/index.tsx',
        ),
      },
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
    cachedCloudBundle = built.outputFiles[0].text;
  }
  if (!cachedWhaleBundle) {
    const built = await esbuild.build({
      absWorkingDir: REPO_ROOT,
      entryPoints: [WHALE_STORE_ENTRY],
      bundle: true,
      format: 'cjs',
      platform: 'browser',
      target: ['chrome120', 'es2022'],
      external: ['react'],
      write: false,
    });
    cachedWhaleBundle = built.outputFiles[0].text;
  }
  return { cloudBundle: cachedCloudBundle, whaleBundle: cachedWhaleBundle };
}

function createMiniReact() {
  const Fragment = Symbol('Fragment');
  const jsx = (type, props) => ({ type, props: props || {} });
  const React = {
    Fragment,
    createElement(type, props, ...children) {
      const flat = children.flat(Infinity).filter((c) => c !== null && c !== undefined && c !== false && c !== true);
      return {
        type,
        props: {
          ...(props || {}),
          ...(flat.length === 1 ? { children: flat[0] } : flat.length > 1 ? { children: flat } : {}),
        },
      };
    },
    useId: () => 'int-id',
    useRef: (init) => ({ current: init }),
    useState: (init) => [typeof init === 'function' ? init() : init, () => {}],
    useCallback: (fn) => fn,
    useMemo: (fn) => fn(),
    useEffect() {},
    useLayoutEffect() {},
    useSyncExternalStore: (_sub, getSnap) => getSnap(),
  };

  function renderTree(node) {
    if (node === null || node === undefined || typeof node === 'boolean') return null;
    if (typeof node === 'string' || typeof node === 'number') return String(node);
    if (Array.isArray(node)) return node.map(renderTree).filter((x) => x !== null);
    if (typeof node.type === 'function') return renderTree(node.type(node.props || {}));
    if (node.type === Fragment) return renderTree(node.props?.children ?? null);
    const { children, ...rest } = node.props || {};
    const childList = children === undefined
      ? []
      : (Array.isArray(children) ? children.map(renderTree).flat() : [renderTree(children)].flat()).filter((x) => x !== null);
    return { tag: node.type, props: rest, children: childList };
  }

  function collectText(tree) {
    if (tree === null || tree === undefined) return '';
    if (typeof tree === 'string') return tree;
    if (Array.isArray(tree)) return tree.map(collectText).join('');
    return (tree.children || []).map(collectText).join('');
  }

  return { React, jsxRuntime: { Fragment, jsx, jsxs: jsx }, renderTree, collectText };
}

function makeCloudTarget({ connectionId, spaceId, userId, origin = 'https://wisle.net', displayName = 'Wisle 云端' }) {
  const endpointId = deriveCloudEndpointId(spaceId);
  const targetKey = computeTargetKey({ connectionId, spaceId, endpointId });
  return {
    targetKey,
    connectionId,
    kind: 'primary-cloud',
    providerId: 'wisle-cloud',
    endpointId,
    nodeId: deriveCloudNodeId(origin, spaceId),
    spaceId,
    partition: { origin, userId, tenantId: 't-1' },
    trustTier: 'T1_MANAGED_CLOUD',
    computeBilling: 'metered-official',
    modelBilling: 'metered-official',
    displayName,
    origin,
    transport: 'desktop-ipc',
  };
}

async function mountCrossPluginEnv({
  initialSnapshot,
  localBots = [],
  remoteBotsByTarget = {},
  onDataRequest,
  onEnsureReady,
  onCredits,
  onLocalFetch,
}) {
  const { cloudBundle, whaleBundle } = await getBundles();
  const mini = createMiniReact();
  const closedTabs = [];
  const stateListeners = new Set();
  const windowListeners = new Map();
  let currentSnapshot = initialSnapshot;

  const openEventWaiters = new Map();
  const bridge = {
    getState: async () => currentSnapshot,
    listTargets: async () => currentSnapshot.targets,
    onStateChanged(fn) {
      stateListeners.add(fn);
      return () => stateListeners.delete(fn);
    },
    ensureReady: async (payload) => (onEnsureReady
      ? onEnsureReady(payload)
      : { ok: true, probe: { state: 'ready', capabilities: { protocolVersion: 2, sessionReadMode: 'readOpen', stagedRead: true, bots: true } } }),
    readOffline: async () => ({ ok: true, value: { sessions: [], workspace: { items: [] } } }),
    getCredits: async (payload) => (onCredits
      ? onCredits(payload)
      : { ok: true, connectionId: payload.connectionId, balance: { totalAvailable: 1_000_000 }, ledger: { entries: [] } }),
    dataRequest: async (payload) => {
      if (payload?.action === 'events') {
        return { ok: true, value: null };
      }
      if (payload?.action === 'next') {
        return await new Promise((resolve) => {
          openEventWaiters.set(payload.requestId, resolve);
        });
      }
      if (payload?.action === 'cancel') {
        const resolve = openEventWaiters.get(payload.requestId);
        if (resolve) {
          openEventWaiters.delete(payload.requestId);
          resolve({ ok: true, value: { done: true } });
        }
        return { ok: true, value: null };
      }
      if (onDataRequest) return onDataRequest(payload);
      const targetKey = payload?.targetKey;
      if (payload?.action === 'bot') {
        const bots = remoteBotsByTarget[targetKey] ?? [];
        if (payload.method === 'bots.list') {
          return { ok: true, value: { ok: true, result: { bots, groups: [], chatsByBot: {}, needsYou: {} } } };
        }
        return { ok: true, value: { ok: true, result: { method: payload.method, targetKey, bots } } };
      }
      return { ok: true, value: { ok: true, value: {} } };
    },
  };

  const localStorageMap = new Map();
  const fakeWindow = {
    innerWidth: 1280,
    innerHeight: 800,
    location: { origin: 'http://127.0.0.1:3123', protocol: 'http:', host: '127.0.0.1:3123' },
    localStorage: {
      getItem: (k) => (localStorageMap.has(k) ? localStorageMap.get(k) : null),
      setItem: (k, v) => localStorageMap.set(k, String(v)),
      removeItem: (k) => localStorageMap.delete(k),
    },
    addEventListener(type, fn) {
      if (!windowListeners.has(type)) windowListeners.set(type, new Set());
      windowListeners.get(type).add(fn);
    },
    removeEventListener(type, fn) {
      windowListeners.get(type)?.delete(fn);
    },
    setTimeout,
    clearTimeout,
    shell: { cloudV2: bridge },
  };

  const registry = createEnvironmentRegistry({
    sessionKey: (targetKey, nativeId) => `${targetKey}:${nativeId}`,
  });

  const sandbox = {
    console,
    setTimeout,
    clearTimeout,
    setInterval,
    clearInterval,
    queueMicrotask,
    URL,
    URLSearchParams,
    AbortController,
    AbortSignal,
    TextEncoder,
    Response,
    Headers,
    window: fakeWindow,
    localStorage: fakeWindow.localStorage,
    fetch: async (_url, init) => {
      const body = init?.body ? JSON.parse(String(init.body)) : {};
      if (onLocalFetch) onLocalFetch(body);
      if (body.method === 'bots.list') {
        return new Response(JSON.stringify({ ok: true, result: { bots: localBots, groups: [], chatsByBot: {}, needsYou: {} } }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      }
      return new Response(JSON.stringify({ ok: true, result: {} }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    },
  };
  sandbox.globalThis = sandbox;

  const cloudMod = { exports: {} };
  vm.runInNewContext(`(function(require, module, exports) { ${cloudBundle} })`, sandbox)((id) => {
    if (id === 'react') return mini.React;
    if (id === 'react/jsx-runtime') return mini.jsxRuntime;
    throw new Error(`Unexpected cloud require: ${id}`);
  }, cloudMod, cloudMod.exports);

  const whaleMod = { exports: {} };
  vm.runInNewContext(`(function(require, module, exports) { ${whaleBundle} })`, sandbox)((id) => {
    if (id === 'react') return mini.React;
    throw new Error(`Unexpected whale require: ${id}`);
  }, whaleMod, whaleMod.exports);

  const cloudStore = cloudMod.exports.createCloudV2Store({
    bridge,
    registry,
    window: fakeWindow,
    host: {
      uiWorkspace: {
        closeTab: (sid) => closedTabs.push(sid),
        openSession: () => {},
        clearMatchingSessions: () => {},
      },
      sessions: {
        list: { getSnapshot: () => ({ byId: {} }) },
      },
    },
  });

  function pushSnapshot(snap) {
    currentSnapshot = snap;
    for (const fn of [...stateListeners]) fn(snap);
  }

  cloudStore.start();
  await cloudStore.refresh();
  const { botsStore } = whaleMod.exports;
  botsStore.start();
  await botsStore.refresh();

  return {
    registry,
    cloudStore,
    cloudMod: cloudMod.exports,
    botsStore,
    whaleMod: whaleMod.exports,
    mini,
    closedTabs,
    pushSnapshot,
    cleanup() {
      botsStore.stop();
      cloudStore.stop();
      for (const resolve of openEventWaiters.values()) {
        resolve({ ok: true, value: { done: true } });
      }
      openEventWaiters.clear();
    },
  };
}

test('transient reconnecting, sleeping, and restoring keep tabs, sessionToTarget, entityTargets, and known identity intact with zero 已断开 copy', async (t) => {
  const primary = makeCloudTarget({ connectionId: 'conn-primary-1', spaceId: 'sp-alpha', userId: 'u-alice' });
  const env = await mountCrossPluginEnv({
    initialSnapshot: {
      stateSeq: 1,
      signedIn: true,
      primaryConnectionId: primary.connectionId,
      connections: [{
        connectionId: primary.connectionId,
        kind: 'primary-cloud',
        origin: primary.origin,
        userId: 'u-alice',
        spaceId: primary.spaceId,
        targetKey: primary.targetKey,
        authState: AUTH_STATES.AUTHENTICATED,
        runtimeState: RUNTIME_STATES.ACTIVE,
        linkState: LINK_STATES.ONLINE,
        authenticated: true,
        available: true,
      }],
      targets: [
        { targetKey: 'local', kind: 'local', connectionId: 'local', displayName: '本机' },
        {
          ...primary,
          generationId: 1,
          authState: AUTH_STATES.AUTHENTICATED,
          runtimeState: RUNTIME_STATES.ACTIVE,
          linkState: LINK_STATES.ONLINE,
          authenticated: true,
          available: true,
        },
      ],
    },
    remoteBotsByTarget: {
      [primary.targetKey]: [{
        id: 'bot-cloud-fish',
        name: '云端大肥鱼',
        activeHostKind: 'primary-cloud',
        spaceId: primary.spaceId,
        target: { kind: 'primary-cloud', connectionId: primary.connectionId, targetKey: primary.targetKey, spaceId: primary.spaceId, displayName: primary.displayName },
        chatSessionId: 'sess-fish-home',
      }],
    },
  });
  t.after(() => env.cleanup());

  const csk = `${primary.targetKey}:sess-fish-home`;
  env.cloudStore.setEntityTarget('sess-fish-ui', { ...primary, generationId: 1 });
  const controller = env.cloudMod.createSwitchTransactionController(env.cloudStore, {});
  t.after(() => controller.dispose());

  const transientStates = [
    { authState: AUTH_STATES.AUTHENTICATED, runtimeState: RUNTIME_STATES.UNKNOWN, linkState: LINK_STATES.RECONNECTING, available: false },
    { authState: AUTH_STATES.AUTHENTICATED, runtimeState: RUNTIME_STATES.SLEEPING, linkState: LINK_STATES.ONLINE, available: true },
    { authState: AUTH_STATES.RESTORING, runtimeState: RUNTIME_STATES.UNKNOWN, linkState: LINK_STATES.ONLINE, available: false },
  ];

  let seq = 2;
  for (const axes of transientStates) {
    env.pushSnapshot({
      stateSeq: seq++,
      signedIn: axes.authState === AUTH_STATES.AUTHENTICATED,
      primaryConnectionId: primary.connectionId,
      connections: [{
        connectionId: primary.connectionId,
        kind: 'primary-cloud',
        origin: primary.origin,
        userId: 'u-alice',
        spaceId: primary.spaceId,
        targetKey: primary.targetKey,
        ...axes,
      }],
      targets: [
        { targetKey: 'local', kind: 'local', connectionId: 'local', displayName: '本机' },
        { ...primary, generationId: 1, ...axes },
      ],
    });
    await env.botsStore.refresh();

    assert.equal(env.closedTabs.length, 0, `${axes.authState}/${axes.runtimeState}/${axes.linkState} must close 0 tabs`);
    assert.ok(env.registry.get(primary.targetKey), 'target client must remain registered');
    assert.equal(env.registry.hasKnown(primary.targetKey), true, 'target must stay in registry known set');
    assert.equal(env.registry.resolveSessionTarget(csk), primary.targetKey, 'sessionToTarget must remain bound');
    assert.equal(env.cloudStore.getState().entityTargets['sess-fish-ui']?.targetKey, primary.targetKey, 'entityTargets must remain intact');

    const ux = deriveTargetUxState(axes);
    assert.equal(ux.label.includes('已断开'), false);
    const strip = env.mini.renderTree(env.mini.React.createElement(env.cloudMod.ComposerStatusStrip, {
      store: env.cloudStore,
      controller,
      sessionId: 'sess-fish-ui',
    }));
    const trigger = env.mini.renderTree(env.mini.React.createElement(env.cloudMod.ComposerTargetTrigger, {
      store: env.cloudStore,
      sessionId: 'sess-fish-ui',
    }));
    assert.equal(env.mini.collectText(strip).includes('已断开'), false);
    assert.equal(env.mini.collectText(trigger).includes('已断开'), false);
    assert.ok(env.botsStore.getState().bots.some((b) => b.id === 'bot-cloud-fish'), 'cloud teammate must not vanish during transient state');
  }
});

test('confirmed auth_expired (DEVICE_REVOKED) unregisters and wipes bindings for revoked account without touching sibling same-origin account', async (t) => {
  const accountA = makeCloudTarget({ connectionId: 'conn-alice', spaceId: 'sp-shared', userId: 'u-alice', displayName: 'Alice 云端' });
  const accountB = makeCloudTarget({ connectionId: 'conn-bob', spaceId: 'sp-shared', userId: 'u-bob', displayName: 'Bob 云端' });
  assert.notEqual(accountA.targetKey, accountB.targetKey);
  assert.match(accountA.targetKey, SHA256_HEX_RE);
  assert.match(accountB.targetKey, SHA256_HEX_RE);

  const env = await mountCrossPluginEnv({
    initialSnapshot: {
      stateSeq: 1,
      signedIn: true,
      primaryConnectionId: accountA.connectionId,
      connections: [
        { connectionId: accountA.connectionId, kind: 'primary-cloud', origin: accountA.origin, userId: 'u-alice', spaceId: accountA.spaceId, targetKey: accountA.targetKey, authState: AUTH_STATES.AUTHENTICATED, runtimeState: RUNTIME_STATES.ACTIVE, linkState: LINK_STATES.ONLINE, authenticated: true, available: true },
        { connectionId: accountB.connectionId, kind: 'primary-cloud', origin: accountB.origin, userId: 'u-bob', spaceId: accountB.spaceId, targetKey: accountB.targetKey, authState: AUTH_STATES.AUTHENTICATED, runtimeState: RUNTIME_STATES.ACTIVE, linkState: LINK_STATES.ONLINE, authenticated: true, available: true },
      ],
      targets: [
        { targetKey: 'local', kind: 'local', connectionId: 'local', displayName: '本机' },
        { ...accountA, generationId: 1, authState: AUTH_STATES.AUTHENTICATED, runtimeState: RUNTIME_STATES.ACTIVE, linkState: LINK_STATES.ONLINE, authenticated: true, available: true },
        { ...accountB, generationId: 1, authState: AUTH_STATES.AUTHENTICATED, runtimeState: RUNTIME_STATES.ACTIVE, linkState: LINK_STATES.ONLINE, authenticated: true, available: true },
      ],
    },
    remoteBotsByTarget: {
      [accountA.targetKey]: [{ id: 'bot-alice', name: 'Alice 鱼', activeHostKind: 'primary-cloud', spaceId: accountA.spaceId, chatSessionId: 'shared-native' }],
      [accountB.targetKey]: [{ id: 'bot-bob', name: 'Bob 鱼', activeHostKind: 'primary-cloud', spaceId: accountB.spaceId, chatSessionId: 'shared-native' }],
    },
  });
  t.after(() => env.cleanup());

  const cskA = `${accountA.targetKey}:shared-native`;
  const cskB = `${accountB.targetKey}:shared-native`;
  env.cloudStore.setEntityTarget('sess-alice', { ...accountA, generationId: 1 });
  env.cloudStore.setEntityTarget('sess-bob', { ...accountB, generationId: 1 });
  assert.equal(env.registry.resolveSessionTarget(cskA), accountA.targetKey);
  assert.equal(env.registry.resolveSessionTarget(cskB), accountB.targetKey);

  // Step 3a: Confirmed auth_expired (DEVICE_REVOKED) stays listed in targets so UI can show 需重新登录,
  // while EnvironmentRegistry and dsh-cloud-v2 evict accountA cleanly without touching sibling accountB.
  env.pushSnapshot({
    stateSeq: 2,
    signedIn: true,
    primaryConnectionId: accountB.connectionId,
    connections: [
      { connectionId: accountA.connectionId, kind: 'primary-cloud', origin: accountA.origin, userId: 'u-alice', spaceId: accountA.spaceId, targetKey: accountA.targetKey, authState: AUTH_STATES.AUTH_EXPIRED, runtimeState: RUNTIME_STATES.UNKNOWN, linkState: LINK_STATES.ONLINE, authenticated: false, available: false, disabledReason: 'DEVICE_REVOKED' },
      { connectionId: accountB.connectionId, kind: 'primary-cloud', origin: accountB.origin, userId: 'u-bob', spaceId: accountB.spaceId, targetKey: accountB.targetKey, authState: AUTH_STATES.AUTHENTICATED, runtimeState: RUNTIME_STATES.ACTIVE, linkState: LINK_STATES.ONLINE, authenticated: true, available: true },
    ],
    targets: [
      { targetKey: 'local', kind: 'local', connectionId: 'local', displayName: '本机' },
      { ...accountA, generationId: 1, authState: AUTH_STATES.AUTH_EXPIRED, runtimeState: RUNTIME_STATES.UNKNOWN, linkState: LINK_STATES.ONLINE, authenticated: false, available: false, disabledReason: 'DEVICE_REVOKED' },
      { ...accountB, generationId: 1, authState: AUTH_STATES.AUTHENTICATED, runtimeState: RUNTIME_STATES.ACTIVE, linkState: LINK_STATES.ONLINE, authenticated: true, available: true },
    ],
  });
  await env.botsStore.refresh();

  // Revoked accountA is fully evicted from EnvironmentRegistry, dsh-cloud-v2, and dsh-whale botsStore
  assert.equal(env.registry.get(accountA.targetKey), null);
  assert.equal(env.registry.hasKnown(accountA.targetKey), false);
  assert.equal(env.registry.resolveSessionTarget(cskA), null);
  assert.equal(env.cloudStore.getState().entityTargets['sess-alice'], undefined);
  assert.equal(env.botsStore.getState().bots.some((b) => b.id === 'bot-alice'), false, 'auth_expired must immediately evict cached remote bots even while row stays in targets');

  // Step 3b: Explicit logout removes accountA from snapshot.targets / connections -> botsStore also evicts bot-alice
  env.pushSnapshot({
    stateSeq: 3,
    trigger: 'auth:logout',
    signedIn: true,
    primaryConnectionId: accountB.connectionId,
    connections: [
      { connectionId: accountB.connectionId, kind: 'primary-cloud', origin: accountB.origin, userId: 'u-bob', spaceId: accountB.spaceId, targetKey: accountB.targetKey, authState: AUTH_STATES.AUTHENTICATED, runtimeState: RUNTIME_STATES.ACTIVE, linkState: LINK_STATES.ONLINE, authenticated: true, available: true },
    ],
    targets: [
      { targetKey: 'local', kind: 'local', connectionId: 'local', displayName: '本机' },
      { ...accountB, generationId: 1, authState: AUTH_STATES.AUTHENTICATED, runtimeState: RUNTIME_STATES.ACTIVE, linkState: LINK_STATES.ONLINE, authenticated: true, available: true },
    ],
  });
  await env.botsStore.refresh();
  assert.equal(env.botsStore.getState().bots.some((b) => b.id === 'bot-alice'), false);

  // Sibling same-origin accountB stays completely intact
  assert.ok(env.registry.get(accountB.targetKey));
  assert.equal(env.registry.hasKnown(accountB.targetKey), true);
  assert.equal(env.registry.resolveSessionTarget(cskB), accountB.targetKey);
  assert.equal(env.cloudStore.getState().entityTargets['sess-bob']?.targetKey, accountB.targetKey);
  assert.equal(env.botsStore.getState().bots.some((b) => b.id === 'bot-bob'), true);
});

test('stale generation callback and older stateSeq snapshot cannot overwrite newer state', async (t) => {
  const primary = makeCloudTarget({ connectionId: 'conn-primary-1', spaceId: 'sp-alpha', userId: 'u-alice' });
  let deferCredits = false;
  const creditsReads = [];
  const env = await mountCrossPluginEnv({
    initialSnapshot: {
      stateSeq: 5,
      creditRevision: 2,
      signedIn: true,
      primaryConnectionId: primary.connectionId,
      connections: [{
        connectionId: primary.connectionId,
        kind: 'primary-cloud',
        origin: primary.origin,
        userId: 'u-alice',
        spaceId: primary.spaceId,
        targetKey: primary.targetKey,
        authState: AUTH_STATES.AUTHENTICATED,
        runtimeState: RUNTIME_STATES.ACTIVE,
        linkState: LINK_STATES.ONLINE,
        authenticated: true,
        available: true,
      }],
      targets: [
        { targetKey: 'local', kind: 'local', connectionId: 'local', displayName: '本机' },
        { ...primary, generationId: 3, authState: AUTH_STATES.AUTHENTICATED, runtimeState: RUNTIME_STATES.ACTIVE, linkState: LINK_STATES.ONLINE, authenticated: true, available: true },
      ],
    },
    onCredits: (payload) => {
      if (!deferCredits) {
        return Promise.resolve({ ok: true, connectionId: payload.connectionId, balance: { totalAvailable: 100_000 }, ledger: { entries: [] } });
      }
      return new Promise((resolve) => creditsReads.push({ payload, resolve }));
    },
  });
  t.after(() => env.cleanup());
  deferCredits = true;

  // Older stateSeq=4 snapshot with lower generationId=2 must be completely ignored
  env.pushSnapshot({
    stateSeq: 4,
    signedIn: false,
    connections: [],
    targets: [{ targetKey: 'local', kind: 'local', connectionId: 'local', displayName: '本机' }],
  });
  assert.equal(env.cloudStore.getState().signedIn, true);
  assert.equal(env.registry.get(primary.targetKey)?.generationId, 3);

  // Stale generation unregister cannot evict gen 3
  assert.equal(env.registry.unregister(primary.targetKey, 2), false);
  assert.equal(env.registry.get(primary.targetKey)?.generationId, 3);

  // Stale generation register cannot downgrade gen 3 to gen 2
  env.registry.register({
    targetKey: primary.targetKey,
    targetRef: { ...primary, displayName: 'Stale Gen 2' },
    generationId: 2,
    gatewayOrigin: 'http://127.0.0.1:41000',
    gatewayToken: 'stale-tok',
  });
  assert.equal(env.registry.get(primary.targetKey)?.generationId, 3);
  assert.equal(env.registry.get(primary.targetKey)?.targetRef.displayName, primary.displayName);

  // Slow credits read from gen 3 must NOT overwrite state after target advances to gen 4
  const staleRead = env.cloudStore.refreshCredits();
  const pendingGen3 = creditsReads.at(-1);
  assert.ok(pendingGen3);

  env.pushSnapshot({
    stateSeq: 6,
    creditRevision: 3,
    signedIn: true,
    primaryConnectionId: primary.connectionId,
    connections: [{
      connectionId: primary.connectionId,
      kind: 'primary-cloud',
      origin: primary.origin,
      userId: 'u-alice',
      spaceId: primary.spaceId,
      targetKey: primary.targetKey,
      authState: AUTH_STATES.AUTHENTICATED,
      runtimeState: RUNTIME_STATES.ACTIVE,
      linkState: LINK_STATES.ONLINE,
      authenticated: true,
      available: true,
    }],
    targets: [
      { targetKey: 'local', kind: 'local', connectionId: 'local', displayName: '本机' },
      { ...primary, generationId: 4, authState: AUTH_STATES.AUTHENTICATED, runtimeState: RUNTIME_STATES.ACTIVE, linkState: LINK_STATES.ONLINE, authenticated: true, available: true },
    ],
  });
  const pendingGen4 = creditsReads.at(-1);
  assert.notEqual(pendingGen4, pendingGen3);
  pendingGen4.resolve({ ok: true, connectionId: primary.connectionId, balance: { totalAvailable: 500_000 }, ledger: { entries: [] } });
  await new Promise((r) => setImmediate(r));
  assert.equal(env.cloudStore.getState().credits.remaining, 500);

  // Now resolve stale gen 3 read with 0 credits -> MUST be discarded!
  pendingGen3.resolve({ ok: true, connectionId: primary.connectionId, balance: { totalAvailable: 0 }, ledger: { entries: [] } });
  await staleRead;
  assert.equal(env.cloudStore.getState().credits.remaining, 500);
});

test('sleeping 云端大肥鱼 stays calm with zero polling and transparently wakes on openBotHome with 0 local fetches and 0 error toasts', async (t) => {
  const primary = makeCloudTarget({ connectionId: 'conn-primary-sleep', spaceId: 'sp-sleep', userId: 'u-alice' });
  let runtime = RUNTIME_STATES.ACTIVE;
  let ensureReadyWakeCalls = 0;
  let remoteListCalls = 0;
  const openedSessions = [];
  const localRpcCalls = [];
  let recordLocalFetches = false;

  const env = await mountCrossPluginEnv({
    onLocalFetch: (body) => {
      if (recordLocalFetches) localRpcCalls.push(body);
    },
    initialSnapshot: {
      stateSeq: 1,
      signedIn: true,
      primaryConnectionId: primary.connectionId,
      connections: [{
        connectionId: primary.connectionId,
        kind: 'primary-cloud',
        origin: primary.origin,
        userId: 'u-alice',
        spaceId: primary.spaceId,
        targetKey: primary.targetKey,
        authState: AUTH_STATES.AUTHENTICATED,
        runtimeState: RUNTIME_STATES.ACTIVE,
        linkState: LINK_STATES.ONLINE,
        authenticated: true,
        available: true,
      }],
      targets: [
        { targetKey: 'local', kind: 'local', connectionId: 'local', displayName: '本机' },
        {
          ...primary,
          generationId: 1,
          authState: AUTH_STATES.AUTHENTICATED,
          runtimeState: RUNTIME_STATES.ACTIVE,
          linkState: LINK_STATES.ONLINE,
          authenticated: true,
          available: true,
        },
      ],
    },
    onEnsureReady: async (payload) => {
      if (payload.wake === true) {
        ensureReadyWakeCalls += 1;
        runtime = RUNTIME_STATES.ACTIVE;
        env.pushSnapshot({
          stateSeq: 3,
          signedIn: true,
          primaryConnectionId: primary.connectionId,
          connections: [{
            connectionId: primary.connectionId,
            kind: 'primary-cloud',
            origin: primary.origin,
            userId: 'u-alice',
            spaceId: primary.spaceId,
            targetKey: primary.targetKey,
            authState: AUTH_STATES.AUTHENTICATED,
            runtimeState: RUNTIME_STATES.ACTIVE,
            linkState: LINK_STATES.ONLINE,
            authenticated: true,
            available: true,
          }],
          targets: [
            { targetKey: 'local', kind: 'local', connectionId: 'local', displayName: '本机' },
            {
              ...primary,
              generationId: 1,
              authState: AUTH_STATES.AUTHENTICATED,
              runtimeState: RUNTIME_STATES.ACTIVE,
              linkState: LINK_STATES.ONLINE,
              authenticated: true,
              available: true,
            },
          ],
        });
      }
      return { ok: true, probe: { state: 'ready', capabilities: { protocolVersion: 2, sessionReadMode: 'readOpen', stagedRead: true, bots: true } } };
    },
    onDataRequest: async (payload) => {
      if (payload?.action === 'bot' && payload.method === 'bots.list') {
        remoteListCalls += 1;
        return {
          ok: true,
          value: {
            ok: true,
            result: {
              bots: [{
                id: 'bot-cloud-fish',
                name: '云端大肥鱼',
                activeHostKind: 'primary-cloud',
                spaceId: primary.spaceId,
                chatSessionId: 'native-fish-home',
                homeSessionId: 'native-fish-home',
              }],
              groups: [],
              chatsByBot: {},
              needsYou: {},
            },
          },
        };
      }
      if (payload?.action === 'bot' && payload.method === 'bots.chat.open') {
        return {
          ok: true,
          value: { ok: true, result: { sessionId: 'native-fish-live' } },
        };
      }
      return { ok: true, value: { ok: true, result: {} } };
    },
  });
  t.after(() => env.cleanup());

  // Override local fetch guard to verify zero local RPCs on sleeping click-to-wake
  env.botsStore.bindHost({
    openSession: (sid, opts) => openedSessions.push({ sid, opts }),
  });

  // Transition target into sleeping state
  runtime = RUNTIME_STATES.SLEEPING;
  env.pushSnapshot({
    stateSeq: 2,
    signedIn: true,
    primaryConnectionId: primary.connectionId,
    connections: [{
      connectionId: primary.connectionId,
      kind: 'primary-cloud',
      origin: primary.origin,
      userId: 'u-alice',
      spaceId: primary.spaceId,
      targetKey: primary.targetKey,
      authState: AUTH_STATES.AUTHENTICATED,
      runtimeState: runtime,
      linkState: LINK_STATES.ONLINE,
      authenticated: true,
      available: true,
    }],
    targets: [
      { targetKey: 'local', kind: 'local', connectionId: 'local', displayName: '本机' },
      {
        ...primary,
        generationId: 1,
        authState: AUTH_STATES.AUTHENTICATED,
        runtimeState: runtime,
        linkState: LINK_STATES.ONLINE,
        authenticated: true,
        available: true,
      },
    ],
  });
  await env.botsStore.refresh();

  const callsBeforeClick = remoteListCalls;
  const sleepingFish = env.botsStore.getState().bots.find((b) => b.id === 'bot-cloud-fish');
  assert.ok(sleepingFish, 'sleeping 云端大肥鱼 must remain visible');
  assert.equal(sleepingFish.disconnected, false);
  assert.equal(env.whaleMod.botTargetUxState(sleepingFish)?.label, '休眠中');

  // Re-refresh while sleeping still makes ZERO remote bots.list calls
  await env.botsStore.refresh();
  assert.equal(remoteListCalls, callsBeforeClick);

  // Clicking openBotHome transparently wakes the target and opens verified live session
  localRpcCalls.length = 0;
  recordLocalFetches = true;
  await Promise.all([
    env.botsStore.openBotHome('bot-cloud-fish'),
    env.botsStore.openBotHome('bot-cloud-fish'),
  ]);
  await new Promise((r) => setImmediate(r));
  recordLocalFetches = false;
  const nonListLocalCalls = localRpcCalls.filter((c) => c.method !== 'bots.list');
  assert.equal(ensureReadyWakeCalls, 1, 'concurrent openBotHome must trigger exactly one wake');
  assert.equal(nonListLocalCalls.length, 0, 'sleeping click-to-wake must make 0 local bot RPCs');
  assert.equal(env.botsStore.getState().toasts.length, 0, 'zero error toasts on transparent wake');
  assert.equal(openedSessions.at(-1)?.sid, `${primary.targetKey}:native-fish-live`);

  // Unbound native session ID on sleeping cloud bot must fail BEFORE waking (0 wakes, 0 opens)
  runtime = RUNTIME_STATES.SLEEPING;
  env.pushSnapshot({
    stateSeq: 4,
    signedIn: true,
    primaryConnectionId: primary.connectionId,
    connections: [{
      connectionId: primary.connectionId,
      kind: 'primary-cloud',
      origin: primary.origin,
      userId: 'u-alice',
      spaceId: primary.spaceId,
      targetKey: primary.targetKey,
      authState: AUTH_STATES.AUTHENTICATED,
      runtimeState: runtime,
      linkState: LINK_STATES.ONLINE,
      authenticated: true,
      available: true,
    }],
    targets: [
      { targetKey: 'local', kind: 'local', connectionId: 'local', displayName: '本机' },
      {
        ...primary,
        generationId: 1,
        authState: AUTH_STATES.AUTHENTICATED,
        runtimeState: runtime,
        linkState: LINK_STATES.ONLINE,
        authenticated: true,
        available: true,
      },
    ],
  });
  const countBeforeBadChat = openedSessions.length;
  const wakesBeforeBadChat = ensureReadyWakeCalls;
  await env.botsStore.openBotChat('bot-cloud-fish', 'raw-unbound-chat-id');
  assert.equal(ensureReadyWakeCalls, wakesBeforeBadChat, 'unbound openBotChat on sleeping target must NOT wake cloud');
  assert.equal(openedSessions.length, countBeforeBadChat);

  // Bound client session key on sleeping cloud bot wakes once, re-verifies ownership, and opens
  await env.botsStore.openBotChat('bot-cloud-fish', `${primary.targetKey}:native-fish-home`);
  assert.equal(ensureReadyWakeCalls, wakesBeforeBadChat + 1, 'bound openBotChat on sleeping target must wake once');
  assert.equal(openedSessions.at(-1)?.sid, `${primary.targetKey}:native-fish-home`);

  // Registry-first auth_expired transition (before pushSnapshot) immediately evicts bot-cloud-fish
  env.registry.get(primary.targetKey)?.updateTargetRef({ authState: AUTH_STATES.AUTH_EXPIRED });
  await env.botsStore.refresh();
  assert.equal(env.botsStore.getState().bots.some((b) => b.id === 'bot-cloud-fish'), false);
});
