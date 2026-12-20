// Regression tests for popovers and dropdown menus in `vendor/dsh-whale/client/client.js`.
// Verifies realistic browser pointer/mouse sequences (pointerdown -> mousedown -> mouseup -> click),
// ensuring clicking an already-open menu's trigger toggles it closed rather than closing on
// pointerdown/mousedown and immediately reopening on click.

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
  'conversation.hero.frame',
  'main',
  'sidebar.right.pane.tab',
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
        homeSessionId: 'sess-whale-home',
        chatSessionId: 'sess-whale-home',
        homePath: 'C:/Users/demo/.whaleisle/bots/bot-whale',
        needsYouCount: 0,
      },
      {
        id: 'bot-scout',
        name: '巡检官',
        purpose: '夜间巡检',
        avatar: 'mascot:A1',
        avatarColor: '#8b5cf6',
        paused: false,
        dotState: 'idle',
        homeSessionId: 'sess-scout-home',
        chatSessionId: 'sess-scout-home',
        homePath: 'C:/Users/demo/.whaleisle/bots/bot-scout',
        needsYouCount: 0,
      },
    ],
    groups: [],
    chatsByBot: {
      'bot-whale': {
        botId: 'bot-whale',
        chats: [
          { chatId: 'sess-whale-home', sessionId: 'sess-whale-home', origin: 'home', title: 'Home Chat' },
          { chatId: 'sess-whale-side', sessionId: 'sess-whale-side', origin: 'side', title: '支线讨论' },
          { chatId: 'sess-whale-work', sessionId: 'sess-whale-work', origin: 'work', title: 'Worker · repo' },
        ],
      },
      'bot-scout': {
        botId: 'bot-scout',
        chats: [
          { chatId: 'sess-scout-home', sessionId: 'sess-scout-home', origin: 'home', title: 'Home Chat' },
        ],
      },
    },
    needsYou: {},
    needsYouAt: Date.now(),
  };
}

function makeHarnessCtx(disposers) {
  const declared = new Set(ALL_SLOT_SPECS);
  const registrations = [];
  const calls = { openSession: [] };
  const services = {
    sessions: {
      list: {
        getSnapshot: () => ({ byId: {} }),
        subscribe: () => () => {},
      },
    },
    uiWorkspace: { openSession: async (id) => { calls.openSession.push(id); } },
    sidebarRight: { openTab: () => {}, openTabIn: () => true },
    sidebarRightTabs: { register: () => () => {} },
  };
  const ctx = {
    locale: {
      register: () => () => {},
      getLocale: () => ({ active: 'zh-CN' }),
      subscribe: () => () => {},
    },
    layout: { selectPanel: () => {} },
    settingsNavigation: { open: () => {}, close: () => {} },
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
      cb(ctx);
      return () => {};
    },
    effect: (fn) => {
      const dispose = fn();
      if (typeof dispose === 'function') disposers.push(dispose);
      return () => dispose?.();
    },
  };
  return { ctx, registrations, calls };
}

