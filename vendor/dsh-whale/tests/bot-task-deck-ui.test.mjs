// Focused DOM behavioral tests for the Floating Right Task Deck UI:
// - BotTaskDeckPopover (<aside>, usePresence lifecycle, max-height clearance, localStorage resize persistence)
// - Stretched primary card trigger vs inline controls (Switch, ▶, 停, 去审批 →)
// - Modal layering: Esc / backdrop click closes ONLY BotTaskDetailModal while keeping Task Deck open
// - BotLiveStrip workspace dropdown body portal + aria-expanded reset on outside click
// - BotWorktreeReviewCard CAS diff / merge / drift / destructive discard confirmation flows

import nodeTest from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const REPO_ROOT = path.resolve(__dirname, '..', '..', '..');
const CLIENT_FILE = path.join(REPO_ROOT, 'vendor', 'dsh-whale', 'client', 'client.js');

const require = createRequire(import.meta.url);
const { gateTests, harnessDependencies } = require(path.join(REPO_ROOT, 'scripts', 'lib', 'test-prerequisites.cjs'));

const HARNESS_DEPS = harnessDependencies();
const domTest = gateTests(nodeTest, HARNESS_DEPS);

const vendorRequire = createRequire(path.join(REPO_ROOT, 'vendor', 'deepseek-harness', 'package.json'));
const clientRequire = createRequire(path.join(REPO_ROOT, 'vendor', 'dsh-im', 'package.json'));
const { JSDOM } = HARNESS_DEPS.ok ? vendorRequire('jsdom') : {};

const GEOMETRY_STORAGE_KEY = 'dsh-whale.taskDeck.geometry.v1';

let cachedReactModules = null;
function loadReactModules() {
  if (!cachedReactModules) {
    const React = clientRequire('react');
    const ReactJsxRuntime = clientRequire('react/jsx-runtime');
    const ReactDOM = clientRequire('react-dom');
    const { createRoot } = clientRequire('react-dom/client');
    cachedReactModules = {
      React,
      ReactJsxRuntime,
      ReactDOM,
      createRoot,
      act: React.act,
      h: React.createElement,
    };
  }
  return cachedReactModules;
}

const ALL_SLOT_SPECS = [
  'sidebar.sections.before',
  'conversation.session.header.leading',
  'conversation.session.header.actions',
  'conversation.session.header.utilities',
  'conversation.input.dock',
  'tool.call.toolview',
  'conversation.hero.frame',
  'main',
  'settings.pet.item',
  'shell.overlay',
];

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
    emit(type, evt) {
      for (const fn of this.listeners.get(type) ?? []) fn(evt);
    }
    close() {
      this.closed = true;
      this.readyState = 2;
    }
  };
}

function defaultFixtures() {
  return {
    botsEnabled: true,
    skipNewHomeChatConfirm: false,
    hideBotCreatedWorkspaces: true,
    sidebarProjectsFirst: false,
    petBotId: 'bot-whale',
    botSidebarView: {
      sortBy: 'smart',
      hidePausedBots: false,
      hideSleepingWorkers: false,
    },
    bots: [
      {
        id: 'bot-whale',
        name: '鲸鱼娘',
        purpose: '贴身助理',
        avatar: 'mascot:W1',
        avatarColor: '#3b82f6',
        paused: false,
        dotState: 'idle',
        projectId: 'proj-alpha',
        homeSessionId: 'sess-whale-home',
        chatSessionId: 'sess-whale-home',
        homePath: '/Users/demo/.wisle/bots/bot-whale',
        needsYouCount: 0,
      },
    ],
    groups: [],
    chatsByBot: {
      'bot-whale': {
        botId: 'bot-whale',
        chats: [
          {
            chatId: 'sess-whale-home',
            sessionId: 'sess-whale-home',
            origin: 'home',
            title: 'Home Chat',
            running: [
              {
                id: 'work-run-1',
                sessionId: 'sess-worker-run-1',
                title: '构建性能分析',
                state: 'running',
                startedAt: Date.now() - 12_000,
                statusText: '正在扫描 bundle 体积…',
              },
              {
                id: 'work-approve-1',
                sessionId: 'sess-worker-approve-1',
                title: '迁移配置脚本',
                state: 'needs-you',
                startedAt: Date.now() - 8_000,
                statusText: '等待确认执行 rm -rf build',
              },
            ],
            finished: [],
          },
        ],
      },
    },
    needsYou: {},
    needsYouAt: Date.now(),
  };
}

function makeHarnessCtx(disposers, options = {}) {
  const declared = new Set(ALL_SLOT_SPECS);
  const registrations = [];
  const calls = {
    openSession: [],
    interruptByUser: [],
    sessionPage: [],
  };

  let sessionListSnapshot = options.sessionList ?? { byId: {}, projectionsBySession: {} };
  const sessionListListeners = new Set();
  let statusMapSnapshot = options.statusMap ?? new Map();
  const statusMapListeners = new Set();

  const sessionStatusSource = {
    getSnapshot: () => statusMapSnapshot,
    subscribe: (fn) => {
      statusMapListeners.add(fn);
      return () => statusMapListeners.delete(fn);
    },
  };
  const remoteSubagents = {
    interruptByUser: async (childId) => {
      calls.interruptByUser.push(childId);
      return { ok: true };
    },
  };
  const remoteSession = typeof options.sessionPage === 'function'
    ? {
        page: async (req) => {
          calls.sessionPage.push(JSON.parse(JSON.stringify(req)));
          return options.sessionPage(req);
        },
      }
    : undefined;

  const services = {
    sessions: {
      list: {
        getSnapshot: () => sessionListSnapshot,
        subscribe: (fn) => {
          sessionListListeners.add(fn);
          return () => sessionListListeners.delete(fn);
        },
      },
    },
    uiSession: {
      sessionStatus: sessionStatusSource,
    },
    remote: {
      $on: () => () => {},
      subagents: remoteSubagents,
      ...(remoteSession ? { session: remoteSession } : {}),
    },
    uiWorkspace: {
      openSession: async (id) => {
        calls.openSession.push(id);
      },
    },
  };

  const activeLocale = options.locale ?? 'zh-CN';
  const baseCtx = {
    locale: {
      register: () => () => {},
      getLocale: () => ({ active: activeLocale }),
      subscribe: () => () => {},
    },
    layout: { selectPanel: () => {} },
    settingsNavigation: { open: () => {}, close: () => {} },
    connection: {},
    ...services,
    slots: {
      spec: (name) => (declared.has(name) ? {} : undefined),
      subscribe: () => () => {},
      inject: (_name, fn) => fn(),
      register: (decl, component) => {
        registrations.push({ decl, component });
        return () => {};
      },
    },
    get: (key) => services[key],
    inject: (_deps, cb) => {
      cb(baseCtx);
      return () => {};
    },
    effect: (fn) => {
      const dispose = fn();
      if (typeof dispose === 'function') disposers.push(dispose);
      return () => dispose?.();
    },
  };

  if (!options.strictCordisProxy) {
    return {
      ctx: baseCtx,
      registrations,
      calls,
      setSessionList: (next) => {
        sessionListSnapshot = next;
        for (const fn of sessionListListeners) fn();
      },
      setStatusMap: (next) => {
        statusMapSnapshot = next;
        for (const fn of statusMapListeners) fn();
      },
    };
  }

  // Strict Cordis Context & traceable Service Proxy mirroring `@deepseek-ai/cordis`
  // (`reflect.ts` + `utils.ts`): direct property reads of uninjected services or
  // dot-qualified sub-services throw `cannot get property "<name>" without inject`.
  const injectedSet = new Set(options.injectedKeys ?? []);
  const initiallyInactive = new Set(options.initiallyInactiveServices ?? []);
  const store = new Map([
    ['slots', baseCtx.slots],
    ['locale', baseCtx.locale],
    ['layout', baseCtx.layout],
    ['settingsNavigation', baseCtx.settingsNavigation],
    ['connection', baseCtx.connection],
    ['sessions', services.sessions],
    ['uiWorkspace', services.uiWorkspace],
    ['uiSession', Object.create(null)],
    ['uiSession.sessionStatus', sessionStatusSource],
    ['remote', { $on: services.remote.$on }],
    ['remote.subagents', remoteSubagents],
    ...(remoteSession ? [['remote.session', remoteSession]] : []),
  ]);
  for (const inactiveKey of initiallyInactive) {
    store.delete(inactiveKey);
  }
  const deferredStore = new Map([
    ['uiSession', Object.create(null)],
    ['uiSession.sessionStatus', sessionStatusSource],
    ['remote.subagents', remoteSubagents],
    ...(remoteSession ? [['remote.session', remoteSession]] : []),
  ]);
  const subServicePropsByParent = new Map([
    ['uiSession', new Set(['sessionStatus'])],
    ['remote', new Set(['subagents', 'session'])],
  ]);

  const makeTraceableServiceProxy = (serviceName, rawValue, allowedKeys) => {
    if (!rawValue || (typeof rawValue !== 'object' && typeof rawValue !== 'function')) {
      return rawValue;
    }
    const subProps = subServicePropsByParent.get(serviceName);
    if (!subProps) return rawValue;
    return new Proxy(rawValue, {
      get(target, prop, receiver) {
        if (prop === Symbol.for('cordis.original')) return target;
        if (typeof prop === 'string' && subProps.has(prop)) {
          const fullKey = `${serviceName}.${prop}`;
          if (!allowedKeys.has(fullKey)) {
            throw new Error(`cannot get property "${fullKey}" without inject`);
          }
          return store.get(fullKey);
        }
        return Reflect.get(target, prop, receiver);
      },
    });
  };

  const pendingWatchers = [];
  const makeStrictCtxProxy = (allowedKeys) => {
    const proxyTarget = {};
    const strictProxy = new Proxy(proxyTarget, {
      get(_target, prop) {
        if (typeof prop === 'symbol' || prop === 'then' || prop === 'prototype') {
          return undefined;
        }
        if (prop === 'get') {
          return (key) => {
            if (!store.has(key)) return undefined;
            return makeTraceableServiceProxy(key, store.get(key), allowedKeys);
          };
        }
        if (prop === 'effect') {
          return baseCtx.effect;
        }
        if (prop === 'inject') {
          return (deps, cb) => {
            const depList = Array.isArray(deps) ? deps : Object.keys(deps ?? {});
            const childAllowed = new Set([...allowedKeys, ...depList]);
            let active = false;
            const childDisposers = [];
            const tryRun = () => {
              if (active) return;
              if (!depList.every((k) => store.has(k))) return;
              active = true;
              const scoped = makeStrictCtxProxy(childAllowed);
              cb(scoped);
            };
            const watcher = { deps: depList, tryRun };
            pendingWatchers.push(watcher);
            tryRun();
            return {
              dispose: () => {
                const idx = pendingWatchers.indexOf(watcher);
                if (idx >= 0) pendingWatchers.splice(idx, 1);
                for (const d of childDisposers.splice(0)) d?.();
              },
            };
          };
        }
        if (!allowedKeys.has(prop)) {
          throw new Error(`cannot get property "${prop}" without inject`);
        }
        if (!store.has(prop)) return undefined;
        return makeTraceableServiceProxy(prop, store.get(prop), allowedKeys);
      },
    });
    return strictProxy;
  };

  const strictCtx = makeStrictCtxProxy(injectedSet);
  const activateService = (key, customValue) => {
    const val = customValue !== undefined ? customValue : deferredStore.get(key);
    if (val === undefined) throw new Error(`No deferred service fixture for "${key}"`);
    store.set(key, val);
    for (const watcher of [...pendingWatchers]) {
      watcher.tryRun();
    }
  };

  return {
    ctx: strictCtx,
    registrations,
    calls,
    activateService,
    setSessionList: (next) => {
      sessionListSnapshot = next;
      for (const fn of sessionListListeners) fn();
    },
    setStatusMap: (next) => {
      statusMapSnapshot = next;
      for (const fn of statusMapListeners) fn();
    },
  };
}

