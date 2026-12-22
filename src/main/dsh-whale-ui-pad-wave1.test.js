'use strict';

const nodeTest = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { createRequire } = require('node:module');
const { gateTests, harnessDependencies } = require('../../scripts/lib/test-prerequisites.cjs');

const HARNESS_DEPS = harnessDependencies();
const domTest = gateTests(nodeTest, HARNESS_DEPS);

const ROOT = path.resolve(__dirname, '..', '..');
const WHALE_CLIENT = path.join(ROOT, 'vendor', 'dsh-whale', 'client', 'client.js');
const PAD_CLIENT = path.join(ROOT, 'vendor', 'dsh-pad', 'lib', 'client.js');

const vendorRequire = createRequire(path.join(ROOT, 'vendor', 'deepseek-harness', 'package.json'));
const clientRequire = createRequire(path.join(ROOT, 'vendor', 'dsh-im', 'package.json'));
const React = clientRequire('react');
const ReactJsxRuntime = clientRequire('react/jsx-runtime');
const ReactDOM = clientRequire('react-dom');
const { createRoot } = clientRequire('react-dom/client');
const { JSDOM } = HARNESS_DEPS.ok ? vendorRequire('jsdom') : {};
const { act, createElement: h } = React;

function createFakeEventSourceClass(bucket) {
  return class FakeEventSource {
    constructor(url) {
      this.url = url;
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
  };
}

function openCanvas(slots, streams) {
  const panel = { id: 'canvas', version: 1, definition: { title: 'Canvas', sources: [] }, data: { sources: {}, agent: null } };
  streams.at(-1).onmessage({ data: JSON.stringify({ type: 'panels', panels: [panel] }) });
  const toggle = slots.find(s => s.meta.name === 'conversation.session.panel.environment.row');
  toggle.comp({ t: key => key, dismissOverlay() {} }).props.children[0].props.onClick();
}

function mountBotsClientInDom(t, { rpcHandler }) {
  const dom = new JSDOM('<!doctype html><html><head></head><body><main></main></body></html>', {
    url: 'http://localhost:3123/',
    pretendToBeVisual: true,
  });

  const eventSources = [];
  const rpcCalls = [];
  const FakeEventSource = createFakeEventSourceClass(eventSources);
  const fetchImpl = async (url, init = {}) => {
    const rawUrl = String(url);
    if (rawUrl.endsWith('/dsh-bots/rpc')) {
      const body = init.body ? JSON.parse(String(init.body)) : {};
      rpcCalls.push(body);
      const result = await rpcHandler(body.method, body.params ?? {});
      return { ok: true, status: 200, statusText: 'OK', json: async () => ({ ok: true, result }) };
    }
    return { ok: true, status: 200, statusText: 'OK', json: async () => ({ ok: true, result: {} }), text: async () => '<svg></svg>' };
  };

  const globalValues = {
    window: dom.window,
    document: dom.window.document,
    navigator: dom.window.navigator,
    localStorage: dom.window.localStorage,
    EventSource: FakeEventSource,
    fetch: fetchImpl,
    IS_REACT_ACT_ENVIRONMENT: true,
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
    fs.readFileSync(WHALE_CLIENT, 'utf8'),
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
      CustomEvent: dom.window.CustomEvent,
      console,
    },
    { filename: WHALE_CLIENT },
  );
  assert.ok(spec, 'dsh-whale client must register via __ModuleLoader__.load');

  const pluginExports = spec.factory((name) => {
    if (name === 'react') return React;
    if (name === 'react/jsx-runtime') return ReactJsxRuntime;
    if (name === 'react-dom') return ReactDOM;
    if (name === 'react-dom/client') return { createRoot };
    return {};
  });

  const disposers = [];
  const registrations = [];
  const rightTabs = [];
  const calls = { openSession: [], selectPanel: [], openTab: [], openTabIn: [] };
  const specs = new Set([
    'sidebar.sections.before',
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
  ]);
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
      return () => {};
    },
  };
  const ctx = {
    locale: {
      register: () => () => {},
      getLocale: () => ({ active: 'zh-CN' }),
      subscribe: () => () => {},
    },
    sessions: { list: { getSnapshot: () => ({ byId: {} }), subscribe: () => () => {} } },
    uiWorkspace: { openSession: async (id) => { calls.openSession.push(id); } },
    layout: { selectPanel: (id) => { calls.selectPanel.push(id); } },
    settingsNavigation: { open: () => {}, close: () => {} },
    sidebarRight,
    sidebarRightTabs,
    slots: {
      spec: (name) => (specs.has(name) ? {} : undefined),
      subscribe: () => () => {},
      inject: (_name, fn) => fn(),
      register: (decl, component) => {
        registrations.push({ decl, component });
        return () => {};
      },
    },
    get: (name) => ({ sidebarRight, sidebarRightTabs, uiWorkspace: ctx.uiWorkspace, sessions: ctx.sessions })[name],
    inject: (_deps, fn) => { fn(ctx); return () => {}; },
    effect: (fn) => {
      const dispose = fn();
      if (typeof dispose === 'function') disposers.push(dispose);
      return () => dispose?.();
    },
  };

  pluginExports.apply(ctx);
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

  return { dom, root, flush, registrations, rightTabs, calls, rpcCalls, eventSources };
}

