import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { createRequire } from 'node:module';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { createDataRelay } from '../../../src/main/cloud-v2/ipc/data-relay.js';
import { buildPeerDeviceTargets } from '../../../src/main/cloud-v2/ipc/peer-ipc-helpers.js';
import { buildBoundedCatalogSyncFrame } from '../../../src/main/cloud-v2/live-share/cloud-share-streams.js';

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

test('workspace groups use a single cloud glyph without changing the target or flat and tab badges', async () => {
  const { mod, mini } = await loadCloudV2Module();
  const state = { entityTargets: {}, entityLifecycles: {}, devices: [], otherClouds: [] };
  const store = { getState: () => state, subscribe: () => () => {} };
  const session = (sessionTarget, inWorkspaceGroup) => mini.mount(mod.SidebarSessionBadge, {
    store, sessionId: 's', sessionTarget, inWorkspaceGroup, cardLayout: !inWorkspaceGroup,
  }).tree;
  const folder = workspaceTarget => mini.mount(mod.SidebarWorkspaceBadge, { workspaceTarget }).tree;
  const cloud = session({ kind: 'primary-cloud' }, false).children[0];
  for (const target of [null, { kind: 'local' }]) {
    assert.equal(folder(target), null);
    assert.equal(session(target, true), null);
  }
  for (const [target, label] of [
    [{ kind: 'peer-device', displayName: 'Mac' }, 'Mac'],
    [{ kind: 'peer-device', displayName: 'Windows', online: false }, 'Windows · 离线'],
    [{ kind: 'primary-cloud' }, 'Wisle 云端'],
    [{ kind: 'other-cloud', displayName: 'VPS' }, 'VPS'],
  ]) {
    for (const [row, badge] of [['workspace', folder(target)], ['session', session(target, true)]]) {
      assert.equal(badge.props[`data-dshc-${row}-badge`], target.kind);
      assert.equal(badge.props.title, label);
      assert.equal(badge.props['aria-label'], label);
      assert.equal(badge.props.role, 'img');
      assert.match(badge.props.className, /\bcloud\b/);
      assert.deepEqual(badge.children, [cloud]);
    }
    if (target.kind !== 'primary-cloud') {
      assert.notDeepEqual(session(target, false).children, [cloud]);
      assert.notDeepEqual(mini.mount(mod.SessionTabLocationBadge, { store, sessionTarget: target }).tree.children, [cloud]);
    }
  }
});

test('two desktops observe the other machine through the account relay and resume on its native peer address', async t => {
  const { clientKey } = await import('../src/client/target-addresses.js');
  const machines = [
    { name: 'Windows', path: 'C:\\dev\\repo', machineId: 'mch_' + 'a'.repeat(32) },
    { name: 'Mac', path: '/Users/me/repo', machineId: 'mch_' + 'b'.repeat(32) },
  ];
  const sessions = [], items = [];
  for (const machine of machines) {
    const prefix = `peer~${machine.machineId}~`;
    const catalog = buildBoundedCatalogSyncFrame({
      machineId: machine.machineId, hostName: machine.name, platform: machine.name === 'Windows' ? 'win32' : 'darwin',
      workspaces: [
        { workspaceId: 'root', path: machine.path, sessionIds: ['chat', 'private'] },
        { workspaceId: 'empty', path: machine.path + '-empty', sessionIds: [] },
        { workspaceId: 'excluded', path: machine.path + '-excluded', sessionIds: [] },
      ],
      sessions: ['chat', 'private'].map(sessionId => ({ sessionId, cwd: machine.path, workspaceId: 'root' })),
      bots: [],
      exclusionsStore: {
        isWorkspaceExcluded: ws => ws.workspaceId === 'excluded',
        isSessionExcluded: row => row.sessionId === 'private',
      },
    });
    for (const row of catalog.sessions) {
      sessions.push({ ...row, sessionId: prefix + row.sessionId, workspaceId: prefix + row.workspaceId });
    }
    for (const ws of catalog.workspaces) {
      items.push({ ...ws, workspaceId: prefix + ws.workspaceId, sessionIds: ws.sessionIds.map(id => prefix + id) });
    }
  }
  for (const [index, self] of machines.entries()) {
    const other = machines[1 - index];
    const { mod, sandbox } = await loadCloudV2Module({ AbortSignal, TextEncoder });
    const relay = createDataRelay();
    const targetKey = 'c'.repeat(64);
    const conn = { connectionId: 'owner', userId: 'user', spaceId: 'personal', origin: 'https://wisle.net', kind: 'primary-cloud', authState: 'authenticated' };
    const devices = [{ ...other, ownerUserId: 'user', deviceId: 'dev_other', online: true, cloudSharing: true }];
    const [peer] = buildPeerDeviceTargets({ accounts: { current: () => ({ conn, devices }) } });
    const shown = new Map(), folders = new Map(), prompts = [], probes = [];
    const snapshot = generationId => ({
      stateSeq: generationId, signedIn: true, connections: [conn], selfMachineId: self.machineId, devices,
      workspaceBindings: [{
        sessionId: 'migrated', targetKey, workspaceId: 'local', verifiedCloudCwdKey: clientKey(targetKey, 'cwd:' + other.path),
      }],
      targets: [peer, { ...conn, targetKey, generationId, transport: 'desktop-ipc', available: true, runtimeState: 'active', linkState: 'online' }],
    });
    const client = generationId => ({
      generationId,
      rpc: {
        async call(_, method, payload) {
          if (method === 'session/list') return { ok: true, value: { items: sessions } };
          assert.equal(method, 'session/prompt');
          prompts.push(payload.args.request.address.sessionId);
          return { ok: true, value: { accepted: true } };
        },
        async *open(_, method, payload, signal) {
          if (method === 'session/follow') {
            const id = payload.args.request.address.sessionId;
            assert.equal(id, `peer~${other.machineId}~chat`);
            yield { type: 'snapshot', header: { id }, cursor: 3 };
            return;
          }
          if (method === 'workspace/follow') {
            yield { type: 'baseline', value: { items } };
            yield { type: 'upsert', workspace: items.find(ws => ws.originMachineId === self.machineId) };
          }
          if (method === '$events') {
            yield { type: 'emit', event: 'api-session/added', args: [sessions[index]] };
          }
          if (!signal.aborted) await new Promise(resolve => signal.addEventListener('abort', resolve, { once: true }));
        },
      },
    });
    const registry = new Map([[targetKey, client(4)]]);
    let update;
    const store = mod.createCloudV2Store({
      host: {
        sessions: { handleSessionAdded: row => shown.set(row.sessionId, row), handleSessionRemoved: id => shown.delete(id) },
        workspaces: { list: { upsertView: row => folders.set(row.workspaceId, row), removeView: id => folders.delete(id) } },
      },
      bridge: {
        getState: async () => snapshot(4),
        onStateChanged(fn) { update = fn; return () => {}; },
        async ensureReady({ connectionId }) {
          probes.push(connectionId);
          return { ok: true, probe: { capabilities: { sessionReadMode: 'readOpen' } } };
        },
        async dataRequest(msg) { return { ok: true, value: await relay.handle(registry, msg) }; },
      },
    });
    t.after(() => { store.stop(); relay.prune(); });
    store.start();
    await store.refresh();
    await new Promise(resolve => setImmediate(resolve));
    assert.ok(store.getState().targets.some(row => row.targetKey === peer.targetKey));
    assert.ok(!store.registry.get(peer.targetKey));
    assert.deepEqual(probes, ['owner']);
    assert.equal(shown.size, 1);
    assert.equal(folders.size, 2);
    const [row] = shown.values();
    assert.equal(row.target.displayName, other.name);
    assert.equal(folders.get(row.workspaceId).path, other.path);
    assert.equal(folders.get(row.workspaceId).linkedWorkspaceId, undefined);
    assert.equal(folders.get(row.workspaceId).sessionIds[0], row.sessionId);
    const transport = sandbox.__DSH_TRANSPORT__;
    assert.equal(transport.getSessionReadMode(row.sessionId), 'legacyFollow');
    const stream = transport.routes.open(() => assert.fail('must not read locally'), 'session/follow',
      { args: { request: { address: { sessionId: row.sessionId } } } }, new AbortController().signal);
    const frames = await Array.fromAsync(stream);
    assert.equal(frames[0].header.id, row.sessionId);
    store.registry.bindSession('sandbox-chat', targetKey, 'sandbox');
    assert.equal(transport.getSessionReadMode('sandbox-chat'), 'readOpen');
    registry.set(targetKey, client(5));
    relay.prune(registry);
    update(snapshot(5));
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(shown.get(row.sessionId).target.generationId, 5);
    assert.equal(folders.size, 2);
    await store.router.call({ call: () => assert.fail('must not prompt locally') }, '/api', 'session/prompt',
      { args: { request: { address: { sessionId: row.sessionId }, content: 'continue' } } });
    assert.deepEqual(prompts, [`peer~${other.machineId}~chat`]);
  }
});

test('sidebar launcher opens a menu before routing settings, account and remote actions', async () => {
  const { mod, mini } = await loadCloudV2Module();
  let launcher;
  const opened = [];
  mod.apply({
    connection: { state: { getSnapshot: () => 'connected' } },
    locale: { getSnapshot: () => ({ active: 'zh-CN' }) },
    slots: {
      inject: (_, fn) => fn(),
      register(spec, component) {
        if (spec.name === 'settings.launcher') {
          assert.equal(spec.children['settings.launcher.action'].kind, 'list');
          assert.equal(spec.children['theme.eclipse-toggle'].kind, 'single');
          launcher = component;
        }
        return () => {};
      },
      getVersion: () => 1,
      entriesOfSlot: key => key === 'settings.launcher.action' ? [{ options: { id: 'remote', label: () => '远程连接' } }] : [],
    },
    on() {},
    sessions: {}, workspaces: {}, uiWorkspace: {}, modelDirectories: {},
  });
  const mounted = mini.mount(launcher, {
    openSettings: id => opened.push(id),
    renderSlot: (key, props, opts) => { if (opts?.only !== undefined) opened.push([key, opts.only]); return null; },
  });
  const menu = () => mini.findAll(mounted.rerender(), n => n.tag === 'host-menu')[0].props;
  const button = id => mini.findAll(mounted.rerender(), n => n.props?.['data-launcher-item'] === id)[0];
  for (const id of ['settings', 'account-open', 'action:remote']) {
    assert.equal(menu().open, false);
    const count = opened.length;
    menu().anchor.props.onClick();
    assert.equal(menu().open, true);
    assert.equal(opened.length, count);
    assert.equal(mini.collectText(button(id)), {
      settings: '设置', 'account-open': '账号设置', 'action:remote': '远程连接',
    }[id]);
    button(id).props.onClick();
    assert.equal(menu().open, false);
  }
  assert.deepEqual(opened, [undefined, 'account', ['settings.launcher.action', 'remote']]);
});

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

test('CloudV2Store installs EnvironmentRegistry on __DSH_TRANSPORT__ & __DSH_CLOUD_V2_FILE_UPLOAD__ (removing broken __DSH_FILE_UPLOAD__.select) and negotiates sessionReadMode', async () => {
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
  assert.equal(sandbox.__DSH_FILE_UPLOAD__, undefined, 'broken __DSH_FILE_UPLOAD__.select must NOT be installed');
  assert.equal(typeof sandbox.__DSH_CLOUD_V2_FILE_UPLOAD__?.fetch, 'function', '__DSH_CLOUD_V2_FILE_UPLOAD__.fetch must be installed');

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
  assert.equal(sandbox.__DSH_CLOUD_V2_FILE_UPLOAD__, undefined, 'stop() must uninstall __DSH_CLOUD_V2_FILE_UPLOAD__');
});