function createDomHarness(t, options = {}) {
  const dom = new JSDOM('<!doctype html><html><head></head><body><main></main><div id="outside-target">outside</div></body></html>', {
    url: 'http://localhost:3123/',
    pretendToBeVisual: true,
  });

  if (options.minimal !== false) {
    dom.window.document.documentElement.setAttribute('data-dsh-minimal', 'true');
  }

  class FakePointerEvent extends dom.window.MouseEvent {
    constructor(type, init = {}) {
      super(type, init);
      this.pointerId = init.pointerId ?? 1;
      this.pointerType = init.pointerType ?? 'mouse';
      this.isPrimary = init.isPrimary ?? true;
    }
  }
  dom.window.PointerEvent = FakePointerEvent;

  const capturedPointers = new WeakMap();
  dom.window.HTMLElement.prototype.setPointerCapture = function setPointerCapture(pointerId) {
    let set = capturedPointers.get(this);
    if (!set) {
      set = new Set();
      capturedPointers.set(this, set);
    }
    set.add(pointerId);
  };
  dom.window.HTMLElement.prototype.hasPointerCapture = function hasPointerCapture(pointerId) {
    return Boolean(capturedPointers.get(this)?.has(pointerId));
  };
  dom.window.HTMLElement.prototype.releasePointerCapture = function releasePointerCapture(pointerId) {
    capturedPointers.get(this)?.delete(pointerId);
  };

  if (options.initialStorage) {
    for (const [k, v] of Object.entries(options.initialStorage)) {
      dom.window.localStorage.setItem(k, String(v));
    }
  }

  const eventSources = [];
  const rpcCalls = [];
  const fixtures = options.fixtures ?? defaultFixtures();
  const FakeEventSource = createFakeEventSourceClass(eventSources);

  const fetchImpl = async (url, init = {}) => {
    const rawUrl = String(url);
    if (rawUrl.endsWith('/dsh-bots/rpc')) {
      const body = init.body ? JSON.parse(String(init.body)) : {};
      rpcCalls.push(body);
      if (options.rpcOverride) {
        const overrideResult = await options.rpcOverride(body.method, body.params ?? {}, fixtures);
        if (overrideResult && typeof overrideResult === 'object' && overrideResult.__rpcError) {
          return {
            ok: true,
            status: 200,
            statusText: 'OK',
            json: async () => ({
              ok: false,
              error: overrideResult.__rpcError,
            }),
          };
        }
        if (overrideResult !== undefined) {
          return {
            ok: true,
            status: 200,
            statusText: 'OK',
            json: async () => ({ ok: true, result: overrideResult }),
          };
        }
      }
      let result = { ok: true, items: [], chats: [], files: [], requests: [], automations: [], suggestions: [] };
      if (body.method === 'bots.list') result = fixtures;
      else if (body.method === 'bots.chatTree') result = fixtures.chatsByBot[body.params?.botId] ?? { chats: [] };
      else if (body.method === 'bots.projects.list') result = { projects: [] };
      else if (body.method === 'bots.taskDeck.standing.list') result = { items: [] };
      else if (body.method === 'bots.update') {
        const bot = fixtures.bots.find((b) => b.id === body.params?.botId);
        if (bot) Object.assign(bot, body.params);
        result = { ok: true, bot };
      } else if (body.method === 'bots.chat.open') {
        const bot = fixtures.bots.find((b) => b.id === body.params?.botId);
        result = { sessionId: bot?.chatSessionId ?? bot?.homeSessionId ?? 'sess-whale-home' };
      }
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

  const globalValues = {
    window: dom.window,
    document: dom.window.document,
    navigator: dom.window.navigator,
    localStorage: dom.window.localStorage,
    sessionStorage: dom.window.sessionStorage,
    Event: dom.window.Event,
    CustomEvent: dom.window.CustomEvent,
    MouseEvent: dom.window.MouseEvent,
    PointerEvent: FakePointerEvent,
    KeyboardEvent: dom.window.KeyboardEvent,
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

  const reactMods = loadReactModules();
  const { React, ReactJsxRuntime, ReactDOM, createRoot, act, h } = reactMods;
  const uiPrimitives = typeof options.createUiPrimitives === 'function'
    ? options.createUiPrimitives({ ...reactMods, dom })
    : (options.uiPrimitives ?? {});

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
      MouseEvent: dom.window.MouseEvent,
      PointerEvent: FakePointerEvent,
      KeyboardEvent: dom.window.KeyboardEvent,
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
    if (id === '@deepseek-ai/dsh-client-ui-primitives') return uiPrimitives;
    return {};
  });

  const disposers = [];
  const host = makeHarnessCtx(disposers, {
    locale: options.locale,
    sessionList: options.sessionList,
    statusMap: options.statusMap,
    sessionPage: options.sessionPage,
    strictCordisProxy: options.strictCordisProxy === true,
    injectedKeys: options.strictCordisProxy ? pluginExports.inject : undefined,
    initiallyInactiveServices: options.initiallyInactiveServices,
  });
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
      await act(async () => {
        await new Promise((resolve) => setImmediate(resolve));
      });
    }
  };

  const pressAndClick = async (target) => {
    await act(async () => {
      target.dispatchEvent(new FakePointerEvent('pointerdown', { bubbles: true, cancelable: true, button: 0, pointerId: 1 }));
      target.dispatchEvent(new dom.window.MouseEvent('mousedown', { bubbles: true, cancelable: true, button: 0 }));
      target.dispatchEvent(new FakePointerEvent('pointerup', { bubbles: true, cancelable: true, button: 0, pointerId: 1 }));
      target.dispatchEvent(new dom.window.MouseEvent('mouseup', { bubbles: true, cancelable: true, button: 0 }));
      target.dispatchEvent(new dom.window.MouseEvent('click', { bubbles: true, cancelable: true, button: 0 }));
    });
    await flush();
  };

  const pressKey = async (target, key) => {
    await act(async () => {
      const event = new dom.window.KeyboardEvent('keydown', { key, bubbles: true, cancelable: true });
      target.dispatchEvent(event);
    });
    await flush();
  };

  const slotComp = (predicate) => host.registrations.find((r) => predicate(r.decl))?.component;

  return {
    dom,
    doc: dom.window.document,
    FakePointerEvent,
    root,
    act,
    h,
    rpcCalls,
    fixtures,
    host,
    flush,
    pressAndClick,
    pressKey,
    slotComp,
  };
}

domTest('BotTaskDeckPopover renders as <aside> (not role="dialog"), mounts/unmounts via usePresence, enforces max-height CSS clearance, and persists drag-resized width via localStorage', async (t) => {
  const presenceCalls = [];
  let releaseExitHold = null;

  const {
    dom,
    doc,
    FakePointerEvent,
    root,
    act,
    h,
    flush,
    pressAndClick,
    slotComp,
  } = createDomHarness(t, {
    createUiPrimitives: ({ React }) => ({
      usePresence(open) {
        presenceCalls.push(open);
        const [mounted, setMounted] = React.useState(open);
        const [state, setState] = React.useState(open ? 'open' : 'closed');
        React.useLayoutEffect(() => {
          if (open) {
            releaseExitHold = null;
            setMounted(true);
            setState('open');
          } else {
            setState('closed');
          }
        }, [open]);
        React.useEffect(() => {
          if (open || !mounted) return undefined;
          releaseExitHold = () => setMounted(false);
          return () => {
            releaseExitHold = null;
          };
        }, [open, mounted]);
        return { mounted: open || mounted, state };
      },
    }),
  });

  const UtilitiesComp = slotComp((d) => d.name === 'conversation.session.header.utilities');
  const FrameComp = slotComp((d) => d.name === 'conversation.hero.frame');

  await act(async () => {
    root.render(
      h('div', { id: 'deck-test-root' },
        h('section', { id: 'header-host' }, h(UtilitiesComp, { sessionId: 'sess-whale-home' })),
        h('section', { id: 'frame-host' }, h(FrameComp, { sessionId: 'sess-whale-home' }, h('div', null, 'chat'))),
      ),
    );
  });
  await flush();

  // 1. Initially unmounted via usePresence(false).
  assert.equal(doc.querySelector('aside[data-bot-task-deck="true"]'), null, 'Task Deck must start unmounted');
  assert.ok(presenceCalls.includes(false), 'BotTaskDeckPopover must invoke usePresence(false) while closed');

  // 2. Mounted CSS stylesheet enforces live max-height clearance tied to `.dsh-bots-conv-frame` 100% & composer height
  // (never `--dsh-conversation-viewport-height`, which excludes `.dsh-bots-first-dock` and would double-subtract it).
  const deckCssTag = doc.head.querySelector('style[data-dsh-whale-style="src/client/styles/bot-task-deck.css"]');
  assert.ok(deckCssTag, 'bot-task-deck.css must be mounted in document.head');
  assert.match(
    deckCssTag.textContent || '',
    /\.dsh-td-deck\s*\{[^}]*max-height:\s*max\(220px,\s*calc\(100%\s*-\s*var\(--dsh-composer-height,\s*152px\)\s*-\s*24px\)\)/s,
    '.dsh-td-deck must enforce max-height clearance using 100% of .dsh-bots-conv-frame above the composer dock',
  );
  assert.doesNotMatch(
    deckCssTag.textContent || '',
    /\.dsh-td-deck\s*\{[^}]*--dsh-conversation-viewport-height/s,
    '.dsh-td-deck must NOT read --dsh-conversation-viewport-height (prevents double-subtracting .dsh-bots-first-dock)',
  );

  // 3. Click toggle -> mounts as <aside> (NEVER role="dialog") with data-state="open".
  const toggleBtn = doc.querySelector('#header-host [data-bot-task-deck-toggle="true"]');
  assert.ok(toggleBtn, 'BotTaskDeckToggle must render');
  await pressAndClick(toggleBtn);

  const deckAside = doc.querySelector('#frame-host aside[data-bot-task-deck="true"]');
  assert.ok(deckAside, 'BotTaskDeckPopover must mount when toggled open');
  assert.equal(deckAside.tagName, 'ASIDE', 'Task Deck root must be <aside>');
  assert.equal(deckAside.getAttribute('role'), null, 'Task Deck must NOT carry role="dialog"');
  assert.equal(deckAside.getAttribute('aria-modal'), null, 'Task Deck must NOT carry aria-modal');
  assert.ok(deckAside.getAttribute('aria-label'), 'Task Deck <aside> must have an accessible aria-label');
  assert.equal(deckAside.getAttribute('data-state'), 'open', 'usePresence must drive data-state="open"');
  assert.ok(presenceCalls.includes(true), 'BotTaskDeckPopover must invoke usePresence(true) when opened');
  assert.equal(deckAside.style.width, '492px', 'default Task Deck width must be 492px');

  // 4. Drag left resize handle to widen panel and verify localStorage persistence.
  const leftHandle = deckAside.querySelector('[data-resize-edge="left"]');
  assert.ok(leftHandle, 'left resize handle must render');

  await act(async () => {
    leftHandle.dispatchEvent(new FakePointerEvent('pointerdown', {
      bubbles: true,
      cancelable: true,
      button: 0,
      pointerId: 7,
      clientX: 700,
      clientY: 160,
    }));
  });
  await act(async () => {
    leftHandle.dispatchEvent(new FakePointerEvent('pointermove', {
      bubbles: true,
      cancelable: true,
      button: 0,
      pointerId: 7,
      clientX: 580,
      clientY: 160,
    }));
  });
  await act(async () => {
    leftHandle.dispatchEvent(new FakePointerEvent('pointerup', {
      bubbles: true,
      cancelable: true,
      button: 0,
      pointerId: 7,
      clientX: 580,
      clientY: 160,
    }));
  });
  await flush();

  // Dragging left by 120px widens a right-anchored 492px panel to 612px (within 1024 - 16 = 1008px max).
  assert.equal(deckAside.style.width, '612px', 'dragging left handle by -120px must widen Task Deck to 612px');
  const persisted = JSON.parse(dom.window.localStorage.getItem(GEOMETRY_STORAGE_KEY) || 'null');
  assert.deepEqual(persisted, { width: 612, height: null }, 'drag-resized width must persist in localStorage');

  // Dragging bottom edge excessively clamps height to hostHeight - 176 (composer clearance ceiling: 768 - 176 = 592px).
  const bottomHandle = deckAside.querySelector('[data-resize-edge="bottom"]');
  assert.ok(bottomHandle, 'bottom resize handle must render');
  await act(async () => {
    bottomHandle.dispatchEvent(new FakePointerEvent('pointerdown', {
      bubbles: true,
      cancelable: true,
      button: 0,
      pointerId: 8,
      clientX: 700,
      clientY: 220,
    }));
  });
  await act(async () => {
    bottomHandle.dispatchEvent(new FakePointerEvent('pointermove', {
      bubbles: true,
      cancelable: true,
      button: 0,
      pointerId: 8,
      clientX: 700,
      clientY: 1600,
    }));
  });
  await act(async () => {
    bottomHandle.dispatchEvent(new FakePointerEvent('pointerup', {
      bubbles: true,
      cancelable: true,
      button: 0,
      pointerId: 8,
      clientX: 700,
      clientY: 1600,
    }));
  });
  await flush();
  assert.equal(deckAside.style.height, '592px', 'bottom resize must clamp height to viewport - 176px composer clearance');
  assert.deepEqual(
    JSON.parse(dom.window.localStorage.getItem(GEOMETRY_STORAGE_KEY) || 'null'),
    { width: 612, height: 592 },
    'clamped height and width must persist in localStorage',
  );

  // 5. Closing triggers usePresence exit hold (data-state="closed"), then cleanly unmounts when presence completes.
  await pressAndClick(toggleBtn);
  const exitingAside = doc.querySelector('#frame-host aside[data-bot-task-deck="true"]');
  assert.ok(exitingAside, 'Task Deck must stay mounted during usePresence exit transition');
  assert.equal(exitingAside.getAttribute('data-state'), 'closed', 'exiting Task Deck must report data-state="closed"');
  assert.equal(typeof releaseExitHold, 'function', 'usePresence exit hold callback must be armed');

  await act(async () => {
    releaseExitHold();
  });
  await flush();
  assert.equal(doc.querySelector('#frame-host aside[data-bot-task-deck="true"]'), null, 'Task Deck must unmount once usePresence finishes exit');

  // 6. Fresh mount restores persisted width from localStorage, and double-click resets back to 492px.
  await act(async () => {
    root.render(
      h('div', { id: 'deck-test-remount', key: 'remount' },
        h('section', { id: 'header-host' }, h(UtilitiesComp, { sessionId: 'sess-whale-home' })),
        h('section', { id: 'frame-host' }, h(FrameComp, { sessionId: 'sess-whale-home' }, h('div', null, 'chat'))),
      ),
    );
  });
  await flush();

  const toggleBtn2 = doc.querySelector('#header-host [data-bot-task-deck-toggle="true"]');
  await pressAndClick(toggleBtn2);
  const reopenedAside = doc.querySelector('#frame-host aside[data-bot-task-deck="true"]');
  assert.ok(reopenedAside);
  assert.equal(reopenedAside.style.width, '612px', 'remounted Task Deck must restore persisted width from localStorage');

  const leftHandle2 = reopenedAside.querySelector('[data-resize-edge="left"]');
  await act(async () => {
    leftHandle2.dispatchEvent(new dom.window.MouseEvent('dblclick', { bubbles: true, cancelable: true }));
  });
  await flush();
  assert.equal(reopenedAside.style.width, '492px', 'double-clicking resize handle must reset width to default 492px');
  assert.deepEqual(
    JSON.parse(dom.window.localStorage.getItem(GEOMETRY_STORAGE_KEY) || 'null'),
    { width: 492, height: null },
    'resetting geometry must update localStorage',
  );
});