function createDomHarness(t, options = {}) {
  const dom = new JSDOM('<!doctype html><html><head></head><body><main></main><div id="outside-target">outside</div></body></html>', {
    url: 'http://localhost:3123/',
    pretendToBeVisual: true,
  });
  // Ensure minimal-motion instant presence transitions so closed popovers unmount deterministically.
  dom.window.document.documentElement.setAttribute('data-dsh-minimal', 'true');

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
      else if (body.method === 'bots.chat.open') {
        const bot = fixtures.bots.find((b) => b.id === body.params?.botId);
        result = { sessionId: bot?.chatSessionId ?? bot?.homeSessionId ?? 'sess-whale-home' };
      } else if (body.method === 'bots.import.sources') {
        result = {
          sources: [
            {
              id: 'src-orca-1',
              name: '导入示例队友',
              source: 'orca',
              path: 'C:/Users/demo/.orca/bots/demo',
              avatar: 'mascot:W1',
              avatarColor: '#3b82f6',
              imported: false,
            },
          ],
        };
      }
      else if (body.method === 'bots.settings.set') {
        Object.assign(fixtures, body.params);
        result = { ok: true };
      } else if (body.method === 'bots.agentChoices') {
        result = { models: [] };
      } else if (body.method === 'bots.crew.list') {
        result = [];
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

  const { React, ReactJsxRuntime, ReactDOM, createRoot, act, h } = loadReactModules();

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
      Image: options.Image ?? dom.window.Image,
      URL: options.URL ?? URL,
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
  const host = makeHarnessCtx(disposers);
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

  // Realistic browser left-button click sequence: pointerdown -> mousedown -> mouseup -> click.
  const pressAndClick = async (target) => {
    await act(async () => {
      target.dispatchEvent(new dom.window.Event('pointerdown', { bubbles: true, cancelable: true }));
      target.dispatchEvent(new dom.window.MouseEvent('mousedown', { bubbles: true, cancelable: true, button: 0 }));
      target.dispatchEvent(new dom.window.Event('pointerup', { bubbles: true, cancelable: true }));
      target.dispatchEvent(new dom.window.MouseEvent('mouseup', { bubbles: true, cancelable: true, button: 0 }));
      target.dispatchEvent(new dom.window.MouseEvent('click', { bubbles: true, cancelable: true, button: 0 }));
    });
    await flush();
  };

  const pressKey = async (target, key) => {
    await act(async () => {
      const event = new dom.window.KeyboardEvent('keydown', { key, bubbles: true, cancelable: true });
      const notPrevented = target.dispatchEvent(event);
      if (notPrevented && (key === 'Enter' || key === ' ') && target.tagName === 'BUTTON') {
        target.dispatchEvent(new dom.window.MouseEvent('click', { bubbles: true, cancelable: true, button: 0 }));
      }
    });
    await flush();
  };

  const slotComp = (predicate) => host.registrations.find((r) => predicate(r.decl))?.component;

  return {
    dom,
    doc: dom.window.document,
    root,
    act,
    h,
    rpcCalls,
    eventSources,
    fixtures,
    host,
    flush,
    pressAndClick,
    pressKey,
    slotComp,
  };
}

domTest('SidebarBotsSection top action popovers toggle closed on second click, switch cleanly, and dismiss on outside click / Escape / keyboard', async (t) => {
  const { doc, root, act, h, flush, pressAndClick, pressKey, slotComp } = createDomHarness(t);
  const SidebarComp = slotComp((d) => d.name === 'sidebar.sections.before');
  const OverlayComp = slotComp((d) => d.name === 'shell.overlay' && d.id === 'dsh-bots.modals');

  await act(async () => {
    root.render(h('div', null, h(SidebarComp, { wide: true }), h(OverlayComp, {})));
  });
  await flush();

  const headerActions = doc.querySelector('.dsh-bots-header-actions');
  assert.ok(headerActions, 'sidebar bots header actions must render');
  const actionButtons = [...headerActions.querySelectorAll(':scope > button.dsh-bots-icon-btn')];
  assert.equal(actionButtons.length, 2, 'header actions must have create (+) and options (···) buttons');
  const [createBtn, optionsBtn] = actionButtons;
  const outsideTarget = doc.querySelector('#outside-target');

  const hasEl = (selector) => Boolean(doc.querySelector(selector));

  // 1. Options button: click to open -> click again (including nested SVG) closes without reopening.
  assert.equal(optionsBtn.getAttribute('aria-haspopup'), 'menu');
  assert.equal(optionsBtn.getAttribute('aria-expanded'), 'false');
  await pressAndClick(optionsBtn);
  assert.equal(hasEl('[data-dsh-bots-popover="options"]'), true, 'OptionsPopover must open on first click');
  assert.equal(optionsBtn.getAttribute('aria-expanded'), 'true');

  // Clicking an inner SVG child of the trigger button must also toggle closed cleanly.
  const optionsIcon = optionsBtn.querySelector('svg') ?? optionsBtn;
  await pressAndClick(optionsIcon);
  assert.equal(hasEl('[data-dsh-bots-popover="options"]'), false, 'OptionsPopover must close on second click (not reopen)');
  assert.equal(optionsBtn.getAttribute('aria-expanded'), 'false');

  // 2. Create (+) button: click to open -> click again closes without reopening.
  assert.equal(createBtn.getAttribute('aria-haspopup'), 'menu');
  assert.equal(createBtn.getAttribute('aria-expanded'), 'false');
  await pressAndClick(createBtn);
  assert.equal(hasEl('[data-dsh-bots-popover="create"]'), true, 'CreateMenuPopover must open on first click');
  assert.equal(createBtn.getAttribute('aria-expanded'), 'true');

  const createIcon = createBtn.querySelector('svg') ?? createBtn;
  await pressAndClick(createIcon);
  assert.equal(hasEl('[data-dsh-bots-popover="create"]'), false, 'CreateMenuPopover must close on second click (not reopen)');
  assert.equal(createBtn.getAttribute('aria-expanded'), 'false');

  // 3. Switching directly between Options and Create popovers in one click.
  await pressAndClick(optionsBtn);
  assert.equal(hasEl('[data-dsh-bots-popover="options"]'), true);
  assert.equal(hasEl('[data-dsh-bots-popover="create"]'), false);

  await pressAndClick(createBtn);
  assert.equal(hasEl('[data-dsh-bots-popover="options"]'), false, 'switching to Create must close Options');
  assert.equal(hasEl('[data-dsh-bots-popover="create"]'), true, 'switching to Create must open Create in one click');

  await pressAndClick(optionsBtn);
  assert.equal(hasEl('[data-dsh-bots-popover="create"]'), false, 'switching back to Options must close Create');
  assert.equal(hasEl('[data-dsh-bots-popover="options"]'), true, 'switching back to Options must open Options in one click');

  // 4. Outside click dismisses active popover.
  await pressAndClick(outsideTarget);
  assert.equal(hasEl('[data-dsh-bots-popover="options"]'), false, 'outside click must dismiss OptionsPopover');
  assert.equal(optionsBtn.getAttribute('aria-expanded'), 'false');

  // 5. Escape dismisses active popover and restores focus when focus was inside the popover.
  await pressAndClick(optionsBtn);
  const firstOptionItem = doc.querySelector('[data-dsh-bots-popover="options"] button');
  assert.ok(firstOptionItem);
  firstOptionItem.focus();
  await pressKey(firstOptionItem, 'Escape');
  assert.equal(hasEl('[data-dsh-bots-popover="options"]'), false, 'Escape must dismiss OptionsPopover');
  assert.equal(doc.activeElement === optionsBtn, true, 'Escape from inside popover must restore focus to trigger');

  // 6. Keyboard Enter and Space toggle open and closed cleanly.
  optionsBtn.focus();
  await pressKey(optionsBtn, 'Enter');
  assert.equal(hasEl('[data-dsh-bots-popover="options"]'), true, 'Enter must open OptionsPopover');
  await pressKey(optionsBtn, 'Enter');
  assert.equal(hasEl('[data-dsh-bots-popover="options"]'), false, 'second Enter must close OptionsPopover');

  createBtn.focus();
  await pressKey(createBtn, ' ');
  assert.equal(hasEl('[data-dsh-bots-popover="create"]'), true, 'Space must open CreateMenuPopover');
  await pressKey(createBtn, ' ');
  assert.equal(hasEl('[data-dsh-bots-popover="create"]'), false, 'second Space must close CreateMenuPopover');

  // 7. External unified searchQuery filters bots and hides the section cleanly when zero bots match.
  assert.equal(doc.querySelector('.dsh-bots-search-input'), null, 'inline bots search box must be absent');
  await act(async () => {
    root.render(h('div', null, h(SidebarComp, { wide: true, searchQuery: '鲸鱼娘' }), h(OverlayComp, {})));
  });
  await flush();
  assert.ok(doc.querySelector('.dsh-bots-section'), 'matching unified search must keep bots section visible');

  await act(async () => {
    root.render(h('div', null, h(SidebarComp, { wide: true, searchQuery: 'definitely-no-bot-match-xyz' }), h(OverlayComp, {})));
  });
  await flush();
  assert.equal(doc.querySelector('.dsh-bots-section'), null, 'zero-match unified search must hide bots section');
});

domTest('BotSubChatList, BotChatsTab, AvatarPickerPopover, and inline menus toggle closed cleanly on second click', async (t) => {
  const {
    dom,
    doc,
    root,
    act,
    h,
    flush,
    pressAndClick,
    pressKey,
    slotComp,
  } = createDomHarness(t);
  const SidebarComp = slotComp((d) => d.name === 'sidebar.sections.before');
  const RightPanelComp = slotComp((d) => d.name === 'sidebar.right.pane.tab');
  const LeadingComp = slotComp((d) => d.name === 'conversation.session.header.leading');
  const OverlayComp = slotComp((d) => d.name === 'shell.overlay' && d.id === 'dsh-bots.modals');

  await act(async () => {
    root.render(h('div', null,
      h(SidebarComp, { wide: true }),
      h('section', { id: 'right-panel-host' }, h(RightPanelComp, { botId: 'bot-whale' })),
      h('section', { id: 'leading-host' }, h(LeadingComp, { sessionId: 'sess-whale-home' })),
      h(OverlayComp, {}),
    ));
  });
  await flush();

  const outsideTarget = doc.querySelector('#outside-target');
  const hasEl = (selector) => Boolean(doc.querySelector(selector));

  // 1. BotSubChatList '...' button: open -> second click closes -> switch to second row -> Escape closes.
  const subMoreButtons = [...doc.querySelectorAll('.dsh-bots-subrow-more-btn')];
  assert.ok(subMoreButtons.length >= 2, 'BotSubChatList must render at least 2 chat row action buttons');
  const [subMore1, subMore2] = subMoreButtons;

  await pressAndClick(subMore1);
  assert.equal(hasEl('.dsh-bots-chat-row-menu'), true, 'BotSubChatList menu must open on first click');
  assert.equal(subMore1.getAttribute('aria-expanded'), 'true');

  await pressAndClick(subMore1.querySelector('svg') ?? subMore1);
  assert.equal(hasEl('.dsh-bots-chat-row-menu'), false, 'BotSubChatList menu must close on second click');
  assert.equal(subMore1.getAttribute('aria-expanded'), 'false');

  await pressAndClick(subMore1);
  await pressAndClick(subMore2);
  assert.equal(hasEl('.dsh-bots-chat-row-menu'), true, 'clicking another row action button must switch menu open');
  assert.equal(subMore1.getAttribute('aria-expanded'), 'false');
  assert.equal(subMore2.getAttribute('aria-expanded'), 'true');

  await pressKey(doc, 'Escape');
  assert.equal(hasEl('.dsh-bots-chat-row-menu'), false, 'Escape must close BotSubChatList menu');

  // 2. BotPanelHeader AvatarPickerPopover: open -> second click closes -> outside click closes -> Escape closes.
  const headerAvatarBtn = doc.querySelector('#right-panel-host .dsh-bots-panel-avatar-trigger');
  assert.ok(headerAvatarBtn, 'BotPanelHeader avatar trigger must render');
  await pressAndClick(headerAvatarBtn);
  assert.equal(hasEl('[data-dsh-bots-popover="avatar-picker"]'), true, 'AvatarPickerPopover must open on first click');
  assert.equal(headerAvatarBtn.getAttribute('aria-expanded'), 'true');

  await pressAndClick(headerAvatarBtn);
  assert.equal(hasEl('[data-dsh-bots-popover="avatar-picker"]'), false, 'AvatarPickerPopover must close on second click');
  assert.equal(headerAvatarBtn.getAttribute('aria-expanded'), 'false');

  await pressAndClick(headerAvatarBtn);
  assert.equal(hasEl('[data-dsh-bots-popover="avatar-picker"]'), true);
  await pressAndClick(outsideTarget);
  assert.equal(hasEl('[data-dsh-bots-popover="avatar-picker"]'), false, 'outside click must close AvatarPickerPopover');

  await pressAndClick(headerAvatarBtn);
  assert.equal(hasEl('[data-dsh-bots-popover="avatar-picker"]'), true);
  await pressKey(doc, 'Escape');
  assert.equal(hasEl('[data-dsh-bots-popover="avatar-picker"]'), false, 'Escape must close AvatarPickerPopover');

  // 3. BotPanelHeader inline '...' menu regression check.
  const panelMoreBtn = doc.querySelector('#right-panel-host .dsh-bots-pmenu-wrap > button[aria-haspopup="menu"]');
  assert.ok(panelMoreBtn);
  await pressAndClick(panelMoreBtn);
  assert.equal(panelMoreBtn.getAttribute('aria-expanded'), 'true');
  await pressAndClick(panelMoreBtn);
  assert.equal(panelMoreBtn.getAttribute('aria-expanded'), 'false');

  // 4. BotConversationLeading pill menu regression check.
  const leadingPill = doc.querySelector('#leading-host .dsh-bots-conv-pill');
  assert.ok(leadingPill);
  await pressAndClick(leadingPill);
  assert.equal(leadingPill.getAttribute('aria-expanded'), 'true');
  await pressAndClick(leadingPill);
  assert.equal(leadingPill.getAttribute('aria-expanded'), 'false');

  // 5. BotChatsTab '...' row action menu: open -> second click closes -> switch to another row -> outside click closes.
  const tabBtns = [...doc.querySelectorAll('#right-panel-host [role="tab"]')];
  assert.equal(tabBtns.length, 4);
  await pressAndClick(tabBtns[2]);
  const chatMoreBtns = [...doc.querySelectorAll('#right-panel-host .dsh-bots-chat-more-btn')];
  assert.ok(chatMoreBtns.length >= 2, 'BotChatsTab must render at least 2 chat row more buttons');
  const [chatMore1, chatMore2] = chatMoreBtns;

  await pressAndClick(chatMore1);
  assert.equal(hasEl('[data-dsh-bots-popover="chats-row-menu"]'), true, 'BotChatsTab menu must open on first click');
  assert.equal(chatMore1.getAttribute('aria-expanded'), 'true');

  await pressAndClick(chatMore1.querySelector('svg') ?? chatMore1);
  assert.equal(hasEl('[data-dsh-bots-popover="chats-row-menu"]'), false, 'BotChatsTab menu must close on second click');
  assert.equal(chatMore1.getAttribute('aria-expanded'), 'false');

  await pressAndClick(chatMore1);
  await pressAndClick(chatMore2);
  assert.equal(hasEl('[data-dsh-bots-popover="chats-row-menu"]'), true, 'clicking second chat row button must switch menu');
  assert.equal(chatMore1.getAttribute('aria-expanded'), 'false');
  assert.equal(chatMore2.getAttribute('aria-expanded'), 'true');

  await pressAndClick(outsideTarget);
  assert.equal(hasEl('[data-dsh-bots-popover="chats-row-menu"]'), false, 'outside click must close BotChatsTab menu');

  // BotChatsTab closeOnScroll: scrolling any ancestor/container closes the row action menu.
  await pressAndClick(chatMore1);
  assert.equal(hasEl('[data-dsh-bots-popover="chats-row-menu"]'), true, 'BotChatsTab menu must reopen before scroll check');
  const scrollTarget = doc.querySelector('#right-panel-host .dsh-bots-panel-scroll') ?? doc.querySelector('#right-panel-host');
  assert.ok(scrollTarget);
  await act(async () => {
    scrollTarget.dispatchEvent(new dom.window.Event('scroll', { bubbles: false }));
  });
  await flush();
  assert.equal(hasEl('[data-dsh-bots-popover="chats-row-menu"]'), false, 'scrolling must close BotChatsTab menu via closeOnScroll');

  // 6. NewBotDialog AvatarPickerPopover: open from sidebar '+' -> toggle avatar picker -> Escape closes picker first, then modal.
  const createBtn = doc.querySelector('[data-dsh-bots-trigger="create"]');
  await pressAndClick(createBtn);
  const startFromScratchBtn = doc.querySelector('[data-dsh-bots-popover="create"] button');
  assert.ok(startFromScratchBtn);
  await pressAndClick(startFromScratchBtn);

  const modalAvatarBtn = doc.querySelector('.dsh-bots-modal button[aria-haspopup="dialog"]');
  assert.ok(modalAvatarBtn, 'NewBotDialog avatar trigger must render');
  await pressAndClick(modalAvatarBtn);
  assert.equal(hasEl('[data-dsh-bots-popover="avatar-picker"]'), true, 'NewBotDialog AvatarPickerPopover must open');
  assert.equal(modalAvatarBtn.getAttribute('aria-expanded'), 'true');

  await pressAndClick(modalAvatarBtn);
  assert.equal(hasEl('[data-dsh-bots-popover="avatar-picker"]'), false, 'NewBotDialog AvatarPickerPopover must close on second click');
  assert.equal(modalAvatarBtn.getAttribute('aria-expanded'), 'false');

  await pressAndClick(modalAvatarBtn);
  assert.equal(hasEl('[data-dsh-bots-popover="avatar-picker"]'), true);
  const modalEl = doc.querySelector('.dsh-bots-modal');
  assert.ok(modalEl);
  await pressKey(modalEl, 'Escape');
  assert.equal(hasEl('[data-dsh-bots-popover="avatar-picker"]'), false, 'first Escape closes AvatarPickerPopover');
  assert.equal(hasEl('.dsh-bots-modal'), true, 'first Escape keeps NewBotDialog open');
  await pressKey(modalEl, 'Escape');
  assert.equal(hasEl('.dsh-bots-modal'), false, 'second Escape closes NewBotDialog');

  // 7. BotImportDialog AvatarPickerPopover: open from sidebar '+' -> toggle avatar picker -> Escape closes picker first, then dialog.
  await pressAndClick(createBtn);
  const createItems = [...doc.querySelectorAll('[data-dsh-bots-popover="create"] button')];
  assert.ok(createItems.length >= 4, 'CreateMenuPopover must include import-from-app item');
  await pressAndClick(createItems[3]);

  const importAvatarBtn = doc.querySelector('.dsh-bots-modal button[aria-haspopup="dialog"]');
  assert.ok(importAvatarBtn, 'BotImportDialog avatar trigger must render');
  await pressAndClick(importAvatarBtn);
  assert.equal(hasEl('[data-dsh-bots-popover="avatar-picker"]'), true, 'BotImportDialog AvatarPickerPopover must open');
  assert.equal(importAvatarBtn.getAttribute('aria-expanded'), 'true');

  await pressAndClick(importAvatarBtn);
  assert.equal(hasEl('[data-dsh-bots-popover="avatar-picker"]'), false, 'BotImportDialog AvatarPickerPopover must close on second click');
  assert.equal(importAvatarBtn.getAttribute('aria-expanded'), 'false');

  await pressAndClick(importAvatarBtn);
  assert.equal(hasEl('[data-dsh-bots-popover="avatar-picker"]'), true);
  await pressKey(doc, 'Escape');
  assert.equal(hasEl('[data-dsh-bots-popover="avatar-picker"]'), false, 'first Escape closes BotImportDialog AvatarPickerPopover only');
  assert.equal(hasEl('.dsh-bots-modal'), true, 'first Escape must keep BotImportDialog open');
  await pressKey(doc, 'Escape');
  assert.equal(hasEl('.dsh-bots-modal'), false, 'second Escape closes BotImportDialog');
});

domTest('useAnchoredPopoverDismiss deduplicates pointerdown+mousedown and intercepts Escape in capture phase', async (t) => {
  const { dom, doc, root, act, h, flush } = createDomHarness(t);
  const esbuild = require('esbuild');
  const hookPath = path.join(REPO_ROOT, 'vendor', 'dsh-whale', 'src', 'client', 'components', 'useAnchoredPopoverDismiss.ts');
  const built = await esbuild.build({
    entryPoints: [hookPath],
    bundle: true,
    format: 'cjs',
    platform: 'browser',
    external: ['react'],
    write: false,
  });
  const mod = { exports: {} };
  const { React } = loadReactModules();
  vm.runInNewContext(
    `(function(require, module, exports) { ${built.outputFiles[0].text} })`,
    {
      window: dom.window,
      document: dom.window.document,
      setTimeout: dom.window.setTimeout.bind(dom.window),
      clearTimeout: dom.window.clearTimeout.bind(dom.window),
      console,
    },
  )((id) => (id === 'react' ? React : {}), mod, mod.exports);
  const { useAnchoredPopoverDismiss } = mod.exports;

  let closeCount = 0;
  function HarnessComp() {
    const triggerRef = React.useRef(null);
    const popoverRef = React.useRef(null);
    useAnchoredPopoverDismiss({
      open: true,
      popoverRef,
      triggerRef,
      onClose: () => {
        closeCount += 1;
      },
    });
    return h('div', null,
      h('button', { ref: triggerRef, id: 'hook-trigger', type: 'button' }, h('span', { id: 'hook-trigger-child' }, 'Trigger')),
      h('div', { ref: popoverRef, id: 'hook-popover' }, h('button', { id: 'hook-item', type: 'button' }, 'Item')),
    );
  }

  await act(async () => {
    root.render(h(HarnessComp));
  });
  await flush();

  const outsideTarget = doc.querySelector('#outside-target');
  const triggerChild = doc.querySelector('#hook-trigger-child');
  const popoverItem = doc.querySelector('#hook-item');

  // 1. Inside trigger / popover presses must never call onClose.
  await act(async () => {
    triggerChild.dispatchEvent(new dom.window.Event('pointerdown', { bubbles: true, cancelable: true }));
    triggerChild.dispatchEvent(new dom.window.MouseEvent('mousedown', { bubbles: true, cancelable: true, button: 0 }));
    popoverItem.dispatchEvent(new dom.window.Event('pointerdown', { bubbles: true, cancelable: true }));
    popoverItem.dispatchEvent(new dom.window.MouseEvent('mousedown', { bubbles: true, cancelable: true, button: 0 }));
  });
  assert.equal(closeCount, 0, 'presses inside trigger or popover must not invoke onClose');

  // 2. Single outside press firing pointerdown -> mousedown invokes onClose strictly once.
  await act(async () => {
    outsideTarget.dispatchEvent(new dom.window.Event('pointerdown', { bubbles: true, cancelable: true }));
    outsideTarget.dispatchEvent(new dom.window.MouseEvent('mousedown', { bubbles: true, cancelable: true, button: 0 }));
  });
  assert.equal(closeCount, 1, 'pointerdown + mousedown from one outside press must invoke onClose exactly once');

  // 3. Legacy mousedown-only outside press still invokes onClose once.
  await act(async () => {
    outsideTarget.dispatchEvent(new dom.window.MouseEvent('mousedown', { bubbles: true, cancelable: true, button: 0 }));
  });
  assert.equal(closeCount, 2, 'mousedown-only outside press must invoke onClose once');

  // 4. Capture-phase Escape calls onClose once, sets defaultPrevented, and blocks bubble listeners on document.
  let bubbleSawEscape = false;
  const onBubbleKey = (e) => {
    if (e.key === 'Escape') bubbleSawEscape = true;
  };
  doc.addEventListener('keydown', onBubbleKey);
  try {
    let escEvent;
    await act(async () => {
      escEvent = new dom.window.KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true });
      doc.body.dispatchEvent(escEvent);
    });
    assert.equal(closeCount, 3, 'Escape must invoke onClose once');
    assert.equal(escEvent.defaultPrevented, true, 'Escape must call preventDefault()');
    assert.equal(bubbleSawEscape, false, 'capture-phase Escape must stopPropagation before document bubble listeners');
  } finally {
    doc.removeEventListener('keydown', onBubbleKey);
  }
});