test('draft target width follows the resized composer row, not the desktop viewport', () => {
  const css = fs.readFileSync(path.join(PLUGIN_ROOT, 'src', 'client', 'cloud-v2.css'), 'utf8');
  const row = /\[data-hero-chrome\] \[data-composer-flow\]:has\(\[data-dshc-draft-target\]\)\s*\{([^{}]*)/.exec(css)?.[1] ?? '';
  assert.match(row, /container-type:\s*inline-size;/);
  assert.match(css, /\.dshc-machineTrigger\[data-dshc-draft-target\]\s*\{[^{}]*max-width:\s*min\(240px,\s*35cqi\);/);
  assert.match(css, /\.dshc-machineName\s*\{[^{}]*text-overflow:\s*ellipsis;/);
});

test('only ordinary drafts put the target next to the workspace, without a status dot', async t => {
  const { mod, mini } = await loadCloudV2Module();
  const slots = new Map();
  const byId = {
    draft: { blank: true, target: { kind: 'primary-cloud' } },
    bot: { blank: true, presentation: { owner: 'dsh-bots:home' }, botId: 'teammate' },
  };
  mod.apply({
    slots: {
      inject: (_, fn) => fn(),
      register(spec, component) { slots.set(spec.name, component); return () => {}; },
    },
    on() {}, effect(fn) { t.after(fn()); },
    sessions: { list: { getSnapshot: () => ({ byId }) } }, workspaces: {}, uiWorkspace: {}, modelDirectories: {},
  });
  const render = (name, props) => mini.renderTree(mini.React.createElement(slots.get(name), props));
  const row = (sessionId, hero = true) => render('conversation.hero.options', { sessionId, hero });
  const dock = (sessionId, variant) => render('conversation.composer.dock.leading', { sessionId, variant });
  const dots = tree => mini.findAll(tree, n => n.props?.className?.includes('dshc-machineDot')).length;
  const local = row(undefined);
  assert.equal(mini.collectText(local), '本机');
  assert.equal(mini.findAll(local, n => n.tag === 'rect').length, 1);
  assert.equal(dots(local), 0);
  assert.equal(dock(undefined, 'hero'), null);
  const cloud = row('draft');
  assert.equal(mini.collectText(cloud), 'Wisle 云端');
  assert.equal(mini.findAll(cloud, n => n.tag === 'rect').length, 0);
  assert.equal(dots(cloud), 0);
  assert.equal(dock('draft', 'hero'), null);
  cloud.props.onClick({ stopPropagation() {}, currentTarget: { getBoundingClientRect: () => ({}) } });
  const menu = render('shell.overlay', {});
  assert.equal(dots(menu), 0);
  assert.equal(mini.findAll(menu, n => n.props?.['aria-checked'] === true).length, 1);
  assert.equal(row('draft', false), null);
  assert.equal(dots(dock('draft', 'composer')), 1);
  byId.draft.blank = false;
  assert.equal(dots(dock('draft', 'composer')), 1);
  assert.equal(row('bot'), null);
  assert.equal(dots(dock('bot', 'composer')), 1);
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
  assert.equal(popText.includes('账号、云端与设备'), false, 'quick switcher must NOT contain legacy settings link');
  assert.equal(popText.includes('Wisle 账号'), false, 'quick switcher must NOT contain account settings link');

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
  assert.ok(text.includes('我的账号'));
  assert.ok(text.includes('查看明细'));
  assert.ok(!text.includes('Wisle 云端对话'));
  mini.findAll(tree, n => n.props?.['data-dshc-action'] === 'toggle-ledger')[0].props.onClick();
  const details = mini.collectText(mini.renderTree(mini.React.createElement(mod.CloudV2SettingsSection, { store })));
  assert.ok(details.includes('1,240 / 2,000 点'));
  assert.ok(details.includes('Wisle 云端对话'));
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
  assert.ok(mini.collectText(reconStrip).includes('网络重连中'));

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

test('StatusStrips renders compact auth-expired strip only for confirmed revocation/auth_expired codes (never generic 403/401), and copies diagnostics only on clipboard fulfillment', async () => {
  for (const reason of ['OAUTH_REFRESH_REVOKED', 'INVALID_GRANT', 'DEVICE_REVOKED', 'AUTH_REVOKED', 'AUTH_EXPIRED']) {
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
    assert.ok(text.includes('需重新登录'));
    assert.ok(text.includes('重新登录'));
    assert.equal(text.includes('重新登录后即可继续使用该云端会话'), false, 'must omit redundant explanatory subtitle');
    controller.dispose();
  }

  // Generic HTTP 403 / 401 / space-access denials must NOT falsely show auth-expired strip when authState is not auth_expired
  for (const reason of ['FORBIDDEN', 'UNAUTHORIZED', 'SPACE_ACCESS_DENIED']) {
    const { mod, mini } = await loadCloudV2Module();
    const store = mod.createCloudV2Store({ bridge: null });
    const controller = mod.createSwitchTransactionController(store, {});
    store.applySnapshot({
      signedIn: true,
      connections: [
        { connectionId: 'conn-p', kind: 'primary-cloud', origin: 'https://wisle.net', authState: 'authenticated', runtimeState: 'active', linkState: 'online', disabledReason: reason },
      ],
      targets: [
        { targetKey: 'tk-p', connectionId: 'conn-p', kind: 'primary-cloud', authState: 'authenticated', runtimeState: 'active', linkState: 'online', available: true, disabledReason: reason },
      ],
    });
    store.setEntityTarget('sess-1', { targetKey: 'tk-p', connectionId: 'conn-p', kind: 'primary-cloud', displayName: 'Wisle 云端' });
    const strip = mini.renderTree(
      mini.React.createElement(mod.ComposerStatusStrip, { store, controller, sessionId: 'sess-1' }),
    );
    assert.equal(strip, null, `generic reason ${reason} must not render auth-expired strip`);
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

test('icon-only launcher neutralizes the settings host’s asymmetric status inset', () => {
  const css = fs.readFileSync(path.join(PLUGIN_ROOT, 'src', 'client', 'cloud-v2.css'), 'utf8');
  const trigger = css.match(/\.dshc-launcher-trigger\s*\{([^}]+)\}/)?.[1];
  assert.match(trigger, /--settings-status-inset:\s*0px;/);
  assert.match(trigger, /place-items:\s*center;/);
});

test('account launcher menu viewport clips eclipse horizontal bleed without scrollbars and keeps 224px card width', () => {
  const launcherCss = fs.readFileSync(path.join(PLUGIN_ROOT, 'src', 'client', 'components', 'account-launcher.css'), 'utf8');
  const cardRule = launcherCss.match(/\.dshc-am-card\.dshc-am-card\s*\{([^}]+)\}/)?.[1] || '';
  assert.match(cardRule, /width:\s*224px;/);
  assert.match(cardRule, /min-width:\s*min\(224px,\s*calc\(100vw - 24px\)\);/);
  const viewportRule = launcherCss.match(/\.dshc-am-card\s*>\s*div\[role='presentation'\]:has\(>\s*\.dshc-am-body\)\s*\{([^}]+)\}/)?.[1] || '';
  assert.match(viewportRule, /overflow-x:\s*clip\s*!important;/);
  assert.doesNotMatch(viewportRule, /overflow-x:\s*hidden|max-height:/);
  assert.match(launcherCss, /\.dshc-am-item\.dshc-am-eclipse-row\s*\{[^}]*overflow-x:\s*clip;/);
  assert.doesNotMatch(launcherCss, /[A-Za-z0-9]+_viewport/);
});

test('account launcher tile matches sibling dock buttons and keeps avatar corner shapes identical', () => {
  const baseCss = fs.readFileSync(path.join(PLUGIN_ROOT, 'src', 'client', 'cloud-v2.css'), 'utf8');
  const launcherCss = fs.readFileSync(path.join(PLUGIN_ROOT, 'src', 'client', 'components', 'account-launcher.css'), 'utf8');
  const sidebarCss = fs.readFileSync(path.join(
    REPO_ROOT, 'vendor', 'deepseek-harness', 'packages', 'client', 'ui-sidebar', 'src', 'client', 'SidebarRoot.module.css',
  ), 'utf8');
  const ruleBody = (css, selector) => css.match(new RegExp(selector.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + '\\s*\\{([^}]+)\\}'))?.[1];
  const radiusValue = body => body.match(/border-radius:\s*([^;]+);/)?.[1].trim();
  const cornerShapeValue = body => body.match(/corner-shape:\s*([^;]+);/)?.[1].trim();

  const dockBtn = ruleBody(sidebarCss, '.dockBtn');
  assert.ok(dockBtn, 'reference .dockBtn rule must exist');
  assert.match(dockBtn, /width:\s*28px;/);
  assert.match(dockBtn, /height:\s*28px;/);

  const baseTrigger = ruleBody(baseCss, '.dshc-launcher-trigger');
  assert.equal(radiusValue(baseTrigger), radiusValue(dockBtn));
  assert.equal(cornerShapeValue(baseTrigger), undefined, 'trigger shares the global corner-shape token with .dockBtn');
  assert.match(baseTrigger, /box-shadow:\s*none;/);
  const dockTrigger = ruleBody(baseCss, "[data-dsh-sidebar-dock='true'] .dshc-launcher-trigger");
  assert.match(dockTrigger, /width:\s*28px;/);
  assert.match(dockTrigger, /height:\s*28px;/);

  const menuTrigger = ruleBody(launcherCss, ".dshc-launcher-root .dshc-launcher-trigger.dshc-launcher-trigger[aria-haspopup='menu']");
  assert.equal(radiusValue(menuTrigger), radiusValue(dockBtn));
  assert.equal(cornerShapeValue(menuTrigger), undefined);
  assert.match(menuTrigger, /box-shadow:\s*none;/);

  const dockHoverToken = ruleBody(sidebarCss, '.dockBtn[aria-expanded=\'true\']');
  const menuHover = ruleBody(launcherCss, ".dshc-launcher-root .dshc-launcher-trigger.dshc-launcher-trigger[aria-haspopup='menu']:is(:hover, [aria-expanded='true'])");
  assert.ok(menuHover.includes('var(--dsh-sidebar-dock-btn-hover-bg, var(--dsw-alias-interactive-bg-hover))'));
  assert.ok(dockHoverToken.includes('var(--dsh-sidebar-dock-btn-hover-bg, var(--dsw-alias-interactive-bg-hover))'));

  const launcherAvatar = ruleBody(launcherCss, '.dshc-launcher-trigger .dshc-account-avatar');
  assert.match(launcherAvatar, /width:\s*22px;/);
  assert.match(launcherAvatar, /height:\s*22px;/);
  assert.match(launcherAvatar, /overflow:\s*hidden;/);
  assert.match(launcherAvatar, /box-shadow:\s*none;/);
  const launcherAvatarImg = ruleBody(launcherCss, '.dshc-launcher-trigger .dshc-account-avatar img');
  assert.equal(cornerShapeValue(launcherAvatar), 'superellipse(1.5)');
  assert.equal(cornerShapeValue(launcherAvatarImg), cornerShapeValue(launcherAvatar));
});

test('primary authorization replaces saved identity until cancelled or signed in', async () => {
  const { mod, mini } = await loadCloudV2Module();
  const store = mod.createCloudV2Store({ bridge: { authAction: async () => ({ ok: true }) } });
  const saved = { connectionId: 'saved', kind: 'primary-cloud', displayName: 'Sample', authState: 'restoring' };
  const pending = { kind: 'primary-cloud', flowId: 'test' };
  store.applySnapshot({ connections: [saved], targets: [] });
  const mounted = mini.mount(mod.CloudV2SettingsSection, { store });
  const action = (id) => mini.findAll(mounted.tree, n => n.props?.['data-dshc-action'] === id).length;
  function update(snapshot) {
    store.applySnapshot(snapshot);
    mounted.rerender({ store });
    return mini.collectText(mounted.tree);
  }
  assert.match(update({}), /恢复中/);
  assert.doesNotMatch(mini.collectText(mounted.tree), /退出登录/);
  for (const authState of ['restoring', 'auth_expired']) {
    assert.doesNotMatch(update({ connections: [{ ...saved, authState }], pendingOAuth: pending }), /Sample|恢复中|重新登录/);
    assert.equal(action('oauth-reopen'), 1);
    assert.equal(action('oauth-cancel'), 1);
    assert.equal(action('oauth-login'), 0);
    assert.match(update({ pendingOAuth: null }), /Sample/);
  }
  assert.match(update({ pendingOAuth: { ...pending, phase: 'exchanging' } }), /正在完成登录/);
  assert.equal(action('oauth-reopen'), 0);
  assert.equal(action('oauth-cancel'), 1);
  const connections = [{ ...saved, authState: 'authenticated', generationId: 1 }];
  assert.doesNotMatch(update({ connections, pendingOAuth: { ...pending, phase: 'committing' } }), /等待浏览器|正在完成登录/);
  assert.equal(action('manage-account'), 1);
  assert.match(update({ pendingOAuth: pending }), /Sample/);
  assert.equal(action('oauth-cancel'), 1);
  assert.equal(action('manage-account'), 1);
  assert.doesNotMatch(update({ pendingOAuth: null }), /等待浏览器/);
});

test('Phase 1 3-axis state projection retains known targets and entityTargets across restoring, sleeping, warming, reconnecting, 5xx, and generic 403 while rendering restrained UX copy', async () => {
  const { mod, mini } = await loadCloudV2Module();
  const cloudKey = '1'.repeat(64);
  const store = mod.createCloudV2Store({
    bridge: {
      ensureReady: async () => ({ ok: false, probe: { reasonCode: 'RUNTIME_NOT_RUNNING' } }),
      onStateChanged: () => () => {},
    },
  });
  const controller = mod.createSwitchTransactionController(store, {});
  const baseTarget = {
    targetKey: cloudKey,
    connectionId: 'conn-p',
    kind: 'primary-cloud',
    spaceId: 'sp-1',
    generationId: 1,
    displayName: 'Wisle 云端',
    gatewayOrigin: 'http://127.0.0.1:41000',
    gatewayToken: 'tok-1',
  };

  store.applySnapshot({
    stateSeq: 1,
    signedIn: true,
    connections: [{ connectionId: 'conn-p', kind: 'primary-cloud', origin: 'https://wisle.net', authState: 'authenticated', runtimeState: 'active', linkState: 'online' }],
    targets: [{ ...baseTarget, authState: 'authenticated', runtimeState: 'active', linkState: 'online', available: true, accessGates: { known: true, canControl: true, canDispatch: true } }],
  });
  store.registry.bindSession('csk-cloud-1', cloudKey, 'native-1');
  store.setEntityTarget('sess-1', { ...baseTarget });

  const phases = [
    { name: 'restoring', conn: { authState: 'restoring', runtimeState: 'unknown', linkState: 'online' }, target: { authState: 'restoring', runtimeState: 'unknown', linkState: 'online', available: false }, expectedStrip: null, forbid: ['已断开', '需重新登录', '网络重连中'] },
    { name: 'sleeping', conn: { authState: 'authenticated', runtimeState: 'sleeping', linkState: 'online' }, target: { authState: 'authenticated', runtimeState: 'sleeping', linkState: 'online', available: true }, expectedStrip: 'runtime-paused', expect: ['休眠中'], forbid: ['已断开', '离线', '网络重连中'] },
    { name: 'warming', conn: { authState: 'authenticated', runtimeState: 'warming', linkState: 'online' }, target: { authState: 'authenticated', runtimeState: 'warming', linkState: 'online', available: true }, expectedStrip: 'warming', expect: ['启动中'], forbid: ['已断开', '网络重连中'] },
    { name: 'reconnecting', conn: { authState: 'authenticated', runtimeState: 'unknown', linkState: 'reconnecting', disabledReason: 'HTTP_503' }, target: { authState: 'authenticated', runtimeState: 'unknown', linkState: 'reconnecting', available: false, disabledReason: 'HTTP_503' }, expectedStrip: 'reconnecting', expect: ['网络重连中'], forbid: ['已断开', '需重新登录'] },
    { name: 'generic-403', conn: { authState: 'authenticated', runtimeState: 'active', linkState: 'online', disabledReason: 'FORBIDDEN' }, target: { authState: 'authenticated', runtimeState: 'active', linkState: 'online', available: true, disabledReason: 'FORBIDDEN' }, expectedStrip: null, forbid: ['已断开', '需重新登录'] },
  ];

  let seq = 2;
  for (const phase of phases) {
    store.applySnapshot({
      stateSeq: seq++,
      signedIn: phase.conn.authState === 'authenticated',
      connections: [{ connectionId: 'conn-p', kind: 'primary-cloud', origin: 'https://wisle.net', ...phase.conn }],
      targets: [{ ...baseTarget, ...phase.target }],
    });
    assert.ok(store.registry.get(cloudKey), `${phase.name} must keep target registered`);
    assert.equal(store.registry.hasKnown(cloudKey), true, `${phase.name} must retain known identity`);
    assert.equal(store.registry.resolveSessionTarget('csk-cloud-1'), cloudKey, `${phase.name} must preserve sessionToTarget`);
    assert.equal(store.getState().entityTargets['sess-1']?.targetKey, cloudKey, `${phase.name} must preserve entityTargets`);

    const strip = mini.renderTree(mini.React.createElement(mod.ComposerStatusStrip, { store, controller, sessionId: 'sess-1' }));
    if (phase.expectedStrip === null) {
      assert.equal(strip, null, `${phase.name} must keep status strip quiet`);
    } else {
      assert.equal(strip?.props?.['data-dshc-strip'], phase.expectedStrip, `${phase.name} strip mismatch`);
      const text = mini.collectText(strip);
      for (const word of phase.expect || []) assert.ok(text.includes(word), `${phase.name} expected "${word}" in "${text}"`);
      for (const word of phase.forbid || []) assert.equal(text.includes(word), false, `${phase.name} must not render "${word}"`);
    }

    const trigger = mini.renderTree(mini.React.createElement(mod.ComposerTargetTrigger, { store, sessionId: 'sess-1' }));
    const triggerText = mini.collectText(trigger);
    for (const word of phase.forbid || []) assert.equal(triggerText.includes(word), false, `${phase.name} trigger must not render "${word}"`);
  }

  // Confirmed auth_expired unregisters and clears entityTargets
  store.applySnapshot({
    stateSeq: seq++,
    signedIn: false,
    connections: [{ connectionId: 'conn-p', kind: 'primary-cloud', origin: 'https://wisle.net', authState: 'auth_expired', runtimeState: 'unknown', linkState: 'online', disabledReason: 'DEVICE_REVOKED' }],
    targets: [{ ...baseTarget, authState: 'auth_expired', runtimeState: 'unknown', linkState: 'online', available: false, disabledReason: 'DEVICE_REVOKED' }],
  });
  assert.equal(store.registry.get(cloudKey), null, 'auth_expired must unregister client');
  assert.equal(store.registry.hasKnown(cloudKey), false, 'auth_expired must clear known identity');
  assert.equal(store.registry.resolveSessionTarget('csk-cloud-1'), null, 'auth_expired must clear sessionToTarget');
  assert.equal(store.getState().entityTargets['sess-1'], undefined, 'auth_expired must clear entityTargets');

  controller.dispose();
  store.stop();
});

test('applySnapshot drops duplicate and older stateSeq snapshots and resets sequence tracking on restart', async () => {
  const { mod } = await loadCloudV2Module();
  const store = mod.createCloudV2Store({ bridge: null });
  const cloudKey = '2'.repeat(64);

  store.start();
  store.applySnapshot({
    stateSeq: 10,
    signedIn: true,
    connections: [{ connectionId: 'conn-1', kind: 'primary-cloud', origin: 'https://wisle.net', authState: 'authenticated', displayName: 'New Name' }],
    targets: [{ targetKey: cloudKey, connectionId: 'conn-1', kind: 'primary-cloud', spaceId: 'sp-1', authState: 'authenticated', runtimeState: 'active', linkState: 'online', displayName: 'New Name' }],
  });
  assert.equal(store.getState().targets[0].displayName, 'New Name');

  // Same stateSeq is dropped
  store.applySnapshot({
    stateSeq: 10,
    signedIn: true,
    connections: [{ connectionId: 'conn-1', kind: 'primary-cloud', origin: 'https://wisle.net', authState: 'authenticated', displayName: 'Duplicate Name' }],
    targets: [{ targetKey: cloudKey, connectionId: 'conn-1', kind: 'primary-cloud', spaceId: 'sp-1', authState: 'authenticated', runtimeState: 'sleeping', linkState: 'online', displayName: 'Duplicate Name' }],
  });
  assert.equal(store.getState().targets[0].displayName, 'New Name');

  // Older stateSeq is dropped
  store.applySnapshot({
    stateSeq: 9,
    signedIn: false,
    connections: [],
    targets: [],
  });
  assert.equal(store.getState().signedIn, true);
  assert.equal(store.getState().targets.length, 1);

  // stop() -> start() resets lastSeq so a restarted bridge starting at stateSeq: 1 is accepted
  store.stop();
  store.start();
  store.applySnapshot({
    stateSeq: 1,
    signedIn: true,
    connections: [{ connectionId: 'conn-1', kind: 'primary-cloud', origin: 'https://wisle.net', authState: 'authenticated', displayName: 'Fresh Start' }],
    targets: [{ targetKey: cloudKey, connectionId: 'conn-1', kind: 'primary-cloud', spaceId: 'sp-1', authState: 'authenticated', runtimeState: 'warming', linkState: 'online', displayName: 'Fresh Start' }],
  });
  assert.equal(store.getState().targets[0].displayName, 'Fresh Start');
  store.stop();
});

test('syncAccount recovers offline empty boot via refresh(), avoids short-circuiting renderer Reconnecting, and skips reconnectAll for auth_expired/restoring/sleeping', async () => {
  const { mod, sandbox } = await loadCloudV2Module();
  const listeners = new Map();
  sandbox.window = {
    addEventListener(type, fn) { listeners.set(type, fn); },
    removeEventListener(type, fn) { if (listeners.get(type) === fn) listeners.delete(type); },
    innerWidth: 1280,
    innerHeight: 800,
  };
  const cloudKey = '3'.repeat(64);
  let getStateCalls = 0;
  let getStateFail = true;
  const authActions = [];
  const bridge = {
    getState: async () => {
      getStateCalls += 1;
      if (getStateFail) throw new Error('offline boot');
      return {
        stateSeq: 2,
        signedIn: true,
        connections: [{ connectionId: 'conn-p', kind: 'primary-cloud', origin: 'https://wisle.net', authState: 'authenticated', runtimeState: 'active', linkState: 'online' }],
        targets: [{ targetKey: cloudKey, connectionId: 'conn-p', kind: 'primary-cloud', spaceId: 'sp-1', authState: 'authenticated', runtimeState: 'active', linkState: 'online', available: true }],
      };
    },
    onStateChanged: () => () => {},
    authAction: async (payload) => { authActions.push(payload); return { ok: true }; },
  };
  const store = mod.createCloudV2Store({ bridge });
  store.start();
  await new Promise((r) => setImmediate(r));
  assert.equal(getStateCalls, 1);
  assert.ok(store.getState().connectionError, 'offline boot sets connectionError');

  // 1. Offline boot recovery on online/focus calls refresh() (NOT reconnectAll)
  getStateFail = false;
  listeners.get('online')();
  await new Promise((r) => setImmediate(r));
  assert.equal(getStateCalls, 2, 'online after offline empty boot must call refresh()');
  assert.equal(authActions.length, 0);
  assert.equal(store.getState().signedIn, true);

  // 2. Main says Connected/online while renderer targetStates says Reconnecting -> MUST NOT short-circuit
  store.setState({ targetStates: { [cloudKey]: 'Reconnecting' } });
  listeners.get('focus')();
  await new Promise((r) => setImmediate(r));
  assert.ok(authActions.some((a) => a.action === 'reconnectAll'), 'renderer Reconnecting must trigger reconnectAll even when main says Connected/online');

  // 3. auth_expired, restoring, and sleeping skip reconnectAll on focus
  let seq = 3;
  for (const stateCase of [
    { authState: 'auth_expired', runtimeState: 'unknown', linkState: 'offline' },
    { authState: 'restoring', runtimeState: 'unknown', linkState: 'reconnecting' },
    { authState: 'authenticated', runtimeState: 'sleeping', linkState: 'online' },
  ]) {
    authActions.length = 0;
    store.applySnapshot({
      stateSeq: seq++,
      signedIn: stateCase.authState === 'authenticated',
      connections: [{ connectionId: 'conn-p', kind: 'primary-cloud', origin: 'https://wisle.net', ...stateCase }],
      targets: [{ targetKey: cloudKey, connectionId: 'conn-p', kind: 'primary-cloud', spaceId: 'sp-1', ...stateCase }],
    });
    store.setState({ targetStates: {} });
    listeners.get('focus')();
    await new Promise((r) => setImmediate(r));
    assert.equal(authActions.length, 0, `${stateCase.authState}/${stateCase.runtimeState} must NOT spam reconnectAll on focus`);
  }

  store.stop();
});

test('SPACE_ACCESS_DENIED target with generationId 0, transport null, and capabilities null does not throw, keeps identity in state.targets, skips registry registration, and renders 无空间权限 with reconnect in AccountControls', async () => {
  const { mod, mini } = await loadCloudV2Module();
  const cloudKey = '5'.repeat(64);
  const store = mod.createCloudV2Store({ bridge: null });
  const spaceDeniedTarget = {
    targetKey: cloudKey,
    connectionId: 'conn-denied',
    kind: 'primary-cloud',
    spaceId: 'sp-denied',
    generationId: 0,
    transport: null,
    capabilities: null,
    displayName: 'Wisle 云端',
    authState: 'authenticated',
    runtimeState: 'unknown',
    linkState: 'reconnecting',
    authenticated: true,
    available: false,
    disabledReason: 'SPACE_ACCESS_DENIED',
    accessGates: { known: true, canControl: false, canDispatch: false },
  };
  const spaceDeniedConnection = {
    connectionId: 'conn-denied',
    kind: 'primary-cloud',
    origin: 'https://wisle.net',
    userId: 'u-alice',
    spaceId: 'sp-denied',
    targetKey: cloudKey,
    displayName: 'Wisle 云端',
    generationId: 0,
    authState: 'authenticated',
    runtimeState: 'unknown',
    linkState: 'reconnecting',
    connectionState: 'Degraded',
    authenticated: true,
    available: false,
    disabledReason: 'SPACE_ACCESS_DENIED',
    accessGates: { known: true, canControl: false, canDispatch: false },
  };

  // (1) applySnapshot must NOT throw TypeError on capabilities: null
  assert.doesNotThrow(() => {
    store.applySnapshot({
      stateSeq: 1,
      signedIn: true,
      primaryConnectionId: 'conn-denied',
      connections: [spaceDeniedConnection],
      targets: [
        { targetKey: 'local', kind: 'local', connectionId: 'local', displayName: '本机' },
        spaceDeniedTarget,
      ],
    });
  });

  // (2) Known target identity stays in state.targets
  const retained = store.getState().targets.find((t) => t.targetKey === cloudKey);
  assert.ok(retained, 'SPACE_ACCESS_DENIED target must stay in state.targets');
  assert.equal(retained.disabledReason, 'SPACE_ACCESS_DENIED');

  // (3) No dead transport client is registered in EnvironmentRegistry
  assert.equal(store.registry.get(cloudKey), null, 'generationId 0 / canControl false must not register transport client');

  // (4) AccountControls renders concise 无空间权限 tag and keeps 重新连接 visible
  const settingsTree = mini.renderTree(mini.React.createElement(mod.CloudV2SettingsSection, { store }));
  const settingsText = mini.collectText(settingsTree);
  assert.ok(settingsText.includes('无空间权限'), `expected 无空间权限 in AccountControls, got: ${settingsText}`);
  assert.ok(settingsText.includes('重新连接'), `expected 重新连接 button in AccountControls, got: ${settingsText}`);

  // Also ensure direct registry.register with capabilities: null stays null-safe
  const tempKey = '6'.repeat(64);
  assert.doesNotThrow(() => {
    store.registry.register({
      targetKey: tempKey,
      targetRef: { kind: 'primary-cloud', connectionId: 'conn-null-caps', spaceId: 'sp-1', displayName: 'Null Caps' },
      generationId: 1,
      gatewayOrigin: 'http://127.0.0.1:41000',
      gatewayToken: 'tok-null-caps',
      capabilities: null,
    });
  });
  assert.equal(store.registry.get(tempKey)?.capabilities.protocolVersion, 1);
  store.registry.unregister(tempKey, 1);
  store.stop();
});

test('E2E wake-on-use: open cloud session tab survives Sleeping -> direct session/prompt triggers single Warming->Active wake, delivers message, refreshes catalog, keeps tab open, 0 error toasts', async () => {
  const { mod, sandbox } = await loadCloudV2Module({ AbortSignal, TextEncoder });
  const cloudKey = '7'.repeat(64);
  const { clientKey } = await import(pathToFileURL(path.join(PLUGIN_ROOT, 'src', 'client', 'target-addresses.js')).href);
  const sessionKey = clientKey(cloudKey, 'native-e2e-1');
  const clearedTabs = [];
  const sentPrompts = [];
  const wakeCalls = [];
  const catalogRefreshes = [];
  let awake = true;
  let stateSeq = 1;
  let onStateChanged = null;

  const baseTarget = (overrides = {}) => ({
    targetKey: cloudKey,
    connectionId: 'conn-e2e',
    kind: 'primary-cloud',
    spaceId: 'sp-e2e',
    generationId: 1,
    transport: 'desktop-ipc',
    displayName: 'Wisle 云端',
    authState: 'authenticated',
    runtimeState: 'active',
    linkState: 'online',
    available: true,
    capabilities: { protocolVersion: 2, sessionReadMode: 'readOpen', stagedRead: true },
    accessGates: { known: true, canControl: true, canDispatch: true },
    ...overrides,
  });

  const store = mod.createCloudV2Store({
    host: {
      sessions: {
        handleSessionAdded() {},
        handleSessionRemoved() {},
        handleControlFrame() {},
      },
      modelDirectories: {
        refreshTargetCatalog: async (tk) => { catalogRefreshes.push(tk); },
      },
      uiWorkspace: {
        clearMatchingSessions: (pred) => { if (pred(sessionKey)) clearedTabs.push(sessionKey); },
      },
    },
    bridge: {
      getState: async () => ({
        stateSeq: stateSeq++,
        signedIn: true,
        connections: [{ connectionId: 'conn-e2e', kind: 'primary-cloud', origin: 'https://wisle.net', authState: 'authenticated', runtimeState: 'active', linkState: 'online' }],
        targets: [
          { targetKey: 'local', kind: 'local', connectionId: 'local', displayName: '本机' },
          baseTarget(),
        ],
      }),
      onStateChanged: (fn) => { onStateChanged = fn; return () => { onStateChanged = null; }; },
      ensureReady: async ({ wake }) => {
        wakeCalls.push(wake);
        if (!wake) {
          return awake
            ? { ok: true, probe: { capabilities: { protocolVersion: 2, sessionReadMode: 'readOpen', stagedRead: true } } }
            : { ok: false, probe: { reasonCode: 'RUNTIME_SLEEPING' } };
        }
        awake = true;
        return { ok: true, probe: { capabilities: { protocolVersion: 2, sessionReadMode: 'readOpen', stagedRead: true } } };
      },
      readOffline: async () => ({
        ok: true,
        value: {
          sessions: [{ sessionId: 'native-e2e-1', cwd: '/work' }],
          workspace: { items: [], archivedSessionIds: [], pinnedSessionIds: [] },
        },
      }),
      dataRequest: async (msg) => {
        if (msg.action === 'open') return { ok: true, value: null };
        if (msg.action === 'next') return { ok: true, value: { done: true } };
        if (msg.action === 'cancel') return { ok: true, value: null };
        if (msg.action === 'rpc' && msg.endpoint === 'session/list') {
          return { ok: true, value: { ok: true, value: { items: [{ sessionId: 'native-e2e-1' }] } } };
        }
        if (msg.action === 'rpc' && msg.endpoint === 'session/prompt') {
          sentPrompts.push(msg.payload);
          return { ok: true, value: { ok: true, value: { accepted: true, sessionId: 'native-e2e-1' } } };
        }
        return { ok: true, value: { ok: true, value: {} } };
      },
    },
  });

  store.start();
  await store.refresh();
  store.registry.bindSession(sessionKey, cloudKey, 'native-e2e-1');
  store.setEntityTarget(sessionKey, baseTarget());
  await new Promise((r) => setImmediate(r));

  // Sandbox transitions to Sleeping while the session tab remains open.
  awake = false;
  onStateChanged({
    stateSeq: stateSeq++,
    signedIn: true,
    connections: [{ connectionId: 'conn-e2e', kind: 'primary-cloud', origin: 'https://wisle.net', authState: 'authenticated', runtimeState: 'sleeping', linkState: 'online' }],
    targets: [
      { targetKey: 'local', kind: 'local', connectionId: 'local', displayName: '本机' },
      baseTarget({ runtimeState: 'sleeping', state: 'Sleeping' }),
    ],
  });
  await new Promise((r) => setImmediate(r));
  assert.equal(store.getState().targetStates[cloudKey], 'Sleeping');
  assert.deepEqual(clearedTabs, [], 'open tab must stay open when sandbox sleeps');

  // User sends session/prompt directly on the open sleeping tab.
  const wakeBefore = wakeCalls.length;
  const seenStates = [];
  const unsub = store.subscribe(() => seenStates.push(store.getState().targetStates[cloudKey]));
  const result = await sandbox.__DSH_TRANSPORT__.routes.call(
    { call: () => assert.fail('cloud prompt must never fall back to local') },
    '/api',
    'session/prompt',
    { args: { request: { address: { sessionId: sessionKey }, content: 'hello after sleep' } } },
  );
  unsub();
  await new Promise((r) => setImmediate(r));

  assert.equal(result.ok, true);
  assert.deepEqual(wakeCalls.slice(wakeBefore), [true], 'must trigger exactly one transparent interactive wake');
  assert.ok(seenStates.includes('Warming') && seenStates.includes('Connected'), `expected Warming -> Connected transition, got ${JSON.stringify(seenStates)}`);
  assert.equal(seenStates.includes('Reconnecting'), false);
  assert.equal(sentPrompts.length, 1);
  assert.equal(sentPrompts[0].args.request.address.sessionId, 'native-e2e-1');
  assert.deepEqual(clearedTabs, [], 'tab must never close across sleep/wake');
  assert.equal('toast' in store.getState(), false, '0 error toasts');
  assert.deepEqual(Object.keys(store.getState().issues), [], '0 inline error issues');
  assert.ok(catalogRefreshes.includes(cloudKey), 'remote models/catalog must refresh on Sleeping -> Active');
  store.stop();
});

test('previously attached target dropping to generationId 0 with accessGates.canControl false suspends/detaches dead transport without closing tabs or wiping known/sessionToTarget, then cleans up on explicit removal', async () => {
  const { mod } = await loadCloudV2Module();
  const cloudKey = '8'.repeat(64);
  const clearedTabs = [];
  const removedSessions = [];
  const removedWorkspaces = [];
  const store = mod.createCloudV2Store({
    host: {
      sessions: {
        list: { getSnapshot: () => ({ byId: { 'csk-1': { id: 'csk-1', target: { targetKey: cloudKey } } } }) },
        handleSessionRemoved: (id) => removedSessions.push(id),
      },
      workspaces: {
        list: {
          getSnapshot: () => ({ items: [{ workspaceId: 'ws-1', target: { targetKey: cloudKey } }] }),
          removeView: (id) => removedWorkspaces.push(id),
        },
      },
      uiWorkspace: { clearMatchingSessions: (pred) => { if (pred('csk-1')) clearedTabs.push('csk-1'); } },
    },
    bridge: null,
  });

  store.applySnapshot({
    stateSeq: 1,
    signedIn: true,
    connections: [{ connectionId: 'conn-1', kind: 'primary-cloud', origin: 'https://wisle.net', authState: 'authenticated', runtimeState: 'active', linkState: 'online' }],
    targets: [{
      targetKey: cloudKey, connectionId: 'conn-1', kind: 'primary-cloud', spaceId: 'sp-1',
      generationId: 1, gatewayOrigin: 'http://127.0.0.1:41000', gatewayToken: 'tok-1',
      authState: 'authenticated', runtimeState: 'active', linkState: 'online', available: true,
      accessGates: { known: true, canControl: true, canDispatch: true },
    }],
  });
  store.registry.bindSession('csk-1', cloudKey, 'native-1');
  store.setEntityTarget('csk-1', { targetKey: cloudKey, kind: 'primary-cloud', connectionId: 'conn-1', generationId: 1 });
  let resetCalled = 0;
  const liveClient = store.registry.get(cloudKey);
  const origReset = liveClient.rpc.resetStreams;
  liveClient.rpc.resetStreams = () => { resetCalled += 1; return origReset(); };

  // Drop to generationId 0 with accessGates.canControl false (e.g. post-detach SPACE_ACCESS_DENIED)
  store.applySnapshot({
    stateSeq: 2,
    signedIn: true,
    connections: [{ connectionId: 'conn-1', kind: 'primary-cloud', origin: 'https://wisle.net', authState: 'authenticated', runtimeState: 'unknown', linkState: 'reconnecting', disabledReason: 'SPACE_ACCESS_DENIED' }],
    targets: [{
      targetKey: cloudKey, connectionId: 'conn-1', kind: 'primary-cloud', spaceId: 'sp-1',
      generationId: 0, transport: null, capabilities: null,
      authState: 'authenticated', runtimeState: 'unknown', linkState: 'reconnecting', available: false,
      disabledReason: 'SPACE_ACCESS_DENIED',
      accessGates: { known: true, canControl: false, canDispatch: false },
    }],
  });

  assert.equal(resetCalled, 1, 'dead transport streams must be reset cleanly');
  assert.equal(store.registry.get(cloudKey)?.accessGates?.canControl, false);
  assert.equal(store.registry.hasKnown(cloudKey), true, 'known identity must remain preserved');
  assert.equal(store.registry.resolveSessionTarget('csk-1'), cloudKey, 'sessionToTarget must remain preserved');
  assert.deepEqual(clearedTabs, [], 'open tabs must not be closed');
  assert.deepEqual(removedSessions, []);

  // Subsequent logout/removal snapshot removes the target after suspension -> MUST clean up tabs/sessions/workspaces.
  store.applySnapshot({
    stateSeq: 3,
    signedIn: false,
    connections: [],
    targets: [{ targetKey: 'local', kind: 'local', connectionId: 'local', displayName: '本机' }],
  });
  assert.equal(store.registry.get(cloudKey), null);
  assert.deepEqual(clearedTabs, ['csk-1']);
  assert.deepEqual(removedSessions, ['csk-1']);
  assert.deepEqual(removedWorkspaces, ['ws-1']);
  store.stop();
});

test('store wires setModelCatalogHandler on attached EnvironmentClient and Sleeping push before probe populates offline directory with 0 wakes on passive readOpen', async () => {
  const { mod, sandbox } = await loadCloudV2Module({ AbortSignal, TextEncoder });
  const cloudKey = '9'.repeat(64);
  const { clientKey } = await import(pathToFileURL(path.join(PLUGIN_ROOT, 'src', 'client', 'target-addresses.js')).href);
  const sessionKey = clientKey(cloudKey, 'native-ui-sleep-1');
  const pendingProbe = Promise.withResolvers();
  const probes = [];
  const offlineCalls = [];
  let stateSeq = 1;
  let onStateChanged = null;
  let awake = false;

  const baseTarget = (overrides = {}) => ({
    targetKey: cloudKey,
    connectionId: 'conn-ui-sleep',
    kind: 'primary-cloud',
    spaceId: 'sp-ui-sleep',
    generationId: 1,
    transport: 'desktop-ipc',
    displayName: 'Wisle 云端',
    authState: 'authenticated',
    runtimeState: 'active',
    linkState: 'online',
    available: true,
    capabilities: { protocolVersion: 2, sessionReadMode: 'readOpen', stagedRead: true },
    accessGates: { known: true, canControl: true, canDispatch: true },
    ...overrides,
  });

  const store = mod.createCloudV2Store({
    host: {
      sessions: { handleSessionAdded() {}, handleSessionRemoved() {}, handleControlFrame() {} },
    },
    bridge: {
      getState: async () => ({
        stateSeq: stateSeq++,
        signedIn: true,
        connections: [{ connectionId: 'conn-ui-sleep', kind: 'primary-cloud', origin: 'https://wisle.net', authState: 'authenticated', runtimeState: 'active', linkState: 'online' }],
        targets: [{ targetKey: 'local', kind: 'local', connectionId: 'local', displayName: '本机' }, baseTarget()],
      }),
      onStateChanged: (fn) => { onStateChanged = fn; return () => { onStateChanged = null; }; },
      ensureReady: async ({ wake }) => {
        probes.push(wake);
        if (!wake) return pendingProbe.promise;
        awake = true;
        return { ok: true, probe: { capabilities: { protocolVersion: 2, sessionReadMode: 'readOpen', stagedRead: true } } };
      },
      readOffline: async (input) => {
        offlineCalls.push(input);
        if (input.sessionId) {
          return { ok: true, value: { frame: { type: 'snapshot', cursor: 9, records: [{ event: { seq: 9 } }], hasMore: false } } };
        }
        return { ok: true, value: { sessions: [{ sessionId: 'native-ui-sleep-1' }], workspace: { items: [], archivedSessionIds: [], pinnedSessionIds: [] } } };
      },
      dataRequest: async (msg) => {
        if (msg.action === 'rpc' && msg.endpoint === 'models/catalog') {
          return { ok: true, value: { ok: true, value: { default: { provider: 'wisle', model: 'r1' }, groups: [] } } };
        }
        return { ok: true, value: { ok: true, value: {} } };
      },
    },
  });

  store.start();
  await store.refresh();
  store.registry.bindSession(sessionKey, cloudKey, 'native-ui-sleep-1');
  await new Promise((r) => setImmediate(r));
  assert.deepEqual(probes, [false]);

  // Main pushes Sleeping BEFORE passive probe returns.
  onStateChanged({
    stateSeq: stateSeq++,
    signedIn: true,
    connections: [{ connectionId: 'conn-ui-sleep', kind: 'primary-cloud', origin: 'https://wisle.net', authState: 'authenticated', runtimeState: 'sleeping', linkState: 'online' }],
    targets: [{ targetKey: 'local', kind: 'local', connectionId: 'local', displayName: '本机' }, baseTarget({ runtimeState: 'sleeping', state: 'Sleeping' })],
  });
  await new Promise((r) => setImmediate(r));
  pendingProbe.resolve({ ok: true, probe: { capabilities: { protocolVersion: 2, sessionReadMode: 'readOpen' } } });
  await new Promise((r) => setImmediate(r));

  assert.equal(store.getState().targetStates[cloudKey], 'Sleeping');
  assert.ok(offlineCalls.length >= 1, 'offline directory must be populated when Sleeping arrives before probe returns');

  // Passive session/readOpen (even with ClientStreamHandle uplink) must perform 0 wakes and yield cached offline snapshot.
  const iter = sandbox.__DSH_TRANSPORT__.routes.open(
    () => assert.fail('must not hit local'),
    'session/readOpen',
    { args: { request: { sessionId: sessionKey, activate: false } } },
    undefined,
    { async *[Symbol.asyncIterator]() {} },
  );
  const frame = await iter.next();
  assert.equal(frame.done, false);
  assert.equal(frame.value.cursor, 9);
  assert.deepEqual(probes, [false]);
  await iter.return();

  // Default EnvironmentClient.fetchModelCatalog() stays passive (0 wakes on sleeping cloud).
  await assert.rejects(
    () => store.registry.get(cloudKey).fetchModelCatalog(),
    (err) => err?.code === 'RUNTIME_NOT_RUNNING',
  );
  assert.deepEqual(probes, [false]);
  assert.equal(awake, false);

  // Explicit interactive fetchModelCatalog wakes sleeping cloud once via setModelCatalogHandler.
  const catalog = await store.registry.get(cloudKey).fetchModelCatalog(undefined, { intent: 'interactive' });
  assert.equal(catalog.default.model, 'r1');
  assert.deepEqual(probes, [false, true]);
  assert.equal(awake, true);
  store.stop();
});

test('4C.3: rapid A->B->C and A->B->A navigation focus guard updates ownership without hijacking active tab', async () => {
  const { mod } = await loadCloudV2Module();
  const local = { kind: 'local', connectionId: 'local', targetKey: 'local' };
  const cloud = { kind: 'primary-cloud', connectionId: 'account', spaceId: 'space', targetKey: 'cloud' };
  const snapshot = { connections: [cloud], targets: [local, cloud], activeTransfers: [] };

  const makeHarness = (activeRef, navRef) => {
    const opened = [];
    const retired = [];
    const moved = [];
    const store = mod.createCloudV2Store({
      getActiveSessionId: () => activeRef.current,
      bridge: {
        getState: async () => snapshot,
        transferStart: async ({ opId }) => ({ ok: true, opId, state: 'SWITCHING' }),
        transferRespond: async () => ({ ok: true }),
      },
    });
    store.applySnapshot(snapshot);
    const controller = mod.createSwitchTransactionController(store, {
      ...(navRef ? { getNavigationVersion: () => navRef.current } : {}),
      retainSession: (sid, { targetKey }) => ({
        ready: Promise.resolve({
          session: { getSnapshot: () => ({ openState: 'open', modelSelection: { next: 'model' } }) },
          boundTargetKey: targetKey,
          boundClientSessionKey: sid,
          appliedSeq: 10,
        }),
        release: () => {},
      }),
      resolveTargetCatalog: async () => ({ status: 'ready', models: [{ id: 'model' }], defaultModelId: 'model' }),
      activateSessionTab: (sid) => opened.push(sid),
      retireSessionTab: (sid) => {
        retired.push(sid);
        // Mirror real uiWorkspace.clearMatchingSessions clearing mainSessionId & advancing navigation.
        if (activeRef.current === sid) {
          activeRef.current = null;
          if (navRef) navRef.current += 1;
        }
      },
      onMoved: (ev) => moved.push(ev),
    });
    const run = async (sourceId, destId) => {
      const switching = controller.switchEntity({ entityId: sourceId, srcTarget: local, dstTarget: cloud });
      const { opId } = store.getState().entityLifecycles[sourceId];
      await controller.processTransferRecord({
        opId, entityId: sourceId, entityKind: 'session', dstTargetKey: 'cloud',
        sourceSessionId: sourceId, targetClientSessionKey: destId, state: 'AWAITING_HYDRATION',
        pendingPrompt: { stage: 'ui_hydrated', nonce: 'b'.repeat(32), targetKey: 'cloud', clientSessionKey: destId, targetThroughSeq: 10 },
      });
      await switching;
      return opId;
    };
    const finish = (opId, sourceId, destId) => controller.processTransferRecord({
      opId, entityId: sourceId, entityKind: 'session', dstTargetKey: 'cloud',
      sourceSessionId: sourceId, targetClientSessionKey: destId, state: 'COMPLETED', destinationVerified: true,
    });
    return { store, controller, opened, retired, moved, run, finish };
  };

  // Case 1: Rapid A -> B -> C while A is switching -> ownership updated, tab NOT hijacked.
  const active1 = { current: 'A' };
  const h1 = makeHarness(active1, null);
  const op1 = await h1.run('A', 'A-cloud');
  active1.current = 'B';
  active1.current = 'C';
  await h1.finish(op1, 'A', 'A-cloud');
  assert.deepEqual(h1.opened, [], 'must NOT hijack tab when user navigated A->B->C');
  assert.deepEqual(h1.retired, ['A'], 'source tab retirement must still run');
  assert.equal(h1.moved.length, 1, 'onMoved must still run');
  assert.equal(h1.store.getState().entityTargets['A-cloud']?.targetKey, 'cloud');
  assert.equal(h1.store.getState().entityLifecycles.A?.lifecycle, 'ACTIVE');
  h1.controller.dispose();

  // Case 2: A -> B -> A with navigation version bump -> tab NOT hijacked.
  const active2 = { current: 'A' };
  const nav2 = { current: 1 };
  const h2 = makeHarness(active2, nav2);
  const op2 = await h2.run('A', 'A-cloud-2');
  active2.current = 'B';
  nav2.current = 2;
  active2.current = 'A';
  nav2.current = 3;
  await h2.finish(op2, 'A', 'A-cloud-2');
  assert.deepEqual(h2.opened, [], 'must NOT hijack tab when navigation version changed (A->B->A)');
  assert.equal(h2.store.getState().entityTargets['A-cloud-2']?.targetKey, 'cloud');
  h2.controller.dispose();

  // Case 3: User stayed on A with matching navigation version -> tab activates BEFORE retire clears focus.
  const active3 = { current: 'A' };
  const nav3 = { current: 7 };
  const h3 = makeHarness(active3, nav3);
  const op3 = await h3.run('A', 'A-cloud-3');
  await h3.finish(op3, 'A', 'A-cloud-3');
  assert.deepEqual(h3.opened, ['A-cloud-3'], 'must activate before retireSessionTab clears activeSessionId and bumps nav version');
  assert.deepEqual(h3.retired, ['A']);
  assert.equal(h3.store.getState().entityTargets['A-cloud-3']?.targetKey, 'cloud');
  h3.controller.dispose();

  // Case 4: reverseOf returnToLocal while user stays on entityId (sourceSessionId is the unopened refused cloud session).
  const active4 = { current: 'A' };
  const h4 = makeHarness(active4, null);
  await h4.controller.processTransferRecord({
    opId: 'op-ret-4', reverseOf: 'op-out-4', entityId: 'A', entityKind: 'session',
    dstTargetKey: 'local', sourceSessionId: 'refused-cloud-4', targetClientSessionKey: 'A-local-4',
    state: 'AWAITING_HYDRATION',
    pendingPrompt: { stage: 'ui_hydrated', nonce: 'c'.repeat(32), targetKey: 'local', clientSessionKey: 'A-local-4', targetThroughSeq: 10 },
  });
  await h4.controller.processTransferRecord({
    opId: 'op-ret-4', reverseOf: 'op-out-4', entityId: 'A', entityKind: 'session',
    dstTargetKey: 'local', sourceSessionId: 'refused-cloud-4', targetClientSessionKey: 'A-local-4',
    state: 'COMPLETED', destinationVerified: true,
  });
  assert.deepEqual(h4.opened, ['A-local-4'], 'reverseOf returnToLocal must activate when user stayed on entityId');
  h4.controller.dispose();

  // Case 5: reverseOf returnToLocal started while viewing unrelated session X must NOT steal focus.
  const active5 = { current: 'X' };
  const h5 = makeHarness(active5, null);
  await h5.controller.processTransferRecord({
    opId: 'op-ret-5', reverseOf: 'op-out-5', entityId: 'A', entityKind: 'session',
    dstTargetKey: 'local', sourceSessionId: 'refused-cloud-5', targetClientSessionKey: 'A-local-5',
    state: 'AWAITING_HYDRATION',
    pendingPrompt: { stage: 'ui_hydrated', nonce: 'd'.repeat(32), targetKey: 'local', clientSessionKey: 'A-local-5', targetThroughSeq: 10 },
  });
  await h5.controller.processTransferRecord({
    opId: 'op-ret-5', reverseOf: 'op-out-5', entityId: 'A', entityKind: 'session',
    dstTargetKey: 'local', sourceSessionId: 'refused-cloud-5', targetClientSessionKey: 'A-local-5',
    state: 'COMPLETED', destinationVerified: true,
  });
  assert.deepEqual(h5.opened, [], 'reverseOf returnToLocal must not steal focus from unrelated tab X');
  h5.controller.dispose();
});

test('4C.4: session/prompt across reactive RUNTIME_SLEEPING boundary wakes once and retries at most once', async () => {
  const { mod, sandbox } = await loadCloudV2Module({ AbortSignal, TextEncoder });
  const cloudKey = 'a'.repeat(64);
  const { clientKey } = await import(pathToFileURL(path.join(PLUGIN_ROOT, 'src', 'client', 'target-addresses.js')).href);
  const sessionKey = clientKey(cloudKey, 'native-idem-1');

  const runCase = async (failAlways) => {
    const wakes = [];
    let promptAttempts = 0;
    const store = mod.createCloudV2Store({
      host: { sessions: { handleSessionAdded() {}, handleSessionRemoved() {}, handleControlFrame() {} } },
      bridge: {
        getState: async () => ({
          stateSeq: 1,
          signedIn: true,
          connections: [{ connectionId: 'conn-i', kind: 'primary-cloud', origin: 'https://wisle.net', authState: 'authenticated', runtimeState: 'active', linkState: 'online' }],
          targets: [
            { targetKey: 'local', kind: 'local', connectionId: 'local', displayName: '本机' },
            {
              targetKey: cloudKey, connectionId: 'conn-i', kind: 'primary-cloud', spaceId: 'sp-i',
              generationId: 1, transport: 'desktop-ipc', displayName: 'Wisle 云端',
              authState: 'authenticated', runtimeState: 'active', linkState: 'online', available: true,
              capabilities: { protocolVersion: 2, sessionReadMode: 'readOpen', stagedRead: true },
              accessGates: { known: true, canControl: true, canDispatch: true },
            },
          ],
        }),
        onStateChanged: () => () => {},
        ensureReady: async ({ wake }) => {
          if (wake) wakes.push(true);
          return { ok: true, probe: { capabilities: { protocolVersion: 2, sessionReadMode: 'readOpen', stagedRead: true } } };
        },
        dataRequest: async (msg) => {
          if (msg.action === 'open') return { ok: true, value: null };
          if (msg.action === 'next') return { ok: true, value: { done: true } };
          if (msg.action === 'cancel') return { ok: true, value: null };
          if (msg.action === 'rpc' && msg.endpoint === 'session/prompt') {
            promptAttempts += 1;
            if (failAlways || promptAttempts === 1) {
              return { ok: true, value: { ok: false, error: { code: 'RUNTIME_SLEEPING', message: 'sleeping' } } };
            }
            return { ok: true, value: { ok: true, value: { accepted: true, attempt: promptAttempts } } };
          }
          return { ok: true, value: { ok: true, value: {} } };
        },
      },
    });
    store.start();
    await store.refresh();
    store.registry.bindSession(sessionKey, cloudKey, 'native-idem-1');
    const result = await sandbox.__DSH_TRANSPORT__.routes.call(
      { call: () => assert.fail('must not hit local') },
      '/api',
      'session/prompt',
      { args: { request: { address: { sessionId: sessionKey }, content: 'once' } } },
    );
    store.stop();
    return { result, wakes, promptAttempts };
  };

  const recovered = await runCase(false);
  assert.equal(recovered.result.ok, true);
  assert.deepEqual(recovered.wakes, [true], 'must wake exactly once');
  assert.equal(recovered.promptAttempts, 2, '1 sleeping miss + exactly 1 replay');

  const bounded = await runCase(true);
  assert.equal(bounded.result.ok, false);
  assert.deepEqual(bounded.wakes, [true], 'must not loop waking');
  assert.equal(bounded.promptAttempts, 2, 'must retry at most once across repeated sleep errors');
});

test('4D: peer-device store normalization and 4-tier TargetDestinations honesty', async () => {
  const { mod, mini } = await loadCloudV2Module();
  const store = mod.createCloudV2Store({ bridge: null });
  const controller = mod.createSwitchTransactionController(store, {});

  store.applySnapshot({
    signedIn: true,
    connections: [{ connectionId: 'conn-p', kind: 'primary-cloud', origin: 'https://wisle.net', userId: 'u1', spaceId: 'sp1', displayName: 'Wisle 云端' }],
    devices: [
      { deviceId: 'dev-self', machineId: 'mch_self', name: 'This Mac', online: true, current: true },
      {
        deviceId: 'dev-share', machineId: 'mch_share', name: 'Studio Sharing', platform: 'desktop', online: true, current: false,
        cloudShareEnabled: true, cloudSharing: true, shareCapabilities: ['bots'], capabilities: ['wisle-portable/1'],
      },
      {
        deviceId: 'dev-view', machineId: 'mch_view', name: 'Mini Enabled', platform: 'desktop', online: true, current: false,
        cloudShareEnabled: true, cloudSharing: false, shareCapabilities: ['bots'], capabilities: [],
      },
      { deviceId: 'dev-off', machineId: 'mch_off', name: 'Offline Air', online: false, current: false, cloudShareEnabled: true },
    ],
  });

  // Normalized devices preserve real metadata and drop supportsMigration / upgrade prompt
  const shareDev = store.getState().devices.find((d) => d.deviceId === 'dev-share');
  assert.equal(shareDev.machineId, 'mch_share');
  assert.deepEqual([...shareDev.capabilities], ['wisle-portable/1']);
  assert.equal(shareDev.cloudShareEnabled, true);
  assert.equal(shareDev.cloudSharing, true);
  assert.deepEqual([...shareDev.shareCapabilities], ['bots']);
  assert.equal(shareDev.current, false);
  assert.equal('supportsMigration' in shareDev, false);
  assert.equal(shareDev.note, '共享中');
  assert.equal(store.getState().devices.find((d) => d.deviceId === 'dev-view').note, '可查看协作');

  // Migration (!isHero) mode: Tier 1 (online first, offline collapsed), Tier 2 (live share indicator), Tier 4 (honest migration gate)
  store.openTargetMenu({ triggerId: 't-mig', entityId: 'sess-1', mode: 'active', initialSubmenu: 'devices' });
  const migTree = mini.renderTree(mini.React.createElement(mod.TargetSwitcherPopover, { store, controller }));
  const migSub = mini.findAll(migTree, (n) => n.props?.['data-dshc-popover'] === 'submenu')[0];
  const migText = mini.collectText(migSub);
  assert.equal(migText.includes('需升级'), false, 'must NOT label online peers 需升级对端客户端');
  assert.ok(migText.indexOf('Studio Sharing') < migText.indexOf('离线'), 'online peers render before collapsed offline group');
  assert.ok(migText.includes('共享中'));
  assert.ok(migText.includes('可查看协作'));
  assert.ok(migText.includes('暂不支持跨设备迁移'));
  const shareBtn = mini.findAll(migSub, (n) => n.props?.['data-dshc-sub-cloud'] === 'dev-share')[0];
  assert.equal(shareBtn.props.disabled, true);
  assert.equal(shareBtn.props['data-dshc-peer-share'], 'sharing');
  const viewBtn = mini.findAll(migSub, (n) => n.props?.['data-dshc-sub-cloud'] === 'dev-view')[0];
  assert.equal(viewBtn.props.disabled, true);
  assert.equal(viewBtn.props['data-dshc-peer-share'], 'enabled');

  // Hero (isHero) mode: Tier 3 honest create-session gate
  store.closeTargetMenu();
  store.openTargetMenu({ triggerId: 't-hero', entityId: null, mode: 'hero', initialSubmenu: 'devices' });
  const heroMount = mini.mount(mod.TargetSwitcherPopover, { store, controller });
  const heroSub = mini.findAll(heroMount.tree, (n) => n.props?.['data-dshc-popover'] === 'submenu')[0];
  const heroText = mini.collectText(heroSub);
  assert.ok(heroText.includes('暂不支持在此设备新建会话'));
  assert.equal(heroText.includes('需升级'), false);
  // Expanding offline peer shows offline reason without live share indicator
  const toggleBtn = mini.findAll(heroSub, (n) => n.props?.['data-dshc-action'] === 'toggle-offline-peers')[0];
  toggleBtn.props.onClick({ stopPropagation() {} });
  heroMount.rerender({ store, controller });
  const offBtn = mini.findAll(heroMount.tree, (n) => n.props?.['data-dshc-sub-cloud'] === 'dev-off')[0];
  assert.equal(offBtn.props.disabled, true);
  assert.equal(offBtn.props['data-dshc-peer-share'], undefined, 'offline peer must not display live share indicator');
  assert.ok(mini.collectText(offBtn).includes('设备当前离线'));

  controller.dispose();
});

test('R1: projectTransfer maps CONFIRMING and legacy ACTIVATING + ACTIVATION_DEFERRED_ON_BOOT to lifecycle CONFIRMING', async () => {
  const { projectTransfer } = await import(pathToFileURL(path.join(PLUGIN_ROOT, 'src', 'client', 'transfer-records.js')).href);
  const current = projectTransfer({ opId: 'op-def-1', state: 'CONFIRMING', lastErrorCode: 'ACTIVATION_DEFERRED_ON_BOOT', updatedAtMs: 10 });
  assert.equal(current.lifecycle, 'CONFIRMING');
  const legacy = projectTransfer({ opId: 'op-def-2', state: 'ACTIVATING', lastErrorCode: 'ACTIVATION_DEFERRED_ON_BOOT', updatedAtMs: 11 });
  assert.equal(legacy.lifecycle, 'CONFIRMING');
  const active = projectTransfer({ opId: 'op-def-3', state: 'ACTIVATING', updatedAtMs: 12 });
  assert.equal(active.lifecycle, 'SWITCHING');
});

test('P2: apply wires subscribeNavigation to ctx.sessions.mainSessionId.subscribe so A->B->A suppresses auto-activation and disposes cleanly', async () => {
  let activeSessionId = 'sess-a';
  const navListeners = new Set();
  let unsubCalls = 0;
  let stateChangedListener = null;
  const activatedTabs = [];
  const disposeFns = [];
  const cloudKey = 'c'.repeat(64);

  const fakeBridge = {
    getState: async () => ({
      stateSeq: 1,
      signedIn: true,
      connections: [{ connectionId: 'conn-1', kind: 'primary-cloud', origin: 'https://wisle.net', userId: 'u1', spaceId: 'sp1', displayName: 'Wisle 云端', targetKey: cloudKey }],
      targets: [{ targetKey: cloudKey, connectionId: 'conn-1', kind: 'primary-cloud', spaceId: 'sp1', displayName: 'Wisle 云端' }],
      activeTransfers: [],
    }),
    onStateChanged: (fn) => {
      stateChangedListener = fn;
      return () => { stateChangedListener = null; };
    },
    transferStart: async () => ({ ok: true, opId: 'op-nav-aba', state: 'SWITCHING' }),
  };

  const fakeCtx = {
    on: () => {},
    slots: {
      inject: (_slotName, fn) => { fn(); return () => {}; },
      register: () => () => {},
    },
    sessions: {
      mainSessionId: {
        getSnapshot: () => activeSessionId,
        subscribe: (listener) => {
          navListeners.add(listener);
          return () => {
            unsubCalls += 1;
            navListeners.delete(listener);
          };
        },
      },
      list: { getSnapshot: () => ({ byId: {} }) },
    },
    workspaces: { list: { getSnapshot: () => ({ items: [] }) } },
    uiWorkspace: {
      openSession: (sid) => activatedTabs.push(sid),
      clearMatchingSessions: () => {},
    },
    modelDirectories: {},
    effect: (fn) => { disposeFns.push(fn()); },
  };

  const setActive = (nextId) => {
    activeSessionId = nextId;
    for (const fn of navListeners) fn();
  };

  const { mod, sandbox } = await loadCloudV2Module({
    window: { innerWidth: 1280, innerHeight: 800, shell: { cloudV2: fakeBridge } },
  });
  mod.apply(fakeCtx);
  assert.equal(navListeners.size, 1, 'apply must subscribe to ctx.sessions.mainSessionId');

  // Start transfer while focused on sess-a, then navigate A -> B -> A before completion.
  await sandbox.__DSH_CLOUD_V2_SWITCH__.switchEntity({
    entityId: 'sess-a',
    entityKind: 'session',
    srcTarget: { kind: 'local', targetKey: 'local', displayName: '本机' },
    dstTarget: { kind: 'primary-cloud', targetKey: cloudKey, displayName: 'Wisle 云端' },
  });
  setActive('sess-b');
  setActive('sess-a');

  stateChangedListener({
    stateSeq: 2,
    activeTransfers: [],
    transferEvent: {
      opId: 'op-nav-aba',
      entityId: 'sess-a',
      entityKind: 'session',
      state: 'COMPLETED',
      sourceSessionId: 'sess-a',
      targetClientSessionKey: 'sess-cloud-dest',
      dstTargetKey: cloudKey,
      destinationVerified: true,
    },
  });
  await new Promise((r) => setImmediate(r));
  assert.deepEqual(activatedTabs, [], 'A->B->A navigation must bump nav version and suppress tab hijack');

  for (const d of disposeFns) d?.();
  assert.equal(unsubCalls, 1, 'dispose must unsubscribe from mainSessionId');
  assert.equal(navListeners.size, 0);
});

test('Phase 6B UI: enables direct cloud->cloud only when both advertise crossCloudSwitches and wires peer create/migrate via real targets', async () => {
  const { mod, mini } = await loadCloudV2Module();
  const peerCreated = [];
  const startedTransfers = [];
  const bridge = {
    createPeerSession: async (input) => { peerCreated.push(input); return { ok: true, result: { sessionId: 'peer-s1' } }; },
    transferStart: async (input) => { startedTransfers.push(input); return { ok: true, opId: input.opId, state: 'PREFLIGHT' }; },
  };
  const store = mod.createCloudV2Store({ bridge });
  const controller = mod.createSwitchTransactionController(store, {});
  const peerKey = 'd'.repeat(64);
  store.applySnapshot({
    signedIn: true,
    primaryConnectionId: 'conn-a',
    connections: [
      { connectionId: 'conn-a', kind: 'primary-cloud', origin: 'https://wisle.net', userId: 'u1', spaceId: 'sp-a', displayName: 'Cloud A', authState: 'authenticated', runtimeState: 'active', linkState: 'online' },
      { connectionId: 'conn-b', kind: 'other-cloud', origin: 'https://b.example.com', userId: 'u1', spaceId: 'sp-b', displayName: 'Cloud B', authState: 'authenticated', runtimeState: 'active', linkState: 'online' },
    ],
    targets: [
      { targetKey: 'local', kind: 'local', connectionId: 'local', spaceId: 'local', endpointId: 'local', displayName: '本机', available: true },
      { targetKey: 'a'.repeat(64), kind: 'primary-cloud', connectionId: 'conn-a', spaceId: 'sp-a', endpointId: 'cloud-sandbox:sp-a', displayName: 'Cloud A', available: true, authenticated: true, capabilities: { crossCloudSwitches: true, executionSwitches: true } },
      { targetKey: 'b'.repeat(64), kind: 'other-cloud', connectionId: 'conn-b', spaceId: 'sp-b', endpointId: 'cloud-sandbox:sp-b', displayName: 'Cloud B', available: true, authenticated: true, capabilities: { crossCloudSwitches: false, executionSwitches: true } },
      { targetKey: peerKey, kind: 'peer-device', connectionId: 'dev-p1', spaceId: 'sp-a', endpointId: 'dev-p1', displayName: 'Studio Peer', online: true, available: true, authenticated: true, capabilities: { protocolVersion: 2, stagedRead: true, handoffCert: true, createSession: true, peerDeviceSwitches: true } },
    ],
    devices: [
      { deviceId: 'dev-p1', name: 'Studio Peer', online: true, current: false, capabilities: ['session:create', 'cloud-v2:portable-transfer'] },
    ],
  });

  // 1. Only one cloud has crossCloudSwitches -> Cloud B stays disabled with '请先移回本机'
  store.openTargetMenu({ triggerId: 'c2c-1', entityId: 'sess-a', mode: 'active', initialSubmenu: 'clouds', currentTarget: store.getState().targets[1] });
  const blockedTree = mini.renderTree(mini.React.createElement(mod.TargetSwitcherPopover, { store, controller }));
  const blockedBtn = mini.findAll(blockedTree, (n) => n.props?.['data-dshc-sub-cloud'] === 'conn-b')[0];
  assert.equal(blockedBtn.props.disabled, true);
  assert.ok(mini.collectText(blockedBtn).includes('请先移回本机'));

  // 2. Both clouds advertise crossCloudSwitches -> Cloud B enabled!
  store.applySnapshot({
    stateSeq: 10,
    targets: store.getState().targets.map((t) => (t.connectionId === 'conn-b' ? { ...t, capabilities: { crossCloudSwitches: true, executionSwitches: true } } : t)),
  });
  const okTree = mini.renderTree(mini.React.createElement(mod.TargetSwitcherPopover, { store, controller }));
  const okBtn = mini.findAll(okTree, (n) => n.props?.['data-dshc-sub-cloud'] === 'conn-b')[0];
  assert.equal(okBtn.props.disabled, false);

  // 3. Peer device hero mode calls bridge.createPeerSession
  store.closeTargetMenu();
  store.openTargetMenu({ triggerId: 'peer-hero', entityId: null, mode: 'hero', initialSubmenu: 'devices' });
  const heroTree = mini.renderTree(mini.React.createElement(mod.TargetSwitcherPopover, { store, controller }));
  const heroPeerBtn = mini.findAll(heroTree, (n) => n.props?.['data-dshc-sub-cloud'] === 'dev-p1')[0];
  assert.equal(heroPeerBtn.props.disabled, false);
  await heroPeerBtn.props.onClick();
  assert.equal(peerCreated.length, 1);
  assert.equal(peerCreated[0].deviceId, 'dev-p1');

  // 4. Peer device migration enabled and switchEntity permits local -> peer-device and cloud -> cloud
  store.openTargetMenu({ triggerId: 'peer-mig', entityId: 'sess-local', mode: 'active', initialSubmenu: 'devices', currentTarget: store.getState().targets[0] });
  const migTree = mini.renderTree(mini.React.createElement(mod.TargetSwitcherPopover, { store, controller }));
  const migPeerBtn = mini.findAll(migTree, (n) => n.props?.['data-dshc-sub-cloud'] === 'dev-p1')[0];
  assert.equal(migPeerBtn.props.disabled, false);

  await controller.switchEntity({ entityId: 'sess-local', entityKind: 'session', srcTarget: { kind: 'local' }, dstTarget: { kind: 'peer-device', connectionId: 'dev-p1' } });
  await controller.switchEntity({ entityId: 'sess-a', entityKind: 'session', srcTarget: { kind: 'primary-cloud', connectionId: 'conn-a' }, dstTarget: { kind: 'other-cloud', connectionId: 'conn-b' } });
  assert.equal(startedTransfers.length, 2);
  controller.dispose();
});

test('Unified browser OAuth PKCE account UX & top-level settings.section(account) registration', async () => {
  const registered = [];
  const actions = [];
  const fields = new Map([
    ['origin', 'https://legacy.example.com'],
    ['displayName', 'Legacy Team'],
    ['username', 'alice'],
    ['password', 'secret'],
  ]);
  const { mod, mini } = await loadCloudV2Module({
    FormData: class {
      get(k) { return fields.get(k) ?? null; }
      has() { return false; }
    },
  });

  // 1. Plugin registers settings.section id='account', order=-10 (no legacy cloud-v2-account)
  const fakeCtx = {
    slots: {
      inject: (_name, fn) => { fn(); return () => {}; },
      register: (spec) => { registered.push(spec); return () => {}; },
    },
    on: () => {},
    sessions: { list: { getSnapshot: () => ({ byId: {} }) }, mainSessionId: { getSnapshot: () => null, subscribe: () => () => {} } },
    workspaces: { list: { getSnapshot: () => ({ items: [] }) } },
    uiWorkspace: { openSession: () => {}, clearMatchingSessions: () => {} },
    modelDirectories: {},
  };
  mod.apply(fakeCtx);
  const accountSlot = registered.find((s) => s.name === 'settings.section');
  assert.ok(accountSlot, 'must register settings.section');
  assert.equal(accountSlot.id, 'account');
  assert.equal(accountSlot.order, -10);
  assert.equal(accountSlot.label(), '账号');
  assert.equal(registered.some((s) => s.id === 'cloud-v2-account'), false);

  // 2. Signed-out primary card shows single OAuth button and zero username/password inputs
  let nextAuthResult = { ok: true, pending: true, flowId: 'flow-1', kind: 'primary-cloud', origin: 'https://wisle.net' };
  const store = mod.createCloudV2Store({
    bridge: {
      authAction: async (input) => { actions.push(input); return nextAuthResult; },
      getState: async () => ({ signedIn: false, connections: [], targets: [], pendingOAuth: null, oauthError: null }),
    },
  });
  store.applySnapshot({ signedIn: false, connections: [], targets: [] });
  const mounted = mini.mount(mod.CloudV2SettingsSection, { store });
  assert.equal(mini.findAll(mounted.tree, (n) => n.tag === 'input').length, 0, 'signed-out account page must not render inline password inputs');
  const loginBtn = mini.findAll(mounted.tree, (n) => n.props?.['data-dshc-action'] === 'oauth-login')[0];
  assert.ok(loginBtn, 'primary OAuth button must render');
  assert.ok(mini.collectText(loginBtn).includes('登录 Wisle 账号'));
  loginBtn.props.onClick();
  await new Promise((r) => setImmediate(r));
  assert.deepEqual({ ...actions[0] }, { action: 'startOAuth', kind: 'primary-cloud' });

  // 3. Pending OAuth renders waiting banner with reopen and cancel actions
  store.applySnapshot({
    stateSeq: 2,
    pendingOAuth: { flowId: 'flow-1', kind: 'primary-cloud', origin: 'https://wisle.net', startedAtMs: 1, expiresAtMs: 999999 },
  });
  mounted.rerender({ store });
  assert.ok(mini.collectText(mounted.tree).includes('正在等待浏览器完成授权'));
  assert.ok(mini.findAll(mounted.tree, (n) => n.props?.['data-dshc-action'] === 'oauth-reopen')[0]);
  const cancelBtn = mini.findAll(mounted.tree, (n) => n.props?.['data-dshc-action'] === 'oauth-cancel')[0];
  assert.ok(cancelBtn);
  cancelBtn.props.onClick();
  await new Promise((r) => setImmediate(r));
  assert.deepEqual({ ...actions.at(-1) }, { action: 'cancelOAuth', flowId: 'flow-1' });

  // 4. auth_expired account renders 重新登录 calling startOAuth
  store.applySnapshot({
    stateSeq: 3,
    pendingOAuth: null,
    connections: [{ connectionId: 'c-exp', kind: 'primary-cloud', origin: 'https://wisle.net', userId: 'u1', displayName: 'Chisa', authState: 'auth_expired', runtimeState: 'unknown', linkState: 'online' }],
    targets: [],
  });
  mounted.rerender({ store });
  const reloginBtn = mini.findAll(mounted.tree, (n) => n.props?.['data-dshc-action'] === 'relogin-account')[0];
  assert.ok(reloginBtn, 'auth_expired row must render 重新登录');
  reloginBtn.props.onClick();
  await new Promise((r) => setImmediate(r));
  assert.deepEqual({ ...actions.at(-1) }, { action: 'startOAuth', kind: 'primary-cloud' });

  // 5. External cloud form probes OAuth first and reveals password fields ONLY on OAUTH_UNSUPPORTED
  nextAuthResult = { ok: false, code: 'OAUTH_UNSUPPORTED' };
  const addCloudBtn = mini.findAll(mounted.tree, (n) => n.props?.['data-dshc-action'] === 'toggle-add-cloud')[0];
  addCloudBtn.props.onClick();
  mounted.rerender({ store });
  assert.equal(mini.findAll(mounted.tree, (n) => n.tag === 'input' && n.props?.name === 'password').length, 0);
  const extForm = mini.findAll(mounted.tree, (n) => n.tag === 'form')[0];
  extForm.props.onSubmit({ preventDefault() {}, currentTarget: {} });
  await new Promise((r) => setImmediate(r));
  mounted.rerender({ store });
  assert.equal(actions.at(-1).action, 'startOAuth');
  assert.equal(actions.at(-1).kind, 'other-cloud');
  for (const [name, autoComplete] of [['username', 'username'], ['password', 'current-password']]) {
    const fields = mini.findAll(mounted.tree, (n) => n.tag === 'input' && n.props?.name === name);
    assert.equal(fields.length, 1);
    assert.equal(fields[0].props.autoComplete, autoComplete);
    assert.equal(fields[0].props.required, true);
    if (name === 'password') assert.equal(fields[0].props.type, 'password');
  }
  assert.ok(mini.collectText(mounted.tree).includes('该服务未启用浏览器授权'));
});

test('External origin invalid input keeps a single red stroke across normal and minimal skins', () => {
  const css = fs.readFileSync(path.join(PLUGIN_ROOT, 'src', 'client', 'cloud-v2.css'), 'utf8');
  const escapeRe = (value) => value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const ruleBody = (selector) => {
    const match = new RegExp(`(^|\\n)\\s*${escapeRe(selector)}\\s*\\{([^}]*)\\}`).exec(css);
    assert.ok(match, `expected standalone CSS rule for ${selector}`);
    return match[2];
  };

  const baseInvalid = ruleBody('.dshc-settings .dshc-text-input[aria-invalid="true"]');
  assert.match(baseInvalid, /box-shadow:\s*inset 0 0 0 1px var\(--dsw-alias-state-error-primary\);/);

  const focusSelector = '.dshc-settings .dshc-text-input[name="origin"][aria-invalid="true"]:focus-visible';
  const focusRule = ruleBody(focusSelector);
  assert.match(focusRule, /--dsw-focus-ring-color:\s*var\(--dsw-alias-state-error-primary\);/);
  assert.match(focusRule, /outline:\s*var\(--dsw-focus-ring-width,\s*2px\) solid var\(--dsw-alias-state-error-primary\);/);
  assert.match(focusRule, /outline-offset:\s*calc\(-1 \* var\(--dsw-focus-ring-width,\s*2px\)\);/);
  assert.match(focusRule, /box-shadow:\s*none;/);
  assert.doesNotMatch(focusRule, /box-shadow:\s*inset/);

  const minimalBlurSelector = 'html[data-dsh-minimal] .dshc-settings .dshc-text-input[name="origin"][aria-invalid="true"]:not(:focus-visible)';
  const minimalBlur = ruleBody(minimalBlurSelector);
  assert.match(minimalBlur, /outline:\s*1px solid var\(--dsw-alias-state-error-primary\);/);
  assert.match(minimalBlur, /outline-offset:\s*-1px;/);
  assert.match(minimalBlur, /box-shadow:\s*none;/);
  assert.doesNotMatch(minimalBlur, /outline\s*:\s*(?:none|0)\b/);
  assert.ok(minimalBlurSelector.includes('.dshc-settings') && minimalBlurSelector.includes('[name="origin"]'));

  // Cascade order must follow the generic minimal surface and invalid-color rules.
  const genericMinimalInputIdx = css.indexOf('html[data-dsh-minimal] .dshc-text-input,');
  const genericMinimalInvalidIdx = css.indexOf('html[data-dsh-minimal] .dshc-settings .dshc-text-input[aria-invalid="true"]');
  const minimalBlurIdx = css.indexOf(minimalBlurSelector);
  assert.ok(genericMinimalInputIdx >= 0 && genericMinimalInvalidIdx > genericMinimalInputIdx);
  assert.ok(minimalBlurIdx > genericMinimalInvalidIdx);

  // Must not suppress non-origin fields or unscope the minimal error rule to every text input.
  const minimalInvalidRule = ruleBody('html[data-dsh-minimal] .dshc-settings .dshc-text-input[aria-invalid="true"]');
  assert.match(minimalInvalidRule, /outline-color:\s*color-mix\(in srgb, var\(--dsw-alias-state-error-primary\) 36%, transparent\);/);
  assert.doesNotMatch(minimalInvalidRule, /box-shadow/);
});

test('Composer dock trigger-row single-line contract, centered status-strip alignment, defined CSS tokens, minimal fallbacks, and SVG ledger disclosure', async () => {
  const { mod, mini } = await loadCloudV2Module();
  const css = fs.readFileSync(path.join(PLUGIN_ROOT, 'src', 'client', 'cloud-v2.css'), 'utf8');

  // 1. Trigger row must stay single-line inside InputBar's 24px dock row and keep cancel non-shrinking
  const triggerRowRule = /\.dshc-trigger-row\s*\{([^}]*)\}/.exec(css)?.[1] ?? '';
  assert.match(triggerRowRule, /flex-wrap:\s*nowrap;/, '.dshc-trigger-row must never wrap into 2 lines inside the 24px dock');
  assert.match(triggerRowRule, /max-width:\s*100%;/);
  assert.match(triggerRowRule, /min-width:\s*0;/);

  const triggerRule = /\.dshc-machineTrigger\s*\{([^}]*)\}/.exec(css)?.[1] ?? '';
  assert.match(triggerRule, /flex:\s*0 1 auto;/);
  assert.match(triggerRule, /min-width:\s*0;/);

  const dockActionRule = /\.dshc-trigger-row\s+\.dshc-btn-sm\s*\{([^}]*)\}/.exec(css)?.[1] ?? '';
  assert.match(dockActionRule, /flex:\s*none;/, 'cancel button inside dock must never shrink or get squeezed out');
  assert.match(dockActionRule, /min-height:\s*var\(--dsh-dock-row-height,\s*var\(--dsw-control-target\)\);/);

  // 2. ComposerStatusStrip wrapper must center along the shared composer card width axis (never pinned to x=0)
  const stripWrapRule = /\.dshc-strip-wrap\s*\{([^}]*)\}/.exec(css)?.[1] ?? '';
  assert.match(stripWrapRule, /--dsh-composer-side-clearance/);
  assert.match(stripWrapRule, /--dsh-composer-resized-width/);
  assert.match(stripWrapRule, /--dsh-composer-card-max-width/);
  assert.match(stripWrapRule, /margin-inline:\s*auto;/);
  assert.doesNotMatch(stripWrapRule, /\bwidth:\s*100%;/);

  // 3. No undefined semantic label tokens or fragile light-dark() calls; minimal-mode surface fallbacks present
  for (const deadToken of ['--dsw-alias-label-error', '--dsw-alias-label-success', '--dsw-alias-label-warning', 'light-dark(']) {
    assert.equal(css.includes(deadToken), false, `cloud-v2.css must not reference ${deadToken}`);
  }
  assert.ok(css.includes('html[data-dsh-minimal] .dshc-modal-dialog'));
  assert.ok(css.includes('html[data-dsh-minimal] .dshc-status-strip'));
  assert.ok(css.includes('html[data-dsh-minimal] .dshc-strip-wrap > .dshc-inline-issue'));

  // 4. Switching trigger carries title tooltip & single-row cancel button; error strip embeds actions & drawer cleanly
  const store = mod.createCloudV2Store({ bridge: null });
  const controller = mod.createSwitchTransactionController(store, {});
  store.applySnapshot({
    signedIn: true,
    credits: { remaining: 500, quota: 1000 },
    connections: [{ connectionId: 'conn-p', kind: 'primary-cloud', origin: 'https://wisle.net', spaceId: 'sp1', displayName: 'Wisle 云端' }],
  });
  store.setEntityLifecycle('sess-sw', {
    lifecycle: 'SWITCHING',
    opId: 'op-sw-1',
    dstKind: 'primary-cloud',
    dstDisplayName: 'Wisle 云端',
    transfer: { opId: 'op-sw-1', canCancel: true },
  });
  const switchingTree = mini.renderTree(
    mini.React.createElement(mod.ComposerTargetTrigger, { store, controller, sessionId: 'sess-sw' }),
  );
  const triggerBtn = mini.findAll(switchingTree, (n) => n.props?.className === 'dshc-machineTrigger')[0];
  assert.ok(triggerBtn.props.title.includes('正在移到 Wisle 云端…'));
  assert.equal(mini.findAll(switchingTree, (n) => n.props?.['data-dshc-action'] === 'cancel-switch').length, 1);

  // 4b. Stage-aware switching labels (readiness, transferring, cancelling hides cancel button)
  for (const [transfer, expectedLabel, expectCancel] of [
    [{ opId: 'op-sw-1', state: 'PREFLIGHT', readinessReasonCode: 'RUNTIME_STARTING', canCancel: true }, '正在启动云端…', 1],
    [{ opId: 'op-sw-1', state: 'PREFLIGHT', readinessReasonCode: 'MODEL_CATALOG_NOT_READY', canCancel: true }, '等待云端模型…', 1],
    [{ opId: 'op-sw-1', state: 'TRANSFERRING', canCancel: true }, '正在同步会话…', 1],
    [{ opId: 'op-sw-1', state: 'PREFLIGHT', cancelling: true, canCancel: false }, '正在取消…', 0],
  ]) {
    store.setEntityLifecycle('sess-sw', {
      lifecycle: 'SWITCHING',
      opId: 'op-sw-1',
      dstKind: 'primary-cloud',
      dstDisplayName: 'Wisle 云端',
      transfer,
    });
    const stageTree = mini.renderTree(
      mini.React.createElement(mod.ComposerTargetTrigger, { store, controller, sessionId: 'sess-sw' }),
    );
    assert.ok(mini.collectText(stageTree).includes(expectedLabel), `expected stage label "${expectedLabel}"`);
    assert.equal(mini.findAll(stageTree, (n) => n.props?.['data-dshc-action'] === 'cancel-switch').length, expectCancel);
  }

  // 5. Issue strip uses calm neutral elevated card + circular semantic badge + icon close button + grouped actions
  store.setEntityLifecycle('sess-sw', { lifecycle: 'ACTIVE' });
  store.setIssue('sess-sw', '切换失败，目标环境的模型列表尚未就绪，请稍后重试', () => {}, { code: 'MODEL_CATALOG_NOT_READY' });
  const issueTree = mini.renderTree(
    mini.React.createElement(mod.ComposerStatusStrip, { store, controller, sessionId: 'sess-sw' }),
  );
  assert.equal(mini.findAll(issueTree, (n) => typeof n.props?.className === 'string' && n.props.className.includes('dshc-inline-issue--error')).length, 1);
  assert.equal(mini.findAll(issueTree, (n) => n.props?.className === 'dshc-strip-actions').length, 1);
  const closeBtn = mini.findAll(issueTree, (n) => n.props?.['data-dshc-action'] === 'dismiss-issue')[0];
  assert.ok(closeBtn, 'issue strip must render compact icon close button');
  assert.equal(closeBtn.props['aria-label'], '关闭');
  assert.equal(closeBtn.props.title, '关闭');
  assert.equal(mini.collectText(closeBtn), '', 'icon close button must not render verbose 关闭 text');
  assert.equal(css.includes('.dshc-status-strip.danger-muted'), false, 'status/error strips must use calm neutral surface instead of full-bar pink wash');
  assert.equal(css.includes('.dshc-status-strip.amber'), false, 'warning strips must use calm neutral surface with semantic icon badge');
  assert.match(/\.dshc-strip-icon\s*\{([^}]*)\}/.exec(css)?.[1] ?? '', /width:\s*20px;/);
  assert.match(/\.dshc-strip-icon\s*\{([^}]*)\}/.exec(css)?.[1] ?? '', /border-radius:\s*999px;/);

  const offlineTree = mini.renderTree(
    mini.React.createElement(mod.ComposerStatusStrip, {
      store,
      controller,
      sessionId: 'sess-off',
      sessionTarget: { kind: 'peer-device', displayName: 'Mac mini', online: false },
    }),
  );
  assert.equal(mini.findAll(offlineTree, (n) => typeof n.props?.className === 'string' && n.props.className.includes('dshc-inline-issue--error')).length, 0);

  // 6. CreditDetails uses SVG disclosure chevron (zero raw Unicode ▾/▸) and omits empty footnote div
  const settingsTree = mini.renderTree(mini.React.createElement(mod.CloudV2SettingsSection, { store }));
  const ledgerBtn = mini.findAll(settingsTree, (n) => n.props?.['data-dshc-action'] === 'toggle-ledger')[0];
  assert.ok(ledgerBtn, 'toggle-ledger button must render');
  const ledgerText = mini.collectText(ledgerBtn);
  assert.equal(ledgerText.includes('▾') || ledgerText.includes('▸'), false, 'ledger toggle must use SVG chevron instead of raw Unicode triangle');
  assert.equal(mini.findAll(ledgerBtn, (n) => n.props?.className === 'dshc-disclosure-chevron').length, 1);
  assert.equal(
    mini.findAll(settingsTree, (n) => n.props?.className === 'dshc-credit-footnote' && mini.collectText(n) === '').length,
    0,
    'empty credit footnote div must not render',
  );

  controller.dispose();
});

