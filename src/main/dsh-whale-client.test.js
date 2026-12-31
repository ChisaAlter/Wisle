'use strict';

// Contract tests for the Orca-parity Bots client bundle (`vendor/dsh-whale/client/client.js`).
// Verifies ModuleLoader registration, Harness slot declarations, single-right-sidebar
// integration, desktop pet bridge (`window.__dshWhaleOpen`), live React/DOM component
// contracts, and complete removal of the legacy Big Fish `data-dsh-whale-mode` overlay.

const nodeTest = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { createRequire } = require('node:module');
const { gateTests, harnessDependencies } = require('../../scripts/lib/test-prerequisites.cjs');
const { computeTargetKey, deriveCloudEndpointId } = require('../shared/env-contract/target-ref');

function realCloudTargetKey(connectionId, spaceId) {
  return computeTargetKey({
    connectionId,
    spaceId,
    endpointId: deriveCloudEndpointId(spaceId),
  });
}

const HARNESS_DEPS = harnessDependencies();
const testWithDom = gateTests(nodeTest, HARNESS_DEPS);

const CLIENT_FILE = path.join(__dirname, '..', '..', 'vendor', 'dsh-whale', 'client', 'client.js');
const PACKAGE_FILE = path.join(__dirname, '..', '..', 'vendor', 'dsh-whale', 'package.json');

const vendorRequire = createRequire(path.join(__dirname, '..', '..', 'vendor', 'deepseek-harness', 'package.json'));
const clientRequire = createRequire(path.join(__dirname, '..', '..', 'vendor', 'dsh-im', 'package.json'));
const React = clientRequire('react');
const ReactJsxRuntime = clientRequire('react/jsx-runtime');
const { JSDOM } = HARNESS_DEPS.ok ? vendorRequire('jsdom') : {};
// React DOM chooses its input event implementation once, at module load.
// Loading it before a document exists selects the legacy attachEvent path.
function loadReactDom() {
  if (!JSDOM || globalThis.document) return clientRequire('react-dom');
  const { window } = new JSDOM();
  const saved = ['window', 'document'].map((key) => [key, Object.getOwnPropertyDescriptor(globalThis, key)]);
  try {
    Object.assign(globalThis, { window, document: window.document });
    return clientRequire('react-dom');
  } finally {
    for (const [key, descriptor] of saved) {
      if (descriptor) Object.defineProperty(globalThis, key, descriptor);
      else delete globalThis[key];
    }
    window.close();
  }
}
const ReactDOM = loadReactDom();
const { createRoot } = clientRequire('react-dom/client');
const { act, createElement: h } = React;

const previousActEnvironment = Object.getOwnPropertyDescriptor(globalThis, 'IS_REACT_ACT_ENVIRONMENT');
nodeTest.before(() => { globalThis.IS_REACT_ACT_ENVIRONMENT = true; });
nodeTest.after(() => {
  if (previousActEnvironment) Object.defineProperty(globalThis, 'IS_REACT_ACT_ENVIRONMENT', previousActEnvironment);
  else delete globalThis.IS_REACT_ACT_ENVIRONMENT;
});

function domTest(name, run) {
  return testWithDom(name, async (t) => {
    const errors = [];
    function createDom(html, options) {
      const dom = new JSDOM(html, options);
      // jsdom reports event handler exceptions without rejecting the test's promise.
      dom.window.addEventListener('error', (event) => errors.push(event.error ?? event.message));
      return dom;
    }
    await run(t, createDom);
    // Register last so a failed assertion cannot prevent unmount and timer cleanup.
    t.after(() => assert.deepEqual(errors, [], 'unexpected error in the Bots UI'));
  });
}

const ALL_SLOT_SPECS = [
  'sidebar.sections.before',
  'shell.titlebar.tabs.leading',
  'conversation.session.header.leading',
  'conversation.session.header.actions',
  'conversation.session.header.utilities',
  'conversation.input.dock',
  'tool.call.toolview',
  'conversation.hero.frame',
  'main',
  'sidebar.right.pane.tab',
  'settings.pet.item',
  'shell.overlay',
];

const settle = async () => {
  for (let i = 0; i < 6; i += 1) {
    await new Promise((resolve) => setImmediate(resolve));
  }
};

function createFakeEventSourceClass(bucket) {
  return class FakeEventSource {
    constructor(url, init) {
      this.url = url;
      this.init = init;
      this.readyState = 0;
      this.listeners = new Map();
      this.closed = false;
      bucket.push(this);
    }
    addEventListener(type, fn) {
      if (!this.listeners.has(type)) this.listeners.set(type, new Set());
      this.listeners.get(type).add(fn);
    }
    removeEventListener(type, fn) {
      this.listeners.get(type)?.delete(fn);
    }
    close() {
      this.closed = true;
      this.readyState = 2;
    }
    emit(type, event = {}) {
      if (type === 'open') this.readyState = 1;
      if (type === 'error') this.onerror?.(event);
      for (const fn of this.listeners.get(type) ?? []) fn(event);
    }
  };
}

function makeRpcFetch(rpcHandler, rpcCalls) {
  return async (url, init = {}) => {
    const rawUrl = String(url);
    if (rawUrl.endsWith('/dsh-bots/rpc')) {
      const body = init.body ? JSON.parse(String(init.body)) : {};
      rpcCalls.push(body);
      const result = await rpcHandler(body.method, body.params ?? {});
      return {
        ok: true,
        status: 200,
        statusText: 'OK',
        json: async () => ({ ok: true, result }),
      };
    }
    return {
      ok: true,
      status: 200,
      statusText: 'OK',
      json: async () => ({ ok: true, result: {} }),
      text: async () => '<svg></svg>',
    };
  };
}

function defaultBotFixtures() {
  return {
    botsEnabled: true,
    skipNewHomeChatConfirm: false,
    hideBotCreatedWorkspaces: true,
    sidebarProjectsFirst: false,
    petBotId: 'bot-whale',
    bots: [
      {
        id: 'bot-whale',
        name: '鲸鱼娘',
        purpose: '贴身助理',
        avatar: 'whale',
        avatarColor: '#3b82f6',
        paused: false,
        dotState: 'idle',
        homeSessionId: 'sess-whale-home',
        chatSessionId: 'sess-whale-home',
        homePath: 'C:/Users/demo/.whaleisle/bots/bot-whale',
        needsYouCount: 1,
      },
      {
        id: 'bot-paused',
        name: '巡检官',
        purpose: '夜间巡检',
        avatar: 'owl',
        avatarColor: '#8b5cf6',
        paused: true,
        dotState: 'paused',
        homeSessionId: 'sess-paused-home',
        chatSessionId: 'sess-paused-home',
        homePath: 'C:/Users/demo/.whaleisle/bots/bot-paused',
        needsYouCount: 0,
      },
    ],
    groups: [
      {
        id: 'grp-1',
        name: '核心小组',
        members: [{ botId: 'bot-whale' }, { botId: 'bot-paused' }],
        unread: false,
      },
    ],
    chatsByBot: {
      'bot-whale': {
        botId: 'bot-whale',
        chats: [
          { chatId: 'sess-whale-home', sessionId: 'sess-whale-home', origin: 'home', title: 'Home Chat' },
          {
            chatId: 'sess-whale-side',
            sessionId: 'sess-whale-side',
            origin: 'side',
            title: '支线讨论',
            runningTotal: 1,
            running: [{ id: 'w-side-1', title: '调研小弟', state: 'running', sessionId: 'sess-w-side-1' }],
          },
        ],
      },
      'bot-paused': {
        botId: 'bot-paused',
        chats: [
          { chatId: 'sess-paused-home', sessionId: 'sess-paused-home', origin: 'home', title: 'Home Chat' },
        ],
      },
    },
    needsYou: { 'bot-whale': 1 },
    needsYouAt: Date.now(),
  };
}

function loadBotsPluginVm(t, { rpcHandler, documentStub, uiPrimitives = {} } = {}) {
  const spec = { current: null };
  const eventSources = [];
  const rpcCalls = [];
  const storage = new Map();
  const FakeEventSource = createFakeEventSourceClass(eventSources);
  const fetchImpl = makeRpcFetch(rpcHandler ?? (() => defaultBotFixtures()), rpcCalls);

  const windowObj = {
    innerWidth: 1400,
    innerHeight: 900,
    __ModuleLoader__: {
      load(entry) {
        spec.current = entry;
      },
    },
    localStorage: {
      getItem: (k) => (storage.has(k) ? storage.get(k) : null),
      setItem: (k, v) => storage.set(k, String(v)),
      removeItem: (k) => storage.delete(k),
    },
    EventSource: FakeEventSource,
    fetch: fetchImpl,
    setTimeout,
    clearTimeout,
    setInterval,
    clearInterval,
    addEventListener() {},
    removeEventListener() {},
  };

  const docObj = documentStub ?? {
    visibilityState: 'visible',
    documentElement: { dataset: {} },
    head: { appendChild() {} },
    createElement: () => ({ textContent: '' }),
    addEventListener() {},
    removeEventListener() {},
  };

  vm.runInNewContext(
    fs.readFileSync(CLIENT_FILE, 'utf8'),
    {
      window: windowObj,
      document: docObj,
      localStorage: windowObj.localStorage,
      EventSource: FakeEventSource,
      fetch: fetchImpl,
      setTimeout,
      clearTimeout,
      setInterval,
      clearInterval,
      AbortController,
      URL,
      URLSearchParams,
      console,
    },
    { filename: CLIENT_FILE },
  );

  assert.ok(spec.current, 'client.js must call window.__ModuleLoader__.load(...)');
  assert.equal(spec.current.id, 'dsh-whale');

  const pluginExports = spec.current.factory((id) => {
    if (id === '@deepseek-ai/dsh-client-ui-primitives') return uiPrimitives;
    if (id === 'react') return React;
    if (id === 'react/jsx-runtime') return ReactJsxRuntime;
    if (id === 'react-dom') return ReactDOM;
    if (id === 'react-dom/client') return { createRoot };
    return {};
  });

  const disposers = [];
  t.after(() => {
    for (const dispose of disposers.splice(0).reverse()) {
      dispose?.();
    }
    for (const es of eventSources) {
      if (!es.closed) es.close();
    }
  });

  return { spec: spec.current, exports: pluginExports, window: windowObj, document: docObj, eventSources, rpcCalls, disposers };
}

function makeHarnessCtx({
  specs = ALL_SLOT_SPECS,
  uiWorkspace = true,
  sessionsOpen = false,
  contextMenus: includeContextMenus = false,
  disposers = [],
} = {}) {
  const declared = new Set(specs);
  const registrations = [];
  const rightTabs = [];
  const contextMenuRegistrations = [];
  const calls = {
    openSession: [],
    sessionsOpen: [],
    selectPanel: [],
    openTab: [],
    openTabIn: [],
    settingsOpen: [],
    settingsClose: 0,
    localeRegistered: [],
  };
  const slotDisposed = [];
  let rightTabDisposed = 0;
  let contextMenuDisposed = 0;

  const sessions = {
    list: {
      getSnapshot: () => ({ byId: {} }),
      subscribe: () => () => {},
    },
    ...(sessionsOpen ? { open: async (id) => { calls.sessionsOpen.push(id); } } : {}),
  };
  const workspace = uiWorkspace
    ? { openSession: async (id) => { calls.openSession.push(id); } }
    : undefined;
  const sidebarRight = {
    openTab: (kind, opts) => calls.openTab.push({ kind, opts }),
    openTabIn: (sid, kind, opts) => {
      calls.openTabIn.push({ sid, kind, opts });
      return true;
    },
  };
  const sidebarRightTabs = {
    register: (def) => {
      rightTabs.push(def);
      return () => { rightTabDisposed += 1; };
    },
  };
  const contextMenus = includeContextMenus
    ? {
      register: (contribution) => {
        contextMenuRegistrations.push(contribution);
        return () => { contextMenuDisposed += 1; };
      },
    }
    : undefined;

  const services = {
    sessions,
    uiWorkspace: workspace,
    sidebarRight,
    sidebarRightTabs,
    ...(contextMenus ? { contextMenus } : {}),
  };

  const ctx = {
    locale: {
      register: (ns, dicts) => {
        calls.localeRegistered.push({ ns, langs: Object.keys(dicts) });
        return () => {};
      },
      getLocale: () => ({ active: 'zh-CN' }),
      subscribe: () => () => {},
    },
    layout: {
      selectPanel: (id) => calls.selectPanel.push(id),
    },
    settingsNavigation: {
      open: (section) => calls.settingsOpen.push(section),
      close: () => { calls.settingsClose += 1; },
    },
    sessions,
    ...(workspace ? { uiWorkspace: workspace } : {}),
    sidebarRight,
    sidebarRightTabs,
    ...(contextMenus ? { contextMenus } : {}),
    slots: {
      spec: (name) => (declared.has(name) ? {} : undefined),
      subscribe: () => () => {},
      inject: (_name, fn) => fn(),
      register: (decl, component) => {
        registrations.push({ decl, component });
        return () => { slotDisposed.push(`${decl.name}:${decl.key ?? decl.id ?? ''}`); };
      },
    },
    get: (key) => services[key],
    inject: (_deps, cb) => {
      cb(ctx);
      return () => {};
    },
    effect: (fn) => {
      const dispose = fn();
      if (typeof dispose === 'function') disposers.push(dispose);
      return () => dispose?.();
    },
  };

  return {
    ctx,
    registrations,
    rightTabs,
    contextMenuRegistrations,
    calls,
    slotDisposed,
    get rightTabDisposed() { return rightTabDisposed; },
    get contextMenuDisposed() { return contextMenuDisposed; },
  };
}

nodeTest('package.json and client.js declare Orca Bots service dependencies and remove legacy Big Fish overlay', (t) => {
  const source = fs.readFileSync(CLIENT_FILE, 'utf8');
  assert.doesNotMatch(source, /data-dsh-whale-mode/, 'legacy data-dsh-whale-mode fullscreen overlay must be removed');
  assert.doesNotMatch(source, /\.dsh-whale-mode-toggle|\.dsh-whale-mode-head/, 'legacy Big Fish mode CSS must be removed');
  assert.doesNotMatch(source, /dsh-whale\.workbench/, 'legacy shell.overlay workbench slot must be removed');

  const manifest = JSON.parse(fs.readFileSync(PACKAGE_FILE, 'utf8'));
  for (const dep of [
    '@deepseek-ai/dsh-client-connection',
    '@deepseek-ai/dsh-client-locale',
    '@deepseek-ai/dsh-client-ui-sidebar',
    '@deepseek-ai/dsh-client-ui-sidebar-right',
    '@deepseek-ai/dsh-client-ui-settings',
    '@deepseek-ai/dsh-client-ui-conversation',
    '@deepseek-ai/dsh-client-ui-layout',
    '@deepseek-ai/dsh-client-ui-workspace',
  ]) {
    assert.ok(manifest.dsh.client.inject.includes(dep), `dsh.client.inject must include ${dep}`);
  }

  // Minimal document stub without querySelector or setAttribute must not throw during inline CSS mount.
  const plugin = loadBotsPluginVm(t, {
    documentStub: {
      visibilityState: 'visible',
      documentElement: { dataset: {} },
      head: { appendChild() {} },
      createElement: () => ({ textContent: '' }),
      addEventListener() {},
      removeEventListener() {},
    },
  });
  assert.equal(plugin.exports.name, 'dsh-whale');
  for (const dep of ['slots', 'locale', 'sessions', 'uiWorkspace', 'connection', 'settingsNavigation', 'layout']) {
    assert.ok(plugin.exports.inject.includes(dep), `exports.inject must include ${dep}`);
  }
});

nodeTest('apply(ctx) registers every Orca Bots slot, Floating Task Deck slots, BotsModalHost, zero fixed right-sidebar tab, and cleans up on dispose', (t) => {
  const plugin = loadBotsPluginVm(t);
  const host = makeHarnessCtx({ disposers: plugin.disposers });

  plugin.exports.apply(host.ctx);

  assert.equal(host.calls.localeRegistered.length, 1);
  assert.equal(host.calls.localeRegistered[0].ns, 'dsh-whale');
  assert.deepEqual(host.calls.localeRegistered[0].langs.sort(), ['en', 'zh']);

  const hasSlot = (predicate) => host.registrations.some((r) => predicate(r.decl));
  assert.ok(hasSlot((d) => d.name === 'sidebar.sections.before' && d.id === 'dsh-bots'));
  assert.ok(hasSlot((d) => d.name === 'shell.titlebar.tabs.leading' && d.id === 'dsh-bots-tab-leading'));
  assert.ok(hasSlot((d) => d.name === 'conversation.session.header.leading'));
  assert.ok(hasSlot((d) => d.name === 'conversation.session.header.actions' && d.id === 'dsh-bots-actions'));
  assert.ok(hasSlot((d) => d.name === 'conversation.session.header.utilities' && d.id === 'dsh-bots-task-deck'));
  assert.ok(hasSlot((d) => d.name === 'conversation.input.dock' && d.id === 'dsh-bots-live-strip'));
  assert.ok(hasSlot((d) => d.name === 'tool.call.toolview' && d.key === 'bot_delegate'));
  assert.ok(hasSlot((d) => d.name === 'conversation.hero.frame' && d.id === 'dsh-bots-frame'));
  assert.ok(hasSlot((d) => d.name === 'main' && d.key === 'dsh-bots:group'));
  assert.ok(hasSlot((d) => d.name === 'main' && d.key === 'dsh-bots:settings'));
  assert.ok(hasSlot((d) => d.name === 'main' && d.key === 'whale'));
  assert.ok(hasSlot((d) => d.name === 'settings.pet.item' && d.id === 'whale'));
  assert.ok(hasSlot((d) => d.name === 'shell.overlay' && d.id === 'dsh-bots.modals'));

  // Legacy slots & fixed right-sidebar Bots tab must NOT be registered.
  assert.equal(hasSlot((d) => d.name === 'sidebar.right.pane.tab'), false);
  assert.equal(hasSlot((d) => d.name === 'sidebar.panellist'), false);
  assert.equal(hasSlot((d) => d.name === 'sidebar.footer.action'), false);
  assert.equal(hasSlot((d) => d.name === 'shell.overlay' && d.id === 'dsh-whale.workbench'), false);
  assert.equal(host.rightTabs.length, 0);

  // Desktop pet jump bridge and hand-to-bot / draft bridges are installed.
  assert.equal(typeof plugin.window.__dshWhaleOpen, 'function');
  assert.equal(typeof plugin.window.__dshWhaleHandToBot, 'function');
  assert.equal(typeof plugin.window.__DSH_BOTS_HAS_UNSAVED_DRAFT__, 'function');
  assert.equal(typeof plugin.window.__DSH_BOTS_CLEAR_UNSAVED_DRAFT__, 'function');
  assert.equal(typeof plugin.window.__DSH_BOTS_FOCUS_MAIN_COMPOSER__, 'function');

  // Calling all disposers cleans up slots, SSE, and window bridges.
  for (const dispose of plugin.disposers.splice(0).reverse()) {
    dispose?.();
  }
  assert.equal(plugin.window.__dshWhaleOpen, undefined);
  assert.equal(plugin.window.__dshWhaleHandToBot, undefined);
  assert.equal(plugin.window.__DSH_BOTS_HAS_UNSAVED_DRAFT__, undefined);
  assert.equal(plugin.window.__DSH_BOTS_CLEAR_UNSAVED_DRAFT__, undefined);
  assert.equal(plugin.window.__DSH_BOTS_FOCUS_MAIN_COMPOSER__, undefined);
  assert.equal(host.rightTabDisposed, 0);
  assert.ok(host.slotDisposed.length >= 12);
  assert.ok(plugin.eventSources.every((es) => es.closed));
});

nodeTest('the conversation switcher shortens only marked default titles, keeping the session count', async (t) => {
  const { renderToStaticMarkup } = clientRequire('react-dom/server');
  const fixtures = defaultBotFixtures();
  const chats = fixtures.chatsByBot['bot-whale'].chats;
  const title = '鲸鱼娘 · 支线会话';
  chats.push(
    { chatId: 'auto', sessionId: 'auto', origin: 'side', title, defaultSideTitle: true },
    { chatId: 'custom', sessionId: 'custom', origin: 'side', title },
  );
  const plugin = loadBotsPluginVm(t, { rpcHandler: () => fixtures });
  const host = makeHarnessCtx({ disposers: plugin.disposers });
  plugin.exports.apply(host.ctx);
  await new Promise((resolve) => setImmediate(resolve));
  const leading = host.registrations.find(({ decl }) => decl.name === 'conversation.session.header.leading').component;
  const render = (sessionId) => renderToStaticMarkup(h(leading, { sessionId }));
  const generated = render('auto');
  assert.match(generated, /aria-label="鲸鱼娘 · 支线会话"/);
  assert.match(generated, />支线会话 \(4\)</);
  assert.match(render('custom'), /aria-label="鲸鱼娘 · 鲸鱼娘 · 支线会话"/);
  assert.match(render('sess-whale-side'), /aria-label="鲸鱼娘 · 支线讨论"/);
});

nodeTest('workspace handoff exposes the registered teammate icon only for directories with a path', (t) => {
  const IconUsersOutlineRegular = () => null;
  const plugin = loadBotsPluginVm(t, { uiPrimitives: { IconUsersOutlineRegular } });
  const host = makeHarnessCtx({
    specs: [...ALL_SLOT_SPECS, 'contextMenu.icon'], contextMenus: true, disposers: plugin.disposers,
  });
  plugin.exports.apply(host.ctx);
  const menu = host.contextMenuRegistrations.find((entry) => entry.target === 'workspace');
  assert.equal(menu.resolve({ path: '  ' }).length, 0);
  const [action] = menu.resolve({ path: '/workspace' });
  assert.equal(action.separatorBefore, true);
  assert.ok(action.icon?.key);
  const slot = host.registrations.find(({ decl }) => decl.name === 'contextMenu.icon' && decl.key === action.icon.key);
  assert.equal(slot?.component, IconUsersOutlineRegular);
});

nodeTest('window.__dshWhaleOpen opens bound pet bot via uiWorkspace, falls back to sessions.open, and opens new-bot modal when empty', async (t) => {
  // 1. uiWorkspace host opens petBotId's Home Chat and clears panel.
  {
    const fixtures = defaultBotFixtures();
    const plugin = loadBotsPluginVm(t, {
      rpcHandler: (method, params) => {
        if (method === 'bots.list') return fixtures;
        if (method === 'bots.chat.open') return { sessionId: params.botId === 'bot-whale' ? 'sess-whale-home' : 'sess-other' };
        return { ok: true };
      },
    });
    const host = makeHarnessCtx({ disposers: plugin.disposers });
    plugin.exports.apply(host.ctx);
    const sid = await plugin.window.__dshWhaleOpen();
    await settle();
    assert.equal(sid, 'sess-whale-home');
    assert.deepEqual(host.calls.openSession, ['sess-whale-home']);
    assert.deepEqual(host.calls.selectPanel, [null]);
    assert.deepEqual(host.calls.sessionsOpen, []);
  }

  // 2. Pre-0.1.6 host without uiWorkspace falls back to sessions.open.
  {
    const fixtures = defaultBotFixtures();
    const plugin = loadBotsPluginVm(t, {
      rpcHandler: (method) => {
        if (method === 'bots.list') return fixtures;
        if (method === 'bots.chat.open') {
      const target = fixtures.bots.find((b) => b.id === params?.botId);
      return { sessionId: target?.chatSessionId ?? 'sess-whale-home' };
    }
        return { ok: true };
      },
    });
    const host = makeHarnessCtx({ uiWorkspace: false, sessionsOpen: true, disposers: plugin.disposers });
    plugin.exports.apply(host.ctx);
    const sid = await plugin.window.__dshWhaleOpen();
    await settle();
    assert.equal(sid, 'sess-whale-home');
    assert.deepEqual(host.calls.sessionsOpen, ['sess-whale-home']);
    assert.deepEqual(host.calls.selectPanel, [null]);
  }

  // 3. When no bots exist, __dshWhaleOpen returns null and clears panel (opening new-bot modal).
  {
    const plugin = loadBotsPluginVm(t, {
      rpcHandler: (method) => {
        if (method === 'bots.list') return { bots: [], groups: [], chatsByBot: {}, needsYou: {} };
        return { ok: true };
      },
    });
    const host = makeHarnessCtx({ disposers: plugin.disposers });
    plugin.exports.apply(host.ctx);
    const sid = await plugin.window.__dshWhaleOpen();
    await settle();
    assert.equal(sid, null);
    assert.deepEqual(host.calls.selectPanel, [null]);
  }
});

domTest('Orca Bots components render sidebar, conversation header/frame, global settings, legacy redirect, and BotsModalHost in JSDOM', async (t, createDom) => {
  const dom = createDom('<!doctype html><html><head></head><body><main></main></body></html>', {
    url: 'http://localhost:3123/',
    pretendToBeVisual: true,
  });

  const eventSources = [];
  const rpcCalls = [];
  const FakeEventSource = createFakeEventSourceClass(eventSources);
  const fixtures = defaultBotFixtures();
  // Cloud v2 uses structured target refs without legacy `cloud:<spaceId>:` session prefixes.
  fixtures.bots.push({
    id: 'bot-cloud',
    name: '小樱',
    activeHostKind: 'primary-cloud',
    spaceId: 'space-1',
    target: { kind: 'primary-cloud', targetKey: realCloudTargetKey('conn-primary', 'space-1'), spaceId: 'space-1', displayName: 'Wisle 云端' },
    chatSessionId: 'sess-cloud-bot-1',
  });
  const fetchImpl = makeRpcFetch((method, params) => {
    if (method === 'bots.list') return fixtures;
    if (method === 'bots.chat.open') {
      const target = fixtures.bots.find((b) => b.id === params?.botId);
      return { sessionId: target?.chatSessionId ?? 'sess-whale-home' };
    }
    if (method === 'bots.settings.set') {
      Object.assign(fixtures, params);
      return { ok: true };
    }
    if (method === 'bots.update') {
      const target = fixtures.bots.find((b) => b.id === params.botId);
      if (target) Object.assign(target, params);
      return { bot: target };
    }
    if (method === 'bots.agentChoices') return { models: [] };
    return { ok: true, items: [], chats: [], files: [], requests: [], automations: [], suggestions: [] };
  }, rpcCalls);

  const globalValues = {
    window: dom.window,
    document: dom.window.document,
    navigator: dom.window.navigator,
    localStorage: dom.window.localStorage,
    EventSource: FakeEventSource,
    fetch: fetchImpl,
  };
  const savedGlobals = Object.fromEntries(
    Object.keys(globalValues).map((k) => [k, Object.getOwnPropertyDescriptor(globalThis, k)]),
  );
  for (const [k, v] of Object.entries(globalValues)) {
    Object.defineProperty(globalThis, k, { configurable: true, writable: true, value: v });
  }

  let spec = null;
  dom.window.__ModuleLoader__ = { load: (entry) => { spec = entry; } };
  dom.window.EventSource = FakeEventSource;
  dom.window.fetch = fetchImpl;

  vm.runInNewContext(
    fs.readFileSync(CLIENT_FILE, 'utf8'),
    {
      window: dom.window,
      document: dom.window.document,
      localStorage: dom.window.localStorage,
      EventSource: FakeEventSource,
      fetch: fetchImpl,
      setTimeout: dom.window.setTimeout.bind(dom.window),
      clearTimeout: dom.window.clearTimeout.bind(dom.window),
      setInterval: dom.window.setInterval.bind(dom.window),
      clearInterval: dom.window.clearInterval.bind(dom.window),
      AbortController,
      URL,
      URLSearchParams,
      Event: dom.window.Event,
      CustomEvent: dom.window.CustomEvent,
      HTMLTextAreaElement: dom.window.HTMLTextAreaElement,
      HTMLInputElement: dom.window.HTMLInputElement,
      console,
    },
    { filename: CLIENT_FILE },
  );

  const pluginExports = spec.factory((id) => {
    if (id === 'react') return React;
    if (id === 'react/jsx-runtime') return ReactJsxRuntime;
    if (id === 'react-dom') return ReactDOM;
    if (id === 'react-dom/client') return { createRoot };
    return {};
  });

  const disposers = [];
  const host = makeHarnessCtx({ disposers });
  pluginExports.apply(host.ctx);

  const root = createRoot(dom.window.document.querySelector('main'));
  t.after(async () => {
    await act(async () => root.unmount());
    for (const dispose of disposers.splice(0).reverse()) {
      dispose?.();
    }
    for (const es of eventSources) {
      if (!es.closed) es.close();
    }
    dom.window.close();
    for (const [k, desc] of Object.entries(savedGlobals)) {
      if (desc) Object.defineProperty(globalThis, k, desc);
      else delete globalThis[k];
    }
  });

  const flush = async () => {
    for (let i = 0; i < 6; i += 1) {
      await act(async () => { await new Promise((resolve) => setImmediate(resolve)); });
    }
  };

  await flush();

  // Inline CSS mounted idempotently into document.head (all 5 stylesheets in order).
  const styleTags = dom.window.document.head.querySelectorAll('style[data-dsh-whale-style]');
  const styleIds = [...styleTags].map((el) => el.getAttribute('data-dsh-whale-style'));
  assert.equal(styleTags.length, 5, 'all 5 bots stylesheets must be mounted with data-dsh-whale-style');
  assert.deepEqual(styleIds, [
    'src/client/styles/bots.css',
    'src/client/styles/bots-panels.css',
    'src/client/styles/bots-enhancements.css',
    'src/client/styles/bots-group-enhancements.css',
    'src/client/styles/bot-task-deck.css',
  ]);

  const slotComp = (predicate) => host.registrations.find((r) => predicate(r.decl))?.component;
  const SidebarComp = slotComp((d) => d.name === 'sidebar.sections.before');
  const TabLeadingComp = slotComp((d) => d.name === 'shell.titlebar.tabs.leading');
  const LeadingComp = slotComp((d) => d.name === 'conversation.session.header.leading');
  const ActionsComp = slotComp((d) => d.name === 'conversation.session.header.actions');
  const UtilitiesComp = slotComp((d) => d.name === 'conversation.session.header.utilities');
  const FrameComp = slotComp((d) => d.name === 'conversation.hero.frame');
  const SettingsComp = slotComp((d) => d.name === 'settings.pet.item');
  const OverlayComp = slotComp((d) => d.name === 'shell.overlay' && d.id === 'dsh-bots.modals');
  const LegacyWhaleComp = slotComp((d) => d.name === 'main' && d.key === 'whale');

  await act(async () => {
    root.render(h('div', null,
      h(SidebarComp, { wide: true }),
      h('section', { id: 'bot-tab-leading' },
        h(TabLeadingComp, { sessionId: 'sess-whale-home' }),
      ),
      h('section', { id: 'bot-tab-side-leading' },
        h(TabLeadingComp, { sessionId: 'sess-whale-side' }),
      ),
      h('section', { id: 'bot-tab-cloud-leading' },
        h(TabLeadingComp, { sessionId: 'sess-cloud-bot-1' }),
      ),
      h('section', { id: 'normal-tab-leading' },
        h(TabLeadingComp, { sessionId: 'ordinary-session-1' }),
      ),
      h('section', { id: 'bot-header' },
        h(LeadingComp, { sessionId: 'sess-whale-home' }),
        h(ActionsComp, { sessionId: 'sess-whale-home' }),
        h(UtilitiesComp, { sessionId: 'sess-whale-home' }),
      ),
      h('section', { id: 'normal-header' },
        h(LeadingComp, { sessionId: 'ordinary-session-1' }),
        h(ActionsComp, { sessionId: 'ordinary-session-1' }),
        h(UtilitiesComp, { sessionId: 'ordinary-session-1' }),
      ),
      h('section', { id: 'bot-frame' },
        h(FrameComp, { sessionId: 'sess-whale-home' }, h('span', { className: 'inner-hero' }, 'BotBody')),
      ),
      h('section', { id: 'normal-frame' },
        h(FrameComp, { sessionId: 'ordinary-session-1' }, h('span', { className: 'inner-hero' }, 'NormalBody')),
      ),
      h('section', { id: 'paused-frame' },
        h(FrameComp, { sessionId: 'sess-paused-home' }, h('span', { className: 'inner-hero' }, 'PausedBody')),
      ),
      h('section', { id: 'global-settings' }, h(SettingsComp, {})),
      h(OverlayComp, {}),
    ));
  });
  await flush();

  const botTabWrap = dom.window.document.querySelector('#bot-tab-leading .dsh-bots-avatar-wrap');
  const botTabSideWrap = dom.window.document.querySelector('#bot-tab-side-leading .dsh-bots-avatar-wrap');
  const normalTabSection = dom.window.document.querySelector('#normal-tab-leading');
  assert.ok(botTabWrap, 'bot home session must render BotAvatar in shell.titlebar.tabs.leading');
  assert.equal(botTabWrap.style.width, '18px');
  assert.equal(botTabWrap.style.height, '18px');
  assert.equal(botTabWrap.style.borderRadius, '5px');
  assert.equal(botTabWrap.querySelector('[data-host-badge]'), null, 'local bot tab avatar must not render a host badge');
  assert.equal(botTabWrap.querySelector('.dsh-bots-avatar-host'), null);
  assert.equal(botTabWrap.hasAttribute('data-host-mark'), false);
  assert.ok(botTabSideWrap, 'bot side chat session must render BotAvatar in shell.titlebar.tabs.leading');
  assert.equal(botTabSideWrap.style.width, '18px');
  assert.equal(botTabSideWrap.querySelector('[data-host-badge]'), null, 'local side chat tab avatar must not render a host badge');
  assert.ok(dom.window.document.querySelector('#bot-tab-cloud-leading [data-host-badge="primary-cloud"]'));
  assert.equal(normalTabSection?.children.length, 0, 'ordinary session must render null in shell.titlebar.tabs.leading');

  // Sidebar renders bots: multi-chat bot expands tree without parent-child double highlight;
  // single-chat bot omits redundant Home Chat subrow and fold button.
  assert.match(dom.window.document.body.textContent, /鲸鱼娘/);
  const cards = [...dom.window.document.querySelectorAll('.dsh-bots-card-wrap')].map((wrap) => ({
    name: wrap.querySelector('.dsh-bots-card-name')?.textContent,
    card: wrap.querySelector('.dsh-bots-card'),
    foldBtn: wrap.querySelector('.dsh-bots-card-fold-btn'),
    sublist: wrap.querySelector('.dsh-bots-sublist'),
  }));
  const whaleCard = cards.find((c) => c.name === '鲸鱼娘');
  const pausedCard = cards.find((c) => c.name === '巡检官');
  assert.ok(whaleCard?.foldBtn && whaleCard?.sublist, 'multi-chat bot must keep fold toggle and sublist');
  assert.equal(pausedCard?.foldBtn, null, 'single-chat bot must omit redundant fold button');
  assert.equal(pausedCard?.sublist, null, 'single-chat bot must omit redundant Home Chat subrow');
  await act(async () => { pausedCard.card.click(); });
  await flush();
  assert.equal(pausedCard?.card?.getAttribute('data-active'), 'true', 'single-chat active bot highlights its own row');

  // Switch active selection to multi-chat bot Home Chat: parent card itself highlights while sublist stays expanded.
  await act(async () => { whaleCard.card.click(); });
  await flush();
  assert.equal(whaleCard.card.getAttribute('data-active'), 'true');
  assert.equal(whaleCard.card.getAttribute('data-has-active-child'), 'false');
  assert.equal(whaleCard.sublist.querySelector('.dsh-bots-subrow[data-active="true"]'), null);

  // Clicking a non-home sub-chat row highlights that subrow and marks parent data-has-active-child="true".
  const sideSubrow = whaleCard.sublist.querySelector('.dsh-bots-subrow');
  assert.ok(sideSubrow, 'non-home subrow must render');
  await act(async () => { sideSubrow.click(); });
  await flush();
  assert.equal(whaleCard.card.getAttribute('data-active'), 'false');
  assert.equal(whaleCard.card.getAttribute('data-has-active-child'), 'true');
  assert.equal(sideSubrow.getAttribute('data-active'), 'true');

  const waitFrames = async (ms = 120) => {
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, ms)); });
    await flush();
  };

  // Smooth disclosure checks: section header, bot sublist card, and sub-chat workers rotate a single chevron and animate 0fr <-> 1fr.
  const workerDisclosure = whaleCard.sublist.querySelector('.dsh-bots-workers-disclosure');
  const workerChevron = whaleCard.sublist.querySelector('.dsh-bots-subrow .dsh-bots-icon-btn-sm .dsh-bots-chevron');
  const workerFoldBtn = workerChevron?.closest('button');
  assert.ok(workerDisclosure && workerChevron && workerFoldBtn);
  assert.equal(workerDisclosure.getAttribute('data-state'), 'open');
  assert.equal(workerChevron.getAttribute('data-open'), 'true');
  await act(async () => { workerFoldBtn.click(); });
  await flush();
  assert.equal(workerChevron.getAttribute('data-open'), 'false');
  assert.equal(workerDisclosure.getAttribute('data-state'), 'closed');
  const workerFoldMetaBtn = whaleCard.sublist.querySelector('.dsh-bots-subrow-fold-meta');
  assert.ok(workerFoldMetaBtn, 'folded worker summary must render clickable .dsh-bots-subrow-fold-meta button');
  await act(async () => { workerFoldMetaBtn.click(); });
  await waitFrames();
  assert.equal(workerChevron.getAttribute('data-open'), 'true');
  assert.equal(whaleCard.sublist.querySelector('.dsh-bots-workers-disclosure')?.getAttribute('data-state'), 'open');

  const botChevron = whaleCard.foldBtn.querySelector('.dsh-bots-chevron');
  const botDisclosure = whaleCard.foldBtn.closest('.dsh-bots-card-wrap')?.querySelector('.dsh-bots-sublist-disclosure');
  assert.ok(botChevron && botDisclosure);
  assert.equal(botChevron.getAttribute('data-open'), 'true');
  assert.equal(botDisclosure.getAttribute('data-state'), 'open');
  await act(async () => { whaleCard.foldBtn.click(); });
  await flush();
  assert.equal(botChevron.getAttribute('data-open'), 'false');
  assert.equal(botDisclosure.getAttribute('data-state'), 'closed');
  await act(async () => { whaleCard.foldBtn.click(); });
  await waitFrames();
  assert.equal(botChevron.getAttribute('data-open'), 'true');
  assert.equal(whaleCard.foldBtn.closest('.dsh-bots-card-wrap')?.querySelector('.dsh-bots-sublist-disclosure')?.getAttribute('data-state'), 'open');

  const sectionToggle = dom.window.document.querySelector('.dsh-bots-header-toggle');
  const sectionChevron = sectionToggle?.querySelector('.dsh-bots-chevron');
  const sectionDisclosure = dom.window.document.querySelector('.dsh-bots-section-disclosure');
  assert.ok(sectionToggle && sectionChevron && sectionDisclosure);
  assert.equal(sectionChevron.getAttribute('data-open'), 'true');
  assert.equal(sectionDisclosure.getAttribute('data-state'), 'open');
  await act(async () => { sectionToggle.click(); });
  await flush();
  assert.equal(sectionChevron.getAttribute('data-open'), 'false');
  assert.equal(sectionDisclosure.getAttribute('data-state'), 'closed');
  await waitFrames(40);
  assert.ok(dom.window.document.querySelector('.dsh-bots-preview-wrap .dsh-bots-preview-strip'), 'collapsed preview strip renders while section is collapsed');
  await act(async () => { sectionToggle.click(); });
  await waitFrames();
  assert.equal(sectionChevron.getAttribute('data-open'), 'true');
  assert.equal(dom.window.document.querySelector('.dsh-bots-section-disclosure')?.getAttribute('data-state'), 'open');

  // Leading header pill renders compact chat switcher dropdown & smooth-reveal labels.
  const leadingEl = dom.window.document.querySelector('#bot-header [data-dsh-bots-conv-leading="bot-whale"]');
  assert.ok(leadingEl);
  assert.ok(dom.window.document.querySelector('#bot-header [data-dsh-bots-conv-actions="bot-whale"]'));
  assert.equal(dom.window.document.querySelector('#normal-header').children.length, 0, 'ordinary sessions must remain untouched');
  const leadingPill = leadingEl.querySelector('.dsh-bots-conv-pill');
  assert.ok(leadingPill);
  assert.ok(leadingPill.querySelector('.dsh-bots-reveal-label'));
  await act(async () => { leadingPill.click(); });
  await flush();
  const sideChatMenuItem = [...dom.window.document.querySelectorAll('.dsh-bots-pmenu [role="menuitemradio"]')]
    .find((btn) => btn.textContent?.includes('支线讨论'));
  assert.ok(sideChatMenuItem, 'dropdown menu must list bot chats');
  await act(async () => { sideChatMenuItem.click(); });
  await flush();
  assert.ok(host.calls.openSession.includes('sess-whale-side'));

  // Aggregated actions toolbar houses pause & settings (old Workbench button removed; Task Deck toggle sits in utilities).
  const botActions = dom.window.document.querySelector('#bot-header [data-dsh-bots-conv-actions="bot-whale"]');
  const toolbar = botActions.querySelector('.dsh-bots-conv-toolbar');
  assert.ok(toolbar);
  assert.equal(toolbar.querySelector('[data-dsh-bots-conv-action="home"]'), null);
  assert.ok(toolbar.querySelector('[data-dsh-bots-conv-action="pause"]'));
  assert.ok(toolbar.querySelector('[data-dsh-bots-conv-action="settings"]'));
  assert.equal(toolbar.querySelector('[data-dsh-bots-conv-action="chats"]'), null);
  assert.equal(toolbar.querySelector('[data-dsh-bots-conv-action="files"]'), null);
  assert.ok(dom.window.document.querySelector('#bot-header [data-bot-task-deck-toggle="true"]'));
  assert.equal(dom.window.document.querySelector('#normal-header [data-bot-task-deck-toggle="true"]'), null);

  // Tokenized translucent styling contract: zero solid active gray, zero raw hex/rgb/ms/theme branches.
  const inlineCssText = [...styleTags].map((el) => el.textContent).join('\n');
  assert.doesNotMatch(inlineCssText, /--dsw-specific-sidebar-nav-item-active/);
  assert.doesNotMatch(inlineCssText, /#[0-9a-fA-F]{3,8}\b|\brgba?\(|\b\d+ms\b|data-ds-dark-theme|prefers-color-scheme|webkit-scrollbar/);
  assert.match(inlineCssText, /\.dsh-bots-conv-pill\b/);
  assert.match(inlineCssText, /\.dsh-bots-conv-toolbar\b/);
  assert.match(inlineCssText, /\.dsh-bots-reveal-slot\b/);
  assert.match(inlineCssText, /grid-template-columns:\s*0fr/);
  assert.match(inlineCssText, /\.dsh-bots-disclosure\b[\s\S]*grid-template-rows:\s*1fr/);
  assert.match(inlineCssText, /\.dsh-bots-disclosure\[data-state=['"]closed['"]\][\s\S]*grid-template-rows:\s*0fr/);
  assert.match(inlineCssText, /\.dsh-bots-chevron\[data-open=['"]true['"]\][\s\S]*rotate\(90deg\)/);
  assert.match(inlineCssText, /\.dsh-bots-popover\[data-motion=['"]presence['"]\]/);
  assert.match(inlineCssText, /:root\[data-dsh-minimal\]/);
  assert.match(inlineCssText, /var\(--ds-transition-duration\)/);
  assert.match(inlineCssText, /\.dsh-bots-panel-tab\[aria-selected=['"]true['"]\]::after/);

  // Conversation frame shows paused banner only for paused bots, never for ordinary sessions.
  assert.ok(dom.window.document.querySelector('#paused-frame .dsh-bots-paused-banner'));
  assert.equal(dom.window.document.querySelector('#normal-frame .dsh-bots-paused-banner'), null);

  // Clicking settings opens full-page BotSettingsView (host="page") and Task Deck toggle opens floating aside (zero rightbar openTabIn).
  const settingsActionBtn = toolbar.querySelector('[data-dsh-bots-conv-action="settings"]');
  await act(async () => { settingsActionBtn.click(); });
  await flush();
  assert.ok(host.calls.selectPanel.includes('dsh-bots:settings'));

  const deckToggleBtn = dom.window.document.querySelector('#bot-header [data-bot-task-deck-toggle="true"]');
  await act(async () => { deckToggleBtn.click(); });
  await flush();
  assert.ok(dom.window.document.querySelector('#bot-frame aside[data-bot-task-deck="true"]'));
  assert.equal(host.calls.openTabIn.length, 0);

  // GlobalBotsSettings toggles send bots.settings.set and bots.voice.toggle RPCs.
  const settingsRoot = dom.window.document.querySelector('#global-settings [data-dsh-bots-global-settings]');
  assert.ok(settingsRoot);
  const switches = settingsRoot.querySelectorAll('button[role="switch"]');
  assert.equal(switches.length, 4);
  await act(async () => { switches[2].click(); });
  await flush();
  assert.ok(rpcCalls.some((c) => c.method === 'bots.settings.set' && c.params?.hideBotCreatedWorkspaces === false));
  assert.equal(dom.window.document.documentElement.dataset.dshHideBotWorkspaces, undefined);
  await act(async () => { switches[3].click(); });
  await flush();
  assert.ok(rpcCalls.some((c) => c.method === 'bots.voice.toggle'));

  // Legacy 'whale' main panel redirects cleanly to the default bot session.
  await act(async () => {
    root.render(h('div', null, h(LegacyWhaleComp, {}), h(OverlayComp, {})));
  });
  await flush();
  assert.ok(host.calls.openSession.includes('sess-whale-home'));
  assert.equal(dom.window.document.documentElement.hasAttribute('data-dsh-whale-mode'), false);
});

nodeTest('dsh-whale CSS sources enforce zero hardcoded colors, ms literals, theme branches, or custom scrollbars', () => {
  const stylesDir = path.join(__dirname, '..', '..', 'vendor', 'dsh-whale', 'src', 'client', 'styles');
  const forbidden = /#[0-9a-fA-F]{3,8}\b|\brgba?\(|\b\d+ms\b|data-ds-dark-theme|\[data-theme|prefers-color-scheme|webkit-scrollbar|--dsw-specific-sidebar-nav-item-active/;
  for (const fileName of ['bots.css', 'bots-panels.css', 'bots-enhancements.css', 'bots-group-enhancements.css', 'bot-task-deck.css']) {
    const cssText = fs.readFileSync(path.join(stylesDir, fileName), 'utf8');
    const hit = forbidden.exec(cssText);
    assert.equal(hit, null, `${fileName} must not contain forbidden visual/motion token violation: ${hit?.[0]}`);
  }
});

domTest('Wave 2-E UI upgrades: 4-tab contract, ketchup digest, TSV audit, 9 channels, crew modal, inspector/budget, plan-gate & images, fleet ready card', async (t, createDom) => {
  const dom = createDom('<!doctype html><html><head></head><body><main></main></body></html>', {
    url: 'http://localhost:3123/',
    pretendToBeVisual: true,
  });

  const eventSources = [];
  const rpcCalls = [];
  const FakeEventSource = createFakeEventSourceClass(eventSources);
  const fixtures = defaultBotFixtures();
  let usageOverride;
  const adoptedCrew = [
    { sessionId: 'sess-ord-1', botId: 'bot-whale', title: '既有普通会话', cwd: 'C:/repo/demo', role: 'crew', status: 'active' },
  ];
  const fetchImpl = makeRpcFetch((method, params) => {
    if (method === 'bots.list') return fixtures;
    if (method === 'bots.items.owner.list') {
      return {
        items: [
          {
            uid: 'item-ny-1',
            number: 1,
            title: '是否合并重构分支',
            status: 'needs_you',
            recommended: '方案 A：小步灰度',
            risk: '涉及数据库迁移',
            links: [{ label: 'PR #42', url: 'https://example.com/pr/42' }],
            question: { text: '请确认上线方案' },
          },
          { uid: 'item-work-1', number: 2, title: '跑回归测试', status: 'working' },
          { uid: 'item-done-1', number: 3, title: '清理过期日志', status: 'done' },
        ],
      };
    }
    if (method === 'bots.items.owner.show') {
      return {
        item: {
          uid: params.uid,
          number: 1,
          title: '是否合并重构分支',
          status: 'needs_you',
          summary: '需要拍板',
        },
        events: [
          { id: 1, kind: 'verified', actor: { kind: 'worker' }, data: { verifyCmd: 'npm test', exitCode: 0, evidence: 'all passed' } },
        ],
        links: [{ label: 'PR #42', url: 'https://example.com/pr/42' }],
      };
    }
    if (method === 'bots.decisions.read') {
      return {
        path: `decisions/${params.itemUid}.tsv`,
        rows: [
          { ts: '2026-11-22T12:00:00Z', actor: 'worker', phase: 'verify', decision: 'passed', evidence: 'npm test 0', notes: 'clean' },
        ],
      };
    }
    if (method === 'bots.access.list') {
      return [
        { id: 'acc-1', botId: 'bot-whale', requesterId: 'u-ext', requesterName: '外部成员', source: 'feishu', status: 'pending' },
      ];
    }
    if (method === 'bots.budget.get') {
      return { botId: 'bot-whale', dailyLimitUsd: 5, dailyLimitTokens: 2000000, offPeakOnly: true, pauseOnExceed: true, alertThresholdPct: 80 };
    }
    if (method === 'bots.budget.usage') {
      if (usageOverride !== undefined) return usageOverride;
      return { botId: 'bot-whale', costUsd: 1.25, peakCostUsd: 0.9, offPeakCostUsd: 0.35, cacheHitRate: 0.64, isOffPeak: true, nextPeakSwitchMs: Date.now() + 90 * 60_000, exceeded: false };
    }
    if (method === 'bots.connectors.list') {
      return {
        botId: 'bot-whale',
        imDefault: true,
        imChannels: [{ kind: 'feishu', configured: true, enabled: true, label: 'Feishu', bound: true, routeBotId: 'bot-whale' }],
        webhooks: [{ id: 'wh-1', name: 'CI Hook', enabled: true, path: '/dsh-bots/webhooks/wh-1', hasSecret: true }],
      };
    }
    if (method === 'bots.connectors.webhooks.list') {
      return [{ id: 'wh-1', name: 'CI Hook', enabled: true, path: '/dsh-bots/webhooks/wh-1', hasSecret: true }];
    }
    if (method === 'bots.crew.list') return adoptedCrew;
    if (method === 'bots.crew.adopt') {
      const next = { sessionId: params.sessionId, botId: params.botId, title: params.title || params.sessionId, role: params.role || 'crew', status: 'active' };
      adoptedCrew.push(next);
      return next;
    }
    if (method === 'bots.crew.release') return { released: true };
    if (method === 'bots.tools.list') return { servers: [{ name: 'demo-mcp', transport: 'http', url: 'https://mcp.local' }] };
    if (method === 'bots.tools.problems') {
      return [{ server: 'demo-mcp', code: 'ECONNREFUSED', severity: 'error', message: 'MCP server unreachable' }];
    }
    if (method === 'bots.skillProjects.scan') return [];
    if (method === 'bots.skill.recordDraft') return { ok: false, reason: 'capture_unavailable' };
    if (method === 'bots.prompt.inspect') {
      return {
        botId: 'bot-whale',
        latest: {
          at: Date.now(),
          model: 'deepseek-reasoner',
          provider: 'deepseek',
          tokenEstimate: 1420,
          systemChars: 4200,
          hasCrewMd: true,
          hasPlanMd: true,
          tools: [{ name: 'bot_memory_search', effect: 'read' }],
          linkedSkills: ['decision-trail'],
          systemPrompt: 'SYSTEM PROMPT BODY',
        },
        snapshots: [
          { id: 's-2', at: Date.now() },
          { id: 's-1', at: Date.now() - 60000 },
        ],
      };
    }
    if (method === 'bots.prompt.diff') {
      return { addedLines: ['+ added line'], removedLines: ['- old line'], addedTools: ['bot_crew_adopt'], removedTools: [], changed: true };
    }
    if (method === 'bots.groups.read') {
      return {
        group: { ...fixtures.groups[0], replyMode: { kind: 'coordinator', coordinatorBotId: 'bot-whale' } },
        messages: [
          {
            id: 'gmsg-1',
            text: '分工重构模块',
            status: 'awaiting_approval',
            plan: {
              status: 'awaiting_approval',
              summary: '先审计后重构',
              steps: [{ botId: 'bot-whale', botName: '鲸鱼娘', task: '扫描依赖' }],
            },
            turns: [{ botId: 'bot-whale', status: 'awaiting_approval', reply: '计划已生成' }],
          },
        ],
      };
    }
    if (method === 'bots.memory.list') {
      return { content: '', facts: [], totalLines: 0, topicFiles: [], journalFiles: [] };
    }
    if (method === 'bots.memory.search') {
      return { hits: [{ entryId: 'mem-1', scope: 'team', body: '命中团队记忆条目', sourceFile: 'team-memory/grp-1.md' }] };
    }
    if (method === 'bots.voice.state') return { ok: true, available: false, enabled: false, state: 'unavailable', reason: 'voice_unavailable' };
    return { ok: true };
  }, rpcCalls);

  const globalValues = {
    window: dom.window,
    document: dom.window.document,
    navigator: dom.window.navigator,
    localStorage: dom.window.localStorage,
    EventSource: FakeEventSource,
    FileReader: dom.window.FileReader,
    File: dom.window.File,
    fetch: fetchImpl,
  };
  const savedGlobals = Object.fromEntries(
    Object.keys(globalValues).map((k) => [k, Object.getOwnPropertyDescriptor(globalThis, k)]),
  );
  for (const [k, v] of Object.entries(globalValues)) {
    Object.defineProperty(globalThis, k, { configurable: true, writable: true, value: v });
  }

  let spec = null;
  dom.window.__ModuleLoader__ = { load: (entry) => { spec = entry; } };
  dom.window.EventSource = FakeEventSource;
  dom.window.fetch = fetchImpl;

  vm.runInNewContext(
    fs.readFileSync(CLIENT_FILE, 'utf8'),
    {
      window: dom.window,
      document: dom.window.document,
      localStorage: dom.window.localStorage,
      EventSource: FakeEventSource,
      FileReader: dom.window.FileReader,
      fetch: fetchImpl,
      setTimeout: dom.window.setTimeout.bind(dom.window),
      clearTimeout: dom.window.clearTimeout.bind(dom.window),
      setInterval: dom.window.setInterval.bind(dom.window),
      clearInterval: dom.window.clearInterval.bind(dom.window),
      AbortController,
      URL,
      URLSearchParams,
      Event: dom.window.Event,
      CustomEvent: dom.window.CustomEvent,
      HTMLTextAreaElement: dom.window.HTMLTextAreaElement,
      HTMLInputElement: dom.window.HTMLInputElement,
      console,
    },
    { filename: CLIENT_FILE },
  );

  const pluginExports = spec.factory((id) => {
    if (id === 'react') return React;
    if (id === 'react/jsx-runtime') return ReactJsxRuntime;
    if (id === 'react-dom') return ReactDOM;
    if (id === 'react-dom/client') return { createRoot };
    return {};
  });

  const disposers = [];
  const host = makeHarnessCtx({ disposers });
  pluginExports.apply(host.ctx);

  const root = createRoot(dom.window.document.querySelector('main'));
  t.after(async () => {
    await act(async () => root.unmount());
    for (const dispose of disposers.splice(0).reverse()) dispose?.();
    for (const es of eventSources) {
      if (!es.closed) es.close();
    }
    dom.window.close();
    for (const [k, desc] of Object.entries(savedGlobals)) {
      if (desc) Object.defineProperty(globalThis, k, desc);
      else delete globalThis[k];
    }
  });

  const flush = async () => {
    for (let i = 0; i < 6; i += 1) {
      await act(async () => { await new Promise((resolve) => setImmediate(resolve)); });
    }
  };

  const slotComp = (predicate) => host.registrations.find((r) => predicate(r.decl))?.component;
  assert.equal(slotComp((d) => d.name === 'sidebar.right.pane.tab'), undefined, 'fixed sidebar.right.pane.tab must be removed');
  const UtilitiesComp = slotComp((d) => d.name === 'conversation.session.header.utilities');
  const FrameComp = slotComp((d) => d.name === 'conversation.hero.frame');
  const SettingsPageComp = slotComp((d) => d.name === 'main' && d.key === 'dsh-bots:settings');
  const GroupRoomComp = slotComp((d) => d.name === 'main' && d.key === 'dsh-bots:group');

  // 1. Floating Task Deck opens via header toggle and Overview ([ⓘ]) shows budget usage ($1.25).
  await act(async () => {
    root.render(h('div', null,
      h(UtilitiesComp, { sessionId: 'sess-whale-home' }),
      h(FrameComp, { sessionId: 'sess-whale-home' }, h('div', null, 'chat')),
    ));
  });
  await flush();
  const deckToggle = dom.window.document.querySelector('[data-bot-task-deck-toggle="true"]');
  assert.ok(deckToggle, 'BotTaskDeckToggle must render');
  await act(async () => { deckToggle.click(); });
  await flush();
  const overviewBtn = dom.window.document.querySelector('[data-task-deck-action="overview"]');
  assert.ok(overviewBtn, 'Task Deck header must expose Teammate Overview toggle');
  await act(async () => { overviewBtn.click(); });
  await flush();
  assert.match(dom.window.document.body.textContent, /\$1\.25/);

  // 2. Full-page BotSettingsView drill-downs: Connectors (all 9 channels, route selector, HMAC webhook), who-can-ask, memory, permissions, tools, skills, sharing, inspector, budget.
  await act(async () => {
    root.render(h(SettingsPageComp, {}));
  });
  await flush();

  const setReactInputValue = async (inputEl, nextValue) => {
    await act(async () => {
      const setter = Object.getOwnPropertyDescriptor(dom.window.HTMLInputElement.prototype, 'value').set;
      setter.call(inputEl, nextValue);
      inputEl.dispatchEvent(new dom.window.Event('input', { bubbles: true }));
      const propsKey = Object.keys(inputEl).find((k) => k.startsWith('__reactProps$'));
      if (propsKey && typeof inputEl[propsKey]?.onChange === 'function') {
        inputEl[propsKey].onChange({ target: inputEl, currentTarget: inputEl });
      }
    });
    await flush();
  };

  const openSubpage = async (labelText) => {
    const backToSettings = [...dom.window.document.querySelectorAll('.dsh-bots-settings-crumb-link')][1];
    if (backToSettings && !dom.window.document.querySelector('.dsh-bots-settings-nav-row')) {
      await act(async () => { backToSettings.click(); });
      await flush();
    }
    const findNavBtn = () => [...dom.window.document.querySelectorAll('.dsh-bots-settings-nav-row')]
      .find((b) => b.querySelector('div[style*="font-weight: 500"], div[style*="fontWeight"]')?.textContent?.trim() === labelText
        || b.getAttribute('data-settings-subpage-row') === labelText)
      ?? [...dom.window.document.querySelectorAll('.dsh-bots-settings-nav-row')]
        .find((b) => b.textContent?.includes(labelText));
    let navBtn = findNavBtn();
    if (!navBtn) {
      const advToggle = dom.window.document.querySelector('[data-dsh-bots-advanced-settings-toggle]');
      if (advToggle && advToggle.getAttribute('aria-expanded') !== 'true') {
        await act(async () => { advToggle.click(); });
        await flush();
        navBtn = findNavBtn();
      }
    }
    assert.ok(navBtn, `settings subpage row "${labelText}" must exist`);
    await act(async () => { navBtn.click(); });
    await flush();
  };

  await openSubpage('connectors');
  const channelRows = dom.window.document.querySelectorAll('[data-dsh-bots-channel]');
  assert.equal(channelRows.length, 9, 'Connectors subpage must render all 9 IM channels');
  assert.doesNotMatch(dom.window.document.body.textContent, /远程与 IM/);
  const qqRoute = dom.window.document.querySelector('[data-dsh-bots-channel-route="qq"]');
  assert.ok(qqRoute);
  await act(async () => {
    const setter = Object.getOwnPropertyDescriptor(dom.window.HTMLSelectElement.prototype, 'value').set;
    setter.call(qqRoute, 'bot-whale');
    qqRoute.dispatchEvent(new dom.window.Event('change', { bubbles: true }));
  });
  await flush();
  assert.ok(rpcCalls.some((c) => c.method === 'bots.connectors.setRoute' && c.params?.channel === 'qq' && c.params?.botId === 'bot-whale'));
  assert.match(dom.window.document.querySelector('[data-dsh-bots-webhook="wh-1"]').textContent, /已设密钥/);

  await openSubpage('谁可以提问');
  const whoChannelSelect = dom.window.document.querySelector('.dsh-bots-who-channel-select');
  assert.ok(whoChannelSelect, 'who-can-ask channel selector must include non-crushing class');
  const whoChannelLabels = [...whoChannelSelect.querySelectorAll('option')].map((o) => o.textContent);
  assert.ok(whoChannelLabels.includes('飞书') && whoChannelLabels.includes('企业微信') && whoChannelLabels.includes('钉钉'), 'who-can-ask channel selector must show localized names');
  const whoDeclineBtn = [...dom.window.document.querySelectorAll('button')].find((b) => b.textContent?.trim() === '拒绝');
  assert.ok(whoDeclineBtn, 'who-can-ask decline button must render');
  const prevDeclineCount = rpcCalls.filter((c) => c.method === 'bots.access.decide' && c.params?.decision === 'declined').length;
  await act(async () => { whoDeclineBtn.click(); });
  await flush();
  assert.equal(
    rpcCalls.filter((c) => c.method === 'bots.access.decide' && c.params?.decision === 'declined').length,
    prevDeclineCount + 1,
    'who-can-ask decline must send decision="declined"',
  );
  assert.equal(rpcCalls.some((c) => c.method === 'bots.access.decide' && c.params?.decision === 'denied'), false);

  await openSubpage('记忆');
  const memSearchInput = dom.window.document.querySelector('input[placeholder*="全文检索记忆"]');
  assert.ok(memSearchInput);
  await setReactInputValue(memSearchInput, '团队');
  const memSearchBtn = [...dom.window.document.querySelectorAll('button')].find((b) => b.textContent?.includes('检索'));
  await act(async () => { memSearchBtn.click(); });
  await flush();
  assert.ok(rpcCalls.some((c) => c.method === 'bots.memory.search' && c.params?.query === '团队'));
  assert.match(dom.window.document.body.textContent, /命中团队记忆条目/);

  await openSubpage('权限');
  const radioInputs = [...dom.window.document.querySelectorAll('input[type="radio"].dsh-bots-radio')];
  assert.ok(radioInputs.length >= 4, 'Permissions subpage must render styled monochrome radios');

  await openSubpage('扩展工具');
  assert.ok(dom.window.document.querySelector('[data-dsh-bots-tools-problems="bot-whale"]'));
  assert.match(dom.window.document.body.textContent, /MCP server unreachable/);
  assert.doesNotMatch(dom.window.document.body.textContent, /Per-Bot/);

  await openSubpage('技能');
  assert.doesNotMatch(dom.window.document.body.textContent, /SKILL\.md/);
  const recToggle = dom.window.document.querySelector('[data-dsh-bots-skill-recorder="bot-whale"] .dsh-bots-item-group-btn');
  await act(async () => { recToggle.click(); });
  await flush();
  const recBtn = [...dom.window.document.querySelectorAll('[data-dsh-bots-skill-recorder] button')]
    .find((b) => b.textContent?.includes('开始录制草稿'));
  await act(async () => { recBtn.click(); });
  await flush();
  assert.ok(dom.window.document.querySelector('[data-dsh-bots-capture-unavailable="true"]'));

  await openSubpage('分享与导入');
  const shareCheckboxes = [...dom.window.document.querySelectorAll('input[type="checkbox"].dsh-bots-checkbox')];
  assert.equal(shareCheckboxes.length, 2, 'Sharing subpage must render styled monochrome checkboxes');
  assert.doesNotMatch(dom.window.document.body.textContent, /BotPackageV1|skills\/|memory\/\*\.md/);

  await openSubpage('指令与工具概览');
  assert.ok(dom.window.document.querySelector('[data-dsh-bots-subpage="inspector"]'));
  assert.match(dom.window.document.body.textContent, /bot_memory_search/);
  assert.doesNotMatch(dom.window.document.body.textContent, /System Prompt|\bDiff\b/);
  const diffToggle = dom.window.document.querySelector('[data-dsh-bots-prompt-diff] .dsh-bots-item-group-btn');
  await act(async () => { diffToggle.click(); });
  await flush();
  assert.ok(rpcCalls.some((c) => c.method === 'bots.prompt.diff'));

  await openSubpage('预算与低峰策略');
  assert.ok(dom.window.document.querySelector('[data-dsh-bots-subpage="budget"]'));
  assert.match(dom.window.document.body.textContent, /64%/);
  assert.match(dom.window.document.body.textContent, /1 小时 (29|30) 分钟后切换/);
  assert.doesNotMatch(dom.window.document.body.textContent, /\d{4,} 小时/);
  assert.match(dom.window.document.body.textContent, /\$1\.25/);
  assert.match(dom.window.document.body.textContent, /每日费用上限（美元 \$，留空不限）/);
  assert.equal(
    [...dom.window.document.querySelectorAll('button')].some((b) => b.textContent?.includes('保存预算策略')),
    false,
    'Budget subpage must not render standalone save button when clean',
  );
  const dailyLimitInput = dom.window.document.querySelector('[data-dsh-bots-subpage="budget"] input[type="number"]');
  assert.ok(dailyLimitInput, 'Budget daily limit input must render');
  await setReactInputValue(dailyLimitInput, '8');

  // Toggling budget switches must NOT bypass SettingsDirtyBar to save unconfirmed numeric drafts.
  const budgetRpcBeforeSwitch = rpcCalls.filter((c) => c.method === 'bots.budget.set').length;
  const pauseSwitch = dom.window.document.querySelector('[data-dsh-bots-subpage="budget"] [role="switch"][aria-label="超额后自动暂停"]');
  assert.ok(pauseSwitch, 'Pause on exceed switch must render');
  await act(async () => { pauseSwitch.click(); });
  await flush();
  assert.equal(
    rpcCalls.filter((c) => c.method === 'bots.budget.set').length,
    budgetRpcBeforeSwitch,
    'Toggling budget switch must wait for SettingsDirtyBar save instead of saving unconfirmed draft fields',
  );

  // Toggling only a switch and discarding restores baseline without saving.
  const discardBudgetBtn = [...dom.window.document.querySelectorAll('button')].find((b) => b.textContent?.includes('放弃'));
  assert.ok(discardBudgetBtn, 'Dirty bar discard button must appear');
  await act(async () => { discardBudgetBtn.click(); });
  await flush();
  assert.equal(dailyLimitInput.value, '5');
  assert.equal(pauseSwitch.getAttribute('aria-checked'), 'true');
  await act(async () => { pauseSwitch.click(); });
  await flush();
  assert.ok(
    [...dom.window.document.querySelectorAll('button')].some((b) => b.textContent?.includes('保存预算策略')),
    'Toggling switch alone must surface SettingsDirtyBar',
  );
  await setReactInputValue(dailyLimitInput, '8');
  const refreshUsageBtn = dom.window.document.querySelector('[data-dsh-bots-subpage="budget"] button[aria-label="刷新用量"]');
  assert.ok(refreshUsageBtn, 'Refresh usage button must render');
  const usageCallsBefore = rpcCalls.filter((c) => c.method === 'bots.budget.usage').length;
  await act(async () => { refreshUsageBtn.click(); });
  await flush();
  assert.ok(
    rpcCalls.filter((c) => c.method === 'bots.budget.usage').length > usageCallsBefore,
    'Refresh usage button must query bots.budget.usage',
  );
  const budgetGrid = dom.window.document.querySelector('[data-dsh-bots-subpage="budget"] .dsh-bots-budget-grid');
  for (const [usage, expected] of [
    [{ costUsd: 0, unknownCostEvents: 1, totalTokens: 316 }, '未计价'],
    [{ costUsd: 0.03, costKnown: false }, '已计 $0.03'],
    [{ costUsd: 0, costKnown: true }, '$0.00'],
    [null, '—'],
  ]) {
    usageOverride = usage;
    await act(async () => { refreshUsageBtn.click(); });
    await flush();
    assert.equal(budgetGrid.querySelector('strong').textContent, expected);
  }
  usageOverride = undefined;
  assert.equal(dailyLimitInput.value, '8', 'Refreshing usage must not overwrite unsaved numeric draft');
  assert.equal(pauseSwitch.getAttribute('aria-checked'), 'false', 'Refreshing usage must not revert unsaved switch state');
  const saveBudgetBtn = [...dom.window.document.querySelectorAll('button')].find((b) => b.textContent?.includes('保存预算策略'));
  assert.ok(saveBudgetBtn, 'Dirty bar save button must appear after editing budget');
  await act(async () => { saveBudgetBtn.click(); });
  await flush();
  assert.ok(rpcCalls.some((c) => c.method === 'bots.budget.set' && c.params?.dailyLimitUsd === 8 && c.params?.pauseOnExceed === false));

  // 5. Group room Coordinator Plan approval & image attachment upload.
  await act(async () => {
    root.render(h(GroupRoomComp, {}));
  });
  await flush();
  assert.ok(dom.window.document.querySelector('[data-dsh-bots-plan-card="gmsg-1"]'));
  const approvePlanBtn = dom.window.document.querySelector('[data-dsh-bots-approve-plan="gmsg-1"]');
  await act(async () => { approvePlanBtn.click(); });
  await flush();
  assert.ok(rpcCalls.some((c) => c.method === 'bots.groups.approvePlan' && c.params?.messageId === 'gmsg-1'));

  const fileInput = dom.window.document.querySelector('[data-dsh-bots-group-image-input]');
  assert.ok(fileInput, 'group room must include image upload input');
  const fakeImg = new dom.window.File(['pngdata'], 'diagram.png', { type: 'image/png' });
  Object.defineProperty(fileInput, 'files', { value: [fakeImg], configurable: true });
  await act(async () => {
    fileInput.dispatchEvent(new dom.window.Event('change', { bubbles: true }));
    await new Promise((resolve) => setTimeout(resolve, 40));
  });
  await flush();
  assert.ok(dom.window.document.querySelector('[data-dsh-bots-group-attachments]'), 'image preview strip must appear');
  const sendGroupBtn = dom.window.document.querySelector('.dsh-bots-group-send-btn');
  await act(async () => { sendGroupBtn.click(); });
  await flush();
  // The refreshed room follows the new turn on its next animation frame.
  await act(async () => { await new Promise((resolve) => dom.window.requestAnimationFrame(resolve)); });
  assert.ok(rpcCalls.some((c) => c.method === 'bots.groups.send' && Array.isArray(c.params?.images) && c.params.images.length === 1));

  // 6. BotFirstScreen ready state renders compact collapsible fleet status card with quick teammate builder.
  const esbuild = require('esbuild');
  const builtFirst = await esbuild.build({
    entryPoints: [path.join(__dirname, '..', '..', 'vendor', 'dsh-whale', 'src', 'client', 'components', 'BotFirstScreen.tsx')],
    bundle: true,
    format: 'cjs',
    platform: 'browser',
    jsx: 'automatic',
    external: ['react', 'react/jsx-runtime', 'react-dom', '@deepseek-ai/dsh-client-ui-primitives'],
    write: false,
  });
  const firstMod = { exports: {} };
  vm.runInNewContext(
    `(function(require, module, exports) { ${builtFirst.outputFiles[0].text} })`,
    { window: dom.window, document: dom.window.document, fetch: fetchImpl, EventSource: FakeEventSource, console },
  )((id) => (id === 'react' ? React : id === 'react/jsx-runtime' ? ReactJsxRuntime : id === 'react-dom' ? ReactDOM : {}), firstMod, firstMod.exports);
  const { BotFirstScreen } = firstMod.exports;

  await act(async () => {
    root.render(h(BotFirstScreen, {
      bot: { ...fixtures.bots[0], kickoff: { status: 'ready', step: 'done' } },
    }));
  });
  await flush();
  assert.ok(dom.window.document.querySelector('[data-dsh-bots-fleet-card="ready"]'), 'BotFirstScreen must render fleet ready card');
  const quickInput = dom.window.document.querySelector('[data-dsh-bots-fleet-card="ready"] input[type="text"]');
  await setReactInputValue(quickInput, '盯 CI 并修复单测');
  const quickBtn = dom.window.document.querySelector('[data-dsh-bots-quick-teammate]');
  await act(async () => { quickBtn.click(); });
  await flush();
  assert.ok(rpcCalls.some((c) => c.method === 'bots.createOffer' && c.params?.purpose === '盯 CI 并修复单测'));
});

domTest('Wave 2 wiring: HandToBotDialog, workspace context menu, prefill/flash events, subchat actions, and Group workbench', async (t, createDom) => {
  const dom = createDom('<!doctype html><html><head></head><body><main><div data-dsh-composer="true"><textarea id="host-composer"></textarea></div><div id="mount"></div></main></body></html>', {
    url: 'http://localhost:3123/',
    pretendToBeVisual: true,
  });

  const eventSources = [];
  const rpcCalls = [];
  const FakeEventSource = createFakeEventSourceClass(eventSources);
  const fixtures = defaultBotFixtures();
  const fetchImpl = makeRpcFetch((method, params) => {
    if (method === 'bots.list') return fixtures;
    if (method === 'bots.chat.open') {
      const target = fixtures.bots.find((b) => b.id === params?.botId);
      return { sessionId: target?.chatSessionId ?? 'sess-whale-home' };
    }
    if (method === 'bots.chatTree') return fixtures.chatsByBot[params.botId] ?? { chats: [] };
    if (method === 'bots.crew.list') return { adoptions: [] };
    if (method === 'bots.crew.adopt') return { adoption: params };
    if (method === 'bots.takeOver') {
      return { ok: true, botId: params.botId, sessionId: 'sess-handed-1', cwd: params.cwd };
    }
    if (method === 'bots.chat.delete') return { ok: true };
    if (method === 'bots.work.stop') return { ok: true };
    if (method === 'bots.groups.items') {
      return {
        items: [
          {
            uid: 'item-grp-1',
            number: 7,
            botId: 'bot-whale',
            title: '群内发布确认',
            status: 'needs_you',
            groupId: 'grp-1',
            updatedAt: Date.now(),
          },
        ],
        counts: { total: 1, open: 1, needsYou: 1, byBot: { 'bot-whale': { open: 1, needsYou: 1, total: 1 } } },
      };
    }
    if (method === 'bots.groups.read') {
      return {
        group: fixtures.groups[0],
        messages: [
          {
            id: 'msg-1',
            sequence: 1,
            text: '请同步一下进度',
            turns: [
              {
                botId: 'bot-whale',
                status: 'replying',
                reply: '检查完成，请看 **关键结果**',
                startedAt: Date.now() - 2000,
              },
            ],
            createdAt: Date.now(),
          },
        ],
      };
    }
    if (method === 'bots.groups.stop') return { ok: true };
    if (method === 'bots.upNext.list') {
      const nowTs = Date.now();
      return {
        seenAt: nowTs - 10_000,
        openSuggestions: [
          {
            id: 'sug-open-unread',
            title: '新发现的未读建议',
            why: '需要核查构建日志',
            status: 'open',
            createdAt: nowTs - 2_000,
          },
          {
            id: 'sug-open-read',
            title: '已读的历史开放建议',
            why: '此前已经看过',
            status: 'open',
            createdAt: nowTs - 60_000,
          },
        ],
        suggestions: [
          {
            id: 'sug-open-unread',
            title: '新发现的未读建议',
            status: 'open',
            createdAt: nowTs - 2_000,
          },
          {
            id: 'sug-open-read',
            title: '已读的历史开放建议',
            status: 'open',
            createdAt: nowTs - 60_000,
          },
          {
            id: 'sug-started',
            title: '已启动的历史建议不应渲染',
            status: 'started',
            createdAt: nowTs - 1_000,
          },
          {
            id: 'sug-dismissed',
            title: '已忽略的历史建议不应渲染',
            status: 'dismissed',
            createdAt: nowTs - 1_000,
          },
          {
            id: 'sug-replaced',
            title: '已替换的历史建议不应渲染',
            status: 'replaced',
            createdAt: nowTs - 1_000,
          },
        ],
      };
    }
    if (method === 'bots.upNext.seen' || method === 'bots.upNext.unseen') return { ok: true };
    if (method === 'bots.agentChoices') return { models: [] };
    return { ok: true, items: [], chats: [], files: [], requests: [], automations: [], suggestions: [] };
  }, rpcCalls);

  const globalValues = {
    window: dom.window,
    document: dom.window.document,
    navigator: dom.window.navigator,
    localStorage: dom.window.localStorage,
    sessionStorage: dom.window.sessionStorage,
    Event: dom.window.Event,
    CustomEvent: dom.window.CustomEvent,
    HTMLTextAreaElement: dom.window.HTMLTextAreaElement,
    HTMLInputElement: dom.window.HTMLInputElement,
    EventSource: FakeEventSource,
    fetch: fetchImpl,
  };
  const savedGlobals = Object.fromEntries(
    Object.keys(globalValues).map((k) => [k, Object.getOwnPropertyDescriptor(globalThis, k)]),
  );
  for (const [k, v] of Object.entries(globalValues)) {
    Object.defineProperty(globalThis, k, { configurable: true, writable: true, value: v });
  }

  let spec = null;
  dom.window.__ModuleLoader__ = { load: (entry) => { spec = entry; } };
  dom.window.EventSource = FakeEventSource;
  dom.window.fetch = fetchImpl;

  vm.runInNewContext(
    fs.readFileSync(CLIENT_FILE, 'utf8'),
    {
      window: dom.window,
      document: dom.window.document,
      localStorage: dom.window.localStorage,
      sessionStorage: dom.window.sessionStorage,
      Event: dom.window.Event,
      CustomEvent: dom.window.CustomEvent,
      HTMLTextAreaElement: dom.window.HTMLTextAreaElement,
      HTMLInputElement: dom.window.HTMLInputElement,
      EventSource: FakeEventSource,
      fetch: fetchImpl,
      setTimeout: dom.window.setTimeout.bind(dom.window),
      clearTimeout: dom.window.clearTimeout.bind(dom.window),
      setInterval: dom.window.setInterval.bind(dom.window),
      clearInterval: dom.window.clearInterval.bind(dom.window),
      queueMicrotask,
      AbortController,
      URL,
      URLSearchParams,
      console,
    },
    { filename: CLIENT_FILE },
  );

  const pluginExports = spec.factory((id) => {
    if (id === 'react') return React;
    if (id === 'react/jsx-runtime') return ReactJsxRuntime;
    if (id === 'react-dom') return ReactDOM;
    if (id === 'react-dom/client') return { createRoot };
    return {};
  });

  const disposers = [];
  const host = makeHarnessCtx({ contextMenus: true, disposers });
  pluginExports.apply(host.ctx);

  const root = createRoot(dom.window.document.querySelector('#mount'));
  t.after(async () => {
    await act(async () => root.unmount());
    for (const dispose of disposers.splice(0).reverse()) {
      dispose?.();
    }
    for (const es of eventSources) {
      if (!es.closed) es.close();
    }
    dom.window.close();
    for (const [k, desc] of Object.entries(savedGlobals)) {
      if (desc) Object.defineProperty(globalThis, k, desc);
      else delete globalThis[k];
    }
  });

  const flush = async () => {
    for (let i = 0; i < 6; i += 1) {
      await act(async () => { await new Promise((resolve) => setImmediate(resolve)); });
    }
  };

  await flush();

  // Workspace context menu contribution registered cleanly.
  const wsContrib = host.contextMenuRegistrations.find((c) => c.id === 'dsh-whale.workspace.hand-to-bot');
  assert.ok(wsContrib && wsContrib.target === 'workspace');
  const resolvedActions = wsContrib.resolve({ workspaceId: 'ws-demo', path: 'C:/repo/demo', displayTitle: 'demo-app' });
  assert.equal(resolvedActions.length, 1);

  const slotComp = (predicate) => host.registrations.find((r) => predicate(r.decl))?.component;
  const SidebarComp = slotComp((d) => d.name === 'sidebar.sections.before');
  assert.equal(slotComp((d) => d.name === 'sidebar.right.pane.tab'), undefined);
  const GroupRoomComp = slotComp((d) => d.name === 'main' && d.key === 'dsh-bots:group');
  const OverlayComp = slotComp((d) => d.name === 'shell.overlay' && d.id === 'dsh-bots.modals');

  await act(async () => {
    root.render(h('div', null,
      h(SidebarComp, { wide: true }),
      h('section', { id: 'group-room-host' }, h(GroupRoomComp, {})),
      h(OverlayComp, {}),
    ));
  });
  await flush();

  const sessionContrib = host.contextMenuRegistrations.find(c => c.id === 'dsh-whale.session.hand-to-bot');
  assert.equal(sessionContrib?.target, 'session');
  host.ctx.sessions.list.getSnapshot = () => ({ byId: {
    'sess-whale-home': {}, 'sess-whale-side': {}, 'blank': { blank: true },
    'worker': { origin: 'subagent' }, 'plugin': { presentation: { owner: 'project' } },
    'ordinary': { cwd: 'C:/repo/demo' },
  } });
  for (const sessionId of ['sess-whale-home', 'sess-whale-side', 'blank', 'worker', 'plugin']) {
    assert.equal(sessionContrib.resolve({ sessionId }).length, 0);
  }
  const actions = sessionContrib.resolve({ sessionId: 'ordinary', displayTitle: 'Existing work' });
  assert.equal(actions.length, 1);
  await act(async () => { actions[0].run(); });
  await flush();
  const linkDialog = dom.window.document.querySelector('[data-dsh-bots-hand-dialog]');
  assert.match(linkDialog.textContent, /Existing work/);
  assert.equal(linkDialog.querySelector('#dsh-bots-hand-goal'), null);
  const share = linkDialog.querySelector('input[type="checkbox"]');
  assert.equal(share.checked, false);
  await act(async () => { share.click(); });
  await act(async () => { linkDialog.querySelector('button[data-variant="primary"]').click(); });
  await flush();
  assert.ok(rpcCalls.some(c => c.method === 'bots.crew.adopt' && c.params.sessionId === 'ordinary' && c.params.shareRules === true));
  assert.ok(!rpcCalls.some(c => c.method === 'bots.takeOver'));

  // 1. Trigger HandToBotDialog via workspace context menu run() and submit bots.takeOver.
  await act(async () => { resolvedActions[0].run(); });
  await flush();
  const handDialog = dom.window.document.querySelector('[data-dsh-bots-hand-dialog="true"]');
  assert.ok(handDialog, 'HandToBotDialog must mount inside BotsModalHost');
  assert.match(handDialog.textContent, /demo-app/);
  assert.match(handDialog.textContent, /C:\/repo\/demo/);

  const newSideBtn = [...handDialog.querySelectorAll('.dsh-bots-seg-btn')][1];
  const goalInput = handDialog.querySelector('#dsh-bots-hand-goal');
  const confirmBtn = handDialog.querySelector('.dsh-bots-modal-footer button[data-variant="primary"]');
  assert.ok(newSideBtn && goalInput && confirmBtn);
  await act(async () => { newSideBtn.click(); });
  await act(async () => {
    const propsKey = Object.keys(goalInput).find((k) => k.startsWith('__reactProps$'));
    assert.ok(propsKey, 'textarea must expose React props');
    goalInput[propsKey].onChange({ target: { value: '检查测试并整理待办' } });
  });
  await flush();
  assert.equal(goalInput.value, '检查测试并整理待办');
  await act(async () => { confirmBtn.click(); });
  await flush();

  const takeOverCall = rpcCalls.find((c) => c.method === 'bots.takeOver');
  assert.ok(takeOverCall, 'Confirming HandToBotDialog must invoke bots.takeOver');
  assert.equal(takeOverCall.params.botId, 'bot-whale');
  assert.equal(takeOverCall.params.cwd, 'C:/repo/demo');
  assert.equal(takeOverCall.params.title, 'demo-app');
  assert.equal(takeOverCall.params.chat, 'new');
  assert.equal(takeOverCall.params.prompt, '检查测试并整理待办');
  assert.ok(host.calls.openSession.includes('sess-handed-1'));

  // 2. Trigger HandToBotDialog via global event `dsh-bots:hand-to-bot` and jump to NewBotDialog.
  await act(async () => {
    dom.window.dispatchEvent(new dom.window.CustomEvent('dsh-bots:hand-to-bot', {
      detail: { cwd: 'C:/repo/alpha', name: 'Alpha', initialPrompt: '接管 Alpha' },
    }));
  });
  await flush();
  const handDialog2 = dom.window.document.querySelector('[data-dsh-bots-hand-dialog="true"]');
  assert.ok(handDialog2);
  const createNewBtn = handDialog2.querySelector('.dsh-bots-hand-create-btn');
  assert.ok(createNewBtn);
  await act(async () => { createNewBtn.click(); });
  await flush();
  assert.equal(dom.window.document.querySelector('[data-dsh-bots-hand-dialog="true"]'), null);
  const newBotInput = dom.window.document.querySelector('.dsh-bots-modal input[type="text"]');
  assert.ok(newBotInput && newBotInput.value === 'Alpha', 'NewBotDialog should receive prefilled workspace name');

  // Close NewBotDialog via Escape.
  await act(async () => {
    dom.window.document.dispatchEvent(new dom.window.KeyboardEvent('keydown', { key: 'Escape' }));
  });
  await flush();

  // 3. Global events: prefill-chat-draft & flash-chat-pane.
  const hostComposer = dom.window.document.querySelector('#host-composer');
  await act(async () => {
    dom.window.dispatchEvent(new dom.window.CustomEvent('dsh-bots:prefill-chat-draft', {
      detail: { botId: 'bot-whale', sessionId: 'sess-whale-home', text: '每天早上9点巡检' },
    }));
    await new Promise((resolve) => setTimeout(resolve, 30));
  });
  await flush();
  assert.equal(dom.window.sessionStorage.getItem('dsh-bots.prefillDraft:bot-whale'), '每天早上9点巡检');
  assert.equal(hostComposer.value, '每天早上9点巡检');

  await act(async () => {
    dom.window.dispatchEvent(new dom.window.CustomEvent('dsh-bots:flash-chat-pane', {
      detail: { botId: 'bot-whale', sessionId: 'sess-whale-home' },
    }));
  });
  await flush();
  assert.ok(dom.window.document.querySelector('main').classList.contains('dsh-bots-pane-rim-flash'));

  // 4. BotSubChatList omits Home Chat subrow and deletes Side Chat via bots.chat.delete.
  const subrows = [...dom.window.document.querySelectorAll('.dsh-bots-subrow')];
  assert.equal(subrows.length, 1, 'Home Chat subrow must not be rendered in BotSubChatList');
  const sideMoreBtn = subrows[0].querySelector('.dsh-bots-subrow-more-btn');
  assert.ok(sideMoreBtn);
  await act(async () => { sideMoreBtn.click(); });
  await flush();
  const sideDeleteBtn = dom.window.document.querySelector('.dsh-bots-chat-row-menu .dsh-bots-menu-item-danger');
  assert.ok(sideDeleteBtn && !sideDeleteBtn.disabled, 'Side Chat delete menu item must be enabled');
  await act(async () => { sideDeleteBtn.click(); });
  await flush();
  assert.equal(
    rpcCalls.some((c) => c.method === 'bots.chat.delete' && c.params?.botId === 'bot-whale' && c.params?.sessionId === 'sess-whale-side'),
    false,
    'Side Chat delete must require confirmation before invoking bots.chat.delete',
  );
  const sideDeleteConfirmBtn = dom.window.document.querySelector('[role="alertdialog"] .dsh-bots-modal-footer button[data-variant="danger"]');
  assert.ok(sideDeleteConfirmBtn, 'Side Chat delete must open danger confirmation dialog');
  await act(async () => { sideDeleteConfirmBtn.click(); });
  await flush();
  assert.ok(rpcCalls.some((c) => c.method === 'bots.chat.delete' && c.params?.botId === 'bot-whale' && c.params?.sessionId === 'sess-whale-side'));

  // 5. Group floating workbench popover + GroupRoomView safe Markdown & Stop RPC.
  const groupCard = [...dom.window.document.querySelectorAll('.dsh-bots-card')]
    .find((card) => card.querySelector('.dsh-bots-card-name')?.textContent === '核心小组');
  assert.ok(groupCard, 'Group card must render in sidebar');
  await act(async () => { groupCard.click(); });
  await flush();
  const groupWbBtn = dom.window.document.querySelector('#group-room-host [data-dsh-bots-group-workbench-toggle="true"]');
  assert.ok(groupWbBtn, 'GroupRoomView must expose floating workbench trigger');
  await act(async () => { groupWbBtn.click(); });
  await flush();
  assert.ok(rpcCalls.some((c) => c.method === 'bots.groups.items' && c.params?.groupId === 'grp-1'));
  assert.match(dom.window.document.querySelector('#group-room-host aside[data-dsh-bots-popover="group-workbench"]').textContent, /群内发布确认/);
  assert.ok(
    [...dom.window.document.querySelectorAll('#group-room-host strong')].some((el) => el.textContent === '关键结果'),
    'GroupRoomView should render safe Markdown bold nodes',
  );
  const stopBtn = [...dom.window.document.querySelectorAll('#group-room-host button')]
    .find((btn) => /停止|Stop/i.test(btn.textContent || ''));
  assert.ok(stopBtn, 'Active group turn must expose Stop button');
  await act(async () => { stopBtn.click(); });
  await flush();
  assert.ok(rpcCalls.some((c) => c.method === 'bots.groups.stop' && c.params?.groupId === 'grp-1'));

  // 6. Disposing unregisters workspace context menu and global bridges cleanly.
  await act(async () => {
    for (const dispose of disposers.splice(0).reverse()) dispose?.();
  });
  assert.equal(host.contextMenuDisposed, host.contextMenuRegistrations.length);
  assert.equal(dom.window.__dshWhaleHandToBot, undefined);
});

domTest('Task Deck standing actions & Settings Look Around: runNow/toggle/create busy states and semantic error toasts', async (t, createDom) => {
  const dom = createDom('<!doctype html><html><head></head><body><div id="mount"></div></body></html>', {
    url: 'http://localhost:3123/',
    pretendToBeVisual: true,
  });

  const eventSources = [];
  const rpcCalls = [];
  const FakeEventSource = createFakeEventSourceClass(eventSources);
  const fixtures = defaultBotFixtures();
  fixtures.bots.push({
    id: 'bot-beta',
    name: '海豚二号',
    purpose: '测试队友',
    avatar: 'mascot:W2',
    avatarColor: '#10b981',
    paused: false,
    dotState: 'idle',
    homeSessionId: 'sess-beta-home',
    chatSessionId: 'sess-beta-home',
    homePath: 'C:/Users/demo/.whaleisle/bots/bot-beta',
    needsYouCount: 0,
  });

  const createDeferred = () => {
    let resolve;
    const promise = new Promise((r) => { resolve = r; });
    return { promise, resolve };
  };

  let standingCards = [
    {
      id: 'auto-1',
      botId: 'bot-whale',
      kind: 'schedule',
      title: '每日晨报',
      promptPreview: '汇总昨日进度',
      cadenceLabel: '每小时',
      enabled: true,
      status: 'active',
      canRunNow: true,
      canToggle: true,
      canDelete: true,
      runningNow: false,
    },
  ];

  let nextStandingRunDeferred = null;
  let standingRunError = null;
  let lookNowOutcome = { ok: true, started: true, background: true, runId: 'look-1', botId: 'bot-whale' };

  const fetchImpl = makeRpcFetch(async (method, params) => {
    if (method === 'bots.list') return fixtures;
    if (method === 'bots.chat.open') return { sessionId: params.botId === 'bot-beta' ? 'sess-beta-home' : 'sess-whale-home' };
    if (method === 'bots.chatTree') return fixtures.chatsByBot[params.botId] ?? { chats: [] };
    if (method === 'bots.taskDeck.standing.list') {
      return { items: params.botId === 'bot-whale' ? standingCards.map((c) => ({ ...c })) : [] };
    }
    if (method === 'bots.taskDeck.standing.toggle') {
      standingCards = standingCards.map((c) => (c.id === params.cardId ? { ...c, enabled: Boolean(params.enabled), status: params.enabled ? 'active' : 'paused' } : c));
      return { ok: true };
    }
    if (method === 'bots.taskDeck.standing.runNow') {
      if (nextStandingRunDeferred) {
        const d = nextStandingRunDeferred;
        nextStandingRunDeferred = null;
        await d.promise;
      }
      if (standingRunError) {
        throw new Error(standingRunError);
      }
      return { ok: true, started: true };
    }
    if (method === 'bots.taskDeck.standing.detail') {
      return {
        card: standingCards.find((c) => c.id === params.cardId) ?? standingCards[0],
        prompt: '汇总昨日进度',
        history: [],
      };
    }
    if (method === 'bots.lookAround.lookNow') {
      return lookNowOutcome;
    }
    return { ok: true, items: [], chats: [], files: [], requests: [], automations: [], suggestions: [] };
  }, rpcCalls);

  const globalValues = {
    window: dom.window,
    document: dom.window.document,
    navigator: dom.window.navigator,
    localStorage: dom.window.localStorage,
    sessionStorage: dom.window.sessionStorage,
    Event: dom.window.Event,
    CustomEvent: dom.window.CustomEvent,
    EventSource: FakeEventSource,
    fetch: fetchImpl,
  };
  const savedGlobals = Object.fromEntries(
    Object.keys(globalValues).map((k) => [k, Object.getOwnPropertyDescriptor(globalThis, k)]),
  );
  for (const [k, v] of Object.entries(globalValues)) {
    Object.defineProperty(globalThis, k, { configurable: true, writable: true, value: v });
  }

  let spec = null;
  dom.window.__ModuleLoader__ = { load: (entry) => { spec = entry; } };
  dom.window.EventSource = FakeEventSource;
  dom.window.fetch = fetchImpl;

  vm.runInNewContext(
    fs.readFileSync(CLIENT_FILE, 'utf8'),
    {
      window: dom.window,
      document: dom.window.document,
      localStorage: dom.window.localStorage,
      sessionStorage: dom.window.sessionStorage,
      Event: dom.window.Event,
      CustomEvent: dom.window.CustomEvent,
      EventSource: FakeEventSource,
      fetch: fetchImpl,
      setTimeout: dom.window.setTimeout.bind(dom.window),
      clearTimeout: dom.window.clearTimeout.bind(dom.window),
      setInterval: dom.window.setInterval.bind(dom.window),
      clearInterval: dom.window.clearInterval.bind(dom.window),
      queueMicrotask,
      AbortController,
      URL,
      URLSearchParams,
      console,
    },
    { filename: CLIENT_FILE },
  );

  const pluginExports = spec.factory((id) => {
    if (id === 'react') return React;
    if (id === 'react/jsx-runtime') return ReactJsxRuntime;
    if (id === 'react-dom') return ReactDOM;
    if (id === 'react-dom/client') return { createRoot };
    return {};
  });

  const disposers = [];
  const host = makeHarnessCtx({ disposers });
  pluginExports.apply(host.ctx);

  const root = createRoot(dom.window.document.querySelector('#mount'));
  t.after(async () => {
    await act(async () => root.unmount());
    for (const dispose of disposers.splice(0).reverse()) {
      dispose?.();
    }
    for (const es of eventSources) {
      if (!es.closed) es.close();
    }
    dom.window.close();
    for (const [k, desc] of Object.entries(savedGlobals)) {
      if (desc) Object.defineProperty(globalThis, k, desc);
      else delete globalThis[k];
    }
  });

  const flush = async () => {
    for (let i = 0; i < 6; i += 1) {
      await act(async () => { await new Promise((resolve) => setImmediate(resolve)); });
    }
  };
  const getToasts = () => [...dom.window.document.querySelectorAll('.dsh-bots-toast')].map((el) => ({
    tone: el.getAttribute('data-tone'),
    text: el.textContent || '',
  }));
  const findButtonByText = (container, re) => [...container.querySelectorAll('button')]
    .find((btn) => re.test(btn.textContent || ''));

  await flush();

  const slotComp = (predicate) => host.registrations.find((r) => predicate(r.decl))?.component;
  const UtilitiesComp = slotComp((d) => d.name === 'conversation.session.header.utilities');
  const FrameComp = slotComp((d) => d.name === 'conversation.hero.frame');
  const SettingsPageComp = slotComp((d) => d.name === 'main' && d.key === 'dsh-bots:settings');
  const OverlayComp = slotComp((d) => d.name === 'shell.overlay' && d.id === 'dsh-bots.modals');

  await act(async () => {
    root.render(h('div', null,
      h('header', { id: 'header-host' }, h(UtilitiesComp, { sessionId: 'sess-whale-home' })),
      h('section', { id: 'frame-host' }, h(FrameComp, { sessionId: 'sess-whale-home' }, h('div', null, 'chat'))),
      h(OverlayComp, {}),
    ));
  });
  await flush();

  // Open Floating Right Task Deck -> renders standing card "每日晨报".
  const deckToggle = dom.window.document.querySelector('#header-host [data-bot-task-deck-toggle="true"]');
  assert.ok(deckToggle);
  await act(async () => { deckToggle.click(); });
  await flush();

  const standingCard = dom.window.document.querySelector('[data-standing-id="auto-1"]');
  assert.ok(standingCard, 'standing card must render inside Task Deck');
  assert.match(standingCard.textContent || '', /每日晨报/);

  // 1. Standing Run Now disables while in flight, invokes bots.taskDeck.standing.runNow, and surfaces error toast on failure.
  const runDeferred = createDeferred();
  nextStandingRunDeferred = runDeferred;
  const runBtn = standingCard.querySelector('button[title="立即运行"], button[title="Run now"]');
  assert.ok(runBtn, 'standing card must expose Run now button');
  await act(async () => { runBtn.click(); });
  assert.equal(runBtn.disabled, true, 'Run now button must disable while in flight');
  runDeferred.resolve();
  await flush();
  assert.ok(rpcCalls.some((c) => c.method === 'bots.taskDeck.standing.runNow' && c.params?.cardId === 'auto-1'));

  standingRunError = '执行队列已满';
  await act(async () => { runBtn.click(); });
  await flush();
  assert.ok(getToasts().some((toast) => toast.tone === 'error' && /执行队列已满/.test(toast.text)));
  standingRunError = null;

  // 2. Standing toggle switch calls bots.taskDeck.standing.toggle.
  const toggleSwitch = standingCard.querySelector('[role="switch"]');
  assert.ok(toggleSwitch, 'standing card must render enable/pause Switch');
  await act(async () => { toggleSwitch.click(); });
  await flush();
  assert.ok(rpcCalls.some((c) => c.method === 'bots.taskDeck.standing.toggle' && c.params?.cardId === 'auto-1' && c.params?.enabled === false));

  // 3. Full-page Settings Look Around subpage ("立即巡视"): sends background:true and surfaces skipped/budget_exceeded toast.
  await act(async () => {
    root.render(h('div', null,
      h('section', { id: 'settings-host' }, h(SettingsPageComp, {})),
      h(OverlayComp, {}),
    ));
  });
  await flush();
  const settingsHost = dom.window.document.querySelector('#settings-host');
  let lookNavBtn = findButtonByText(settingsHost, /巡视|Look around/);
  if (!lookNavBtn) {
    const advToggle = settingsHost.querySelector('[data-dsh-bots-advanced-settings-toggle]');
    if (advToggle && advToggle.getAttribute('aria-expanded') !== 'true') {
      await act(async () => { advToggle.click(); });
      await flush();
      lookNavBtn = findButtonByText(settingsHost, /巡视|Look around/);
    }
  }
  assert.ok(lookNavBtn, 'settings home must expose Look around subpage row');
  await act(async () => { lookNavBtn.click(); });
  await flush();
  const settingsLookBtn = findButtonByText(settingsHost, /立即巡视|Look now/);
  assert.ok(settingsLookBtn, 'Look around subpage must render Look now button');
  const prevLookCount = rpcCalls.filter((c) => c.method === 'bots.lookAround.lookNow').length;
  lookNowOutcome = { ok: false, skipped: true, reason: 'budget_exceeded', botId: 'bot-whale' };
  await act(async () => { settingsLookBtn.click(); });
  await flush();
  const lookCallsAfter = rpcCalls.filter((c) => c.method === 'bots.lookAround.lookNow');
  assert.equal(lookCallsAfter.length, prevLookCount + 1);
  assert.equal(lookCallsAfter.at(-1).params.background, true);
  assert.ok(getToasts().some((toast) => toast.tone === 'error' && /巡视跳过：已达到每日预算上限/.test(toast.text)));
});

domTest('sidebar active highlight clears when switching to ordinary session, blank new session, or non-bot global panel', async (t, createDom) => {
  const dom = createDom('<!doctype html><html><head></head><body><main></main></body></html>', {
    url: 'http://localhost:3124/',
    pretendToBeVisual: true,
  });

  const savedGlobals = {
    window: Object.getOwnPropertyDescriptor(globalThis, 'window'),
    document: Object.getOwnPropertyDescriptor(globalThis, 'document'),
    HTMLElement: Object.getOwnPropertyDescriptor(globalThis, 'HTMLElement'),
    Node: Object.getOwnPropertyDescriptor(globalThis, 'Node'),
    CustomEvent: Object.getOwnPropertyDescriptor(globalThis, 'CustomEvent'),
    Event: Object.getOwnPropertyDescriptor(globalThis, 'Event'),
  };
  Object.assign(globalThis, {
    window: dom.window,
    document: dom.window.document,
    HTMLElement: dom.window.HTMLElement,
    Node: dom.window.Node,
    CustomEvent: dom.window.CustomEvent,
    Event: dom.window.Event,
  });

  const eventSources = [];
  const rpcCalls = [];
  const FakeEventSource = createFakeEventSourceClass(eventSources);
  const fixtures = defaultBotFixtures();
  const fetchImpl = makeRpcFetch((method) => {
    if (method === 'bots.list') return fixtures;
    if (method === 'bots.items.owner.list') return { items: [], counts: { planned: 0, working: 0, needs_you: 0, done: 0, canceled: 0 }, total: 0 };
    return { ok: true };
  }, rpcCalls);

  let loadedSpec = null;
  dom.window.__ModuleLoader__ = { load(entry) { loadedSpec = entry; } };
  dom.window.EventSource = FakeEventSource;
  dom.window.fetch = fetchImpl;

  vm.runInNewContext(
    fs.readFileSync(CLIENT_FILE, 'utf8'),
    {
      window: dom.window,
      document: dom.window.document,
      localStorage: dom.window.localStorage,
      EventSource: FakeEventSource,
      fetch: fetchImpl,
      setTimeout,
      clearTimeout,
      setInterval,
      clearInterval,
      AbortController,
      URL,
      URLSearchParams,
      Event: dom.window.Event,
      CustomEvent: dom.window.CustomEvent,
      HTMLTextAreaElement: dom.window.HTMLTextAreaElement,
      HTMLInputElement: dom.window.HTMLInputElement,
      console,
    },
    { filename: CLIENT_FILE },
  );

  const pluginExports = loadedSpec.factory((id) => {
    if (id === 'react') return React;
    if (id === 'react/jsx-runtime') return ReactJsxRuntime;
    if (id === 'react-dom') return ReactDOM;
    if (id === 'react-dom/client') return { createRoot };
    return {};
  });

  let sessionsState = { byId: { 'sess-whale-home': { id: 'sess-whale-home', retainedBy: { mainView: 1 } } } };
  const sessionListeners = new Set();
  let panelState = { activePanelId: null };
  const panelListeners = new Set();
  const disposers = [];
  const declared = new Set(ALL_SLOT_SPECS);
  const registrations = [];
  const ctx = {
    locale: { register: () => () => {}, getLocale: () => ({ active: 'zh-CN' }), subscribe: () => () => {} },
    layout: {
      selectPanel: (id) => {
        panelState = { activePanelId: id };
        for (const l of panelListeners) l();
      },
      panelInfo: {
        getSnapshot: () => panelState,
        subscribe: (l) => {
          panelListeners.add(l);
          return () => panelListeners.delete(l);
        },
      },
    },
    settingsNavigation: { open: () => {}, close: () => {} },
    sessions: {
      list: {
        getSnapshot: () => sessionsState,
        subscribe: (l) => {
          sessionListeners.add(l);
          return () => sessionListeners.delete(l);
        },
      },
    },
    uiWorkspace: {
      openSession: async (id) => {
        sessionsState = { byId: { [id]: { id, retainedBy: { mainView: 1 } } } };
        for (const l of sessionListeners) l();
      },
    },
    slots: {
      spec: (n) => (declared.has(n) ? {} : undefined),
      subscribe: () => () => {},
      inject: (_n, fn) => fn(),
      register: (decl, component) => {
        registrations.push({ decl, component });
        return () => {};
      },
    },
    inject: (_d, cb) => {
      cb(ctx);
      return () => {};
    },
    effect: (fn) => {
      const d = fn();
      if (typeof d === 'function') disposers.push(d);
      return () => d?.();
    },
  };

  pluginExports.apply(ctx);
  const SidebarComp = registrations.find((r) => r.decl.name === 'sidebar.sections.before')?.component;
  const root = createRoot(dom.window.document.querySelector('main'));
  t.after(async () => {
    await act(async () => root.unmount());
    for (const d of disposers.splice(0).reverse()) d?.();
    for (const es of eventSources) if (!es.closed) es.close();
    dom.window.close();
    for (const [k, desc] of Object.entries(savedGlobals)) {
      if (desc) Object.defineProperty(globalThis, k, desc);
      else delete globalThis[k];
    }
  });

  const flush = async () => {
    for (let i = 0; i < 6; i += 1) {
      await act(async () => { await new Promise((resolve) => setImmediate(resolve)); });
    }
  };

  await act(async () => { root.render(h(SidebarComp, { wide: true })); });
  await flush();

  const whaleCard = () => [...dom.window.document.querySelectorAll('.dsh-bots-card-wrap')]
    .find((el) => el.querySelector('.dsh-bots-card-name')?.textContent === '鲸鱼娘')
    ?.querySelector('.dsh-bots-card');

  assert.equal(whaleCard().getAttribute('data-active'), 'true', 'bot active when mainView holds bot home session');

  // Switch to an ordinary workspace session: active highlight must clear immediately.
  await act(async () => {
    sessionsState = { byId: { 'workspace-sess-1': { id: 'workspace-sess-1', retainedBy: { mainView: 1 } } } };
    for (const l of sessionListeners) l();
  });
  await flush();
  assert.equal(whaleCard().getAttribute('data-active'), 'false', 'ordinary workspace session clears bot active highlight');
  assert.equal(whaleCard().getAttribute('data-has-active-child'), 'false');

  // Switch to bot worker session: parent card keeps data-has-active-child="true".
  await act(async () => {
    sessionsState = { byId: { 'sess-w-side-1': { id: 'sess-w-side-1', retainedBy: { mainView: 1 } } } };
    for (const l of sessionListeners) l();
  });
  await flush();
  assert.equal(whaleCard().getAttribute('data-has-active-child'), 'true');

  // Switch to blank / no main session (new session): active highlights must clear.
  await act(async () => {
    sessionsState = { byId: {} };
    for (const l of sessionListeners) l();
  });
  await flush();
  assert.equal(whaleCard().getAttribute('data-active'), 'false');
  assert.equal(whaleCard().getAttribute('data-has-active-child'), 'false');

  // Select bot again, then open non-bot global panel: active highlight clears.
  await act(async () => {
    sessionsState = { byId: { 'sess-whale-home': { id: 'sess-whale-home', retainedBy: { mainView: 1 } } } };
    for (const l of sessionListeners) l();
  });
  await flush();
  assert.equal(whaleCard().getAttribute('data-active'), 'true');

  await act(async () => { ctx.layout.selectPanel('skills'); });
  await flush();
  assert.equal(whaleCard().getAttribute('data-active'), 'false', 'non-bot panel clears bot active highlight');
});

domTest('BotSidebarCard clears failed dot and upNext pill on active-card click, pill click, context menu mark-read, and external session switch', async (t, createDom) => {
  const dom = createDom('<!doctype html><html><head></head><body><main></main></body></html>', {
    url: 'http://localhost:3125/',
    pretendToBeVisual: true,
  });
  if (!dom.window.PointerEvent) {
    dom.window.PointerEvent = dom.window.MouseEvent;
  }

  const globalValues = {
    window: dom.window,
    document: dom.window.document,
    navigator: dom.window.navigator,
    localStorage: dom.window.localStorage,
    HTMLElement: dom.window.HTMLElement,
    Node: dom.window.Node,
    CustomEvent: dom.window.CustomEvent,
    Event: dom.window.Event,
  };
  const savedGlobals = Object.fromEntries(
    Object.keys(globalValues).map((k) => [k, Object.getOwnPropertyDescriptor(globalThis, k)]),
  );
  for (const [k, v] of Object.entries(globalValues)) {
    Object.defineProperty(globalThis, k, { configurable: true, writable: true, value: v });
  }

  const eventSources = [];
  const rpcCalls = [];
  const FakeEventSource = createFakeEventSourceClass(eventSources);
  const fixtures = {
    botsEnabled: true,
    skipNewHomeChatConfirm: false,
    hideBotCreatedWorkspaces: true,
    sidebarProjectsFirst: false,
    petBotId: 'bot-whale',
    bots: [
      {
        id: 'bot-whale',
        name: 'Claude Duts',
        purpose: '个人主大肥鱼队友',
        avatar: 'mascot:W1',
        avatarColor: '#3b82f6',
        paused: false,
        unread: false,
        dotState: 'failed',
        upNextCount: 2,
        needsYouCount: 0,
        homeSessionId: 'sess-whale-home',
        chatSessionId: 'sess-whale-home',
        homePath: 'C:/Users/demo/.whaleisle/bots/bot-whale',
      },
      {
        id: 'bot-beta',
        name: '巡检二号',
        purpose: '构建监控',
        avatar: 'mascot:W2',
        avatarColor: '#10b981',
        paused: false,
        unread: false,
        dotState: 'failed',
        upNextCount: 3,
        needsYouCount: 0,
        homeSessionId: 'sess-beta-home',
        chatSessionId: 'sess-beta-home',
        homePath: 'C:/Users/demo/.whaleisle/bots/bot-beta',
      },
      {
        id: 'bot-gamma',
        name: '观察三号',
        purpose: '日志分析',
        avatar: 'mascot:W3',
        avatarColor: '#8b5cf6',
        paused: false,
        unread: false,
        dotState: 'failed',
        upNextCount: 2,
        needsYouCount: 0,
        homeSessionId: 'sess-gamma-home',
        chatSessionId: 'sess-gamma-home',
        homePath: 'C:/Users/demo/.whaleisle/bots/bot-gamma',
      },
      {
        id: 'bot-delta',
        name: '外部切入四号',
        purpose: '会话联动',
        avatar: 'mascot:W4',
        avatarColor: '#f59e0b',
        paused: false,
        unread: false,
        dotState: 'failed',
        upNextCount: 1,
        needsYouCount: 0,
        homeSessionId: 'sess-delta-home',
        chatSessionId: 'sess-delta-home',
        homePath: 'C:/Users/demo/.whaleisle/bots/bot-delta',
      },
      {
        id: 'bot-null-sid',
        name: '迁移空会话五号',
        purpose: '首次打开分配会话',
        avatar: 'mascot:W1',
        avatarColor: '#06b6d4',
        paused: false,
        unread: false,
        dotState: 'failed',
        upNextCount: 1,
        needsYouCount: 0,
        homeSessionId: null,
        chatSessionId: null,
        homePath: 'C:/Users/demo/.whaleisle/bots/bot-null-sid',
      },
      {
        id: 'bot-pill-cancel',
        name: '胶囊切走六号',
        purpose: '在途取消右栏',
        avatar: 'mascot:W2',
        avatarColor: '#ec4899',
        paused: false,
        unread: false,
        dotState: 'idle',
        upNextCount: 2,
        needsYouCount: 0,
        homeSessionId: 'sess-claude-pill-home',
        chatSessionId: 'sess-claude-pill-home',
        homePath: 'C:/Users/demo/.whaleisle/bots/bot-pill-cancel',
      },
    ],
    groups: [],
    chatsByBot: {
      'bot-whale': {
        botId: 'bot-whale',
        chats: [{ chatId: 'sess-whale-home', sessionId: 'sess-whale-home', origin: 'home', title: 'Home Chat', dotState: 'failed', unread: false }],
      },
      'bot-gamma': {
        botId: 'bot-gamma',
        chats: [
          { chatId: 'sess-gamma-home', sessionId: 'sess-gamma-home', origin: 'home', title: 'Home Chat', dotState: 'idle', unread: false },
          { chatId: 'sess-gamma-side', sessionId: 'sess-gamma-side', origin: 'side', title: 'Side Chat', dotState: 'failed', unread: true },
        ],
      },
    },
    needsYou: {},
    needsYouAt: Date.now(),
  };

  const sessionMap = {
    'bot-whale': 'sess-whale-home',
    'bot-beta': 'sess-beta-home',
    'bot-gamma': 'sess-gamma-home',
    'bot-delta': 'sess-delta-home',
    'bot-null-sid': 'sess-migrated-home',
    'bot-pill-cancel': 'sess-claude-pill-home',
  };
  let gammaSideUnread = true;
  let gammaUpNextCount = 2;
  let pillCancelChatOpenGate = null;

  const fetchImpl = makeRpcFetch(async (method, params) => {
    if (method === 'bots.list') {
      return {
        ...fixtures,
        bots: fixtures.bots.map((b) => (b.id === 'bot-gamma'
          ? { ...b, unread: gammaSideUnread, dotState: gammaSideUnread ? 'failed' : 'idle', upNextCount: gammaUpNextCount }
          : b)),
      };
    }
    if (method === 'bots.chat.open') {
      if (params.botId === 'bot-pill-cancel' && pillCancelChatOpenGate) {
        await pillCancelChatOpenGate;
      }
      await new Promise((resolve) => setImmediate(resolve));
      return { sessionId: sessionMap[params.botId] ?? 'sess-whale-home' };
    }
    if (method === 'bots.chats.seen' && params.botId === 'bot-gamma' && !params.sessionId) {
      gammaSideUnread = false;
    }
    if (method === 'bots.upNext.seen' && params.botId === 'bot-gamma') {
      gammaUpNextCount = 0;
    }
    return { ok: true };
  }, rpcCalls);

  dom.window.IS_REACT_ACT_ENVIRONMENT = true;
  let loadedSpec = null;
  dom.window.__ModuleLoader__ = { load(entry) { loadedSpec = entry; } };
  dom.window.EventSource = FakeEventSource;
  dom.window.fetch = fetchImpl;
  globalThis.EventSource = FakeEventSource;
  globalThis.fetch = fetchImpl;

  vm.runInNewContext(
    fs.readFileSync(CLIENT_FILE, 'utf8'),
    {
      window: dom.window,
      document: dom.window.document,
      localStorage: dom.window.localStorage,
      EventSource: FakeEventSource,
      fetch: fetchImpl,
      setTimeout: dom.window.setTimeout.bind(dom.window),
      clearTimeout: dom.window.clearTimeout.bind(dom.window),
      setInterval: dom.window.setInterval.bind(dom.window),
      clearInterval: dom.window.clearInterval.bind(dom.window),
      AbortController,
      URL,
      URLSearchParams,
      Event: dom.window.Event,
      CustomEvent: dom.window.CustomEvent,
      HTMLTextAreaElement: dom.window.HTMLTextAreaElement,
      HTMLInputElement: dom.window.HTMLInputElement,
      console,
    },
    { filename: CLIENT_FILE },
  );

  const pluginExports = loadedSpec.factory((id) => {
    if (id === 'react') return React;
    if (id === 'react/jsx-runtime') return ReactJsxRuntime;
    if (id === 'react-dom') return ReactDOM;
    if (id === 'react-dom/client') return { createRoot };
    return {};
  });

  let sessionsState = { byId: { 'sess-whale-home': { id: 'sess-whale-home', retainedBy: { mainView: 1 } } } };
  const sessionListeners = new Set();
  const openTabInCalls = [];
  const openSessionCalls = [];
  const disposers = [];
  const declared = new Set(ALL_SLOT_SPECS);
  const registrations = [];
  const sidebarRight = {
    openTab: () => {},
    openTabIn: (sid, kind, opts) => {
      openTabInCalls.push({ sid, kind, opts });
      return true;
    },
  };
  const sidebarRightTabs = { register: () => () => {} };
  const services = { sidebarRight, sidebarRightTabs };

  const ctx = {
    locale: { register: () => () => {}, getLocale: () => ({ active: 'zh-CN' }), subscribe: () => () => {} },
    layout: { selectPanel: () => {}, panelInfo: { getSnapshot: () => ({ activePanelId: null }), subscribe: () => () => {} } },
    settingsNavigation: { open: () => {}, close: () => {} },
    sessions: {
      list: {
        getSnapshot: () => sessionsState,
        subscribe: (l) => {
          sessionListeners.add(l);
          return () => sessionListeners.delete(l);
        },
      },
    },
    uiWorkspace: {
      openSession: async (id) => {
        openSessionCalls.push(id);
        await new Promise((resolve) => setImmediate(resolve));
        sessionsState = { byId: { [id]: { id, retainedBy: { mainView: 1 } } } };
        for (const l of sessionListeners) l();
      },
    },
    sidebarRight,
    sidebarRightTabs,
    get: (key) => services[key],
    slots: {
      spec: (n) => (declared.has(n) ? {} : undefined),
      subscribe: () => () => {},
      inject: (_n, fn) => fn(),
      register: (decl, component) => {
        registrations.push({ decl, component });
        return () => {};
      },
    },
    inject: (_d, cb) => {
      cb(ctx);
      return () => {};
    },
    effect: (fn) => {
      const d = fn();
      if (typeof d === 'function') disposers.push(d);
      return () => d?.();
    },
  };

  pluginExports.apply(ctx);
  const SidebarComp = registrations.find((r) => r.decl.name === 'sidebar.sections.before')?.component;
  const root = createRoot(dom.window.document.querySelector('main'));
  t.after(async () => {
    await act(async () => root.unmount());
    for (const d of disposers.splice(0).reverse()) d?.();
    for (const es of eventSources) if (!es.closed) es.close();
    dom.window.close();
    for (const [k, desc] of Object.entries(savedGlobals)) {
      if (desc) Object.defineProperty(globalThis, k, desc);
      else delete globalThis[k];
    }
  });

  const flush = async () => {
    for (let i = 0; i < 6; i += 1) {
      await act(async () => { await new Promise((resolve) => setImmediate(resolve)); });
    }
  };
  const cardByName = (name) => [...dom.window.document.querySelectorAll('.dsh-bots-card-wrap')]
    .find((el) => el.querySelector('.dsh-bots-card-name')?.textContent === name)
    ?.querySelector('.dsh-bots-card');

  await act(async () => { root.render(h(SidebarComp, { wide: true })); });
  await flush();

  const whaleCard = cardByName('Claude Duts');
  assert.ok(whaleCard, 'active whale card must render');
  assert.equal(whaleCard.getAttribute('data-active'), 'true', 'initial mount marks matching mainView bot active');
  assert.equal(
    whaleCard.querySelector('.dsh-bots-avatar-dot')?.getAttribute('data-state'),
    'failed',
    'initial mount must not auto-clear failed red dot',
  );
  assert.equal(
    whaleCard.querySelector('.dsh-bots-upnext-pill')?.textContent,
    '2',
    'initial mount must not auto-clear upNext pill',
  );
  assert.equal(
    rpcCalls.some((c) => c.method === 'bots.chats.seen' || c.method === 'bots.upNext.seen'),
    false,
    'initial mount must not emit seen RPCs',
  );

  await act(async () => { whaleCard.click(); });
  await flush();
  assert.equal(
    whaleCard.querySelector('.dsh-bots-avatar-dot')?.getAttribute('data-state') ?? null,
    null,
    'clicking active card must optimistically clear failed red dot',
  );
  assert.equal(
    whaleCard.querySelector('.dsh-bots-upnext-pill')?.textContent ?? null,
    null,
    'clicking active card must optimistically clear upNext pill',
  );
  assert.ok(
    rpcCalls.some((c) => c.method === 'bots.chats.seen' && c.params?.botId === 'bot-whale' && c.params?.sessionId === 'sess-whale-home'),
    'clicking active card must emit bots.chats.seen',
  );
  assert.ok(
    rpcCalls.some((c) => c.method === 'bots.upNext.seen' && c.params?.botId === 'bot-whale'),
    'clicking active card with upNextCount > 0 must emit bots.upNext.seen',
  );

  const betaCard = cardByName('巡检二号');
  const betaPill = betaCard?.querySelector('.dsh-bots-upnext-pill');
  assert.equal(betaPill?.textContent, '3', 'beta card must render upNext pill before click');
  const taskDeckToggleEvents = [];
  const onTaskDeckToggle = (ev) => taskDeckToggleEvents.push(ev.detail);
  dom.window.addEventListener('dsh:toggle-bot-task-deck', onTaskDeckToggle);
  openTabInCalls.length = 0;
  await act(async () => { betaPill.click(); });
  await flush();
  assert.equal(betaCard.querySelector('.dsh-bots-upnext-pill')?.textContent ?? null, null, 'clicking upNext pill must clear pill');
  assert.ok(
    rpcCalls.some((c) => c.method === 'bots.upNext.seen' && c.params?.botId === 'bot-beta'),
    'clicking upNext pill must emit bots.upNext.seen for target bot',
  );
  assert.ok(openSessionCalls.includes('sess-beta-home'), 'clicking upNext pill must open target bot home session');
  assert.ok(
    taskDeckToggleEvents.some((d) => d?.open === true && d?.botId === 'bot-beta'),
    'clicking upNext pill must open target bot Floating Task Deck',
  );
  assert.equal(openTabInCalls.length, 0, 'clicking upNext pill must not open fixed rightbar tab');

  const gammaCard = cardByName('观察三号');
  assert.equal(gammaCard?.querySelector('.dsh-bots-avatar-dot')?.getAttribute('data-state'), 'failed');
  assert.equal(gammaCard?.querySelector('.dsh-bots-upnext-pill')?.textContent, '2');
  await act(async () => {
    gammaCard.dispatchEvent(new dom.window.MouseEvent('contextmenu', {
      bubbles: true, cancelable: true, button: 2, clientX: 180, clientY: 160,
    }));
  });
  await flush();
  const popover = dom.window.document.querySelector('.dsh-bots-popover');
  assert.ok(popover, 'right-clicking card must open context menu');
  const markReadBtn = [...popover.querySelectorAll('.dsh-bots-menu-item')]
    .find((btn) => /标记?为已读|Mark Read/.test(btn.textContent || ''));
  assert.ok(markReadBtn, 'unread=false card with failed dot or upNextCount > 0 must show Mark Read');
  await act(async () => { markReadBtn.click(); });
  await flush();
  assert.equal(gammaCard.querySelector('.dsh-bots-avatar-dot')?.getAttribute('data-state') ?? null, null, 'context menu Mark Read must clear failed dot');
  assert.equal(gammaCard.querySelector('.dsh-bots-upnext-pill')?.textContent ?? null, null, 'context menu Mark Read must clear upNext pill');
  assert.ok(
    rpcCalls.some((c) => c.method === 'bots.chats.seen' && c.params?.botId === 'bot-gamma' && c.params?.sessionId === undefined),
    'context menu Mark Read must emit whole-bot bots.chats.seen without sessionId so side chats are marked seen',
  );
  assert.ok(
    rpcCalls.some((c) => c.method === 'bots.upNext.seen' && c.params?.botId === 'bot-gamma'),
    'context menu Mark Read must emit bots.upNext.seen when upNextCount > 0',
  );

  await act(async () => {
    eventSources.at(-1)?.emit('bots:changed', { data: JSON.stringify({ botIds: ['bot-gamma'], kinds: ['chats', 'status'] }) });
    await new Promise((resolve) => setTimeout(resolve, 60));
  });
  await flush();
  assert.equal(
    gammaCard.querySelector('.dsh-bots-avatar-dot')?.getAttribute('data-state') ?? null,
    null,
    'side-chat error/unread dot must stay cleared after server bots.list refresh',
  );

  await act(async () => {
    gammaCard.dispatchEvent(new dom.window.MouseEvent('contextmenu', {
      bubbles: true, cancelable: true, button: 2, clientX: 180, clientY: 160,
    }));
  });
  await flush();
  const popoverAfter = dom.window.document.querySelector('.dsh-bots-popover');
  const markUnreadBtn = [...(popoverAfter?.querySelectorAll('.dsh-bots-menu-item') ?? [])]
    .find((btn) => /标记?为未读|Mark Unread/.test(btn.textContent || ''));
  assert.ok(markUnreadBtn, 'once failed dot and upNext pill are cleared, context menu switches back to Mark Unread');
  await act(async () => { markUnreadBtn.click(); });
  await flush();
  assert.ok(
    rpcCalls.some((c) => c.method === 'bots.chats.unseen' && c.params?.botId === 'bot-gamma' && c.params?.sessionId === 'sess-gamma-home'),
    'context menu Mark Unread still targets home sessionId',
  );

  const deltaCard = cardByName('外部切入四号');
  assert.equal(deltaCard?.querySelector('.dsh-bots-avatar-dot')?.getAttribute('data-state'), 'failed');
  assert.equal(deltaCard?.querySelector('.dsh-bots-upnext-pill')?.textContent, '1');
  await act(async () => {
    sessionsState = { byId: { 'sess-delta-home': { id: 'sess-delta-home', retainedBy: { mainView: 1 } } } };
    for (const l of sessionListeners) l();
  });
  await flush();
  assert.equal(deltaCard.querySelector('.dsh-bots-avatar-dot')?.getAttribute('data-state') ?? null, null, 'external session switch into bot home must clear failed dot');
  assert.equal(deltaCard.querySelector('.dsh-bots-upnext-pill')?.textContent ?? null, null, 'external session switch into bot home must clear upNext pill');
  assert.ok(
    rpcCalls.some((c) => c.method === 'bots.chats.seen' && c.params?.botId === 'bot-delta' && c.params?.sessionId === 'sess-delta-home'),
    'external session switch must emit bots.chats.seen',
  );
  assert.ok(
    rpcCalls.some((c) => c.method === 'bots.upNext.seen' && c.params?.botId === 'bot-delta'),
    'external session switch into bot home must emit bots.upNext.seen',
  );

  await act(async () => {
    sessionsState = { byId: { 'sess-plain-workspace-init': { id: 'sess-plain-workspace-init', retainedBy: { mainView: 1 } } } };
    for (const l of sessionListeners) l();
  });
  await flush();
  openSessionCalls.length = 0;
  const nullSidCard = cardByName('迁移空会话五号');
  assert.equal(nullSidCard?.querySelector('.dsh-bots-upnext-pill')?.textContent, '1');
  await act(async () => { nullSidCard.click(); });
  await flush();
  assert.deepEqual(openSessionCalls, ['sess-migrated-home'], 'clicking null-chatSessionId bot with upNextCount > 0 must open newly resolved session');
  assert.equal(nullSidCard.getAttribute('data-active'), 'true', 'null-chatSessionId bot card must remain active after opening session');
  assert.equal(nullSidCard.querySelector('.dsh-bots-avatar-dot')?.getAttribute('data-state') ?? null, null);
  assert.equal(nullSidCard.querySelector('.dsh-bots-upnext-pill')?.textContent ?? null, null);

  await act(async () => {
    sessionsState = { byId: { 'sess-plain-workspace-1': { id: 'sess-plain-workspace-1', retainedBy: { mainView: 1 } } } };
    for (const l of sessionListeners) l();
  });
  await flush();
  assert.equal(nullSidCard.getAttribute('data-active'), 'false', 'switching host away from opened bot clears active highlight');

  let releasePillChatOpen;
  pillCancelChatOpenGate = new Promise((resolve) => { releasePillChatOpen = resolve; });
  openTabInCalls.length = 0;
  taskDeckToggleEvents.length = 0;
  const pillCancelCard = cardByName('胶囊切走六号');
  const cancelPillBtn = pillCancelCard?.querySelector('.dsh-bots-upnext-pill');
  assert.equal(cancelPillBtn?.textContent, '2');
  await act(async () => { cancelPillBtn.click(); });
  await act(async () => {
    sessionsState = { byId: { 'sess-plain-workspace-2': { id: 'sess-plain-workspace-2', retainedBy: { mainView: 1 } } } };
    for (const l of sessionListeners) l();
  });
  await act(async () => { releasePillChatOpen(); });
  await flush();
  dom.window.removeEventListener('dsh:toggle-bot-task-deck', onTaskDeckToggle);
  assert.deepEqual(openTabInCalls, [], 'switching session away before openBotHome settles must not open fixed rightbar');
  assert.deepEqual(taskDeckToggleEvents, [], 'switching session away before openBotHome settles must not open target bot Task Deck');
  assert.equal(pillCancelCard.getAttribute('data-active'), 'false', 'cancelled pill open leaves card inactive');
});

nodeTest('compiled client.js registers bot session fork actions and forks into the bot focus directory as an ordinary conversation', async (t) => {
  const loaded = loadBotsPluginVm(t);
  const registeredActions = new Map();
  let disposedCount = 0;
  const forkCalls = [];
  const selectPanelCalls = [];
  const sessionListeners = new Set();
  let sessionsById = {
    'ord-alpha': { id: 'ord-alpha', cwd: 'C:\\AI\\Alpha', updatedAt: 100, retainedBy: { mainView: 1 } },
    'sess-whale-home': {
      id: 'sess-whale-home',
      cwd: 'C:\\Users\\demo\\.whaleisle\\data\\bots\\bot-whale',
      presentation: { owner: 'dsh-bots:home', title: '鲸鱼娘' },
      retainedBy: { mainView: 0 },
    },
  };
  let sessionEvents = [];
  let workspacesState = {
    items: [
      { workspaceId: 'ws-alpha', path: 'C:\\AI\\Alpha', sessionIds: ['ord-alpha'], createdAt: '2026-01-01T00:00:00Z' },
      { workspaceId: 'ws-beta', path: 'C:\\AI\\Beta', sessionIds: [], createdAt: '2026-01-02T00:00:00Z' },
    ],
    scratchCwd: 'C:\\Users\\demo\\.whaleisle\\_no-cwd',
  };

  const sessions = {
    list: {
      getSnapshot: () => ({ byId: sessionsById }),
      subscribe: (fn) => { sessionListeners.add(fn); return () => sessionListeners.delete(fn); },
    },
    binding: () => ({ eventSource: { getSnapshot: () => ({ entries: sessionEvents }) } }),
    fork: async (opts) => {
      forkCalls.push(opts);
      const childId = `ordinary-fork-${forkCalls.length}`;
      opts.onCreated?.(childId);
      return childId;
    },
  };
  const workspaces = {
    list: { getSnapshot: () => workspacesState, subscribe: () => () => {} },
    create: async ({ path: p }) => ({ workspaceId: `ws-created:${p}`, path: p }),
  };
  const uiWorkspace = {
    openSession: async () => {},
    registerSessionActions: (owner, actions) => {
      registeredActions.set(owner, actions);
      return () => {
        disposedCount += 1;
        registeredActions.delete(owner);
      };
    },
  };
  const layout = {
    selectPanel: (id) => { selectPanelCalls.push(id); },
    panelInfo: { getSnapshot: () => ({ activePanelId: null }), subscribe: () => () => {} },
  };
  const services = { sessions, workspaces, uiWorkspace, layout };
  const effects = [];
  const ctx = {
    ...services,
    slots: { spec: () => false, subscribe: () => () => {}, inject: () => () => {}, register: () => () => {} },
    locale: { register: () => () => {}, getLocale: () => ({ active: 'zh-CN' }), subscribe: () => () => {} },
    settingsNavigation: { open: () => {}, close: () => {} },
    get: (key) => services[key],
    effect: (fn) => {
      const dispose = fn();
      if (typeof dispose === 'function') effects.push(dispose);
      return () => {};
    },
  };

  loaded.exports.apply(ctx);
  await settle();

  for (const owner of ['dsh-bots:home', 'dsh-bots:chat', 'dsh-bots:group-member', 'dsh-bots:work', 'dsh-bots:automation', 'dsh-whale:assistant']) {
    assert.equal(typeof registeredActions.get(owner)?.fork, 'function', `must register fork action for ${owner}`);
  }

  // Switch from ordinary ws-alpha session into bot home chat -> lastFocusedWorkspace is ws-alpha.
  sessionsById = {
    'ord-alpha': { id: 'ord-alpha', cwd: 'C:\\AI\\Alpha', updatedAt: 100, retainedBy: { mainView: 0 } },
    'sess-whale-home': {
      id: 'sess-whale-home',
      cwd: 'C:\\Users\\demo\\.whaleisle\\data\\bots\\bot-whale',
      presentation: { owner: 'dsh-bots:home', title: '鲸鱼娘' },
      retainedBy: { mainView: 1 },
    },
  };
  for (const fn of sessionListeners) fn();

  const homeFork = registeredActions.get('dsh-bots:home').fork;
  const childA = await homeFork('sess-whale-home', { atSeq: 12, increaseTitle: true });
  assert.equal(childA, 'ordinary-fork-1');
  assert.deepEqual({ ...forkCalls[0] }, {
    sessionId: 'sess-whale-home',
    atSeq: 12,
    increaseTitle: true,
    workspaceId: 'ws-alpha',
    agentPreset: null,
  });
  assert.deepEqual(selectPanelCalls, [null]);

  // When bot conversation tool calls touched ws-beta before atSeq, ws-beta takes focus precedence over ws-alpha.
  sessionEvents = [
    { event: { type: 'tool/call', seq: 8, data: { name: 'read', arguments: JSON.stringify({ path: 'C:\\AI\\Beta\\package.json' }) } } },
  ];
  const childB = await homeFork('sess-whale-home', { atSeq: 12, increaseTitle: true });
  assert.equal(childB, 'ordinary-fork-2');
  assert.equal(forkCalls[1].workspaceId, 'ws-beta');
  assert.equal(forkCalls[1].agentPreset, null);

  // When no workspaces exist and no tool paths exist, falls back cleanly to scratchCwd (never bot home).
  sessionEvents = [];
  workspacesState = { items: [], scratchCwd: 'C:\\Users\\demo\\.whaleisle\\_no-cwd' };
  const childC = await homeFork('sess-whale-home', { increaseTitle: true });
  assert.equal(childC, 'ordinary-fork-3');
  assert.equal(forkCalls[2].workspaceId, undefined);
  assert.equal(forkCalls[2].cwd, 'C:\\Users\\demo\\.whaleisle\\_no-cwd');
  assert.equal(forkCalls[2].agentPreset, null);

  for (const dispose of effects.reverse()) dispose();
  assert.equal(disposedCount, 6, 'all 6 bot fork action registrations must clean up on dispose');
});

domTest('BotAvatar webp rendering across templates, GlobalBotsSettings preserves settings modal, and Primitives SettingsSelect value normalization', async (t, createDom) => {
  const dom = createDom('<!doctype html><html><head></head><body><main></main></body></html>', {
    url: 'http://localhost:3126/',
    pretendToBeVisual: true,
  });
  const eventSources = [];
  const rpcCalls = [];
  const FakeEventSource = createFakeEventSourceClass(eventSources);
  const fetchImpl = makeRpcFetch(async (method) => {
    if (method === 'bots.list') return defaultBotFixtures();
    if (method === 'bots.voice.state') return { ok: true, available: false, enabled: false, state: 'unavailable' };
    return { ok: true };
  }, rpcCalls);

  const globalValues = {
    window: dom.window,
    document: dom.window.document,
    navigator: dom.window.navigator,
    localStorage: dom.window.localStorage,
    EventSource: FakeEventSource,
    fetch: fetchImpl,
  };
  const savedGlobals = Object.fromEntries(
    Object.keys(globalValues).map((k) => [k, Object.getOwnPropertyDescriptor(globalThis, k)]),
  );
  for (const [k, v] of Object.entries(globalValues)) {
    Object.defineProperty(globalThis, k, { configurable: true, writable: true, value: v });
  }

  let spec = null;
  dom.window.__ModuleLoader__ = { load: (entry) => { spec = entry; } };
  dom.window.EventSource = FakeEventSource;
  dom.window.fetch = fetchImpl;

  vm.runInNewContext(
    fs.readFileSync(CLIENT_FILE, 'utf8'),
    {
      window: dom.window,
      document: dom.window.document,
      localStorage: dom.window.localStorage,
      EventSource: FakeEventSource,
      fetch: fetchImpl,
      setTimeout: dom.window.setTimeout.bind(dom.window),
      clearTimeout: dom.window.clearTimeout.bind(dom.window),
      setInterval: dom.window.setInterval.bind(dom.window),
      clearInterval: dom.window.clearInterval.bind(dom.window),
      AbortController,
      URL,
      URLSearchParams,
      Event: dom.window.Event,
      CustomEvent: dom.window.CustomEvent,
      HTMLTextAreaElement: dom.window.HTMLTextAreaElement,
      HTMLInputElement: dom.window.HTMLInputElement,
      console,
    },
    { filename: CLIENT_FILE },
  );

  const capturedPrimitiveSelectProps = [];
  const pluginExports = spec.factory((id) => {
    if (id === 'react') return React;
    if (id === 'react/jsx-runtime') return ReactJsxRuntime;
    if (id === 'react-dom') return ReactDOM;
    if (id === 'react-dom/client') return { createRoot };
    if (id === '@deepseek-ai/dsh-client-ui-primitives') {
      return {
        SettingsSelect: (props) => {
          capturedPrimitiveSelectProps.push(props);
          const matched = props.options.find((o) => o.id === props.value);
          return React.createElement(
            'button',
            { type: 'button', 'aria-label': props['aria-label'], className: props.className },
            matched?.label ?? props.value,
          );
        },
      };
    }
    return {};
  });

  const disposers = [];
  const host = makeHarnessCtx({ disposers });
  pluginExports.apply(host.ctx);

  const root = createRoot(dom.window.document.querySelector('main'));
  t.after(async () => {
    await act(async () => root.unmount());
    for (const dispose of disposers.splice(0).reverse()) dispose?.();
    for (const es of eventSources) {
      if (!es.closed) es.close();
    }
    dom.window.close();
    for (const [k, desc] of Object.entries(savedGlobals)) {
      if (desc) Object.defineProperty(globalThis, k, desc);
      else delete globalThis[k];
    }
  });

  const flush = async () => {
    for (let i = 0; i < 6; i += 1) {
      await act(async () => { await new Promise((resolve) => setImmediate(resolve)); });
    }
  };
  await flush();

  const slotComp = (predicate) => host.registrations.find((r) => predicate(r.decl))?.component;
  const SettingsComp = slotComp((d) => d.name === 'settings.pet.item');
  const OverlayComp = slotComp((d) => d.name === 'shell.overlay' && d.id === 'dsh-bots.modals');
  const BotSettingsPageComp = slotComp((d) => d.name === 'main' && d.key === 'dsh-bots:settings');

  let closeSettingsCalls = 0;
  await act(async () => {
    root.render(h('div', null,
      h(SettingsComp, { closeSettings: () => { closeSettingsCalls += 1; } }),
      h(OverlayComp, {}),
    ));
  });
  await flush();

  // Clicking "+ 新建队友" inside GlobalBotsSettings opens NewBotDialog without dismissing Settings.
  const newBotBtn = [...dom.window.document.querySelectorAll('button')].find((b) => b.textContent?.includes('新建队友'));
  assert.ok(newBotBtn, 'GlobalBotsSettings must render 新建队友 button');
  await act(async () => { newBotBtn.click(); });
  await flush();
  assert.equal(closeSettingsCalls, 0, 'opening NewBotDialog from Settings must not close Settings');
  assert.ok(dom.window.document.querySelector('.dsh-bots-modal'), 'NewBotDialog modal must render');

  // Switch to Templates modal and verify every built-in template renders direct .webp mascot assets (never .svg).
  const browseTplBtn = [...dom.window.document.querySelectorAll('.dsh-bots-modal button')].find((b) => b.textContent?.includes('模板库'));
  assert.ok(browseTplBtn, 'NewBotDialog must expose 模板库 button');
  await act(async () => { browseTplBtn.click(); });
  await flush();

  const tplImgs = [...dom.window.document.querySelectorAll('.dsh-bots-modal-templates img.dsh-bots-avatar-img')];
  assert.ok(tplImgs.length >= 7, 'templates dialog must render all template mascot avatars');
  for (const img of tplImgs) {
    const src = img.getAttribute('src') || '';
    assert.match(src, /\/assets\/mascots\/[A-Z]\d+\.webp$/, `template avatar must use .webp asset directly, got: ${src}`);
    assert.doesNotMatch(src, /\.svg$|data:image\/svg/, `template avatar must never use SVG wrapper: ${src}`);
  }
  assert.ok(
    tplImgs.some((img) => /\/W\d+\.webp$/.test(img.getAttribute('src') || '')),
    'W-series template mascots must paint via direct .webp URLs',
  );

  // Verify BotWhoCanAskSubpage passes { id, label: '飞书' } & dsh-bots-select-inline to ui-primitives SettingsSelect.
  await act(async () => {
    root.render(h(BotSettingsPageComp, {}));
  });
  await flush();
  const advToggle = dom.window.document.querySelector('[data-dsh-bots-advanced-settings-toggle]');
  if (advToggle && advToggle.getAttribute('aria-expanded') !== 'true') {
    await act(async () => { advToggle.click(); });
    await flush();
  }
  const whoNavBtn = [...dom.window.document.querySelectorAll('.dsh-bots-settings-nav-row')].find((b) => b.textContent?.includes('谁可以提问'));
  assert.ok(whoNavBtn);
  await act(async () => { whoNavBtn.click(); });
  await flush();
  const memberSourceProp = capturedPrimitiveSelectProps.find((p) => p['aria-label'] === '成员渠道来源');
  assert.ok(memberSourceProp, 'who-can-ask must render ui-primitives SettingsSelect');
  assert.match(memberSourceProp.className, /\bdsh-bots-select-inline\b/);
  assert.match(memberSourceProp.className, /\bdsh-bots-who-channel-select\b/);
  assert.equal(memberSourceProp.options.find((o) => o.id === 'feishu')?.label, '飞书');
});

domTest('P0-7 + P1-1 + P1-5 desktop upgrades: permissions.resolved, SOUL diff toast, project chip, rightbar memory, sweepQuiet tabs, and GroupRoomView enhancements', async (t, createDom) => {
  const dom = createDom('<!doctype html><html><head></head><body><main></main></body></html>', {
    url: 'http://localhost:3123/',
    pretendToBeVisual: true,
  });
  dom.window.HTMLElement.prototype.scrollIntoView = () => {};
  const eventSources = [];
  const rpcCalls = [];
  const FakeEventSource = createFakeEventSourceClass(eventSources);

  let rightbarExpanded = false;
  let soulDisk = '初始灵魂设定';
  let soulSig = 'sig-1';
  const fixtures = {
    botsEnabled: true,
    skipNewHomeChatConfirm: false,
    hideBotCreatedWorkspaces: true,
    sidebarProjectsFirst: false,
    petBotId: 'bot-whale',
    botSidebarView: { sortBy: 'smart', hidePausedBots: false, hideSleepingWorkers: false },
    bots: [
      {
        id: 'bot-whale',
        name: '鲸鱼娘',
        purpose: '全栈助手',
        avatar: 'mascot:W1',
        avatarColor: '#3b82f6',
        paused: false,
        projectId: 'proj-core',
        permissionMode: null,
        dotState: 'idle',
        homeSessionId: 'sess-whale-home',
        chatSessionId: 'sess-whale-home',
        homePath: 'C:/bots/bot-whale',
        needsYouCount: 0,
      },
    ],
    groups: [
      {
        id: 'grp-1',
        name: '架构讨论群',
        replyMode: 'mentions',
        members: [{ botId: 'bot-whale' }],
        threads: [{ id: 'th-1', title: '初始话题' }],
      },
    ],
    chatsByBot: {
      'bot-whale': {
        homeSessionId: 'sess-whale-home',
        chats: [{ chatId: 'sess-whale-home', sessionId: 'sess-whale-home', origin: 'home', title: '主对话', closed: false }],
        workers: [],
      },
    },
    models: [{ id: 'deepseek-chat', label: 'DeepSeek Chat', default: true }],
  };
  const groupMessages = [
    {
      id: 'gmsg-quiet',
      sequence: 1,
      kind: 'message',
      quietWake: true,
      text: '',
      turns: [{ botId: 'bot-whale', status: 'quiet', quietWake: true, reply: '', durationMs: 120 }],
    },
    {
      id: 'gmsg-1',
      sequence: 2,
      kind: 'message',
      text: '请检查 #9 接口改造',
      turns: [
        {
          botId: 'bot-whale',
          status: 'done',
          reply: '已完成 #9 接口梳理',
          durationMs: 450,
          items: [{ uid: 'item-grp-9', number: 9, title: '接口重构' }],
        },
      ],
      createdAt: Date.now(),
    },
  ];
  const groupItems = [
    { uid: 'item-grp-9', botId: 'bot-whale', number: 9, title: '接口重构', status: 'working', lastActivityAt: Date.now() },
    { uid: 'item-grp-wait', botId: 'bot-whale', number: 10, title: '等待外部审批', status: 'waiting', waitNote: '等法务反馈', lastActivityAt: Date.now() - 1000 },
  ];

  dom.window.localStorage.setItem('dsh.desktop.sessionTabs.v1', JSON.stringify(['sess-ordinary-1', 'sess-whale-side-open']));

  const fetchImpl = async (url, init = {}) => {
    if (!String(url).endsWith('/dsh-bots/rpc')) {
      return { ok: true, status: 200, json: async () => ({ ok: true, result: {} }), text: async () => '<svg></svg>' };
    }
    const body = init.body ? JSON.parse(String(init.body)) : {};
    rpcCalls.push(body);
    let result = { ok: true, items: [], chats: [], files: [], requests: [], automations: [], suggestions: [] };
    if (body.method === 'bots.list') result = fixtures;
    else if (body.method === 'bots.projects.list') result = { projects: [{ id: 'proj-core', title: '核心架构项目', kind: 'project' }] };
    else if (body.method === 'bots.permissions.resolved') {
      const target = fixtures.bots.find((b) => b.id === body.params?.botId);
      const custom = target?.permissionMode;
      result = {
        mode: custom || 'workspace-write',
        isDefault: !custom,
        harnessPreset: custom || 'workspace-write',
        sourceLabel: custom ? '队友独立配置' : '继承工作区默认权限策略',
      };
    } else if (body.method === 'bots.update') {
      const target = fixtures.bots.find((b) => b.id === body.params?.botId);
      if (target) Object.assign(target, body.params);
      result = { bot: target };
    } else if (body.method === 'bots.soul.read') {
      result = { content: soulDisk, signature: soulSig };
    } else if (body.method === 'bots.soul.write') {
      const changed = body.params?.content !== soulDisk;
      soulDisk = body.params?.content ?? '';
      soulSig = 'sig-2';
      result = { content: soulDisk, signature: soulSig, changed };
    } else if (body.method === 'bots.items.owner.list') {
      result = { items: groupItems, latestEventId: 10 };
    } else if (body.method === 'bots.items.owner.show' || body.method === 'bots.items.detail') {
      result = { item: groupItems[0], events: [], links: [] };
    } else if (body.method === 'bots.items.decisions') {
      result = { path: 'decisions/item-grp-9.tsv', rows: [] };
    } else if (body.method === 'bots.groups.read') {
      result = { group: fixtures.groups[0], messages: groupMessages, hasMore: false };
    } else if (body.method === 'bots.groups.items') {
      result = { items: groupItems };
    } else if (body.method === 'bots.groups.rename') {
      if (body.params?.name) fixtures.groups[0].name = body.params.name;
      if (body.params?.threadId && body.params?.threadTitle) {
        fixtures.groups[0].threads[0].title = body.params.threadTitle;
      }
      result = { group: fixtures.groups[0] };
    }
    return { ok: true, status: 200, json: async () => ({ ok: true, result }) };
  };

  const savedGlobals = {
    window: Object.getOwnPropertyDescriptor(globalThis, 'window'),
    document: Object.getOwnPropertyDescriptor(globalThis, 'document'),
    localStorage: Object.getOwnPropertyDescriptor(globalThis, 'localStorage'),
    EventSource: Object.getOwnPropertyDescriptor(globalThis, 'EventSource'),
    fetch: Object.getOwnPropertyDescriptor(globalThis, 'fetch'),
  };
  Object.assign(globalThis, {
    window: dom.window,
    document: dom.window.document,
    localStorage: dom.window.localStorage,
    EventSource: FakeEventSource,
    fetch: fetchImpl,
  });
  let spec = null;
  dom.window.__ModuleLoader__ = { load: (entry) => { spec = entry; } };
  dom.window.EventSource = FakeEventSource;
  dom.window.fetch = fetchImpl;

  vm.runInNewContext(
    fs.readFileSync(CLIENT_FILE, 'utf8'),
    {
      window: dom.window,
      document: dom.window.document,
      localStorage: dom.window.localStorage,
      EventSource: FakeEventSource,
      fetch: fetchImpl,
      setTimeout: dom.window.setTimeout.bind(dom.window),
      clearTimeout: dom.window.clearTimeout.bind(dom.window),
      setInterval: dom.window.setInterval.bind(dom.window),
      clearInterval: dom.window.clearInterval.bind(dom.window),
      AbortController,
      URL,
      URLSearchParams,
      Event: dom.window.Event,
      CustomEvent: dom.window.CustomEvent,
      HTMLTextAreaElement: dom.window.HTMLTextAreaElement,
      HTMLInputElement: dom.window.HTMLInputElement,
      console,
    },
    { filename: CLIENT_FILE },
  );

  const pluginExports = spec.factory((id) => {
    if (id === 'react') return React;
    if (id === 'react/jsx-runtime') return ReactJsxRuntime;
    if (id === 'react-dom') return ReactDOM;
    if (id === 'react-dom/client') return { createRoot };
    return {};
  });

  let sessionsState = { byId: { 'sess-ordinary-1': { id: 'sess-ordinary-1', retainedBy: { mainView: 1 } } } };
  const sessionListeners = new Set();
  const disposers = [];
  const registrations = [];
  const declared = new Set(ALL_SLOT_SPECS);
  const sidebarRight = {
    openTab: () => { rightbarExpanded = true; },
    openTabIn: (_sid, _kind, opts) => {
      if (opts?.expand) rightbarExpanded = true;
      return true;
    },
    isExpanded: () => rightbarExpanded,
    toggleExpanded: () => { rightbarExpanded = !rightbarExpanded; },
  };
  const ctx = {
    locale: { register: () => () => {}, getLocale: () => ({ active: 'zh-CN' }), subscribe: () => () => {} },
    layout: { selectPanel: () => {}, panelInfo: { getSnapshot: () => ({ activePanelId: null }), subscribe: () => () => {} } },
    settingsNavigation: { open: () => {}, close: () => {} },
    sessions: {
      list: {
        getSnapshot: () => sessionsState,
        subscribe: (l) => { sessionListeners.add(l); return () => sessionListeners.delete(l); },
      },
    },
    sidebarRight,
    sidebarRightTabs: { register: () => () => {} },
    slots: {
      spec: (n) => (declared.has(n) ? {} : undefined),
      subscribe: () => () => {},
      inject: (_n, fn) => fn(),
      register: (decl, component) => { registrations.push({ decl, component }); return () => {}; },
    },
    inject: (_d, cb) => { cb(ctx); return () => {}; },
    effect: (fn) => { const d = fn(); if (typeof d === 'function') disposers.push(d); return () => d?.(); },
  };
  pluginExports.apply(ctx);

  const slotComp = (pred) => registrations.find((r) => pred(r.decl))?.component;
  const SidebarComp = slotComp((d) => d.name === 'sidebar.sections.before');
  assert.equal(slotComp((d) => d.name === 'sidebar.right.pane.tab'), undefined);
  const GroupRoomComp = slotComp((d) => d.name === 'main' && d.key === 'dsh-bots:group');
  const SettingsPageComp = slotComp((d) => d.name === 'main' && d.key === 'dsh-bots:settings');
  const OverlayComp = slotComp((d) => d.name === 'shell.overlay' && d.id === 'dsh-bots.modals');

  const root = createRoot(dom.window.document.querySelector('main'));
  t.after(async () => {
    await act(async () => root.unmount());
    for (const d of disposers.splice(0).reverse()) d?.();
    for (const es of eventSources) if (!es.closed) es.close();
    dom.window.close();
    for (const [k, desc] of Object.entries(savedGlobals)) {
      if (desc) Object.defineProperty(globalThis, k, desc);
      else delete globalThis[k];
    }
  });
  const flush = async () => {
    for (let i = 0; i < 6; i += 1) {
      await act(async () => { await new Promise((r) => setImmediate(r)); });
    }
  };

  await act(async () => {
    root.render(h('div', null,
      h(SidebarComp, { wide: true }),
      h(OverlayComp, {}),
    ));
  });
  await flush();

  // 1. Switch from ordinary workspace -> bot home -> back to ordinary workspace: sweepQuiet reports open tabs and ordinary rightbar stays untouched.
  rightbarExpanded = false;
  sessionsState = { byId: { 'sess-whale-home': { id: 'sess-whale-home', retainedBy: { mainView: 1 } } } };
  await act(async () => { for (const l of sessionListeners) l(); });
  await flush();
  assert.ok(
    rpcCalls.some((c) => c.method === 'bots.chats.sweepQuiet' && c.params?.openTabSessionIds?.includes('sess-whale-side-open')),
    'session switch must report SessionTabBar open tab IDs to bots.chats.sweepQuiet',
  );
  assert.equal(rightbarExpanded, false, 'entering bot context must never force-expand the fixed rightbar');
  sessionsState = { byId: { 'sess-ordinary-1': { id: 'sess-ordinary-1', retainedBy: { mainView: 1 } } } };
  await act(async () => { for (const l of sessionListeners) l(); });
  await flush();
  assert.equal(rightbarExpanded, false, 'ordinary rightbar preference must remain untouched when leaving bot context');

  // 2. Permissions resolved + SOUL.md no-change guard + update toast.
  await act(async () => {
    root.render(h('div', null, h(SettingsPageComp, {}), h(OverlayComp, {})));
  });
  await flush();
  const permRow = [...dom.window.document.querySelectorAll('.dsh-bots-settings-nav-row')].find((b) => b.textContent?.includes('权限'));
  await act(async () => { permRow.click(); });
  await flush();
  assert.ok(rpcCalls.some((c) => c.method === 'bots.permissions.resolved' && c.params?.botId === 'bot-whale'));
  assert.match(dom.window.document.body.textContent || '', /默认/);

  // Navigate back to BotSettings root then enter Soul subpage.
  const crumbBack = dom.window.document.querySelector('.dsh-bots-settings-crumb-link');
  await act(async () => { crumbBack.click(); });
  await flush();
  const soulRow = [...dom.window.document.querySelectorAll('.dsh-bots-settings-nav-row')].find((b) => b.textContent?.includes('人设'));
  await act(async () => { soulRow.click(); });
  await flush();
  const editModeBtn = [...dom.window.document.querySelectorAll('.dsh-bots-picker-seg-btn')].find((b) => b.textContent?.includes('编辑'));
  await act(async () => { editModeBtn.click(); });
  await flush();
  const soulTa = dom.window.document.querySelector('.dsh-bots-ptextarea');
  await act(async () => { soulTa.dispatchEvent(new dom.window.FocusEvent('blur', { bubbles: true })); });
  await flush();
  assert.equal(
    dom.window.document.querySelector('.dsh-bots-toast')?.textContent ?? null,
    null,
    'saving SOUL.md without changes must not show Updated soul applied toast',
  );
  const taSetter = Object.getOwnPropertyDescriptor(dom.window.HTMLTextAreaElement.prototype, 'value').set;
  await act(async () => {
    taSetter.call(soulTa, '新的灵魂设定内容');
    soulTa.dispatchEvent(new dom.window.Event('input', { bubbles: true }));
    const propsKey = Object.keys(soulTa).find((k) => k.startsWith('__reactProps$'));
    if (propsKey && typeof soulTa[propsKey]?.onChange === 'function') {
      soulTa[propsKey].onChange({ target: soulTa, currentTarget: soulTa });
    }
  });
  await flush();
  const saveSoulBtn = [...dom.window.document.querySelectorAll('button')].find((b) => b.textContent?.trim() === '保存');
  await act(async () => { saveSoulBtn.click(); });
  await flush();
  assert.match(dom.window.document.querySelector('.dsh-bots-toast')?.textContent || '', /人设已更新并生效/);

  // 4. P1-5 GroupRoomView: quietWake hidden, durationMs formatted, item chip opens floating workbench popover, rename calls bots.groups.rename, scope dropdown removed.
  await act(async () => {
    root.render(h('div', null,
      h(SidebarComp, { wide: true }),
      h(GroupRoomComp, {}),
      h(OverlayComp, {}),
    ));
  });
  await flush();
  const groupCard = [...dom.window.document.querySelectorAll('.dsh-bots-card')].find((el) => el.textContent?.includes('架构讨论群'));
  await act(async () => { groupCard.click(); });
  await flush();

  // Open Group Room floating workbench popover to verify BotGroupItemsPanel contract.
  const groupWbBtn = dom.window.document.querySelector('[data-dsh-bots-group-workbench-toggle="true"]');
  assert.ok(groupWbBtn, 'GroupRoomView must render floating workbench toggle');
  await act(async () => { groupWbBtn.click(); });
  await flush();

  assert.equal(dom.window.document.querySelector('.dsh-bots-seg-group'), null, 'redundant scope switcher must be removed from BotGroupItemsPanel');
  assert.ok(rpcCalls.some((c) => c.method === 'bots.groups.items' && c.params?.scope === 'all'), 'BotGroupItemsPanel must request all group items by default');
  // Close popover before testing item-chip drill-in.
  await act(async () => { groupWbBtn.click(); });
  await flush();
  assert.ok(dom.window.document.querySelector('.dsh-bots-quiet-wake-toggle'), 'quietWake empty turn must be hidden with toggle bar');
  assert.match(dom.window.document.querySelector('.dsh-bots-turn-elapsed')?.textContent || '', /450ms/);

  // Double-click group title to rename via bots.groups.rename.
  const titleEl = dom.window.document.querySelector('.dsh-bots-group-title');
  await act(async () => { titleEl.dispatchEvent(new dom.window.MouseEvent('dblclick', { bubbles: true })); });
  const titleInput = dom.window.document.querySelector('.dsh-bots-group-title-input');
  assert.ok(titleInput, 'double-clicking group title must open inline rename input');
  const inpSetter = Object.getOwnPropertyDescriptor(dom.window.HTMLInputElement.prototype, 'value').set;
  await act(async () => {
    inpSetter.call(titleInput, '新架构讨论群');
    titleInput.dispatchEvent(new dom.window.Event('input', { bubbles: true }));
    const propsKey = Object.keys(titleInput).find((k) => k.startsWith('__reactProps$'));
    if (propsKey && typeof titleInput[propsKey]?.onChange === 'function') {
      titleInput[propsKey].onChange({ target: titleInput, currentTarget: titleInput });
    }
  });
  await act(async () => {
    titleInput.dispatchEvent(new dom.window.KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
    const propsKey = Object.keys(titleInput).find((k) => k.startsWith('__reactProps$'));
    if (propsKey && typeof titleInput[propsKey]?.onKeyDown === 'function') {
      titleInput[propsKey].onKeyDown({ key: 'Enter', preventDefault: () => {} });
    }
  });
  await flush();
  assert.ok(
    rpcCalls.some((c) => c.method === 'bots.groups.rename' && c.params?.groupId === 'grp-1' && c.params?.name === '新架构讨论群'),
    'group rename must call bots.groups.rename',
  );

  // Clicking item chip in group message opens right workbench onto that item detail.
  const itemChip = dom.window.document.querySelector('.dsh-bots-group-item-chip');
  assert.ok(itemChip, 'group message must render clickable item chip');
  await act(async () => { itemChip.click(); });
  await flush();
  assert.ok(
    dom.window.document.querySelector('[data-dsh-bots-group-item-detail="item-grp-9"]'),
    'clicking item chip must drill right group workbench into that item detail',
  );
});

nodeTest('bots.css defines visible :focus-visible styles for cards, sub-rows, worker rows, and menu items', () => {
  const botsCss = fs.readFileSync(
    path.join(__dirname, '..', '..', 'vendor', 'dsh-whale', 'src', 'client', 'styles', 'bots.css'),
    'utf8',
  );
  for (const selector of ['.dsh-bots-card', '.dsh-bots-subrow', '.dsh-bots-worker-row', '.dsh-bots-menu-item']) {
    const escaped = selector.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    assert.match(
      botsCss,
      new RegExp(`${escaped}[^{]*:focus-visible`),
      `bots.css must define a :focus-visible rule for ${selector}`,
    );
  }
});

domTest('shared accessible primitives: SplitRow, manual sort reorder, AccessibleMenu, ModalDialog, and TabList/TabPanel', async (t, createDom) => {
  const dom = createDom('<!doctype html><html><head></head><body><main></main></body></html>', {
    url: 'http://localhost:3456/',
  });
  const eventSources = [];
  const rpcCalls = [];
  const FakeEventSource = createFakeEventSourceClass(eventSources);

  const fixtures = defaultBotFixtures();
  const activityItems = [
    {
      uid: 'item-a11y-1',
      botId: 'bot-whale',
      number: 1,
      title: '巡检报告',
      status: 'waiting',
      summary: '等待确认',
      lastActivityAt: Date.now(),
    },
  ];
  let activePanelId = null;

  const fetchImpl = async (url, init = {}) => {
    if (!String(url).endsWith('/dsh-bots/rpc')) {
      return { ok: true, status: 200, json: async () => ({ ok: true, result: {} }), text: async () => '<svg></svg>' };
    }
    const body = init.body ? JSON.parse(String(init.body)) : {};
    rpcCalls.push(body);
    let result = { ok: true, items: [], chats: [], files: [], requests: [], automations: [], suggestions: [] };
    if (body.method === 'bots.list') {
      result = fixtures;
    } else if (body.method === 'bots.reorder') {
      const ids = Array.isArray(body.params?.ids) ? body.params.ids : [];
      const byId = new Map(fixtures.bots.map((b) => [b.id, b]));
      fixtures.bots = ids.map((id) => byId.get(id)).filter(Boolean);
      result = { ok: true, bots: fixtures.bots };
    } else if (body.method === 'bots.items.owner.list' || body.method === 'bots.groups.items') {
      result = { items: activityItems, latestEventId: 1 };
    } else if (body.method === 'bots.groups.read') {
      result = { group: fixtures.groups[0], messages: [], hasMore: false };
    } else if (body.method === 'bots.chats.list') {
      result = { chats: fixtures.chatsByBot[body.params?.botId]?.chats ?? [] };
    }
    return { ok: true, status: 200, json: async () => ({ ok: true, result }) };
  };

  const globalValues = {
    window: dom.window,
    document: dom.window.document,
    navigator: dom.window.navigator,
    localStorage: dom.window.localStorage,
    EventSource: FakeEventSource,
    fetch: fetchImpl,
  };
  const savedGlobals = Object.fromEntries(
    Object.keys(globalValues).map((k) => [k, Object.getOwnPropertyDescriptor(globalThis, k)]),
  );
  for (const [k, v] of Object.entries(globalValues)) {
    Object.defineProperty(globalThis, k, { configurable: true, writable: true, value: v });
  }

  let spec = null;
  dom.window.__ModuleLoader__ = { load: (entry) => { spec = entry; } };
  dom.window.EventSource = FakeEventSource;
  dom.window.fetch = fetchImpl;

  vm.runInNewContext(
    fs.readFileSync(CLIENT_FILE, 'utf8'),
    {
      window: dom.window,
      document: dom.window.document,
      navigator: dom.window.navigator,
      localStorage: dom.window.localStorage,
      EventSource: FakeEventSource,
      fetch: fetchImpl,
      setTimeout: dom.window.setTimeout.bind(dom.window),
      clearTimeout: dom.window.clearTimeout.bind(dom.window),
      setInterval: dom.window.setInterval.bind(dom.window),
      clearInterval: dom.window.clearInterval.bind(dom.window),
      AbortController,
      URL,
      URLSearchParams,
      Event: dom.window.Event,
      CustomEvent: dom.window.CustomEvent,
      HTMLTextAreaElement: dom.window.HTMLTextAreaElement,
      HTMLInputElement: dom.window.HTMLInputElement,
      console,
    },
    { filename: CLIENT_FILE },
  );

  const pluginExports = spec.factory((id) => {
    if (id === 'react') return React;
    if (id === 'react/jsx-runtime') return ReactJsxRuntime;
    if (id === 'react-dom') return ReactDOM;
    if (id === 'react-dom/client') return { createRoot };
    return {};
  });

  const disposers = [];
  const registrations = [];
  const declared = new Set(ALL_SLOT_SPECS);
  const panelListeners = new Set();
  const ctx = {
    locale: { register: () => () => {}, getLocale: () => ({ active: 'en-US' }), subscribe: () => () => {} },
    layout: {
      selectPanel: (id) => {
        activePanelId = id;
        for (const l of panelListeners) l();
      },
      panelInfo: {
        getSnapshot: () => ({ activePanelId }),
        subscribe: (l) => { panelListeners.add(l); return () => panelListeners.delete(l); },
      },
    },
    settingsNavigation: { open: () => {}, close: () => {} },
    sessions: {
      list: { getSnapshot: () => ({ byId: {} }), subscribe: () => () => {} },
    },
    sidebarRight: {
      openTab: () => {},
      openTabIn: () => true,
      isExpanded: () => true,
      toggleExpanded: () => {},
    },
    sidebarRightTabs: { register: () => () => {} },
    slots: {
      spec: (n) => (declared.has(n) ? {} : undefined),
      subscribe: () => () => {},
      inject: (_n, fn) => fn(),
      register: (decl, component) => { registrations.push({ decl, component }); return () => {}; },
    },
    inject: (_d, cb) => { cb(ctx); return () => {}; },
    effect: (fn) => { const d = fn(); if (typeof d === 'function') disposers.push(d); return () => d?.(); },
  };
  pluginExports.apply(ctx);

  const slotComp = (pred) => registrations.find((r) => pred(r.decl))?.component;
  const SidebarComp = slotComp((d) => d.name === 'sidebar.sections.before');
  const GroupRoomComp = slotComp((d) => d.name === 'main' && d.key === 'dsh-bots:group');
  const OverlayComp = slotComp((d) => d.name === 'shell.overlay' && d.id === 'dsh-bots.modals');

  const mainEl = dom.window.document.querySelector('main');
  const root = createRoot(mainEl);
  t.after(async () => {
    await act(async () => root.unmount());
    for (const d of disposers.splice(0).reverse()) d?.();
    for (const es of eventSources) if (!es.closed) es.close();
    dom.window.close();
    for (const [k, desc] of Object.entries(savedGlobals)) {
      if (desc) Object.defineProperty(globalThis, k, desc);
      else delete globalThis[k];
    }
  });

  const flush = async () => {
    for (let i = 0; i < 6; i += 1) {
      await act(async () => { await new Promise((r) => setImmediate(r)); });
    }
  };

  await act(async () => {
    root.render(h('div', null,
      h(SidebarComp, { wide: true }),
      h(GroupRoomComp, {}),
      h(OverlayComp, {}),
    ));
  });
  await flush();

  const doc = dom.window.document;

  // 1. SplitRow: native primary <button> siblings & zero nested interactive elements.
  // Ensure bot sub-chats are expanded so sub-rows and worker rows are rendered too.
  const foldBtn = doc.querySelector('.dsh-bots-card-fold-btn');
  assert.ok(foldBtn, 'BotSidebarCard must render fold toggle button as a sibling');
  if (foldBtn.getAttribute('aria-expanded') === 'false') {
    await act(async () => { foldBtn.click(); });
    await flush();
  }

  assert.equal(
    doc.querySelectorAll('button button, button input, button a[href]').length,
    0,
    'must not render nested interactive controls inside any <button>',
  );
  assert.ok(
    doc.querySelector('.dsh-bots-card > button.dsh-bots-split-row-primary'),
    'BotSidebarCard and BotGroupSidebarCard must use a native button for the primary row action',
  );
  assert.ok(
    doc.querySelector('.dsh-bots-subrow > button.dsh-bots-split-row-primary'),
    'BotSubChatList sub-chat row must use a native button for the primary row action',
  );
  assert.ok(
    doc.querySelector('.dsh-bots-worker-row > button.dsh-bots-split-row-primary'),
    'BotSubChatList worker row must use a native button for the primary row action',
  );

  // 2. AccessibleMenu: OptionsPopover keyboard navigation, ARIA roles/checked, Escape focus restoration.
  const optionsTrigger = doc.querySelector('[data-dsh-bots-trigger="options"]');
  assert.ok(optionsTrigger, 'SidebarBotsSection must render options menu trigger');
  optionsTrigger.focus();
  await act(async () => { optionsTrigger.click(); });
  await flush();

  const optionsMenu = doc.querySelector('[role="menu"][data-dsh-bots-popover="options"]');
  assert.ok(optionsMenu, 'OptionsPopover must render with role="menu"');
  const optionItems = [...optionsMenu.querySelectorAll('[role="menuitem"], [role="menuitemradio"], [role="menuitemcheckbox"]')];
  assert.ok(optionItems.length >= 4, 'OptionsPopover must render menu items');
  assert.equal(doc.activeElement, optionItems[0], 'opening AccessibleMenu must focus the first enabled menu item');

  const radioItems = [...optionsMenu.querySelectorAll('[role="menuitemradio"]')];
  assert.equal(radioItems.length, 6, 'OptionsPopover must render 4 sort options + 2 display mode options as menuitemradio');
  const displayModeRadios = [...optionsMenu.querySelectorAll('[role="menuitemradio"][data-dsh-bots-display-mode]')];
  assert.deepEqual(
    displayModeRadios.map((el) => el.getAttribute('data-dsh-bots-display-mode')),
    ['list', 'icons'],
    'OptionsPopover must expose list and icons display mode options',
  );
  const checkboxItems = [...optionsMenu.querySelectorAll('[role="menuitemcheckbox"]')];
  assert.ok(checkboxItems.length >= 2, 'OptionsPopover must render showPaused/showGroups as menuitemcheckbox');
  assert.ok(
    checkboxItems.every((el) => el.getAttribute('aria-checked') === 'true' || el.getAttribute('aria-checked') === 'false'),
    'menuitemcheckbox items must expose aria-checked',
  );

  // ArrowDown -> End -> Home inside AccessibleMenu.
  await act(async () => {
    optionsMenu.dispatchEvent(new dom.window.KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true }));
  });
  assert.equal(doc.activeElement, optionItems[1], 'ArrowDown must move focus to next menu item');
  await act(async () => {
    optionsMenu.dispatchEvent(new dom.window.KeyboardEvent('keydown', { key: 'End', bubbles: true }));
  });
  assert.equal(doc.activeElement, optionItems[optionItems.length - 1], 'End must move focus to last menu item');
  await act(async () => {
    optionsMenu.dispatchEvent(new dom.window.KeyboardEvent('keydown', { key: 'Home', bubbles: true }));
  });
  assert.equal(doc.activeElement, optionItems[0], 'Home must move focus to first menu item');

  // Escape closes menu and restores focus to trigger.
  await act(async () => {
    doc.dispatchEvent(new dom.window.KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
  });
  await flush();
  assert.equal(doc.querySelector('[data-dsh-bots-popover="options"]'), null, 'Escape must close OptionsPopover');
  assert.equal(doc.activeElement, optionsTrigger, 'Escape must restore focus to menu trigger');

  // 3. Manual sort mode: switch to manual, test inline Move down button, Alt+ArrowUp, and aria-live status.
  await act(async () => { optionsTrigger.click(); });
  await flush();
  const manualRadio = [...doc.querySelectorAll('[data-dsh-bots-popover="options"] [role="menuitemradio"]')]
    .find((el) => /manual/i.test(el.textContent || ''));
  assert.ok(manualRadio, 'OptionsPopover must include Manual sort menuitemradio');
  await act(async () => { manualRadio.click(); });
  await flush();

  // Ensure "Hide paused bots" is unchecked so both bot-whale and bot-paused are visible in manual sort.
  if (!doc.querySelector('[data-dsh-bots-popover="options"]')) {
    await act(async () => { optionsTrigger.click(); });
    await flush();
  }
  const hidePausedCheckbox = [...doc.querySelectorAll('[data-dsh-bots-popover="options"] [role="menuitemcheckbox"]')]
    .find((el) => /paused/i.test(el.textContent || ''));
  if (hidePausedCheckbox && hidePausedCheckbox.getAttribute('aria-checked') === 'true') {
    await act(async () => { hidePausedCheckbox.click(); });
    await flush();
  }
  if (doc.querySelector('[data-dsh-bots-popover="options"]')) {
    await act(async () => {
      doc.dispatchEvent(new dom.window.KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    });
    await flush();
  }

  // Inline reorder arrows are removed; reordering stays available via BotContextMenu, drag, and Alt+Up/Down.
  assert.equal(
    doc.querySelector('.dsh-bots-card-reorder-group'),
    null,
    'manual sort mode must not render inline reorder arrow buttons on bot cards',
  );
  const botCardsBeforeMove = [...doc.querySelectorAll('.dsh-bots-card')].filter((el) => !el.textContent?.includes('核心小组'));
  const firstMoreBtn = botCardsBeforeMove[0]?.querySelector('.dsh-bots-card-more-btn');
  assert.ok(firstMoreBtn, 'first bot card must expose action menu trigger');
  rpcCalls.length = 0;
  await act(async () => { firstMoreBtn.click(); });
  await flush();
  const firstBotMenu = doc.querySelector('[role="menu"]');
  assert.ok(firstBotMenu, 'clicking more trigger must open BotContextMenu');
  const moveDownMenuItem = [...firstBotMenu.querySelectorAll('[role="menuitem"]')]
    .find((el) => /Move down|下移/i.test(el.textContent || ''));
  assert.ok(moveDownMenuItem, 'BotContextMenu must include Move down in manual sort');
  await act(async () => { moveDownMenuItem.click(); });
  await flush();

  const updateCalls1 = rpcCalls.filter((c) => c.method === 'bots.update' && typeof c.params?.sidebarOrder === 'number');
  assert.ok(updateCalls1.length >= 2, 'clicking Move down must invoke bots.update sidebarOrder RPCs via botsStore.reorderBots');
  assert.deepEqual(
    updateCalls1.map((c) => [c.params.botId, c.params.sidebarOrder]),
    [['bot-paused', 0], ['bot-whale', 1]],
    'Move down must move first bot after second',
  );

  const liveRegion = doc.querySelector('.dsh-bots-section [role="status"][aria-live="polite"]');
  assert.ok(liveRegion, 'SidebarBotsSection must render aria-live="polite" status region');
  assert.match(liveRegion.textContent || '', /Moved .* position 2 of 2/, 'status region must announce new position');

  // Alt+ArrowUp on second bot card's primary button moves it back to position 1.
  const botCardsAfter = [...doc.querySelectorAll('.dsh-bots-card')].filter((el) => !el.textContent?.includes('核心小组'));
  const secondCardPrimary = botCardsAfter[1]?.querySelector('button.dsh-bots-split-row-primary');
  assert.ok(secondCardPrimary, 'second bot card must have a primary button');
  rpcCalls.length = 0;
  await act(async () => {
    secondCardPrimary.dispatchEvent(new dom.window.KeyboardEvent('keydown', { key: 'ArrowUp', altKey: true, bubbles: true }));
  });
  await flush();
  const updateCalls2 = rpcCalls.filter((c) => c.method === 'bots.update' && typeof c.params?.sidebarOrder === 'number');
  assert.ok(updateCalls2.length >= 2, 'Alt+ArrowUp must invoke bots.update sidebarOrder RPCs via botsStore.reorderBots');
  assert.deepEqual(
    updateCalls2.map((c) => [c.params.botId, c.params.sidebarOrder]),
    [['bot-whale', 0], ['bot-paused', 1]],
    'Alt+ArrowUp must move second bot back to first',
  );

  // Card action menu trigger opens BotContextMenu with Move down item and Delete item.
  const cardMoreBtn = botCardsAfter[0]?.querySelector('.dsh-bots-card-more-btn');
  assert.ok(cardMoreBtn, 'BotSidebarCard must expose keyboard-reachable action menu button');
  cardMoreBtn.focus();
  await act(async () => { cardMoreBtn.click(); });
  await flush();
  const botMenu = doc.querySelector('[role="menu"]');
  assert.ok(botMenu, 'clicking card action menu button must open BotContextMenu');
  const botMenuItems = [...botMenu.querySelectorAll('[role="menuitem"]')];
  assert.ok(botMenuItems.some((el) => /Move down/i.test(el.textContent || '')), 'BotContextMenu must include Move down in manual sort');

  // 4. ModalDialog: open DeleteBotConfirmDialog (alertdialog) from menu, verify ARIA, background hiding, focus trap, Escape close.
  const deleteItem = botMenuItems.find((el) => el.getAttribute('data-danger') === 'true' || /Delete|Remove|删除/i.test(el.textContent || ''));
  assert.ok(deleteItem, 'BotContextMenu must include Delete item');
  await act(async () => { deleteItem.click(); });
  await flush();

  const alertDialog = doc.querySelector('[role="alertdialog"][aria-modal="true"]');
  assert.ok(alertDialog, 'DeleteBotConfirmDialog must render via ModalDialog with role="alertdialog" and aria-modal="true"');
  const alertTitleId = alertDialog.getAttribute('aria-labelledby');
  const alertDescId = alertDialog.getAttribute('aria-describedby');
  assert.ok(alertTitleId && doc.getElementById(alertTitleId)?.textContent?.trim(), 'alertdialog aria-labelledby must reference a non-empty title');
  assert.ok(alertDescId && doc.getElementById(alertDescId)?.textContent?.trim(), 'alertdialog aria-describedby must reference a non-empty description');
  assert.equal(mainEl.getAttribute('aria-hidden'), 'true', 'opening ModalDialog must hide background content with aria-hidden="true"');
  assert.ok(alertDialog.contains(doc.activeElement), 'opening ModalDialog must move focus inside the dialog');

  // Focus trap: Tab wraps from last button to first, Shift+Tab wraps from first to last.
  const dialogButtons = [...alertDialog.querySelectorAll('button:not([disabled])')];
  assert.ok(dialogButtons.length >= 2, 'alertdialog must have Cancel and Delete buttons');
  dialogButtons[dialogButtons.length - 1].focus();
  await act(async () => {
    doc.dispatchEvent(new dom.window.KeyboardEvent('keydown', { key: 'Tab', bubbles: true }));
  });
  assert.equal(doc.activeElement, dialogButtons[0], 'Tab from last focusable must wrap to first focusable');
  await act(async () => {
    doc.dispatchEvent(new dom.window.KeyboardEvent('keydown', { key: 'Tab', shiftKey: true, bubbles: true }));
  });
  assert.equal(doc.activeElement, dialogButtons[dialogButtons.length - 1], 'Shift+Tab from first focusable must wrap to last focusable');

  // Escape closes alertdialog and restores background aria-hidden.
  await act(async () => {
    doc.dispatchEvent(new dom.window.KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
  });
  await flush();
  assert.equal(doc.querySelector('[role="alertdialog"]'), null, 'Escape must close ModalDialog');
  assert.equal(mainEl.getAttribute('aria-hidden'), null, 'closing ModalDialog must restore background aria-hidden');

  // Also test CreateMenuPopover -> NewBotDialog (role="dialog", aria-labelledby, focus restoration to trigger).
  const createBtn = doc.querySelector('[data-dsh-bots-trigger="create"]');
  assert.ok(createBtn, 'SidebarBotsSection must render Create menu button');
  createBtn.focus();
  await act(async () => { createBtn.click(); });
  await flush();
  const createMenu = doc.querySelector('[role="menu"][data-dsh-bots-popover="create"]');
  assert.ok(createMenu, 'CreateMenuPopover must render with role="menu"');
  // Tab closes CreateMenuPopover.
  await act(async () => {
    createMenu.dispatchEvent(new dom.window.KeyboardEvent('keydown', { key: 'Tab', bubbles: true }));
  });
  await flush();
  assert.equal(doc.querySelector('[data-dsh-bots-popover="create"]'), null, 'Tab must close CreateMenuPopover');

  // 5. TabList & TabPanel in GroupRoomView floating workbench popover: roving tabindex, ArrowRight/Left/End/Home, aria-controls/aria-labelledby.
  const grpA11yCard = [...doc.querySelectorAll('.dsh-bots-card > button.dsh-bots-split-row-primary')]
    .find((btn) => (btn.textContent || '').includes('核心小组'));
  assert.ok(grpA11yCard, 'group card must render for TabList check');
  await act(async () => { grpA11yCard.click(); });
  await flush();
  const groupWbBtn = doc.querySelector('[data-dsh-bots-group-workbench-toggle="true"]');
  assert.ok(groupWbBtn, 'GroupRoomView floating workbench toggle must render');
  await act(async () => { groupWbBtn.click(); });
  await flush();

  const tablist = doc.querySelector('[role="tablist"]');
  assert.ok(tablist, 'GroupRoomView floating workbench popover must render a role="tablist"');
  assert.ok(
    doc.querySelector('.dsh-bots-item-row > button.dsh-bots-split-row-primary'),
    'BotGroupItemsPanel item row must use a native button for the primary row action',
  );
  assert.ok(tablist.getAttribute('aria-label'), 'TabList must have an aria-label');
  const tabs = [...tablist.querySelectorAll('[role="tab"]')];
  assert.equal(tabs.length, 2, 'Group workbench popover must render 2 tabs (Items & Members)');
  assert.equal(tabs[0].getAttribute('aria-selected'), 'true');
  assert.equal(tabs[0].getAttribute('tabindex'), '0', 'selected tab must have tabIndex=0');
  assert.ok(tabs.slice(1).every((tab) => tab.getAttribute('tabindex') === '-1'), 'unselected tabs must have tabIndex=-1');

  const panel0 = doc.getElementById(tabs[0].getAttribute('aria-controls'));
  assert.ok(panel0 && panel0.getAttribute('role') === 'tabpanel', 'selected tab aria-controls must reference a role="tabpanel"');
  assert.equal(panel0.getAttribute('aria-labelledby'), tabs[0].id, 'tabpanel aria-labelledby must match selected tab id');

  tabs[0].focus();
  await act(async () => {
    doc.activeElement.dispatchEvent(new dom.window.KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true }));
  });
  await flush();
  assert.equal(tabs[1].getAttribute('aria-selected'), 'true', 'ArrowRight must select the next tab');
  assert.equal(doc.activeElement, tabs[1], 'ArrowRight must move focus to the next tab');
  assert.equal(tabs[1].getAttribute('tabindex'), '0');
  assert.equal(tabs[0].getAttribute('tabindex'), '-1');

  await act(async () => {
    doc.activeElement.dispatchEvent(new dom.window.KeyboardEvent('keydown', { key: 'End', bubbles: true }));
  });
  await flush();
  assert.equal(tabs[1].getAttribute('aria-selected'), 'true', 'End must select the last tab');
  assert.equal(doc.activeElement, tabs[1], 'End must move focus to the last tab');

  await act(async () => {
    doc.activeElement.dispatchEvent(new dom.window.KeyboardEvent('keydown', { key: 'Home', bubbles: true }));
  });
  await flush();
  assert.equal(tabs[0].getAttribute('aria-selected'), 'true', 'Home must select the first tab');
  assert.equal(doc.activeElement, tabs[0], 'Home must move focus to the first tab');

  await act(async () => {
    doc.activeElement.dispatchEvent(new dom.window.KeyboardEvent('keydown', { key: 'ArrowLeft', bubbles: true }));
  });
  await flush();
  assert.equal(tabs[1].getAttribute('aria-selected'), 'true', 'ArrowLeft from first tab must wrap to last tab');
  assert.equal(doc.activeElement, tabs[1], 'ArrowLeft must move focus to wrapped last tab');
});

domTest('Wave 5 Slice 5C: non-Git writableDirs settings, bots.work.{diff,merge,discard} review actions, and parked badge', async (t, createDom) => {
  const dom = createDom('<!doctype html><html><head></head><body><main></main></body></html>', {
    url: 'http://localhost:3123/',
    pretendToBeVisual: true,
  });

  const eventSources = [];
  const rpcCalls = [];
  const FakeEventSource = createFakeEventSourceClass(eventSources);
  const fixtures = defaultBotFixtures();
  fixtures.bots[0].writableDirs = ['C:/Data/Reports'];
  fixtures.groups = [
    {
      id: 'grp-5c',
      name: '代码审阅群',
      members: [{ botId: 'bot-whale' }],
      unread: false,
    },
  ];

  let reviewItems = [
    {
      uid: 'item-review-1',
      number: 11,
      title: '完成安全合入改动',
      status: 'review',
      dispatchId: 'disp-review-1',
      repoPath: 'C:/Repo/App',
      worktreePath: 'C:/Repo/.worktrees/w1',
      branchName: 'bot/fix-cas',
      targetRef: 'main',
      activeReview: {
        reviewUid: 'rev-1',
        dispatchId: 'disp-review-1',
        worktreePath: 'C:/Repo/.worktrees/w1',
        summary: 'Reviewed files',
        kind: 'code',
        phase: 'pending',
        candidateOid: '1111111111111111111111111111111111111111',
        candidateDigest: 'git-tree:2222222222222222222222222222222222222222',
        expectedOid: '3333333333333333333333333333333333333333',
        targetKey: 'C:/Repo/App::main',
      },
      updatedAt: Date.now(),
    },
    {
      uid: 'item-review-2',
      number: 12,
      title: '待放弃实验分支',
      status: 'review',
      dispatchId: 'disp-review-2',
      repoPath: 'C:/Repo/App',
      worktreePath: 'C:/Repo/.worktrees/w2',
      branchName: 'bot/exp-discard',
      activeReview: {
        reviewUid: 'rev-2', phase: 'pending', kind: 'code', dispatchId: 'disp-review-2',
        branchName: 'bot/exp-discard', worktreePath: 'C:/Repo/.worktrees/w2',
        targetKey: 'C:/Repo/App::main', candidateOid: 'a'.repeat(40),
      },
      updatedAt: Date.now(),
    },
    {
      uid: 'item-report', number: 14, title: '调研结论', status: 'review', updatedAt: Date.now(),
      activeReview: { reviewUid: 'rev-report', phase: 'pending', kind: 'report', summary: 'Three samples' },
    },
    {
      uid: 'item-parked-1',
      botId: 'bot-whale',
      number: 13,
      title: '跨机任务等待节点恢复',
      status: 'parked',
      parkedReason: 'node_offline',
      parkedDeadline: Date.now() + 3600_000,
      updatedAt: Date.now(),
    },
  ];

  const fetchImpl = async (url, init = {}) => {
    if (!String(url).endsWith('/dsh-bots/rpc')) {
      return { ok: true, status: 200, json: async () => ({ ok: true, result: {} }), text: async () => '<svg></svg>' };
    }
    const body = init.body ? JSON.parse(String(init.body)) : {};
    rpcCalls.push(body);
    const { method, params = {} } = body;

    if (method === 'bots.list') {
      return { ok: true, status: 200, json: async () => ({ ok: true, result: fixtures }) };
    }
    if (method === 'bots.update') {
      const nextDirs = params.patch?.writableDirs ?? params.writableDirs;
      if (Array.isArray(nextDirs) && nextDirs.some((d) => /git-repo/i.test(d))) {
        return {
          ok: false,
          status: 400,
          statusText: 'Bad Request',
          json: async () => ({
            ok: false,
            error: {
              code: 'writable_dir_inside_git_repo',
              message: 'Directory is inside a Git repository and rejected by write fence',
            },
          }),
        };
      }
      const target = fixtures.bots.find((b) => b.id === (params.botId ?? params.id));
      if (target && Array.isArray(nextDirs)) {
        target.writableDirs = [...nextDirs];
      }
      return { ok: true, status: 200, json: async () => ({ ok: true, result: { bot: target } }) };
    }
    if (method === 'bots.items.owner.list' || method === 'bots.groups.items') {
      return { ok: true, status: 200, json: async () => ({ ok: true, result: { items: reviewItems } }) };
    }
    if (method === 'bots.groups.read') {
      return { ok: true, status: 200, json: async () => ({ ok: true, result: { group: fixtures.groups[0], messages: [], hasMore: false } }) };
    }
    if (method === 'bots.work.diff' || method === 'bots.taskDeck.work.diff') {
      return {
        ok: true,
        status: 200,
        json: async () => ({
          ok: true,
          result: {
            ok: true,
            reviewUid: 'rev-1', itemUid: 'item-review-1', dispatchId: params.dispatchId ?? 'disp-review-1',
            diff: 'diff --git a/src/a.js b/src/a.js\n+export const safe = true;',
            files: [{ path: 'src/a.js', status: 'M', additions: 1, deletions: 0 }],
            sourceRef: '1111111111111111111111111111111111111111',
            sourceTreeOid: '2222222222222222222222222222222222222222',
            candidateOid: '1111111111111111111111111111111111111111',
            treeOid: '2222222222222222222222222222222222222222',
            targetOid: '3333333333333333333333333333333333333333',
            clean: true,
            mergePreview: { clean: true, summary: 'Fast-forward clean' },
          },
        }),
      };
    }
    if (method === 'bots.work.merge' || method === 'bots.taskDeck.work.merge') {
      reviewItems = reviewItems.map((it) => (it.uid === params.itemUid ? { ...it, status: 'done' } : it));
      return { ok: true, status: 200, json: async () => ({ ok: true, result: { ok: true, merged: true } }) };
    }
    if (method === 'bots.work.discard' || method === 'bots.taskDeck.work.discard') {
      reviewItems = reviewItems.map((it) => (it.uid === params.itemUid ? { ...it, status: 'canceled' } : it));
      return { ok: true, status: 200, json: async () => ({ ok: true, result: { ok: true, discarded: true } }) };
    }
    if (method === 'bots.projects.list') {
      return { ok: true, status: 200, json: async () => ({ ok: true, result: { projects: [] } }) };
    }
    if (method === 'bots.budget.usage') {
      return { ok: true, status: 200, json: async () => ({ ok: true, result: { costUsd: 0 } }) };
    }
    return {
      ok: true,
      status: 200,
      json: async () => ({ ok: true, result: { items: [], automations: [], requests: [], suggestions: [] } }),
    };
  };

  const pickedPaths = ['C:/Data/PickedNotes'];
  dom.window.shell = {
    pickWorkspaceDirectory: async () => pickedPaths.shift() ?? null,
  };

  const globalValues = {
    window: dom.window,
    document: dom.window.document,
    navigator: dom.window.navigator,
    localStorage: dom.window.localStorage,
    EventSource: FakeEventSource,
    fetch: fetchImpl,
  };
  const savedGlobals = Object.fromEntries(
    Object.keys(globalValues).map((k) => [k, Object.getOwnPropertyDescriptor(globalThis, k)]),
  );
  for (const [k, v] of Object.entries(globalValues)) {
    Object.defineProperty(globalThis, k, { configurable: true, writable: true, value: v });
  }

  let spec = null;
  dom.window.__ModuleLoader__ = { load: (entry) => { spec = entry; } };
  dom.window.EventSource = FakeEventSource;
  dom.window.fetch = fetchImpl;

  vm.runInNewContext(
    fs.readFileSync(CLIENT_FILE, 'utf8'),
    {
      window: dom.window,
      document: dom.window.document,
      navigator: dom.window.navigator,
      localStorage: dom.window.localStorage,
      EventSource: FakeEventSource,
      fetch: fetchImpl,
      setTimeout: dom.window.setTimeout.bind(dom.window),
      clearTimeout: dom.window.clearTimeout.bind(dom.window),
      setInterval: dom.window.setInterval.bind(dom.window),
      clearInterval: dom.window.clearInterval.bind(dom.window),
      AbortController,
      URL,
      URLSearchParams,
      Event: dom.window.Event,
      CustomEvent: dom.window.CustomEvent,
      HTMLTextAreaElement: dom.window.HTMLTextAreaElement,
      HTMLInputElement: dom.window.HTMLInputElement,
      console,
    },
    { filename: CLIENT_FILE },
  );

  const pluginExports = spec.factory((id) => {
    if (id === 'react') return React;
    if (id === 'react/jsx-runtime') return ReactJsxRuntime;
    if (id === 'react-dom') return ReactDOM;
    if (id === 'react-dom/client') return { createRoot };
    return {};
  });

  const disposers = [];
  const host = makeHarnessCtx({ disposers });
  pluginExports.apply(host.ctx);

  const slotComp = (pred) => host.registrations.find((r) => pred(r.decl))?.component;
  const SettingsPageComp = slotComp((d) => d.name === 'main' && d.key === 'dsh-bots:settings');
  const SidebarComp = slotComp((d) => d.name === 'sidebar.sections.before');
  const GroupRoomComp = slotComp((d) => d.name === 'main' && d.key === 'dsh-bots:group');
  const DelegateToolComp = slotComp((d) => d.name === 'tool.call.toolview' && d.key === 'bot_delegate');
  assert.ok(DelegateToolComp, 'bot_delegate inline toolview must be registered');
  assert.equal(slotComp((d) => d.name === 'sidebar.right.pane.tab'), undefined);

  const root = createRoot(dom.window.document.querySelector('main'));
  t.after(async () => {
    await act(async () => root.unmount());
    for (const d of disposers.splice(0).reverse()) d?.();
    for (const es of eventSources) if (!es.closed) es.close();
    dom.window.close();
    for (const [k, desc] of Object.entries(savedGlobals)) {
      if (desc) Object.defineProperty(globalThis, k, desc);
      else delete globalThis[k];
    }
  });

  const flush = async () => {
    for (let i = 0; i < 6; i += 1) {
      await act(async () => { await new Promise((r) => setImmediate(r)); });
    }
  };
  const setInputVal = async (input, val) => {
    await act(async () => {
      const setter = Object.getOwnPropertyDescriptor(dom.window.HTMLInputElement.prototype, 'value').set;
      setter.call(input, val);
      input.dispatchEvent(new dom.window.Event('input', { bubbles: true }));
      const propsKey = Object.keys(input).find((k) => k.startsWith('__reactProps$'));
      if (propsKey && typeof input[propsKey]?.onChange === 'function') {
        input[propsKey].onChange({ target: input, currentTarget: input });
      }
    });
    await flush();
  };

  // 1. Bot Settings -> Computer subpage -> BotWritableDirsSection, plus BotDelegateToolView inline Worktree CAS Review Cards & Group parked badge.
  await act(async () => {
    root.render(h('div', null,
      h(SettingsPageComp, {}),
      h(SidebarComp, { wide: true }),
      h(GroupRoomComp, {}),
      h('section', { id: 'delegate-review-1' }, h(DelegateToolComp, {
        phase: 'result',
        callId: 'call-wt-1',
        toolName: 'bot_delegate',
        sessionId: 'sess-whale-home',
        botId: 'bot-whale',
        block: {
          result: JSON.stringify({
            ok: true,
            childId: 'child-wt-1',
            dispatchId: 'disp-review-1',
            description: '完成安全合入改动',
            isolation: 'worktree',
            worktree: {
              path: 'C:/Repo/.worktrees/w1',
              branch: 'bot/fix-cas',
              repoRoot: 'C:/Repo/App',
              baseCommit: '3333333333333333333333333333333333333333',
              status: 'ready',
            },
          }),
        },
      })),
      h('section', { id: 'delegate-review-2' }, h(DelegateToolComp, {
        phase: 'result',
        callId: 'call-wt-2',
        toolName: 'bot_delegate',
        sessionId: 'sess-whale-home',
        botId: 'bot-whale',
        block: {
          result: JSON.stringify({
            ok: true,
            childId: 'child-wt-2',
            dispatchId: 'disp-review-2',
            description: '待放弃实验分支',
            isolation: 'worktree',
            worktree: {
              path: 'C:/Repo/.worktrees/w2',
              branch: 'bot/exp-discard',
              repoRoot: 'C:/Repo/App',
              baseCommit: '3333333333333333333333333333333333333333',
              status: 'ready',
            },
          }),
        },
      })),
    ));
  });
  await flush();

  const doc = dom.window.document;
  const computerRow = doc.querySelector('[data-settings-subpage-row="computer"]');
  assert.ok(computerRow, 'BotSettingsView must list computer subpage');
  await act(async () => { computerRow.click(); });
  await flush();

  const wdSection = doc.querySelector('[data-dsh-bots-writable-dirs="bot-whale"]');
  assert.ok(wdSection, 'BotComputerSubpage must mount BotWritableDirsSection');
  assert.ok(
    wdSection.querySelector('[data-dsh-bots-writable-dir-item="C:/Data/Reports"]'),
    'existing writableDirs must render',
  );

  // Add a valid non-Git directory via input + Add button.
  const wdInput = wdSection.querySelector('[data-dsh-bots-writable-dirs-input]');
  const wdAddBtn = wdSection.querySelector('[data-dsh-bots-writable-dirs-add]');
  await setInputVal(wdInput, 'C:/Data/Docs');
  await act(async () => { wdAddBtn.click(); });
  await flush();
  assert.ok(
    rpcCalls.some((c) => c.method === 'bots.update' && c.params?.patch?.writableDirs?.includes('C:/Data/Docs')),
    'adding writableDir must invoke bots.update with patch.writableDirs',
  );
  assert.ok(wdSection.querySelector('[data-dsh-bots-writable-dir-item="C:/Data/Docs"]'));

  // Browse button picks a folder via window.shell.pickWorkspaceDirectory.
  const wdBrowseBtn = wdSection.querySelector('[data-dsh-bots-writable-dirs-browse]');
  assert.ok(wdBrowseBtn, 'Browse button must render when shell.pickWorkspaceDirectory exists');
  await act(async () => { wdBrowseBtn.click(); });
  await flush();
  assert.ok(wdSection.querySelector('[data-dsh-bots-writable-dir-item="C:/Data/PickedNotes"]'));

  // Adding a Git repository path surfaces backend write-fence rejection reason inline.
  await setInputVal(wdInput, 'C:/Code/git-repo');
  await act(async () => { wdAddBtn.click(); });
  await flush();
  const wdErr = wdSection.querySelector('[data-dsh-bots-writable-dirs-error]');
  assert.ok(wdErr, 'backend rejection must display inline error alert');
  assert.match(wdErr.textContent || '', /Git repository.*write fence/i);
  assert.equal(wdSection.querySelector('[data-dsh-bots-writable-dir-item="C:/Code/git-repo"]'), null);

  // Removing a directory calls bots.update without that path.
  const wdRemoveBtn = wdSection.querySelector('[data-dsh-bots-writable-dir-remove="C:/Data/Docs"]');
  assert.ok(wdRemoveBtn);
  await act(async () => { wdRemoveBtn.click(); });
  await flush();
  assert.equal(wdSection.querySelector('[data-dsh-bots-writable-dir-item="C:/Data/Docs"]'), null);

  // 2. Group Room floating workbench parked badge & BotDelegateToolView inline Worktree Diff / Merge / Discard CAS actions.
  const grp5cCard = [...doc.querySelectorAll('.dsh-bots-card > button.dsh-bots-split-row-primary')]
    .find((btn) => (btn.textContent || '').includes('代码审阅群'));
  assert.ok(grp5cCard);
  await act(async () => { grp5cCard.click(); });
  await flush();
  const grp5cWbBtn = doc.querySelector('[data-dsh-bots-group-workbench-toggle="true"]');
  assert.ok(grp5cWbBtn);
  await act(async () => { grp5cWbBtn.click(); });
  await flush();

  const parkedBadge = doc.querySelector('[data-dsh-bots-parked-badge]');
  assert.ok(parkedBadge, 'parked item must render [已挂起] badge');
  assert.match(parkedBadge.textContent || '', /已挂起/);

  const expandReview1Btn = doc.querySelector('#delegate-review-1 .dsh-td-card-action-accent');
  assert.ok(expandReview1Btn, 'completed worktree bot_delegate must render Review toggle button');
  await act(async () => { expandReview1Btn.click(); });
  await flush();

  const reviewCard1 = doc.querySelector('#delegate-review-1 [data-bot-worktree-review]');
  assert.ok(reviewCard1, 'expanding Review must render inline BotWorktreeReviewCard');
  const diffBtn = reviewCard1.querySelector('[data-worktree-action="diff"]');
  const mergeBtn = reviewCard1.querySelector('[data-worktree-action="merge"]');
  const discardBtn1 = reviewCard1.querySelector('[data-worktree-action="discard"]');
  assert.ok(diffBtn && mergeBtn && discardBtn1, 'worktree review card must render Diff, Merge, and Discard buttons');

  // Auto-loaded diff via bots.taskDeck.work.diff renders diff content immediately.
  const diffCall = rpcCalls.find((c) => c.method === 'bots.taskDeck.work.diff' && c.params?.dispatchId === 'disp-review-1');
  assert.ok(diffCall, 'expanding review card must invoke bots.taskDeck.work.diff');
  assert.match(reviewCard1.textContent || '', /export const safe = true;/);

  // Click Approve & Merge -> confirmation modal -> bots.taskDeck.work.merge with CAS refs.
  await act(async () => { mergeBtn.click(); });
  await flush();
  const mergeConfirmBtn = doc.querySelector('[role="alertdialog"] .dsh-bots-modal-footer button[data-variant="primary"]');
  assert.ok(mergeConfirmBtn, 'Approve & Merge must open confirmation dialog');
  await act(async () => { mergeConfirmBtn.click(); });
  await flush();
  const mergeCall = rpcCalls.find((c) => c.method === 'bots.taskDeck.work.merge' && c.params?.dispatchId === 'disp-review-1');
  assert.ok(mergeCall, 'confirming Approve & Merge must invoke bots.taskDeck.work.merge');
  assert.equal(mergeCall.params.sourceRef, '1111111111111111111111111111111111111111');
  assert.equal(mergeCall.params.expectedSourceTreeOid, '2222222222222222222222222222222222222222');
  assert.equal(mergeCall.params.expectedTargetOid, '3333333333333333333333333333333333333333');

  // Click Discard Changes on second worktree review card -> danger confirmation -> bots.taskDeck.work.discard.
  const expandReview2Btn = doc.querySelector('#delegate-review-2 .dsh-td-card-action-accent');
  assert.ok(expandReview2Btn);
  await act(async () => { expandReview2Btn.click(); });
  await flush();
  const reviewCard2 = doc.querySelector('#delegate-review-2 [data-bot-worktree-review]');
  assert.ok(reviewCard2);
  const discardBtn2 = reviewCard2.querySelector('[data-worktree-action="discard"]');
  await act(async () => { discardBtn2.click(); });
  await flush();
  assert.equal(
    rpcCalls.find((c) => c.method === 'bots.taskDeck.work.discard' && c.params?.dispatchId === 'disp-review-2'),
    undefined,
    'clicking Discard Changes must require confirmation before invoking bots.taskDeck.work.discard',
  );
  const discardConfirmBtn = doc.querySelector('[role="alertdialog"] .dsh-bots-modal-footer button[data-variant="danger"]');
  assert.ok(discardConfirmBtn, 'Discard Changes must open danger confirmation dialog');
  await act(async () => { discardConfirmBtn.click(); });
  await flush();
  const discardCall = rpcCalls.find((c) => c.method === 'bots.taskDeck.work.discard' && c.params?.dispatchId === 'disp-review-2');
  assert.ok(discardCall, 'confirming Discard Changes must invoke bots.taskDeck.work.discard');
  assert.equal(discardCall.params.branchName, 'bot/exp-discard');
});

domTest('sidebar display mode toggle (list/icons), visible-list reorder with hidden paused bots, and icon-mode drag/menu/subchats', async (t, createDom) => {
  const dom = createDom('<!doctype html><html><head></head><body><main></main></body></html>', {
    url: 'http://localhost:3456/',
  });
  const eventSources = [];
  const rpcCalls = [];
  const openedSessions = [];
  const FakeEventSource = createFakeEventSourceClass(eventSources);

  const now = Date.now();
  const fixtures = {
    botsEnabled: true,
    botSidebarView: { sortBy: 'manual', displayMode: 'list', hidePausedBots: true, hideSleepingWorkers: false },
    bots: [
      {
        id: 'bot-a',
        name: '剁椒鱼头',
        avatar: 'mascot:whale-blue',
        avatarColor: '#e0f2fe',
        chatSessionId: 'sess-a-home',
        homeSessionId: 'sess-a-home',
        sidebarOrder: 0,
        lastActiveAt: now,
        createdAt: now - 3000,
      },
      {
        id: 'bot-paused-mid',
        name: '休眠鱼',
        avatar: 'mascot:whale-indigo',
        paused: true,
        chatSessionId: 'sess-paused-home',
        homeSessionId: 'sess-paused-home',
        sidebarOrder: 1,
        lastActiveAt: now - 1000,
        createdAt: now - 2000,
      },
      {
        id: 'bot-c',
        name: '清蒸大肥鱼',
        avatar: 'mascot:whale-coral',
        chatSessionId: 'sess-c-home',
        homeSessionId: 'sess-c-home',
        sidebarOrder: 2,
        lastActiveAt: now - 500,
        createdAt: now - 1000,
      },
    ],
    groups: [],
    needsYou: {},
    chatsByBot: {
      'bot-a': {
        botId: 'bot-a',
        chats: [
          { chatId: 'sess-a-home', sessionId: 'sess-a-home', origin: 'home', closed: false, running: [], finished: [] },
          { chatId: 'sess-a-look', sessionId: 'sess-a-look', origin: 'automation', title: 'Look Around', closed: false, running: [], finished: [], lastActiveAt: now - 60000 },
        ],
      },
    },
    models: [],
  };

  const fetchImpl = async (url, init = {}) => {
    if (!String(url).endsWith('/dsh-bots/rpc')) {
      return { ok: true, status: 200, json: async () => ({ ok: true, result: {} }), text: async () => '<svg></svg>' };
    }
    const body = init.body ? JSON.parse(String(init.body)) : {};
    rpcCalls.push(body);
    let result = { ok: true };
    if (body.method === 'bots.list') {
      result = fixtures;
    } else if (body.method === 'bots.settings.set') {
      if (body.params?.botSidebarView) {
        fixtures.botSidebarView = { ...fixtures.botSidebarView, ...body.params.botSidebarView };
      }
      result = { ok: true, botSidebarView: fixtures.botSidebarView };
    } else if (body.method === 'bots.update') {
      const target = fixtures.bots.find((b) => b.id === body.params?.botId);
      if (target && typeof body.params?.sidebarOrder === 'number') {
        target.sidebarOrder = body.params.sidebarOrder;
      }
      result = { ok: true, bot: target };
    } else if (body.method === 'bots.openChat') {
      const target = fixtures.bots.find((b) => b.id === body.params?.botId);
      result = { ok: true, sessionId: target?.chatSessionId ?? 'sess-a-home' };
    }
    return { ok: true, status: 200, json: async () => ({ ok: true, result }) };
  };

  const globalValues = {
    window: dom.window,
    document: dom.window.document,
    navigator: dom.window.navigator,
    localStorage: dom.window.localStorage,
    EventSource: FakeEventSource,
    fetch: fetchImpl,
  };
  const savedGlobals = Object.fromEntries(
    Object.keys(globalValues).map((k) => [k, Object.getOwnPropertyDescriptor(globalThis, k)]),
  );
  for (const [k, v] of Object.entries(globalValues)) {
    Object.defineProperty(globalThis, k, { configurable: true, writable: true, value: v });
  }

  let spec = null;
  dom.window.__ModuleLoader__ = { load: (entry) => { spec = entry; } };
  dom.window.EventSource = FakeEventSource;
  dom.window.fetch = fetchImpl;

  vm.runInNewContext(
    fs.readFileSync(CLIENT_FILE, 'utf8'),
    {
      window: dom.window,
      document: dom.window.document,
      navigator: dom.window.navigator,
      localStorage: dom.window.localStorage,
      EventSource: FakeEventSource,
      fetch: fetchImpl,
      setTimeout: dom.window.setTimeout.bind(dom.window),
      clearTimeout: dom.window.clearTimeout.bind(dom.window),
      setInterval: dom.window.setInterval.bind(dom.window),
      clearInterval: dom.window.clearInterval.bind(dom.window),
      AbortController,
      URL,
      URLSearchParams,
      Event: dom.window.Event,
      CustomEvent: dom.window.CustomEvent,
      HTMLTextAreaElement: dom.window.HTMLTextAreaElement,
      HTMLInputElement: dom.window.HTMLInputElement,
      console,
    },
    { filename: CLIENT_FILE },
  );

  const pluginExports = spec.factory((id) => {
    if (id === 'react') return React;
    if (id === 'react/jsx-runtime') return ReactJsxRuntime;
    if (id === 'react-dom') return ReactDOM;
    if (id === 'react-dom/client') return { createRoot };
    return {};
  });

  const disposers = [];
  const registrations = [];
  const declared = new Set(ALL_SLOT_SPECS);
  const ctx = {
    locale: { register: () => () => {}, getLocale: () => ({ active: 'zh-CN' }), subscribe: () => () => {} },
    layout: {
      selectPanel: () => {},
      panelInfo: {
        getSnapshot: () => ({ activePanelId: null }),
        subscribe: () => () => {},
      },
    },
    settingsNavigation: { open: () => {}, close: () => {} },
    sessions: {
      list: { getSnapshot: () => ({ byId: {} }), subscribe: () => () => {} },
      open: (sid) => { openedSessions.push(sid); },
    },
    uiWorkspace: {
      openSession: (sid) => { openedSessions.push(sid); },
    },
    sidebarRight: {
      openTab: () => {},
      openTabIn: () => true,
      isExpanded: () => true,
      toggleExpanded: () => {},
    },
    sidebarRightTabs: { register: () => () => {} },
    slots: {
      spec: (n) => (declared.has(n) ? {} : undefined),
      subscribe: () => () => {},
      inject: (_n, fn) => fn(),
      register: (decl, component) => { registrations.push({ decl, component }); return () => {}; },
    },
    inject: (_d, cb) => { cb(ctx); return () => {}; },
    effect: (fn) => { const d = fn(); if (typeof d === 'function') disposers.push(d); return () => d?.(); },
  };

  pluginExports.apply(ctx);
  const SidebarComp = registrations.find((r) => r.decl.name === 'sidebar.sections.before')?.component;
  assert.ok(SidebarComp, 'sidebar.sections.before slot must be registered');

  const root = createRoot(dom.window.document.querySelector('main'));
  t.after(async () => {
    await act(async () => { root.unmount(); });
    for (const d of disposers) d();
    for (const [k, desc] of Object.entries(savedGlobals)) {
      if (desc) Object.defineProperty(globalThis, k, desc);
      else delete globalThis[k];
    }
    dom.window.close();
  });

  const doc = dom.window.document;
  const flush = () => act(async () => { await new Promise((r) => setTimeout(r, 60)); });
  await act(async () => {
    root.render(React.createElement(SidebarComp, { wide: true }));
  });
  await flush();

  // Verify disabled styling for .dsh-bots-icon-btn and removal of .dsh-bots-card-reorder-group in injected CSS.
  const injectedCss = [...doc.querySelectorAll('style')].map((s) => s.textContent || '').join('\n');
  assert.match(injectedCss, /\.dsh-bots-icon-btn:disabled/, 'icon buttons must define :disabled style');
  assert.match(injectedCss, /\.dsh-bots-icon-btn:hover:not\(:disabled\)/, 'icon button hover must exclude :disabled');
  assert.doesNotMatch(injectedCss, /\.dsh-bots-card-reorder-group/, 'removed inline reorder group selector must not remain in CSS');

  // 1. With hidePausedBots=true, only bot-a and bot-c are visible; moving bot-a down skips hidden bot-paused-mid and swaps with bot-c.
  assert.equal(doc.querySelector('.dsh-bots-card-reorder-group'), null, 'inline reorder arrows must not render');
  const cards = [...doc.querySelectorAll('.dsh-bots-card')];
  assert.equal(cards.length, 2, 'hidePausedBots must hide middle paused bot');
  const firstCardPrimary = cards[0].querySelector('button.dsh-bots-split-row-primary');
  rpcCalls.length = 0;
  await act(async () => {
    firstCardPrimary.dispatchEvent(new dom.window.KeyboardEvent('keydown', { key: 'ArrowDown', altKey: true, bubbles: true }));
  });
  await flush();
  const reorderUpdates = rpcCalls.filter((c) => c.method === 'bots.update' && typeof c.params?.sidebarOrder === 'number');
  assert.deepEqual(
    reorderUpdates.map((c) => [c.params.botId, c.params.sidebarOrder]),
    [['bot-paused-mid', 0], ['bot-c', 1], ['bot-a', 2]],
    'moving first visible bot down must place it immediately after next visible bot (skipping hidden paused bot)',
  );

  // 2. Switch display mode from List -> Icons via OptionsPopover and verify persistence + Expand all hidden in icon mode.
  const optionsTrigger = doc.querySelector('[data-dsh-bots-trigger="options"]');
  await act(async () => { optionsTrigger.click(); });
  await flush();
  assert.ok(
    [...doc.querySelectorAll('[data-dsh-bots-popover="options"] [role="menuitem"]')].some((el) => /折叠全部|展开全部/.test(el.textContent || '')),
    'list mode with sub-chats must show expand/collapse all menu item',
  );
  const iconsRadio = doc.querySelector('[data-dsh-bots-popover="options"] [data-dsh-bots-display-mode="icons"]');
  assert.ok(iconsRadio, 'OptionsPopover must render Icons display mode radio');
  rpcCalls.length = 0;
  await act(async () => { iconsRadio.click(); });
  await flush();
  const settingsUpdate = rpcCalls.find((c) => c.method === 'bots.settings.set' && c.params?.botSidebarView?.displayMode === 'icons');
  assert.ok(settingsUpdate, 'clicking Icons must persist botSidebarView.displayMode="icons"');

  // Reopen OptionsPopover to confirm expand/collapse all is hidden in icon mode, then dismiss.
  if (!doc.querySelector('[data-dsh-bots-popover="options"]')) {
    await act(async () => { optionsTrigger.click(); });
    await flush();
  }
  assert.equal(
    [...doc.querySelectorAll('[data-dsh-bots-popover="options"] [role="menuitem"]')].some((el) => /折叠全部|展开全部/.test(el.textContent || '')),
    false,
    'icon mode must hide list-only expand/collapse all menu item',
  );
  await act(async () => {
    doc.dispatchEvent(new dom.window.KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
  });
  await flush();

  // 3. Icon grid renders only visible bots (filter honored), click switches bot and reveals active bot's sub-chats (Look Around).
  const iconGrid = doc.querySelector('.dsh-bots-icon-grid[data-display-mode="icons"]');
  assert.ok(iconGrid, 'icons mode must render .dsh-bots-icon-grid');
  const iconTiles = [...iconGrid.querySelectorAll('.dsh-bots-icon-tile')];
  assert.equal(iconTiles.length, 2, 'icons mode must respect hidePausedBots filter');
  const botATile = iconTiles.find((el) => (el.textContent || '').includes('剁椒鱼头'));
  const botCTile = iconTiles.find((el) => (el.textContent || '').includes('清蒸大肥鱼'));
  assert.ok(botATile && botCTile, 'both visible bots must render icon tiles');

  // Click bot-a icon tile to activate it and show its active sub-chat section (Look Around).
  await act(async () => { botATile.querySelector('.dsh-bots-icon-tile-primary').click(); });
  await flush();
  assert.ok(openedSessions.includes('sess-a-home'), 'clicking icon tile must open bot home session');
  const subchatPanel = doc.querySelector('.dsh-bots-icon-active-subchats');
  assert.ok(subchatPanel, 'active bot with sub-chats must expose compact sub-chat panel under icon grid');
  assert.match(subchatPanel.textContent || '', /Look Around/, 'sub-chat panel must display Look Around entry');

  // 4. Icon mode supports context menu (with Move up/down) and drag-and-drop reorder.
  const tileMoreBtn = botATile.querySelector('.dsh-bots-icon-tile-more');
  assert.ok(tileMoreBtn, 'icon tile must render action menu button');
  await act(async () => { tileMoreBtn.click(); });
  await flush();
  const tileMenu = doc.querySelector('[role="menu"]');
  assert.ok(tileMenu, 'clicking icon tile more button must open BotContextMenu');
  assert.ok(
    [...tileMenu.querySelectorAll('[role="menuitem"]')].some((el) => /上移|Move up/.test(el.textContent || '')),
    'icon tile BotContextMenu must preserve Move up/down in manual sort',
  );
  await act(async () => {
    doc.dispatchEvent(new dom.window.KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
  });
  await flush();

  // Drag bot-a tile onto bot-c tile (left half -> before bot-c) and verify bots.update sidebarOrder RPCs.
  rpcCalls.length = 0;
  const botCWrap = botCTile.closest('.dsh-bots-icon-tile-wrap');
  botCWrap.getBoundingClientRect = () => ({ left: 0, top: 0, width: 64, height: 64, right: 64, bottom: 64 });
  await act(async () => {
    botATile.dispatchEvent(new dom.window.Event('dragstart', { bubbles: true }));
  });
  await act(async () => {
    const dragOver = new dom.window.MouseEvent('dragover', { bubbles: true, cancelable: true, clientX: 4, clientY: 16 });
    botCWrap.dispatchEvent(dragOver);
  });
  await act(async () => {
    const drop = new dom.window.MouseEvent('drop', { bubbles: true, cancelable: true, clientX: 4, clientY: 16 });
    botCWrap.dispatchEvent(drop);
  });
  await flush();
  const dragUpdates = rpcCalls.filter((c) => c.method === 'bots.update' && typeof c.params?.sidebarOrder === 'number');
  assert.deepEqual(
    dragUpdates.map((c) => [c.params.botId, c.params.sidebarOrder]),
    [['bot-paused-mid', 0], ['bot-a', 1], ['bot-c', 2]],
    'drag-and-drop in icon mode must reorder bots via bots.update sidebarOrder',
  );
});

domTest('Kickoff error UX: non-blocking dock, quota details, model switch retry, edit & resend, dismiss & sidebar semantics', async (t, createDom) => {
  const dom = createDom('<!doctype html><html><head></head><body><main></main><div data-dsh-composer="true"><textarea id="composer-input"></textarea></div></body></html>', {
    url: 'http://localhost:3123/',
    pretendToBeVisual: true,
  });

  const eventSources = [];
  const rpcCalls = [];
  const prefillEvents = [];
  let openedSettingsTab = null;
  let retryDeferred = null;
  let nextRetryResponse = { ok: false, error: 'request', errorMessage: '上游连接超时' };

  const FakeEventSource = createFakeEventSourceClass(eventSources);

  const botKickoffFailed = {
    id: 'bot-dep-fish',
    name: '依赖升级鱼',
    avatar: 'mascot:W1',
    avatarColor: '#c7f0db',
    purpose: '扫描过时与存在漏洞的依赖包，按优先级分批建议升级',
    firstRun: true,
    chatSessionId: 'sess-dep-home',
    homeSessionId: 'sess-dep-home',
    dotState: 'failed',
    unread: true,
    kickoff: {
      status: 'failed',
      step: 'first-message',
      failure: 'quota',
      error: 'quota',
      errorCode: 'RATE_LIMIT',
      errorMessage: 'openKodo 7 天额度已用尽',
      errorDetail: 'HTTP 429 weekly_credit_limit: refills at Dec 23 01:10 UTC',
      retryAfterMs: 510333000,
      prompt: '扫描过时与存在漏洞的依赖包，按优先级分批建议升级',
      attemptId: 'bot-kickoff-attempt-1',
      sessionId: 'sess-dep-home',
      updatedAt: 1734405885000,
    },
  };

  const fixtures = {
    bots: [botKickoffFailed],
    groups: [],
    needsYou: {},
    chatsByBot: {
      'bot-dep-fish': {
        chats: [{ chatId: 'sess-dep-home', sessionId: 'sess-dep-home', origin: 'home', title: 'Home Chat' }],
      },
    },
    models: [
      { id: 'magpie/openkodo-flash', provider: 'magpie', model: 'openkodo-flash', label: 'openKodo Flash', default: true },
      { id: 'deepseek/deepseek-chat', provider: 'deepseek', model: 'deepseek-chat', label: 'DeepSeek Chat', default: false },
    ],
  };

  const fetchImpl = async (url, init = {}) => {
    if (!String(url).endsWith('/dsh-bots/rpc')) {
      return { ok: true, status: 200, json: async () => ({ ok: true, result: {} }), text: async () => '<svg></svg>' };
    }
    const body = init.body ? JSON.parse(String(init.body)) : {};
    rpcCalls.push(body);
    let result = { ok: true };
    if (body.method === 'bots.list') {
      result = {
        ...fixtures,
        bots: fixtures.bots.map((b) => ({ ...b, kickoff: b.kickoff ? { ...b.kickoff } : null })),
      };
    } else if (body.method === 'bots.kickoff.retry') {
      if (retryDeferred) {
        result = await retryDeferred.promise;
        retryDeferred = null;
      } else {
        result = nextRetryResponse;
      }
    } else if (body.method === 'bots.kickoff.dismiss') {
      result = { ok: true };
    }
    return { ok: true, status: 200, json: async () => ({ ok: true, result }) };
  };

  const globalValues = {
    window: dom.window,
    document: dom.window.document,
    navigator: dom.window.navigator,
    localStorage: dom.window.localStorage,
    sessionStorage: dom.window.sessionStorage,
    EventSource: FakeEventSource,
    fetch: fetchImpl,
    CustomEvent: dom.window.CustomEvent,
  };
  const savedGlobals = Object.fromEntries(
    Object.keys(globalValues).map((k) => [k, Object.getOwnPropertyDescriptor(globalThis, k)]),
  );
  for (const [k, v] of Object.entries(globalValues)) {
    Object.defineProperty(globalThis, k, { configurable: true, writable: true, value: v });
  }

  let spec = null;
  dom.window.__ModuleLoader__ = { load: (entry) => { spec = entry; } };
  dom.window.EventSource = FakeEventSource;
  dom.window.fetch = fetchImpl;
  dom.window.addEventListener('dsh-bots:prefill-chat-draft', (ev) => {
    prefillEvents.push(ev.detail);
  });

  vm.runInNewContext(
    fs.readFileSync(CLIENT_FILE, 'utf8'),
    {
      window: dom.window,
      document: dom.window.document,
      navigator: dom.window.navigator,
      localStorage: dom.window.localStorage,
      sessionStorage: dom.window.sessionStorage,
      EventSource: FakeEventSource,
      fetch: fetchImpl,
      setTimeout: dom.window.setTimeout.bind(dom.window),
      clearTimeout: dom.window.clearTimeout.bind(dom.window),
      setInterval: dom.window.setInterval.bind(dom.window),
      clearInterval: dom.window.clearInterval.bind(dom.window),
      AbortController,
      URL,
      URLSearchParams,
      Event: dom.window.Event,
      CustomEvent: dom.window.CustomEvent,
      HTMLTextAreaElement: dom.window.HTMLTextAreaElement,
      HTMLInputElement: dom.window.HTMLInputElement,
      console,
    },
    { filename: CLIENT_FILE },
  );

  const pluginExports = spec.factory((id) => {
    if (id === 'react') return React;
    if (id === 'react/jsx-runtime') return ReactJsxRuntime;
    if (id === 'react-dom') return ReactDOM;
    if (id === 'react-dom/client') return { createRoot };
    return {};
  });

  const disposers = [];
  const registrations = [];
  const declared = new Set(ALL_SLOT_SPECS);
  const useSessions = (selector) => selector({
    byId: {
      'sess-dep-home': { id: 'sess-dep-home', retainedBy: { mainView: 1 } },
    },
  });
  const ctx = {
    locale: { register: () => () => {}, getLocale: () => ({ active: 'zh-CN' }), subscribe: () => () => {} },
    layout: {
      selectPanel: () => {},
      panelInfo: { getSnapshot: () => ({ activePanelId: null }), subscribe: () => () => {} },
    },
    settingsNavigation: { open: (tab) => { openedSettingsTab = tab; }, close: () => {} },
    sessions: {
      list: {
        getSnapshot: () => ({ byId: { 'sess-dep-home': { id: 'sess-dep-home', retainedBy: { mainView: 1 } } } }),
        subscribe: () => () => {},
      },
      open: () => {},
    },
    uiWorkspace: { openSession: () => {} },
    sidebarRight: { openTab: () => {}, openTabIn: () => true, isExpanded: () => true, toggleExpanded: () => {} },
    sidebarRightTabs: { register: () => () => {} },
    slots: {
      spec: (n) => (declared.has(n) ? {} : undefined),
      subscribe: () => () => {},
      inject: (_n, fn) => fn(),
      register: (decl, component) => { registrations.push({ decl, component }); return () => {}; },
    },
    inject: (_d, cb) => { cb(ctx); return () => {}; },
    effect: (fn) => { const d = fn(); if (typeof d === 'function') disposers.push(d); return () => d?.(); },
  };

  pluginExports.apply(ctx);
  const SidebarComp = registrations.find((r) => r.decl.name === 'sidebar.sections.before')?.component;
  const FrameComp = registrations.find((r) => r.decl.name === 'conversation.hero.frame')?.component;
  assert.ok(SidebarComp && FrameComp, 'sidebar and conversation.hero.frame slots must be registered');

  const root = createRoot(dom.window.document.querySelector('main'));
  t.after(async () => {
    await act(async () => { root.unmount(); });
    for (const d of disposers) d();
    for (const [k, desc] of Object.entries(savedGlobals)) {
      if (desc) Object.defineProperty(globalThis, k, desc);
      else delete globalThis[k];
    }
    dom.window.close();
  });

  const h = React.createElement;
  const flush = (ms = 60) => act(async () => { await new Promise((r) => setTimeout(r, ms)); });
  const renderTree = () => h('div', null,
    h(SidebarComp, { wide: true }),
    h(FrameComp, { useSessions }, h('div', { id: 'underlying-chat-log' }, '真实会话内容与红字报错')),
  );

  await act(async () => { root.render(renderTree()); });
  await flush();

  const doc = dom.window.document;

  // 1. Failed state renders non-blocking dock above underlying chat, NOT fullscreen overlay, with quota error details.
  assert.ok(doc.querySelector('.dsh-bots-first-dock[data-dsh-bots-first-surface="dock"]'), 'failed kickoff must render in non-blocking top dock');
  assert.equal(doc.querySelector('.dsh-bots-first-overlay'), null, 'failed kickoff must NOT render fullscreen blur overlay');
  assert.ok(doc.querySelector('#underlying-chat-log'), 'underlying chat messages must remain visible');
  const firstCard = doc.querySelector('.dsh-bots-first-card[data-dsh-bots-first="failed"]');
  assert.ok(firstCard, 'failed kickoff card must render');
  assert.equal(firstCard.querySelector('.dsh-bots-avatar-dot[data-state="failed"]'), null, 'card avatar must not hardcode duplicate failed red dot');
  assert.match(firstCard.textContent || '', /当前模型额度已用尽/, 'quota failure must show quota title');
  assert.match(firstCard.textContent || '', /openKodo 7 天额度已用尽/, 'errorMessage must be displayed');
  assert.equal(firstCard.querySelector('[data-dsh-bots-first-error-code]')?.textContent, 'RATE_LIMIT');
  assert.equal(firstCard.querySelector('[data-dsh-bots-first-retry-after]')?.textContent, '6 天后重置', 'retryAfterMs must format cleanly without extra space');

  // Toggle technical details disclosure.
  const detailsToggle = firstCard.querySelector('[data-dsh-bots-first-details-toggle]');
  assert.ok(detailsToggle, 'errorDetail must expose collapsible technical details toggle');
  assert.equal(firstCard.querySelector('[data-dsh-bots-first-detail-pre]'), null, 'technical details must be collapsed by default');
  await act(async () => { detailsToggle.click(); });
  await flush();
  assert.match(firstCard.querySelector('[data-dsh-bots-first-detail-pre]')?.textContent || '', /HTTP 429 weekly_credit_limit/, 'expanded details must show errorDetail');

  // 2. Sidebar card shows error tone subtitle and accessible red dot semantics.
  const sidebarLine = doc.querySelector('.dsh-bots-card-line[data-tone="error"]');
  assert.ok(sidebarLine, 'sidebar card must show error tone subtitle when kickoff failed');
  assert.match(sidebarLine.textContent || '', /当前模型额度已用尽/, 'sidebar subtitle must describe kickoff failure');
  const sidebarDot = doc.querySelector('.dsh-bots-card .dsh-bots-avatar-dot[data-state="failed"]');
  assert.ok(sidebarDot, 'sidebar avatar must show failed dot');
  assert.ok(sidebarDot.getAttribute('aria-label') && sidebarDot.getAttribute('title'), 'avatar failed dot must carry aria-label and title');

  // 3. Select alternate model, verify aria-busy + double-click guard + error feedback on ok:false.
  const modelSelect = firstCard.querySelector('select.dsh-bots-select');
  assert.ok(modelSelect, 'quota failure must render model selector when models are available');
  await act(async () => {
    const desc = Object.getOwnPropertyDescriptor(dom.window.HTMLSelectElement.prototype, 'value');
    desc.set.call(modelSelect, 'deepseek/deepseek-chat');
    modelSelect.dispatchEvent(new dom.window.Event('change', { bubbles: true }));
  });
  await flush();

  const retryBtn = firstCard.querySelector('[data-dsh-bots-first-retry]');
  assert.match(retryBtn.textContent || '', /切换并重试/, 'selecting alternate model must switch CTA to switch & retry');

  rpcCalls.length = 0;
  let resolveRetry;
  retryDeferred = { promise: new Promise((resolve) => { resolveRetry = resolve; }) };
  await act(async () => {
    retryBtn.click();
    retryBtn.click(); // re-entrancy attempt
  });
  assert.equal(retryBtn.disabled, true, 'retry button must be disabled while in flight');
  assert.equal(retryBtn.getAttribute('aria-busy'), 'true', 'retry button must set aria-busy="true" while retrying');
  assert.match(retryBtn.textContent || '', /重试中/, 'retry button label must indicate retrying state');

  await act(async () => {
    resolveRetry(nextRetryResponse);
  });
  await flush();
  const retryRpcs = rpcCalls.filter((c) => c.method === 'bots.kickoff.retry');
  assert.equal(retryRpcs.length, 1, 're-entrancy guard must block duplicate concurrent retry RPCs');
  assert.deepEqual(retryRpcs[0].params.model, { provider: 'deepseek', model: 'deepseek-chat' }, 'retry RPC must include switched model route');
  assert.match(
    doc.querySelector('[data-dsh-bots-first-retry-error]')?.textContent || '',
    /上游连接超时/,
    'ok:false retry response must surface errorMessage in alert banner',
  );

  // 4. Collapse into compact single-line recovery bar with quick retry button.
  const collapseBtn = firstCard.querySelector('button[aria-label="收起"]');
  assert.ok(collapseBtn, 'card must render collapse button');
  await act(async () => { collapseBtn.click(); });
  await flush();
  assert.equal(doc.querySelector('.dsh-bots-first-card')?.getAttribute('data-collapsed'), 'true', 'clicking collapse must switch card to compact bar');
  assert.ok(doc.querySelector('[data-dsh-bots-first-quick-retry]'), 'collapsed recovery bar must keep quick retry action');

  // Expand back and test Edit & resend -> dispatches prefill event + calls bots.kickoff.dismiss.
  await act(async () => { doc.querySelector('button[aria-label="展开"]').click(); });
  await flush();
  rpcCalls.length = 0;
  const editBtn = doc.querySelector('[data-dsh-bots-first-edit]');
  assert.ok(editBtn, 'card with prompt must render Edit & resend button');
  await act(async () => { editBtn.click(); });
  await flush();
  assert.equal(prefillEvents.length, 1, 'Edit & resend must dispatch dsh-bots:prefill-chat-draft');
  assert.equal(prefillEvents[0].text, botKickoffFailed.kickoff.prompt, 'prefill event must carry original kickoff prompt');
  assert.equal(doc.querySelector('#composer-input')?.value, botKickoffFailed.kickoff.prompt, 'main composer textarea must receive prefilled kickoff prompt');
  assert.ok(
    rpcCalls.some((c) => c.method === 'bots.kickoff.dismiss' && c.params?.botId === 'bot-dep-fish' && c.params?.attemptId === 'bot-kickoff-attempt-1'),
    'dismissing failed card must call bots.kickoff.dismiss with botId and attemptId',
  );
  assert.equal(doc.querySelector('.dsh-bots-first-card'), null, 'dismissed kickoff attempt must hide card');

  // 5. New attemptId on same bot must reappear; busy failure renders View latest CTA; Escape dismisses.
  fixtures.bots[0] = {
    ...botKickoffFailed,
    kickoff: {
      ...botKickoffFailed.kickoff,
      failure: 'busy',
      error: 'busy',
      errorCode: 'EDIT_STALE',
      errorMessage: '会话已有新消息',
      attemptId: 'bot-kickoff-attempt-2',
    },
  };
  await act(async () => {
    eventSources[eventSources.length - 1].emit('bots:changed', { data: JSON.stringify({ botIds: ['bot-dep-fish'], kinds: ['bot', 'status'] }) });
  });
  await flush(250);
  const busyCard = doc.querySelector('.dsh-bots-first-card[data-dsh-bots-first-failure="busy"]');
  assert.ok(busyCard, 'new attemptId must render even after earlier attempt was dismissed');
  assert.ok(busyCard.querySelector('[data-dsh-bots-first-view-latest]'), 'busy failure must expose View latest messages primary button');

  // Escape must NOT dismiss the kickoff card when a foreground dialog or menu is open.
  rpcCalls.length = 0;
  const fakeModal = doc.createElement('div');
  fakeModal.setAttribute('role', 'dialog');
  fakeModal.setAttribute('aria-modal', 'true');
  doc.body.appendChild(fakeModal);
  await act(async () => {
    doc.dispatchEvent(new dom.window.KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
  });
  await flush();
  assert.ok(doc.querySelector('.dsh-bots-first-card[data-dsh-bots-first-failure="busy"]'), 'Escape while modal dialog is open must not dismiss kickoff card');
  assert.equal(rpcCalls.filter((c) => c.method === 'bots.kickoff.dismiss').length, 0, 'Escape while modal dialog is open must not call bots.kickoff.dismiss');
  fakeModal.remove();

  const fakeMenu = doc.createElement('div');
  fakeMenu.className = 'dsh-bots-pmenu';
  fakeMenu.setAttribute('role', 'menu');
  doc.body.appendChild(fakeMenu);
  await act(async () => {
    doc.dispatchEvent(new dom.window.KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
  });
  await flush();
  assert.ok(doc.querySelector('.dsh-bots-first-card[data-dsh-bots-first-failure="busy"]'), 'Escape while dropdown menu is open must not dismiss kickoff card');
  assert.equal(rpcCalls.filter((c) => c.method === 'bots.kickoff.dismiss').length, 0, 'Escape while dropdown menu is open must not call bots.kickoff.dismiss');
  fakeMenu.remove();

  rpcCalls.length = 0;
  await act(async () => {
    doc.dispatchEvent(new dom.window.KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
  });
  await flush();
  assert.equal(doc.querySelector('.dsh-bots-first-card'), null, 'Escape key must dismiss failed card');
  assert.ok(rpcCalls.some((c) => c.method === 'bots.kickoff.dismiss' && c.params?.attemptId === 'bot-kickoff-attempt-2'));

  // 6. Running kickoff starts in overlay, and clicking collapse immediately moves it to non-blocking dock (removes overlay).
  fixtures.bots[0] = {
    ...botKickoffFailed,
    kickoff: {
      status: 'running',
      step: 'first-message',
      attemptId: 'bot-kickoff-attempt-3',
      sessionId: 'sess-dep-home',
    },
  };
  await act(async () => {
    eventSources[eventSources.length - 1].emit('bots:changed', { data: JSON.stringify({ botIds: ['bot-dep-fish'], kinds: ['bot', 'status'] }) });
  });
  await flush(250);
  assert.ok(doc.querySelector('.dsh-bots-first-overlay[data-dsh-bots-first-surface="overlay"]'), 'running kickoff starts in overlay');
  await act(async () => { doc.querySelector('.dsh-bots-first-card button[aria-label="收起"]').click(); });
  await flush();
  assert.equal(doc.querySelector('.dsh-bots-first-overlay'), null, 'collapsing running kickoff must remove fullscreen overlay');
  assert.ok(doc.querySelector('.dsh-bots-first-dock[data-dsh-bots-first-surface="dock"]'), 'collapsing running kickoff must dock compact bar at top');
  assert.equal(openedSettingsTab, null);
});

domTest('multi-host deduplication shows one avatar badge per bot in the sidebar and tabs and supports switching hosts', async (t, createDom) => {
  const dom = createDom('<!doctype html><html><head></head><body><div id="mount"></div></body></html>', {
    url: 'http://localhost:3123/',
    pretendToBeVisual: true,
  });
  const doc = dom.window.document;
  const eventSources = [];
  const rpcCalls = [];
  const switchCalls = [];
  const FakeEventSource = createFakeEventSourceClass(eventSources);

  const cloudTargetKey = realCloudTargetKey('conn_primary', 'spc_cloud_1');
  dom.window.shell = {
    cloudV2: {
      getState: async () => ({
        signedIn: true,
        connections: [{ connectionId: 'conn_primary', kind: 'primary-cloud', spaceId: 'spc_cloud_1' }],
        devices: [],
      }),
      onStateChanged: () => () => {},
      listTargets: async () => ([
        { targetKey: cloudTargetKey, connectionId: 'conn_primary', kind: 'primary-cloud', spaceId: 'spc_cloud_1', displayName: 'Wisle 云端' },
      ]),
      transferStart: async (payload) => {
        switchCalls.push(payload);
        return { ok: true, opId: 'op_bot_1', state: 'SWITCHING' };
      },
    },
  };

  const fetchImpl = async (url, init = {}) => {
    const rawUrl = String(url);
    const body = init.body ? JSON.parse(String(init.body)) : {};
    rpcCalls.push({ url: rawUrl, body });
    return {
      ok: true,
      status: 200,
      statusText: 'OK',
      headers: new Headers(),
      json: async () => ({
        ok: true,
        result: {
          botsEnabled: true,
          bots: [
            {
              id: 'bot-duojiao',
              name: '剁椒',
              purpose: '云端常驻',
              activeHostKind: 'primary-cloud',
              spaceId: 'spc_cloud_1',
              target: { kind: 'primary-cloud', targetKey: cloudTargetKey, spaceId: 'spc_cloud_1', displayName: 'Wisle 云端' },
              chatSessionId: 'ses_cld_duojiao',
              homeSessionId: 'ses_cld_duojiao',
            },
            {
              id: 'bot-local',
              name: '本机鱼',
              purpose: '本地运行',
              activeHostKind: 'local',
              target: { kind: 'local', targetKey: 'local', displayName: '本机' },
              chatSessionId: 'ses_loc_only',
            },
          ],
          chatsByBot: {},
          groups: [],
          needsYou: {},
        },
      }),
    };
  };

  const spec = { current: null };
  const prevWin = global.window;
  const prevDoc = global.document;
  const prevES = global.EventSource;
  const prevFetch = global.fetch;
  global.window = dom.window;
  global.document = doc;
  global.EventSource = FakeEventSource;
  global.fetch = fetchImpl;
  dom.window.__ModuleLoader__ = { load: (entry) => { spec.current = entry; } };
  dom.window.EventSource = FakeEventSource;
  dom.window.fetch = fetchImpl;
  dom.window.innerWidth = 1400;
  dom.window.innerHeight = 900;

  vm.runInNewContext(
    fs.readFileSync(CLIENT_FILE, 'utf8'),
    {
      window: dom.window,
      document: doc,
      localStorage: dom.window.localStorage,
      EventSource: FakeEventSource,
      fetch: fetchImpl,
      AbortController,
      Headers,
      setTimeout,
      clearTimeout,
      setInterval,
      clearInterval,
      URL,
      URLSearchParams,
      console,
    },
    { filename: CLIENT_FILE },
  );

  const pluginExports = spec.current.factory((id) => {
    if (id === 'react') return React;
    if (id === 'react/jsx-runtime') return ReactJsxRuntime;
    if (id === 'react-dom') return ReactDOM;
    if (id === 'react-dom/client') return { createRoot };
    return {};
  });

  const disposers = [];
  const harness = makeHarnessCtx({ disposers });
  pluginExports.apply(harness.ctx);
  const Sidebar = harness.registrations.find((r) => r.decl.name === 'sidebar.sections.before').component;

  const root = createRoot(doc.getElementById('mount'));
  t.after(() => {
    act(() => { root.unmount(); });
    for (const d of disposers.splice(0).reverse()) d?.();
    for (const es of eventSources) if (!es.closed) es.close();
    global.window = prevWin;
    global.document = prevDoc;
    global.EventSource = prevES;
    global.fetch = prevFetch;
    dom.window.close();
  });

  const flush = async (ms = 60) => {
    await act(async () => { await new Promise((r) => setTimeout(r, ms)); });
    await settle();
  };

  const TabLeading = harness.registrations.find((r) => r.decl.name === 'shell.titlebar.tabs.leading').component;
  await act(async () => {
    root.render(h('div', null,
      h(Sidebar, { wide: true }),
      h('section', { id: 'cloud-tab' }, h(TabLeading, { sessionId: 'ses_cld_duojiao' })),
      h('section', { id: 'unrelated-local-tab' }, h(TabLeading, { sessionId: 'ses_unrelated' })),
    ));
  });
  await flush(120);
  assert.equal(doc.querySelector('#cloud-tab [data-host-badge="primary-cloud"] svg')?.getAttribute('width'), '10');
  assert.equal(doc.querySelector('#unrelated-local-tab')?.children.length, 0);

  // 1. Renders exactly 2 cards: only the cloud bot carries an avatar badge; local bot stays a clean avatar.
  const cards = [...doc.querySelectorAll('.dsh-bots-card')];
  assert.equal(cards.length, 2, 'must render exactly 2 cards (剁椒 + 本机鱼)');

  const duojiaoCard = cards.find((c) => c.textContent.includes('剁椒'));
  const localCard = cards.find((c) => c.textContent.includes('本机鱼'));
  assert.ok(duojiaoCard, 'cloud bot card must exist');
  assert.ok(localCard, 'local bot card must exist');

  const cloudBadge = duojiaoCard.querySelector('.dsh-bots-avatar-wrap [data-host-badge="primary-cloud"]');
  assert.ok(cloudBadge, 'cloud bot must show restrained primary-cloud micro-badge');
  assert.equal(cloudBadge.querySelector('svg')?.getAttribute('width'), '13');
  assert.equal(duojiaoCard.querySelectorAll('[data-host-badge]').length, 1);
  assert.equal(localCard.querySelector('[data-host-badge]'), null, 'local bot card must not render any host badge node');
  assert.equal(localCard.querySelector('.dsh-bots-avatar-host'), null);
  const localCardAvatarWrap = localCard.querySelector('.dsh-bots-avatar-wrap');
  assert.ok(localCardAvatarWrap);
  assert.equal(localCardAvatarWrap.style.width, '28px', 'removing badge must not change avatar layout width');
  assert.equal(localCardAvatarWrap.hasAttribute('data-host-mark'), false);

  // 2. Right-clicking local bot exposes "移至云端" which delegates to Cloud v2 transferStart
  await act(async () => {
    localCard.dispatchEvent(new dom.window.MouseEvent('contextmenu', { bubbles: true, clientX: 120, clientY: 120 }));
  });
  await flush(30);
  const switchMenuItem = doc.querySelector('[data-bot-action="switch-host"]');
  assert.ok(switchMenuItem, 'context menu must expose unified host switch item');
  assert.equal(switchMenuItem.getAttribute('data-target-kind'), 'primary-cloud');
  assert.match(switchMenuItem.textContent, /移至云端/);

  await act(async () => { switchMenuItem.click(); });
  await flush(60);
  assert.equal(switchCalls.length, 1);
  assert.equal(switchCalls[0].entityKind, 'bot');
  assert.equal(switchCalls[0].entityId, 'bot-local');
  assert.equal(switchCalls[0].dstTarget.connectionId, 'conn_primary');
});

domTest('Phase 3 BotSidebarCard renders restrained takeover and reconcile status indicators without cluttering clean local cards', async (t, createDom) => {
  const dom = createDom('<!doctype html><html><body><div id="mount"></div></body></html>', {
    url: 'http://127.0.0.1:41998/',
    pretendToBeVisual: true,
  });
  const doc = dom.window.document;
  const eventSources = [];

  class FakeEventSource {
    constructor(url) { this.url = url; this.closed = false; eventSources.push(this); }
    addEventListener() {}
    close() { this.closed = true; }
  }

  dom.window.shell = {
    cloudV2: {
      getState: async () => ({ signedIn: true, connections: [], devices: [] }),
      onStateChanged: () => () => {},
      transferStart: async () => ({ ok: true, state: 'SWITCHING' }),
    },
  };

  const cloudP3TargetKey = realCloudTargetKey('conn_p3', 'spc_p3');
  const fetchImpl = async () => ({
    ok: true,
    status: 200,
    statusText: 'OK',
    headers: new Headers(),
    json: async () => ({
      ok: true,
      result: {
        botsEnabled: true,
        bots: [
          {
            id: 'bot-taken-over',
            name: '接管云鱼',
            activeHostKind: 'primary-cloud',
            spaceId: 'spc_p3',
            target: { kind: 'primary-cloud', targetKey: cloudP3TargetKey, spaceId: 'spc_p3', displayName: 'Wisle 云端' },
            hostState: 'taken_over',
            chatSessionId: 'ses_cld_to',
          },
          {
            id: 'bot-reconcile',
            name: '对账云鱼',
            activeHostKind: 'primary-cloud',
            spaceId: 'spc_p3',
            target: { kind: 'primary-cloud', targetKey: cloudP3TargetKey, spaceId: 'spc_p3', displayName: 'Wisle 云端' },
            hostState: 'reconcile_pending',
            pendingDraftCount: 2,
            pendingConflictCount: 1,
            pendingReconcileOutboundCount: 1,
            chatSessionId: 'ses_cld_rec',
          },
          {
            id: 'bot-clean-local',
            name: '纯净本机鱼',
            purpose: '日常本机助手',
            activeHostKind: 'local',
            target: { kind: 'local', targetKey: 'local', displayName: '本机' },
            hostState: 'active',
            chatSessionId: 'ses_loc_clean',
          },
        ],
        chatsByBot: {},
        groups: [],
        needsYou: {},
      },
    }),
  });

  const spec = { current: null };
  const prevWin = global.window;
  const prevDoc = global.document;
  const prevES = global.EventSource;
  const prevFetch = global.fetch;
  global.window = dom.window;
  global.document = doc;
  global.EventSource = FakeEventSource;
  global.fetch = fetchImpl;
  dom.window.__ModuleLoader__ = { load: (entry) => { spec.current = entry; } };
  dom.window.EventSource = FakeEventSource;
  dom.window.fetch = fetchImpl;

  vm.runInNewContext(
    fs.readFileSync(CLIENT_FILE, 'utf8'),
    {
      window: dom.window,
      document: doc,
      localStorage: dom.window.localStorage,
      EventSource: FakeEventSource,
      fetch: fetchImpl,
      AbortController,
      Headers,
      setTimeout,
      clearTimeout,
      setInterval,
      clearInterval,
      URL,
      URLSearchParams,
      console,
    },
    { filename: CLIENT_FILE },
  );

  const pluginExports = spec.current.factory((id) => {
    if (id === 'react') return React;
    if (id === 'react/jsx-runtime') return ReactJsxRuntime;
    if (id === 'react-dom') return ReactDOM;
    if (id === 'react-dom/client') return { createRoot };
    return {};
  });

  const disposers = [];
  const harness = makeHarnessCtx({ disposers });
  pluginExports.apply(harness.ctx);
  const Sidebar = harness.registrations.find((r) => r.decl.name === 'sidebar.sections.before').component;

  const root = createRoot(doc.getElementById('mount'));
  t.after(() => {
    act(() => { root.unmount(); });
    for (const d of disposers.splice(0).reverse()) d?.();
    for (const es of eventSources) if (!es.closed) es.close();
    global.window = prevWin;
    global.document = prevDoc;
    global.EventSource = prevES;
    global.fetch = prevFetch;
    dom.window.close();
  });

  await act(async () => { root.render(h(Sidebar, { wide: true })); });
  await act(async () => { await new Promise((r) => setTimeout(r, 120)); });
  await settle();

  const cards = [...doc.querySelectorAll('.dsh-bots-card')];
  assert.equal(cards.length, 3);

  const takenOverCard = cards.find((c) => c.textContent.includes('接管云鱼'));
  const reconcileCard = cards.find((c) => c.textContent.includes('对账云鱼'));
  const cleanLocalCard = cards.find((c) => c.textContent.includes('纯净本机鱼'));
  assert.ok(takenOverCard && reconcileCard && cleanLocalCard);

  assert.equal(takenOverCard.querySelector('[data-host-badge="primary-cloud"]')?.getAttribute('data-host-state'), 'taken_over');
  assert.equal(takenOverCard.querySelector('[data-reconcile-state]')?.getAttribute('data-reconcile-state'), 'taken_over');
  assert.match(takenOverCard.textContent, /云端接管/);

  assert.equal(reconcileCard.querySelector('[data-reconcile-state]')?.getAttribute('data-reconcile-state'), 'reconcile_pending');
  assert.match(reconcileCard.textContent, /外发待确认/);

  assert.equal(cleanLocalCard.querySelector('[data-host-badge]'), null);
  assert.equal(cleanLocalCard.querySelector('.dsh-bots-avatar-host'), null);
  assert.equal(cleanLocalCard.querySelector('[data-reconcile-state]'), null);
});

domTest('Teammate avatar badges render only for cloud bots, omit DOM on local and peer bots, and keep name layout and locale labels clean', async (t, createDom) => {
  const dom = createDom('<!doctype html><html><head></head><body><div id="mount"></div></body></html>', {
    url: 'http://localhost:3457/',
    pretendToBeVisual: true,
  });
  const doc = dom.window.document;
  const eventSources = [];
  const FakeEventSource = createFakeEventSourceClass(eventSources);
  const cloudTargetKey = realCloudTargetKey('conn_badge', 'spc_badge');

  dom.window.shell = {
    cloudV2: {
      getState: async () => ({ signedIn: true, connections: [], devices: [] }),
      onStateChanged: () => () => {},
    },
  };

  const now = Date.now();
  const fetchImpl = async (url, init = {}) => {
    const body = init.body ? JSON.parse(String(init.body)) : {};
    if (body.method === 'bots.list') {
      return {
        ok: true,
        status: 200,
        statusText: 'OK',
        headers: new Headers(),
        json: async () => ({
          ok: true,
          result: {
            botsEnabled: true,
            botSidebarView: { sortBy: 'manual', displayMode: 'icons', hidePausedBots: false, hideSleepingWorkers: false },
            bots: [
              {
                id: 'bot-local-winsync',
                name: 'WinSyncBot-Primary',
                activeHostKind: 'local',
                target: { kind: 'local', targetKey: 'local', displayName: '本机' },
                chatSessionId: 'ses_badge_loc1',
                homeSessionId: 'ses_badge_loc1',
                unread: true,
                sidebarOrder: 0,
                lastActiveAt: now,
                createdAt: now - 3000,
              },
              {
                id: 'bot-peer-syncwin',
                name: 'SyncWin12-Node',
                activeHostKind: 'peer-device',
                shareSource: 'live-peer',
                target: { kind: 'peer-device' },
                originMachineId: 'peer-machine-syncwin12',
                originHostName: 'SyncWin12',
                originPlatform: 'win32',
                chatSessionId: 'ses_badge_peer',
                homeSessionId: 'ses_badge_peer',
                sidebarOrder: 1,
                lastActiveAt: now - 1000,
                createdAt: now - 2000,
              },
              {
                id: 'bot-cloud-duojiao',
                name: '剁椒鱼头',
                activeHostKind: 'primary-cloud',
                spaceId: 'spc_badge',
                target: { kind: 'primary-cloud', targetKey: cloudTargetKey, spaceId: 'spc_badge', displayName: 'Wisle 云端' },
                chatSessionId: 'ses_badge_cld',
                homeSessionId: 'ses_badge_cld',
                unread: true,
                sidebarOrder: 2,
                lastActiveAt: now - 500,
                createdAt: now - 1000,
              },
            ],
            chatsByBot: {},
            groups: [],
            needsYou: {},
          },
        }),
      };
    }
    return { ok: true, status: 200, statusText: 'OK', headers: new Headers(), json: async () => ({ ok: true, result: {} }) };
  };

  const spec = { current: null };
  const prevWin = global.window;
  const prevDoc = global.document;
  const prevES = global.EventSource;
  const prevFetch = global.fetch;
  global.window = dom.window;
  global.document = doc;
  global.EventSource = FakeEventSource;
  global.fetch = fetchImpl;
  dom.window.__ModuleLoader__ = { load: (entry) => { spec.current = entry; } };
  dom.window.EventSource = FakeEventSource;
  dom.window.fetch = fetchImpl;
  dom.window.innerWidth = 1400;
  dom.window.innerHeight = 900;

  vm.runInNewContext(
    fs.readFileSync(CLIENT_FILE, 'utf8'),
    {
      window: dom.window,
      document: doc,
      localStorage: dom.window.localStorage,
      EventSource: FakeEventSource,
      fetch: fetchImpl,
      AbortController,
      Headers,
      setTimeout,
      clearTimeout,
      setInterval,
      clearInterval,
      URL,
      URLSearchParams,
      console,
    },
    { filename: CLIENT_FILE },
  );

  const pluginExports = spec.current.factory((id) => {
    if (id === 'react') return React;
    if (id === 'react/jsx-runtime') return ReactJsxRuntime;
    if (id === 'react-dom') return ReactDOM;
    if (id === 'react-dom/client') return { createRoot };
    return {};
  });

  let activeLocale = 'zh-CN';
  const localeListeners = new Set();
  const disposers = [];
  const harness = makeHarnessCtx({ disposers });
  harness.ctx.locale = {
    register: () => () => {},
    getLocale: () => ({ active: activeLocale }),
    subscribe: (listener) => { localeListeners.add(listener); return () => localeListeners.delete(listener); },
  };
  pluginExports.apply(harness.ctx);
  const Sidebar = harness.registrations.find((r) => r.decl.name === 'sidebar.sections.before').component;

  const root = createRoot(doc.getElementById('mount'));
  t.after(() => {
    act(() => { root.unmount(); });
    for (const d of disposers.splice(0).reverse()) d?.();
    for (const es of eventSources) if (!es.closed) es.close();
    global.window = prevWin;
    global.document = prevDoc;
    global.EventSource = prevES;
    global.fetch = prevFetch;
    dom.window.close();
  });

  const flush = async (ms = 60) => {
    await act(async () => { await new Promise((r) => setTimeout(r, ms)); });
    await settle();
  };

  await act(async () => { root.render(h(Sidebar, { wide: true })); });
  await flush(120);

  const tileByName = (name) => [...doc.querySelectorAll('.dsh-bots-icon-tile-primary')].find(
    (el) => el.querySelector('.dsh-bots-icon-tile-name')?.textContent === name,
  );

  const localTile = tileByName('WinSyncBot-Primary');
  const peerTile = tileByName('SyncWin12-Node');
  const cloudTile = tileByName('剁椒鱼头');
  assert.ok(localTile, 'local teammate icon tile must render');
  assert.ok(peerTile, 'peer teammate icon tile must render');
  assert.ok(cloudTile, 'cloud teammate icon tile must render');

  for (const tile of [localTile, peerTile]) {
    assert.equal(tile.querySelectorAll('[data-host-badge]').length, 0, 'local/peer tile must render zero badge nodes');
    assert.equal(tile.querySelector('.dsh-bots-avatar-host'), null, 'local/peer tile must not keep an empty badge wrapper');
    const wrap = tile.querySelector('.dsh-bots-avatar-wrap');
    assert.ok(wrap);
    assert.equal(wrap.hasAttribute('data-host-mark'), false, 'no host-mark dot offset when no host badge is rendered');
    assert.equal(wrap.style.width, '36px');
    assert.equal(wrap.style.height, '36px');
    assert.equal(wrap.querySelectorAll('svg').length, 0, 'local/peer avatar must not contain a laptop/cloud badge svg');
  }

  // Local status dot cutout stays at bottom-right (33px for size 36, inset 3) instead of shifting left for a badge.
  const localTileSurface = localTile.querySelector('.dsh-bots-avatar-tile');
  assert.ok(localTile.querySelector('.dsh-bots-avatar-dot'), 'local unread status dot still renders');
  assert.match(localTileSurface.getAttribute('style') || '', /at 33px 33px/, 'local dot cutout stays bottom-right');

  const cloudWrap = cloudTile.querySelector('.dsh-bots-avatar-wrap');
  assert.equal(cloudWrap.getAttribute('data-host-mark'), 'regular');
  const cloudBadge = cloudTile.querySelector('[data-host-badge="primary-cloud"]');
  assert.ok(cloudBadge, 'cloud bot tile renders cloud badge');
  assert.ok(cloudBadge.classList.contains('dsh-bots-avatar-host'));
  assert.equal(cloudBadge.querySelectorAll('svg').length, 1);
  assert.equal(cloudBadge.querySelector('svg')?.getAttribute('width'), '13');
  assert.match(cloudBadge.querySelector('svg path')?.getAttribute('d') || '', /^M6\.65 18\.75h11\.3/, 'badge svg must be cloud icon path');
  assert.match(cloudBadge.getAttribute('aria-label') || '', /云端/);
  assert.equal(cloudTile.querySelectorAll('[data-host-badge]').length, 1);
  assert.equal(cloudTile.querySelectorAll('svg path[d^="M20 16V7"], svg path[d^="M4.2 16.4"]').length, 0, 'no laptop icon anywhere in cloud tile');

  // Name label truncation styles and absolute badge placement ensure badge presence never changes name width.
  const botsCss = fs.readFileSync(
    path.join(__dirname, '..', '..', 'vendor', 'dsh-whale', 'src', 'client', 'styles', 'bots.css'),
    'utf8',
  );
  const nameRule = /\.dsh-bots-icon-tile-name\s*\{([^}]*)\}/.exec(botsCss)?.[1] ?? '';
  assert.match(nameRule, /max-width:\s*100%/, 'name label fills available tile width without shrinking');
  assert.match(nameRule, /text-overflow:\s*ellipsis/, 'long teammate names ellipsis cleanly');
  const badgeRule = /\.dsh-bots-avatar-host\s*\{([^}]*)\}/.exec(botsCss)?.[1] ?? '';
  assert.match(badgeRule, /position:\s*absolute/, 'cloud badge is out of flow and never squeezes sibling name labels');
  assert.match(badgeRule, /corner-shape:\s*round/, 'badge overlay keeps rounded geometry rather than a square box');

  // Locale switch: cloud badge aria label follows active locale, local/peer remain badge-free.
  await act(async () => {
    activeLocale = 'en-US';
    for (const listener of localeListeners) listener();
  });
  await flush(30);
  const cloudBadgeEn = tileByName('剁椒鱼头').querySelector('[data-host-badge="primary-cloud"]');
  assert.ok(cloudBadgeEn);
  assert.equal(cloudBadgeEn.getAttribute('aria-label'), 'Cloud sandbox');
  assert.equal(tileByName('WinSyncBot-Primary').querySelector('[data-host-badge]'), null);
  assert.equal(tileByName('SyncWin12-Node').querySelector('[data-host-badge]'), null);
});

domTest('DeleteBotConfirmDialog discards live conversation/storage drafts and preserves shell controls from modal inert', async (t, createDom) => {
  const botsCss = fs.readFileSync(
    path.join(__dirname, '..', '..', 'vendor', 'dsh-whale', 'src', 'client', 'styles', 'bots.css'),
    'utf8',
  );
  const backdropBlock = /\.dsh-bots-backdrop\s*\{([^}]*)\}/.exec(botsCss)?.[1] ?? '';
  assert.match(backdropBlock, /pointer-events:\s*auto\s*;/, '.dsh-bots-backdrop must explicitly declare pointer-events: auto');
  assert.match(backdropBlock, /-webkit-app-region:\s*no-drag\s*;/, '.dsh-bots-backdrop must explicitly declare -webkit-app-region: no-drag');

  // --- Scenario A: Harness conversation.input draft + attachments + localStorage + modal inert exclusion ---
  const dom = createDom(
      '<!doctype html><html><body>'
      + '<div id="app-root"><div id="mount"></div></div>'
      + '<div id="dshd-shell-controls"><button type="button" data-act="close">Close</button></div>'
      + '<div data-window-decoration=""></div>'
      + '<div data-dsh-toast-stack=""></div>'
      + '</body></html>',
      { url: 'http://127.0.0.1:4199/' },
    );
    const doc = dom.window.document;
    const appRoot = doc.getElementById('app-root');
    const shellControls = doc.getElementById('dshd-shell-controls');
    const windowDeco = doc.querySelector('[data-window-decoration]');
    const toastStack = doc.querySelector('[data-dsh-toast-stack]');
    // JSDOM does not define HTMLElement.prototype.inert by default; attach property so inert syncing is exercised.
    for (const el of [appRoot, shellControls, windowDeco, toastStack]) {
      el.inert = false;
    }

    const sessionId = 'ses_draft_bot_1';
    dom.window.localStorage.setItem(
      `dsh.conversation.${sessionId}`,
      JSON.stringify({ draft: '如果完全不能按形状挑，为什么是 29 个？', view: 'terminal' }),
    );
    dom.window.localStorage.setItem(
      `wisle.draft-images.v1.${sessionId}`,
      JSON.stringify([{ attachmentId: 'img-1', mediaType: 'image/png', bytes: 12, width: 4, height: 4 }]),
    );
    dom.window.localStorage.setItem(`custom.draft:${sessionId}`, 'leftover');
    dom.window.localStorage.setItem(`dsh.composer-draft-attachments-unloaded.${sessionId}`, '1');

    let liveDraft = '如果完全不能按形状挑，为什么是 29 个？';
    let liveAttachments = ['att-1'];
    const releasedAttachments = [];
    let focusCalls = 0;
    let deletedBotId = null;

    const bindingCtx = { sessionId };
    const sessionInput = {
      state: {
        getSnapshot: () => ({ draft: liveDraft, attachmentIds: [...liveAttachments] }),
      },
      setDraft: (next) => { liveDraft = next; },
      removeAttachment: (id) => {
        const prevLen = liveAttachments.length;
        liveAttachments = liveAttachments.filter((item) => item !== id);
        return liveAttachments.length !== prevLen;
      },
      pruneAttachments: (keep) => {
        const keepSet = new Set(keep);
        liveAttachments = liveAttachments.filter((id) => keepSet.has(id));
      },
      focus: () => { focusCalls += 1; },
    };
    const conversation = {
      input: {
        for: (actx) => (actx === bindingCtx ? sessionInput : undefined),
      },
      releaseDraftAttachment: (id) => { releasedAttachments.push(id); },
    };

    const eventSources = [];
    class FakeEventSource {
      constructor(url) {
        this.url = url;
        this.closed = false;
        this.listeners = new Map();
        eventSources.push(this);
      }
      addEventListener(type, fn) {
        if (!this.listeners.has(type)) this.listeners.set(type, new Set());
        this.listeners.get(type).add(fn);
      }
      removeEventListener(type, fn) { this.listeners.get(type)?.delete(fn); }
      close() { this.closed = true; }
    }

    const fetchImpl = async (_url, init) => {
      const body = JSON.parse(init?.body || '{}');
      let result = {};
      if (body.method === 'bots.list') {
        result = {
          botsEnabled: true,
          bots: [{
            id: 'bot-fish',
            name: '剁椒鱼头',
            purpose: '测试队友',
            activeHostKind: 'local',
            hostState: 'active',
            chatSessionId: sessionId,
            homeSessionId: sessionId,
            homePath: 'C:/tmp/bots/bot-fish',
          }],
          chatsByBot: {},
          groups: [],
          needsYou: {},
        };
      } else if (body.method === 'bots.delete') {
        deletedBotId = body.params?.botId ?? null;
        result = { ok: true, folderPath: 'C:/tmp/bots/bot-fish' };
      } else if (body.method === 'bots.chat.open') {
        result = { sessionId };
      }
      return {
        ok: true,
        status: 200,
        statusText: 'OK',
        headers: new Headers(),
        json: async () => ({ ok: true, result }),
      };
    };

    const spec = { current: null };
    const prevWin = global.window;
    const prevDoc = global.document;
    const prevES = global.EventSource;
    const prevFetch = global.fetch;
    global.window = dom.window;
    global.document = doc;
    global.EventSource = FakeEventSource;
    global.fetch = fetchImpl;
    dom.window.__ModuleLoader__ = { load: (entry) => { spec.current = entry; } };
    dom.window.EventSource = FakeEventSource;
    dom.window.fetch = fetchImpl;

    vm.runInNewContext(
      fs.readFileSync(CLIENT_FILE, 'utf8'),
      {
        window: dom.window,
        document: doc,
        localStorage: dom.window.localStorage,
        sessionStorage: dom.window.sessionStorage,
        EventSource: FakeEventSource,
        fetch: fetchImpl,
        AbortController,
        Headers,
        Event: dom.window.Event,
        CustomEvent: dom.window.CustomEvent,
        KeyboardEvent: dom.window.KeyboardEvent,
        setTimeout,
        clearTimeout,
        setInterval,
        clearInterval,
        URL,
        URLSearchParams,
        console,
      },
      { filename: CLIENT_FILE },
    );

    const pluginExports = spec.current.factory((id) => {
      if (id === 'react') return React;
      if (id === 'react/jsx-runtime') return ReactJsxRuntime;
      if (id === 'react-dom') return ReactDOM;
      if (id === 'react-dom/client') return { createRoot };
      return {};
    });

    const disposers = [];
    const harness = makeHarnessCtx({ disposers });
    harness.ctx.sessions.binding = (sid) => (sid === sessionId ? { ctx: bindingCtx } : undefined);
    const origGet = harness.ctx.get;
    harness.ctx.get = (key) => (key === 'conversation' ? conversation : origGet(key));

    pluginExports.apply(harness.ctx);
    const Sidebar = harness.registrations.find((r) => r.decl.name === 'sidebar.sections.before').component;
    const ModalHost = harness.registrations.find((r) => r.decl.name === 'shell.overlay').component;

    const root = createRoot(doc.getElementById('mount'));
    t.after(() => {
      act(() => { root.unmount(); });
      for (const d of disposers.splice(0).reverse()) d?.();
      for (const es of eventSources) if (!es.closed) es.close();
      global.window = prevWin;
      global.document = prevDoc;
      global.EventSource = prevES;
      global.fetch = prevFetch;
      dom.window.close();
    });

    await act(async () => {
      root.render(h(React.Fragment, null, h(Sidebar, { wide: true }), h(ModalHost)));
    });
    await act(async () => { await new Promise((r) => setTimeout(r, 80)); });
    await settle();

    // Open bot context menu -> Delete bot
    const moreBtn = doc.querySelector('.dsh-bots-card-more-btn');
    assert.ok(moreBtn, 'card more menu trigger must exist');
    await act(async () => { moreBtn.click(); });
    await settle();
    const deleteMenuItem = [...doc.querySelectorAll('[role="menuitem"]')].find(
      (el) => el.getAttribute('data-danger') === 'true' || /移除|删除|Delete/i.test(el.textContent || ''),
    );
    assert.ok(deleteMenuItem, 'delete menu item must exist');
    await act(async () => { deleteMenuItem.click(); });
    await settle();

    const alertDialog = doc.querySelector('[role="alertdialog"][aria-modal="true"]');
    assert.ok(alertDialog, 'DeleteBotConfirmDialog must open');
    assert.match(alertDialog.textContent, /有未保存草稿，无法删除/);

    // Verify modal background inert excludes shell controls, window decoration, and toast stack while hiding #app-root.
    assert.equal(appRoot.getAttribute('aria-hidden'), 'true');
    assert.equal(appRoot.inert, true);
    assert.equal(shellControls.getAttribute('aria-hidden'), null, '#dshd-shell-controls must stay accessible when modal is open');
    assert.equal(shellControls.inert, false, '#dshd-shell-controls must not become inert when modal is open');
    assert.equal(windowDeco.getAttribute('aria-hidden'), null);
    assert.equal(windowDeco.inert, false);
    assert.equal(toastStack.getAttribute('aria-hidden'), null);
    assert.equal(toastStack.inert, false);

    // Confirm button is initially disabled due to draft blocker.
    const getConfirmBtn = () => alertDialog.querySelector('.dsh-bots-modal-footer button[data-variant="danger"]');
    assert.equal(getConfirmBtn()?.disabled, true, 'Delete confirm button must be disabled while drafts exist');

    // Click "打开主对话": closes modal, opens bot home, and focuses main composer via conversation.input.focus().
    const openHomeBtn = [...alertDialog.querySelectorAll('button')].find((b) => /打开主会话/.test(b.textContent || ''));
    assert.ok(openHomeBtn, 'Open Home Chat button must exist');
    await act(async () => { openHomeBtn.click(); });
    await act(async () => { await new Promise((r) => setTimeout(r, 30)); });
    await settle();
    assert.equal(doc.querySelector('[role="alertdialog"]'), null, 'Open Home Chat must close dialog');
    assert.ok(focusCalls >= 1, 'Open Home Chat must focus main composer after modal closes');
    assert.equal(appRoot.getAttribute('aria-hidden'), null);
    assert.equal(appRoot.inert, false);

    // Re-open delete dialog and click "放弃这些本地草稿".
    await act(async () => { moreBtn.click(); });
    await settle();
    const deleteMenuItem2 = [...doc.querySelectorAll('[role="menuitem"]')].find(
      (el) => el.getAttribute('data-danger') === 'true' || /移除|删除|Delete/i.test(el.textContent || ''),
    );
    await act(async () => { deleteMenuItem2.click(); });
    await settle();

    const alertDialog2 = doc.querySelector('[role="alertdialog"][aria-modal="true"]');
    assert.ok(alertDialog2);
    const discardBtn = [...alertDialog2.querySelectorAll('button')].find((b) => /放弃本地草稿/.test(b.textContent || ''));
    assert.ok(discardBtn, 'Discard local drafts button must exist');
    await act(async () => { discardBtn.click(); });
    await settle();

    assert.equal(liveDraft, '', 'Discard must clear live conversation draft');
    assert.deepEqual(liveAttachments, [], 'Discard must clear live conversation draft attachments');
    assert.deepEqual(releasedAttachments, ['att-1'], 'Discard must release cleared draft attachments');
    assert.deepEqual(
      JSON.parse(dom.window.localStorage.getItem(`dsh.conversation.${sessionId}`)),
      { draft: '', view: 'terminal' },
      'Discard must clear persisted draft while preserving view preference',
    );
    assert.equal(dom.window.localStorage.getItem(`wisle.draft-images.v1.${sessionId}`), null);
    assert.equal(dom.window.localStorage.getItem(`custom.draft:${sessionId}`), null);
    assert.equal(alertDialog2.querySelector('[role="alert"]'), null, 'Draft blocker alert must disappear after discard');

    const confirmBtn2 = alertDialog2.querySelector('.dsh-bots-modal-footer button[data-variant="danger"]');
    assert.equal(confirmBtn2?.disabled, false, 'Delete confirm button must unlock immediately after discard');

    await act(async () => { confirmBtn2.click(); });
    await act(async () => { await new Promise((r) => setTimeout(r, 40)); });
    await settle();
    assert.equal(deletedBotId, 'bot-fish', 'Unlocked Delete button must execute bots.delete RPC');
    assert.equal(doc.querySelector('[role="alertdialog"]'), null, 'Delete confirmation dialog must close after deletion');
});

domTest('DeleteBotConfirmDialog falls back to DOM composer draft discard and focuses composer on Open Home Chat', async (t, createDom) => {
  // --- Scenario B: DOM fallback composer (without conversation service) ---
  const dom = createDom(
      '<!doctype html><html><body>'
      + '<div id="app-root">'
      + '<div id="mount"></div>'
      + '<main><div data-dsh-composer=""><div data-lexical-editor="true" contenteditable="true" tabindex="0">本地未发送草稿</div></div></main>'
      + '</div>'
      + '</body></html>',
      { url: 'http://127.0.0.1:4199/' },
    );
    const doc = dom.window.document;
    const composer = doc.querySelector('[data-lexical-editor="true"]');
    const sessionId = 'ses_dom_fallback_1';

    const eventSources = [];
    class FakeEventSource {
      constructor(url) { this.url = url; this.closed = false; eventSources.push(this); }
      addEventListener() {}
      removeEventListener() {}
      close() { this.closed = true; }
    }

    const fetchImpl = async (_url, init) => {
      const body = JSON.parse(init?.body || '{}');
      const result = body.method === 'bots.list'
        ? {
          botsEnabled: true,
          bots: [{
            id: 'bot-dom',
            name: 'DOM鱼',
            activeHostKind: 'local',
            hostState: 'active',
            chatSessionId: sessionId,
            homeSessionId: sessionId,
          }],
          chatsByBot: {},
          groups: [],
          needsYou: {},
        }
        : body.method === 'bots.chat.open'
          ? { sessionId }
          : {};
      return { ok: true, status: 200, statusText: 'OK', headers: new Headers(), json: async () => ({ ok: true, result }) };
    };

    const spec = { current: null };
    const prevWin = global.window;
    const prevDoc = global.document;
    const prevES = global.EventSource;
    const prevFetch = global.fetch;
    global.window = dom.window;
    global.document = doc;
    global.EventSource = FakeEventSource;
    global.fetch = fetchImpl;
    dom.window.__ModuleLoader__ = { load: (entry) => { spec.current = entry; } };
    dom.window.EventSource = FakeEventSource;
    dom.window.fetch = fetchImpl;

    vm.runInNewContext(
      fs.readFileSync(CLIENT_FILE, 'utf8'),
      {
        window: dom.window,
        document: doc,
        localStorage: dom.window.localStorage,
        sessionStorage: dom.window.sessionStorage,
        EventSource: FakeEventSource,
        fetch: fetchImpl,
        AbortController,
        Headers,
        Event: dom.window.Event,
        CustomEvent: dom.window.CustomEvent,
        KeyboardEvent: dom.window.KeyboardEvent,
        setTimeout,
        clearTimeout,
        setInterval,
        clearInterval,
        URL,
        URLSearchParams,
        console,
      },
      { filename: CLIENT_FILE },
    );

    const pluginExports = spec.current.factory((id) => {
      if (id === 'react') return React;
      if (id === 'react/jsx-runtime') return ReactJsxRuntime;
      if (id === 'react-dom') return ReactDOM;
      if (id === 'react-dom/client') return { createRoot };
      return {};
    });

    const disposers = [];
    const harness = makeHarnessCtx({ disposers });
    pluginExports.apply(harness.ctx);
    const Sidebar = harness.registrations.find((r) => r.decl.name === 'sidebar.sections.before').component;
    const ModalHost = harness.registrations.find((r) => r.decl.name === 'shell.overlay').component;

    const root = createRoot(doc.getElementById('mount'));
    t.after(() => {
      act(() => { root.unmount(); });
      for (const d of disposers.splice(0).reverse()) d?.();
      for (const es of eventSources) if (!es.closed) es.close();
      global.window = prevWin;
      global.document = prevDoc;
      global.EventSource = prevES;
      global.fetch = prevFetch;
      dom.window.close();
    });

    await act(async () => {
      root.render(h(React.Fragment, null, h(Sidebar, { wide: true }), h(ModalHost)));
    });
    await act(async () => { await new Promise((r) => setTimeout(r, 80)); });
    await settle();

    // Activate bot so state.activeSessionId === sessionId.
    const primaryCardBtn = doc.querySelector('.dsh-bots-card .dsh-bots-split-row-primary');
    assert.ok(primaryCardBtn);
    await act(async () => { primaryCardBtn.click(); });
    await act(async () => { await new Promise((r) => setTimeout(r, 40)); });
    await settle();

    const moreBtn = doc.querySelector('.dsh-bots-card-more-btn');
    await act(async () => { moreBtn.click(); });
    await settle();
    const deleteMenuItem = [...doc.querySelectorAll('[role="menuitem"]')].find(
      (el) => el.getAttribute('data-danger') === 'true' || /移除|删除|Delete/i.test(el.textContent || ''),
    );
    await act(async () => { deleteMenuItem.click(); });
    await settle();

    const alertDialog = doc.querySelector('[role="alertdialog"][aria-modal="true"]');
    assert.ok(alertDialog);
    assert.match(alertDialog.textContent, /主会话输入框存在未发送草稿/);

    // Click Open Home Chat -> closes modal and focuses the DOM composer.
    const openHomeBtn = [...alertDialog.querySelectorAll('button')].find((b) => /打开主会话/.test(b.textContent || ''));
    await act(async () => { openHomeBtn.click(); });
    await act(async () => { await new Promise((r) => setTimeout(r, 30)); });
    await settle();
    assert.equal(doc.activeElement, composer, 'Open Home Chat must focus DOM composer fallback');

    // Re-open delete dialog and click Discard -> clears DOM composer and unlocks confirm button.
    await act(async () => { moreBtn.click(); });
    await settle();
    const deleteMenuItem2 = [...doc.querySelectorAll('[role="menuitem"]')].find(
      (el) => el.getAttribute('data-danger') === 'true' || /移除|删除|Delete/i.test(el.textContent || ''),
    );
    await act(async () => { deleteMenuItem2.click(); });
    await settle();

    const alertDialog2 = doc.querySelector('[role="alertdialog"][aria-modal="true"]');
    const discardBtn = [...alertDialog2.querySelectorAll('button')].find((b) => /放弃本地草稿/.test(b.textContent || ''));
    await act(async () => { discardBtn.click(); });
    await settle();
    assert.equal(composer.textContent, '', 'DOM fallback discard must clear composer text');
    const confirmBtn = alertDialog2.querySelector('.dsh-bots-modal-footer button[data-variant="danger"]');
    assert.equal(confirmBtn?.disabled, false, 'Delete confirm button must unlock after DOM fallback discard');
});

domTest('BotGroupRoomView survives group deletion without React #300, DeleteGroupConfirmDialog unlocks on second open, and BotGroupDialog preserves edits across SSE refreshes', async (t, createDom) => {
  const dom = createDom('<!doctype html><html><body><div id="app-root"><div id="mount"></div></div></body></html>', {
    url: 'http://127.0.0.1:41992/',
    pretendToBeVisual: true,
  });
  const doc = dom.window.document;
  const eventSources = [];
  const FakeEventSource = createFakeEventSourceClass(eventSources);

  let groupsList = [
    {
      id: 'grp-1',
      name: '鱼群一',
      members: [{ botId: 'bot-a' }, { botId: 'bot-b' }],
      replyMode: { kind: 'all' },
      threads: [{ id: 'th-1', title: '默认话题' }],
    },
    {
      id: 'grp-2',
      name: '鱼群二',
      members: [{ botId: 'bot-a' }, { botId: 'bot-b' }],
      replyMode: { kind: 'all' },
      threads: [{ id: 'th-2', title: '默认话题' }],
    },
  ];

  const fetchImpl = async (_url, init) => {
    const body = JSON.parse(init?.body || '{}');
    let result = {};
    if (body.method === 'bots.list') {
      result = {
        botsEnabled: true,
        bots: [
          { id: 'bot-a', name: '测试甲', activeHostKind: 'local', hostState: 'active', chatSessionId: 'ses-a' },
          { id: 'bot-b', name: '测试乙', activeHostKind: 'local', hostState: 'active', chatSessionId: 'ses-b' },
        ],
        groups: groupsList.map((g) => ({ ...g, members: g.members.map((m) => ({ ...m })) })),
        chatsByBot: {},
        needsYou: {},
      };
    } else if (body.method === 'bots.groups.delete') {
      groupsList = groupsList.filter((g) => g.id !== body.params?.groupId);
      result = { deleted: true };
    } else if (body.method === 'bots.groups.get') {
      result = groupsList.find((g) => g.id === body.params?.groupId) ?? null;
    } else if (body.method === 'bots.groups.messages') {
      result = { messages: [], hasMore: false };
    }
    return {
      ok: true,
      status: 200,
      statusText: 'OK',
      headers: new Headers(),
      json: async () => ({ ok: true, result }),
    };
  };

  const spec = { current: null };
  const prevWin = global.window;
  const prevDoc = global.document;
  const prevES = global.EventSource;
  const prevFetch = global.fetch;
  global.window = dom.window;
  global.document = doc;
  global.EventSource = FakeEventSource;
  global.fetch = fetchImpl;
  dom.window.__ModuleLoader__ = { load: (entry) => { spec.current = entry; } };
  dom.window.EventSource = FakeEventSource;
  dom.window.fetch = fetchImpl;

  vm.runInNewContext(
    fs.readFileSync(CLIENT_FILE, 'utf8'),
    {
      window: dom.window,
      document: doc,
      localStorage: dom.window.localStorage,
      sessionStorage: dom.window.sessionStorage,
      EventSource: FakeEventSource,
      fetch: fetchImpl,
      AbortController,
      Headers,
      Event: dom.window.Event,
      CustomEvent: dom.window.CustomEvent,
      KeyboardEvent: dom.window.KeyboardEvent,
      MouseEvent: dom.window.MouseEvent,
      setTimeout,
      clearTimeout,
      setInterval,
      clearInterval,
      URL,
      URLSearchParams,
      console,
    },
    { filename: CLIENT_FILE },
  );

  const pluginExports = spec.current.factory((id) => {
    if (id === 'react') return React;
    if (id === 'react/jsx-runtime') return ReactJsxRuntime;
    if (id === 'react-dom') return ReactDOM;
    if (id === 'react-dom/client') return { createRoot };
    return {};
  });

  const disposers = [];
  const harness = makeHarnessCtx({ disposers });
  pluginExports.apply(harness.ctx);
  const Sidebar = harness.registrations.find((r) => r.decl.name === 'sidebar.sections.before').component;
  const ModalHost = harness.registrations.find((r) => r.decl.name === 'shell.overlay').component;
  const GroupRoom = harness.registrations.find((r) => r.decl.name === 'main' && r.decl.key === 'dsh-bots:group').component;

  const root = createRoot(doc.getElementById('mount'));
  t.after(() => {
    act(() => { root.unmount(); });
    for (const d of disposers.splice(0).reverse()) d?.();
    for (const es of eventSources) if (!es.closed) es.close();
    global.window = prevWin;
    global.document = prevDoc;
    global.EventSource = prevES;
    global.fetch = prevFetch;
    dom.window.close();
  });

  await act(async () => {
    root.render(h(React.Fragment, null, h(Sidebar, { wide: true }), h(GroupRoom), h(ModalHost)));
  });
  await act(async () => { await new Promise((r) => setTimeout(r, 80)); });
  await settle();

  // Select group 1 so BotGroupRoomView renders its live room.
  const openGroupMenu = async (groupName) => {
    const cards = [...doc.querySelectorAll('.dsh-bots-card')];
    const card = cards.find((c) => c.textContent.includes(groupName));
    assert.ok(card, `sidebar card for ${groupName} must exist`);
    const moreBtn = card.querySelector('.dsh-bots-card-more-btn');
    assert.ok(moreBtn, `more button for ${groupName} must exist`);
    await act(async () => { moreBtn.click(); });
    await settle();
    return [...doc.querySelectorAll('[role="menuitem"]')];
  };

  // Delete group 1 while BotGroupRoomView is mounted -> must NOT throw React #300.
  const menu1 = await openGroupMenu('鱼群一');
  const delItem1 = menu1.find((el) => el.getAttribute('data-danger') === 'true' || /解散|删除|Delete/i.test(el.textContent || ''));
  assert.ok(delItem1);
  await act(async () => { delItem1.click(); });
  await settle();
  const confirm1 = doc.querySelector('[role="alertdialog"] .dsh-bots-modal-footer button[data-variant="danger"]');
  assert.ok(confirm1 && !confirm1.disabled);
  await act(async () => { confirm1.click(); });
  await act(async () => { await new Promise((r) => setTimeout(r, 40)); });
  await settle();
  assert.equal(doc.querySelector('[role="alertdialog"]'), null, 'first DeleteGroupConfirmDialog must close');
  assert.ok(doc.querySelector('.dsh-bots-group-room'), 'BotGroupRoomView must stay mounted without crashing');

  // Open DeleteGroupConfirmDialog a second time for group 2 -> must NOT be stuck busy/disabled.
  const menu2 = await openGroupMenu('鱼群二');
  const delItem2 = menu2.find((el) => el.getAttribute('data-danger') === 'true' || /解散|删除|Delete/i.test(el.textContent || ''));
  assert.ok(delItem2);
  await act(async () => { delItem2.click(); });
  await settle();
  const dialog2 = doc.querySelector('[role="alertdialog"][aria-modal="true"]');
  assert.ok(dialog2, 'second DeleteGroupConfirmDialog must open');
  const footerBtns2 = [...dialog2.querySelectorAll('.dsh-bots-modal-footer button')];
  assert.equal(footerBtns2.length, 2);
  assert.equal(footerBtns2[0].disabled, false, 'Cancel button must be enabled on second open');
  assert.equal(footerBtns2[1].disabled, false, 'Confirm button must be enabled on second open');
  await act(async () => { footerBtns2[0].click(); });
  await settle();
  assert.equal(doc.querySelector('[role="alertdialog"]'), null, 'Cancel must close second DeleteGroupConfirmDialog');

  // Open BotGroupDialog to edit group 2, type a draft name, emit SSE change -> draft must survive refresh.
  const menuEdit = await openGroupMenu('鱼群二');
  const manageItem = menuEdit.find((el) => /管理成员|编辑|Manage/i.test(el.textContent || ''));
  assert.ok(manageItem, 'Manage members menu item must exist');
  await act(async () => { manageItem.click(); });
  await settle();
  const nameInput = doc.querySelector('.dsh-bots-modal input.dsh-bots-input');
  assert.ok(nameInput, 'BotGroupDialog name input must exist');
  const nativeSetter = Object.getOwnPropertyDescriptor(dom.window.HTMLInputElement.prototype, 'value').set;
  await act(async () => {
    nativeSetter.call(nameInput, '我刚改的群名');
    nameInput.dispatchEvent(new dom.window.Event('input', { bubbles: true }));
    const propsKey = Object.keys(nameInput).find((k) => k.startsWith('__reactProps$'));
    if (propsKey) nameInput[propsKey]?.onChange?.({ target: nameInput, currentTarget: nameInput });
  });
  assert.equal(nameInput.value, '我刚改的群名');

  // Emit SSE change so botsStore.refresh() runs and replaces group object references.
  await act(async () => {
    for (const es of eventSources) {
      es.emit('bots:changed', { data: JSON.stringify({ kinds: ['groups'] }) });
    }
  });
  await act(async () => { await new Promise((r) => setTimeout(r, 120)); });
  await settle();
  assert.equal(nameInput.value, '我刚改的群名', 'SSE refresh must NOT wipe unsaved BotGroupDialog edits');
});

domTest('Bots client omits epoch=0 header, parses data.placement on 409 with toast dedupe, portals UiToast outside modal inert root, and renders BotAvatar fallback', async (t, createDom) => {
  const dom = createDom('<!doctype html><html><body><div id="app-root"><div id="mount"></div></div></body></html>', {
    url: 'http://127.0.0.1:41993/',
    pretendToBeVisual: true,
  });
  const doc = dom.window.document;
  const appRoot = doc.getElementById('app-root');
  appRoot.inert = false;
  const eventSources = [];
  const FakeEventSource = createFakeEventSourceClass(eventSources);

  const recordedHeaders = [];
  let fail409Count = 0;

  const fetchImpl = async (_url, init) => {
    const body = JSON.parse(init?.body || '{}');
    const hdrs = init?.headers || {};
    recordedHeaders.push({ method: body.method, botId: body.params?.botId, epochHeader: hdrs['x-wisle-placement-epoch'] });

    if (body.method === 'bots.list') {
      return {
        ok: true,
        status: 200,
        statusText: 'OK',
        headers: new Headers(),
        json: async () => ({
          ok: true,
          result: {
            botsEnabled: true,
            bots: [
              // Local bot WITHOUT top-level placementEpoch -> must NOT send x-wisle-placement-epoch: 0.
              { id: 'bot-no-epoch', name: '零代鱼', avatar: 'mascot:W1', activeHostKind: 'local', hostState: 'active', chatSessionId: 'ses-1' },
              // Bot with nested placement.leaseEpoch -> must send x-wisle-placement-epoch: 2.
              { id: 'bot-nested-epoch', name: '二代鱼', activeHostKind: 'local', placement: { leaseEpoch: 2 }, chatSessionId: 'ses-2' },
            ],
            groups: [],
            chatsByBot: {},
            needsYou: {},
          },
        }),
      };
    }

    if (body.method === 'bots.delete' && body.params?.botId === 'bot-no-epoch' && fail409Count < 2) {
      fail409Count += 1;
      return {
        ok: false,
        status: 409,
        statusText: 'Conflict',
        headers: new Headers(),
        json: async () => ({
          ok: false,
          error: {
            code: 'STALE_LEASE_EPOCH',
            message: 'Stale lease epoch for bot bot-no-epoch',
            data: {
              currentEpoch: 3,
              placement: { leaseEpoch: 3, activeHostKind: 'local', hostState: 'active' },
            },
          },
        }),
      };
    }

    return {
      ok: true,
      status: 200,
      statusText: 'OK',
      headers: new Headers(),
      json: async () => ({ ok: true, result: { deleted: true } }),
    };
  };

  const spec = { current: null };
  const prevWin = global.window;
  const prevDoc = global.document;
  const prevES = global.EventSource;
  const prevFetch = global.fetch;
  global.window = dom.window;
  global.document = doc;
  global.EventSource = FakeEventSource;
  global.fetch = fetchImpl;
  dom.window.__ModuleLoader__ = { load: (entry) => { spec.current = entry; } };
  dom.window.EventSource = FakeEventSource;
  dom.window.fetch = fetchImpl;

  vm.runInNewContext(
    fs.readFileSync(CLIENT_FILE, 'utf8'),
    {
      window: dom.window,
      document: doc,
      localStorage: dom.window.localStorage,
      sessionStorage: dom.window.sessionStorage,
      EventSource: FakeEventSource,
      fetch: fetchImpl,
      AbortController,
      Headers,
      Event: dom.window.Event,
      CustomEvent: dom.window.CustomEvent,
      KeyboardEvent: dom.window.KeyboardEvent,
      setTimeout,
      clearTimeout,
      setInterval,
      clearInterval,
      URL,
      URLSearchParams,
      console,
    },
    { filename: CLIENT_FILE },
  );

  // Stub ui-primitives with a minimal Toast component to verify portal outside #app-root.
  const StubUiToast = ({ text, tone }) => h('div', { 'data-stub-ui-toast': tone ?? 'info' }, text);
  const pluginExports = spec.current.factory((id) => {
    if (id === 'react') return React;
    if (id === 'react/jsx-runtime') return ReactJsxRuntime;
    if (id === 'react-dom') return ReactDOM;
    if (id === 'react-dom/client') return { createRoot };
    if (id === '@deepseek-ai/dsh-client-ui-primitives') return { Toast: StubUiToast };
    return {};
  });

  const disposers = [];
  const harness = makeHarnessCtx({ disposers });
  pluginExports.apply(harness.ctx);
  const Sidebar = harness.registrations.find((r) => r.decl.name === 'sidebar.sections.before').component;
  const ModalHost = harness.registrations.find((r) => r.decl.name === 'shell.overlay').component;

  const root = createRoot(doc.getElementById('mount'));
  t.after(() => {
    act(() => { root.unmount(); });
    for (const d of disposers.splice(0).reverse()) d?.();
    for (const es of eventSources) if (!es.closed) es.close();
    global.window = prevWin;
    global.document = prevDoc;
    global.EventSource = prevES;
    global.fetch = prevFetch;
    dom.window.close();
  });

  await act(async () => {
    root.render(h(React.Fragment, null, h(Sidebar, { wide: true }), h(ModalHost)));
  });
  await act(async () => { await new Promise((r) => setTimeout(r, 80)); });
  await settle();

  // BotAvatar renders fallback while mascot image is loading and hides broken <img> on error.
  const firstCard = [...doc.querySelectorAll('.dsh-bots-card')].find((c) => c.textContent.includes('零代鱼'));
  assert.ok(firstCard);
  assert.ok(firstCard.querySelector('.dsh-bots-avatar-fallback'), 'BotAvatar must show fallback while image is loading');
  const avatarImg = firstCard.querySelector('img.dsh-bots-avatar-img');
  assert.ok(avatarImg, 'BotAvatar must render img element for mascot');
  await act(async () => {
    avatarImg.dispatchEvent(new dom.window.Event('error'));
  });
  await settle();
  assert.equal(firstCard.querySelector('img.dsh-bots-avatar-img'), null, 'BotAvatar must remove broken img on error');
  assert.ok(firstCard.querySelector('.dsh-bots-avatar-fallback'), 'BotAvatar must retain fallback after error');

  // Open DeleteBotConfirmDialog for bot-no-epoch and trigger 409 twice -> epoch=0 header must NEVER be sent,
  // error.data.placement converges epoch to 3, convergence toast deduplicates, and UiToast host stays outside #app-root inert.
  const moreBtn = firstCard.querySelector('.dsh-bots-card-more-btn');
  await act(async () => { moreBtn.click(); });
  await settle();
  const delItem = [...doc.querySelectorAll('[role="menuitem"]')].find((el) => el.getAttribute('data-danger') === 'true');
  await act(async () => { delItem.click(); });
  await settle();

  const confirmBtn = doc.querySelector('[role="alertdialog"] .dsh-bots-modal-footer button[data-variant="danger"]');
  assert.ok(confirmBtn);
  await act(async () => { confirmBtn.click(); });
  await act(async () => { await new Promise((r) => setTimeout(r, 40)); });
  await settle();

  // First delete attempt omits legacy x-wisle-placement-epoch header (fencing is authoritative in Cloud v2 main/daemon).
  const deleteHeaders = recordedHeaders.filter((r) => r.method === 'bots.delete' && r.botId === 'bot-no-epoch');
  assert.equal(deleteHeaders[0].epochHeader, undefined, 'Cloud v2 bots client must NOT send client-forged x-wisle-placement-epoch');

  // Second delete attempt also keeps DeleteBotConfirmDialog open on 409 and never injects client-side epoch header.
  const confirmBtn2 = doc.querySelector('[role="alertdialog"] .dsh-bots-modal-footer button[data-variant="danger"]');
  assert.ok(confirmBtn2, 'DeleteBotConfirmDialog must remain open after failed 409 delete');
  await act(async () => { confirmBtn2.click(); });
  await act(async () => { await new Promise((r) => setTimeout(r, 40)); });
  await settle();
  const deleteHeadersAfter = recordedHeaders.filter((r) => r.method === 'bots.delete' && r.botId === 'bot-no-epoch');
  assert.equal(deleteHeadersAfter.length, 2);
  assert.equal(deleteHeadersAfter[1].epochHeader, undefined);

  // Toast host is portaled directly under document.body with [data-dsh-bots-toast-host], NOT marked inert/aria-hidden when modal is open.
  const toastHost = doc.querySelector('body > [data-dsh-bots-toast-host]');
  assert.ok(toastHost, 'BotsToastHost UiToast branch must portal outside #app-root to document.body');
  assert.equal(toastHost.getAttribute('aria-hidden'), null, 'toast host must not be marked aria-hidden while modal is open');
  assert.equal(Boolean(toastHost.inert), false, 'toast host must not be marked inert while modal is open');
  assert.equal(appRoot.getAttribute('aria-hidden'), 'true', '#app-root must still be aria-hidden while modal is open');

  // Error toast rendered inside portaled host outside inert root.
  const renderedToasts = [...toastHost.querySelectorAll('[data-stub-ui-toast]')];
  assert.ok(renderedToasts.length >= 1, '409 failure must surface portaled toast outside modal inert root');
});

domTest('Phase 3 UI: SidebarBotsSection tombstone/epoch dedupe, calm 休眠中/启动中 states, BotHoverCard skips sleeping activity, and BotConversationFrame indicator', async (t, createDom) => {
  const dom = createDom('<!doctype html><html><head></head><body><div id="app-root"><div id="mount"></div></div></body></html>', {
    url: 'http://127.0.0.1:41994/',
    pretendToBeVisual: true,
  });
  const doc = dom.window.document;
  const eventSources = [];
  const FakeEventSource = createFakeEventSourceClass(eventSources);

  const sleepingKey = realCloudTargetKey('conn-sleep', 'space-sleep');
  const warmingKey = realCloudTargetKey('conn-warm', 'space-warm');
  const remoteRpcCalls = [];
  const localRpcCalls = [];

  const makeRemoteClient = (targetKey, spaceId, runtimeState) => ({
    targetKey,
    generationId: 1,
    authState: 'authenticated',
    runtimeState,
    linkState: 'online',
    accessGates: { known: true, canControl: true, canDispatch: false },
    targetRef: {
      kind: 'primary-cloud',
      targetKey,
      connectionId: runtimeState === 'sleeping' ? 'conn-sleep' : 'conn-warm',
      spaceId,
      generationId: 1,
      authenticated: true,
      available: runtimeState === 'active',
      displayName: runtimeState === 'sleeping' ? '休眠空间' : '启动空间',
    },
    botsRpc: async (method, params) => {
      remoteRpcCalls.push({ targetKey, method, params });
      return { ok: true, result: {} };
    },
    botsEvents: () => ({ close() {} }),
  });

  const sleepingClient = makeRemoteClient(sleepingKey, 'space-sleep', 'sleeping');
  const warmingClient = makeRemoteClient(warmingKey, 'space-warm', 'warming');
  const registry = {
    get: (k) => (k === sleepingKey ? sleepingClient : (k === warmingKey ? warmingClient : null)),
    list: () => [sleepingClient, warmingClient],
    subscribe: () => () => {},
  };

  const fetchImpl = async (_url, init) => {
    const body = JSON.parse(init?.body || '{}');
    localRpcCalls.push(body);
    let result = { ok: true };
    if (body.method === 'bots.list') {
      result = {
        botsEnabled: true,
        bots: [
          // Higher-epoch retired tombstone must suppress lower-epoch active duplicate.
          { id: 'bot-retired-win', name: '已删除鱼', activeHostKind: 'local', hostState: 'active', placementEpoch: 1, chatSessionId: 'ses-rw-1' },
          { id: 'bot-retired-win', name: '已删除鱼', activeHostKind: 'local', hostState: 'retired', retired: true, placementEpoch: 2, chatSessionId: 'ses-rw-2' },
          // Same-epoch active must beat retired regardless of ordering.
          { id: 'bot-same-a', name: '同代甲', activeHostKind: 'local', hostState: 'retired', retired: true, placementEpoch: 2, chatSessionId: 'ses-sa' },
          { id: 'bot-same-a', name: '同代甲', activeHostKind: 'local', hostState: 'active', placementEpoch: 2, chatSessionId: 'ses-sa' },
          { id: 'bot-same-b', name: '同代乙', activeHostKind: 'local', hostState: 'active', placementEpoch: 3, chatSessionId: 'ses-sb' },
          { id: 'bot-same-b', name: '同代乙', activeHostKind: 'local', hostState: 'retired', retired: true, placementEpoch: 3, chatSessionId: 'ses-sb' },
          // Official cloud bots in sleeping and warming states (must stay calm, never 离线/已断开).
          {
            id: 'bot-cloud-sleep',
            name: '休眠鱼',
            avatar: 'upload:v1',
            activeHostKind: 'primary-cloud',
            spaceId: 'space-sleep',
            target: { kind: 'primary-cloud', targetKey: sleepingKey, spaceId: 'space-sleep', displayName: '休眠空间' },
            chatSessionId: 'ses-cloud-sleep',
            homeSessionId: 'ses-cloud-sleep',
            disconnected: false,
          },
          {
            id: 'bot-cloud-warm',
            name: '启动鱼',
            activeHostKind: 'primary-cloud',
            spaceId: 'space-warm',
            target: { kind: 'primary-cloud', targetKey: warmingKey, spaceId: 'space-warm', displayName: '启动空间' },
            chatSessionId: 'ses-cloud-warm',
            homeSessionId: 'ses-cloud-warm',
            disconnected: false,
          },
        ],
        groups: [],
        chatsByBot: {},
        needsYou: {},
      };
    }
    return {
      ok: true,
      status: 200,
      statusText: 'OK',
      headers: new Headers(),
      json: async () => ({ ok: true, result }),
    };
  };

  const spec = { current: null };
  const prevWin = global.window;
  const prevDoc = global.document;
  const prevES = global.EventSource;
  const prevFetch = global.fetch;
  const prevReg = globalThis.__DSH_ENV_REGISTRY__;
  global.window = dom.window;
  global.document = doc;
  global.EventSource = FakeEventSource;
  global.fetch = fetchImpl;
  globalThis.__DSH_ENV_REGISTRY__ = registry;
  dom.window.__ModuleLoader__ = { load: (entry) => { spec.current = entry; } };
  dom.window.EventSource = FakeEventSource;
  dom.window.fetch = fetchImpl;
  dom.window.__DSH_ENV_REGISTRY__ = registry;

  vm.runInNewContext(
    fs.readFileSync(CLIENT_FILE, 'utf8'),
    {
      window: dom.window,
      document: doc,
      localStorage: dom.window.localStorage,
      sessionStorage: dom.window.sessionStorage,
      EventSource: FakeEventSource,
      fetch: fetchImpl,
      __DSH_ENV_REGISTRY__: registry,
      AbortController,
      Headers,
      Event: dom.window.Event,
      CustomEvent: dom.window.CustomEvent,
      MouseEvent: dom.window.MouseEvent,
      KeyboardEvent: dom.window.KeyboardEvent,
      setTimeout,
      clearTimeout,
      setInterval,
      clearInterval,
      URL,
      URLSearchParams,
      console,
    },
    { filename: CLIENT_FILE },
  );

  const pluginExports = spec.current.factory((id) => {
    if (id === 'react') return React;
    if (id === 'react/jsx-runtime') return ReactJsxRuntime;
    if (id === 'react-dom') return ReactDOM;
    if (id === 'react-dom/client') return { createRoot };
    return {};
  });

  const disposers = [];
  const harness = makeHarnessCtx({ disposers });
  pluginExports.apply(harness.ctx);
  const Sidebar = harness.registrations.find((r) => r.decl.name === 'sidebar.sections.before').component;
  const FrameComp = harness.registrations.find((r) => r.decl.name === 'conversation.hero.frame').component;

  const root = createRoot(doc.getElementById('mount'));
  t.after(() => {
    act(() => { root.unmount(); });
    for (const d of disposers.splice(0).reverse()) d?.();
    for (const es of eventSources) if (!es.closed) es.close();
    global.window = prevWin;
    global.document = prevDoc;
    global.EventSource = prevES;
    global.fetch = prevFetch;
    if (prevReg === undefined) delete globalThis.__DSH_ENV_REGISTRY__;
    else globalThis.__DSH_ENV_REGISTRY__ = prevReg;
    dom.window.close();
  });

  await act(async () => {
    root.render(h(React.Fragment, null,
      h(Sidebar, { wide: true }),
      h('section', { id: 'sleep-frame' },
        h(FrameComp, { sessionId: 'ses-cloud-sleep' }, h('span', null, 'SleepBody')),
      ),
    ));
  });
  await act(async () => { await new Promise((r) => setTimeout(r, 80)); });
  await settle();

  const cardNames = [...doc.querySelectorAll('.dsh-bots-card-name')].map((el) => el.textContent);
  assert.equal(cardNames.includes('已删除鱼'), false, 'higher-epoch retired tombstone must suppress lower-epoch active bot');
  assert.equal(cardNames.includes('同代甲'), true, 'same-epoch active must win over earlier retired row');
  assert.equal(cardNames.includes('同代乙'), true, 'same-epoch active must win over later retired row');

  const cards = [...doc.querySelectorAll('.dsh-bots-card')];
  const sleepCard = cards.find((el) => el.textContent.includes('休眠鱼'));
  const warmCard = cards.find((el) => el.textContent.includes('启动鱼'));
  assert.ok(sleepCard, 'sleeping official cloud bot card must remain visible');
  assert.ok(warmCard, 'warming official cloud bot card must remain visible');
  assert.equal(sleepCard.getAttribute('data-dimmed'), 'false', 'sleeping official cloud bot must not be dimmed');
  assert.equal(warmCard.getAttribute('data-dimmed'), 'false', 'warming official cloud bot must not be dimmed');
  assert.match(sleepCard.querySelector('.dsh-bots-card-line')?.textContent || '', /休眠中/);
  assert.doesNotMatch(sleepCard.textContent, /离线|已断开/);
  assert.equal(sleepCard.querySelector('.dsh-bots-avatar-dot')?.getAttribute('data-state'), 'sleeping');
  assert.match(warmCard.querySelector('.dsh-bots-card-line')?.textContent || '', /启动中/);
  assert.doesNotMatch(warmCard.textContent, /离线|已断开/);
  assert.equal(warmCard.querySelector('.dsh-bots-avatar-dot')?.getAttribute('data-state'), 'warming');

  const remoteBanner = doc.querySelector('[data-dsh-bots-remote-state]');
  assert.equal(remoteBanner?.getAttribute('data-dsh-bots-remote-state'), 'warming');
  assert.match(remoteBanner?.textContent || '', /启动中/);
  assert.doesNotMatch(remoteBanner?.textContent || '', /离线|已断开/);

  // BotConversationFrame renders calm one-line state indicator for sleeping official cloud bot.
  const sleepStateBar = doc.querySelector('#sleep-frame [data-dsh-bots-target-state="sleeping"]');
  assert.ok(sleepStateBar, 'BotConversationFrame must show calm sleeping indicator for active official cloud bot');
  assert.match(sleepStateBar.textContent || '', /休眠中/);
  assert.doesNotMatch(sleepStateBar.textContent || '', /离线|已断开/);

  // BotHoverCard skips uncached bots.activity RPC while target is sleeping.
  const beforeLocalActivity = localRpcCalls.filter((c) => c.method === 'bots.activity').length;
  const beforeRemoteActivity = remoteRpcCalls.filter((c) => c.method === 'bots.activity').length;
  await act(async () => {
    const propsKey = Object.keys(sleepCard).find((k) => k.startsWith('__reactProps$'));
    if (propsKey) sleepCard[propsKey]?.onMouseEnter?.();
    else sleepCard.dispatchEvent(new dom.window.MouseEvent('mouseenter', { bubbles: true }));
  });
  await act(async () => { await new Promise((r) => setTimeout(r, 520)); });
  await settle();
  const hoverCard = doc.querySelector('.dsh-bots-hovercard');
  assert.ok(hoverCard, 'hover card should open for sleeping cloud bot');
  assert.equal(hoverCard.querySelector('[aria-busy="true"]'), null, 'sleeping hover card must not hang in skeleton loading');
  assert.equal(localRpcCalls.filter((c) => c.method === 'bots.activity').length, beforeLocalActivity, 'hovering sleeping cloud bot must not send local bots.activity');
  assert.equal(remoteRpcCalls.filter((c) => c.method === 'bots.activity').length, beforeRemoteActivity, 'hovering sleeping cloud bot must not send remote bots.activity');
  assert.equal(localRpcCalls.filter((c) => c.method === 'bots.avatar.read').length, 0, 'sleeping cloud bot avatar must not send local bots.avatar.read');
  assert.equal(remoteRpcCalls.filter((c) => c.method === 'bots.avatar.read').length, 0, 'sleeping cloud bot avatar must not send remote bots.avatar.read');
});

domTest('Phase 3 UI: BotGroupRoomView, BotGroupItemsPanel, and BotSettingsSubpagesA/B route RPCs with explicit cloud targetKey', async (t, createDom) => {
  const dom = createDom('<!doctype html><html><head></head><body><div id="app-root"><div id="mount"></div></div></body></html>', {
    url: 'http://127.0.0.1:41995/',
    pretendToBeVisual: true,
  });
  dom.window.HTMLElement.prototype.scrollIntoView = () => {};
  const doc = dom.window.document;
  const eventSources = [];
  const FakeEventSource = createFakeEventSourceClass(eventSources);

  const cloudKey = realCloudTargetKey('conn-active', 'space-active');
  const remoteCalls = [];
  const localCalls = [];

  const cloudBotA = {
    id: 'bot-cloud-a',
    name: '云端甲',
    activeHostKind: 'primary-cloud',
    spaceId: 'space-active',
    target: { kind: 'primary-cloud', targetKey: cloudKey, spaceId: 'space-active', displayName: 'Wisle 云端' },
    chatSessionId: 'ses-ca',
    homeSessionId: 'ses-ca',
  };
  const cloudBotB = {
    id: 'bot-cloud-b',
    name: '云端乙',
    activeHostKind: 'primary-cloud',
    spaceId: 'space-active',
    target: { kind: 'primary-cloud', targetKey: cloudKey, spaceId: 'space-active', displayName: 'Wisle 云端' },
    chatSessionId: 'ses-cb',
    homeSessionId: 'ses-cb',
  };
  const cloudGroup = {
    id: 'grp-cloud',
    name: '云端小组',
    activeHostKind: 'primary-cloud',
    spaceId: 'space-active',
    targetKey: cloudKey,
    target: { kind: 'primary-cloud', targetKey: cloudKey, spaceId: 'space-active', displayName: 'Wisle 云端' },
    members: [{ botId: 'bot-cloud-a' }, { botId: 'bot-cloud-b' }],
    threads: [],
    replyMode: { kind: 'all' },
  };

  const cloudClient = {
    targetKey: cloudKey,
    generationId: 1,
    authState: 'authenticated',
    runtimeState: 'active',
    linkState: 'online',
    accessGates: { known: true, canControl: true, canDispatch: true },
    targetRef: {
      kind: 'primary-cloud',
      targetKey: cloudKey,
      connectionId: 'conn-active',
      spaceId: 'space-active',
      generationId: 1,
      authenticated: true,
      available: true,
      displayName: 'Wisle 云端',
    },
    botsRpc: async (method, params) => {
      remoteCalls.push({ method, params });
      if (method === 'bots.list') {
        return {
          ok: true,
          result: { botsEnabled: true, bots: [cloudBotA, cloudBotB], groups: [cloudGroup], chatsByBot: {}, needsYou: {} },
        };
      }
      if (method === 'bots.groups.read') {
        return {
          ok: true,
          result: {
            group: {
              ...cloudGroup,
              members: cloudGroup.members.map((m) => ({ ...m })),
            },
            hasMore: false,
            messages: [{
              id: 'msg-plan-1',
              sequence: 1,
              text: '请规划执行步骤',
              plan: { status: 'awaiting_approval', summary: '测试计划', steps: [] },
              turns: [],
            }],
          },
        };
      }
      if (method === 'bots.groups.items') return { ok: true, result: { items: [], counts: {} } };
      if (method === 'bots.groups.send') return { ok: true, result: { ok: true } };
      if (method === 'bots.groups.approvePlan') return { ok: true, result: { ok: true } };
      if (method === 'bots.groups.newThread') return { ok: true, result: { group: cloudGroup, thread: { id: 'th-cloud-1', title: '话题 1' } } };
      if (method === 'bots.projects.list') return { ok: true, result: { projects: [{ id: 'proj-c', title: '云端项目' }] } };
      if (method === 'bots.workerAgents') return { ok: true, result: { workers: [{ id: 'acp-cloud', name: 'Cloud Worker', runtime: 'acp' }] } };
      if (method === 'bots.agentChoices') return { ok: true, result: { models: [{ id: 'cloud-p/m1', label: 'Cloud M1', provider: 'cloud-p' }] } };
      if (method === 'bots.access.list') {
        return { ok: true, result: [{ id: 'req-cloud-1', requesterId: 'u-1', requesterName: 'Alice', source: 'feishu', status: 'pending' }] };
      }
      if (method === 'bots.access.decide') return { ok: true, result: { id: params.id, status: params.decision } };
      return { ok: true, result: { ok: true } };
    },
    botsEvents: () => ({ close() {} }),
  };

  const registry = {
    get: (k) => (k === cloudKey ? cloudClient : null),
    list: () => [cloudClient],
    subscribe: () => () => {},
  };

  const fetchImpl = async (_url, init) => {
    const body = JSON.parse(init?.body || '{}');
    localCalls.push(body);
    let result = { ok: true };
    if (body.method === 'bots.list') {
      result = {
        botsEnabled: true,
        bots: [{ id: 'bot-local', name: '本机鱼', activeHostKind: 'local', hostState: 'active', chatSessionId: 'ses-local' }],
        groups: [],
        chatsByBot: {},
        needsYou: {},
      };
    } else if (body.method === 'bots.agentChoices') {
      result = { models: [{ id: 'local-p/lm', label: 'Local M', provider: 'local-p' }] };
    }
    return { ok: true, status: 200, statusText: 'OK', headers: new Headers(), json: async () => ({ ok: true, result }) };
  };

  const spec = { current: null };
  const prevWin = global.window;
  const prevDoc = global.document;
  const prevES = global.EventSource;
  const prevFetch = global.fetch;
  const prevReg = globalThis.__DSH_ENV_REGISTRY__;
  global.window = dom.window;
  global.document = doc;
  global.EventSource = FakeEventSource;
  global.fetch = fetchImpl;
  globalThis.__DSH_ENV_REGISTRY__ = registry;
  dom.window.__ModuleLoader__ = { load: (entry) => { spec.current = entry; } };
  dom.window.EventSource = FakeEventSource;
  dom.window.fetch = fetchImpl;
  dom.window.__DSH_ENV_REGISTRY__ = registry;

  vm.runInNewContext(
    fs.readFileSync(CLIENT_FILE, 'utf8'),
    {
      window: dom.window,
      document: doc,
      localStorage: dom.window.localStorage,
      sessionStorage: dom.window.sessionStorage,
      EventSource: FakeEventSource,
      fetch: fetchImpl,
      __DSH_ENV_REGISTRY__: registry,
      AbortController,
      Headers,
      Event: dom.window.Event,
      CustomEvent: dom.window.CustomEvent,
      MouseEvent: dom.window.MouseEvent,
      KeyboardEvent: dom.window.KeyboardEvent,
      setTimeout,
      clearTimeout,
      setInterval,
      clearInterval,
      URL,
      URLSearchParams,
      console,
    },
    { filename: CLIENT_FILE },
  );

  const pluginExports = spec.current.factory((id) => {
    if (id === 'react') return React;
    if (id === 'react/jsx-runtime') return ReactJsxRuntime;
    if (id === 'react-dom') return ReactDOM;
    if (id === 'react-dom/client') return { createRoot };
    return {};
  });

  const disposers = [];
  const harness = makeHarnessCtx({ disposers });
  pluginExports.apply(harness.ctx);
  const Sidebar = harness.registrations.find((r) => r.decl.name === 'sidebar.sections.before').component;
  const GroupRoom = harness.registrations.find((r) => r.decl.name === 'main' && r.decl.key === 'dsh-bots:group').component;
  const BotSettingsPage = harness.registrations.find((r) => r.decl.name === 'main' && r.decl.key === 'dsh-bots:settings').component;
  const OverlayComp = harness.registrations.find((r) => r.decl.name === 'shell.overlay' && r.decl.id === 'dsh-bots.modals').component;

  const root = createRoot(doc.getElementById('mount'));
  t.after(() => {
    act(() => { root.unmount(); });
    for (const d of disposers.splice(0).reverse()) d?.();
    for (const es of eventSources) if (!es.closed) es.close();
    global.window = prevWin;
    global.document = prevDoc;
    global.EventSource = prevES;
    global.fetch = prevFetch;
    if (prevReg === undefined) delete globalThis.__DSH_ENV_REGISTRY__;
    else globalThis.__DSH_ENV_REGISTRY__ = prevReg;
    dom.window.close();
  });

  await act(async () => {
    root.render(h(React.Fragment, null, h(Sidebar, { wide: true }), h(GroupRoom), h(OverlayComp)));
  });
  await act(async () => { await new Promise((r) => setTimeout(r, 80)); });
  await settle();

  // Select cloud group -> verify read, approvePlan, newThread, send, and workbench items hit cloudClient (zero local misrouting).
  const groupCard = [...doc.querySelectorAll('.dsh-bots-card')].find((el) => el.textContent.includes('云端小组'));
  assert.ok(groupCard, 'cloud group card must render');
  await act(async () => { groupCard.click(); });
  await act(async () => { await new Promise((r) => setTimeout(r, 60)); });
  await settle();

  // Regression guard (Codex IMPORTANT 1): when changeSeq > 0 and every groups.read returns a fresh
  // members array reference, BotGroupRoomView must issue a bounded read instead of looping forever.
  const readsBeforeSse = remoteCalls.filter((c) => c.method === 'bots.groups.read').length;
  await act(async () => {
    for (const es of eventSources) {
      es.emit('bots:changed', { data: JSON.stringify({ kinds: ['groups'], targetKey: cloudKey }) });
    }
  });
  await act(async () => { await new Promise((r) => setTimeout(r, 200)); });
  await settle();
  const readsAfterSse = remoteCalls.filter((c) => c.method === 'bots.groups.read').length;
  assert.ok(
    readsAfterSse - readsBeforeSse >= 1 && readsAfterSse - readsBeforeSse <= 2,
    `groups.read must stay bounded when changeSeq > 0 and members array identity changes (before=${readsBeforeSse}, after=${readsAfterSse})`,
  );

  const approveBtn = doc.querySelector('[data-dsh-bots-approve-plan="msg-plan-1"]');
  assert.ok(approveBtn, 'cloud group plan approval button must render');
  await act(async () => { approveBtn.click(); });
  await settle();

  const newThreadBtn = [...doc.querySelectorAll('button')].find((b) => b.textContent?.includes('新建话题'));
  assert.ok(newThreadBtn);
  await act(async () => { newThreadBtn.click(); });
  await settle();

  const composer = doc.querySelector('.dsh-bots-group-composer-input');
  assert.ok(composer);
  const taSetter = Object.getOwnPropertyDescriptor(dom.window.HTMLTextAreaElement.prototype, 'value').set;
  await act(async () => {
    taSetter.call(composer, '你好云端小组');
    composer.dispatchEvent(new dom.window.Event('input', { bubbles: true }));
    const pk = Object.keys(composer).find((k) => k.startsWith('__reactProps$'));
    if (pk) composer[pk]?.onChange?.({ target: composer, currentTarget: composer });
  });
  const sendBtn = doc.querySelector('.dsh-bots-group-send-btn');
  await act(async () => { sendBtn.click(); });
  await settle();

  const wbToggle = doc.querySelector('[data-dsh-bots-group-workbench-toggle="true"]');
  assert.ok(wbToggle);
  await act(async () => { wbToggle.click(); });
  await act(async () => { await new Promise((r) => setTimeout(r, 60)); });
  await settle();

  for (const m of ['bots.groups.read', 'bots.groups.approvePlan', 'bots.groups.newThread', 'bots.groups.send', 'bots.groups.items']) {
    assert.ok(remoteCalls.some((c) => c.method === m), `${m} must route to cloudClient.botsRpc`);
    assert.equal(localCalls.some((c) => c.method === m), false, `${m} must NEVER misroute to local fetch`);
  }

  // Close group workbench popover before opening cloud bot context menu.
  await act(async () => { wbToggle.click(); });
  await settle();

  // Open cloud bot settings -> verify agentChoices, workerAgents, projects.list, and access.decide hit cloudClient.
  const cloudCard = [...doc.querySelectorAll('.dsh-bots-card')].find(
    (el) => el.querySelector('.dsh-bots-card-name')?.textContent?.trim() === '云端甲',
  );
  assert.ok(cloudCard);
  const moreBtn = cloudCard.querySelector('.dsh-bots-card-more-btn');
  await act(async () => { moreBtn.click(); });
  await settle();
  const menuItems = [...doc.querySelectorAll('[role="menuitem"]')];
  const settingsItem = menuItems.find((el) => /设置|Settings/i.test(el.textContent || ''));
  assert.ok(settingsItem, `settings menu item must exist, saw: ${menuItems.map((el) => el.textContent).join(', ')}`);
  await act(async () => { settingsItem.click(); });
  await act(async () => {
    root.render(h(React.Fragment, null, h(Sidebar, { wide: true }), h(BotSettingsPage), h(OverlayComp)));
  });
  await act(async () => { await new Promise((r) => setTimeout(r, 60)); });
  await settle();

  const advToggle = doc.querySelector('[data-dsh-bots-advanced-settings-toggle]');
  if (advToggle && advToggle.getAttribute('aria-expanded') !== 'true') {
    await act(async () => { advToggle.click(); });
    await settle();
  }
  const clickNav = async (label) => {
    const backCrumb = doc.querySelector('.dsh-bots-settings-crumb-link');
    if (!doc.querySelector('.dsh-bots-settings-nav-row') && backCrumb) {
      await act(async () => { backCrumb.click(); });
      await settle();
    }
    const adv = doc.querySelector('[data-dsh-bots-advanced-settings-toggle]');
    if (adv && adv.getAttribute('aria-expanded') !== 'true') {
      await act(async () => { adv.click(); });
      await settle();
    }
    const btn = [...doc.querySelectorAll('.dsh-bots-settings-nav-row')].find((b) => b.textContent?.includes(label));
    assert.ok(btn, `settings nav row "${label}" must exist`);
    await act(async () => { btn.click(); });
    await act(async () => { await new Promise((r) => setTimeout(r, 50)); });
    await settle();
  };

  await clickNav('智能体和模型');
  await clickNav('电脑与文件夹');
  await clickNav('谁可以提问');

  const approveAccessBtn = [...doc.querySelectorAll('button')].find((b) => b.textContent?.includes('批准加入'));
  assert.ok(approveAccessBtn, 'pending cloud access request approve button must render');
  await act(async () => { approveAccessBtn.click(); });
  await settle();

  assert.ok(remoteCalls.some((c) => c.method === 'bots.agentChoices'), 'bots.agentChoices must route to cloudClient');
  assert.ok(remoteCalls.some((c) => c.method === 'bots.workerAgents'), 'bots.workerAgents must route to cloudClient');
  assert.ok(remoteCalls.some((c) => c.method === 'bots.projects.list'), 'bots.projects.list must route to cloudClient');
  const decideCall = remoteCalls.find((c) => c.method === 'bots.access.decide');
  assert.ok(decideCall, 'bots.access.decide must route to cloudClient');
  assert.equal(decideCall.params?.botId, 'bot-cloud-a');
  assert.equal(decideCall.params?.id, 'req-cloud-1');
  assert.equal(decideCall.params?.decision, 'granted');
  for (const m of ['bots.workerAgents', 'bots.projects.list', 'bots.access.decide']) {
    assert.equal(localCalls.some((c) => c.method === m), false, `${m} for cloud bot must NEVER misroute to local fetch`);
  }
});