domTest('Sidebar bot tree omits Home Chat subrow, surfaces home workers, avoids tail overlap, and fixes subagent menu actions without chatId', async (t) => {
  const customFixtures = defaultFixtures();
  customFixtures.botSidebarView.sortBy = 'manual';
  // bot-whale: home chat with 1 running worker + 1 non-home work subchat (without chatId, matching decorateChatRow) + 1 side chat with folded worker
  customFixtures.chatsByBot['bot-whale'] = {
    botId: 'bot-whale',
    homeSessionId: 'sess-whale-home',
    chats: [
      {
        id: 'sess-whale-home',
        sessionId: 'sess-whale-home',
        origin: 'home',
        title: 'Home Chat',
        closed: false,
        runningTotal: 1,
        running: [
          {
            id: 'work-home-1',
            dispatchId: 'disp-home-1',
            taskId: 'task-home-1',
            sessionId: 'sess-home-worker-1',
            title: '主对话子代理A',
            state: 'running',
            createdAt: Date.now() - 5000,
          },
        ],
        finished: [
          {
            id: 'work-home-done',
            sessionId: 'sess-home-worker-done',
            title: '已完成子代理B',
            state: 'done',
          },
        ],
      },
      {
        id: 'sess-whale-work-chat',
        sessionId: 'sess-whale-work-chat',
        origin: 'work',
        title: 'Worker · repo',
        closed: false,
        lastActiveAt: Date.now() - 10_000,
        runningTotal: 1,
        running: [
          {
            id: 'work-nested-1',
            sessionId: 'sess-nested-worker-1',
            title: '嵌套运行子代理',
            state: 'running',
            createdAt: Date.now() - 3000,
          },
        ],
      },
    ],
  };
  // bot-scout: ONLY home chat + 1 running home worker (no non-home subchats) -> fold button and worker list must still appear
  customFixtures.chatsByBot['bot-scout'] = {
    botId: 'bot-scout',
    homeSessionId: 'sess-scout-home',
    chats: [
      {
        id: 'sess-scout-home',
        sessionId: 'sess-scout-home',
        origin: 'home',
        title: 'Home Chat',
        closed: false,
        runningTotal: 1,
        running: [
          {
            id: 'work-scout-1',
            sessionId: 'sess-scout-worker-1',
            title: '巡检子代理',
            state: 'running',
            createdAt: Date.now() - 2000,
          },
        ],
      },
    ],
  };

  let failNextDelete = false;
  const { doc, root, act, h, rpcCalls, host, flush, pressAndClick, slotComp } = createDomHarness(t, {
    fixtures: customFixtures,
    rpcOverride: (method) => {
      if (method === 'bots.chat.delete') {
        if (failNextDelete) {
          failNextDelete = false;
          throw new Error('delete_blocked_for_test');
        }
        return { ok: true, deleted: true };
      }
      if (method === 'bots.work.stop') return { ok: true, stopped: true };
      return undefined;
    },
  });
  const SidebarComp = slotComp((d) => d.name === 'sidebar.sections.before');
  const OverlayComp = slotComp((d) => d.name === 'shell.overlay' && d.id === 'dsh-bots.modals');

  await act(async () => {
    root.render(h('div', null, h(SidebarComp, { wide: true }), h(OverlayComp, {})));
  });
  await flush();

  const wraps = [...doc.querySelectorAll('.dsh-bots-card-wrap')];
  const whaleWrap = wraps.find((w) => w.querySelector('.dsh-bots-card-name')?.textContent === '鲸鱼娘');
  const scoutWrap = wraps.find((w) => w.querySelector('.dsh-bots-card-name')?.textContent === '巡检官');
  assert.ok(whaleWrap && scoutWrap);

  // Drag handle sits on .dsh-bots-card only, never wrapping subrows/workers in draggable="true".
  assert.notEqual(whaleWrap.getAttribute('draggable'), 'true', '.dsh-bots-card-wrap must not be draggable');
  assert.equal(whaleWrap.querySelector('.dsh-bots-card')?.getAttribute('draggable'), 'true', '.dsh-bots-card keeps manualSort draggable');

  // 1. Home Chat subrow is gone; home workers render directly under bot card; bot with only home workers still shows fold chevron.
  assert.equal([...whaleWrap.querySelectorAll('.dsh-bots-subrow')].some((r) => r.textContent?.includes('Home Chat')), false);
  assert.ok(scoutWrap.querySelector('.dsh-bots-card-fold-btn'), 'bot with only home workers must show fold button');
  assert.ok(scoutWrap.querySelector('.dsh-bots-worker-list[data-root-workers="true"]'), 'home workers must render directly under bot card');
  assert.match(whaleWrap.textContent, /主对话子代理A/);
  assert.match(whaleWrap.textContent, /已完成子代理B/);
  assert.match(whaleWrap.textContent, /Worker · repo/);

  // 2. Clicking bot card opens Home Chat and highlights parent card itself (data-active="true"), even while sublist is expanded.
  await pressAndClick(whaleWrap.querySelector('.dsh-bots-card'));
  assert.equal(whaleWrap.querySelector('.dsh-bots-card')?.getAttribute('data-active'), 'true');
  assert.equal(whaleWrap.querySelector('.dsh-bots-card')?.getAttribute('data-has-active-child'), 'false');

  // Clicking a home worker row highlights that worker row and marks parent data-has-active-child="true".
  const homeWorkerRow = [...whaleWrap.querySelectorAll('.dsh-bots-worker-list[data-root-workers="true"] .dsh-bots-worker-row')]
    .find((el) => el.textContent?.includes('主对话子代理A'));
  assert.ok(homeWorkerRow);
  await pressAndClick(homeWorkerRow);
  assert.equal(homeWorkerRow.getAttribute('data-active'), 'true');
  assert.equal(whaleWrap.querySelector('.dsh-bots-card')?.getAttribute('data-active'), 'false');
  assert.equal(whaleWrap.querySelector('.dsh-bots-card')?.getAttribute('data-has-active-child'), 'true');
  assert.ok(host.calls.openSession.includes('sess-home-worker-1'));

  // Clicking bot card again re-highlights parent card for Home Chat.
  await pressAndClick(whaleWrap.querySelector('.dsh-bots-card'));
  assert.equal(whaleWrap.querySelector('.dsh-bots-card')?.getAttribute('data-active'), 'true');
  assert.equal(whaleWrap.querySelector('.dsh-bots-card')?.getAttribute('data-has-active-child'), 'false');

  // 3. CSS layout contract: subrow-more-btn and worker-stop-btn use flex flow (no position: absolute overlap),
  //    and worker rows share the exact 16px centered icon slot + 8px padding + 6px gap as sibling subrows so icons & titles align.
  const cssText = [...doc.head.querySelectorAll('style[data-dsh-whale-style]')].map((el) => el.textContent).join('\n');
  const subrowMoreBlock = /\.dsh-bots-subrow-more-btn\s*\{([^}]*)\}/.exec(cssText);
  assert.ok(subrowMoreBlock && !/position:\s*absolute/.test(subrowMoreBlock[1]), '.dsh-bots-subrow-more-btn must not use position: absolute');
  const workerStopBlock = /\.dsh-bots-worker-row\s+\.dsh-bots-worker-stop-btn\s*\{([^}]*)\}/.exec(cssText);
  assert.ok(workerStopBlock && !/position:\s*absolute/.test(workerStopBlock[1]), '.dsh-bots-worker-row .dsh-bots-worker-stop-btn must not use position: absolute');
  const subrowIconBlock = /\.dsh-bots-subrow-icon\s*\{([^}]*)\}/.exec(cssText);
  const workerIconBlock = /\.dsh-bots-worker-icon\s*\{([^}]*)\}/.exec(cssText);
  assert.ok(subrowIconBlock && /width:\s*16px/.test(subrowIconBlock[1]), '.dsh-bots-subrow-icon must be 16px wide');
  assert.ok(
    workerIconBlock && /width:\s*16px/.test(workerIconBlock[1]) && /justify-content:\s*center/.test(workerIconBlock[1]),
    '.dsh-bots-worker-icon must be a centered 16px box matching .dsh-bots-subrow-icon',
  );
  assert.ok(
    homeWorkerRow.querySelector('.dsh-bots-worker-icon > .dsh-bots-worker-dot'),
    'worker dot must render inside .dsh-bots-worker-icon so icon centers and title left edges align with .dsh-bots-subrow',
  );

  // 4. Real backend subrow WITHOUT chatId opens '...' menu on first click and executes Open / Delete.
  const workSubrow = whaleWrap.querySelector('.dsh-bots-subrow');
  assert.ok(workSubrow);
  const workMoreBtn = workSubrow.querySelector('.dsh-bots-subrow-more-btn');
  assert.ok(workMoreBtn);
  assert.equal(workSubrow.getAttribute('data-menu-open'), 'false');
  assert.equal(workMoreBtn.getAttribute('aria-expanded'), 'false');

  await pressAndClick(workMoreBtn);
  const subrowMenu = doc.querySelector('.dsh-bots-chat-row-menu');
  assert.ok(subrowMenu, 'subrow without chatId must open .dsh-bots-chat-row-menu on first click');
  assert.equal(workSubrow.getAttribute('data-menu-open'), 'true');

  const openItem = [...subrowMenu.querySelectorAll('[role="menuitem"]')].find((b) => b.textContent?.includes('打开对话'));
  assert.ok(openItem);
  await pressAndClick(openItem);
  assert.equal(doc.querySelector('.dsh-bots-chat-row-menu'), null);
  assert.ok(host.calls.openSession.includes('sess-whale-work-chat'));
  assert.equal(workSubrow.getAttribute('data-active'), 'true');
  assert.equal(whaleWrap.querySelector('.dsh-bots-card')?.getAttribute('data-has-active-child'), 'true');

  // Re-open menu and delete subrow chat (protected by ConfirmDialogShell).
  await pressAndClick(workMoreBtn);
  const delItem = doc.querySelector('.dsh-bots-chat-row-menu .dsh-bots-menu-item-danger');
  assert.ok(delItem && !delItem.disabled);
  await pressAndClick(delItem);
  assert.equal(
    rpcCalls.some((c) => c.method === 'bots.chat.delete' && c.params?.sessionId === 'sess-whale-work-chat'),
    false,
    'subrow delete must wait for confirmation dialog',
  );
  const subrowConfirmDlg = doc.querySelector('[role="alertdialog"]');
  assert.ok(subrowConfirmDlg, 'subrow delete must open confirmation alertdialog');
  const subrowConfirmBtn = subrowConfirmDlg.querySelector('[data-variant="danger"]');
  assert.ok(subrowConfirmBtn, 'subrow delete confirmation dialog must render danger confirm button');
  await pressAndClick(subrowConfirmBtn);
  assert.ok(rpcCalls.some((c) => c.method === 'bots.chat.delete' && c.params?.botId === 'bot-whale' && c.params?.sessionId === 'sess-whale-work-chat'));

  // 5. Worker row '...' menu opens, toggles, stops running worker, and supports open/delete.
  const workerMoreBtn = homeWorkerRow.querySelector('.dsh-bots-subrow-more-btn');
  assert.ok(workerMoreBtn, 'worker row must render .dsh-bots-subrow-more-btn');
  await pressAndClick(workerMoreBtn);
  const workerMenu = doc.querySelector('.dsh-bots-chat-row-menu');
  assert.ok(workerMenu, 'worker row menu must open on first click');
  assert.equal(homeWorkerRow.getAttribute('data-menu-open'), 'true');

  const stopItem = [...workerMenu.querySelectorAll('[role="menuitem"]')].find((b) => b.textContent?.includes('停止运行'));
  assert.ok(stopItem, 'running worker menu must include Stop worker action');
  await pressAndClick(stopItem);
  assert.ok(rpcCalls.some((c) => c.method === 'bots.work.stop' && c.params?.botId === 'bot-whale' && c.params?.workId === 'work-home-1'));

  // Worker row delete error must surface via error toast (never swallowed) after confirmation.
  failNextDelete = true;
  await pressAndClick(workerMoreBtn);
  const workerDeleteItem = doc.querySelector('.dsh-bots-chat-row-menu .dsh-bots-menu-item-danger');
  assert.ok(workerDeleteItem, 'worker row menu with sessionId must include Delete chat action');
  await pressAndClick(workerDeleteItem);
  const workerConfirmDlg = doc.querySelector('[role="alertdialog"]');
  assert.ok(workerConfirmDlg, 'worker delete must open confirmation alertdialog');
  const workerConfirmBtn = workerConfirmDlg.querySelector('[data-variant="danger"]');
  assert.ok(workerConfirmBtn, 'worker delete confirmation dialog must render danger confirm button');
  await pressAndClick(workerConfirmBtn);
  const errToast = doc.querySelector('.dsh-bots-toast[data-tone="error"]');
  assert.ok(errToast, 'delete failure on worker row must surface an error toast');
});