test('ModelSyncConfirmModal renders restrained target identity, portable summary, external warning, callbacks, and Settings renders per-account isolated modelSyncGrants with revoke action', async () => {
  const { mod, mini } = await loadCloudV2Module();
  const store = mod.createCloudV2Store({ bridge: null });
  const controller = mod.createSwitchTransactionController(store, {});

  // 1. T1 Personal Cloud modal: target identity, providers, skipped note, approve/skip/cancel callbacks
  const events = [];
  let approveResult = { ok: true };
  store.openModal({
    kind: 'model-sync-confirm',
    grantKey: 'cloud::conn-p::https://wisle.net::u1::t1::sp1::tk1',
    allowRemember: true,
    target: {
      kind: 'primary-cloud',
      displayName: 'Wisle 云端',
      accountLabel: 'chisa@wisle.ai',
      spaceName: '个人空间',
      trustTier: 'T1_MANAGED_CLOUD',
    },
    summary: {
      portableProviders: [
        { id: 'deepseek', name: 'DeepSeek', modelCount: 2, modelNames: ['deepseek-chat', 'deepseek-reasoner'] },
        { id: 'openai', name: 'OpenAI', modelCount: 3, modelNames: ['gpt-5'] },
      ],
      totalModels: 5,
      defaultModelLabel: 'DeepSeek / deepseek-chat',
      skippedProviders: [{ id: 'magpie', name: 'Magpie Local', reason: 'LOCAL_ENDPOINT' }],
    },
    onApproveAndRemember: async () => {
      events.push('approve');
      return approveResult;
    },
    onSkipOnce: () => events.push('skip'),
    onCancel: () => events.push('cancel'),
  });

  const modalMount = mini.mount(mod.CloudV2ModalHost, { store, controller });
  const modalText = mini.collectText(modalMount.tree);
  assert.ok(modalText.includes('提供本地模型给此环境'));
  assert.ok(modalText.includes('个人空间'));
  assert.ok(modalText.includes('chisa@wisle.ai'));
  assert.ok(modalText.includes('DeepSeek（2 个模型）'));
  assert.ok(modalText.includes('OpenAI（3 个模型）'));
  assert.ok(modalText.includes('DeepSeek / deepseek-chat'));
  assert.ok(modalText.includes('已自动跳过 1 项仅限本机的配置'));
  assert.ok(modalText.includes('提供并记住'));
  assert.ok(modalText.includes('暂不提供'));

  mini.findAll(modalMount.tree, (n) => n.props?.['data-dshc-action'] === 'model-sync-skip')[0].props.onClick();
  mini.findAll(modalMount.tree, (n) => n.props?.['data-dshc-action'] === 'model-sync-cancel')[0].props.onClick();
  assert.deepEqual(events, ['skip', 'cancel']);

  // Failed grant surfaces inline error and keeps modal mounted
  approveResult = { ok: false, message: '保存授权失败，请重试' };
  mini.findAll(modalMount.tree, (n) => n.props?.['data-dshc-action'] === 'model-sync-approve')[0].props.onClick();
  await new Promise((r) => setImmediate(r));
  modalMount.rerender({ store, controller });
  assert.ok(mini.collectText(modalMount.tree).includes('保存授权失败，请重试'));

  // 2. T2 External Cloud modal shows origin, third-party warning, and honors allowRemember: false
  store.openModal({
    kind: 'model-sync-confirm',
    grantKey: 'cloud::conn-oc::https://team.example.com::u1::::sp2::tk2',
    allowRemember: false,
    target: {
      kind: 'other-cloud',
      displayName: '自建云 · 上海',
      accountLabel: 'alice',
      origin: 'https://team.example.com',
      trustTier: 'T2_EXTERNAL_UNTRUSTED',
    },
    summary: {
      portableProviders: [{ id: 'anthropic', name: 'Anthropic', modelCount: 1, modelNames: ['claude-sonnet'] }],
      totalModels: 1,
      skippedProviders: [],
    },
  });
  const extModalText = mini.collectText(mini.renderTree(mini.React.createElement(mod.CloudV2ModalHost, { store, controller })));
  assert.ok(extModalText.includes('https://team.example.com'));
  assert.ok(extModalText.includes('外部云端由第三方托管'));
  assert.ok(extModalText.includes('仅本次提供'));
  assert.equal(extModalText.includes('提供并记住'), false);

  // 3. T1 Peer Device modal displays 本人设备 tag
  store.openModal({
    kind: 'model-sync-confirm',
    grantKey: 'peer::conn-p::https://wisle.net::u1::t1::dev-studio::node-1::tk-peer',
    target: {
      kind: 'peer-device',
      displayName: 'Mac Studio',
      accountLabel: 'chisa@wisle.ai',
      trustTier: 'T1_OWNER_PEER',
    },
    summary: {
      portableProviders: [{ id: 'deepseek', name: 'DeepSeek', modelCount: 1, modelNames: ['deepseek-chat'] }],
      totalModels: 1,
      skippedProviders: [],
    },
  });
  const peerModalText = mini.collectText(mini.renderTree(mini.React.createElement(mod.CloudV2ModalHost, { store, controller })));
  assert.ok(peerModalText.includes('本人设备'));
  assert.ok(peerModalText.includes('Mac Studio'));

  // 3b. Deduplicates spaceName when displayName already contains " · <spaceName>"
  store.openModal({
    kind: 'model-sync-confirm',
    grantKey: 'cloud::conn-p::https://wisle.net::u2::t2::sp2::tk2',
    target: {
      kind: 'primary-cloud',
      displayName: 'Wisle 云端 · ms-qa-user Personal',
      spaceName: 'ms-qa-user Personal',
      accountLabel: 'ms-qa-user',
      trustTier: 'T1_MANAGED_CLOUD',
    },
    summary: {
      portableProviders: [{ id: 'deepseek', name: 'DeepSeek', modelCount: 1, modelNames: ['deepseek-chat'] }],
      totalModels: 1,
      skippedProviders: [],
    },
  });
  const dedupTree = mini.renderTree(mini.React.createElement(mod.CloudV2ModalHost, { store, controller }));
  const dedupText = mini.collectText(dedupTree);
  assert.ok(dedupText.includes('Wisle 云端 · ms-qa-user Personal · ms-qa-user'));
  assert.equal(dedupText.includes('ms-qa-user Personal · ms-qa-user Personal'), false, 'must not repeat spaceName in target identity');

  // 4. Settings renders zero grant chrome when modelSyncGrants is empty, and isolated badges + revoke actions when populated
  const revokedKeys = [];
  store.revokeModelSync = async (grantKey) => {
    revokedKeys.push(grantKey);
    return { ok: true };
  };
  store.applySnapshot({
    signedIn: true,
    primaryConnectionId: 'conn-p',
    connections: [
      {
        connectionId: 'conn-p',
        kind: 'primary-cloud',
        origin: 'https://wisle.net',
        userId: 'u1',
        spaceId: 'sp-1',
        displayName: 'Chisa',
        spaces: [{ id: 'sp-1', name: '个人空间' }, { id: 'sp-2', name: '实验空间' }],
      },
      {
        connectionId: 'conn-oc',
        kind: 'other-cloud',
        origin: 'https://team.example.com',
        userId: 'u1',
        spaceId: 'sp-ext',
        displayName: '自建云 · 上海',
      },
    ],
    devices: [
      { deviceId: 'dev-self', name: 'MacBook Pro', online: true, current: true },
      { deviceId: 'dev-studio', name: 'Mac Studio', online: true, current: false },
    ],
  });

  const emptySettings = mini.renderTree(mini.React.createElement(mod.CloudV2SettingsSection, { store }));
  assert.equal(mini.findAll(emptySettings, (n) => Boolean(n.props?.['data-dshc-model-sync-badge'])).length, 0);
  assert.equal(mini.findAll(emptySettings, (n) => n.props?.['data-dshc-action'] === 'revoke-model-sync').length, 0);

  store.setState({
    modelSyncGrants: [
      {
        grantKey: 'grant-primary-sp1',
        targetKind: 'primary-cloud',
        connectionId: 'conn-p',
        spaceId: 'sp-1',
        spaceName: '个人空间',
        displayName: 'Wisle 云端',
        trustTier: 'T1_MANAGED_CLOUD',
        syncedProviders: [{ id: 'deepseek', name: 'DeepSeek', modelCount: 2 }],
      },
      {
        grantKey: 'grant-primary-sp2',
        targetKind: 'primary-cloud',
        connectionId: 'conn-p',
        spaceId: 'sp-2',
        spaceName: '实验空间',
        displayName: 'Wisle 云端',
        trustTier: 'T1_MANAGED_CLOUD',
        syncedProviders: [{ id: 'openai', name: 'OpenAI', modelCount: 1 }],
      },
      {
        grantKey: 'grant-ext-old',
        targetKind: 'other-cloud',
        connectionId: 'conn-oc',
        spaceId: 'sp-ext-old',
        spaceName: '外部实验空间',
        syncedProviders: [],
      },
      {
        grantKey: 'grant-ext',
        targetKind: 'other-cloud',
        connectionId: 'conn-oc',
        spaceId: 'sp-ext',
        displayName: '自建云 · 上海',
        trustTier: 'T2_EXTERNAL_UNTRUSTED',
        syncedProviders: [{ id: 'anthropic', name: 'Anthropic', modelCount: 1 }],
      },
      {
        grantKey: 'grant-peer',
        targetKind: 'peer-device',
        connectionId: 'conn-p',
        deviceId: 'dev-studio',
        displayName: 'Mac Studio',
        trustTier: 'T1_OWNER_PEER',
        syncedProviders: [{ id: 'deepseek', name: 'DeepSeek', modelCount: 2 }],
      },
      {
        grantKey: 'grant-unrelated-conn',
        targetKind: 'primary-cloud',
        connectionId: 'conn-other-account',
        spaceId: 'sp-9',
        displayName: 'Other Account',
        trustTier: 'T1_MANAGED_CLOUD',
        syncedProviders: [],
      },
    ],
  });

  const settings = mini.mount(mod.CloudV2SettingsSection, { store });
  const deviceActions = mini.findAll(settings.tree, n => n.props?.['aria-label'] === 'Mac Studio 的设备操作')[0];
  assert.equal(deviceActions.props['aria-expanded'], false);
  deviceActions.props.onClick();
  const populatedSettings = settings.rerender();
  const badges = mini.findAll(populatedSettings, (n) => Boolean(n.props?.['data-dshc-model-sync-badge']));
  const badgeKeys = badges.map((n) => n.props['data-dshc-model-sync-badge']).sort();
  assert.deepEqual(badgeKeys, ['grant-ext', 'grant-ext-old', 'grant-peer', 'grant-primary-sp1', 'grant-primary-sp2'],
    'only grants matching visible accounts/devices must render (unrelated account grant must stay isolated)');

  const revokeButtons = mini.findAll(populatedSettings, (n) => n.props?.['data-dshc-action'] === 'revoke-model-sync');
  assert.equal(revokeButtons.length, 5);
  assert.equal(badges.find((n) => n.props['data-dshc-model-sync-badge'] === 'grant-ext').tag, 'span');
  assert.equal(badges.find((n) => n.props['data-dshc-model-sync-badge'] === 'grant-ext-old').tag, 'div');
  for (const btn of revokeButtons) {
    btn.props.onClick();
    await new Promise((r) => setImmediate(r));
  }
  assert.deepEqual(revokedKeys.sort(), ['grant-ext', 'grant-ext-old', 'grant-peer', 'grant-primary-sp1', 'grant-primary-sp2']);

  controller.dispose();
});