nodeTest('whale client removes legacy Proactive and Big Fish overlays, keeps Bots CSS layering, and decouples from dsh-pad', () => {
  const src = fs.readFileSync(WHALE_CLIENT, 'utf8');
  assert.doesNotMatch(src, /whale-inbox|whale-outbox|WhaleOperations|WhaleOpsCard|proactiveDispatch/);
  assert.doesNotMatch(src, /data-dsh-whale-mode|\.dsh-whale-mode-toggle|dsh-whale\.workbench/);
  assert.doesNotMatch(src, /dsh-whale:pad-display|--dshpad-reserve/, 'Bots client must stay decoupled from dsh-pad dock layout');

  assert.match(src, /\.dsh-bots-section/);
  assert.match(src, /\.dsh-bots-card/);
  assert.match(src, /\.dsh-bots-pcard/);
  assert.match(src, /\.dsh-bots-panel-root/);
  assert.match(src, /dshHideBotWorkspaces/);
  assert.match(src, /sidebarProjectsFirst/);

  const backdropZ = /\.dsh-bots-backdrop\s*\{[^}]*z-index:\s*(\d+)/.exec(src);
  const popoverZ = /\.dsh-bots-popover\s*\{[^}]*z-index:\s*(\d+)/.exec(src);
  assert.ok(backdropZ && popoverZ, 'Bots CSS must declare explicit z-index for backdrop and popover');
  assert.ok(Number(popoverZ[1]) > Number(backdropZ[1]), `popover z-index (${popoverZ[1]}) must sit above modal backdrop (${backdropZ[1]})`);
});

domTest('GlobalBotsSettings exposes global switches and desktop-pet bound bot selector via bots.settings.set', async (t) => {
  const state = {
    botsEnabled: true,
    skipNewHomeChatConfirm: false,
    hideBotCreatedWorkspaces: true,
    sidebarProjectsFirst: false,
    petBotId: 'bot-1',
    bots: [
      { id: 'bot-1', name: '鲸鱼娘', avatar: 'whale', avatarColor: '#3b82f6', homeSessionId: 's1', chatSessionId: 's1' },
      { id: 'bot-2', name: '代码评审官', avatar: 'owl', avatarColor: '#8b5cf6', homeSessionId: 's2', chatSessionId: 's2' },
    ],
    groups: [],
    chatsByBot: {},
    needsYou: {},
  };
  const updates = [];
  const mounted = mountBotsClientInDom(t, {
    rpcHandler: (method, params) => {
      if (method === 'bots.list') return state;
      if (method === 'bots.settings.set') {
        updates.push(params);
        Object.assign(state, params);
        return { ok: true };
      }
      return { ok: true };
    },
  });
  await mounted.flush();

  const settingsSlot = mounted.registrations.find((r) => r.decl.name === 'settings.pet.item');
  assert.ok(settingsSlot, 'settings.pet.item slot must be registered');

  await act(async () => {
    mounted.root.render(h(settingsSlot.component, {}));
  });
  await mounted.flush();

  const rootEl = mounted.dom.window.document.querySelector('[data-dsh-bots-global-settings]');
  assert.ok(rootEl, 'GlobalBotsSettings root must render');
  const switches = rootEl.querySelectorAll('button[role="switch"]');
  assert.equal(switches.length, 4);
  assert.equal(mounted.dom.window.document.documentElement.dataset.dshHideBotWorkspaces, 'true');

  // Toggle "Hide bot-created workspaces" off -> RPC bots.settings.set + dataset removed.
  await act(async () => { switches[2].click(); });
  await mounted.flush();
  assert.equal(updates.at(-1)?.hideBotCreatedWorkspaces, false);
  assert.equal(mounted.dom.window.document.documentElement.dataset.dshHideBotWorkspaces, undefined);

  // Switch desktop pet bound bot -> RPC bots.settings.set({ petBotId: 'bot-2' }).
  const select = rootEl.querySelector('select');
  assert.ok(select, 'GlobalBotsSettings must render desktop pet bot selector');
  assert.equal(select.value, 'bot-1');
  const setter = Object.getOwnPropertyDescriptor(mounted.dom.window.HTMLSelectElement.prototype, 'value').set;
  await act(async () => {
    setter.call(select, 'bot-2');
    select.dispatchEvent(new mounted.dom.window.Event('change', { bubbles: true }));
  });
  await mounted.flush();
  assert.equal(updates.at(-1)?.petBotId, 'bot-2');
});