domTest('AvatarPicker keeps background swatches visible for custom uploaded avatars, supports transparent background everywhere, and displays updated W1-W8 whale girl names', async (t) => {
  const customFixtures = defaultFixtures();
  customFixtures.bots[0] = {
    ...customFixtures.bots[0],
    avatar: 'upload:0123456789abcdef',
    avatarColor: '#b3dbf4',
  };
  customFixtures.bots[1] = {
    ...customFixtures.bots[1],
    avatar: 'mascot:W2',
    avatarColor: '#b5e3d8',
  };

  const { doc, root, act, h, rpcCalls, flush, pressAndClick, slotComp } = createDomHarness(t, {
    fixtures: customFixtures,
    rpcOverride: (method, params, fixtures) => {
      if (method === 'bots.avatar.read') {
        return {
          botId: params.botId,
          dataUrl: 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==',
          sha256: '0123456789abcdef',
        };
      }
      if (method === 'bots.update') {
        const target = fixtures.bots.find((b) => b.id === params.botId);
        if (target) {
          if (params.avatar !== undefined) target.avatar = params.avatar;
          if (params.avatarColor !== undefined) target.avatarColor = params.avatarColor;
          return { bot: { ...target } };
        }
      }
      return undefined;
    },
  });

  const SidebarComp = slotComp((d) => d.name === 'sidebar.sections.before');
  const RightPanelComp = slotComp((d) => d.name === 'sidebar.right.pane.tab');

  await act(async () => {
    root.render(h('div', null,
      h(SidebarComp, { wide: true }),
      h('section', { id: 'right-panel-host' }, h(RightPanelComp, { botId: 'bot-whale' })),
    ));
  });
  await flush();

  // 1. Open AvatarPickerPopover for custom-upload bot -> custom upload slide is active AND swatches + transparent + hex input stay visible.
  const headerAvatarBtn = doc.querySelector('#right-panel-host .dsh-bots-panel-avatar-trigger');
  assert.ok(headerAvatarBtn);
  await pressAndClick(headerAvatarBtn);

  const picker = doc.querySelector('[data-dsh-bots-popover="avatar-picker"]');
  assert.ok(picker, 'AvatarPickerPopover must open');
  assert.equal(picker.querySelector('.dsh-bots-picker-caption')?.textContent, '自定义头像');

  const swatchRow = picker.querySelector('.dsh-bots-swatches');
  assert.ok(swatchRow, 'background color swatches must remain visible for custom uploaded avatars');
  const transparentSwatch = picker.querySelector('[data-swatch="transparent"]');
  assert.ok(transparentSwatch, 'transparent swatch must render');
  assert.ok(transparentSwatch.classList.contains('dsh-bots-swatch-transparent'));
  assert.equal(transparentSwatch.getAttribute('title'), '透明');
  assert.equal(transparentSwatch.getAttribute('aria-label'), '透明');
  assert.ok(picker.querySelector('input[type="color"]'), 'custom color wheel must render for custom upload');
  const hexInput = picker.querySelector('input[type="text"].dsh-bots-input');
  assert.ok(hexInput, 'hex text input must render for custom upload');
  assert.equal(hexInput.value, '#b3dbf4');

  // 2. Select transparent swatch -> persists avatarColor="transparent", sets BotAvatar tiles & carousel truly transparent.
  await pressAndClick(transparentSwatch);
  assert.equal(transparentSwatch.getAttribute('data-selected'), 'true');
  assert.equal(hexInput.value, '');
  assert.equal(hexInput.getAttribute('placeholder'), '透明');
  assert.ok(
    rpcCalls.some((c) => c.method === 'bots.update' && c.params?.botId === 'bot-whale' && c.params?.avatarColor === 'transparent'),
    'selecting transparent swatch must persist avatarColor="transparent"',
  );

  const headerTile = doc.querySelector('#right-panel-host .dsh-bots-panel-avatar-trigger .dsh-bots-avatar-tile');
  assert.ok(headerTile);
  assert.equal(headerTile.getAttribute('data-transparent'), 'true');
  assert.equal(headerTile.style.backgroundColor, 'transparent');

  const sidebarWhaleTile = doc.querySelector('.dsh-bots-card .dsh-bots-avatar-tile');
  assert.ok(sidebarWhaleTile);
  assert.equal(sidebarWhaleTile.getAttribute('data-transparent'), 'true');
  assert.equal(sidebarWhaleTile.style.backgroundColor, 'transparent');

  // 3. Select pink swatch (#f4c4cf) on custom upload -> persists hex color; browsing away and back does not overwrite it.
  const pinkSwatch = picker.querySelector('[data-swatch="#f4c4cf"]');
  assert.ok(pinkSwatch);
  await pressAndClick(pinkSwatch);
  assert.equal(pinkSwatch.getAttribute('data-selected'), 'true');
  assert.equal(headerTile.getAttribute('data-transparent'), 'false');

  const nextBtn = picker.querySelector('.dsh-bots-carousel-nav[data-dir="next"]');
  const prevBtn = picker.querySelector('.dsh-bots-carousel-nav[data-dir="prev"]');
  assert.ok(nextBtn && prevBtn);

  // Step through W1 and W2 to verify updated Whale Girl labels and that explicit color is preserved.
  await pressAndClick(nextBtn);
  assert.equal(picker.querySelector('.dsh-bots-picker-caption')?.textContent, '鲸鱼娘');
  await pressAndClick(nextBtn);
  assert.equal(picker.querySelector('.dsh-bots-picker-caption')?.textContent, '极客鲸鱼娘');

  // Step back to custom upload slide -> explicit #f4c4cf stays intact.
  await pressAndClick(prevBtn);
  await pressAndClick(prevBtn);
  assert.equal(picker.querySelector('.dsh-bots-picker-caption')?.textContent, '自定义头像');
  assert.equal(customFixtures.bots[0].avatarColor, '#f4c4cf');

  // 4. Transparent background also works on preset mascot avatars.
  await pressAndClick(nextBtn);
  assert.equal(picker.querySelector('.dsh-bots-picker-caption')?.textContent, '鲸鱼娘');
  await pressAndClick(transparentSwatch);
  assert.equal(customFixtures.bots[0].avatar, 'mascot:W1');
  assert.equal(customFixtures.bots[0].avatarColor, 'transparent');
  assert.equal(headerTile.getAttribute('data-transparent'), 'true');
  assert.equal(headerTile.style.backgroundColor, 'transparent');
});