test('apply wires replaceSessionTab to dispatch atomic dsh:session-replaced before openSession/clearMatchingSessions', async () => {
  const cloudKey = 'd'.repeat(64);
  const events = [];
  let stateListener = null;
  let capturedOpId = null;
  const opened = [];
  const cleared = [];
  const disposers = [];
  const fakeBridge = {
    getState: async () => ({
      stateSeq: 1,
      signedIn: true,
      connections: [{ connectionId: 'conn-1', kind: 'primary-cloud', origin: 'https://wisle.net', userId: 'u1', spaceId: 'sp1', displayName: 'Wisle 云端', targetKey: cloudKey }],
      targets: [
        { targetKey: 'local', connectionId: 'local', kind: 'local', displayName: '本机' },
        { targetKey: cloudKey, connectionId: 'conn-1', kind: 'primary-cloud', spaceId: 'sp1', displayName: 'Wisle 云端', generationId: 1, available: true, authenticated: true },
      ],
      activeTransfers: [],
    }),
    onStateChanged: (fn) => { stateListener = fn; return () => { stateListener = null; }; },
    transferStart: async ({ opId }) => {
      capturedOpId = opId;
      return { ok: true, opId, state: 'STAGED' };
    },
    transferRespond: async () => ({ ok: true }),
  };
  class FakeCustomEvent {
    constructor(type, init) {
      this.type = type;
      this.detail = init?.detail;
    }
  }
  const { mod, sandbox } = await loadCloudV2Module({
    CustomEvent: FakeCustomEvent,
    window: {
      innerWidth: 1280,
      innerHeight: 800,
      addEventListener() {},
      removeEventListener() {},
      dispatchEvent(evt) { events.push({ kind: 'event', type: evt.type, detail: evt.detail }); },
      shell: { cloudV2: fakeBridge },
    },
  });
  try {
    const fakeCtx = {
      on: () => {},
      slots: { inject: (_n, fn) => { fn(); return () => {}; }, register: () => () => {} },
      sessions: {
        mainSessionId: { getSnapshot: () => 'sess-local', subscribe: () => () => {} },
        list: { getSnapshot: () => ({ byId: { 'sess-local': { id: 'sess-local' }, 'sess-cloud': { id: 'sess-cloud' } } }) },
        retain: (sid) => ({
          release() {},
          ready: Promise.resolve({
            sessionId: sid,
            boundTargetKey: cloudKey,
            boundClientSessionKey: sid,
            appliedSeq: 5,
            session: { getSnapshot: () => ({ openState: 'open', modelSelection: { provider: 'od', model: 'm1' } }) },
            modelDirectory: { getResolvedModelId: () => 'od/m1' },
          }),
        }),
        handleSessionRemoved() {},
        refresh: async () => {},
      },
      workspaces: { list: { getSnapshot: () => ({ items: [] }) } },
      uiWorkspace: {
        openSession: (sid) => { opened.push(sid); events.push({ kind: 'open', sid }); },
        clearMatchingSessions: (pred) => { cleared.push(pred('sess-local')); events.push({ kind: 'clear', matchedSource: pred('sess-local'), matchedDest: pred('sess-cloud') }); },
      },
      modelDirectories: {
        loadTargetCatalog: async () => ({ status: 'ready', models: [{ id: 'od/m1' }], defaultModelId: 'od/m1' }),
      },
      effect: (fn) => { disposers.push(fn()); },
    };
    mod.apply(fakeCtx);
    await new Promise((r) => setImmediate(r));
    void sandbox.__DSH_CLOUD_V2_SWITCH__.switchEntity({
      entityId: 'sess-local',
      entityKind: 'session',
      srcTarget: { kind: 'local' },
      dstTarget: { kind: 'primary-cloud', targetKey: cloudKey },
    });
    await new Promise((r) => setImmediate(r));
    assert.ok(capturedOpId);
    stateListener({
      stateSeq: 2,
      activeTransfers: [{
        opId: capturedOpId, entityId: 'sess-local', entityKind: 'session', state: 'AWAITING_HYDRATION_PRE_COMMIT',
        targetClientSessionKey: 'sess-cloud', dstTargetKey: cloudKey,
        pendingPrompt: {
          opId: capturedOpId, stage: 'ui_hydrated', nonce: 'a'.repeat(32),
          clientSessionKey: 'sess-cloud', targetKey: cloudKey, targetThroughSeq: 5,
          model: { provider: 'od', model: 'm1' },
        },
      }],
    });
    await new Promise((r) => setTimeout(r, 25));
    stateListener({
      stateSeq: 3,
      movedLocalIds: ['sess-local'],
      pendingDestinationIds: [],
      activeTransfers: [],
      transferEvent: {
        opId: capturedOpId, entityId: 'sess-local', entityKind: 'session', state: 'COMPLETED',
        destinationVerified: true, sourceSessionId: 'sess-local',
        targetClientSessionKey: 'sess-cloud', dstTargetKey: cloudKey,
      },
    });
    await new Promise((r) => setImmediate(r));

    assert.equal(events[0]?.kind, 'event');
    assert.equal(events[0]?.type, 'dsh:session-replaced');
    assert.deepEqual({ ...events[0]?.detail }, { fromId: 'sess-local', toId: 'sess-cloud', activate: true });
    assert.equal(events[1]?.kind, 'open');
    assert.equal(events[1]?.sid, 'sess-cloud');
    assert.equal(events[2]?.kind, 'clear');
    assert.equal(events[2]?.matchedSource, true);
    assert.equal(events[2]?.matchedDest, false);
    assert.deepEqual(opened, ['sess-cloud']);
    assert.deepEqual(cleared, [true]);
  } finally {
    for (const d of disposers) d?.();
  }
});