domTest('Stretched primary card trigger opens BotTaskDetailModal while inline controls (Switch, ▶, 停, 去审批 →) do NOT open modal', async (t) => {
  const standingCard = {
    id: 'stand-1',
    botId: 'bot-whale',
    kind: 'schedule',
    source: 'dsh-schedule',
    sourceId: 'sched-1',
    title: '每日构建巡检',
    cadenceLabel: '每天 09:00',
    enabled: true,
    status: 'active',
    runningNow: false,
    nextRunAt: Date.now() + 3_600_000,
    scheduledAt: null,
    expectedUpdatedAt: '2026-12-20T09:00:00Z',
    lastRun: null,
    promptPreview: '检查 CI 与依赖健康状态',
    canRunNow: true,
    canToggle: true,
    canDelete: true,
  };

  const {
    dom,
    doc,
    root,
    act,
    h,
    rpcCalls,
    host,
    flush,
    pressAndClick,
    slotComp,
  } = createDomHarness(t, {
    rpcOverride: (method, params) => {
      if (method === 'bots.taskDeck.standing.list') {
        return { items: [standingCard] };
      }
      if (method === 'bots.taskDeck.standing.toggle') {
        standingCard.enabled = Boolean(params.enabled);
        standingCard.status = standingCard.enabled ? 'active' : 'paused';
        return { ok: true, card: { ...standingCard } };
      }
      if (method === 'bots.taskDeck.standing.runNow') {
        return { ok: true, admitted: true, card: { ...standingCard, runningNow: true } };
      }
      if (method === 'bots.taskDeck.standing.detail') {
        return {
          card: { ...standingCard },
          prompt: '检查 CI 与依赖健康状态',
          workspace: null,
          safetyPolicy: null,
          liveExecution: { active: false, targetSessionId: 'sess-whale-home', startedAt: null, matchedRunningSessionIds: [] },
          history: [],
        };
      }
      if (method === 'bots.taskDeck.task.detail') {
        return {
          taskId: params.taskId,
          botId: 'bot-whale',
          kind: 'remote-execution',
          status: 'running',
          prompt: '分析客户端打包体积与 tree-shaking 情况',
        };
      }
      if (method === 'bots.work.stop') {
        return { ok: true };
      }
      return undefined;
    },
  });

  const flashEvents = [];
  dom.window.addEventListener('dsh-bots:flash-chat-pane', (e) => flashEvents.push(e.detail));

  const UtilitiesComp = slotComp((d) => d.name === 'conversation.session.header.utilities');
  const FrameComp = slotComp((d) => d.name === 'conversation.hero.frame');

  await act(async () => {
    root.render(
      h('div', null,
        h('section', { id: 'header-host' }, h(UtilitiesComp, { sessionId: 'sess-whale-home' })),
        h('section', { id: 'frame-host' }, h(FrameComp, { sessionId: 'sess-whale-home' }, h('div', null, 'chat'))),
      ),
    );
  });
  await flush();

  const toggleBtn = doc.querySelector('#header-host [data-bot-task-deck-toggle="true"]');
  await pressAndClick(toggleBtn);

  const deckAside = doc.querySelector('#frame-host aside[data-bot-task-deck="true"]');
  assert.ok(deckAside, 'Task Deck must open');

  // Verify zero nested buttons inside stretched primary triggers.
  for (const trigger of deckAside.querySelectorAll('.dsh-td-card-trigger')) {
    assert.equal(trigger.querySelector('button'), null, 'stretched card trigger must contain zero nested buttons');
  }

  // 1. Inline Switch on standing card toggles without opening modal.
  const standingEl = deckAside.querySelector('[data-standing-id="stand-1"]');
  assert.ok(standingEl, 'standing card must render');
  const switchBtn = standingEl.querySelector('[role="switch"]');
  assert.ok(switchBtn, 'standing card Switch must render');
  assert.equal(switchBtn.closest('.dsh-td-card-trigger'), null, 'Switch must not be nested inside primary trigger');
  await pressAndClick(switchBtn);
  assert.equal(doc.querySelector('[role="dialog"]'), null, 'clicking Switch must NOT open BotTaskDetailModal');
  assert.ok(
    rpcCalls.some((c) => c.method === 'bots.taskDeck.standing.toggle' && c.params?.cardId === 'stand-1' && c.params?.enabled === false),
    'clicking Switch must invoke bots.taskDeck.standing.toggle',
  );

  // 2. Inline ▶ (Run now) button on standing card runs task without opening modal.
  const runNowBtn = standingEl.querySelector('button[aria-label^="立即运行"]');
  assert.ok(runNowBtn, 'standing card ▶ Run now button must render');
  await pressAndClick(runNowBtn);
  assert.equal(doc.querySelector('[role="dialog"]'), null, 'clicking ▶ must NOT open BotTaskDetailModal');
  assert.ok(
    rpcCalls.some((c) => c.method === 'bots.taskDeck.standing.runNow' && c.params?.cardId === 'stand-1'),
    'clicking ▶ must invoke bots.taskDeck.standing.runNow',
  );

  // 3. Inline 停 (Stop) button on running card stops task without opening modal.
  const runningCardEl = deckAside.querySelector('[data-task-card-id="sess-worker-run-1"]');
  assert.ok(runningCardEl, 'running task card must render');
  const stopBtn = runningCardEl.querySelector('.dsh-td-card-stop-btn');
  assert.ok(stopBtn, 'running task card 停 stop button must render');
  assert.match(stopBtn.textContent || '', /停/);
  await pressAndClick(stopBtn);
  assert.equal(doc.querySelector('[role="dialog"]'), null, 'clicking 停 must NOT open BotTaskDetailModal');
  assert.ok(
    host.calls.interruptByUser.includes('sess-worker-run-1')
      || rpcCalls.some((c) => c.method === 'bots.work.stop' && c.params?.dispatchId === 'work-run-1'),
    'clicking 停 must invoke stop action',
  );

  // 4. Inline 去审批 → button on waiting_approval card jumps to chat without opening modal.
  const approvalCardEl = deckAside.querySelector('[data-task-card-id="sess-worker-approve-1"]');
  assert.ok(approvalCardEl, 'waiting_approval task card must render');
  const approveJumpBtn = approvalCardEl.querySelector('.dsh-td-card-action-warn');
  assert.ok(approveJumpBtn, 'waiting_approval card 去审批 → button must render');
  assert.match(approveJumpBtn.textContent || '', /去审批 →/);
  await pressAndClick(approveJumpBtn);
  assert.equal(doc.querySelector('[role="dialog"]'), null, 'clicking 去审批 → must NOT open BotTaskDetailModal');
  assert.ok(flashEvents.length >= 1, 'clicking 去审批 → must trigger chat anchor jump');

  // 5. Re-open deck and click stretched primary trigger -> DOES open BotTaskDetailModal (task + standing variants).
  await pressAndClick(toggleBtn);
  const deckAside2 = doc.querySelector('#frame-host aside[data-bot-task-deck="true"]');
  const runTrigger = deckAside2.querySelector('[data-task-card-id="sess-worker-run-1"] .dsh-td-card-trigger');
  assert.ok(runTrigger);
  await pressAndClick(runTrigger);

  const taskModal = doc.querySelector('[role="dialog"][aria-modal="true"] [data-task-detail-variant="task"]');
  assert.ok(taskModal, 'clicking stretched running card trigger must open BotTaskDetailModal (task variant)');

  // Close task modal, then click standing card stretched primary trigger -> opens standing variant.
  const closeTaskModalBtn = taskModal.querySelector('button[aria-label="关闭"]');
  assert.ok(closeTaskModalBtn);
  await pressAndClick(closeTaskModalBtn);
  assert.equal(doc.querySelector('[role="dialog"]'), null);

  const standingTrigger = doc.querySelector('#frame-host aside[data-bot-task-deck="true"] [data-standing-id="stand-1"] .dsh-td-card-trigger');
  assert.ok(standingTrigger);
  await pressAndClick(standingTrigger);
  assert.ok(
    doc.querySelector('[role="dialog"][aria-modal="true"] [data-task-detail-variant="standing"]'),
    'clicking stretched standing card trigger must open BotTaskDetailModal (standing variant)',
  );
});