function createMockImageEnv(options = {}) {
  let fillRgba = options.rgba ?? [0, 0, 0, 0];
  let cropCount = 0;
  const mockDataUrl = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==';

  class FakeImage {
    constructor() {
      this.naturalWidth = 512;
      this.naturalHeight = 512;
      this.onload = null;
      this.onerror = null;
    }
    set src(_value) {
      queueMicrotask(() => {
        if (typeof this.onload === 'function') this.onload();
      });
    }
  }

  class FakeURL extends URL {
    static createObjectURL() {
      return 'blob:mock-avatar-png';
    }
    static revokeObjectURL() {}
  }

  const installCanvas = (dom) => {
    dom.window.HTMLCanvasElement.prototype.getContext = function getContext(kind) {
      if (kind !== '2d') return null;
      return {
        drawImage: () => {
          cropCount += 1;
        },
        getImageData: (_x, _y, w, h) => {
          const data = new Uint8ClampedArray(w * h * 4);
          for (let i = 0; i < data.length; i += 4) {
            data[i] = fillRgba[0];
            data[i + 1] = fillRgba[1];
            data[i + 2] = fillRgba[2];
            data[i + 3] = fillRgba[3];
          }
          return { data };
        },
      };
    };
    dom.window.HTMLCanvasElement.prototype.toDataURL = () => mockDataUrl;
  };

  const makePngFile = () => ({ name: 'avatar.png', type: 'image/png', size: 1024 });

  const dispatchDrag = async (dom, act, flush, target, type, file) => {
    await act(async () => {
      const ev = new dom.window.Event(type, { bubbles: true, cancelable: true });
      Object.defineProperty(ev, 'dataTransfer', {
        value: { files: file ? [file] : [] },
      });
      target.dispatchEvent(ev);
    });
    await flush();
  };

  return {
    FakeImage,
    FakeURL,
    installCanvas,
    makePngFile,
    dispatchDrag,
    setRgba: (rgba) => { fillRgba = rgba; },
    getCropCount: () => cropCount,
  };
}

domTest('AvatarPicker drag/drop stops bubbling to NewBotDialog and clicking already-selected swatch locks explicit color', async (t) => {
  const mockImg = createMockImageEnv({ rgba: [0, 0, 0, 0] });
  const { dom, doc, root, act, h, flush, pressAndClick, slotComp } = createDomHarness(t, {
    Image: mockImg.FakeImage,
    URL: mockImg.FakeURL,
  });
  mockImg.installCanvas(dom);

  const SidebarComp = slotComp((d) => d.name === 'sidebar.sections.before');
  const OverlayComp = slotComp((d) => d.name === 'shell.overlay' && d.id === 'dsh-bots.modals');

  await act(async () => {
    root.render(h('div', null, h(SidebarComp, { wide: true }), h(OverlayComp, {})));
  });
  await flush();

  // Open NewBotDialog -> open AvatarPickerPopover.
  const createBtn = doc.querySelector('[data-dsh-bots-trigger="create"]');
  await pressAndClick(createBtn);
  const startFromScratchBtn = doc.querySelector('[data-dsh-bots-popover="create"] button');
  await pressAndClick(startFromScratchBtn);

  const modal = doc.querySelector('.dsh-bots-modal');
  const modalAvatarBtn = doc.querySelector('.dsh-bots-modal button[aria-haspopup="dialog"]');
  assert.ok(modal && modalAvatarBtn);
  await pressAndClick(modalAvatarBtn);

  const pickerEl = doc.querySelector('[data-dsh-bots-popover="avatar-picker"] .dsh-bots-picker');
  assert.ok(pickerEl, 'AvatarPicker must render inside popover');

  // Explicitly click the ALREADY-SELECTED swatch to lock color without changing its value.
  const initiallySelected = pickerEl.querySelector('[data-swatch][data-selected="true"]');
  assert.ok(initiallySelected, 'an initial swatch must be selected');
  const lockedColor = initiallySelected.getAttribute('data-swatch');
  assert.ok(lockedColor && lockedColor !== 'transparent');
  await pressAndClick(initiallySelected);

  // Dragging over AvatarPicker must NOT bubble to NewBotDialog (no double dashed border).
  const pngFile = mockImg.makePngFile();
  await mockImg.dispatchDrag(dom, act, flush, pickerEl, 'dragover', pngFile);
  assert.equal(pickerEl.getAttribute('data-drag-file'), 'true', 'AvatarPicker must enter drag state');
  assert.equal(modal.getAttribute('data-drag-file'), 'false', 'NewBotDialog must not enter drag state on popover dragover');

  // Dropping a transparent PNG on AvatarPicker must crop strictly once and preserve the locked color.
  await mockImg.dispatchDrag(dom, act, flush, pickerEl, 'drop', pngFile);
  assert.equal(mockImg.getCropCount(), 1, 'drop on AvatarPicker must invoke cropImageFileToPng512 strictly once');
  assert.equal(pickerEl.getAttribute('data-drag-file'), 'false');
  assert.equal(modal.getAttribute('data-drag-file'), 'false');
  assert.equal(pickerEl.querySelector('.dsh-bots-picker-caption')?.textContent, '自定义头像');
  assert.equal(
    pickerEl.querySelector(`[data-swatch="${lockedColor}"]`)?.getAttribute('data-selected'),
    'true',
    'explicitly clicking already-selected swatch must lock color against transparent PNG drop',
  );

  // Close popover and drop another transparent PNG directly onto NewBotDialog -> host colorEditedRef stays locked.
  await pressAndClick(modalAvatarBtn);
  assert.equal(doc.querySelector('[data-dsh-bots-popover="avatar-picker"]'), null);
  await mockImg.dispatchDrag(dom, act, flush, modal, 'drop', pngFile);
  assert.equal(mockImg.getCropCount(), 2, 'direct drop on NewBotDialog must crop once');

  await pressAndClick(modalAvatarBtn);
  const reopenedPicker = doc.querySelector('[data-dsh-bots-popover="avatar-picker"] .dsh-bots-picker');
  assert.ok(reopenedPicker);
  assert.equal(
    reopenedPicker.querySelector(`[data-swatch="${lockedColor}"]`)?.getAttribute('data-selected'),
    'true',
    'NewBotDialog must keep explicitly clicked color locked across popover close/reopen and direct drop',
  );
});

domTest('BotImportDialog preserves hasExplicitColor across AvatarPickerPopover close/reopen, carousel navigation, and upload', async (t) => {
  const mockImg = createMockImageEnv({ rgba: [17, 34, 51, 255] });
  const { dom, doc, root, act, h, flush, pressAndClick, slotComp } = createDomHarness(t, {
    Image: mockImg.FakeImage,
    URL: mockImg.FakeURL,
    rpcOverride: (method) => {
      if (method === 'bots.import.sources') {
        return {
          sources: [
            {
              id: 'src-no-color',
              name: '无默认色导入队友',
              source: 'orca',
              path: 'C:/Users/demo/.orca/bots/nocolor',
              avatar: 'mascot:W1',
              avatarColor: null,
              imported: false,
            },
          ],
        };
      }
      return undefined;
    },
  });
  mockImg.installCanvas(dom);

  const SidebarComp = slotComp((d) => d.name === 'sidebar.sections.before');
  const OverlayComp = slotComp((d) => d.name === 'shell.overlay' && d.id === 'dsh-bots.modals');

  await act(async () => {
    root.render(h('div', null, h(SidebarComp, { wide: true }), h(OverlayComp, {})));
  });
  await flush();

  const createBtn = doc.querySelector('[data-dsh-bots-trigger="create"]');
  await pressAndClick(createBtn);
  const createItems = [...doc.querySelectorAll('[data-dsh-bots-popover="create"] button')];
  await pressAndClick(createItems[3]);

  const importAvatarBtn = doc.querySelector('.dsh-bots-modal button[aria-haspopup="dialog"]');
  assert.ok(importAvatarBtn);
  await pressAndClick(importAvatarBtn);

  // Pick transparent, close popover, then reopen popover.
  const transparentSwatch = doc.querySelector('[data-dsh-bots-popover="avatar-picker"] [data-swatch="transparent"]');
  assert.ok(transparentSwatch);
  await pressAndClick(transparentSwatch);
  assert.equal(transparentSwatch.getAttribute('data-selected'), 'true');

  await pressAndClick(importAvatarBtn);
  assert.equal(doc.querySelector('[data-dsh-bots-popover="avatar-picker"]'), null);
  await pressAndClick(importAvatarBtn);

  const reopenedPicker = doc.querySelector('[data-dsh-bots-popover="avatar-picker"] .dsh-bots-picker');
  assert.ok(reopenedPicker);

  // Switch mascot slide (W1 -> W2) and drop an opaque PNG -> explicit transparent color must not be overwritten.
  const nextBtn = reopenedPicker.querySelector('.dsh-bots-carousel-nav[data-dir="next"]');
  assert.ok(nextBtn);
  await pressAndClick(nextBtn);
  assert.equal(
    reopenedPicker.querySelector('[data-swatch="transparent"]')?.getAttribute('data-selected'),
    'true',
    'carousel switch after reopening BotImportDialog AvatarPicker must preserve explicit transparent color',
  );

  await mockImg.dispatchDrag(dom, act, flush, reopenedPicker, 'drop', mockImg.makePngFile());
  assert.equal(reopenedPicker.querySelector('.dsh-bots-picker-caption')?.textContent, '自定义头像');
  assert.equal(
    reopenedPicker.querySelector('[data-swatch="transparent"]')?.getAttribute('data-selected'),
    'true',
    'dropping an opaque PNG after reopening BotImportDialog AvatarPicker must preserve explicit transparent color',
  );
});

domTest('Existing bot keeps newly uploaded custom avatar selectable when browsing carousel before bots.avatar.read resolves', async (t) => {
  const mockImg = createMockImageEnv({ rgba: [0, 0, 0, 0] });
  const customFixtures = defaultFixtures();
  customFixtures.bots[0] = {
    ...customFixtures.bots[0],
    avatar: 'mascot:W1',
    avatarColor: '#b3dbf4',
  };

  let uploadReturnMode = 'withAvatar';
  let readResolvers = [];
  const { dom, doc, root, act, h, rpcCalls, flush, pressAndClick, slotComp } = createDomHarness(t, {
    fixtures: customFixtures,
    Image: mockImg.FakeImage,
    URL: mockImg.FakeURL,
    rpcOverride: (method, params, fixtures) => {
      if (method === 'bots.avatar.upload') {
        const nextAvatar = uploadReturnMode === 'withAvatar' ? 'upload:newsha999' : 'upload:newsha888';
        fixtures.bots[0].avatar = nextAvatar;
        return uploadReturnMode === 'withAvatar'
          ? { botId: params.botId, avatar: nextAvatar, sha256: 'newsha999' }
          : { ok: true };
      }
      if (method === 'bots.avatar.read') {
        return new Promise((resolve) => {
          readResolvers.push(resolve);
        });
      }
      if (method === 'bots.update') {
        const target = fixtures.bots.find((b) => b.id === params.botId);
        if (target) {
          if (params.avatar !== undefined) target.avatar = params.avatar;
          if (params.avatarColor !== undefined) target.avatarColor = params.avatarColor;
          return { bot: { ...target } };
        }
      }
      return undefined;
    },
  });
  mockImg.installCanvas(dom);

  const RightPanelComp = slotComp((d) => d.name === 'sidebar.right.pane.tab');
  await act(async () => {
    root.render(h('section', { id: 'right-panel-host' }, h(RightPanelComp, { botId: 'bot-whale' })));
  });
  await flush();

  const headerAvatarBtn = doc.querySelector('#right-panel-host .dsh-bots-panel-avatar-trigger');
  assert.ok(headerAvatarBtn);
  await pressAndClick(headerAvatarBtn);

  const pickerEl = doc.querySelector('[data-dsh-bots-popover="avatar-picker"] .dsh-bots-picker');
  assert.ok(pickerEl);

  // 1. Upload via drop (returning { avatar: 'upload:newsha999' }), while bots.avatar.read never resolves yet.
  await mockImg.dispatchDrag(dom, act, flush, pickerEl, 'drop', mockImg.makePngFile());
  assert.equal(customFixtures.bots[0].avatar, 'upload:newsha999');
  assert.equal(pickerEl.querySelector('.dsh-bots-picker-caption')?.textContent, '自定义头像');

  // Switch carousel to W1, then immediately switch back to slide 0 (custom upload).
  const nextBtn = pickerEl.querySelector('.dsh-bots-carousel-nav[data-dir="next"]');
  const prevBtn = pickerEl.querySelector('.dsh-bots-carousel-nav[data-dir="prev"]');
  assert.ok(nextBtn && prevBtn);

  await pressAndClick(nextBtn);
  assert.equal(customFixtures.bots[0].avatar, 'mascot:W1');
  assert.equal(pickerEl.querySelector('.dsh-bots-picker-caption')?.textContent, '鲸鱼娘');

  await pressAndClick(prevBtn);
  assert.equal(pickerEl.querySelector('.dsh-bots-picker-caption')?.textContent, '自定义头像');
  assert.equal(customFixtures.bots[0].avatar, 'upload:newsha999', 'switching back to slide 0 must persist real upload avatar instead of being dropped as upload:pending');
  assert.ok(
    rpcCalls.some((c) => c.method === 'bots.update' && c.params?.botId === 'bot-whale' && c.params?.avatar === 'upload:newsha999'),
    'bots.update must receive committed upload:newsha999 avatar',
  );
  assert.ok(
    pickerEl.querySelector('img[alt="自定义头像"], img[alt="Custom avatar"]')?.getAttribute('src')?.startsWith('data:image/png;base64,'),
    'slide 0 must retain local preview data URL',
  );

  // 2. Also verify void/non-avatar upload response path (relying solely on refreshed bot.avatar).
  uploadReturnMode = 'voidReturn';
  await mockImg.dispatchDrag(dom, act, flush, pickerEl, 'drop', mockImg.makePngFile());
  assert.equal(customFixtures.bots[0].avatar, 'upload:newsha888');
  await pressAndClick(nextBtn);
  assert.equal(customFixtures.bots[0].avatar, 'mascot:W1');
  await pressAndClick(prevBtn);
  assert.equal(customFixtures.bots[0].avatar, 'upload:newsha888', 'switching back to slide 0 must also work when upload RPC omits avatar field');

  // Settle any deferred read promises cleanly before teardown.
  for (const resolve of readResolvers) {
    resolve({ botId: 'bot-whale', dataUrl: null, sha256: null });
  }
});