domTest('Bots client removes fixed right-sidebar tab, mounts Floating Right Task Deck, and routes settings to full-page view', async (t) => {
  const fixtures = {
    botsEnabled: true,
    hideBotCreatedWorkspaces: true,
    petBotId: 'bot-whale',
    bots: [
      { id: 'bot-whale', name: '鲸鱼娘', avatar: 'whale', avatarColor: '#3b82f6', homeSessionId: 'sess-whale', chatSessionId: 'sess-whale', needsYouCount: 2 },
    ],
    groups: [],
    chatsByBot: {
      'bot-whale': {
        botId: 'bot-whale',
        chats: [{ chatId: 'sess-whale', sessionId: 'sess-whale', origin: 'home', title: 'Home Chat' }],
      },
    },
    needsYou: { 'bot-whale': 2 },
  };

  const mounted = mountBotsClientInDom(t, {
    rpcHandler: (method) => (method === 'bots.list' ? fixtures : { ok: true, cards: [], items: [], chats: [], files: [], requests: [], automations: [], suggestions: [] }),
  });
  await mounted.flush();

  // Zero fixed right-sidebar tab registration for Bots (replaced by Floating Right Task Deck).
  assert.equal(mounted.rightTabs.length, 0);
  assert.equal(mounted.registrations.some((r) => r.decl.name === 'sidebar.right.pane.tab'), false);

  const overlaySlot = mounted.registrations.find((r) => r.decl.name === 'shell.overlay');
  assert.ok(overlaySlot);
  assert.equal(overlaySlot.decl.id, 'dsh-bots.modals');

  const actionsSlot = mounted.registrations.find((r) => r.decl.name === 'conversation.session.header.actions');
  const utilitiesSlot = mounted.registrations.find((r) => r.decl.name === 'conversation.session.header.utilities');
  const frameSlot = mounted.registrations.find((r) => r.decl.name === 'conversation.hero.frame');
  assert.ok(actionsSlot && utilitiesSlot && frameSlot);

  await act(async () => {
    mounted.root.render(h('div', null,
      h(actionsSlot.component, { sessionId: 'sess-whale' }),
      h(utilitiesSlot.component, { sessionId: 'sess-whale' }),
      h(frameSlot.component, { sessionId: 'sess-whale' }, h('div', { id: 'chat-body' }, 'chat')),
      h(overlaySlot.component, {}),
    ));
  });
  await mounted.flush();

  // Closed by default: renders no <aside> drawer and sets no fullscreen data-dsh-whale-mode attribute.
  assert.equal(mounted.dom.window.document.querySelector('aside'), null);
  assert.equal(mounted.dom.window.document.documentElement.hasAttribute('data-dsh-whale-mode'), false);

  // Conversation header actions keep Pause + Settings (old Workbench button removed); Settings opens full-page view.
  const actionButtons = mounted.dom.window.document.querySelectorAll('[data-dsh-bots-conv-actions="bot-whale"] button');
  assert.equal(actionButtons.length, 2);
  assert.equal(mounted.dom.window.document.querySelector('[data-dsh-bots-conv-action="home"]'), null);
  const settingsBtn = mounted.dom.window.document.querySelector('[data-dsh-bots-conv-action="settings"]');
  assert.ok(settingsBtn);
  await act(async () => { settingsBtn.click(); });
  await mounted.flush();
  assert.ok(mounted.calls.selectPanel.includes('dsh-bots:settings'));

  // Clicking Task Deck header toggle opens Floating Right Task Deck <aside> without opening fixed rightbar.
  const deckToggle = mounted.dom.window.document.querySelector('[data-bot-task-deck-toggle="true"]');
  assert.ok(deckToggle);
  await act(async () => { deckToggle.click(); });
  await mounted.flush();
  assert.ok(mounted.dom.window.document.querySelector('aside[data-bot-task-deck="true"]'));
  assert.equal(mounted.calls.openTabIn.length, 0);
});