domTest('Pressing Esc or clicking modal backdrop closes ONLY BotTaskDetailModal while keeping BotTaskDeckPopover open behind it', async (t) => {
  await t.test('fallback ModalDialog path', async (st) => {
    const { doc, root, act, h, flush, pressAndClick, pressKey, slotComp } = createDomHarness(st, {
      rpcOverride: (method, params) => {
        if (method === 'bots.taskDeck.task.detail') {
          return { taskId: params.taskId, botId: 'bot-whale', kind: 'remote-execution', status: 'running' };
        }
        return undefined;
      },
    });
    const UtilitiesComp = slotComp((d) => d.name === 'conversation.session.header.utilities');
    const FrameComp = slotComp((d) => d.name === 'conversation.hero.frame');

    await act(async () => {
      root.render(
        h('div', null,
          h('section', { id: 'header-host' }, h(UtilitiesComp, { sessionId: 'sess-whale-home' })),
          h('section', { id: 'frame-host' }, h(FrameComp, { sessionId: 'sess-whale-home' }, h('div', null, 'chat'))),
        ),
      );
    });
    await flush();

    const toggleBtn = doc.querySelector('#header-host [data-bot-task-deck-toggle="true"]');
    await pressAndClick(toggleBtn);
    assert.ok(doc.querySelector('aside[data-bot-task-deck="true"]'), 'Task Deck must open');

    const cardTrigger = doc.querySelector('[data-task-card-id="sess-worker-run-1"] .dsh-td-card-trigger');
    await pressAndClick(cardTrigger);
    assert.ok(doc.querySelector('[role="dialog"][aria-modal="true"] [data-task-detail-variant="task"]'), 'detail modal must open');

    // 1. Esc closes ONLY BotTaskDetailModal; Task Deck stays open.
    await pressKey(doc, 'Escape');
    assert.equal(doc.querySelector('[role="dialog"]'), null, 'Esc must close BotTaskDetailModal');
    assert.ok(doc.querySelector('aside[data-bot-task-deck="true"]'), 'Esc on modal must keep BotTaskDeckPopover open behind it');

    // 2. Re-open modal and click backdrop -> closes ONLY BotTaskDetailModal; Task Deck stays open.
    await pressAndClick(doc.querySelector('[data-task-card-id="sess-worker-run-1"] .dsh-td-card-trigger'));
    const backdrop = doc.querySelector('.dsh-bots-backdrop');
    assert.ok(backdrop, 'ModalDialog backdrop must render');
    await pressAndClick(backdrop);
    assert.equal(doc.querySelector('[role="dialog"]'), null, 'backdrop click must close BotTaskDetailModal');
    assert.ok(doc.querySelector('aside[data-bot-task-deck="true"]'), 'modal backdrop click must keep BotTaskDeckPopover open behind it');

    // 3. Second Esc (with no modal open) now dismisses BotTaskDeckPopover.
    await pressKey(doc, 'Escape');
    assert.equal(doc.querySelector('aside[data-bot-task-deck="true"]'), null, 'subsequent Esc must close BotTaskDeckPopover');
  });

  await t.test('Harness native Modal primitive path (onClick mask + isBehindModal)', async (st) => {
    const { doc, root, act, h, flush, pressAndClick, pressKey, slotComp } = createDomHarness(st, {
      createUiPrimitives: ({ React, ReactDOM, dom }) => {
        const docRef = dom.window.document;
        let topDialog = null;
        function NativeModal({ open, onClose, title, className, children }) {
          const dialogRef = React.useRef(null);
          React.useLayoutEffect(() => {
            if (!open) return undefined;
            topDialog = dialogRef.current;
            const onKeyDown = (e) => {
              if (e.key === 'Escape' && !e.defaultPrevented) {
                e.preventDefault();
                onClose();
              }
            };
            docRef.addEventListener('keydown', onKeyDown);
            return () => {
              if (topDialog === dialogRef.current) topDialog = null;
              docRef.removeEventListener('keydown', onKeyDown);
            };
          }, [open, onClose]);
          if (!open) return null;
          return ReactDOM.createPortal(
            React.createElement('div', { role: 'presentation', 'data-dsh-motion': 'overlay' },
              React.createElement('div', { 'data-dsh-motion-part': 'mask', 'aria-hidden': 'true', onClick: onClose }),
              React.createElement('div', {
                ref: dialogRef,
                role: 'dialog',
                'aria-modal': 'true',
                'aria-label': title,
                className,
              }, children),
            ),
            docRef.body,
          );
        }
        return {
          Modal: NativeModal,
          isBehindModal: (el) => Boolean(topDialog && el && !topDialog.contains(el)),
          foregroundModalSurfaces: () => (topDialog ? [topDialog] : []),
        };
      },
      rpcOverride: (method, params) => {
        if (method === 'bots.taskDeck.task.detail') {
          return { taskId: params.taskId, botId: 'bot-whale', kind: 'remote-execution', status: 'running' };
        }
        return undefined;
      },
    });

    const UtilitiesComp = slotComp((d) => d.name === 'conversation.session.header.utilities');
    const FrameComp = slotComp((d) => d.name === 'conversation.hero.frame');

    await act(async () => {
      root.render(
        h('div', null,
          h('section', { id: 'header-host' }, h(UtilitiesComp, { sessionId: 'sess-whale-home' })),
          h('section', { id: 'frame-host' }, h(FrameComp, { sessionId: 'sess-whale-home' }, h('div', null, 'chat'))),
        ),
      );
    });
    await flush();

    await pressAndClick(doc.querySelector('#header-host [data-bot-task-deck-toggle="true"]'));
    await pressAndClick(doc.querySelector('[data-task-card-id="sess-worker-run-1"] .dsh-td-card-trigger'));
    assert.ok(doc.querySelector('[role="dialog"][aria-modal="true"]'), 'native Modal must open');

    // Esc closes ONLY native Modal, keeping Task Deck open.
    await pressKey(doc, 'Escape');
    assert.equal(doc.querySelector('[role="dialog"]'), null, 'Esc must close native Modal');
    assert.ok(doc.querySelector('aside[data-bot-task-deck="true"]'), 'Task Deck must stay open after Esc on native Modal');

    // Re-open and click native mask (`pointerdown` + `click` sequence) -> closes ONLY native Modal.
    await pressAndClick(doc.querySelector('[data-task-card-id="sess-worker-run-1"] .dsh-td-card-trigger'));
    const mask = doc.querySelector('[data-dsh-motion-part="mask"]');
    assert.ok(mask, 'native Modal mask must render');
    await pressAndClick(mask);
    assert.equal(doc.querySelector('[role="dialog"]'), null, 'clicking native Modal mask must close modal');
    assert.ok(doc.querySelector('aside[data-bot-task-deck="true"]'), 'clicking native Modal mask must keep Task Deck open behind it');
  });
});

domTest('BotLiveStrip workspace dropdown portals to document.body and resets aria-expanded="false" on outside click', async (t) => {
  const {
    doc,
    root,
    act,
    h,
    rpcCalls,
    flush,
    pressAndClick,
    pressKey,
    slotComp,
  } = createDomHarness(t, {
    rpcOverride: (method) => {
      if (method === 'bots.projects.list') {
        return {
          projects: [
            { id: 'proj-alpha', title: 'Wisle Core', path: '/Users/demo/wisle' },
            { id: 'proj-beta', title: 'Docs Site', path: '/Users/demo/docs' },
          ],
        };
      }
      return undefined;
    },
  });

  const DockComp = slotComp((d) => d.name === 'conversation.input.dock' && d.id === 'dsh-bots-live-strip');
  assert.ok(DockComp, 'BotLiveStrip must be registered in conversation.input.dock');

  await act(async () => {
    root.render(
      h('section', { id: 'dock-host' },
        h('div', { id: 'dock-inner' }, h(DockComp, { sessionId: 'sess-whale-home' })),
      ),
    );
  });
  await flush();

  const dockHost = doc.querySelector('#dock-host');
  const switcherBtn = dockHost.querySelector('[data-bot-workspace-switcher="true"]');
  assert.ok(switcherBtn, 'workspace switcher trigger must render inside BotLiveStrip');
  assert.equal(switcherBtn.getAttribute('aria-haspopup'), 'menu');
  assert.equal(switcherBtn.getAttribute('aria-expanded'), 'false');

  // 1. Click workspace switcher -> dropdown portals directly to document.body (outside #dock-host).
  await pressAndClick(switcherBtn);
  assert.equal(switcherBtn.getAttribute('aria-expanded'), 'true', 'opening dropdown must set aria-expanded="true"');

  const dropdown = doc.querySelector('[data-dsh-bots-popover="workspace-switcher"][role="menu"]');
  assert.ok(dropdown, 'workspace switcher dropdown menu must mount');
  assert.equal(dropdown.parentElement, doc.body, 'workspace dropdown must portal directly to document.body');
  assert.equal(dockHost.contains(dropdown), false, 'workspace dropdown must NOT be nested inside dock host');

  // 2. Outside click dismisses dropdown and resets aria-expanded="false".
  const outsideTarget = doc.querySelector('#outside-target');
  await pressAndClick(outsideTarget);
  assert.equal(doc.querySelector('[data-dsh-bots-popover="workspace-switcher"]'), null, 'outside click must dismiss workspace dropdown');
  assert.equal(switcherBtn.getAttribute('aria-expanded'), 'false', 'outside click must reset aria-expanded="false"');

  // 3. Escape dismisses dropdown and resets aria-expanded="false".
  await pressAndClick(switcherBtn);
  assert.equal(switcherBtn.getAttribute('aria-expanded'), 'true');
  await pressKey(doc, 'Escape');
  assert.equal(doc.querySelector('[data-dsh-bots-popover="workspace-switcher"]'), null, 'Escape must dismiss workspace dropdown');
  assert.equal(switcherBtn.getAttribute('aria-expanded'), 'false', 'Escape must reset aria-expanded="false"');

  // 4. Selecting another workspace invokes bots.update and resets aria-expanded="false".
  await pressAndClick(switcherBtn);
  const betaItem = [...doc.querySelectorAll('[data-dsh-bots-popover="workspace-switcher"] [role="menuitemradio"]')]
    .find((el) => (el.textContent || '').includes('Docs Site'));
  assert.ok(betaItem, 'second workspace option must render');
  await pressAndClick(betaItem);
  assert.equal(switcherBtn.getAttribute('aria-expanded'), 'false');
  assert.ok(
    rpcCalls.some((c) => c.method === 'bots.update' && c.params?.botId === 'bot-whale' && c.params?.projectId === 'proj-beta'),
    'selecting workspace must invoke bots.update with new projectId',
  );
});