test('model sync confirmation submits the exact identity returned by prepare', async () => {
  const { mod } = await loadCloudV2Module();
  const calls = [];
  const store = mod.createCloudV2Store({
    bridge: {
      modelSyncPrepare: async () => ({ ok: true, decision: 'prompt', grantKey: 'cloud::preview' }),
      modelSyncGrant: async (input) => { calls.push({ ...input }); return { ok: true }; },
    },
  });
  const result = store.ensureModelSyncConsent({ kind: 'primary-cloud', connectionId: 'conn-1' });
  await new Promise((resolve) => setImmediate(resolve));
  const modal = store.getState().activeModal;
  assert.equal(modal.kind, 'model-sync-confirm');
  assert.equal((await modal.onApproveAndRemember()).ok, true);
  assert.equal((await result).granted, true);
  assert.deepEqual(calls, [{ connectionId: 'conn-1', grantKey: 'cloud::preview' }]);
  assert.equal(store.getState().activeModal, null);
});

test('replaced and stopped model sync dialogs cancel pending switches and ignore late clicks', async () => {
  const { mod } = await loadCloudV2Module();
  let grants = 0;
  const store = mod.createCloudV2Store({
    bridge: {
      modelSyncPrepare: async () => ({ ok: true, decision: 'prompt', grantKey: 'cloud::preview' }),
      modelSyncGrant: async () => { grants++; return { ok: true }; },
    },
  });
  const target = { kind: 'primary-cloud', connectionId: 'conn-1' };
  const pending = store.ensureModelSyncConsent(target);
  await new Promise((resolve) => setImmediate(resolve));
  const first = store.getState().activeModal;
  store.openModal({ kind: 'force-takeover' });
  assert.equal((await pending).proceed, false);
  assert.equal(store.getState().activeModal.kind, 'force-takeover');
  store.closeModal();
  const next = store.ensureModelSyncConsent(target);
  await new Promise((resolve) => setImmediate(resolve));
  const second = store.getState().activeModal;
  await first.onApproveAndRemember();
  assert.equal(store.getState().activeModal, second);
  store.stop();
  assert.equal((await next).proceed, false);
  await second.onApproveAndRemember();
  assert.equal(grants, 0);
  assert.equal(store.getState().activeModal, null);
});

