import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { createRequire } from 'node:module';
import { fileURLToPath, pathToFileURL } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const PLUGIN_ROOT = path.resolve(__dirname, '..');
const REPO_ROOT = path.resolve(PLUGIN_ROOT, '..', '..');

const require = createRequire(path.join(REPO_ROOT, 'package.json'));
const esbuild = require('esbuild');

let cachedBundleText = null;
async function getTestBundleText() {
  if (!cachedBundleText) {
    const built = await esbuild.build({
      absWorkingDir: REPO_ROOT,
      entryPoints: [path.join(PLUGIN_ROOT, 'src', 'client', 'index.jsx')],
      bundle: true,
      format: 'cjs',
      platform: 'browser',
      target: ['chrome120', 'es2022'],
      jsx: 'automatic',
      external: ['react', 'react/jsx-runtime'],
      alias: { '@deepseek-ai/dsh-client-ui-primitives': path.resolve(REPO_ROOT, 'vendor/deepseek-harness/packages/client/ui-primitives/src/client/icons/index.tsx') },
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
  }
  return cachedBundleText;
}

/**
 * Lightweight React element-tree + hook renderer for deterministic DOM-free UI testing.
 */
function createMiniReact() {
  const Fragment = Symbol('Fragment');
  let activeState = null;
  let id = 0;

  function createElement(type, props, ...children) {
    const flatChildren = children.flat(Infinity).filter((c) => c !== null && c !== undefined && c !== false && c !== true);
    return {
      type,
      props: {
        ...(props || {}),
        ...(flatChildren.length === 1 ? { children: flatChildren[0] } : flatChildren.length > 1 ? { children: flatChildren } : {}),
      },
    };
  }

  function jsx(type, props) {
    return { type, props: props || {} };
  }

  const React = {
    Fragment,
    createElement,
    useId() { return 'test-field-' + (++id); },
    useRef(init) {
      const idx = activeState.cursor++;
      if (!(idx in activeState.hooks)) activeState.hooks[idx] = { current: init };
      return activeState.hooks[idx];
    },
    useState(init) {
      const idx = activeState.cursor++;
      if (!(idx in activeState.hooks)) {
        activeState.hooks[idx] = { value: typeof init === 'function' ? init() : init };
      }
      const slot = activeState.hooks[idx];
      const setVal = (next) => {
        slot.value = typeof next === 'function' ? next(slot.value) : next;
      };
      return [slot.value, setVal];
    },
    useCallback(fn) { return fn; },
    useMemo(factory) { return factory(); },
    useEffect() {},
    useLayoutEffect() {},
    useSyncExternalStore(_sub, getSnap) {
      return getSnap();
    },
  };

  function renderTree(node, hookBuckets = null, pathKey = '0') {
    if (node === null || node === undefined || typeof node === 'boolean') return null;
    if (typeof node === 'string' || typeof node === 'number') return String(node);
    if (Array.isArray(node)) {
      return node.map((item, idx) => renderTree(item, hookBuckets, `${pathKey}.${idx}`)).filter((x) => x !== null);
    }
    if (typeof node.type === 'function') {
      const prev = activeState;
      const bucketKey = `${pathKey}:${node.type.name || 'fn'}`;
      let state = hookBuckets ? hookBuckets.get(bucketKey) : null;
      if (!state) {
        state = { cursor: 0, hooks: [] };
        if (hookBuckets) hookBuckets.set(bucketKey, state);
      } else {
        state.cursor = 0;
      }
      activeState = state;
      try {
        return renderTree(node.type(node.props || {}), hookBuckets, `${pathKey}.c`);
      } finally {
        activeState = prev;
      }
    }
    if (node.type === Fragment) {
      return renderTree(node.props?.children ?? null, hookBuckets, `${pathKey}.f`);
    }
    const { children, ...rest } = node.props || {};
    const childList = children === undefined
      ? []
      : (Array.isArray(children)
        ? children.map((c, idx) => renderTree(c, hookBuckets, `${pathKey}.${idx}`)).flat()
        : [renderTree(children, hookBuckets, `${pathKey}.0`)].flat()
      ).filter((x) => x !== null);
    return {
      tag: node.type,
      props: rest,
      children: childList,
    };
  }

  function mount(Component, initialProps = {}) {
    const hookBuckets = new Map();
    const instance = {
      tree: renderTree(createElement(Component, initialProps), hookBuckets),
      rerender(nextProps = initialProps) {
        instance.tree = renderTree(createElement(Component, nextProps), hookBuckets);
        return instance.tree;
      },
    };
    return instance;
  }

  function collectText(tree) {
    if (tree === null || tree === undefined) return '';
    if (typeof tree === 'string') return tree;
    if (Array.isArray(tree)) return tree.map(collectText).join('');
    return (tree.children || []).map(collectText).join('');
  }

  function findAll(tree, predicate, out = []) {
    if (!tree || typeof tree === 'string') return out;
    if (Array.isArray(tree)) {
      for (const item of tree) findAll(item, predicate, out);
      return out;
    }
    if (predicate(tree)) out.push(tree);
    for (const child of tree.children || []) findAll(child, predicate, out);
    return out;
  }

  const jsxRuntime = { Fragment, jsx, jsxs: jsx };
  return { React, jsxRuntime, renderTree, mount, collectText, findAll };
}

async function loadCloudV2Module(sandboxOverrides = {}) {
  const code = await getTestBundleText();
  const mini = createMiniReact();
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
    Response,
    Headers,
    fetch: async () => new Response(JSON.stringify({ ok: true }), { status: 200 }),
    window: {
      innerWidth: 1280,
      innerHeight: 800,
      shell: {},
    },
    ...sandboxOverrides,
  };
  sandbox.globalThis = sandbox;
  const mod = { exports: {} };
  vm.runInNewContext(
    `(function(require, module, exports) { ${code} })`,
    sandbox,
  )((id) => {
    if (id === 'react') return mini.React;
    if (id === 'react/jsx-runtime') return mini.jsxRuntime;
    throw new Error(`Unexpected external require: ${id}`);
  }, mod, mod.exports);

  return { mod: mod.exports, mini, sandbox };
}

for (const outcome of ['asleep', 'unreachable', 'navigate', 'logout', 'dispose']) {
  test('startup waits for the first cloud catalog without waking the runtime: ' + outcome, async t => {
    const { mod } = await loadCloudV2Module({ AbortSignal, TextEncoder });
    const snapshot = Promise.withResolvers();
    const probe = Promise.withResolvers();
    const seen = [];
    const store = mod.createCloudV2Store({
      host: { sessions: { handleSessionAdded: row => seen.push(row.target.nativeSessionId) } },
      bridge: {
        getState: () => snapshot.promise,
        ensureReady({ wake }) { assert.equal(wake, false); return probe.promise; },
        readOffline: async () => ({
          ok: true, value: { sessions: [{ sessionId: 'saved' }], workspace: { items: [] } },
        }),
      },
    });
    store.start();
    t.after(() => store.stop());
    const navigation = new AbortController();
    await store.resolveSavedSession('local-session', navigation.signal);
    let done = false;
    const waiting = store.resolveSavedSession('a'.repeat(64), navigation.signal).then(() => { done = true; });
    snapshot.resolve({
      stateSeq: 1, gatewayOrigin: 'https://example.test',
      targets: [{ targetKey: 'target', kind: 'other-cloud', spaceId: 'space', connectionId: 'cloud' }],
    });
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(done, false);
    if (outcome === 'asleep') probe.resolve({ ok: false, probe: { reasonCode: 'RUNTIME_NOT_RUNNING' } });
    if (outcome === 'unreachable') probe.resolve({ ok: false });
    if (outcome === 'navigate') navigation.abort();
    if (outcome === 'logout') store.applySnapshot({ stateSeq: 2, signedIn: false, targets: [] });
    if (outcome === 'dispose') store.stop();
    await waiting;
    assert.deepEqual(seen, outcome === 'asleep' ? ['saved'] : []);
  });
}

test('CloudV2Store installs EnvironmentRegistry on __DSH_TRANSPORT__ & __DSH_FILE_UPLOAD__ and negotiates sessionReadMode', async () => {
  const fetchCalls = [];
  const { mod, sandbox } = await loadCloudV2Module({
    fetch: async (url, init) => {
      fetchCalls.push({ url: String(url), init });
      const { rpcId } = JSON.parse(init.body);
      return new Response(JSON.stringify({ type: 'server-response', rpcId, result: { ok: true, value: { models: ['deepseek-r1-cloud'] } } }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    },
  });

  const store = mod.createCloudV2Store({
    bridge: {
      getState: async () => ({
        signedIn: true,
        gatewayOrigin: 'http://127.0.0.1:41000',
        gatewayToken: 'gw-tok-123',
        connections: [
          { connectionId: 'conn-primary', kind: 'primary-cloud', origin: 'https://wisle.net', userId: 'u1', spaceId: 'sp1', displayName: 'Wisle 云端', targetKey: 'tk-primary' },
        ],
        targets: [
          {
            targetKey: 'tk-primary',
            connectionId: 'conn-primary',
            kind: 'primary-cloud',
            spaceId: 'sp1',
            displayName: 'Wisle 云端',
            capabilities: { protocolVersion: 2, sessionReadMode: 'readOpen', stagedRead: true },
          },
          {
            targetKey: 'tk-legacy',
            connectionId: 'conn-legacy',
            kind: 'other-cloud',
            spaceId: 'sp2',
            displayName: 'Legacy v1 Cloud',
            capabilities: { protocolVersion: 1, sessionReadMode: 'legacyFollow', stagedRead: false },
          },
        ],
      }),
      onStateChanged: () => () => {},
    },
  });

  store.start();
  await store.refresh();

  assert.ok(sandbox.__DSH_ENV_REGISTRY__, '__DSH_ENV_REGISTRY__ must be installed');
  assert.ok(sandbox.__DSH_TRANSPORT__, '__DSH_TRANSPORT__ must be installed');
  assert.ok(sandbox.__DSH_FILE_UPLOAD__, '__DSH_FILE_UPLOAD__ must be installed');

  store.registry.bindSession('sess-v2', 'tk-primary');
  store.registry.bindSession('sess-v1', 'tk-legacy');
  assert.equal(sandbox.__DSH_TRANSPORT__.getSessionReadMode('sess-v2'), 'readOpen');
  assert.equal(sandbox.__DSH_TRANSPORT__.getSessionReadMode('sess-v1'), 'legacyFollow');
  assert.equal(sandbox.__DSH_TRANSPORT__.getSessionReadMode('sess-local'), 'readOpen');

  const localRpc = { call: () => assert.fail('Cloud RPC reached local Host') };
  const response = await sandbox.__DSH_TRANSPORT__.routes.call(localRpc, '/api', 'models/catalog', { sessionId: 'sess-v2' });
  assert.equal(response.value.models[0], 'deepseek-r1-cloud');
  assert.equal(sandbox.__DSH_TRANSPORT__.rpc, undefined, 'Local carrier MUST NOT be replaced');
  assert.equal(fetchCalls.length, 1);
  assert.ok(fetchCalls[0].url.includes('/env/tk-primary/api/models/catalog'));

  store.stop();
  assert.equal(sandbox.__DSH_ENV_REGISTRY__, undefined, 'stop() must uninstall __DSH_ENV_REGISTRY__');
});

test('CAPY-minimal below-composer trigger enforces click-again-to-close with aria-expanded sync and zero bloated footer/settings copy', async () => {
  const { mod, mini } = await loadCloudV2Module();
  const store = mod.createCloudV2Store({ bridge: null });
  const controller = mod.createSwitchTransactionController(store, {});

  store.applySnapshot({
    signedIn: true,
    credits: { remaining: 1240, quota: 2000, resetDays: 12 },
    connections: [
      { connectionId: 'conn-p', kind: 'primary-cloud', origin: 'https://wisle.net', userId: 'u1', spaceId: 'sp1', displayName: 'Wisle 云端' },
      { connectionId: 'conn-oc', kind: 'other-cloud', origin: 'https://shanghai.acme.internal', userId: 'u1', spaceId: 'sp2', displayName: '自建云 · 上海' },
    ],
    devices: [
      { deviceId: 'dev-mbp', name: 'MacBook Pro', online: true, current: true },
      { deviceId: 'dev-mini', name: 'chisa的Mac mini', online: false, current: false },
    ],
  });

  // 1. Trigger starts collapsed (aria-expanded='false')
  let triggerTree = mini.renderTree(
    mini.React.createElement(mod.ComposerTargetTrigger, { store, sessionId: 'sess-1', displayName: '鱼鱼' }),
  );
  assert.equal(triggerTree.props['aria-expanded'], 'false');
  assert.ok(mini.collectText(triggerTree).includes('本机'));

  // 2. Click opens primary popover; aria-expanded becomes 'true'
  const clickEvent = {
    stopPropagation() {},
    currentTarget: { getBoundingClientRect: () => ({ left: 120, top: 620, bottom: 644 }) },
  };
  triggerTree.props.onClick(clickEvent);
  assert.deepEqual({ ...store.getState().targetMenuAnchorRect }, { left: 120, top: 620, bottom: 644 });
  triggerTree = mini.renderTree(
    mini.React.createElement(mod.ComposerTargetTrigger, { store, sessionId: 'sess-1', displayName: '鱼鱼' }),
  );
  assert.equal(triggerTree.props['aria-expanded'], 'true');

  // 3. Render Fig 4 minimalist primary popover: localized subtitle, multi-cloud cascade, NO credit/settings bloat
  const popTree = mini.renderTree(mini.React.createElement(mod.TargetSwitcherPopover, { store, controller }));
  const popText = mini.collectText(popTree);
  assert.ok(popText.includes('本机'));
  assert.ok(popText.includes('工作树'));
  assert.equal(popText.includes('Worktree'), false, 'must NOT expose raw English Worktree subtitle');
  assert.ok(popText.includes('移到云端'));
  assert.ok(popText.includes('移到其他设备'));
  assert.equal(popText.includes('移至其他云端'), false, 'multi-cloud belongs inside the 移到云端 cascade submenu');
  assert.equal(popText.includes('点数明细'), false, 'quick switcher must NOT contain credit footer');
  assert.equal(popText.includes('账号、云端与设备'), false, 'quick switcher must NOT contain settings link');

  // 3b. Opening cascading 'clouds' submenu shows both Wisle Cloud and external cloud
  store.setActiveSubmenu('clouds');
  const cloudsSubTree = mini.renderTree(mini.React.createElement(mod.TargetSwitcherPopover, { store, controller }));
  const cloudsSubEl = mini.findAll(cloudsSubTree, (n) => n.props?.['data-dshc-popover'] === 'submenu')[0];
  assert.ok(cloudsSubEl, 'clouds submenu must open when >1 cloud destination exists');
  const cloudsSubText = mini.collectText(cloudsSubEl);
  assert.ok(cloudsSubText.includes('Wisle 云端'));
  assert.ok(cloudsSubText.includes('自建云 · 上海'));

  // 4. Open cascading 'devices' submenu -> Fig 4 collapsible '离线 1' toggle expands disabled offline peer
  store.setActiveSubmenu('devices');
  let subTree = mini.renderTree(mini.React.createElement(mod.TargetSwitcherPopover, { store, controller }));
  let subEl = mini.findAll(subTree, (n) => n.props?.['data-dshc-popover'] === 'submenu')[0];
  assert.ok(subEl, 'devices submenu must open');
  const toggleBtn = mini.findAll(subEl, (n) => n.props?.['data-dshc-action'] === 'toggle-offline-peers')[0];
  assert.ok(toggleBtn, 'offline peers must collapse behind 离线 N toggle');
  assert.equal(toggleBtn.props['aria-expanded'], 'false');
  const toggleText = mini.collectText(toggleBtn);
  assert.ok(toggleText.includes('离线') && toggleText.includes('1'), `expected 离线 + 1, got: ${toggleText}`);

  // Expand offline peer toggle inside same hook instance
  const rootInstance = mini.mount(mod.TargetSwitcherPopover, { store, controller });
  const mountedToggle = mini.findAll(rootInstance.tree, (n) => n.props?.['data-dshc-action'] === 'toggle-offline-peers')[0];
  mountedToggle.props.onClick({ stopPropagation() {} });
  rootInstance.rerender({ store, controller });
  const expandedSubEl = mini.findAll(rootInstance.tree, (n) => n.props?.['data-dshc-popover'] === 'submenu')[0];
  const disabledPeers = mini.findAll(expandedSubEl, (n) => n.tag === 'button' && n.props.disabled === true);
  assert.equal(disabledPeers.length, 1);
  assert.ok(mini.collectText(disabledPeers[0]).includes('chisa的Mac mini'));

  // 4b. When 0 peers exist, '移到其他设备' is completely hidden
  store.applySnapshot({
    devices: [{ deviceId: 'dev-mbp', name: 'MacBook Pro', online: true, current: true }],
  });
  const noPeerPopText = mini.collectText(
    mini.renderTree(mini.React.createElement(mod.TargetSwitcherPopover, { store, controller })),
  );
  assert.equal(noPeerPopText.includes('移到其他设备'), false, 'must hide 移到其他设备 when 0 peers exist');

  // 5. Click trigger AGAIN -> closes popover (strict click-again-to-close)
  triggerTree.props.onClick(clickEvent);
  assert.equal(store.getState().targetMenuOpen, false);
  triggerTree = mini.renderTree(
    mini.React.createElement(mod.ComposerTargetTrigger, { store, sessionId: 'sess-1', displayName: '鱼鱼' }),
  );
  assert.equal(triggerTree.props['aria-expanded'], 'false');

  // 6. Hero mode shows 本机 / 云端 (without 移到 prefix)
  const heroTrigger = mini.renderTree(
    mini.React.createElement(mod.ComposerTargetTrigger, { store, sessionId: null, mode: 'hero' }),
  );
  heroTrigger.props.onClick(clickEvent);
  const heroPopText = mini.collectText(
    mini.renderTree(mini.React.createElement(mod.TargetSwitcherPopover, { store, controller })),
  );
  assert.ok(heroPopText.includes('云端'));
  assert.equal(heroPopText.includes('移到云端'), false, 'Hero mode must not use 移到 prefix');

  controller.dispose();
});

test('SwitchTransactionController enforces Invariants I1-I5: awaits hydration before ui_hydrated ack, tab switch and retirement, without floating notices on success or failure', async () => {
  const { mod } = await loadCloudV2Module();
  const responds = [];
  const activatedTabs = [];
  const retiredTabs = [];

  const bridge = {
    transferStart: async () => ({ ok: true, opId: 'op-hyd-1', state: 'SWITCHING' }),
    transferRespond: async (payload) => {
      responds.push(payload);
      return { ok: true };
    },
    transferCancel: async () => ({ ok: true }),
    transferRecover: async () => ({ ok: true }),
    onStateChanged: () => () => {},
  };

  // --- Case A: Hydration FAILS with openState === 'error' -> ZERO a success notice ---
  const storeFail = mod.createCloudV2Store({ bridge });
  const ctrlFail = mod.createSwitchTransactionController(storeFail, {
    retainSession: () => ({
      ready: Promise.resolve({
        session: { getSnapshot: () => ({ openState: 'error', openError: { code: 'E_BROKEN' }, modelSelection: null }) },
        boundTargetKey: 'tk-cloud',
        boundClientSessionKey: 'sess-cloud-1',
        appliedSeq: 10,
      }),
    }),
    resolveTargetCatalog: async () => ({ status: 'ready', models: [{ id: 'deepseek-r1-cloud' }], defaultModelId: 'deepseek-r1-cloud' }),
    activateSessionTab: (sid) => activatedTabs.push(sid),
    retireSessionTab: (sid) => retiredTabs.push(sid),
  });

  await ctrlFail.processTransferRecord({
    opId: 'op-fail-1',
    entityId: 'bot-yuyu',
    entityKind: 'bot',
    state: 'AWAITING_HYDRATION',
    dstTarget: { kind: 'primary-cloud', targetKey: 'tk-cloud', displayName: 'Wisle 云端' },
    pendingPrompt: {
      stage: 'ui_hydrated',
      nonce: 'a'.repeat(32),
      targetKey: 'tk-cloud',
      clientSessionKey: 'sess-cloud-1',
      targetThroughSeq: 10,
    },
  });

  assert.equal(responds.length, 1);
  assert.equal(responds[0].stage, 'ui_hydrated');
  assert.equal(responds[0].hydrated, false, 'openState=error must fail hydration');
  assert.equal(responds[0].errorCode, 'HYDRATION_SESSION_OPEN_FAILED');
  assert.equal('toast' in storeFail.getState(), false);
  assert.equal(activatedTabs.length, 0, 'MUST NOT switch tab when hydration failed');
  ctrlFail.dispose();

  // --- Case B: Full verified hydration -> ui_hydrated ack -> COMMITTED -> destination selection + tab retirement ---
  responds.length = 0;
  const storeOk = mod.createCloudV2Store({ bridge });
  const ctrlOk = mod.createSwitchTransactionController(storeOk, {
    retainSession: () => ({
      ready: Promise.resolve({
        session: { getSnapshot: () => ({ openState: 'open', openError: null, modelSelection: { next: 'deepseek-r1-cloud' } }) },
        boundTargetKey: 'tk-cloud',
        boundClientSessionKey: 'sess-cloud-2',
        appliedSeq: 15,
      }),
    }),
    resolveTargetCatalog: async () => ({ status: 'ready', models: [{ id: 'deepseek-r1-cloud' }], defaultModelId: 'deepseek-r1-cloud' }),
    activateSessionTab: (sid) => activatedTabs.push(sid),
    retireSessionTab: (sid) => retiredTabs.push(sid),
  });

  await ctrlOk.processTransferRecord({
    opId: 'op-ok-1',
    entityId: 'bot-yuyu',
    entityKind: 'bot',
    state: 'AWAITING_HYDRATION',
    sourceSessionId: 'sess-local-1',
    targetSessionId: 'sess-cloud-2',
    dstTarget: { kind: 'primary-cloud', targetKey: 'tk-cloud', displayName: 'Wisle 云端' },
    pendingPrompt: {
      stage: 'ui_hydrated',
      nonce: 'b'.repeat(32),
      targetKey: 'tk-cloud',
      clientSessionKey: 'sess-cloud-2',
      targetThroughSeq: 12,
    },
  });

  assert.equal(responds.length, 1);
  assert.equal(responds[0].hydrated, true);
  assert.equal(responds[0].resolvedModelId, 'deepseek-r1-cloud');
  assert.equal(responds[0].appliedSeq, 15);
  assert.equal('toast' in storeOk.getState(), false);

  // Intermediate WAL_STATES.COMMITTED MUST NOT trigger a success notice or tab switch (Invariant I1)!
  await ctrlOk.processTransferRecord({
    opId: 'op-ok-1',
    entityId: 'bot-yuyu',
    entityKind: 'bot',
    state: 'COMMITTED',
    destinationVerified: false,
    sourceSessionId: 'sess-local-1',
    targetSessionId: 'sess-cloud-2',
    dstTarget: { kind: 'primary-cloud', targetKey: 'tk-cloud', displayName: 'Wisle 云端' },
  });
  assert.equal(activatedTabs.length, 0, 'Intermediate COMMITTED must NEVER switch tab');
  assert.equal('toast' in storeOk.getState(), false);

  // Now main confirms post-hydration COMPLETED with destinationVerified: true
  await ctrlOk.processTransferRecord({
    opId: 'op-ok-1',
    entityId: 'bot-yuyu',
    entityKind: 'bot',
    state: 'COMPLETED',
    destinationVerified: true,
    sourceSessionId: 'sess-local-1',
    targetSessionId: 'sess-cloud-2',
    dstTarget: { kind: 'primary-cloud', targetKey: 'tk-cloud', displayName: 'Wisle 云端' },
  });

  assert.deepEqual(activatedTabs, ['sess-cloud-2']);
  assert.deepEqual(retiredTabs, ['sess-local-1']);
  assert.equal(storeOk.getState().entityTargets['sess-cloud-2'].targetKey, 'tk-cloud');
  assert.equal(Object.keys(storeOk.getState().issues).length, 0);
  assert.equal('toast' in storeOk.getState(), false);
  ctrlOk.dispose();
});

test('End-to-end cloud-v2-ipc + Harness SessionBinding contract: top-level pendingPrompt merge, real retain(target, opts) + release(), modelDirectories inject, real getCredits {balance, ledger}, and unloaded credits guard', async () => {
  const { mod, mini } = await loadCloudV2Module();
  const retainCalls = [];
  const releaseCalls = [];
  const catalogRefreshes = [];
  const respondPayloads = [];
  let stateChangedListener = null;

  const fakeBridge = {
    getState: async () => ({
      available: true,
      primaryOrigin: 'https://wisle.net',
      connections: [
        { connectionId: 'conn-p', kind: 'primary-cloud', origin: 'https://wisle.net', userId: 'u1', spaceId: 'sp1', displayName: 'Wisle 云端', targetKey: 'tk-cloud' },
      ],
      activeTransfers: [],
    }),
    listTargets: async () => ([
      { targetKey: 'tk-cloud', connectionId: 'conn-p', kind: 'primary-cloud', spaceId: 'sp1', displayName: 'Wisle 云端', gatewayOrigin: 'http://127.0.0.1:41000', gatewayToken: 'tok' },
    ]),
    // Simulate delayed getCredits returning real CreditsBalanceSchema + CreditsLedgerSchema
    getCredits: async () => ({
      ok: true,
      connectionId: 'conn-p',
      balance: {
        currency: 'milliCredits',
        cycleGrantRemaining: 1_240_000,
        prepaidRemaining: 0,
        heldMilliCredits: 0,
        totalAvailable: 1_240_000,
        frozen: false,
      },
      ledger: {
        entries: [
          { id: 'le-1', account: 'grant', amountSigned: -18000, opId: 'op-prev', reason: 'cloud_turn', createdAtMs: 1700000000000 },
        ],
      },
    }),
    transferRespond: async (p) => { respondPayloads.push(p); return { ok: true }; },
    onStateChanged: (fn) => { stateChangedListener = fn; return () => { stateChangedListener = null; }; },
  };

  // 1. Before getCredits resolves, signedIn=true with unloaded credits MUST NOT trigger S9 or disable 移至云端
  const unloadedStore = mod.createCloudV2Store({ bridge: null });
  unloadedStore.applySnapshot({
    signedIn: true,
    connections: [{ connectionId: 'conn-p', kind: 'primary-cloud', origin: 'https://wisle.net', userId: 'u1', spaceId: 'sp1', displayName: 'Wisle 云端' }],
  });
  assert.equal(unloadedStore.getState().credits.loaded, false);
  const noS9 = mini.renderTree(
    mini.React.createElement(mod.ComposerStatusStrip, {
      store: unloadedStore,
      controller: mod.createSwitchTransactionController(unloadedStore, {}),
      sessionId: 'sess-1',
      sessionTarget: { kind: 'primary-cloud' },
    }),
  );
  assert.equal(noS9, null, 'Unloaded credits MUST NOT falsely trigger S9 0-credit strip');

  // 2. Real Cordis apply(ctx) with Harness SessionBinding + modelDirectories + top-level pendingPrompt
  assert.ok(mod.inject.includes('modelDirectories'), 'Wait for the modelDirectories service before activating');
  assert.equal(mod.inject.includes('settings'), false, 'A missing dependency would suspend the whole plugin');
  assert.equal(mod.inject.includes('modelCatalog'), false, 'Must NOT inject nonexistent modelCatalog');

  const registeredSlots = [];
  const disposeFns = [];
  const handlers = new Map();
  const fakeCtx = {
    on: (name, handler) => handlers.set(name, handler),
    slots: {
      inject: (slotName, fn) => { registeredSlots.push(slotName); fn(); return () => {}; },
      register: () => () => {},
    },
    sessions: {
      list: {
        getSnapshot: () => ({
          byId: {
            'sess-cloud-real': {
              id: 'sess-cloud-real',
              clientSessionKey: 'csk-cloud-real',
              target: { targetKey: 'tk-cloud', kind: 'primary-cloud', displayName: 'Wisle 云端' },
            },
          },
        }),
      },
      retain(target, options) {
        retainCalls.push({ target, options });
        assert.ok(options && typeof options.source === 'string', 'retain() MUST pass options.source');
        return {
          sessionId: target,
          release() { releaseCalls.push(target); },
          ready: Promise.resolve({
            sessionId: target,
            boundTargetKey: 'tk-cloud',
            boundClientSessionKey: target,
            session: {
              getSnapshot: () => ({ openState: 'open', openError: null }),
              projections: {
                faceOf: (key) => (key === 'modelSelection'
                  ? { getSnapshot: () => ({ next: { provider: 'deepseek-account', model: 'deepseek-r1-cloud' } }) }
                  : null),
              },
            },
            eventSource: {
              getSnapshot: () => ({
                entries: [
                  { type: 'event', event: { seq: 11 } },
                  { type: 'transient', event: { seq: 999 } },
                  { type: 'event', event: { seq: 14 } },
                ],
              }),
            },
            ctx: {},
          }),
        };
      },
    },
    modelDirectories: (() => {
      // Faithful async ModelCatalogDirectory state machine: idle -> loading -> ready
      const stateByTarget = new Map();
      return {
        getCatalogSnapshot: (tk) => stateByTarget.get(tk) ?? { status: 'idle', models: [], defaultModelId: null, hasModel: () => false },
        async loadTargetCatalog(tk) {
          catalogRefreshes.push(tk);
          stateByTarget.set(tk, { status: 'loading', models: [], defaultModelId: null, hasModel: () => false });
          await new Promise((r) => setTimeout(r, 5));
          const readySnap = {
            status: 'ready',
            models: [{ id: 'deepseek-r1-cloud' }],
            defaultModelId: 'deepseek-r1-cloud',
            hasModel: (id) => id === 'deepseek-r1-cloud',
            targetKey: tk,
          };
          stateByTarget.set(tk, readySnap);
          return readySnap;
        },
        async refreshTargetCatalog(tk) {
          return await this.loadTargetCatalog(tk);
        },
      };
    })(),
    uiWorkspace: {
      activeSessionId: { getSnapshot: () => 'sess-cloud-real' },
      openSession: () => {},
      closeTab: () => {},
    },
    effect: (fn) => { disposeFns.push(fn()); },
  };

  // Wire fake window.shell.cloudV2 and run apply(fakeCtx)
  const { mod: mod2, sandbox: sb2 } = await loadCloudV2Module({
    window: { innerWidth: 1280, innerHeight: 800, shell: { cloudV2: fakeBridge } },
  });
  mod2.apply(fakeCtx);
  assert.equal(typeof handlers.get('workspace/resolve-saved-session'), 'function');
  await new Promise((r) => setTimeout(r, 15));

  // Broadcast realistic cloud-v2-ipc.js payload: listTransfersForUi() entry WITHOUT nested pendingPrompt,
  // plus TOP-LEVEL `transferEvent` and `pendingPrompt`!
  stateChangedListener({
    stateSeq: 2,
    trigger: 'transfer:AWAITING_HYDRATION_PRE_COMMIT',
    activeTransfers: [
      {
        opId: 'op-real-1',
        entityId: 'bot-yuyu',
        entityKind: 'bot',
        state: 'AWAITING_HYDRATION_PRE_COMMIT',
        dstTargetKey: 'tk-cloud',
      },
    ],
    transferEvent: {
      opId: 'op-real-1',
      entityId: 'bot-yuyu',
      entityKind: 'bot',
      state: 'AWAITING_HYDRATION_PRE_COMMIT',
      destinationVerified: false,
    },
    pendingPrompt: {
      opId: 'op-real-1',
      stage: 'ui_hydrated',
      nonce: 'f'.repeat(32),
      targetKey: 'tk-cloud',
      clientSessionKey: 'csk-cloud-real',
      targetThroughSeq: 14,
    },
  });
  await new Promise((r) => setTimeout(r, 20));

  assert.equal(retainCalls.length, 1);
  assert.equal(retainCalls[0].options.source, 'controllerOperation');
  assert.deepEqual(catalogRefreshes, ['tk-cloud']);
  assert.equal(respondPayloads.length, 1);
  assert.equal(respondPayloads[0].stage, 'ui_hydrated');
  assert.equal(respondPayloads[0].hydrated, true);
  assert.equal(respondPayloads[0].appliedSeq, 14, 'Must compute durable max seq=14 and ignore transient seq=999');
  assert.equal(respondPayloads[0].resolvedModelId, 'deepseek-r1-cloud');
  assert.equal(releaseCalls.length, 0, 'The destination must stay retained until activation');
  stateChangedListener({
    stateSeq: 3, activeTransfers: [],
    transferEvent: {
      opId: 'op-real-1', entityId: 'bot-yuyu', entityKind: 'bot', state: 'COMPLETED',
      targetClientSessionKey: 'csk-cloud-real', dstTargetKey: 'tk-cloud', destinationVerified: true,
    },
  });
  assert.deepEqual(releaseCalls, ['csk-cloud-real']);

  for (const d of disposeFns) d?.();
  assert.equal(sb2.__DSH_CLOUD_V2_SWITCH__, undefined);
});

test('S6 T2 external-cloud consent modal wires nonce approval/rejection and blocks on git secret detection', async () => {
  const { mod, mini } = await loadCloudV2Module();
  const consentResponses = [];
  const store = mod.createCloudV2Store({
    bridge: {
      transferRespond: async (p) => { consentResponses.push(p); return { ok: true }; },
    },
  });
  const controller = mod.createSwitchTransactionController(store, {});

  // 1. Trigger trust_consent prompt with clean git scan -> approve button enabled
  await controller.processTransferRecord({
    opId: 'op-t2-1',
    entityId: 'bot-yuyu',
    entityKind: 'bot',
    state: 'AWAITING_CONSENT',
    dstTarget: { kind: 'other-cloud', origin: 'https://shanghai.acme.internal', displayName: '自建云 · 上海' },
    pendingPrompt: {
      stage: 'trust_consent',
      nonce: 'c'.repeat(32),
      audit: { scanned: true, eventCount: 10, redactionCount: 3, fileCount: 14, attachmentCount: 0 },
    },
  });

  let modalTree = mini.renderTree(mini.React.createElement(mod.CloudV2ModalHost, { store, controller }));
  const text = mini.collectText(modalTree);
  assert.ok(text.includes('切换到外部云端'));
  assert.ok(text.includes('已隐藏 3 处访问密钥'));
  const approveBtn = mini.findAll(modalTree, (n) => n.props?.['data-dshc-action'] === 'consent-approve')[0];
  assert.equal(Boolean(approveBtn.props.disabled), false);
  await approveBtn.props.onClick();
  assert.equal(consentResponses.length, 1);
  assert.equal(consentResponses[0].stage, 'trust_consent');
  assert.equal(consentResponses[0].nonce, 'c'.repeat(32));
  assert.equal(consentResponses[0].approved, true);

  // 2. Trigger trust_consent with gitSecretBlocked=true -> approve button disabled
  store.openModal({
    kind: 'external-confirm',
    opId: 'op-t2-2',
    nonce: 'd'.repeat(32),
    displayName: '鱼鱼',
    targetCloud: { name: '自建云 · 上海', origin: 'https://shanghai.acme.internal', trust: '外部云端' },
    audit: { gitSecretBlocked: true, gitSecretLocation: 'config/deploy.yml 第 18 行' },
  });
  modalTree = mini.renderTree(mini.React.createElement(mod.CloudV2ModalHost, { store, controller }));
  const blockedApprove = mini.findAll(modalTree, (n) => n.props?.['data-dshc-action'] === 'consent-approve')[0];
  assert.equal(blockedApprove.props.disabled, true, 'git secret block must disable proceed button');
  assert.ok(mini.collectText(modalTree).includes('config/deploy.yml 第 18 行'));

  controller.dispose();
});

test('S7 offline pill, S9 0-credit escape hatch (cold-snapshot & v1 fallback), S10 CONFIRMING, S11 COMMITTED_UNHEALTHY, and S12 Force-Takeover Fork & restricted bot', async () => {
  const { mod, mini } = await loadCloudV2Module();
  const startCalls = [];
  const recoverCalls = [];
  const store = mod.createCloudV2Store({
    bridge: {
      transferStart: async (p) => { startCalls.push(p); return { ok: true, opId: 'op-escape-1' }; },
      transferRecover: async (p) => {
        recoverCalls.push(p);
        if (p.action === 'forceTakeoverFork') return { ok: true, forkedEntityId: 'bot-yuyu-fork' };
        return { ok: true, destinationVerified: true, entry: { opId: p.opId, state: 'COMPLETED' } };
      },
    },
  });
  const controller = mod.createSwitchTransactionController(store, {});

  // S7: Offline peer renders calm muted pill (never red error)
  const s7Tree = mini.renderTree(
    mini.React.createElement(mod.ComposerStatusStrip, {
      store,
      controller,
      sessionId: 'sess-peer',
      sessionTarget: { kind: 'peer-device', displayName: 'chisa的Mac mini', online: false },
    }),
  );
  assert.ok(mini.collectText(s7Tree).includes('chisa的Mac mini 当前离线 · 仅可查看已缓存的对话记录'));

  // S9: 0-credit lossless cold-snapshot escape strip -> clicking [切回本机继续] calls transferStart({ coldExport: true })
  store.applySnapshot({
    signedIn: true,
    credits: { remaining: 0, quota: 2000, coldExportSupported: true },
    connections: [{ connectionId: 'conn-p', kind: 'primary-cloud', origin: 'https://wisle.net', userId: 'u1', spaceId: 'sp1', displayName: 'Wisle 云端' }],
  });
  const s9Tree = mini.renderTree(
    mini.React.createElement(mod.ComposerStatusStrip, {
      store,
      controller,
      sessionId: 'bot-yuyu',
      entityKind: 'bot',
      sessionTarget: { kind: 'primary-cloud', connectionId: 'conn-p', displayName: 'Wisle 云端' },
    }),
  );
  const escapeBtn = mini.findAll(s9Tree, (n) => n.props?.['data-dshc-action'] === 'escape-to-local')[0];
  assert.ok(escapeBtn, 'S9 cold-snapshot must expose [切回本机继续]');
  await escapeBtn.props.onClick();
  assert.equal(startCalls.length, 1);
  assert.equal(startCalls[0].coldExport, true);
  assert.equal(startCalls[0].dstTarget.connectionId, 'local');

  // S9 legacy v1 server variant (coldExportSupported: false)
  store.applySnapshot({ credits: { remaining: 0, quota: 2000, coldExportSupported: false } });
  store.setEntityLifecycle('bot-yuyu', { lifecycle: 'ACTIVE' });
  const s9LegacyTree = mini.renderTree(
    mini.React.createElement(mod.ComposerStatusStrip, {
      store,
      controller,
      sessionId: 'bot-yuyu',
      sessionTarget: { kind: 'primary-cloud', connectionId: 'conn-p', displayName: 'Wisle 云端' },
    }),
  );
  assert.ok(mini.collectText(s9LegacyTree).includes('补充点数'));

  // S10: unknown ownership only allows reconciliation. A confirmed receipt unlocks recovery.
  store.applySnapshot({ credits: { remaining: 1240, quota: 2000, coldExportSupported: true } });
  store.setEntityLifecycle('bot-yuyu', { lifecycle: 'CONFIRMING', opId: 'op-conf-1' });
  const s10Tree = mini.renderTree(
    mini.React.createElement(mod.ComposerStatusStrip, {
      store,
      controller,
      sessionId: 'bot-yuyu',
      displayName: '鱼鱼',
      sessionTarget: { kind: 'local' },
    }),
  );
  assert.ok(mini.collectText(s10Tree).includes('正在确认切换结果…'));
  assert.equal(mini.findAll(s10Tree, (n) => ['return-to-local', 'open-force-takeover'].includes(n.props?.['data-dshc-action'])).length, 0);
  store.setEntityLifecycle('bot-yuyu', { lifecycle: 'COMMITTED_UNHEALTHY', opId: 'op-conf-1', transfer: { canFork: true, canReturn: true } });
  const recoveryTree = mini.renderTree(
    mini.React.createElement(mod.ComposerStatusStrip, {
      store,
      controller,
      sessionId: 'bot-yuyu',
      displayName: '鱼鱼',
      sessionTarget: { kind: 'local' },
    }),
  );
  assert.equal(mini.findAll(recoveryTree, (n) => n.props?.['data-dshc-action'] === 'return-to-local').length, 1);
  const openForkBtn = mini.findAll(recoveryTree, (n) => n.props?.['data-dshc-action'] === 'open-force-takeover')[0];
  openForkBtn.props.onClick();
  assert.equal(store.getState().activeModal?.kind, 'force-takeover');

  const s12Tree = mini.renderTree(mini.React.createElement(mod.CloudV2ModalHost, { store, controller }));
  const confirmForkBtn = mini.findAll(s12Tree, (n) => n.props?.['data-dshc-action'] === 'confirm-force-fork')[0];
  confirmForkBtn.props.onClick();
  await new Promise((r) => setTimeout(r, 0));
  assert.equal(recoverCalls.at(-1).action, 'forceTakeoverFork');
  assert.equal(store.getState().entityLifecycles['bot-yuyu'].lifecycle, 'REMOTE_OWNED');

  // S11: COMMITTED_UNHEALTHY strip exposes retryActivation & returnToLocal
  store.setEntityLifecycle('bot-yuyu', { lifecycle: 'COMMITTED_UNHEALTHY', opId: 'op-unh-1' });
  const s11Tree = mini.renderTree(
    mini.React.createElement(mod.ComposerStatusStrip, {
      store,
      controller,
      sessionId: 'bot-yuyu',
      sessionTarget: { kind: 'local' },
    }),
  );
  assert.ok(mini.collectText(s11Tree).includes('已提交切换，正在等待目标环境就绪'));
  assert.equal(mini.findAll(s11Tree, (n) => ['return-to-local', 'open-force-takeover'].includes(n.props?.['data-dshc-action'])).length, 0);
  const retryActBtn = mini.findAll(s11Tree, (n) => n.props?.['data-dshc-action'] === 'retry-activation')[0];
  retryActBtn.props.onClick();
  await new Promise((r) => setTimeout(r, 0));
  assert.equal(recoverCalls.at(-1).action, 'retryActivation');

  // S12 active-notification teammate preflight block (verify zero 'Webhook' jargon!)
  const blockedRes = await controller.switchEntity({
    entityId: 'bot-duojiao',
    entityKind: 'bot',
    displayName: '剁椒鱼头',
    srcTarget: { kind: 'local' },
    dstTarget: { kind: 'primary-cloud' },
    botAutomationState: { enabledWebhooks: 1, activeImRoutes: 1 },
  });
  assert.equal(blockedRes.ok, false);
  assert.equal(blockedRes.state, 'BLOCKED_AUTOMATION');
  assert.equal(store.getState().activeModal, null);
  const blockedStrip = mini.renderTree(mini.React.createElement(mod.ComposerStatusStrip, {
    store, controller, entityId: 'bot-duojiao', entityKind: 'bot', sessionId: 'home-1',
  }));
  assert.equal(mini.findAll(blockedStrip, (n) => n.props?.['data-dshc-issue'] === 'bot-duojiao').length, 1);
  const restrictedText = mini.collectText(blockedStrip);
  assert.ok(restrictedText.includes('1 条外部消息渠道（已连接）'));
  assert.equal(restrictedText.includes('Webhook'), false, 'UI must never leak Webhook jargon');
  assert.ok(restrictedText.includes('1 项实时外部通知（运行中）'));

  // S5 an inline issue only refers to a confirmed refund and a known reason.
  const codes = ['CLOUD_TIMEOUT', 'CLOUD_OFFLINE', 'UNKNOWN_FROM_UPSTREAM'];
  const attempts = [];
  const storeFailMsg = mod.createCloudV2Store({
    bridge: {
      transferStart: async ({ opId }) => {
        attempts.push(opId);
        return {
          ok: false,
          state: 'ROLLED_BACK',
          code: codes.shift(),
          message: 'https://internal.invalid/data?account=private',
          refundReceiptId: attempts.length === 1 ? 'rf_123' : null,
          destinationVerified: false,
        };
      },
    },
  });
  storeFailMsg.applySnapshot({ connections: [{ connectionId: 'one', kind: 'primary-cloud', spaceId: 'sp1' }] });
  const ctrlFailMsg = mod.createSwitchTransactionController(storeFailMsg, {});
  await ctrlFailMsg.switchEntity({
    entityId: 'bot-yuyu',
    entityKind: 'bot',
    srcTarget: { kind: 'local' },
    dstTarget: { kind: 'primary-cloud' },
  });
  const failure = storeFailMsg.getState().issues['bot-yuyu'];
  assert.ok(failure.text.includes('未扣除点数'));
  assert.ok(failure.text.includes('云端沙箱响应超时'));
  assert.equal(typeof failure.retry, 'function');
  assert.doesNotMatch(failure.text, /private/);
  await failure.retry();
  const offline = storeFailMsg.getState().issues['bot-yuyu'];
  assert.match(offline.text, /检查网络/);
  assert.doesNotMatch(offline.text, /private|未扣除点数/);
  await offline.retry();
  const unknown = storeFailMsg.getState().issues['bot-yuyu'];
  assert.match(unknown.text, /检查连接/);
  assert.doesNotMatch(unknown.text, /private|未扣除点数|UNKNOWN_FROM_UPSTREAM/);
  assert.equal(new Set(attempts).size, 3);
  assert.equal('toast' in storeFailMsg.getState(), false);
  ctrlFailMsg.dispose();

  controller.dispose();
});

test('S8 Settings panel renders credits, collapsible ledger, devices, and external clouds; compiled bundle passes ModuleLoader & CSS hygiene checks', async () => {
  const { mod, mini } = await loadCloudV2Module();
  const store = mod.createCloudV2Store({ bridge: null });
  store.applySnapshot({
    signedIn: true,
    user: { id: 'u1', email: 'chisa@wisle.ai' },
    credits: { remaining: 1240, quota: 2000, resetDays: 12, planLabel: 'Pro 会员' },
    ledgerEntries: [
      { id: 'l1', time: '今天 14:22', desc: 'Wisle 云端对话', delta: '-18', status: '已结算' },
    ],
    devices: [{ deviceId: 'dev-1', name: 'MacBook Pro', online: true, current: true }],
    connections: [
      { connectionId: 'oc-1', kind: 'other-cloud', origin: 'https://shanghai.acme.internal', userId: 'u1', spaceId: 'sp1', displayName: '自建云 · 上海' },
    ],
  });

  const tree = mini.renderTree(mini.React.createElement(mod.CloudV2SettingsSection, { store }));
  const text = mini.collectText(tree);
  assert.ok(text.includes('主云端与订阅点数'));
  assert.ok(text.includes('1,240 / 2,000 点'));
  assert.ok(text.includes('Wisle 云端对话'));
  assert.ok(text.includes('MacBook Pro'));
  assert.ok(text.includes('自建云 · 上海'));

  // CSS hygiene: strictly scoped, zero bare :not([data-dsh-skin]), reduced-motion & focus-visible support
  const css = fs.readFileSync(path.join(PLUGIN_ROOT, 'src', 'client', 'cloud-v2.css'), 'utf8');
  assert.equal(css.includes(':not([data-dsh-skin])'), false, 'CSS must not use bare :not([data-dsh-skin])');
  assert.ok(css.includes('font-variant-numeric: tabular-nums'), 'CSS must enforce tabular-nums');
  assert.ok(css.includes('prefers-reduced-motion: reduce'), 'CSS must respect prefers-reduced-motion');
  assert.ok(css.includes(':focus-visible'), 'CSS must provide keyboard focus-visible rings');

  assert.equal('toast' in store.getState(), false);
  assert.equal('showToast' in store, false);
  assert.equal('CloudV2Toast' in mod, false);
  assert.doesNotMatch(css, /dshc-toast/);
  const trigger = mini.renderTree(mini.React.createElement(mod.ComposerStatusStrip, { store, sessionId: 'other' }));
  assert.equal(mini.collectText(trigger), '');

  // Compiled bundle check
  const bundlePath = path.join(PLUGIN_ROOT, 'client', 'client.js');
  assert.ok(fs.existsSync(bundlePath), 'vendor/dsh-cloud-v2/client/client.js must be built');
  const bundle = fs.readFileSync(bundlePath, 'utf8');
  assert.ok(bundle.includes('window.__ModuleLoader__.load'));
  assert.ok(bundle.includes('"dsh-cloud-v2"'));
});

test('Harness session-controller preserves target and clientSessionKey across flattenLineage, manager entryCache/applyMutation, and service projectListNow', async () => {
  const lineagePath = path.join(REPO_ROOT, 'vendor', 'deepseek-harness', 'packages', 'api', 'session-controller', 'src', 'client', 'sessions', 'lineage.ts');
  const managerPath = path.join(REPO_ROOT, 'vendor', 'deepseek-harness', 'packages', 'api', 'session-controller', 'src', 'client', 'sessions', 'manager.ts');
  const servicePath = path.join(REPO_ROOT, 'vendor', 'deepseek-harness', 'packages', 'api', 'session-controller', 'src', 'client', 'sessions', 'service.ts');

  const built = await esbuild.build({
    entryPoints: [lineagePath],
    bundle: true,
    format: 'cjs',
    platform: 'node',
    target: ['node20'],
    write: false,
  });
  const mod = { exports: {} };
  vm.runInNewContext(`(function(module, exports) { ${built.outputFiles[0].text} })`, { console })(mod, mod.exports);

  const targetObj = { targetKey: 'tk-cloud-sp1', kind: 'primary-cloud', spaceId: 'sp1', displayName: 'Wisle 云端' };
  const rows = mod.exports.flattenLineage([
    {
      sessionId: 'sess-cloud-1',
      updatedAt: 1000,
      running: false,
      blank: false,
      agentAvailable: true,
      clientSessionKey: 'csk-cloud-1',
      target: targetObj,
    },
  ]);
  assert.equal(rows.length, 1);
  assert.equal(rows[0].clientSessionKey, 'csk-cloud-1');
  assert.deepEqual(rows[0].target, targetObj);

  const managerSrc = fs.readFileSync(managerPath, 'utf8');
  assert.ok(managerSrc.includes('prev.clientSessionKey === entry.clientSessionKey'));
  assert.ok(managerSrc.includes('prev.target === entry.target'));
  assert.ok(managerSrc.includes('mutation.summary.clientSessionKey !== undefined'));
  assert.ok(managerSrc.includes('mutation.summary.target !== undefined'));

  const serviceSrc = fs.readFileSync(servicePath, 'utf8');
  assert.ok(serviceSrc.includes("entry.clientSessionKey !== undefined ? { clientSessionKey: entry.clientSessionKey } : {}"));
  assert.ok(serviceSrc.includes("entry.target !== undefined ? { target: entry.target } : {}"));
});

test('Real Harness ModelDirectoryResolver.loadTargetCatalog & refreshTargetCatalog await real ModelCatalogDirectory per targetKey', async () => {
  const serviceTsPath = path.join(REPO_ROOT, 'vendor', 'deepseek-harness', 'packages', 'client', 'ui-model-selection', 'src', 'client', 'service.ts');
  const built = await esbuild.build({
    entryPoints: [serviceTsPath],
    bundle: true,
    format: 'cjs',
    platform: 'node',
    target: ['node20'],
    external: [
      '@deepseek-ai/cordis',
      '@deepseek-ai/dsh-client-store',
      '@deepseek-ai/dsh-util-values',
      '@deepseek-ai/dsh-client-product-analytics/client',
      '@deepseek-ai/dsh-api-session-controller/client',
      '@deepseek-ai/dsh-session/types',
      '@deepseek-ai/dsh-api-remotes/client',
      '@deepseek-ai/dsh-api-settings-controller/types',
    ],
    write: false,
  });

  let cloudFetchCount = 0;
  const ctxSandbox = {
    console,
    setTimeout,
    clearTimeout,
    __DSH_ENV_REGISTRY__: {
      get: (key) => (key === 'tk-cloud-real'
        ? {
            async fetchModelCatalog() {
              cloudFetchCount += 1;
              await new Promise((r) => setTimeout(r, 5));
              return {
                default: { provider: 'deepseek-account', model: `deepseek-r1-v${cloudFetchCount}` },
                groups: [
                  {
                    id: 'deepseek-account',
                    models: [
                      {
                        id: `deepseek-r1-v${cloudFetchCount}`,
                        name: `DeepSeek R1 v${cloudFetchCount}`,
                      },
                    ],
                  },
                ],
              };
            },
          }
        : null),
    },
  };
  ctxSandbox.globalThis = ctxSandbox;

  class FakeService {
    constructor(ctx) { this.ctx = ctx; }
  }
  function fakeCreateSnapshotStore(initial) {
    let val = initial;
    const subs = new Set();
    return {
      getSnapshot: () => val,
      set: (next) => { val = next; for (const s of subs) s(); },
      update: (fn) => { const draft = { ...val }; fn(draft); val = draft; for (const s of subs) s(); },
      subscribe: (fn) => { subs.add(fn); return () => subs.delete(fn); },
    };
  }
  class FakeWeakMapWithValues {
    constructor() { this.map = new WeakMap(); this.values = new Set(); }
    get(k) { return this.map.get(k); }
    set(k, v) { this.map.set(k, v); this.values.add(v); }
    delete(k) { const v = this.map.get(k); this.map.delete(k); if (v) this.values.delete(v); }
  }

  const mod = { exports: {} };
  vm.runInNewContext(`(function(require, module, exports) { ${built.outputFiles[0].text} })`, ctxSandbox)(
    (id) => {
      if (id === '@deepseek-ai/cordis') return { Service: FakeService };
      if (id === '@deepseek-ai/dsh-client-store') return { createSnapshotStore: fakeCreateSnapshotStore };
      if (id === '@deepseek-ai/dsh-util-values') return { WeakMapWithValues: FakeWeakMapWithValues };
      return {};
    },
    mod,
    mod.exports,
  );

  const fakeCordisCtx = {
    on: () => () => {},
    effect: () => () => {},
    sessions: { list: { getSnapshot: () => ({ byId: {} }) } },
    remote: {
      $on: () => () => {},
      models: {
        catalog: async () => ({
          ok: true,
          value: {
            default: { provider: 'local', model: 'deepseek-v3-local' },
            groups: [{ provider: 'local', models: [{ provider: 'local', model: 'deepseek-v3-local', name: 'Local V3' }] }],
          },
        }),
      },
    },
  };

  const resolver = new mod.exports.ModelDirectoryResolver(fakeCordisCtx);
  assert.equal(resolver.getCatalogSnapshot('tk-cloud-real').status, 'idle');

  const loaded = await resolver.loadTargetCatalog('tk-cloud-real');
  assert.equal(loaded.status, 'ready');
  assert.equal(loaded.defaultModelId, 'deepseek-r1-v1');
  assert.equal(loaded.hasModel('deepseek-r1-v1'), true);
  assert.equal(loaded.hasModel('deepseek-v3-local'), false, 'Cloud target catalog must NOT leak local models');

  const refreshed = await resolver.refreshTargetCatalog('tk-cloud-real');
  assert.equal(refreshed.status, 'ready');
  assert.equal(refreshed.defaultModelId, 'deepseek-r1-v2');
  assert.equal(cloudFetchCount, 2);
});

// Drive the controller through the same synchronous dispatch and asynchronous
// replies as the desktop bridge. No timer decides which intent wins.
async function quickSwitch(bridge) {
  const { mod } = await loadCloudV2Module();
  const local = { kind: 'local', connectionId: 'local', targetKey: 'local' };
  const cloud = { kind: 'primary-cloud', connectionId: 'account', spaceId: 'space', targetKey: 'cloud' };
  const req = { entityId: 'draft', srcTarget: local, dstTarget: cloud };
  const snapshot = { connections: [cloud], targets: [local, cloud], activeTransfers: [] };
  const opened = [], retired = [], released = [];
  const store = mod.createCloudV2Store({ bridge: {
    getState: async () => snapshot,
    transferRespond: async () => ({ ok: true }),
    ...bridge,
  } });
  store.applySnapshot(snapshot);
  const controller = mod.createSwitchTransactionController(store, {
    retainSession: (sid, { targetKey }) => ({
      ready: Promise.resolve({
        session: { getSnapshot: () => ({ openState: 'open', modelSelection: { next: 'model' } }) },
        boundTargetKey: targetKey, boundClientSessionKey: sid, appliedSeq: 10,
      }),
      release: () => released.push(sid),
    }),
    resolveTargetCatalog: async () => ({ status: 'ready', models: [{ id: 'model' }], defaultModelId: 'model' }),
    activateSessionTab: sid => opened.push(sid),
    retireSessionTab: sid => retired.push(sid),
  });
  const receipt = opId => ({
    opId, entityId: 'draft', entityKind: 'session', dstTargetKey: 'cloud', sourceSessionId: 'draft',
    targetClientSessionKey: 'destination', state: 'COMPLETED', destinationVerified: true,
  });
  const hydrate = opId => controller.processTransferRecord({
    ...receipt(opId), state: 'AWAITING_HYDRATION', destinationVerified: false,
    pendingPrompt: { stage: 'ui_hydrated', nonce: 'b'.repeat(32), targetKey: 'cloud',
      clientSessionKey: 'destination', targetThroughSeq: 10 },
  });
  return { store, controller, req, opened, retired, released, receipt, hydrate,
    current: () => store.getState().entityLifecycles.draft };
}

test('a double click starts one cancellable operation and a late cancel cannot overwrite the retry', async () => {
  const starts = [], cancel = Promise.withResolvers();
  const x = await quickSwitch({
    transferStart: ({ opId }) => {
      const response = Promise.withResolvers();
      starts.push({ opId, ...response });
      return response.promise;
    },
    transferCancel: () => cancel.promise,
  });
  const first = x.controller.switchEntity(x.req);
  assert.equal(x.current().transfer?.canCancel, true);
  assert.equal((await x.controller.switchEntity(x.req)).state, 'BUSY');
  assert.equal(starts.length, 1);
  const cancelling = x.controller.cancelTransfer(starts[0].opId, 'draft');
  starts[0].resolve({ ok: false, code: 'TRANSFER_CANCELLED' });
  assert.equal((await first).state, 'ABORTED');
  assert.equal(x.current().lifecycle, 'ACTIVE');
  const second = x.controller.switchEntity(x.req);
  cancel.resolve({ ok: false, code: 'TRANSFER_NOT_FOUND' });
  await cancelling;
  assert.equal(x.current().opId, starts[1].opId);
  assert.equal(x.store.getState().issues.draft, undefined);
  starts[1].resolve({ ok: false, state: 'ROLLED_BACK', code: 'SESSION_BUSY' });
  await second;
  assert.match(x.store.getState().issues.draft.text, /等待当前回复/);
  assert.equal(x.store.getState().activeModal, null);
});

test('a journal-free conflict releases the provisional lock without creating a phantom transfer', async () => {
  const x = await quickSwitch({
    transferStart: async () => ({ ok: false, code: 'ENTITY_TRANSFER_IN_PROGRESS' }),
    transferStatus: async ({ opId }) => ({ ok: true, opId, transfer: null }),
  });
  const result = await x.controller.switchEntity(x.req);
  assert.equal(result.ok, false);
  assert.equal(x.current().lifecycle, 'ACTIVE');
  assert.equal(typeof x.store.getState().issues.draft?.retry, 'function');
  assert.equal(x.store.getState().activeModal, null);
});

test('after losing a reply, only a matching verified receipt may activate the hydrated destination', async () => {
  const request = Promise.withResolvers();
  const x = await quickSwitch({
    transferStart: () => request.promise,
    transferStatus: async ({ opId }) => ({ ok: true, opId, transfer: x.receipt(opId) }),
  });
  const switching = x.controller.switchEntity(x.req);
  const { opId } = x.current();
  await x.hydrate(opId);
  request.reject(new Error('reply dropped'));
  const outcome = await switching;
  assert.equal(outcome.ok, true);
  assert.equal(outcome.state, 'COMPLETED');
  await x.controller.processTransferRecord(x.receipt(opId));
  assert.deepEqual(x.opened, ['destination']);
  assert.deepEqual(x.retired, ['draft']);
  assert.deepEqual(x.released, ['destination']);
  assert.equal(x.store.getState().issues.draft, undefined);
});

test('a delayed completion cannot steal focus from a newer active owner', async () => {
  const x = await quickSwitch({});
  await x.hydrate('earlier');
  x.store.setEntityLifecycle('draft', { opId: 'newer', lifecycle: 'ACTIVE' });
  await x.controller.processTransferRecord(x.receipt('earlier'));
  assert.deepEqual(x.opened, []);
  assert.deepEqual(x.retired, []);
  assert.deepEqual(x.released, ['destination']);
  assert.equal(x.current().opId, 'newer');
});

test('a lost acknowledgment after successful hydration keeps the verified session until its receipt arrives', async () => {
  const answers = [], start = Promise.withResolvers();
  const x = await quickSwitch({
    transferStart: () => start.promise,
    transferRespond: async answer => {
      answers.push(answer);
      throw new Error('ack reply lost after delivery');
    },
    transferStatus: async ({ opId }) => ({ ok: true, opId, transfer: {
      opId, entityId: 'draft', state: 'COMMITTING',
    } }),
  });
  const switched = x.controller.switchEntity(x.req);
  const { opId } = x.current();
  await x.hydrate(opId);
  assert.deepEqual(answers.map(a => a.hydrated), [true]);
  assert.deepEqual(x.opened, []);
  assert.deepEqual(x.released, []);
  start.resolve({ ok: true, entry: x.receipt(opId) });
  assert.equal((await switched).ok, true);
  assert.deepEqual(x.opened, ['destination']);
  assert.deepEqual(x.retired, ['draft']);
  assert.deepEqual(x.released, ['destination']);
  assert.equal(x.store.getState().issues.draft, undefined);
});

test('a dropped hydration request retries only the same live challenge with the same proof', async () => {
  const answers = [], start = Promise.withResolvers();
  const x = await quickSwitch({
    transferStart: () => start.promise,
    transferRespond: async answer => {
      answers.push(answer);
      if (answers.length === 1) throw new Error('not delivered');
      return { ok: true };
    },
    transferStatus: async ({ opId }) => ({ ok: true, opId, transfer: {
      opId, entityId: 'draft', state: 'AWAITING_HYDRATION',
      pendingPrompt: { opId, stage: 'ui_hydrated', nonce: 'b'.repeat(32) },
    } }),
  });
  const switched = x.controller.switchEntity(x.req);
  const { opId } = x.current();
  await x.hydrate(opId);
  await x.hydrate(opId);
  assert.equal(answers.length, 2);
  assert.equal(answers[0].hydrated, true);
  assert.deepEqual(answers[1], answers[0]);
  start.resolve({ ok: true, entry: x.receipt(opId) });
  assert.equal((await switched).ok, true);
  assert.deepEqual(x.opened, ['destination']);
  assert.deepEqual(x.released, ['destination']);
});

test('the query action rechecks an unconfirmed start by id and never issues an activation without a journal', async () => {
  let lookups = 0, writes = 0;
  const x = await quickSwitch({
    transferStart: async () => { throw new Error('no acknowledgment'); },
    transferStatus: async ({ opId }) => {
      lookups++;
      if (lookups === 1) throw new Error('offline');
      if (lookups === 2) return { ok: true, opId: 'unrelated', transfer: null };
      return { ok: true, opId, transfer: null };
    },
    transferRecover: async () => { writes++; },
  });
  const first = await x.controller.switchEntity(x.req);
  const params = { opId: first.opId, action: 'retryActivation', entityId: 'draft' };
  assert.equal(first.state, 'CONFIRMING');
  assert.equal((await x.controller.switchEntity(x.req)).state, 'BUSY');
  await x.controller.recoverTransfer(params);
  assert.equal(x.current().lifecycle, 'CONFIRMING');
  await x.controller.recoverTransfer(params);
  assert.equal(x.current().lifecycle, 'ACTIVE');
  assert.equal(typeof x.store.getState().issues.draft?.retry, 'function');
  assert.equal(writes, 0);
  assert.equal(lookups, 3);
  assert.equal(x.store.getState().activeModal, null);
});

test('a known transfer stays locked on missing status and an incomplete completion requires a verified receipt', async () => {
  let verified = false;
  const request = Promise.withResolvers();
  const x = await quickSwitch({
    transferStart: () => request.promise,
    transferStatus: async ({ opId }) => ({ ok: true, opId, transfer: verified ? x.receipt(opId) : null }),
  });
  const switched = x.controller.switchEntity(x.req);
  const { opId } = x.current();
  await x.hydrate(opId);
  request.resolve({ ok: true, entry: { ...x.receipt(opId), destinationVerified: false } });
  assert.equal((await switched).ok, false);
  assert.equal(x.current().lifecycle, 'CONFIRMING');
  assert.deepEqual(x.opened, []);
  assert.deepEqual(x.released, []);
  verified = true;
  await x.controller.recoverTransfer({ opId, action: 'retryActivation', entityId: 'draft' });
  assert.equal(x.current().lifecycle, 'ACTIVE');
  assert.deepEqual(x.opened, ['destination']);
  assert.deepEqual(x.released, ['destination']);
});

test('late recovery failures are isolated from a newer owner and concurrent recovery runs once', async () => {
  const pending = Promise.withResolvers();
  let calls = 0;
  const x = await quickSwitch({
    transferRecover: () => { calls++; return pending.promise; },
  });
  x.store.setEntityLifecycle('draft', { lifecycle: 'COMMITTED_UNHEALTHY', opId: 'previous' });
  const args = { opId: 'previous', action: 'retryActivation', entityId: 'draft' };
  const recover = x.controller.recoverTransfer(args);
  assert.equal((await x.controller.recoverTransfer(args)).state, 'BUSY');
  x.store.setEntityLifecycle('draft', { lifecycle: 'SWITCHING', opId: 'new' });
  pending.resolve({ ok: false, code: 'CLOUD_UNAVAILABLE' });
  await recover;
  assert.equal((await x.controller.recoverTransfer(args)).state, 'SUPERSEDED');
  assert.equal(calls, 1);
  assert.equal(x.current().opId, 'new');
  assert.equal(x.store.getState().issues.draft, undefined);
  assert.deepEqual(x.opened, []);
});

test('a reverse transfer owns the recovery UI and only its hydrated local destination is activated', async () => {
  const returned = Promise.withResolvers(), proof = Promise.withResolvers();
  const x = await quickSwitch({
    transferRecover: () => returned.promise,
    transferRespond: async answer => { proof.resolve(answer); return { ok: true }; },
  });
  const parent = { ...x.receipt('outbound'), destinationVerified: false, state: 'COMMITTED_UNHEALTHY' };
  x.store.applySnapshot({ stateSeq: 11, activeTransfers: [parent] });
  const recovery = x.controller.recoverTransfer({ action: 'returnToLocal', entityId: 'draft', opId: parent.opId });
  const child = { opId: 'return', reverseOf: parent.opId, entityId: 'draft', entityKind: 'session',
    sourceSessionId: 'destination', targetClientSessionKey: 'draft', dstTargetKey: 'local' };
  const active = { ...child, state: 'COMMITTED_PENDING_HYDRATION', pendingPrompt: {
    opId: child.opId, stage: 'ui_hydrated', nonce: 'a'.repeat(32),
    clientSessionKey: 'draft', targetKey: 'local', targetThroughSeq: 10,
  } };
  x.store.applySnapshot({ stateSeq: 12, activeTransfers: [active] });
  assert.equal(x.current().opId, child.opId);
  assert.equal((await proof.promise).hydrated, true);
  assert.deepEqual(x.opened, []);
  const done = { ...child, state: 'COMPLETED', destinationVerified: true };
  x.store.applySnapshot({ stateSeq: 13, activeTransfers: [], transferEvent: done });
  returned.resolve({ ok: true, entry: done, returnOpId: child.opId });
  await recovery;
  x.store.applySnapshot({ stateSeq: 11, activeTransfers: [parent] });
  assert.equal(x.current().opId, child.opId);
  assert.equal(x.current().lifecycle, 'ACTIVE');
  assert.equal(x.store.getState().entityTargets.draft.targetKey, 'local');
  assert.deepEqual(x.opened, ['draft']);
  assert.deepEqual(x.released, ['draft']);
  assert.deepEqual(x.retired, ['destination']);
  assert.equal(x.store.getState().activeModal, null);
});

test('a rolled-back return leaves the original locked placement available for another recovery attempt', async () => {
  const returned = Promise.withResolvers();
  const x = await quickSwitch({ transferRecover: () => returned.promise });
  const parent = { ...x.receipt('outbound'), destinationVerified: false, state: 'COMMITTED_UNHEALTHY' };
  x.store.applySnapshot({ activeTransfers: [parent] });
  const recovery = x.controller.recoverTransfer({ action: 'returnToLocal', entityId: 'draft', opId: parent.opId });
  const child = { opId: 'return', reverseOf: parent.opId, entityId: 'draft', entityKind: 'session' };
  x.store.applySnapshot({ activeTransfers: [{ ...child, state: 'TRANSFERRING' }] });
  assert.equal(x.current().opId, child.opId);
  const failed = { ...child, state: 'ROLLED_BACK', lastErrorCode: 'SESSION_BUSY' };
  x.store.applySnapshot({ activeTransfers: [parent], transferEvent: failed });
  returned.resolve({ ok: false, entry: failed, code: failed.lastErrorCode });
  await recovery;
  assert.equal(x.current().opId, parent.opId);
  assert.equal(x.current().lifecycle, 'COMMITTED_UNHEALTHY');
  assert.equal((await x.controller.switchEntity(x.req)).state, 'BUSY');
  assert.deepEqual(x.opened, []);
  assert.deepEqual(x.retired, []);
});

test('balance follows the latest billing revision across windows, late reads and a lost push', async () => {
  const { mod } = await loadCloudV2Module();
  const reads = [];
  const account = { connectionId: 'main', kind: 'primary-cloud', origin: 'https://example.invalid', userId: 'u', spaceId: 's' };
  const initial = { stateSeq: 1, creditRevision: 0, signedIn: true, connections: [account], targets: [] };
  const balance = n => ({ ok: true, connectionId: 'main', balance: { totalAvailable: n * 1000 } });
  let push;
  const store = mod.createCloudV2Store({
    bridge: {
      getState: async () => initial,
      onStateChanged(listener) { push = listener; return () => {}; },
      getCredits: () => new Promise(resolve => reads.push(resolve)),
    },
  });
  const tick = () => new Promise(resolve => setImmediate(resolve));
  store.start();
  try {
    await tick();
    assert.equal(reads.length, 1);
    reads[0](balance(0));
    await tick();
    assert.equal(store.getState().credits.remaining, 0);
    const slowRead = store.refreshCredits();
    push({ ...initial, stateSeq: 2, creditRevision: 1, trigger: 'auth:redeemCredits' });
    assert.equal(reads.length, 3, 'an older balance lookup must not block a newer one');
    reads[2](balance(52));
    await tick();
    reads[1](balance(0));
    await slowRead;
    assert.equal(store.getState().credits.remaining, 52);
    push({ ...initial, stateSeq: 3, creditRevision: 1 });
    push(initial);
    assert.equal(reads.length, 3);
    // A terminal receipt can be the only snapshot containing a charge.
    store.applySnapshot({ ...initial, stateSeq: 5, creditRevision: 2 });
    assert.equal(reads.length, 4);
    reads[3](balance(49));
    await tick();
    assert.equal(store.getState().credits.remaining, 49);
    assert.equal(store.getState().creditsLoading, false);
  } finally { store.stop(); }
});

test('online/focus listeners skip reconnectAll for local-only users with 0 saved connections and trigger reconnectAll for saved disconnected connections', async () => {
  const { mod, sandbox } = await loadCloudV2Module();
  const listeners = new Map();
  sandbox.window = {
    addEventListener(type, fn) { listeners.set(type, fn); },
    removeEventListener(type, fn) { if (listeners.get(type) === fn) listeners.delete(type); },
    innerWidth: 1280,
    innerHeight: 800,
  };
  const authActions = [];
  const bridge = {
    getState: async () => ({ signedIn: false, connections: [], targets: [] }),
    onStateChanged: () => () => {},
    authAction: async (payload) => { authActions.push(payload); return { ok: true }; },
  };
  const store = mod.createCloudV2Store({ bridge });
  let wokeCount = 0;
  const origWake = store.router.wakeReconnecting;
  store.router.wakeReconnecting = () => { wokeCount += 1; return origWake(); };

  store.start();
  await new Promise((r) => setImmediate(r));
  assert.equal(store.getState().signedIn, false);
  assert.equal(typeof listeners.get('online'), 'function');
  assert.equal(typeof listeners.get('focus'), 'function');

  // Local-only user with 0 saved connections must NOT spam reconnectAll on online/focus
  await listeners.get('online')();
  await listeners.get('focus')();
  assert.equal(authActions.length, 0, 'local-only user with 0 saved connections must NOT invoke reconnectAll');
  assert.ok(wokeCount >= 2, 'online/focus events still wake any reconnecting router backoff timers');

  // Once a saved cloud connection exists and is disconnected/reconnecting, online triggers reconnectAll
  store.applySnapshot({
    signedIn: false,
    connections: [
      { connectionId: 'conn-saved', kind: 'primary-cloud', origin: 'https://wisle.net', authenticated: false, available: false, connectionState: 'Reconnecting' },
    ],
    targets: [
      { targetKey: 'tk-saved', connectionId: 'conn-saved', kind: 'primary-cloud', available: false, connectionState: 'Reconnecting' },
    ],
  });
  await listeners.get('online')();
  assert.ok(authActions.some((a) => a.action === 'reconnectAll'), 'online event must call reconnectAll when a saved cloud connection is disconnected');

  store.stop();
});

test('TargetSwitcher uses actual target displayName when offline and StatusStrips stay hidden in Normal/Switching while exposing diagnostics on error/reconnecting/auth-expired', async () => {
  const { mod, mini } = await loadCloudV2Module();
  const authActions = [];
  const bridge = {
    authAction: async (payload) => { authActions.push(payload); return { ok: true }; },
  };
  const store = mod.createCloudV2Store({ bridge });
  const controller = mod.createSwitchTransactionController(store, {});

  store.applySnapshot({
    signedIn: true,
    connections: [
      { connectionId: 'conn-oc', kind: 'other-cloud', origin: 'https://sh.example.com', displayName: '自建云 · 上海', connectionState: 'Connected' },
    ],
    targets: [
      { targetKey: 'tk-sh', kind: 'other-cloud', connectionId: 'conn-oc', displayName: '自建云 · 上海', state: 'Connected' },
    ],
  });
  store.setEntityTarget('sess-sh', { targetKey: 'tk-sh', kind: 'other-cloud', connectionId: 'conn-oc', displayName: '自建云 · 上海' });

  // 1. Normal state: ComposerStatusStrip is hidden
  const normalStrip = mini.renderTree(mini.React.createElement(mod.ComposerStatusStrip, { store, controller, sessionId: 'sess-sh' }));
  assert.equal(normalStrip, null, 'ComposerStatusStrip must be hidden in Normal state');

  // 2. Switching state: ComposerStatusStrip stays hidden (progress lives inline on trigger)
  store.setEntityLifecycle('sess-sh', { lifecycle: 'SWITCHING', opId: 'op-1', direction: 'cloud-to-local', canCancel: true });
  const switchingStrip = mini.renderTree(mini.React.createElement(mod.ComposerStatusStrip, { store, controller, sessionId: 'sess-sh' }));
  assert.equal(switchingStrip, null, 'ComposerStatusStrip must stay hidden during SWITCHING');
  store.setEntityLifecycle('sess-sh', { lifecycle: 'ACTIVE' });

  // 3. COMMITTED_UNHEALTHY: ComposerTargetTrigger shows actual displayName (NOT hardcoded 'Wisle 云端 · 暂未就绪')
  store.setEntityLifecycle('sess-sh', { lifecycle: 'COMMITTED_UNHEALTHY', opId: 'op-u1' });
  const unhealthyTrigger = mini.renderTree(
    mini.React.createElement(mod.ComposerTargetTrigger, { store, sessionId: 'sess-sh' }),
  );
  const triggerText = mini.collectText(unhealthyTrigger);
  assert.ok(triggerText.includes('自建云 · 上海 · 暂未就绪'), `expected actual target name, got: ${triggerText}`);
  assert.equal(triggerText.includes('Wisle 云端'), false);
  store.setEntityLifecycle('sess-sh', { lifecycle: 'ACTIVE' });

  // 4. Reconnecting state renders compact strip + 立即重试 calling reconnectAll
  store.applySnapshot({
    signedIn: true,
    connections: [
      { connectionId: 'conn-oc', kind: 'other-cloud', origin: 'https://sh.example.com', displayName: '自建云 · 上海', connectionState: 'Reconnecting' },
    ],
    targets: [
      { targetKey: 'tk-sh', kind: 'other-cloud', connectionId: 'conn-oc', displayName: '自建云 · 上海', connectionState: 'Reconnecting' },
    ],
  });
  const reconStrip = mini.renderTree(mini.React.createElement(mod.ComposerStatusStrip, { store, controller, sessionId: 'sess-sh' }));
  assert.ok(reconStrip, 'Reconnecting strip must render');
  assert.equal(reconStrip.props['data-dshc-strip'], 'reconnecting');
  assert.ok(mini.collectText(reconStrip).includes('断网自动重连'));

  // 5. Issue with diagnostic meta shows collapsed 详情 toggle that expands code + opId
  store.setIssue('sess-sh', '目标环境模型暂不可用', null, { code: 'TARGET_MODEL_UNAVAILABLE', opId: 'op-diag-9', target: 'tk-sh' });
  const issueMount = mini.mount(mod.ComposerStatusStrip, { store, controller, sessionId: 'sess-sh' });
  assert.equal(mini.findAll(issueMount.tree, (n) => n.props?.['data-dshc-diagnostics'] === 'true').length, 0, 'diagnostics must be collapsed by default');
  const diagBtn = mini.findAll(issueMount.tree, (n) => n.props?.['data-dshc-action'] === 'toggle-diagnostics')[0];
  assert.ok(diagBtn, '详情 toggle must exist');
  diagBtn.props.onClick();
  issueMount.rerender({ store, controller, sessionId: 'sess-sh' });
  const diagDrawer = mini.findAll(issueMount.tree, (n) => n.props?.['data-dshc-diagnostics'] === 'true')[0];
  assert.ok(diagDrawer, 'diagnostics drawer must open on toggle');
  const diagText = mini.collectText(diagDrawer);
  assert.ok(diagText.includes('TARGET_MODEL_UNAVAILABLE'));
  assert.ok(diagText.includes('op-diag-9'));

  controller.dispose();
});

test('switch-feedback and cloud-v2.css cover all commercial error codes, semantic shadows, and radius floor guards', async () => {
  const { switchFailureText } = await import(pathToFileURL(path.join(PLUGIN_ROOT, 'src', 'client', 'switch-feedback.js')).href);
  const requiredCodes = [
    'TARGET_MODEL_UNAVAILABLE',
    'V1_ACTIVATION_TIMEOUT',
    'UI_HYDRATION_TIMEOUT',
    'HYDRATION_MODEL_UNAVAILABLE',
    'RUNTIME_NOT_RUNNING',
    'RUNTIME_STARTING',
    'MODEL_CATALOG_NOT_READY',
    'SSRF_PRIVATE_IP_BLOCKED',
    'SSRF_LOOPBACK_BLOCKED',
    'SSRF_LOOPBACK_ORIGIN_DENIED',
    'SSRF_REDIRECT_BLOCKED',
    'SSRF_IMDS_BLOCKED',
    'SSRF_RESERVED_IP_BLOCKED',
    'PROXY_CONNECT_FAILED',
    'OAUTH_REFRESH_REVOKED',
    'INVALID_GRANT',
    'UNAUTHORIZED',
    'FORBIDDEN',
    'WORKTREE_CLEANUP_PENDING',
    'WORKTREE_SYMLINK_ESCAPE',
    'WORKTREE_GIT_DIR_FORBIDDEN',
    'INSECURE_ORIGIN',
    'SPACE_ID_REQUIRED',
    'SPACE_ACCESS_DENIED',
  ];
  const SENTINEL = '__FALLBACK__';
  for (const code of requiredCodes) {
    const text = switchFailureText({ code }, SENTINEL);
    assert.notEqual(text, SENTINEL, `code ${code} must have an explicit localized description`);
    assert.equal(text.includes(code), false, `code ${code} must not leak raw code into user-facing copy`);
  }

  const css = fs.readFileSync(path.join(PLUGIN_ROOT, 'src', 'client', 'cloud-v2.css'), 'utf8');
  assert.equal(css.includes('rgba(17, 20, 26'), false, 'cloud-v2.css must not hardcode raw rgba(17, 20, 26, ...) shadows');
  assert.ok(css.includes('rgb(var(--dsh-shadow-rgb'), 'cloud-v2.css must use semantic --dsh-shadow-rgb');
  assert.ok(css.includes('max(4px,'), 'cloud-v2.css must guard inner control radius with max(4px, ...)');
  assert.ok(css.includes('max(8px,'), 'cloud-v2.css must guard row radius with max(8px, ...)');
});

test('cloud-to-local switch-transaction honors prompt.allowDefaultFallback: true with non-empty cloud-only model', async () => {
  const { mod } = await loadCloudV2Module();
  const responds = [];
  const activated = [];
  const retired = [];
  const localTarget = { kind: 'local', connectionId: 'local', targetKey: 'local', displayName: '本机' };
  const cloudTarget = { kind: 'primary-cloud', connectionId: 'conn-1', spaceId: 'sp-1', targetKey: 'tk-cloud', displayName: 'Wisle 云端' };
  const bridge = {
    transferRespond: async (payload) => { responds.push(payload); return { ok: true }; },
    onStateChanged: () => () => {},
  };

  const makeHost = () => ({
    retainSession: (sid, { targetKey }) => ({
      ready: Promise.resolve({
        session: {
          getSnapshot: () => ({
            openState: 'open',
            openError: null,
            modelSelection: { next: { provider: 'wisle-cloud', model: 'deepseek-r1-cloud-only' } },
          }),
        },
        boundTargetKey: targetKey,
        boundClientSessionKey: sid,
        appliedSeq: 20,
      }),
      release: () => {},
    }),
    resolveTargetCatalog: async () => ({
      status: 'ready',
      value: {
        groups: [{ id: 'local-byok', models: [{ id: 'deepseek-chat-local' }] }],
      },
      models: [{ id: 'local-byok/deepseek-chat-local' }],
      defaultModelId: 'local-byok/deepseek-chat-local',
    }),
    activateSessionTab: (sid) => activated.push(sid),
    retireSessionTab: (sid) => retired.push(sid),
  });

  // 1. cloud-to-local with allowDefaultFallback: true and non-empty cloud-only model resolves cleanly via default fallback
  const storeOk = mod.createCloudV2Store({ bridge });
  storeOk.applySnapshot({ connections: [cloudTarget], targets: [localTarget, cloudTarget] });
  const ctrlOk = mod.createSwitchTransactionController(storeOk, makeHost());
  await ctrlOk.processTransferRecord({
    opId: 'op-c2l-fallback',
    entityId: 'sess-cloud-9',
    entityKind: 'session',
    state: 'COMMITTED_PENDING_HYDRATION',
    sourceSessionId: 'sess-cloud-9',
    targetClientSessionKey: 'sess-local-9',
    dstTargetKey: 'local',
    dstTarget: localTarget,
    pendingPrompt: {
      stage: 'ui_hydrated',
      nonce: 'e'.repeat(32),
      targetKey: 'local',
      clientSessionKey: 'sess-local-9',
      targetThroughSeq: 20,
      model: { provider: 'wisle-cloud', model: 'deepseek-r1-cloud-only' },
      allowDefaultFallback: true,
    },
  });
  assert.equal(responds.length, 1);
  assert.equal(responds[0].hydrated, true, 'cloud-to-local must hydrate cleanly via target default fallback');
  assert.equal(responds[0].resolvedModelId, 'local-byok/deepseek-chat-local');
  await ctrlOk.processTransferRecord({
    opId: 'op-c2l-fallback',
    entityId: 'sess-cloud-9',
    entityKind: 'session',
    state: 'COMPLETED',
    destinationVerified: true,
    sourceSessionId: 'sess-cloud-9',
    targetClientSessionKey: 'sess-local-9',
    dstTargetKey: 'local',
    dstTarget: localTarget,
  });
  assert.deepEqual(activated, ['sess-local-9']);
  assert.deepEqual(retired, ['sess-cloud-9']);
  ctrlOk.dispose();

  // 2. Without allowDefaultFallback: true, non-empty absent model still fails exact-model check
  responds.length = 0;
  const storeStrict = mod.createCloudV2Store({ bridge });
  storeStrict.applySnapshot({ connections: [cloudTarget], targets: [localTarget, cloudTarget] });
  const ctrlStrict = mod.createSwitchTransactionController(storeStrict, makeHost());
  await ctrlStrict.processTransferRecord({
    opId: 'op-l2c-strict',
    entityId: 'sess-local-10',
    entityKind: 'session',
    state: 'AWAITING_HYDRATION_PRE_COMMIT',
    dstTargetKey: 'local',
    dstTarget: localTarget,
    pendingPrompt: {
      stage: 'ui_hydrated',
      nonce: 'f'.repeat(32),
      targetKey: 'local',
      clientSessionKey: 'sess-local-10',
      targetThroughSeq: 20,
      model: { provider: 'wisle-cloud', model: 'deepseek-r1-cloud-only' },
    },
  });
  assert.equal(responds.length, 1);
  assert.equal(responds[0].hydrated, false, 'without allowDefaultFallback: true, missing model must fail hydration');
  ctrlStrict.dispose();
});

test('StatusStrips renders compact auth-expired strip for all OAuth revocation codes without redundant subtitle, and copies diagnostics only on clipboard fulfillment', async () => {
  for (const reason of ['OAUTH_REFRESH_REVOKED', 'INVALID_GRANT', 'UNAUTHORIZED', 'FORBIDDEN', 'DEVICE_REVOKED', 'AUTH_EXPIRED']) {
    const { mod, mini } = await loadCloudV2Module();
    const store = mod.createCloudV2Store({ bridge: null });
    const controller = mod.createSwitchTransactionController(store, {});
    store.applySnapshot({
      signedIn: false,
      connections: [
        { connectionId: 'conn-p', kind: 'primary-cloud', origin: 'https://wisle.net', authenticated: false, disabledReason: reason },
      ],
      targets: [
        { targetKey: 'tk-p', connectionId: 'conn-p', kind: 'primary-cloud', authenticated: false, available: false, disabledReason: reason },
      ],
    });
    store.setEntityTarget('sess-1', { targetKey: 'tk-p', connectionId: 'conn-p', kind: 'primary-cloud', displayName: 'Wisle 云端' });
    const strip = mini.renderTree(
      mini.React.createElement(mod.ComposerStatusStrip, { store, controller, sessionId: 'sess-1' }),
    );
    assert.ok(strip, `reason ${reason} must render auth-expired strip`);
    assert.equal(strip.props['data-dshc-strip'], 'auth-expired');
    const text = mini.collectText(strip);
    assert.ok(text.includes('登录已过期'));
    assert.ok(text.includes('重新登录'));
    assert.equal(text.includes('重新登录后即可继续使用该云端会话'), false, 'must omit redundant explanatory subtitle');
    controller.dispose();
  }

  // Clipboard unavailable -> must NOT show 已复制
  {
    const { mod, mini } = await loadCloudV2Module({ navigator: {} });
    const store = mod.createCloudV2Store({ bridge: null });
    const controller = mod.createSwitchTransactionController(store, {});
    store.setIssue('sess-c', '切换失败', null, { code: 'CLOUD_TIMEOUT' });
    const mounted = mini.mount(mod.ComposerStatusStrip, { store, controller, sessionId: 'sess-c' });
    mini.findAll(mounted.tree, (n) => n.props?.['data-dshc-action'] === 'toggle-diagnostics')[0].props.onClick();
    mounted.rerender({ store, controller, sessionId: 'sess-c' });
    mini.findAll(mounted.tree, (n) => n.props?.['data-dshc-action'] === 'copy-diagnostics')[0].props.onClick();
    await new Promise((r) => setImmediate(r));
    mounted.rerender({ store, controller, sessionId: 'sess-c' });
    assert.equal(mini.collectText(mounted.tree).includes('已复制'), false, 'missing clipboard must not claim 已复制');
    controller.dispose();
  }

  // Clipboard rejects -> must NOT show 已复制
  {
    const { mod, mini } = await loadCloudV2Module({
      navigator: { clipboard: { writeText: async () => { throw new Error('denied'); } } },
    });
    const store = mod.createCloudV2Store({ bridge: null });
    const controller = mod.createSwitchTransactionController(store, {});
    store.setIssue('sess-c', '切换失败', null, { code: 'CLOUD_TIMEOUT' });
    const mounted = mini.mount(mod.ComposerStatusStrip, { store, controller, sessionId: 'sess-c' });
    mini.findAll(mounted.tree, (n) => n.props?.['data-dshc-action'] === 'toggle-diagnostics')[0].props.onClick();
    mounted.rerender({ store, controller, sessionId: 'sess-c' });
    mini.findAll(mounted.tree, (n) => n.props?.['data-dshc-action'] === 'copy-diagnostics')[0].props.onClick();
    await new Promise((r) => setImmediate(r));
    mounted.rerender({ store, controller, sessionId: 'sess-c' });
    assert.equal(mini.collectText(mounted.tree).includes('已复制'), false, 'rejected writeText must not claim 已复制');
    controller.dispose();
  }

  // Clipboard fulfills -> shows 已复制
  {
    let copiedText = '';
    const { mod, mini } = await loadCloudV2Module({
      navigator: { clipboard: { writeText: async (txt) => { copiedText = txt; } } },
    });
    const store = mod.createCloudV2Store({ bridge: null });
    const controller = mod.createSwitchTransactionController(store, {});
    store.setIssue('sess-c', '切换失败', null, { code: 'CLOUD_TIMEOUT' });
    const mounted = mini.mount(mod.ComposerStatusStrip, { store, controller, sessionId: 'sess-c' });
    mini.findAll(mounted.tree, (n) => n.props?.['data-dshc-action'] === 'toggle-diagnostics')[0].props.onClick();
    mounted.rerender({ store, controller, sessionId: 'sess-c' });
    mini.findAll(mounted.tree, (n) => n.props?.['data-dshc-action'] === 'copy-diagnostics')[0].props.onClick();
    await new Promise((r) => setImmediate(r));
    mounted.rerender({ store, controller, sessionId: 'sess-c' });
    assert.ok(copiedText.includes('CLOUD_TIMEOUT'));
    assert.ok(mini.collectText(mounted.tree).includes('已复制'), 'fulfilled writeText must show 已复制');
    controller.dispose();
  }
});

test('TargetSwitcher closes menu before awaiting selectAccount/selectSpace and aborts with inline issue on failure', async () => {
  const { mod, mini } = await loadCloudV2Module();
  const pendingAuth = Promise.withResolvers();
  const authCalls = [];
  const switchCalls = [];
  const store = mod.createCloudV2Store({
    bridge: {
      authAction: (input) => {
        authCalls.push(input);
        return pendingAuth.promise;
      },
      getState: async () => store.getState(),
    },
  });
  store.applySnapshot({
    signedIn: true,
    primaryConnectionId: 'conn-a',
    connections: [
      {
        connectionId: 'conn-a',
        kind: 'primary-cloud',
        origin: 'https://wisle.net',
        spaceId: 'sp-1',
        displayName: 'Wisle 云端',
        spaces: [{ id: 'sp-1', name: '个人空间' }, { id: 'sp-2', name: '团队空间' }],
      },
    ],
    targets: [
      { targetKey: 'local', kind: 'local', connectionId: 'local', displayName: '本机' },
      { targetKey: 'tk-sp1', kind: 'primary-cloud', connectionId: 'conn-a', spaceId: 'sp-1', displayName: 'Wisle 云端' },
    ],
  });
  const controller = {
    switchEntity: (req) => { switchCalls.push(req); return Promise.resolve({ ok: true }); },
  };
  store.openTargetMenu({
    triggerId: 'dshc_composer_sess-1',
    entityId: 'sess-1',
    entityKind: 'session',
    mode: 'active',
    currentTarget: { kind: 'local', connectionId: 'local', targetKey: 'local' },
    initialSubmenu: 'clouds',
  });
  const popTree = mini.renderTree(mini.React.createElement(mod.TargetSwitcherPopover, { store, controller }));
  const teamSpaceBtn = mini.findAll(popTree, (n) => n.props?.['data-dshc-sub-cloud'] === 'conn-a:sp-2')[0];
  assert.ok(teamSpaceBtn, 'team space destination must render');

  // Click target: menu MUST close synchronously before selectSpace resolves
  const pickPromise = teamSpaceBtn.props.onClick();
  assert.equal(store.getState().targetMenuOpen, false, 'menu must close before awaiting selectSpace RPC');
  assert.equal(authCalls.length, 1);
  assert.equal(authCalls[0].action, 'selectSpace');
  assert.equal(authCalls[0].spaceId, 'sp-2');

  // Resolve selectSpace with failure -> must report inline issue and NOT call switchEntity
  pendingAuth.resolve({ ok: false, code: 'SPACE_ACCESS_DENIED' });
  await pickPromise;
  await new Promise((r) => setImmediate(r));
  assert.equal(switchCalls.length, 0, 'failed selectSpace must NOT proceed into switchEntity');
  assert.ok(store.getState().issues['sess-1']?.text.includes('空间的成员'));
});

test('AccountControls external sign-in maps SSRF_LOOPBACK_ORIGIN_DENIED and targets origin input for focus/aria-invalid', async () => {
  const fields = new Map([
    ['origin', 'http://127.0.0.1:9999'],
    ['username', 'alice'],
    ['password', 'secret'],
  ]);
  const { mod, mini } = await loadCloudV2Module({
    FormData: class {
      get(k) { return fields.get(k) ?? null; }
      has() { return false; }
    },
  });
  const store = mod.createCloudV2Store({
    bridge: { authAction: async () => ({ ok: false, code: 'SSRF_LOOPBACK_ORIGIN_DENIED' }) },
  });
  store.applySnapshot({ signedIn: false, connections: [], targets: [] });
  const mounted = mini.mount(mod.CloudV2SettingsSection, { store });
  const addBtn = mini.findAll(mounted.tree, (n) => n.props?.['data-dshc-action'] === 'toggle-add-cloud')[0];
  assert.ok(addBtn, 'toggle-add-cloud trigger must render');
  addBtn.props.onClick();
  mounted.rerender({ store });
  const extForm = mini.findAll(mounted.tree, (n) => n.tag === 'form').at(-1);
  assert.ok(extForm, 'external sign-in form must render');
  extForm.props.onSubmit({ preventDefault() {}, currentTarget: {} });
  await new Promise((r) => setImmediate(r));
  mounted.rerender({ store });
  const originInput = mini.findAll(mounted.tree, (n) => n.tag === 'input' && n.props?.name === 'origin')[0];
  assert.ok(originInput, 'origin input must render');
  assert.equal(originInput.props['aria-invalid'], true, 'SSRF_LOOPBACK_ORIGIN_DENIED must mark origin field invalid (driving focus to origin)');
  assert.ok(mini.collectText(mounted.tree).includes('本地回环地址'));
});