domTest('BotWorktreeReviewCard triggers CAS diff/merge/drift/discard flows with destructive confirmation', async (t) => {
  let mergeAttempt = 0;
  let diffVersion = 1;

  const {
    doc,
    root,
    act,
    h,
    rpcCalls,
    flush,
    pressAndClick,
    slotComp,
  } = createDomHarness(t, {
    rpcOverride: (method, params) => {
      if (method === 'bots.taskDeck.work.diff') {
        const v = diffVersion;
        return {
          ok: true,
          botId: params.botId,
          dispatchId: params.dispatchId,
          branch: params.branchName || 'bot/feat-task-deck',
          targetRef: 'HEAD',
          targetOid: v === 1 ? 'aaaa1111bbbb2222cccc3333dddd4444eeee5555' : 'ffff9999eeee8888dddd7777cccc6666bbbb5555',
          expectedTargetOid: v === 1 ? 'aaaa1111bbbb2222cccc3333dddd4444eeee5555' : 'ffff9999eeee8888dddd7777cccc6666bbbb5555',
          candidateOid: '1111222233334444555566667777888899990000',
          treeOid: '2222333344445555666677778888999900001111',
          expectedSourceTreeOid: '2222333344445555666677778888999900001111',
          files: [{ path: 'src/app.ts', status: 'M', additions: 12, deletions: 3 }],
          diff: '+export const taskDeckVerified = true;\n-export const legacy = false;',
          mergePreview: { clean: true, summary: '1 file changed, clean fast-forward' },
        };
      }
      if (method === 'bots.taskDeck.work.merge') {
        mergeAttempt += 1;
        if (mergeAttempt === 1) {
          return {
            __rpcError: {
              code: 'target_ref_drifted',
              message: 'target_ref_drifted: HEAD moved while reviewing',
            },
          };
        }
        return { ok: true, merged: true };
      }
      if (method === 'bots.taskDeck.work.discard') {
        return { ok: true, discarded: true };
      }
      if (method === 'bots.taskDeck.task.detail') {
        return { taskId: params.taskId, botId: 'bot-whale', kind: 'remote-execution', status: 'review_ready' };
      }
      return undefined;
    },
  });

  const ToolViewComp = slotComp((d) => d.name === 'tool.call.toolview' && d.key === 'bot_delegate');
  const FrameComp = slotComp((d) => d.name === 'conversation.hero.frame');
  assert.ok(ToolViewComp, 'BotDelegateToolView must be registered in tool.call.toolview');

  const makeWorktreeBlock = (dispatchId, branch, worktreePath) => ({
    kind: 'result',
    argsRaw: JSON.stringify({
      description: `实现任务 ${dispatchId}`,
      workspace: '/Users/demo/wisle',
      isolation: 'worktree',
    }),
    result: JSON.stringify({
      ok: true,
      kind: 'local',
      childId: `child-${dispatchId}`,
      dispatchId,
      description: `实现任务 ${dispatchId}`,
      isolation: 'worktree',
      worktree: {
        path: worktreePath,
        branch,
        repoRoot: '/Users/demo/wisle',
        baseCommit: 'HEAD',
        status: 'ready',
      },
    }),
  });

  await act(async () => {
    root.render(
      h('div', null,
        h('section', { id: 'frame-host' }, h(FrameComp, { sessionId: 'sess-whale-home' }, h('div', null, 'chat'))),
        h('section', { id: 'delegate-merge-host' }, h(ToolViewComp, {
          phase: 'result',
          callId: 'call-merge-1',
          toolName: 'bot_delegate',
          sessionId: 'sess-whale-home',
          botId: 'bot-whale',
          block: makeWorktreeBlock('disp-merge-1', 'bot/feat-merge', '/Users/demo/wisle/.agents/worktrees/disp-merge-1'),
        })),
        h('section', { id: 'delegate-discard-host' }, h(ToolViewComp, {
          phase: 'result',
          callId: 'call-discard-1',
          toolName: 'bot_delegate',
          sessionId: 'sess-whale-home',
          botId: 'bot-whale',
          block: makeWorktreeBlock('disp-discard-1', 'bot/feat-discard', '/Users/demo/wisle/.agents/worktrees/disp-discard-1'),
        })),
      ),
    );
  });
  await flush();

  // 1. Clicking BotDelegateToolView primary trigger opens BotTaskDetailModal.
  const delegateTrigger = doc.querySelector('#delegate-merge-host .dsh-td-inline-trigger');
  assert.ok(delegateTrigger, 'BotDelegateToolView primary trigger must render');
  await pressAndClick(delegateTrigger);
  const openedDetail = doc.querySelector('[role="dialog"][aria-modal="true"] [data-task-detail-variant="task"]');
  assert.ok(openedDetail, 'clicking BotDelegateToolView must open BotTaskDetailModal');
  await pressAndClick(openedDetail.querySelector('button[aria-label="关闭"]'));
  assert.equal(doc.querySelector('[role="dialog"]'), null);

  // 2. Expand inline BotWorktreeReviewCard -> auto-loads CAS diff.
  const reviewToggle1 = doc.querySelector('#delegate-merge-host .dsh-td-card-action-accent');
  assert.ok(reviewToggle1, 'Review toggle button must render on review_ready worktree card');
  await pressAndClick(reviewToggle1);

  const reviewCard1 = doc.querySelector('#delegate-merge-host [data-bot-worktree-review]');
  assert.ok(reviewCard1, 'BotWorktreeReviewCard must render when expanded');
  assert.ok(
    rpcCalls.some((c) => c.method === 'bots.taskDeck.work.diff' && c.params?.dispatchId === 'disp-merge-1'),
    'opening review card must invoke bots.taskDeck.work.diff',
  );
  assert.match(reviewCard1.textContent || '', /taskDeckVerified = true/, 'diff content must render');
  assert.match(reviewCard1.textContent || '', /无冲突/, 'clean merge badge must render');

  // 3. First merge attempt hits CAS drift -> error alert + disabled merge/discard + Re-inspect recovery -> second merge succeeds with updated CAS OIDs.
  const mergeBtn = reviewCard1.querySelector('[data-worktree-action="merge"]');
  assert.ok(mergeBtn);
  await pressAndClick(mergeBtn);
  assert.equal(
    rpcCalls.filter((c) => c.method === 'bots.taskDeck.work.merge').length,
    0,
    'clicking Approve & merge must require confirmation before calling RPC',
  );
  const confirmMerge1 = doc.querySelector('[role="alertdialog"] .dsh-bots-modal-footer button[data-variant="primary"]');
  assert.ok(confirmMerge1, 'merge confirmation dialog must open');
  await pressAndClick(confirmMerge1);

  assert.ok(reviewCard1.querySelector('[role="alert"]'), 'CAS drift error must render role="alert" banner');
  assert.equal(reviewCard1.querySelector('[data-worktree-action="merge"]').disabled, true, 'CAS drift must disable merge until re-inspected');
  assert.equal(reviewCard1.querySelector('[data-worktree-action="discard"]').disabled, true, 'CAS drift must disable discard until re-inspected');

  diffVersion = 2;
  const refreshBtn = reviewCard1.querySelector('[data-worktree-action="refresh"]');
  assert.ok(refreshBtn, 'CAS drift must show Re-inspect button');
  await pressAndClick(refreshBtn);
  assert.equal(reviewCard1.querySelector('[data-worktree-action="merge"]').disabled, false, 'Re-inspect must re-enable merge');

  await pressAndClick(reviewCard1.querySelector('[data-worktree-action="merge"]'));
  const confirmMerge2 = doc.querySelector('[role="alertdialog"] .dsh-bots-modal-footer button[data-variant="primary"]');
  assert.ok(confirmMerge2);
  await pressAndClick(confirmMerge2);

  const mergeCalls = rpcCalls.filter((c) => c.method === 'bots.taskDeck.work.merge' && c.params?.dispatchId === 'disp-merge-1');
  assert.equal(mergeCalls.length, 2);
  assert.equal(mergeCalls[1].params.sourceRef, '1111222233334444555566667777888899990000');
  assert.equal(mergeCalls[1].params.expectedTargetOid, 'ffff9999eeee8888dddd7777cccc6666bbbb5555');
  assert.equal(mergeCalls[1].params.expectedSourceTreeOid, '2222333344445555666677778888999900001111');
  assert.equal(
    doc.querySelector('#delegate-merge-host [data-bot-worktree-review]')?.getAttribute('data-outcome'),
    'merged',
    'successful CAS merge must transition card to data-outcome="merged"',
  );

  // 4. Destructive Discard flow: requires danger confirmation; cancel aborts without RPC; confirm invokes CAS discard.
  const reviewToggle2 = doc.querySelector('#delegate-discard-host .dsh-td-card-action-accent');
  await pressAndClick(reviewToggle2);
  const reviewCard2 = doc.querySelector('#delegate-discard-host [data-bot-worktree-review]');
  assert.ok(reviewCard2);

  const discardBtn = reviewCard2.querySelector('[data-worktree-action="discard"]');
  await pressAndClick(discardBtn);
  assert.equal(
    rpcCalls.filter((c) => c.method === 'bots.taskDeck.work.discard').length,
    0,
    'clicking Discard must require destructive confirmation before calling RPC',
  );
  const discardDialog = doc.querySelector('[role="alertdialog"]');
  assert.ok(discardDialog, 'Discard must open destructive alertdialog');
  assert.ok(discardDialog.querySelector('button[data-variant="danger"]'), 'Discard dialog must mark confirm button as danger');

  // Cancel first -> no RPC sent.
  const cancelBtn = [...discardDialog.querySelectorAll('.dsh-bots-modal-footer button')]
    .find((btn) => !btn.getAttribute('data-variant'));
  assert.ok(cancelBtn);
  await pressAndClick(cancelBtn);
  assert.equal(doc.querySelector('[role="alertdialog"]'), null, 'Cancel must close destructive dialog');
  assert.equal(rpcCalls.filter((c) => c.method === 'bots.taskDeck.work.discard').length, 0, 'Cancel must not invoke discard RPC');

  // Confirm danger action -> invokes CAS bots.taskDeck.work.discard with expectedSourceTreeOid.
  await pressAndClick(discardBtn);
  const dangerConfirmBtn = doc.querySelector('[role="alertdialog"] .dsh-bots-modal-footer button[data-variant="danger"]');
  assert.ok(dangerConfirmBtn);
  await pressAndClick(dangerConfirmBtn);

  const discardCall = rpcCalls.find((c) => c.method === 'bots.taskDeck.work.discard' && c.params?.dispatchId === 'disp-discard-1');
  assert.ok(discardCall, 'confirming destructive Discard must invoke bots.taskDeck.work.discard');
  assert.equal(discardCall.params.expectedSourceTreeOid, '2222333344445555666677778888999900001111');
  assert.equal(discardCall.params.branchName, 'bot/feat-discard');
  assert.equal(
    doc.querySelector('#delegate-discard-host [data-bot-worktree-review]')?.getAttribute('data-outcome'),
    'discarded',
    'successful CAS discard must transition card to data-outcome="discarded"',
  );
});