test('Account ledger labels service events without exposing hold IDs or changing signed amounts', async () => {
  const { mod, mini } = await loadCloudV2Module();
  const store = mod.createCloudV2Store({ bridge: null });
  store.applySnapshot({
    signedIn: true,
    balance: { totalAvailable: 1000, cycleGranted: 1000, cycleGrantRemaining: 1000, prepaidRemaining: 0, heldMilliCredits: 250 },
    ledger: { entries: [
      { id: 's', entryKind: 'settle', reason: 'Settled hold chld_123', amountSigned: 1000 },
      { id: 'h', entryKind: 'hold', reason: 'transfer:session', amountSigned: -1000 },
      { id: 'r', entryKind: 'refund', reason: '服务补偿', amountSigned: 125 },
      { id: 'p', desc: 'Settled hold chld_456', delta: '+2', status: '已结算' },
      { id: 'older', entryKind: 'redeem', amountSigned: 3000 },
    ] },
  });
  store.toggleLedgerExpanded();
  const tree = mini.renderTree(mini.React.createElement(mod.CloudV2SettingsSection, { store }));
  const text = mini.collectText(tree);
  assert.doesNotMatch(text, /Settled hold|chld_|transfer:session|预付余额|兑换码兑换/);
  assert.match(text, /预留点数结算/);
  assert.match(text, /会话迁移/);
  assert.match(text, /服务补偿/);
  assert.match(text, /已预留 0\.25 点/);
  assert.match(text, /查看更多明细/);
  assert.deepEqual(Array.from(store.getState().ledgerEntries, row => row.delta), ['+1', '-1', '+0.125', '+2', '+3']);
});