nodeTest('dsh-pad embeddedMode suppresses Dock reserve/announce/watchIds, PanelCard captures Escape, and WhalePanels preserves draft on unavailable', (t) => {
  const padSrc = fs.readFileSync(PAD_CLIENT, 'utf8');
  assert.match(padSrc, /setEmbeddedMode/);
  assert.match(padSrc, /embeddedMode/);
  assert.match(padSrc, /dsh-whale:pad-display/);
  assert.match(padSrc, /data-ds-dark-theme/);
  assert.match(padSrc, /data-dsh-skin/);
  assert.match(padSrc, /addEventListener\("keydown",\s*onKey,\s*(?:true|\{\s*capture:\s*true\s*\})\)/);
  assert.match(padSrc, /(?:event|e)\.preventDefault\(\);\s*(?:event|e)\.stopPropagation\(\)/);
  assert.match(padSrc, /variant:\s*"primary"/);
  assert.match(padSrc, /onDraftInserted/);
  assert.match(padSrc, /MenuIcon\.up/);
  assert.match(padSrc, /MenuIcon\.down/);

  // Runtime test of PadClient embeddedMode inside vm (mirroring dsh-pad-ball.test.js).
  const storage = new Map();
  storage.set('dsh-pad:layout', JSON.stringify({ expanded: true, width: 320, dock: { x: 100, y: 100 } }));
  let factory;
  const docProps = new Map();
  const window = {
    innerWidth: 1400,
    innerHeight: 900,
    addEventListener() {},
    removeEventListener() {},
    __ModuleLoader__: { load: (entry) => { factory = entry.factory; } },
  };
  const document = {
    documentElement: {
      classList: { toggle() {}, add() {}, remove() {} },
      style: {
        setProperty: (k, v) => docProps.set(k, String(v)),
        removeProperty: (k) => docProps.delete(k),
      },
      setAttribute() {},
      removeAttribute() {},
    },
    head: { appendChild() {} },
    createElement: () => ({ dataset: {}, textContent: '', remove() {} }),
    getElementById: () => null,
    querySelector: () => null,
    addEventListener() {},
    removeEventListener() {},
  };
  const localStorage = {
    getItem: (k) => (storage.has(k) ? storage.get(k) : null),
    setItem: (k, v) => storage.set(k, String(v)),
    removeItem: (k) => storage.delete(k),
  };
  const streams = [];
  vm.runInContext(padSrc, vm.createContext({
    EventSource: createFakeEventSourceClass(streams),
    queueMicrotask,
    window,
    document,
    localStorage,
    console,
    setInterval: () => 1,
    clearInterval() {},
    setTimeout: () => 1,
    clearTimeout() {},
    requestAnimationFrame: () => 1,
    cancelAnimationFrame() {},
    matchMedia: () => ({ addEventListener() {}, removeEventListener() {} }),
    ResizeObserver: class { observe() {} disconnect() {} },
    MutationObserver: class { observe() {} disconnect() {} },
  }));
  const effectCleanups = [];
  t.after(() => { for (const cleanup of effectCleanups) cleanup(); });
  const react = {
    useState: (init) => [typeof init === 'function' ? init() : init, () => {}],
    useRef: (v) => ({ current: v }),
    useMemo: (fn) => fn(),
    useCallback: (fn) => fn,
    useEffect: (fn) => { const c = fn(); if (typeof c === 'function') effectCleanups.push(c); },
    useLayoutEffect: (fn) => { const c = fn(); if (typeof c === 'function') effectCleanups.push(c); },
    useSyncExternalStore: (_sub, snap) => snap(),
    createElement: (type, props, ...children) => ({ type, props: { ...props, children: children.length ? children : props.children } }),
    Component: class { constructor(props) { this.props = props; } },
    Fragment: Symbol('Fragment'),
  };
  const jsx = (type, props) => ({ type, props });
  const pad = factory((name) => ({
    react,
    'react/jsx-runtime': { jsx, jsxs: jsx, Fragment: react.Fragment },
    '@deepseek-ai/dsh-client-ui-primitives': {
      Button: (p) => ({ type: 'Button', props: p }),
      Modal: (p) => ({ type: 'Modal', props: p }),
      Toast: (p) => ({ type: 'Toast', props: p }),
    },
  })[name]);

  const slots = [];
  pad.apply({
    locale: { register: () => () => {} },
    effect(fn) {
      const cleanup = fn();
      if (typeof cleanup === 'function') effectCleanups.push(cleanup);
    },
    slots: {
      inject: (_n, fn) => fn(),
      entries: () => [],
      onEntryError: () => () => {},
      register: (meta, comp) => { slots.push({ meta, comp }); return () => {}; },
    },
  });
  const whalePanelsSlot = slots.find((s) => s.meta.id === 'dsh-pad.whale');
  openCanvas(slots, streams);
  const dockSlot = slots.find((s) => s.meta.name === 'shell.overlay');
  assert.ok(whalePanelsSlot && dockSlot);

  // Pre-seed legacy reserve artifacts to ensure Dock actively cleans them up and never pushes the workspace.
  docProps.set('--dshpad-reserve', '320px');
  const removedClasses = [];
  document.documentElement.classList.remove = (cls) => removedClasses.push(cls);

  const dockEntrance = dockSlot.comp({ t: (k) => k, useSessions: () => false });
  const dockActive = dockEntrance && !dockEntrance.props?.children?.length && typeof dockEntrance.type === 'function'
    ? dockEntrance.type(dockEntrance.props)
    : dockEntrance;
  const Dock = dockActive.props.children[0].type;
  // Expanded dock overlays the workspace without writing --dshpad-reserve or .dshpad-reserve.
  const expandedTree = Dock({ t: (k) => k });
  assert.ok(expandedTree, 'expanded Dock renders when embeddedMode is false');
  assert.equal(docProps.has('--dshpad-reserve'), false, 'Dock must not write --dshpad-reserve');
  assert.ok(removedClasses.includes('dshpad-reserve'), 'Dock cleans up legacy dshpad-reserve class');

  // Mounting WhalePanels turns on embeddedMode -> Dock hides completely and never pushes the workspace.
  const WhalePanels = whalePanelsSlot.comp({ t: (k) => k }).props.children[0].type;
  WhalePanels({ t: (k) => k });
  const embeddedDockResult = Dock({ t: (k) => k });
  assert.equal(embeddedDockResult, null, 'Dock returns null while embeddedMode is active');
  assert.equal(docProps.has('--dshpad-reserve'), false);
  for (const cleanup of effectCleanups) cleanup();
});