domTest('BotTaskDetailModal loads subagent transcripts via discriminated Harness SessionPageRequest (address + maxMessages) and renders entries', async (t) => {
  const {
    doc,
    root,
    act,
    h,
    host,
    flush,
    pressAndClick,
    slotComp,
  } = createDomHarness(t, {
    sessionList: {
      byId: {
        'sess-whale-home': {
          id: 'sess-whale-home',
          title: 'Home Chat',
          running: false,
        },
        'sess-sub-oneshot': {
          id: 'sess-sub-oneshot',
          parentSessionId: 'sess-whale-home',
          displayTitle: '子代理日志验证任务',
          running: true,
          createdAt: Date.now() - 15_000,
        },
        'sess-sub-nested': {
          id: 'sess-sub-nested',
          parentSessionId: 'sess-sub-oneshot',
          displayTitle: '嵌套子代理',
          running: false,
          createdAt: Date.now() - 10_000,
        },
        'sess-sub-default-mode': {
          id: 'sess-sub-default-mode',
          parentSessionId: 'sess-whale-home',
          displayTitle: '默认模式子代理',
          running: true,
          createdAt: Date.now() - 5_000,
        },
        'sess-external-1': {
          id: 'sess-external-1',
          displayTitle: '外部会话任务',
          running: true,
          createdAt: Date.now() - 2_000,
        },
      },
      projectionsBySession: {
        'sess-whale-home': {
          values: {
            subagentCatalog: [
              { id: 'sess-sub-oneshot', label: '子代理日志验证任务', mode: 'one-shot' },
              { id: 'sess-sub-default-mode', label: '默认模式子代理' },
              { id: 'sess-external-1', label: '外部会话任务', mode: 'external' },
            ],
          },
        },
        'sess-sub-oneshot': {
          values: {
            subagentCatalog: [
              { id: 'sess-sub-nested', label: '嵌套子代理', mode: 'continuable' },
            ],
          },
        },
      },
    },
    sessionPage: async (req) => {
      if (req?.address?.kind === 'subagent' && req.address.childSessionId === 'sess-sub-oneshot') {
        return {
          ok: true,
          value: {
            cursor: 3,
            hasMore: false,
            records: [
              {
                type: 'event',
                event: {
                  type: 'tool/call',
                  seq: 1,
                  time: 1_700_000_001_000,
                  data: {
                    turn: 1,
                    step: 0,
                    callId: 'call-grep-1',
                    name: 'grep_search',
                    arguments: '{"query":"SessionPageRequest"}',
                  },
                },
              },
              {
                type: 'event',
                event: {
                  type: 'tool/result',
                  seq: 2,
                  time: 1_700_000_002_000,
                  data: {
                    turn: 1,
                    step: 0,
                    message: {
                      role: 'tool',
                      toolCallId: 'call-grep-1',
                      source: { kind: 'tool', callId: 'call-grep-1' },
                      content: [{ type: 'text', text: 'matched 2 files' }],
                      isError: false,
                    },
                  },
                },
              },
              {
                type: 'event',
                event: {
                  type: 'assistant/message',
                  seq: 3,
                  time: 1_700_000_003_000,
                  data: {
                    turn: 1,
                    step: 1,
                    message: {
                      role: 'assistant',
                      content: [{ type: 'text', text: '已完成 SessionPageRequest 合同排查并定位根因。' }],
                    },
                  },
                },
              },
            ],
          },
        };
      }
      if (req?.address?.kind === 'subagent' && req.address.childSessionId === 'sess-sub-nested') {
        return {
          ok: true,
          value: {
            cursor: 1,
            hasMore: false,
            records: [
              {
                type: 'event',
                event: {
                  type: 'assistant/message',
                  seq: 1,
                  time: 1_700_000_004_000,
                  data: {
                    turn: 1,
                    step: 0,
                    message: {
                      role: 'assistant',
                      content: [{ type: 'text', text: '嵌套子代理日志加载成功。' }],
                    },
                  },
                },
              },
            ],
          },
        };
      }
      if (req?.address?.kind === 'subagent' && req.address.childSessionId === 'sess-sub-default-mode') {
        return {
          ok: true,
          value: {
            cursor: 1,
            hasMore: false,
            records: [
              {
                type: 'event',
                event: {
                  type: 'assistant/message',
                  seq: 1,
                  time: 1_700_000_005_000,
                  data: {
                    turn: 1,
                    step: 0,
                    message: {
                      role: 'assistant',
                      content: [{ type: 'text', text: '默认 continuable 模式子代理输出。' }],
                    },
                  },
                },
              },
            ],
          },
        };
      }
      if (req?.address?.kind === 'session' && req.address.sessionId === 'sess-external-1') {
        return {
          ok: true,
          value: {
            cursor: 1,
            hasMore: false,
            records: [
              {
                type: 'event',
                event: {
                  type: 'assistant/message',
                  seq: 1,
                  time: 1_700_000_006_000,
                  data: {
                    turn: 1,
                    step: 0,
                    message: {
                      role: 'assistant',
                      content: [{ type: 'text', text: '普通 session 地址日志加载成功。' }],
                    },
                  },
                },
              },
            ],
          },
        };
      }
      return { ok: false, error: { code: 'subagent/not-found', message: 'unexpected address' } };
    },
    rpcOverride: (method, params) => {
      if (method === 'bots.taskDeck.task.detail') {
        return {
          taskId: params.taskId,
          botId: 'bot-whale',
          kind: 'subagent',
          status: 'running',
          parentSessionId: 'sess-whale-home',
          childSessionId: params.taskId,
          prompt: '验证子代理 transcript 日志加载',
        };
      }
      return undefined;
    },
  });

  const UtilitiesComp = slotComp((d) => d.name === 'conversation.session.header.utilities');
  const FrameComp = slotComp((d) => d.name === 'conversation.hero.frame');

  await act(async () => {
    root.render(
      h('div', null,
        h('section', { id: 'header-host' }, h(UtilitiesComp, { sessionId: 'sess-whale-home' })),
        h('section', { id: 'frame-host' }, h(FrameComp, { sessionId: 'sess-whale-home' }, h('div', null, 'chat'))),
      ),
    );
  });
  await flush();

  // Open Task Deck and click the subagent card whose mode in subagentCatalog is 'one-shot' (with a nested 'continuable' child).
  await pressAndClick(doc.querySelector('#header-host [data-bot-task-deck-toggle="true"]'));
  const subCardTrigger = doc.querySelector('[data-task-card-id="sess-sub-oneshot"] .dsh-td-card-trigger');
  assert.ok(subCardTrigger, 'subagent task card must render from subagentCatalog');
  await pressAndClick(subCardTrigger);

  const modal = doc.querySelector('[role="dialog"][aria-modal="true"] [data-task-detail-variant="task"]');
  assert.ok(modal, 'BotTaskDetailModal must open for subagent task');

  // Verify exact discriminated SessionPageRequest payloads (kind: 'subagent', maxMessages: 40, NO limit).
  assert.equal(host.calls.sessionPage.length, 2, 'must load primary subagent and nested subagent pages');
  assert.deepEqual(host.calls.sessionPage[0], {
    address: {
      kind: 'subagent',
      parentSessionId: 'sess-whale-home',
      childSessionId: 'sess-sub-oneshot',
      mode: 'one-shot',
    },
    maxMessages: 40,
  });
  assert.equal('limit' in host.calls.sessionPage[0], false, 'session.page request must NOT pass deprecated/invalid limit field');
  assert.deepEqual(host.calls.sessionPage[1], {
    address: {
      kind: 'subagent',
      parentSessionId: 'sess-sub-oneshot',
      childSessionId: 'sess-sub-nested',
      mode: 'continuable',
    },
    maxMessages: 40,
  });
  assert.equal('limit' in host.calls.sessionPage[1], false);

  // Expand primary & nested subagent rows and verify rendered transcript entries and recent tool activity.
  const primaryRow = modal.querySelector('[data-subagent-id="sess-sub-oneshot"]');
  assert.ok(primaryRow, 'primary subagent row must render');
  await pressAndClick(primaryRow.querySelector('.dsh-td-subagent-toggle'));
  const primaryLog = primaryRow.querySelector('[data-subagent-log="sess-sub-oneshot"]');
  assert.ok(primaryLog, 'primary subagent log panel must expand');
  assert.match(primaryLog.textContent || '', /grep_search/, 'tool/call entry must render in subagent transcript');
  assert.match(primaryLog.textContent || '', /已完成 SessionPageRequest 合同排查并定位根因/, 'assistant/message text must render in subagent transcript');
  assert.match(modal.textContent || '', /grep_search/, 'recent tool activity must reflect parsed tool/call');

  const nestedRow = modal.querySelector('[data-subagent-id="sess-sub-nested"]');
  assert.ok(nestedRow, 'nested subagent row must render');
  await pressAndClick(nestedRow.querySelector('.dsh-td-subagent-toggle'));
  const nestedLog = nestedRow.querySelector('[data-subagent-log="sess-sub-nested"]');
  assert.ok(nestedLog, 'nested subagent log panel must expand');
  assert.match(nestedLog.textContent || '', /嵌套子代理日志加载成功/, 'nested subagent transcript entry must render');

  // Close modal and open the second subagent (omits mode in catalog -> defaults to 'continuable', single subagent auto-expands logs).
  await pressAndClick(modal.querySelector('button[aria-label="关闭"]'));
  assert.equal(doc.querySelector('[role="dialog"]'), null);

  const defaultModeTrigger = doc.querySelector('[data-task-card-id="sess-sub-default-mode"] .dsh-td-card-trigger');
  assert.ok(defaultModeTrigger);
  await pressAndClick(defaultModeTrigger);

  assert.equal(host.calls.sessionPage.length, 3);
  assert.deepEqual(host.calls.sessionPage[2], {
    address: {
      kind: 'subagent',
      parentSessionId: 'sess-whale-home',
      childSessionId: 'sess-sub-default-mode',
      mode: 'continuable',
    },
    maxMessages: 40,
  });

  const modal2 = doc.querySelector('[role="dialog"][aria-modal="true"] [data-task-detail-variant="task"]');
  assert.ok(modal2);
  const autoExpandedLog = modal2.querySelector('[data-subagent-log="sess-sub-default-mode"]');
  assert.ok(autoExpandedLog, 'single subagent with transcript entries must auto-expand its log view');
  assert.match(autoExpandedLog.textContent || '', /默认 continuable 模式子代理输出/);

  // Close modal and open the external session task -> uses discriminated `{ kind: 'session', sessionId }` address.
  await pressAndClick(modal2.querySelector('button[aria-label="关闭"]'));
  assert.equal(doc.querySelector('[role="dialog"]'), null);

  const externalTrigger = doc.querySelector('[data-task-card-id="sess-external-1"] .dsh-td-card-trigger');
  assert.ok(externalTrigger);
  await pressAndClick(externalTrigger);

  assert.equal(host.calls.sessionPage.length, 4);
  assert.deepEqual(host.calls.sessionPage[3], {
    address: {
      kind: 'session',
      sessionId: 'sess-external-1',
    },
    maxMessages: 40,
  });
  const modal3 = doc.querySelector('[role="dialog"][aria-modal="true"] [data-task-detail-variant="task"]');
  assert.ok(modal3);
  const externalLog = modal3.querySelector('[data-subagent-log="sess-external-1"]');
  assert.ok(externalLog);
  assert.match(externalLog.textContent || '', /普通 session 地址日志加载成功/);
});

domTest('strict throwing Cordis Context & sub-service Proxy: BotTaskDeckToggle, BotTaskDeckPopover, BotLiveStrip, BotPendingJumpPill, and BotDelegateToolView mount and react with zero inject crashes', async (t) => {
  const consoleErrors = [];
  const origConsoleError = console.error;
  console.error = (...args) => {
    consoleErrors.push(args.map((a) => (a instanceof Error ? a.message : String(a))).join(' '));
  };
  t.after(() => {
    console.error = origConsoleError;
  });

  const fixtures = defaultFixtures();
  fixtures.chatsByBot['bot-whale'].chats[0].running = [];

  const sessionList = {
    byId: {
      'sess-whale-home': {
        id: 'sess-whale-home',
        displayTitle: '鲸鱼娘',
        running: false,
      },
      'sess-sub-strict-1': {
        id: 'sess-sub-strict-1',
        parentSessionId: 'sess-whale-home',
        displayTitle: '严格代理子代理任务',
        cwd: '/Users/demo/work/wisle',
        running: true,
        createdAt: Date.now() - 4_000,
      },
    },
    projectionsBySession: {
      'sess-whale-home': {
        state: 'ready',
        values: {
          subagentCatalog: [
            { id: 'sess-sub-strict-1', label: '严格代理子代理任务', mode: 'continuable', createdAt: Date.now() - 4_000 },
          ],
        },
      },
      'sess-sub-strict-1': {
        state: 'ready',
        values: {
          workingDirectory: '/Users/demo/work/wisle',
          tokenUsage: { totalTokens: 1200 },
        },
      },
    },
  };

  const initialStatusMap = new Map([
    [
      'sess-sub-strict-1',
      {
        running: true,
        pendingInteraction: {
          kind: 'approval',
          id: 'appr-strict-1',
          summary: '等待用户确认严格代理测试',
        },
      },
    ],
  ]);

  const { doc, root, act, h, flush, pressAndClick, slotComp, host } = createDomHarness(t, {
    strictCordisProxy: true,
    initiallyInactiveServices: ['uiSession.sessionStatus'],
    fixtures,
    sessionList,
    statusMap: initialStatusMap,
    sessionPage: async (req) => ({
      ok: true,
      value: {
        records: [
          {
            seq: 1,
            time: Date.now() - 2_000,
            event: {
              type: 'assistant/message',
              data: { text: `严格 Cordis Proxy 日志已加载 (${req.address.kind})` },
            },
          },
        ],
      },
    }),
    rpcOverride: async (method, params) => {
      if (method === 'bots.projects.list') {
        return {
          projects: [{ id: 'proj-alpha', title: 'Wisle', path: '/Users/demo/work/wisle' }],
        };
      }
      if (method === 'bots.taskDeck.standing.list') {
        return { items: zhFixtures.standingItems };
      }
      if (method === 'bots.taskDeck.task.detail') {
        return {
          taskId: params.taskId,
          childSessionId: params.taskId,
          parentSessionId: 'sess-whale-home',
          status: 'running',
          prompt: '验证严格 Cordis Proxy 下全部前端入口零报错',
        };
      }
      if (method === 'bots.projects.list') {
        return {
          projects: [{ id: 'proj-alpha', title: 'Wisle', path: '/Users/demo/work/wisle' }],
        };
      }
      return undefined;
    },
  });

  // Verify the strict Proxy genuinely enforces Cordis inject semantics before testing UI slots.
  assert.throws(() => host.ctx.uiSession, /cannot get property "uiSession" without inject/);
  assert.throws(() => host.ctx.workspaces, /cannot get property "workspaces" without inject/);
  assert.throws(() => host.ctx.remote.subagents, /cannot get property "remote\.subagents" without inject/);
  assert.throws(() => host.ctx.remote.session, /cannot get property "remote\.session" without inject/);
  assert.throws(() => host.ctx.get('uiSession').sessionStatus, /cannot get property "uiSession\.sessionStatus" without inject/);

  const LeadingComp = slotComp((d) => d.name === 'conversation.session.header.leading');
  const UtilitiesComp = slotComp((d) => d.name === 'conversation.session.header.utilities');
  const DockComp = slotComp((d) => d.name === 'conversation.input.dock');
  const FrameComp = slotComp((d) => d.name === 'conversation.hero.frame');
  const DelegateToolComp = slotComp((d) => d.name === 'tool.call.toolview' && d.key === 'bot_delegate');

  assert.ok(LeadingComp && UtilitiesComp && DockComp && FrameComp && DelegateToolComp, 'all bot UI slots must register under strict Cordis Proxy');

  await act(async () => {
    root.render(
      h('div', null,
        h('header', { id: 'header-host' },
          h(LeadingComp, { sessionId: 'sess-whale-home' }),
          h(UtilitiesComp, { sessionId: 'sess-whale-home' }),
        ),
        h('section', { id: 'frame-host' },
          h(FrameComp, { sessionId: 'sess-whale-home' },
            h('div', { 'data-conversation-scroll': 'true' },
              h(DelegateToolComp, {
                phase: 'result',
                callId: 'call-strict-1',
                toolName: 'bot_delegate',
                sessionId: 'sess-whale-home',
                block: {
                  kind: 'result',
                  argsRaw: JSON.stringify({ description: '严格代理委派任务', workspace: '/Users/demo/work/wisle' }),
                  result: JSON.stringify({
                    ok: true,
                    kind: 'local',
                    childId: 'sess-sub-strict-1',
                    description: '严格代理委派任务',
                  }),
                },
              }),
            ),
          ),
        ),
        h('section', { id: 'dock-host' },
          h(DockComp, { sessionId: 'sess-whale-home' }),
        ),
      ),
    );
  });
  await flush();

  // Leading title marker for P2-G classic-mode deduplication must be present.
  const leadingEl = doc.querySelector('#header-host [data-dsh-bots-conv-leading="bot-whale"]');
  assert.ok(leadingEl, 'BotConversationLeading must mount under strict Cordis Proxy');
  assert.equal(leadingEl.getAttribute('data-conversation-leading-title'), 'true');

  // Toggle button mounts cleanly even before optional `uiSession.sessionStatus` activates.
  const toggleBtn = doc.querySelector('#header-host [data-dsh-bots-conv-action="task-deck"]');
  assert.ok(toggleBtn, 'BotTaskDeckToggle must mount with data-dsh-bots-conv-action="task-deck"');
  assert.equal(toggleBtn.getAttribute('data-bot-task-deck-toggle'), 'true');
  assert.equal(toggleBtn.getAttribute('data-running'), 'true');
  assert.equal(toggleBtn.getAttribute('data-attention'), null, 'before uiSession.sessionStatus activates, attention is not yet reported');

  // Live strip and inline delegate card also mount cleanly under strict Cordis Proxy.
  const liveStrip = doc.querySelector('#dock-host [data-bot-live-strip="bot-whale"]');
  assert.ok(liveStrip, 'BotLiveStrip must mount under strict Cordis Proxy');
  const delegateCard = doc.querySelector('[data-bot-delegate-card="sess-sub-strict-1"]');
  assert.ok(delegateCard, 'BotDelegateToolView must mount under strict Cordis Proxy');
  assert.equal(delegateCard.getAttribute('data-status'), 'running');

  // Late-arriving optional service: activating `uiSession.sessionStatus` must reactively
  // propagate waiting_approval into BotTaskDeckToggle, BotLiveStrip, and BotDelegateToolView!
  await act(async () => {
    host.activateService('uiSession.sessionStatus');
  });
  await flush();

  assert.equal(toggleBtn.getAttribute('data-attention'), 'true', 'BotTaskDeckToggle must react to late-arriving uiSession.sessionStatus');
  assert.match(liveStrip.textContent || '', /待审批/, 'BotLiveStrip must react to late-arriving uiSession.sessionStatus');
  assert.equal(delegateCard.getAttribute('data-status'), 'waiting_approval', 'BotDelegateToolView must react to late-arriving uiSession.sessionStatus');

  // Open BotTaskDeckPopover, open TaskDetailModal (invoking remote.session via ctx.get),
  // and click Stop (invoking remote.subagents via ctx.get) — all with zero Proxy throws!
  await pressAndClick(toggleBtn);
  const deck = doc.querySelector('aside[data-bot-task-deck="true"]');
  assert.ok(deck, 'BotTaskDeckPopover must open cleanly under strict Cordis Proxy');
  const cardTrigger = deck.querySelector('[data-task-card-id="sess-sub-strict-1"] .dsh-td-card-trigger');
  assert.ok(cardTrigger, 'subagent card must render inside BotTaskDeckPopover');

  await pressAndClick(cardTrigger);
  const detailModal = doc.querySelector('[role="dialog"][aria-modal="true"] [data-task-detail-variant="task"]');
  assert.ok(detailModal, 'BotTaskDetailModal must open under strict Cordis Proxy');
  assert.equal(host.calls.sessionPage.length, 1, 'fetchTaskDetail must load subagent transcript via remote.session');
  assert.match(detailModal.textContent || '', /严格 Cordis Proxy 日志已加载/);

  // Close detail modal, transition status back to running so the Stop button renders,
  // and strictly assert stopTask invokes remote.subagents.interruptByUser via ctx.get!
  await pressAndClick(detailModal.querySelector('button[aria-label="关闭"]'));
  await act(async () => {
    host.setStatusMap(new Map([['sess-sub-strict-1', { running: true }]]));
  });
  await flush();

  assert.equal(delegateCard.getAttribute('data-status'), 'running', 'BotDelegateToolView must reflect statusMap update back to running');
  const stopBtn = deck.querySelector('[data-task-card-id="sess-sub-strict-1"] .dsh-td-card-stop-btn');
  assert.ok(stopBtn, 'running subagent card must render .dsh-td-card-stop-btn');
  await pressAndClick(stopBtn);
  assert.deepEqual(
    host.calls.interruptByUser,
    ['sess-sub-strict-1'],
    'stopTask must call remote.subagents.interruptByUser via ctx.get without triggering sub-service inject trap',
  );

  assert.deepEqual(consoleErrors, [], `expected zero console errors under strict Cordis Proxy, got: ${consoleErrors.join(' | ')}`);
});