domTest('BotItemQuestionStep expands all questions vertically with 1..n keys, Recommended pinned, Other textarea, direct cancel & reassign', async (t) => {
  const fixtures = defaultFixtures();
  fixtures.bots.push({
    id: 'bot-helper',
    name: '海豚二号',
    purpose: '辅助测试',
    avatar: 'mascot:W2',
    avatarColor: '#10b981',
    paused: false,
    dotState: 'idle',
    homeSessionId: 'sess-helper-home',
    chatSessionId: 'sess-helper-home',
  });
  const itemsList = [
    {
      uid: 'item-ask-1',
      number: 11,
      title: '发布前确认事项',
      status: 'needs_you',
      lastActivityAt: Date.now(),
      questionEventId: 901,
      question: {
        id: 901,
        eventId: 901,
        ask: {
          context: '请一次性确认以下两个决定：',
          questions: [
            {
              prompt: '采用哪个部署渠道？',
              multi: false,
              recommended: 1,
              options: [
                { label: '灰度通道', detail: '先发布给 10% 用户验证稳定性' },
                { label: '稳定通道', detail: '直接全量推送给所有桌面端用户\n含自动回滚机制' },
              ],
            },
            {
              prompt: '附带说明或自定义需求',
              multi: false,
              options: [
                { label: '默认即可' },
              ],
            },
          ],
        },
      },
    },
    {
      uid: 'item-wait-2',
      number: 12,
      title: '等待上游 CI 归档',
      status: 'waiting',
      waitNote: '等待 nightly 流水线完成签名',
      waitUntil: Date.now() + 86400_000,
      lastActivityAt: Date.now() - 1000,
    },
  ];
  const { dom, doc, root, act, h, rpcCalls, flush, pressAndClick, slotComp } = createDomHarness(t, {
    fixtures,
    rpcOverride: (method, params) => {
      if (method === 'bots.items.owner.list') {
        return { items: itemsList, latestEventId: 901 };
      }
      if (method === 'bots.items.owner.show' || method === 'bots.items.detail') {
        const found = itemsList.find((i) => i.uid === params.uid) ?? itemsList[0];
        return { item: found, events: [], links: [] };
      }
      if (method === 'bots.items.decisions') {
        return { path: 'decisions/item-wait-2.tsv', rows: [] };
      }
      if (method === 'bots.items.owner.status') {
        const found = itemsList.find((i) => i.uid === params.uid);
        if (found) found.status = params.status;
        return { ok: true };
      }
      if (method === 'bots.items.owner.reassign') {
        return { ok: true };
      }
      return undefined;
    },
  });

  const RightPanelComp = slotComp((d) => d.name === 'sidebar.right.pane.tab');
  await act(async () => {
    root.render(h('section', { id: 'right-panel-host' }, h(RightPanelComp, { botId: 'bot-whale' })));
  });
  await flush();

  // 1. Single-screen expansion: zero < 1/N > stepper controls, both questions rendered simultaneously.
  assert.equal(doc.querySelector('.dsh-bots-qstep-nav'), null, 'stepper navigation < 1/N > must be removed');
  const blocks = [...doc.querySelectorAll('.dsh-bots-qstep-block')];
  assert.equal(blocks.length, 2, 'all unanswered decisions must expand vertically on one screen');

  // 2. First question sorts Recommended option to top and assigns 1..n shortcut badges + full detail.
  const firstOptions = [...blocks[0].querySelectorAll('.dsh-bots-qstep-option')];
  assert.equal(firstOptions[0].getAttribute('data-recommended'), 'true', 'recommended option must be pinned first');
  assert.equal(firstOptions[0].querySelector('.dsh-bots-qstep-key')?.textContent, '1');
  assert.equal(firstOptions[1].querySelector('.dsh-bots-qstep-key')?.textContent, '2');
  assert.match(firstOptions[0].querySelector('.dsh-bots-qstep-opt-detail')?.textContent || '', /含自动回滚机制/);

  // 3. Select first option on Q1, type custom "Other..." text on Q2, submit all via single bottom button.
  await pressAndClick(firstOptions[0]);
  const secondOther = blocks[1].querySelector('.dsh-bots-qstep-other-input');
  assert.ok(secondOther, 'each question must expose an auto-growing Other textarea');
  const taSetter = Object.getOwnPropertyDescriptor(dom.window.HTMLTextAreaElement.prototype, 'value').set;
  await act(async () => {
    taSetter.call(secondOther, '自定义补充说明');
    secondOther.dispatchEvent(new dom.window.Event('input', { bubbles: true }));
    const propsKey = Object.keys(secondOther).find((k) => k.startsWith('__reactProps$'));
    if (propsKey && typeof secondOther[propsKey]?.onChange === 'function') {
      secondOther[propsKey].onChange({ target: secondOther, currentTarget: secondOther });
    }
  });
  await flush();

  const submitBtn = doc.querySelector('.dsh-bots-qstep-submit');
  assert.ok(submitBtn && !submitBtn.disabled);
  assert.match(submitBtn.textContent || '', /2\/2/);
  await pressAndClick(submitBtn);

  const commentCall = rpcCalls.find((c) => c.method === 'bots.items.owner.comment' && c.params?.uid === 'item-ask-1');
  assert.ok(commentCall, 'single bottom submit button must send combined answer');
  assert.deepEqual(commentCall.params?.decisions?.[0]?.picks, [1], 'recommended original index 1 preserved even after pinning first');
  assert.equal(commentCall.params?.decisions?.[1]?.otherText, '自定义补充说明');

  // 4. Waiting section & badge visible in BotActivityTab; drill into waiting item detail.
  const waitingRow = [...doc.querySelectorAll('.dsh-bots-item-row')].find((el) => el.textContent?.includes('等待上游 CI 归档'));
  assert.ok(waitingRow, 'waiting status item must appear in activity groups');
  assert.ok(waitingRow.querySelector('.dsh-bots-badge-waiting .dsh-bots-waiting-ring'), 'waiting row must display gray ring badge');
  await act(async () => { waitingRow.click(); });
  await flush();

  assert.match(doc.querySelector('.dsh-bots-wait-banner')?.textContent || '', /等待 nightly 流水线完成签名/);

  // 5. Reassign owner menu calls bots.items.owner.reassign.
  const reassignBtn = [...doc.querySelectorAll('button')].find((b) => /移交负责人|Reassign/.test(b.textContent || ''));
  assert.ok(reassignBtn);
  await pressAndClick(reassignBtn);
  const ownerChoice = [...doc.querySelectorAll('.dsh-bots-pmenu-item')].find((b) => /你（负责人）|You \(owner\)/.test(b.textContent || ''));
  assert.ok(ownerChoice);
  await pressAndClick(ownerChoice);
  assert.ok(
    rpcCalls.some((c) => c.method === 'bots.items.owner.reassign' && c.params?.uid === 'item-wait-2' && c.params?.assigneeKind === 'owner'),
    'reassign menu must invoke bots.items.owner.reassign',
  );

  // 6. Direct one-click cancel: NO cancel reason modal opens.
  const directCancelBtn = [...doc.querySelectorAll('button')].find((b) => /取消工作项|Cancel item/.test(b.textContent || ''));
  assert.ok(directCancelBtn);
  await pressAndClick(directCancelBtn);
  assert.equal(doc.querySelector('.dsh-bots-cancel-dialog'), null, 'cancel reason modal must not open on click');
  assert.ok(
    rpcCalls.some((c) => c.method === 'bots.items.owner.status' && c.params?.uid === 'item-wait-2' && c.params?.status === 'canceled'),
    'clicking cancel must directly cancel item',
  );
});