nodeTest('dsh-pad client overlays workspace cleanly, inherits host optical glass theme tokens, and hardens portal/iframe/a11y behavior', (t) => {
  const padSrc = fs.readFileSync(PAD_CLIENT, 'utf8');

  // P0 #1: Workspace push CSS/logic removed completely.
  assert.doesNotMatch(padSrc, /html\.dshpad-reserve/, 'dshpad-reserve push CSS must be removed');
  assert.doesNotMatch(padSrc, /\[data-titlebar-density\]\s*\{/, 'must not inject padding-right transition onto AppFrame');

  // P0 #2: Host theme & L3 optical glass material tokens inherited in both light and dark modes.
  assert.match(padSrc, /\.dshpad-dock::before\{[^}]*backdrop-filter:var\(--dshpad-backdrop\)/);
  assert.match(padSrc, /--dsh-panel-elevated-bg/);
  assert.match(padSrc, /--dsh-l3-menu-alpha/);
  assert.match(padSrc, /--dsh-panel-card-bg/);
  assert.match(padSrc, /--dsw-alias-state-business-primary/);
  assert.doesNotMatch(padSrc, /\.dshpad-root\[data-mode=dark\]\{[^}]*--dshpad-surface:#232326/, 'dark mode must not hardcode #232326 over host tokens');
  assert.match(padSrc, /hasAttribute\("data-ds-dark-theme"\)/, 'detectMode must recognize boolean empty data-ds-dark-theme attribute');
  assert.match(padSrc, /"data-dsh-backdrop".*"data-dsh-transparent".*"data-dsh-minimal"/, 'watchTheme must observe backdrop/transparent/minimal attributes');
  assert.match(padSrc, /:root\{color-scheme:\$\{mode\};/, 'readTheme must set color-scheme on :root to keep transparent iframe canvas in dark mode');
  assert.match(padSrc, /html\[data-mode=dark\]\{color-scheme:dark\}/, 'iframe BASE_CSS must set color-scheme on html[data-mode=dark]');
  assert.match(padSrc, /\.dshpad-root,\.dshpad-theme-scope\{[^}]*color-scheme:light/, 'light theme scope must declare color-scheme:light');
  assert.match(padSrc, /\.dshpad-root\[data-mode=dark\],\.dshpad-theme-scope\[data-mode=dark\]\{[^}]*color-scheme:dark/, 'dark theme scope must declare color-scheme:dark');

  // P0 #3 & P1: Portal theme scoping, z-index hierarchy, bidirectional resize, iframe naming, and typography polish.
  assert.match(padSrc, /dshpad-focus dshpad-theme-scope/);
  assert.match(padSrc, /\.dshpad-focus\{[^}]*z-index:1000/);
  assert.match(padSrc, /\.dshpad-root\{[^}]*z-index:50\b/);
  assert.match(padSrc, /\.dshpad-menu\{[^}]*z-index:1100/);
  assert.match(padSrc, /dshpad-resize is-left/);
  assert.match(padSrc, /dshpad-resize is-right/);
  assert.match(padSrc, /name:\s*`dsh-pad:\$\{view\.id\}`/, 'PanelFrame iframe must carry dsh-pad:<id> name for navigation guard');
  assert.doesNotMatch(padSrc, /dshpad-star-anchor/, 'hardcoded coordinate star anchor overlay must be removed');
  assert.doesNotMatch(padSrc, /scrollbar-gutter:\s*stable/, 'scrollbar-gutter: stable must be removed to avoid empty-state left shift');
  assert.match(padSrc, /\.dshpad-empty-desc\{[^}]*text-wrap:balance/);
  assert.match(padSrc, /subtree:\s*false/, 'watchViewport must observe direct children instead of full subtree');

  // Runtime verification inside VM: dark boolean attribute, host token inheritance, and portal to document.body.
  const storage = new Map();
  storage.set('dsh-pad:layout', JSON.stringify({ expanded: true, width: 352 }));
  let factory;
  const portals = [];
  const docBody = {
    hasAttribute: (attr) => attr === 'data-ds-dark-theme',
    getAttribute: (attr) => (attr === 'data-ds-dark-theme' ? '' : null),
    className: '',
  };
  const docEl = {
    dataset: {},
    hasAttribute: () => false,
    getAttribute: () => null,
    className: '',
    classList: { toggle() {}, add() {}, remove() {} },
    style: { setProperty() {}, removeProperty() {} },
    setAttribute() {},
    removeAttribute() {},
  };
  const document = {
    body: docBody,
    documentElement: docEl,
    head: { appendChild() {} },
    createElement: () => ({ dataset: {}, textContent: '', remove() {} }),
    getElementById: () => null,
    querySelector: () => null,
    addEventListener() {},
    removeEventListener() {},
  };
  docBody.ownerDocument = document;
  docEl.ownerDocument = document;
  const hostVars = new Map([
    ['--dsw-alias-label-primary', 'rgba(255, 255, 255, 0.96)'],
    ['--dsh-panel-card-bg', 'color-mix(in srgb, #14364a 45%, transparent)'],
    ['--dsw-alias-interactive-bg-hover', 'rgba(255, 255, 255, 0.08)'],
    ['--dsw-alias-border-l2', 'rgba(180, 230, 255, 0.16)'],
    ['--dsw-alias-state-business-primary', '#38bdf8'],
  ]);
  const getComputedStyle = () => ({
    fontFamily: 'Inter, sans-serif',
    backgroundColor: 'rgba(0, 0, 0, 0)',
    colorScheme: '',
    getPropertyValue: (name) => hostVars.get(name) ?? '',
  });
  const window = {
    innerWidth: 1440,
    innerHeight: 900,
    addEventListener() {},
    removeEventListener() {},
    __ModuleLoader__: { load: (entry) => { factory = entry.factory; } },
  };
  const localStorage = {
    getItem: (k) => (storage.has(k) ? storage.get(k) : null),
    setItem: (k, v) => storage.set(k, String(v)),
    removeItem: (k) => storage.delete(k),
  };
  const streams = [];
  vm.runInContext(padSrc, vm.createContext({
    EventSource: createFakeEventSourceClass(streams),
    queueMicrotask,
    window,
    document,
    localStorage,
    getComputedStyle,
    console,
    setInterval: () => 1,
    clearInterval() {},
    setTimeout: () => 1,
    clearTimeout() {},
    requestAnimationFrame: () => 1,
    cancelAnimationFrame() {},
    matchMedia: () => ({ matches: false, addEventListener() {}, removeEventListener() {} }),
    ResizeObserver: class { observe() {} disconnect() {} },
    MutationObserver: class { observe() {} disconnect() {} },
  }));
  const effectCleanups = [];
  t.after(() => { for (const cleanup of effectCleanups) cleanup(); });
  const react = {
    useState: (init) => [typeof init === 'function' ? init() : init, () => {}],
    useRef: (v) => ({ current: v }),
    useMemo: (fn) => fn(),
    useCallback: (fn) => fn,
    useEffect: (fn) => { const c = fn(); if (typeof c === 'function') effectCleanups.push(c); },
    useLayoutEffect: (fn) => { const c = fn(); if (typeof c === 'function') effectCleanups.push(c); },
    useSyncExternalStore: (_sub, snap) => snap(),
    createElement: (type, props, ...children) => ({ type, props: { ...props, children: children.length ? children : props.children } }),
    Component: class { constructor(props) { this.props = props; } },
    Fragment: Symbol('Fragment'),
  };
  const jsx = (type, props) => ({ type, props });
  const pad = factory((name) => ({
    react,
    'react/jsx-runtime': { jsx, jsxs: jsx, Fragment: react.Fragment },
    'react-dom': { createPortal: (node, target) => { portals.push({ node, target }); return { __portal: true, node, target }; } },
    '@deepseek-ai/dsh-client-ui-primitives': {
      Button: (p) => ({ type: 'Button', props: p }),
      Modal: (p) => ({ type: 'Modal', props: p }),
      Input: (p) => ({ type: 'Input', props: p }),
    },
  })[name]);
  const slots = [];
  pad.apply({
    locale: { register: () => () => {} },
    effect(fn) {
      const cleanup = fn();
      if (typeof cleanup === 'function') effectCleanups.push(cleanup);
    },
    slots: {
      inject: (_n, fn) => fn(),
      entries: () => [],
      onEntryError: () => () => {},
      register: (meta, comp) => { slots.push({ meta, comp }); return () => {}; },
    },
  });
  openCanvas(slots, streams);
  const dockSlot = slots.find((s) => s.meta.name === 'shell.overlay');
  const dockEntrance = dockSlot.comp({ t: (k) => k, useSessions: () => false });
  const dockActive = dockEntrance && !dockEntrance.props?.children?.length && typeof dockEntrance.type === 'function'
    ? dockEntrance.type(dockEntrance.props)
    : dockEntrance;
  const Dock = dockActive.props.children[0].type;
  Dock({ t: (k) => k });
  assert.equal(portals.length, 1, 'Dock portals into document.body to escape AppFrame overlayLayer stacking context');
  assert.equal(portals[0].target, docBody);
  assert.equal(portals[0].node.props['data-mode'], 'dark', 'initial theme detects empty boolean data-ds-dark-theme on first render without light flash');
  for (const cleanup of effectCleanups) cleanup();
});

nodeTest('Bots client portals modals into document.body, removes fixed rightbar tab, and stays decoupled from dsh-pad floating dock', () => {
  const whaleSrc = fs.readFileSync(WHALE_CLIENT, 'utf8');
  const padSrc = fs.readFileSync(PAD_CLIENT, 'utf8');
  assert.match(whaleSrc, /createPortal/);
  assert.doesNotMatch(whaleSrc, /dsh-whale:bots-panel/, 'fixed right sidebar tab must be removed from dsh-whale client');
  assert.match(whaleSrc, /data-bot-task-deck-toggle/);
  assert.doesNotMatch(whaleSrc, /dsh-pad|dshpad/i, 'dsh-whale Bots client must stay independent of dsh-pad');
  assert.match(padSrc, /createPortal\(focusOverlay,\s*document\.body\)/);
});