test('account sharing switch sends an explicit preference and follows the refreshed device state', async () => {
  const { mod, mini } = await loadCloudV2Module();
  const snapshot = {
    signedIn: true, primaryConnectionId: 'alice',
    connections: [{ connectionId: 'alice', kind: 'primary-cloud' }],
    cloudShare: { enabled: true, online: true },
  };
  const calls = [];
  const store = mod.createCloudV2Store({ bridge: {
    getState: async () => snapshot,
    authAction: async input => {
      calls.push({ ...input });
      snapshot.cloudShare = { enabled: input.enabled, online: input.enabled };
      return { ok: true };
    },
  } });
  store.applySnapshot(snapshot);
  const toggle = () => mini.findAll(mini.renderTree(mini.React.createElement(mod.CloudV2SettingsSection, { store })),
    n => n.props?.role === 'switch' && n.props['aria-label'] === '云端共享')[0];
  for (const enabled of [true, false]) {
    assert.equal(toggle().props['aria-checked'], enabled);
    assert.equal(mini.collectText(toggle()), enabled ? '关闭共享' : '开启共享');
    toggle().props.onClick();
    await new Promise(resolve => setImmediate(resolve));
    assert.deepEqual(calls.pop(), { action: 'setCloudShare', connectionId: 'alice', enabled: !enabled });
  }
  assert.equal(toggle().props['aria-checked'], true);
});