domTest('BotChatsTab and BotRightPanel adopt Primitives a11y contracts (ModalDialog, SplitRow, AccessibleMenu, tooltip, ARIA, 24px targets)', async (t) => {
  const fixtures = defaultFixtures();
  fixtures.bots.push({
    id: 'bot-helper',
    name: '海豚二号',
    purpose: '辅助测试',
    avatar: 'mascot:W2',
    avatarColor: '#10b981',
    paused: false,
    dotState: 'idle',
    homeSessionId: 'sess-helper-home',
    chatSessionId: 'sess-helper-home',
  });
  fixtures.groups = [
    {
      id: 'group-ocean',
      name: '海洋协作群',
      members: [{ botId: 'bot-whale' }, { botId: 'bot-helper' }],
      unread: false,
    },
  ];
  fixtures.chatsByBot['bot-whale'] = {
    chats: [
      {
        chatId: 'chat-home',
        sessionId: 'sess-whale-home',
        title: '主对话',
        origin: 'home',
        live: 'idle',
        updatedAt: Date.now(),
        running: [
          {
            id: 'work-run-1',
            title: '扫描仓库无障碍',
            state: 'running',
            startedAt: Date.now() - 5000,
            cwd: '/repo/wisle',
            parentSessionId: 'sess-whale-home',
          },
        ],
        finished: [],
      },
      {
        chatId: 'chat-side-1',
        sessionId: 'sess-whale-side-1',
        title: '重构支线',
        origin: 'chat',
        live: 'idle',
        updatedAt: Date.now() - 1000,
        running: [],
        finished: [],
      },
    ],
  };

  const crewRows = [
    {
      sessionId: 'sess-crew-1',
      title: '前端重构船员',
      role: 'crew',
      cwd: '/repo/wisle/client',
    },
  ];

  const { dom, doc, root, act, h, host, flush, pressAndClick, pressKey, slotComp } = createDomHarness(t, {
    fixtures,
    rpcOverride: (method) => {
      if (method === 'bots.crew.list') {
        return crewRows;
      }
      if (method === 'bots.chats.search') {
        return {
          chats: fixtures.chatsByBot['bot-whale'].chats,
          workers: [
            {
              id: 'work-run-1',
              title: '扫描仓库无障碍',
              state: 'running',
              startedAt: Date.now() - 5000,
              cwd: '/repo/wisle',
              parentSessionId: 'sess-whale-home',
            },
          ],
        };
      }
      return undefined;
    },
  });

  const SidebarComp = slotComp((d) => d.name === 'sidebar.sections.before');
  const RightPanelComp = slotComp((d) => d.name === 'sidebar.right.pane.tab');
  await act(async () => {
    root.render(
      h('div', { id: 'a11y-test-shell' },
        h('section', { id: 'sidebar-host' }, h(SidebarComp)),
        h('section', { id: 'right-panel-host' }, h(RightPanelComp, { botId: 'bot-whale' })),
      ),
    );
  });
  await flush();

  // Switch to Chats tab
  const tabBtns = [...doc.querySelectorAll('#right-panel-host [role="tab"]')];
  await pressAndClick(tabBtns[2]);

  // 1. Search input ARIA label & 24x24 clear button
  const searchInput = doc.querySelector('#right-panel-host input.dsh-bots-pinput');
  assert.ok(searchInput, 'search input must render');
  assert.ok((searchInput.getAttribute('aria-label') || '').trim().length > 0, 'search input must have aria-label');
  const inputSetter = Object.getOwnPropertyDescriptor(dom.window.HTMLInputElement.prototype, 'value').set;
  await act(async () => {
    inputSetter.call(searchInput, '无障碍');
    searchInput.dispatchEvent(new dom.window.Event('input', { bubbles: true }));
    const propsKey = Object.keys(searchInput).find((k) => k.startsWith('__reactProps$'));
    if (propsKey && typeof searchInput[propsKey]?.onChange === 'function') {
      searchInput[propsKey].onChange({ target: searchInput, currentTarget: searchInput });
    }
  });
  await flush();
  const clearBtn = doc.querySelector('#right-panel-host .dsh-bots-search-clear-btn');
  assert.ok(clearBtn, 'clear search button must render when query is non-empty');
  assert.equal(clearBtn.style.width, '24px', 'clear search button width must be at least 24px');
  assert.equal(clearBtn.style.height, '24px', 'clear search button height must be at least 24px');
  await pressAndClick(clearBtn);

  // 2. Adopted crew toggle aria-expanded & aria-controls, and SplitRow crew row without nested buttons
  const crewToggleBtn = doc.querySelector('#right-panel-host .dsh-bots-item-group-btn');
  assert.ok(crewToggleBtn);
  assert.equal(crewToggleBtn.getAttribute('aria-expanded'), 'true');
  const crewControlsId = crewToggleBtn.getAttribute('aria-controls');
  assert.ok(crewControlsId && doc.getElementById(crewControlsId), 'aria-controls must point to an existing container');

  const crewRow = doc.querySelector('#right-panel-host [data-dsh-bots-crew-row="sess-crew-1"]');
  assert.ok(crewRow, 'adopted crew row must render');
  const crewPrimary = crewRow.querySelector(':scope > button.dsh-bots-split-row-primary');
  assert.ok(crewPrimary, 'adopted crew row must use SplitRow native primary button');
  assert.equal(crewPrimary.querySelector('button'), null, 'crew primary button must not contain nested buttons');

  await pressAndClick(crewToggleBtn);
  assert.equal(crewToggleBtn.getAttribute('aria-expanded'), 'false', 'crew toggle must update aria-expanded when collapsed');
  await pressAndClick(crewToggleBtn);
  assert.equal(crewToggleBtn.getAttribute('aria-expanded'), 'true', 'crew toggle must update aria-expanded when expanded');

  // 3. Adopt modal uses ModalDialog: aria-labelledby, aria-describedby, initial focus, background inert/aria-hidden, Tab trap, Escape focus restore
  const adoptTrigger = doc.querySelector('#right-panel-host [data-dsh-bots-adopt-trigger]');
  assert.ok(adoptTrigger);
  adoptTrigger.focus();
  await pressAndClick(adoptTrigger);

  const adoptDialog = doc.querySelector('[data-dsh-bots-adopt-modal][role="dialog"]');
  assert.ok(adoptDialog, 'adopt modal must render with role="dialog" and data-dsh-bots-adopt-modal');
  assert.equal(adoptDialog.getAttribute('aria-modal'), 'true');
  const labelledBy = adoptDialog.getAttribute('aria-labelledby');
  const describedBy = adoptDialog.getAttribute('aria-describedby');
  assert.ok(labelledBy && doc.getElementById(labelledBy), 'adopt modal must link aria-labelledby to title');
  assert.ok(describedBy && doc.getElementById(describedBy), 'adopt modal must link aria-describedby to description');

  const sessionIdInput = adoptDialog.querySelector('input.dsh-bots-input');
  assert.equal(doc.activeElement, sessionIdInput, 'initial focus must land on session ID input');
  const mainEl = doc.querySelector('main');
  assert.equal(mainEl?.getAttribute('aria-hidden'), 'true', 'background content must be aria-hidden while modal is open');

  // Verify Tab wraps inside dialog
  const dialogFocusables = [...adoptDialog.querySelectorAll('button:not([disabled]), input:not([disabled])')];
  assert.ok(dialogFocusables.length >= 2);
  dialogFocusables[dialogFocusables.length - 1].focus();
  await pressKey(doc, 'Tab');
  assert.equal(doc.activeElement, dialogFocusables[0], 'Tab from last focusable must wrap to first focusable inside modal');
  await act(async () => {
    doc.dispatchEvent(new dom.window.KeyboardEvent('keydown', { key: 'Tab', shiftKey: true, bubbles: true, cancelable: true }));
  });
  await flush();
  assert.equal(doc.activeElement, dialogFocusables[dialogFocusables.length - 1], 'Shift+Tab from first focusable must wrap to last focusable inside modal');

  // Escape closes modal and restores focus to trigger
  await pressKey(doc, 'Escape');
  assert.equal(doc.querySelector('[data-dsh-bots-adopt-modal]'), null, 'Escape must close adopt modal');
  assert.equal(doc.activeElement, adoptTrigger, 'closing adopt modal must restore focus to adopt trigger button');

  // 4. Chat rows use SplitRow with >=24px expand button and no nested interactive buttons
  const chatRow = doc.querySelector('#right-panel-host .dsh-bots-tree-row.dsh-bots-chat-row');
  assert.ok(chatRow);
  const chatPrimary = chatRow.querySelector(':scope > button.dsh-bots-split-row-primary');
  assert.ok(chatPrimary, 'chat row must use SplitRow native primary button');
  assert.equal(chatPrimary.querySelector('button'), null, 'chat primary button must not contain nested buttons');
  const expandBtn = chatRow.querySelector(':scope > button[aria-expanded]');
  assert.ok(expandBtn, 'chat with workers must render leading expand button');
  assert.equal(expandBtn.style.minWidth, '24px', 'expand button minWidth must be 24px');
  assert.equal(expandBtn.style.minHeight, '24px', 'expand button minHeight must be 24px');

  // Expand workers
  await pressAndClick(expandBtn);
  assert.equal(expandBtn.getAttribute('aria-expanded'), 'true');

  // 5. Worker row uses SplitRow, no nested stop button, tooltip on focus + Escape dismiss without moving focus, parentSessionId fallback
  const workerRow = doc.querySelector('#right-panel-host .dsh-bots-worker-monitor-row');
  assert.ok(workerRow, 'worker row must render after expanding');
  const workerPrimary = workerRow.querySelector(':scope > button.dsh-bots-split-row-primary');
  assert.ok(workerPrimary, 'worker row must use SplitRow native primary button');
  assert.equal(workerPrimary.querySelector('button'), null, 'worker primary button must not contain nested stop button');
  const stopBtn = workerRow.querySelector('.dsh-bots-worker-stop-btn');
  assert.ok(stopBtn, 'running worker must render sibling stop button');

  // Focus worker primary button -> tooltip appears immediately with linked id
  await act(async () => {
    workerPrimary.focus();
  });
  await flush();
  const tooltipEl = doc.querySelector('[role="tooltip"].dsh-bots-worker-tooltip');
  assert.ok(tooltipEl, 'focusing worker primary button must immediately show tooltip');
  assert.ok(tooltipEl.id, 'tooltip must have a unique id');
  assert.equal(workerPrimary.getAttribute('aria-describedby'), tooltipEl.id, 'worker primary button must reference tooltip via aria-describedby');

  // Escape dismisses tooltip while keeping focus on worker primary button
  await pressKey(doc, 'Escape');
  assert.equal(doc.querySelector('[role="tooltip"].dsh-bots-worker-tooltip'), null, 'Escape must dismiss worker tooltip');
  assert.equal(doc.activeElement, workerPrimary, 'dismissing tooltip with Escape must not move focus');

  // Activating worker primary button without sessionId falls back to parentSessionId
  const openCountBefore = host.calls.openSession.length;
  await pressAndClick(workerPrimary);
  assert.equal(host.calls.openSession.length, openCountBefore + 1, 'activating worker without sessionId must open parentSessionId');
  assert.equal(host.calls.openSession.at(-1), 'sess-whale-home');

  // 6. Row action menu uses AccessibleMenu with aria-label, arrow navigation, and Escape focus restore
  const moreBtn = chatRow.querySelector('.dsh-bots-chat-more-btn');
  assert.ok(moreBtn);
  moreBtn.focus();
  await pressAndClick(moreBtn);
  const rowMenu = doc.querySelector('[data-dsh-bots-popover="chats-row-menu"][role="menu"]');
  assert.ok(rowMenu, 'row action menu must render with role="menu"');
  assert.ok((rowMenu.getAttribute('aria-label') || '').trim().length > 0, 'row action menu must have aria-label');
  const firstMenuItem = rowMenu.querySelector('[role="menuitem"]:not([disabled])');
  assert.equal(doc.activeElement, firstMenuItem, 'opening AccessibleMenu must focus first enabled menuitem');
  await pressKey(doc, 'Escape');
  assert.equal(doc.querySelector('[data-dsh-bots-popover="chats-row-menu"]'), null, 'Escape must close row action menu');
  assert.equal(doc.activeElement, moreBtn, 'closing row action menu with Escape must restore focus to trigger');

  // 7. BotRightPanel Group Members tab uses native <button class="dsh-bots-settings-row">
  await act(async () => {
    root.render(
      h('div', { id: 'a11y-test-shell-group' },
        h('section', { id: 'sidebar-host' }, h(SidebarComp)),
        h('section', { id: 'right-panel-host' }, h(RightPanelComp)),
      ),
    );
  });
  await flush();
  const groupCardPrimary = [...doc.querySelectorAll('#sidebar-host .dsh-bots-card > button.dsh-bots-split-row-primary')]
    .find((btn) => (btn.textContent || '').includes('海洋协作群'));
  assert.ok(groupCardPrimary, 'group sidebar card must render');
  await pressAndClick(groupCardPrimary);
  const groupTabs = [...doc.querySelectorAll('#right-panel-host [role="tab"]')];
  assert.equal(groupTabs.length, 2, 'group right panel must render Items and Members tabs');
  await pressAndClick(groupTabs[1]);

  const memberButtons = [...doc.querySelectorAll('#right-panel-host button.dsh-bots-settings-row')];
  assert.equal(memberButtons.length, 2, 'group members must render as native <button class="dsh-bots-settings-row">');
  assert.equal(doc.querySelector('#right-panel-host div.dsh-bots-settings-row[role="button"]'), null, 'no div[role="button"] group member rows may remain');
});