domTest('Soak v2 polish: BotLiveStrip pointer-events & composer alignment (P1-1/P2-1), frame CSS mirroring without viewport double-subtraction (P1-2), clean line-clamping (P2-2), bot_work title+live timer & zh-CN/en-US standing labels (P2-3)', async (t) => {
  const started54sAgo = Date.now() - 54_000;
  const longGoalPrompt = [
    'Line 1: Audit every live Electron soak v2 finding and trace each bug to its root CSS or data cause.',
    'Line 2: Ensure zero temporary hacks or weakened assertions remain in any client or backend file.',
    'Line 3: Keep collapsed task goal blocks strictly line-clamped on a zero-padding inner text element.',
    'Line 4: Verify no fourth line bleeds into bottom padding or gets sliced horizontally in half.',
  ].join('\n');

  const makeSoakFixtures = () => {
    const f = defaultFixtures();
    f.chatsByBot['bot-whale'].chats[0].running = [
      {
        id: 'work-soak-1',
        dispatchId: 'disp-raw-uuid-9999',
        taskId: 'disp-raw-uuid-9999',
        title: '修复 Electron 巡检 5 项缺陷',
        state: 'running',
        createdAt: started54sAgo,
        startedAt: started54sAgo,
        statusText: '正在校验 CSS 与单元测试',
        worktreePath: '/Users/demo/work/wisle/.agents/worktrees/subagent-soak',
        repoRoot: '/Users/demo/work/wisle',
        branch: 'subagent/soak-fix',
      },
    ];
    f.standingItems = [
      {
        id: 'look-around',
        botId: 'bot-whale',
        kind: 'look-around',
        sourceId: 'look-around',
        title: 'Look Around',
        promptPreview: 'Read-only proactive sweep for open items, pending reviews, and workspace updates.',
        cadenceLabel: 'Every 4 hours, 8 AM to 8 PM (weekdays)',
        cadence: { kind: 'look-around', every: 'every-4h', weekdaysOnly: true },
        enabled: true,
        status: 'active',
        runningNow: false,
        lastRun: null,
        nextRunAt: Date.now() + 3_600_000,
        canToggle: true,
        canRunNow: true,
        canDelete: false,
        expectedUpdatedAt: 1,
        metadata: { hasCustomFocus: false, focus: '' },
      },
      {
        id: 'schedule:hourly-1',
        botId: 'bot-whale',
        kind: 'schedule',
        sourceId: 'hourly-1',
        title: '每小时健康巡检',
        promptPreview: '检查仓库构建状态与未处理的后台工作树改动，若出现失败或阻塞请第一时间给出清晰摘要供人工确认。',
        cadenceLabel: 'Every hour',
        cadence: { kind: 'every', everySeconds: 3600 },
        enabled: true,
        status: 'active',
        runningNow: false,
        lastRun: null,
        nextRunAt: Date.now() + 3_600_000,
        canToggle: true,
        canRunNow: true,
        canDelete: true,
        expectedUpdatedAt: 2,
      },
      {
        id: 'schedule:daily-1',
        botId: 'bot-whale',
        kind: 'schedule',
        sourceId: 'daily-1',
        title: '晨间站会摘要',
        promptPreview: '汇总昨日完成项与今日计划',
        cadenceLabel: 'Daily at 09:00',
        cadence: { kind: 'daily', time: '09:00' },
        enabled: true,
        status: 'active',
        runningNow: false,
        lastRun: null,
        nextRunAt: Date.now() + 7_200_000,
        canToggle: true,
        canRunNow: true,
        canDelete: true,
        expectedUpdatedAt: 3,
      },
      {
        id: 'schedule:weekday-1',
        botId: 'bot-whale',
        kind: 'schedule',
        sourceId: 'weekday-1',
        title: '晚间发布检查',
        promptPreview: '核对工作日晚间集成流水线',
        cadenceLabel: 'Weekdays at 18:00',
        cadence: { kind: 'cron', expression: '0 18 * * 1-5' },
        enabled: true,
        status: 'active',
        runningNow: false,
        lastRun: null,
        nextRunAt: Date.now() + 10_800_000,
        canToggle: true,
        canRunNow: true,
        canDelete: true,
        expectedUpdatedAt: 4,
      },
      {
        id: 'schedule:monday-1',
        botId: 'bot-whale',
        kind: 'schedule',
        sourceId: 'monday-1',
        title: '周一依赖审计',
        promptPreview: '扫描过时依赖与安全公告',
        cadenceLabel: 'Cron: 0 9 * * 1',
        cadence: { kind: 'cron', expression: '0 9 * * 1' },
        enabled: true,
        status: 'active',
        runningNow: false,
        lastRun: null,
        nextRunAt: Date.now() + 14_400_000,
        canToggle: true,
        canRunNow: true,
        canDelete: true,
        expectedUpdatedAt: 5,
      },
    ];
    return f;
  };

  // --- Phase A: zh-CN verification (P1-1, P2-1, P1-2, P2-2, P2-3) ---
  await t.test('zh-CN live strip, frame clearance, line clamps, bot_work timer, and localized standing labels', async (st) => {
  const zhFixtures = makeSoakFixtures();
  const zhHarness = createDomHarness(st, {
    locale: 'zh-CN',
    fixtures: zhFixtures,
    rpcOverride: async (method, params) => {
      if (method === 'bots.projects.list') {
        return {
          projects: [{ id: 'proj-alpha', title: 'Wisle', path: '/Users/demo/work/wisle' }],
        };
      }
      if (method === 'bots.taskDeck.standing.list') {
        return { items: zhFixtures.standingItems };
      }
      if (method === 'bots.taskDeck.task.detail') {
        return {
          taskId: params.taskId,
          dispatchId: 'disp-raw-uuid-9999',
          status: 'running',
          title: '修复 Electron 巡检 5 项缺陷',
          prompt: longGoalPrompt,
          startedAt: started54sAgo,
          updatedAt: Date.now(),
          worktree: {
            exists: false,
            branch: 'subagent/soak-fix',
            worktreePath: '/Users/demo/work/wisle/.agents/worktrees/subagent-soak',
            repoRoot: '/Users/demo/work/wisle',
            reviewReady: false,
          },
          brief: { steps: [{ seq: 1, summary: '正在校验 CSS 与单元测试' }] },
          inlineAnchor: { callId: null, parentSessionId: 'sess-whale-home', sessionId: params.taskId },
        };
      }
      if (method === 'bots.taskDeck.standing.detail') {
        const card = zhFixtures.standingItems.find((item) => item.id === params.cardId);
        return {
          card,
          prompt: card?.kind === 'look-around'
            ? 'Read-only Look Around sweep (Every 4 hours, 8 AM to 8 PM (weekdays)).\nFocus: Inspect open items, pending work, unreviewed workspaces, and actionable updates.'
            : longGoalPrompt,
          safetyPolicy: {
            mode: 'read-only',
            label: card?.kind === 'look-around'
              ? 'Read-only sweep · No approval prompts'
              : 'Unattended pulse · Read-only / no destructive actions',
            description: 'Unattended scheduled run.',
          },
          history: [],
          workspace: { id: 'proj-alpha', name: 'Wisle', path: '/Users/demo/work/wisle' },
        };
      }
      return undefined;
    },
  });

  const cssText = zhHarness.doc.head.querySelector('style[data-dsh-whale-style="src/client/styles/bot-task-deck.css"]')?.textContent || '';

  // P1-1: BotLiveStrip pills & dropdown explicitly restore pointer-events: auto over .composerStack pointer-events: none.
  assert.match(cssText, /\.dsh-td-live-strip\s*\{[^}]*pointer-events:\s*none;/s);
  assert.match(cssText, /\.dsh-td-live-strip\s*>\s*\*\s*\{[^}]*pointer-events:\s*auto;/s);
  assert.match(cssText, /\.dsh-td-strip-pill\s*\{[^}]*pointer-events:\s*auto;/s);
  assert.match(cssText, /\.dsh-td-ws-dropdown\s*\{[^}]*pointer-events:\s*auto;/s);

  // P2-1: BotLiveStrip centers on the exact inherited Harness composer width tokens (never non-inheriting --dsh-conversation-column-width).
  assert.match(
    cssText,
    /\.dsh-td-live-strip\s*\{[^}]*width:\s*calc\(100%\s*-\s*2\s*\*\s*var\(--dsh-composer-side-clearance,\s*16px\)\);[^}]*max-width:\s*var\(--dsh-composer-resized-width,\s*var\(--dsh-composer-card-max-width,\s*var\(--dsh-chat-content-width,\s*752px\)\)\);[^}]*margin:\s*0\s+auto;/s,
    '.dsh-td-live-strip must align with composer card using inherited width + side-clearance tokens',
  );
  assert.doesNotMatch(cssText, /--dsh-conversation-column-width|--dsh-chat-user-width/);

  // P2-2: Strict 2-line clamp on zero-padding, non-stretching .dsh-td-card-summary and 3-line clamp on zero-padding .dsh-td-prompt-text.
  assert.match(
    cssText,
    /\.dsh-td-card-summary\s*\{[^}]*padding:\s*0;[^}]*line-height:\s*17px;[^}]*max-height:\s*34px;[^}]*-webkit-line-clamp:\s*2;[^}]*overflow:\s*hidden;[^}]*flex:\s*0\s+0\s+auto;/s,
    '.dsh-td-card-summary must enforce 2-line clamp at exact 34px without flex stretching',
  );
  assert.match(
    cssText,
    /\.dsh-td-prompt-text\s*\{[^}]*padding:\s*0;/s,
    '.dsh-td-prompt-text must have zero padding so line-clamp clips cleanly at the line box edge',
  );
  assert.match(
    cssText,
    /\.dsh-td-prompt-clamped\s*\{[^}]*-webkit-line-clamp:\s*3;[^}]*overflow:\s*hidden;[^}]*max-height:\s*60px;/s,
    '.dsh-td-prompt-clamped must clamp cleanly at 3 lines (60px) with overflow: hidden',
  );

  const FrameComp = zhHarness.slotComp((d) => d.name === 'conversation.hero.frame');
  const DockComp = zhHarness.slotComp((d) => d.name === 'conversation.input.dock');

  await zhHarness.act(async () => {
    zhHarness.root.render(
      zhHarness.h('div', null,
        zhHarness.h('section', { id: 'frame-host' },
          zhHarness.h(FrameComp, { sessionId: 'sess-whale-home' },
            zhHarness.h('div', {
              'data-conversation-scroll': 'true',
              style: {
                '--dsh-conversation-viewport-height': '516px',
                '--dsh-composer-height': '178px',
                '--dsh-composer-live-height': '178px',
              },
            }, 'chat-body'),
          ),
        ),
        zhHarness.h('section', { id: 'dock-host' },
          zhHarness.h(DockComp, { sessionId: 'sess-whale-home' }),
        ),
      ),
    );
  });
  await zhHarness.flush();

  // P1-2: BotConversationFrame mirrors --dsh-composer-height WITHOUT mirroring --dsh-conversation-viewport-height.
  const convFrame = zhHarness.doc.querySelector('.dsh-bots-conv-frame');
  assert.ok(convFrame, '.dsh-bots-conv-frame must render');
  assert.equal(convFrame.style.getPropertyValue('--dsh-composer-height'), '178px');
  assert.equal(
    convFrame.style.getPropertyValue('--dsh-conversation-viewport-height'),
    '',
    'BotConversationFrame must NOT mirror --dsh-conversation-viewport-height (avoids 314px clamp under first-dock)',
  );

  // P1-1: Real pointer click on workspace switcher & live activity pill inside BotLiveStrip both work.
  const wsBtn = zhHarness.doc.querySelector('#dock-host [data-bot-workspace-switcher="true"]');
  const runPill = zhHarness.doc.querySelector('#dock-host [data-bot-live-strip-deck-trigger="true"]');
  assert.ok(wsBtn && runPill, 'BotLiveStrip workspace switcher and running pill must render');

  await zhHarness.pressAndClick(wsBtn);
  assert.equal(wsBtn.getAttribute('aria-expanded'), 'true');
  assert.ok(zhHarness.doc.body.querySelector('.dsh-td-ws-dropdown[role="menu"]'), 'workspace menu must open on real click');

  await zhHarness.pressAndClick(runPill);
  const deck = zhHarness.doc.querySelector('aside[data-bot-task-deck="true"]');
  assert.ok(deck, 'clicking live activity pill must open Task Deck');

  // P2-3 (part 1): bot_work card shows real human title (not raw dispatch_id) AND non-0:00 elapsed timer!
  const workCard = deck.querySelector('[data-task-card-id="disp-raw-uuid-9999"]');
  assert.ok(workCard, 'bot_work-backed running card must render');
  assert.match(workCard.textContent || '', /修复 Electron 巡检 5 项缺陷/);
  assert.doesNotMatch(workCard.textContent || '', /disp-raw-uuid-9999/);
  const cardTimer = workCard.querySelector('.dsh-td-timer');
  assert.ok(cardTimer, 'running bot_work card must render ElapsedTimer');
  assert.notEqual(cardTimer.textContent?.trim(), '0:00', 'bot_work elapsed timer must reflect startedAt (~54s), never stuck at 0:00');
  assert.match(cardTimer.textContent?.trim() || '', /^0:5[3-9]|^1:0\d$/);

  // Open Variant A task detail modal -> verify real title, ticking timer, AND zero-padding inner .dsh-td-prompt-clamped (P2-2)!
  await zhHarness.pressAndClick(workCard.querySelector('.dsh-td-card-trigger'));
  const taskModal = zhHarness.doc.querySelector('[role="dialog"][aria-modal="true"] [data-task-detail-variant="task"]');
  assert.ok(taskModal, 'Task Detail Modal must open for bot_work task');
  assert.match(taskModal.querySelector('.dsh-td-modal-title')?.textContent || '', /修复 Electron 巡检 5 项缺陷/);
  const modalTimers = [...taskModal.querySelectorAll('.dsh-td-timer')].map((el) => el.textContent?.trim());
  assert.ok(modalTimers.length >= 2, 'Task Detail Modal must show both header and subagent elapsed timers');
  for (const val of modalTimers) {
    assert.notEqual(val, '0:00', 'modal timers must not be stuck at 0:00');
  }
  const clampedGoal = taskModal.querySelector('.dsh-td-prompt-box > .dsh-td-prompt-text.dsh-td-prompt-clamped');
  assert.ok(clampedGoal, 'collapsed long Task Goal must place .dsh-td-prompt-clamped on zero-padding inner .dsh-td-prompt-text');
  const expandBtn = taskModal.querySelector('.dsh-td-link-btn');
  assert.ok(expandBtn, 'long Task Goal must render expand toggle');
  await zhHarness.pressAndClick(expandBtn);
  assert.equal(taskModal.querySelector('.dsh-td-prompt-clamped'), null, 'expanding Task Goal must remove .dsh-td-prompt-clamped');
  await zhHarness.pressAndClick(taskModal.querySelector('button[aria-label="关闭"]'));

  // P2-3 (part 2): zh-CN standing cards render localized Look Around title/summary + Chinese cadence chips!
  const laCard = deck.querySelector('[data-standing-id="look-around"]');
  assert.ok(laCard, 'Look Around standing card must render');
  assert.match(laCard.textContent || '', /主动巡视/);
  assert.match(laCard.textContent || '', /每 4 小时（08:00–20:00，工作日）/);
  const laInfo = laCard.querySelector('button[aria-label="关于「主动巡视」的说明"]');
  assert.ok(laInfo, 'Look Around card must expose an InfoTip for the default summary');
  assert.doesNotMatch(laCard.textContent || '', /Look Around|Every 4 hours/);

  assert.match(deck.querySelector('[data-standing-id="schedule:hourly-1"]')?.textContent || '', /每小时/);
  assert.match(deck.querySelector('[data-standing-id="schedule:daily-1"]')?.textContent || '', /每天 09:00/);
  assert.match(deck.querySelector('[data-standing-id="schedule:weekday-1"]')?.textContent || '', /工作日 18:00/);
  assert.match(deck.querySelector('[data-standing-id="schedule:monday-1"]')?.textContent || '', /每周一 09:00/);

  // Open schedule Standing Detail Modal in zh-CN -> localized safety banner heading & cadence chip!
  await zhHarness.pressAndClick(deck.querySelector('[data-standing-id="schedule:hourly-1"] .dsh-td-card-trigger'));
  const schedModal = zhHarness.doc.querySelector('[role="dialog"][aria-modal="true"] [data-task-detail-variant="standing"]');
  assert.ok(schedModal, 'Standing Detail Modal must open');
  assert.match(schedModal.textContent || '', /无人值守保护/);
  assert.doesNotMatch(schedModal.textContent || '', /Unattended pulse/);
  assert.ok(schedModal.querySelector('button[aria-label="关于「无人值守保护」的说明"]'));
  assert.ok(schedModal.querySelector('.dsh-td-prompt-box > .dsh-td-prompt-text.dsh-td-prompt-clamped'));
  await zhHarness.pressAndClick(schedModal.querySelector('button[aria-label="关闭"]'));

  // Open Look Around Detail Modal in zh-CN -> localized title, prompt & safety banner!
  await zhHarness.pressAndClick(laCard.querySelector('.dsh-td-card-trigger'));
  const laModal = zhHarness.doc.querySelector('[role="dialog"][aria-modal="true"] [data-task-detail-variant="standing"]');
  assert.ok(laModal, 'Look Around Detail Modal must open');
  assert.match(laModal.querySelector('.dsh-td-modal-title')?.textContent || '', /主动巡视/);
  assert.match(laModal.textContent || '', /只读免打扰模式/);
  assert.ok(laModal.querySelector('button[aria-label="关于「只读免打扰模式」的说明"]'));
  assert.match(laModal.textContent || '', /只读主动巡视（每 4 小时（08:00–20:00，工作日））/);
  await zhHarness.pressAndClick(laModal.querySelector('button[aria-label="关闭"]'));
  });

  // --- Phase B: en-US verification (P2-3 stays natural English in en-US) ---
  await t.test('en-US standing cards and safety banner stay natural English', async (st) => {
  const enFixtures = makeSoakFixtures();
  const enHarness = createDomHarness(st, {
    locale: 'en-US',
    fixtures: enFixtures,
    rpcOverride: async (method, params) => {
      if (method === 'bots.taskDeck.standing.list') {
        return { items: enFixtures.standingItems };
      }
      if (method === 'bots.taskDeck.standing.detail') {
        const card = enFixtures.standingItems.find((item) => item.id === params.cardId);
        return {
          card,
          prompt: longGoalPrompt,
          safetyPolicy: {
            mode: 'read-only',
            label: 'Unattended pulse · Read-only / no destructive actions',
            description: 'Unattended scheduled run.',
          },
          history: [],
        };
      }
      return undefined;
    },
  });

  const EnHeaderComp = enHarness.slotComp((d) => d.name === 'conversation.session.header.utilities');
  const EnFrameComp = enHarness.slotComp((d) => d.name === 'conversation.hero.frame');
  await enHarness.act(async () => {
    enHarness.root.render(
      enHarness.h('div', null,
        enHarness.h('header', { id: 'en-header' }, enHarness.h(EnHeaderComp, { sessionId: 'sess-whale-home' })),
        enHarness.h('section', { id: 'en-frame' }, enHarness.h(EnFrameComp, { sessionId: 'sess-whale-home' }, 'chat')),
      ),
    );
  });
  await enHarness.flush();
  await enHarness.pressAndClick(enHarness.doc.querySelector('#en-header [data-bot-task-deck-toggle="true"]'));
  const enDeck = enHarness.doc.querySelector('#en-frame aside[data-bot-task-deck="true"]');
  assert.ok(enDeck, 'Task Deck must open in en-US');
  assert.match(enDeck.querySelector('[data-standing-id="look-around"]')?.textContent || '', /Look around/);
  assert.match(enDeck.querySelector('[data-standing-id="look-around"]')?.textContent || '', /Every 4 hours, 8 AM to 8 PM \(weekdays\)/);
  assert.match(enDeck.querySelector('[data-standing-id="schedule:hourly-1"]')?.textContent || '', /Every hour/);
  assert.match(enDeck.querySelector('[data-standing-id="schedule:daily-1"]')?.textContent || '', /Daily at 09:00/);
  assert.match(enDeck.querySelector('[data-standing-id="schedule:weekday-1"]')?.textContent || '', /Weekdays at 18:00/);
  assert.match(enDeck.querySelector('[data-standing-id="schedule:monday-1"]')?.textContent || '', /Mon at 09:00/);

  await enHarness.pressAndClick(enDeck.querySelector('[data-standing-id="schedule:hourly-1"] .dsh-td-card-trigger'));
  const enSchedModal = enHarness.doc.querySelector('[role="dialog"][aria-modal="true"] [data-task-detail-variant="standing"]');
  assert.ok(enSchedModal);
  assert.match(enSchedModal.textContent || '', /Unattended protection/);
  assert.ok(enSchedModal.querySelector('button[aria-label="About Unattended protection"]'));
  });
});