test('Account settings show only the selected identity and its avatar or name initial', async () => {
  const { mod, mini } = await loadCloudV2Module();
  const store = mod.createCloudV2Store({ bridge: { authAction: async () => ({ ok: true }) } });
  const avatarUrl = 'https://wisle.net/api/v1/auth/avatars/usr_alice_123.webp';
  store.applySnapshot({
    signedIn: true,
    primaryConnectionId: 'alice',
    connections: [
      { connectionId: 'alice', kind: 'primary-cloud', displayName: 'Alice', avatarUrl },
      { connectionId: 'bob', kind: 'primary-cloud', displayName: 'Bob' },
    ],
  });
  const tree = mini.renderTree(mini.React.createElement(mod.CloudV2SettingsSection, { store }));
  const avatars = mini.findAll(tree, n => n.props?.className === 'dshc-account-avatar');
  assert.equal(avatars.length, 1);
  assert.doesNotMatch(mini.collectText(tree), /添加账号|切换账号|Bob/);
  assert.match(mini.collectText(tree), /管理账号/);
  assert.equal(mini.findAll(avatars[0], n => n.tag === 'img')[0].props.src, avatarUrl);
  store.applySnapshot({ primaryConnectionId: 'bob' });
  const next = mini.renderTree(mini.React.createElement(mod.CloudV2SettingsSection, { store }));
  const initials = mini.findAll(next, n => n.props?.className === 'dshc-account-avatar');
  assert.equal(initials.length, 1);
  assert.equal(mini.collectText(initials[0]), 'B');
});

test('launcher and notice share live recovery state, respect account changes and hide healthy status', async t => {
  const slots = new Map();
  const calls = [];
  const opened = [];
  let local = 'connected';
  let update;
  let snapshot = {};
  let deepseek;
  let reply = { ok: true };
  const bridge = {
    getState: async () => snapshot,
    onStateChanged(fn) { update = fn; return () => {}; },
    authAction(input) { calls.push({ ...input }); return reply; },
  };
  const { mod, mini } = await loadCloudV2Module({ window: { shell: { cloudV2: bridge } } });
  mod.apply({
    connection: { state: { getSnapshot: () => local }, reconnect: () => calls.push('local') },
    locale: { getSnapshot: () => ({ active: 'zh-CN' }) },
    slots: {
      inject: (_, fn) => fn(),
      register(spec, component) { slots.set(spec.name, component); return () => {}; },
      getVersion: () => 1, entriesOfSlot: () => [],
    },
    on() {}, effect(fn) { t.after(fn()); },
    get: key => key === 'accountUi' ? { getSnapshot: () => deepseek } : { open: id => opened.push(id) },
    sessions: {}, workspaces: {}, uiWorkspace: {}, modelDirectories: {},
  });
  const props = { settingsShortcut: '⌘ ,', openSettings: id => opened.push(id), renderSlot: () => null };
  const launcher = mini.mount(slots.get('settings.launcher'), props);
  const notice = mini.mount(slots.get('sidebar.sections.after'), { wide: true });
  const menu = () => mini.findAll(launcher.rerender(), n => n.tag === 'host-menu')[0].props;
  const findNode = (pred) => mini.findAll(launcher.rerender(), pred)[0];
  const item = id => {
    const node = findNode(n => n.props?.['data-launcher-item'] === id);
    return node ? { ...node.props, label: mini.collectText(node), text: mini.collectText(node) } : undefined;
  };
  const headerName = () => mini.collectText(findNode(n => n.props?.className === 'dshc-am-name'));
  const statusText = () => mini.collectText(findNode(n => n.props?.className === 'dshc-am-status'));
  const button = label => mini.findAll(notice.rerender(), n => n.tag === 'button' && mini.collectText(n) === label)[0];
  const tick = () => new Promise(resolve => setImmediate(resolve));
  await tick();
  const send = (fields, extra = {}) => {
    snapshot = {
      connections: [{ kind: 'primary-cloud', connectionId: 'a', displayName: '小鱼', generationId: 1,
        authState: 'authenticated', linkState: 'online', ...fields }],
      targets: [], ...extra,
    };
    update(snapshot);
  };
  deepseek = { view: { status: 'credential-stored' }, details: { profile: { status: 'ready', value: { name: 'DS' } } } };
  assert.equal(headerName(), 'DS');
  send({}, { devices: [{ current: true, deviceId: 'me', cloudShareEnabled: false }] });
  assert.equal(item('cloud-share-status'), undefined);
  assert.equal(item('settings').shortcut, undefined);
  menu().onSelect('settings');
  menu().onSelect('account-open');
  assert.deepEqual(opened.splice(0), [undefined, 'account']);
  send({}, { devices: [{ current: true, deviceId: 'me' }] });
  assert.equal(item('cloud-share-status'), undefined);
  send({ runtimeState: 'sleeping' }, { cloudShare: { enabled: true, online: true }, devices: [
    { current: true, deviceId: 'me', online: true, cloudShareEnabled: true },
    { deviceId: 'other', online: true }, { deviceId: 'other', online: true }, { deviceId: 'off', online: false },
  ] });
  assert.equal(headerName(), '小鱼');
  assert.equal(item('cloud-share-status'), undefined);
  assert.equal(item('cloud-share-other-devices'), undefined);
  assert.doesNotMatch(mini.collectText(launcher.rerender()), /云端共享已开启|其他在线设备|Cloud sharing on|Other devices online/);
  assert.equal(statusText(), '云端已连接');
  assert.equal(notice.rerender(), null);
  send({ linkState: 'offline' });
  local = 'disconnected';
  assert.equal(statusText(), '本机连接已断开');
  menu().onSelect('connection-action');
  await tick();
  assert.deepEqual(calls, ['local']);
  local = 'connected';
  assert.equal(statusText(), '云端已离线');
  assert.equal(notice.rerender(), null);
  menu().onSelect('connection-action');
  await tick();
  assert.deepEqual(calls.pop(), { action: 'reconnectAll' });

  send({ disabledReason: 'NETWORK_UNAVAILABLE', generationId: 0, authState: 'restoring', linkState: 'reconnecting' });
  assert.equal(item('connection-action').label, '一键修复');
  assert.equal(notice.rerender(), null);
  send({ disabledReason: 'CONNECTION_FAILED', generationId: 0 });
  const repair = button('一键修复').props.onClick;
  const deferred = Promise.withResolvers();
  reply = deferred.promise;
  const pending = repair();
  await repair();
  assert.equal(item('connection-action').disabled, true);
  assert.deepEqual(calls.splice(1), [{ action: 'reconnect', connectionId: 'a' }]);
  deferred.resolve({ ok: false });
  await pending;
  assert.match(mini.collectText(notice.rerender()), /操作失败/);
  mini.findAll(notice.tree, n => n.props?.['aria-label'] === '关闭提示')[0].props.onClick();
  assert.equal(notice.rerender(), null);
  assert.equal(item('connection-action').label, '一键修复');
  send({ connectionId: 'b', disabledReason: 'CONNECTION_FAILED', generationId: 0 });
  await repair();
  assert.deepEqual(calls, ['local']);
  assert.ok(button('一键修复'));
  send({ disabledReason: 'ACCOUNT_MISMATCH', generationId: 0 });
  await button('查看账号设置').props.onClick();
  assert.deepEqual(opened, ['account']);
  reply = { ok: true };
  send({ disabledReason: 'DEVICE_REVOKED', authState: 'auth_expired', generationId: 0 }, { signedIn: false });
  assert.match(mini.collectText(notice.rerender()), /授权已撤销/);
  await button('重新登录').props.onClick();
  assert.deepEqual(calls.pop(), { action: 'startOAuth', kind: 'primary-cloud' });
  send({});
  assert.equal(notice.rerender(), null);
  assert.equal(item('connection-action'), undefined);
});

test('ModelVaultSetting renders restrained switch and toggles scoped model cloud setting', async () => {
  const { mod, mini } = await loadCloudV2Module();
  const authActions = [];
  let vaultEnabled = false;
  const bridge = {
    getState: async () => ({
      signedIn: true, primaryConnectionId: 'conn-p', modelVaultEnabled: vaultEnabled,
      connections: [{ connectionId: 'conn-p', kind: 'primary-cloud', origin: 'https://wisle.net', userId: 'u1', spaceId: 'sp-1', authenticated: true }],
      targets: [],
    }),
    authAction: async input => {
      authActions.push(input);
      vaultEnabled = input.enabled;
      return { ok: true };
    },
  };
  const store = mod.createCloudV2Store({ bridge });
  store.applySnapshot(await bridge.getState());
  const mounted = mini.mount(mod.CloudV2SettingsSection, { store });
  let tree = mounted.rerender();
  const findSwitch = () => mini.findAll(tree, n => n.props?.role === 'switch' && n.props?.['aria-label'] === '模型云端')[0];
  const sw = findSwitch();
  assert.ok(sw, 'model cloud switch is rendered');
  assert.equal(sw.props['aria-checked'], false);
  const text = mini.collectText(tree);
  assert.ok(text.includes('模型云端'));
  assert.ok(text.includes('在同一账号的当前空间内同步模型配置与 API 密钥。'));
  assert.ok(!/demo|调试|已开启|在线设备/i.test(text));

  findSwitch().props.onClick();
  await new Promise(r => setTimeout(r, 30));
  assert.deepEqual(JSON.parse(JSON.stringify(authActions.at(-1))), { action: 'setModelVault', connectionId: 'conn-p', spaceId: 'sp-1', enabled: true });
  tree = mounted.rerender();
  assert.equal(findSwitch().props['aria-checked'], true);
});