domTest('Issue 2: attention avatar uses yellow dot without border, header suppresses workbench-only dot, SSE clears pending state, and decision/orphan items are clearable', async (t) => {
  const fixtures = defaultFixtures();
  fixtures.bots[0] = {
    ...fixtures.bots[0],
    name: '鱼鱼',
    dotState: 'permission',
    chatDotState: 'idle',
    needsYouCount: 1,
    activityLine: { kind: 'needYouElsewhere', count: 1 },
  };
  fixtures.bots[1] = {
    ...fixtures.bots[1],
    name: '审批鱼',
    dotState: 'permission',
    chatDotState: 'permission',
    needsYouCount: 0,
    activityLine: { kind: 'idle' },
  };
  fixtures.needsYou = { 'bot-whale': 1, 'bot-scout': 0 };

  const itemsList = [
    {
      uid: 'item-ny-noq',
      number: 21,
      title: '自动化汇总待确认',
      status: 'needs_you',
      questionEvent: null,
      questionEventId: null,
      question: null,
      lastActivityAt: Date.now() - 2000,
    },
    {
      uid: 'item-review-orphan',
      number: 22,
      title: '孤立验收任务',
      status: 'review',
      activeReview: null,
      reviews: [],
      lastActivityAt: Date.now() - 3000,
    },
  ];

  const { dom, doc, root, act, h, rpcCalls, eventSources, flush, pressAndClick, slotComp } = createDomHarness(t, {
    fixtures,
    rpcOverride: (method, params) => {
      if (method === 'bots.items.owner.list') {
        return { items: itemsList.map((i) => ({ ...i })), latestEventId: 990 };
      }
      if (method === 'bots.items.owner.show' || method === 'bots.items.detail') {
        const found = itemsList.find((i) => i.uid === params.uid) ?? itemsList[0];
        const events = found.uid === 'item-ny-noq'
          ? [{ id: 77, kind: 'status', data: { from: 'working', to: 'needs_you' }, createdAt: Date.now() - 2000 }]
          : [];
        return { item: { ...found }, events, links: [], reviews: found.reviews ?? [] };
      }
      if (method === 'bots.items.owner.status') {
        const targetUids = Array.isArray(params.uids) ? params.uids : (params.uid ? [params.uid] : []);
        for (const uid of targetUids) {
          const found = itemsList.find((i) => i.uid === uid);
          if (found) found.status = params.status;
        }
        return { ok: true };
      }
      if (method === 'bots.items.owner.comment') {
        return { ok: true };
      }
      if (method === 'bots.items.decisions' || method === 'bots.decisions.read') {
        return { path: 'decisions/item.tsv', rows: [] };
      }
      return undefined;
    },
  });

  const SidebarComp = slotComp((d) => d.name === 'sidebar.sections.before');
  const ConvLeadingComp = slotComp((d) => d.name === 'conversation.session.header.leading');
  const ConvActionsComp = slotComp((d) => d.name === 'conversation.session.header.actions');
  const RightPanelComp = slotComp((d) => d.name === 'sidebar.right.pane.tab');

  await act(async () => {
    root.render(
      h('div', { id: 'issue2-shell' },
        h('section', { id: 'sidebar-host' }, h(SidebarComp)),
        h('header', { id: 'header-feiyu' },
          h(ConvLeadingComp, { sessionId: 'sess-whale-home' }),
          h(ConvActionsComp, { sessionId: 'sess-whale-home' }),
        ),
        h('header', { id: 'header-chat-perm' },
          h(ConvLeadingComp, { sessionId: 'sess-scout-home' }),
        ),
        h('section', { id: 'right-panel-host' }, h(RightPanelComp, { botId: 'bot-whale' })),
      ),
    );
  });
  await flush();

  // 1. Sidebar pending avatar shows clean yellow dot with NO warning border ring.
  const feiyuCard = [...doc.querySelectorAll('#sidebar-host .dsh-bots-card')]
    .find((el) => (el.querySelector('.dsh-bots-card-name')?.textContent || '').includes('鱼鱼'));
  assert.ok(feiyuCard, 'feiyu sidebar card must render');
  const sidebarAvatarWrap = feiyuCard.querySelector('.dsh-bots-avatar-wrap');
  assert.equal(sidebarAvatarWrap?.getAttribute('data-ring'), null, 'attention avatar must NOT render amber warning border ring');
  assert.equal(sidebarAvatarWrap?.querySelector('.dsh-bots-avatar-dot')?.getAttribute('data-state'), 'attention', 'attention avatar must render single yellow dot');
  assert.match(feiyuCard.querySelector('.dsh-bots-card-line')?.textContent || '', /1 项需要你处理/);

  // 2. Conversation header suppresses workbench-only pending dot while Workbench button keeps badge "1".
  const headerFeiyuWrap = doc.querySelector('#header-feiyu .dsh-bots-conv-lead .dsh-bots-avatar-wrap');
  assert.ok(headerFeiyuWrap, 'conversation header avatar must render');
  assert.equal(headerFeiyuWrap.getAttribute('data-ring'), null, 'conversation header avatar must NOT render warning ring');
  assert.equal(headerFeiyuWrap.querySelector('.dsh-bots-avatar-dot'), null, 'conversation header avatar must NOT show dot for workbench-only items');
  assert.equal(doc.querySelector('#header-feiyu .dsh-bots-conv-icon-badge')?.textContent?.trim(), '1', 'workbench button still shows pending badge 1');

  // Real active-chat permission still shows yellow dot (without border) on conversation header.
  const headerChatPermWrap = doc.querySelector('#header-chat-perm .dsh-bots-conv-lead .dsh-bots-avatar-wrap');
  assert.equal(headerChatPermWrap?.getAttribute('data-ring'), null, 'chat permission avatar must NOT render warning border ring');
  assert.equal(headerChatPermWrap?.querySelector('.dsh-bots-avatar-dot')?.getAttribute('data-state'), 'attention', 'real chat permission still shows yellow dot');

  // 3. Decision card exposes 1-click Dismiss ("忽略") button calling owner status canceled without reason.
  const dismissBtn = doc.querySelector('[data-dsh-bots-decision-dismiss="item-ny-noq"]');
  assert.ok(dismissBtn, 'decision card must render 1-click dismiss button');
  await pressAndClick(dismissBtn);
  const dismissRpc = rpcCalls.find((c) => c.method === 'bots.items.owner.status' && c.params?.uid === 'item-ny-noq' && c.params?.status === 'canceled');
  assert.ok(dismissRpc, '1-click dismiss must call bots.items.owner.status with status=canceled');
  assert.equal(dismissRpc.params?.reason, undefined, '1-click dismiss sends no required reason');

  // 4. Restore item-ny-noq to needs_you and drill into detail: replying when questionEvent=null must NOT send status event id 77.
  itemsList[0].status = 'needs_you';
  rpcCalls.length = 0;
  await act(async () => {
    eventSources.at(-1).emit('bots:changed', {
      data: JSON.stringify({
        botIds: ['bot-whale'],
        kinds: ['items'],
        needsYou: { counts: { 'bot-whale': 1, 'bot-scout': 0 }, at: Date.now(), staleInMs: null },
      }),
    });
  });
  await flush();
  const titleBtn = doc.querySelector('[data-dsh-bots-decision-card="item-ny-noq"] .dsh-bots-card-title-btn');
  assert.ok(titleBtn, 'needs_you decision card title button must render');
  await pressAndClick(titleBtn);

  const composer = doc.querySelector('#right-panel-host .dsh-bots-composer-textarea');
  assert.ok(composer, 'detail view composer must render');
  await act(async () => {
    const setter = Object.getOwnPropertyDescriptor(dom.window.HTMLTextAreaElement.prototype, 'value').set;
    setter.call(composer, '已确认继续执行');
    composer.dispatchEvent(new dom.window.Event('input', { bubbles: true }));
    const propsKey = Object.keys(composer).find((k) => k.startsWith('__reactProps$'));
    if (propsKey && typeof composer[propsKey]?.onChange === 'function') {
      composer[propsKey].onChange({ target: composer, currentTarget: composer });
    }
  });
  await flush();
  const sendBtn = doc.querySelector('#right-panel-host .dsh-bots-item-composer button.dsh-bots-pbtn-primary');
  assert.ok(sendBtn && !sendBtn.disabled, 'reply send button must be enabled');
  await pressAndClick(sendBtn);
  const replyRpc = rpcCalls.find((c) => c.method === 'bots.items.owner.comment' && c.params?.uid === 'item-ny-noq');
  assert.ok(replyRpc, 'reply must invoke bots.items.owner.comment');
  assert.equal(replyRpc.params?.questionEventId, undefined, 'must not fabricate questionEventId from status event when questionEvent is null');
  assert.equal(replyRpc.params?.answers, undefined, 'must not fabricate answers ref when questionEvent is null');
  assert.equal(replyRpc.params?.plain, undefined, 'reply should resolve needs_you instead of plain comment');

  // 5. Orphaned review item (status=review, activeReview=null) exposes Done & Cancel recovery.
  const backBtn = [...doc.querySelectorAll('#right-panel-host button')]
    .find((b) => /返回|Back/.test(b.getAttribute('aria-label') || b.getAttribute('title') || b.textContent || ''));
  assert.ok(backBtn, 'detail back button must render');
  await pressAndClick(backBtn);
  const orphanRow = [...doc.querySelectorAll('#right-panel-host .dsh-bots-item-row')]
    .find((el) => (el.textContent || '').includes('孤立验收任务'));
  assert.ok(orphanRow, 'orphan review item row must render');
  await pressAndClick(orphanRow);
  const orphanBox = doc.querySelector('[data-dsh-bots-review-orphan="item-review-orphan"]');
  assert.ok(orphanBox, 'orphaned review item must render recovery panel');
  const orphanDoneBtn = [...orphanBox.querySelectorAll('button')].find((b) => /完成|Done/.test(b.textContent || ''));
  assert.ok(orphanDoneBtn, 'orphaned review recovery panel must expose Done button');
  await pressAndClick(orphanDoneBtn);
  assert.ok(
    rpcCalls.some((c) => c.method === 'bots.items.owner.status' && c.params?.uid === 'item-review-orphan' && c.params?.status === 'done'),
    'orphaned review Done recovery must call bots.items.owner.status with status=done',
  );

  // 6. items-only SSE dropping needsYou 1 -> 0 clears sidebar "1 项需要你处理" and yellow dot immediately.
  fixtures.bots[0] = {
    ...fixtures.bots[0],
    dotState: 'idle',
    chatDotState: 'idle',
    needsYouCount: 0,
    activityLine: { kind: 'idle' },
  };
  fixtures.needsYou = { 'bot-whale': 0, 'bot-scout': 0 };
  await act(async () => {
    eventSources.at(-1).emit('bots:changed', {
      data: JSON.stringify({
        botIds: ['bot-whale'],
        kinds: ['items'],
        needsYou: { counts: { 'bot-whale': 0, 'bot-scout': 0 }, at: Date.now(), staleInMs: null },
      }),
    });
  });
  await flush();

  const feiyuCardAfter = [...doc.querySelectorAll('#sidebar-host .dsh-bots-card')]
    .find((el) => (el.querySelector('.dsh-bots-card-name')?.textContent || '').includes('鱼鱼'));
  assert.equal(feiyuCardAfter?.querySelector('.dsh-bots-avatar-dot'), null, 'items-only SSE 1->0 must clear sidebar yellow dot');
  assert.doesNotMatch(feiyuCardAfter?.querySelector('.dsh-bots-card-line')?.textContent || '', /项需要你处理/, 'items-only SSE 1->0 must clear sidebar pending text');
  assert.equal(doc.querySelector('#header-feiyu .dsh-bots-conv-icon-badge'), null, 'workbench badge must disappear when needsYou drops to 0');
});
