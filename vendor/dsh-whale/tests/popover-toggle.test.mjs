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
  'conversation.session.header.utilities',
  'conversation.input.dock',
  'tool.call.toolview',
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
  const calls = { openSession: [], addedSessions: [] };
  const sessionById = {};
  const services = {
    sessions: {
      list: {
        getSnapshot: () => ({ byId: sessionById }),
        subscribe: () => () => {},
      },
      handleSessionAdded: (summary) => {
        calls.addedSessions.push(summary);
        if (summary?.sessionId) sessionById[summary.sessionId] = summary;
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

domTest('BotSubChatList, Task Deck, AvatarPickerPopover, and inline menus toggle closed cleanly on second click', async (t) => {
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
  const SettingsPageComp = slotComp((d) => d.name === 'main' && d.key === 'dsh-bots:settings');
  const LeadingComp = slotComp((d) => d.name === 'conversation.session.header.leading');
  const UtilitiesComp = slotComp((d) => d.name === 'conversation.session.header.utilities');
  const FrameComp = slotComp((d) => d.name === 'conversation.hero.frame');
  const OverlayComp = slotComp((d) => d.name === 'shell.overlay' && d.id === 'dsh-bots.modals');
  assert.equal(slotComp((d) => d.name === 'sidebar.right.pane.tab'), undefined, 'fixed sidebar.right.pane.tab must be removed');

  await act(async () => {
    root.render(h('div', null,
      h(SidebarComp, { wide: true }),
      h('section', { id: 'settings-host' }, h(SettingsPageComp, {})),
      h('section', { id: 'leading-host' },
        h(LeadingComp, { sessionId: 'sess-whale-home' }),
        h(UtilitiesComp, { sessionId: 'sess-whale-home' }),
      ),
      h('section', { id: 'frame-host' }, h(FrameComp, { sessionId: 'sess-whale-home' }, h('div', null, 'chat'))),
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

  // 2. BotSettingsView AvatarPickerPopover: open -> second click closes -> outside click closes -> Escape closes.
  const headerAvatarBtn = doc.querySelector('#settings-host .dsh-bots-panel-avatar-trigger');
  assert.ok(headerAvatarBtn, 'BotSettingsView avatar trigger must render');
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

  // 3. Floating Right Task Deck toggle: open -> second click closes -> outside click closes -> Escape closes.
  const deckToggleBtn = doc.querySelector('#leading-host [data-bot-task-deck-toggle="true"]');
  assert.ok(deckToggleBtn, 'BotTaskDeckToggle must render in header utilities');
  await pressAndClick(deckToggleBtn);
  assert.equal(hasEl('aside[data-bot-task-deck="true"]'), true, 'Task Deck popover must open on first click');
  assert.equal(deckToggleBtn.getAttribute('aria-expanded'), 'true');

  await pressAndClick(deckToggleBtn);
  assert.equal(hasEl('aside[data-bot-task-deck="true"]'), false, 'Task Deck popover must close on second click');
  assert.equal(deckToggleBtn.getAttribute('aria-expanded'), 'false');

  await pressAndClick(deckToggleBtn);
  assert.equal(hasEl('aside[data-bot-task-deck="true"]'), true);
  await pressAndClick(outsideTarget);
  assert.equal(hasEl('aside[data-bot-task-deck="true"]'), false, 'outside click must close Task Deck popover');

  await pressAndClick(deckToggleBtn);
  assert.equal(hasEl('aside[data-bot-task-deck="true"]'), true);
  await pressKey(doc, 'Escape');
  assert.equal(hasEl('aside[data-bot-task-deck="true"]'), false, 'Escape must close Task Deck popover');

  // 4. BotConversationLeading pill menu regression check.
  const leadingPill = doc.querySelector('#leading-host .dsh-bots-conv-pill');
  assert.ok(leadingPill);
  await pressAndClick(leadingPill);
  assert.equal(leadingPill.getAttribute('aria-expanded'), 'true');
  await pressAndClick(leadingPill);
  assert.equal(leadingPill.getAttribute('aria-expanded'), 'false');

  // 5. NewBotDialog AvatarPickerPopover: open from sidebar '+' -> toggle avatar picker -> Escape closes picker first, then modal.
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

  // Dragging bot card, side chat subrow, and worker row writes application/x-dsh-session payload.
  const dispatchDragStart = (el) => {
    const written = {};
    const dt = {
      effectAllowed: 'uninitialized',
      setData(type, val) { written[type] = String(val); },
      getData(type) { return written[type] || ''; },
    };
    const ev = new doc.defaultView.Event('dragstart', { bubbles: true, cancelable: true });
    Object.defineProperty(ev, 'dataTransfer', { value: dt });
    act(() => { el.dispatchEvent(ev); });
    return { written, dt };
  };
  const cardDrag = dispatchDragStart(whaleWrap.querySelector('.dsh-bots-card'));
  assert.equal(cardDrag.written['application/x-dsh-session'], 'sess-whale-home', 'bot card must write home sessionId');
  assert.equal(cardDrag.dt.effectAllowed, 'copyMove', 'manualSort bot card must allow copyMove');
  await act(async () => {
    whaleWrap.querySelector('.dsh-bots-card')?.dispatchEvent(new doc.defaultView.Event('dragend', { bubbles: true }));
  });

  const dragWorkSubrow = [...whaleWrap.querySelectorAll('.dsh-bots-subrow')].find((r) => r.textContent?.includes('Worker · repo'));
  assert.equal(dragWorkSubrow?.getAttribute('draggable'), 'true', 'side-chat subrow with sessionId must be draggable');
  const subrowDrag = dispatchDragStart(dragWorkSubrow);
  assert.equal(subrowDrag.written['application/x-dsh-session'], 'sess-whale-work-chat');
  assert.equal(subrowDrag.dt.effectAllowed, 'copy');

  const homeWorkerDrag = [...whaleWrap.querySelectorAll('.dsh-bots-worker-list[data-root-workers="true"] .dsh-bots-worker-row')]
    .find((el) => el.textContent?.includes('主对话子代理A'));
  assert.equal(homeWorkerDrag?.getAttribute('draggable'), 'true', 'worker row with sessionId must be draggable');
  const workerDrag = dispatchDragStart(homeWorkerDrag);
  assert.equal(workerDrag.written['application/x-dsh-session'], 'sess-home-worker-1');
  assert.equal(workerDrag.dt.effectAllowed, 'copy');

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

  // 3. CSS layout contract (round-3 redesign): worker rows carry NO left icon/dot,
  //    render zero state text, and reserve a fixed-width right slot for exactly one
  //    item (state glyph or settled time). Hover actions overlay the slot without
  //    moving the title or right content.
  const cssText = [...doc.head.querySelectorAll('style[data-dsh-whale-style]')].map((el) => el.textContent).join('\n');
  const subrowMoreBlock = /\.dsh-bots-subrow-more-btn\s*\{([^}]*)\}/.exec(cssText);
  assert.ok(subrowMoreBlock && !/position:\s*absolute/.test(subrowMoreBlock[1]), '.dsh-bots-subrow-more-btn must not use position: absolute');
  assert.ok(!/\.dsh-bots-worker-state/.test(cssText), 'round-3: .dsh-bots-worker-state text badge must be gone');
  assert.ok(!/\.dsh-bots-worker-dot/.test(cssText), 'round-3: .dsh-bots-worker-dot must be gone');
  const slotBlock = /\.dsh-bots-worker-slot\s*\{([^}]*)\}/.exec(cssText);
  assert.ok(slotBlock && /width:\s*44px/.test(slotBlock[1]) && /justify-content:\s*flex-end/.test(slotBlock[1]),
    '.dsh-bots-worker-slot must be a fixed-width right-aligned slot');
  assert.ok(
    homeWorkerRow.querySelector('.dsh-bots-worker-slot'),
    'worker row must render the fixed right slot',
  );
  assert.equal(
    homeWorkerRow.querySelector('.dsh-bots-worker-icon, .dsh-bots-worker-dot, .dsh-bots-worker-state'),
    null,
    'worker row must not render left icon, dot, or text badge',
  );
  const hoverActions = homeWorkerRow.querySelector('.dsh-bots-worker-hover-actions');
  assert.ok(hoverActions, 'worker row must render hover actions container');
  const hoverBlock = /\.dsh-bots-worker-hover-actions\s*\{([^}]*)\}/.exec(cssText);
  assert.ok(hoverBlock && /position:\s*absolute/.test(hoverBlock[1]) && /right:\s*0/.test(hoverBlock[1]),
    'hover actions must overlay the right slot absolutely so nothing shifts');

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

  const openItem = [...subrowMenu.querySelectorAll('[role="menuitem"]')].find((b) => b.textContent?.includes('打开会话'));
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
  const SettingsPageComp = slotComp((d) => d.name === 'main' && d.key === 'dsh-bots:settings');

  await act(async () => {
    root.render(h('div', null,
      h(SidebarComp, { wide: true }),
      h('section', { id: 'settings-host' }, h(SettingsPageComp, {})),
    ));
  });
  await flush();

  // 1. Open AvatarPickerPopover for custom-upload bot -> custom upload slide is active AND swatches + transparent + hex input stay visible.
  const headerAvatarBtn = doc.querySelector('#settings-host .dsh-bots-panel-avatar-trigger');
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

  const headerTile = doc.querySelector('#settings-host .dsh-bots-panel-avatar-trigger .dsh-bots-avatar-tile');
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

  const SettingsPageComp = slotComp((d) => d.name === 'main' && d.key === 'dsh-bots:settings');
  await act(async () => {
    root.render(h('section', { id: 'settings-host' }, h(SettingsPageComp, {})));
  });
  await flush();

  const headerAvatarBtn = doc.querySelector('#settings-host .dsh-bots-panel-avatar-trigger');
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
  fixtures.groups = [
    {
      id: 'group-ask',
      name: '发布确认群',
      members: [{ botId: 'bot-whale' }, { botId: 'bot-helper' }],
      unread: false,
    },
  ];
  const itemsList = [
    {
      uid: 'item-ask-1',
      number: 11,
      botId: 'bot-whale',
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
      botId: 'bot-whale',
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
      if (method === 'bots.items.owner.list' || method === 'bots.groups.items' || method === 'bots.items.group.list') {
        return { items: itemsList, latestEventId: 901 };
      }
      if (method === 'bots.groups.messages') {
        return { messages: [], cursor: null };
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

  const SidebarComp = slotComp((d) => d.name === 'sidebar.sections.before');
  const GroupRoomComp = slotComp((d) => d.name === 'main' && d.key === 'dsh-bots:group');
  await act(async () => {
    root.render(h('div', null,
      h('section', { id: 'sidebar-host' }, h(SidebarComp, { wide: true })),
      h('section', { id: 'group-room-host' }, h(GroupRoomComp, {})),
    ));
  });
  await flush();

  // Select group in sidebar and open Group Room floating workbench popover -> drill into item-ask-1.
  const groupCardBtn = [...doc.querySelectorAll('#sidebar-host .dsh-bots-card > button.dsh-bots-split-row-primary')]
    .find((btn) => (btn.textContent || '').includes('发布确认群'));
  assert.ok(groupCardBtn, 'group card must render');
  await pressAndClick(groupCardBtn);
  const groupWbBtn = doc.querySelector('#group-room-host [data-dsh-bots-group-workbench-toggle="true"]');
  assert.ok(groupWbBtn, 'Group Room must render floating workbench toggle');
  await pressAndClick(groupWbBtn);

  const askRow = [...doc.querySelectorAll('#group-room-host .dsh-bots-item-row')]
    .find((el) => el.textContent?.includes('发布前确认事项'));
  assert.ok(askRow, 'needs_you item row must render inside Group Room workbench popover');
  await act(async () => { askRow.click(); });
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

  // 4. Return to group items list -> waiting row visible -> drill into waiting item detail.
  const detailBackBtn = [...doc.querySelectorAll('#group-room-host button')]
    .find((b) => /返回|Back/.test(b.getAttribute('aria-label') || b.getAttribute('title') || b.textContent || ''));
  assert.ok(detailBackBtn, 'detail back button must render');
  await pressAndClick(detailBackBtn);
  const waitingRow = [...doc.querySelectorAll('.dsh-bots-item-row')].find((el) => el.textContent?.includes('等待上游 CI 归档'));
  assert.ok(waitingRow, 'waiting status item must appear in group items list');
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

domTest('Group Room floating workbench popover and Floating Task Deck adopt Primitives a11y contracts (TabList, SplitRow, ModalDialog, modal-behind-popover guard)', async (t) => {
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

  const { doc, root, act, h, flush, pressAndClick, pressKey, slotComp } = createDomHarness(t, {
    fixtures,
    rpcOverride: (method, params) => {
      if (method === 'bots.groups.messages') {
        return { messages: [], cursor: null };
      }
      if (method === 'bots.groups.items' || method === 'bots.items.group.list') {
        return { items: [] };
      }
      if (method === 'bots.taskDeck.standing.list') {
        return { items: [] };
      }
      if (method === 'bots.taskDeck.task.detail') {
        return {
          id: params?.taskId || 'work-run-1',
          botId: 'bot-whale',
          title: '扫描仓库无障碍',
          status: 'running',
          kind: 'remote-execution',
          startedAt: Date.now() - 5000,
          todos: [],
          subagents: [],
          toolActivity: [],
        };
      }
      return undefined;
    },
  });

  const SidebarComp = slotComp((d) => d.name === 'sidebar.sections.before');
  const GroupRoomComp = slotComp((d) => d.name === 'main' && d.key === 'dsh-bots:group');
  const UtilitiesComp = slotComp((d) => d.name === 'conversation.session.header.utilities');
  const FrameComp = slotComp((d) => d.name === 'conversation.hero.frame');
  const OverlayComp = slotComp((d) => d.name === 'shell.overlay' && d.id === 'dsh-bots.modals');
  assert.equal(slotComp((d) => d.name === 'sidebar.right.pane.tab'), undefined, 'fixed sidebar.right.pane.tab must be removed');

  await act(async () => {
    root.render(
      h('div', { id: 'a11y-test-shell' },
        h('section', { id: 'sidebar-host' }, h(SidebarComp)),
        h('section', { id: 'header-host' }, h(UtilitiesComp, { sessionId: 'sess-whale-home' })),
        h('section', { id: 'frame-host' }, h(FrameComp, { sessionId: 'sess-whale-home' }, h('div', null, 'chat'))),
        h('section', { id: 'group-room-host' }, h(GroupRoomComp)),
        h(OverlayComp, {}),
      ),
    );
  });
  await flush();

  // 1. Floating Task Deck opens as non-modal <aside>, task card opens ModalDialog (`role="dialog"`), Escape closes modal FIRST leaving deck open.
  const deckToggle = doc.querySelector('#header-host [data-bot-task-deck-toggle="true"]');
  assert.ok(deckToggle, 'BotTaskDeckToggle must render');
  await pressAndClick(deckToggle);
  const deckAside = doc.querySelector('#frame-host aside[data-bot-task-deck="true"]');
  assert.ok(deckAside, 'Task Deck popover must mount inside frame');
  assert.notEqual(deckAside.getAttribute('role'), 'dialog');

  const taskCardTrigger = deckAside.querySelector('[data-task-card-id="work-run-1"] .dsh-td-card-trigger');
  assert.ok(taskCardTrigger, 'running task card trigger must render in Task Deck');
  await pressAndClick(taskCardTrigger);
  const detailDialog = doc.querySelector('[role="dialog"]');
  assert.ok(detailDialog, 'clicking task card must open BotTaskDetailModal with role="dialog"');
  assert.equal(detailDialog.getAttribute('aria-modal'), 'true');
  assert.ok(detailDialog.querySelector('[data-task-detail-variant="task"]'));

  await pressKey(doc, 'Escape');
  assert.equal(doc.querySelector('[data-task-detail-variant="task"]'), null, 'first Escape must close BotTaskDetailModal');
  assert.ok(doc.querySelector('#frame-host aside[data-bot-task-deck="true"]'), 'Task Deck popover must stay open while modal was dismissed');
  await pressKey(doc, 'Escape');
  assert.equal(doc.querySelector('#frame-host aside[data-bot-task-deck="true"]'), null, 'second Escape must close Task Deck popover');

  // 2. Group Room floating workbench popover: TabList roving focus + Members tab uses native <button class="dsh-bots-settings-row">.
  const groupCardPrimary = [...doc.querySelectorAll('#sidebar-host .dsh-bots-card > button.dsh-bots-split-row-primary')]
    .find((btn) => (btn.textContent || '').includes('海洋协作群'));
  assert.ok(groupCardPrimary, 'group sidebar card must render');
  await pressAndClick(groupCardPrimary);

  const groupWbBtn = doc.querySelector('#group-room-host [data-dsh-bots-group-workbench-toggle="true"]');
  assert.ok(groupWbBtn, 'Group Room must expose floating workbench trigger');
  await pressAndClick(groupWbBtn);

  const groupPopover = doc.querySelector('#group-room-host aside[data-dsh-bots-popover="group-workbench"]');
  assert.ok(groupPopover, 'Group Room floating workbench popover must render as non-modal <aside>');
  assert.notEqual(groupPopover.getAttribute('role'), 'dialog');

  const groupTabs = [...groupPopover.querySelectorAll('[role="tab"]')];
  assert.equal(groupTabs.length, 2, 'group workbench popover must render Items and Members tabs');
  assert.equal(groupTabs[0].getAttribute('aria-selected'), 'true');
  await pressAndClick(groupTabs[1]);
  assert.equal(groupTabs[1].getAttribute('aria-selected'), 'true');

  const memberButtons = [...groupPopover.querySelectorAll('button.dsh-bots-settings-row')];
  assert.equal(memberButtons.length, 2, 'group members must render as native <button class="dsh-bots-settings-row">');
  assert.equal(groupPopover.querySelector('div.dsh-bots-settings-row[role="button"]'), null, 'no div[role="button"] group member rows may remain');

  // Escape closes group workbench popover cleanly.
  await pressKey(doc, 'Escape');
  assert.equal(doc.querySelector('#group-room-host aside[data-dsh-bots-popover="group-workbench"]'), null, 'Escape must dismiss group workbench popover');
});

domTest('Issue 2: attention avatar uses yellow dot without border, header suppresses workbench-only dot, and SSE clears pending state', async (t) => {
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

  const { doc, root, act, h, eventSources, flush, slotComp } = createDomHarness(t, { fixtures });

  const SidebarComp = slotComp((d) => d.name === 'sidebar.sections.before');
  const ConvLeadingComp = slotComp((d) => d.name === 'conversation.session.header.leading');

  await act(async () => {
    root.render(
      h('div', { id: 'issue2-shell' },
        h('section', { id: 'sidebar-host' }, h(SidebarComp)),
        h('header', { id: 'header-feiyu' },
          h(ConvLeadingComp, { sessionId: 'sess-whale-home' }),
        ),
        h('header', { id: 'header-chat-perm' },
          h(ConvLeadingComp, { sessionId: 'sess-scout-home' }),
        ),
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

  // 2. Conversation header suppresses workbench-only pending dot; real active-chat permission keeps yellow dot (without border).
  const headerFeiyuWrap = doc.querySelector('#header-feiyu .dsh-bots-conv-lead .dsh-bots-avatar-wrap');
  assert.ok(headerFeiyuWrap, 'conversation header avatar must render');
  assert.equal(headerFeiyuWrap.getAttribute('data-ring'), null, 'conversation header avatar must NOT render warning ring');
  assert.equal(headerFeiyuWrap.querySelector('.dsh-bots-avatar-dot'), null, 'conversation header avatar must NOT show dot for workbench-only items');

  const headerChatPermWrap = doc.querySelector('#header-chat-perm .dsh-bots-conv-lead .dsh-bots-avatar-wrap');
  assert.equal(headerChatPermWrap?.getAttribute('data-ring'), null, 'chat permission avatar must NOT render warning border ring');
  assert.equal(headerChatPermWrap?.querySelector('.dsh-bots-avatar-dot')?.getAttribute('data-state'), 'attention', 'real chat permission still shows yellow dot');

  // 3. items-only SSE dropping needsYou 1 -> 0 clears sidebar "1 项需要你处理" and yellow dot immediately.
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
});

domTest('Bot cards, icon tiles, sub-chats, workers, and cold bots drag to SessionTabBar in all sort modes without breaking manual reorder', async (t) => {
  const makeTransfer = () => {
    const map = new Map();
    return {
      effectAllowed: 'uninitialized',
      dropEffect: 'none',
      setData(type, val) { map.set(type, String(val)); },
      getData(type) { return map.get(type) ?? ''; },
      get types() { return [...map.keys()]; },
    };
  };
  const fireDrag = async (dom, act, flush, target, type, dataTransfer) => {
    const evt = new dom.window.Event(type, { bubbles: true, cancelable: true });
    Object.defineProperty(evt, 'dataTransfer', { value: dataTransfer });
    await act(async () => { target.dispatchEvent(evt); });
    await flush();
    return evt;
  };

  // 1. Default non-manual sort (smart) + list mode: bot card, sub-chat row, worker row, and cold bot all drag cleanly.
  const fixtures = defaultFixtures();
  fixtures.bots.push({
    id: 'bot-cold',
    name: '冷启动鱼',
    purpose: '未打开过的队友',
    avatar: 'mascot:W3',
    avatarColor: '#10b981',
    paused: false,
    dotState: 'idle',
    homeSessionId: null,
    chatSessionId: null,
    needsYouCount: 0,
  });
  fixtures.chatsByBot['bot-whale'].chats[0].running = [
    { id: 'w-drag-1', sessionId: 'sess-whale-worker-drag', title: '子代理任务', state: 'running', startedAt: Date.now() - 5000 },
  ];

  const openedColdBots = [];
  const reorderedPayloads = [];
  const { dom, doc, root, act, h, flush, slotComp, host } = createDomHarness(t, {
    fixtures,
    rpcOverride: (method, params) => {
      if (method === 'bots.chat.open' && params?.botId === 'bot-cold') {
        openedColdBots.push(params.botId);
        return { sessionId: 'sess-cold-created' };
      }
      if (method === 'bots.update' && typeof params?.sidebarOrder === 'number') {
        reorderedPayloads.push(params);
        return { ok: true };
      }
      return undefined;
    },
  });

  const SidebarComp = slotComp((d) => d.name === 'sidebar.sections.before');
  await act(async () => {
    root.render(
      h('div', null,
        h('div', { 'data-dsh-session-tabs': '' }, h('div', { 'data-dsh-session-tab': 'sess-conv-1' }, '对话 1')),
        h(SidebarComp, { wide: true }),
      ),
    );
  });
  await flush();

  const findCard = (name) => [...doc.querySelectorAll('.dsh-bots-card')]
    .find((el) => el.querySelector('.dsh-bots-card-name')?.textContent === name);
  const whaleCard = findCard('鲸鱼娘');
  const scoutCard = findCard('巡检官');
  const coldCard = findCard('冷启动鱼');
  assert.ok(whaleCard && scoutCard && coldCard);

  assert.equal(whaleCard.getAttribute('draggable'), 'true', 'bot card must be draggable in non-manual sort mode');
  const cardTransfer = makeTransfer();
  await fireDrag(dom, act, flush, whaleCard, 'dragstart', cardTransfer);
  assert.equal(cardTransfer.effectAllowed, 'copy');
  assert.equal(cardTransfer.getData('application/x-dsh-session'), 'sess-whale-home');
  assert.ok(
    host.calls.addedSessions.some((s) => s.sessionId === 'sess-whale-home' && s.presentation?.owner === 'dsh-bots:home'),
    'dragstart must synchronously register managed bot session summary for SessionTabBar',
  );
  // Hovering/dropping over sibling card in non-manual sort must NOT trigger reorder.
  const siblingOver = await fireDrag(dom, act, flush, scoutCard.closest('.dsh-bots-card-wrap'), 'dragover', cardTransfer);
  assert.equal(siblingOver.defaultPrevented, false, 'non-manual dragover on sibling must not intercept as reorder');
  await fireDrag(dom, act, flush, whaleCard, 'dragend', cardTransfer);
  assert.equal(reorderedPayloads.length, 0);

  // Sub-chat row & worker row drag independently with application/x-dsh-session.
  const subRow = doc.querySelector('.dsh-bots-subrow');
  assert.ok(subRow, 'sub-chat row must render');
  assert.equal(subRow.getAttribute('draggable'), 'true');
  const subTransfer = makeTransfer();
  await fireDrag(dom, act, flush, subRow, 'dragstart', subTransfer);
  assert.equal(subTransfer.effectAllowed, 'copy');
  assert.equal(subTransfer.getData('application/x-dsh-session'), 'sess-whale-side');
  assert.ok(host.calls.addedSessions.some((s) => s.sessionId === 'sess-whale-side' && s.presentation?.owner === 'dsh-bots:chat'));

  const workerRow = doc.querySelector('.dsh-bots-worker-row');
  assert.ok(workerRow, 'worker row must render');
  assert.equal(workerRow.getAttribute('draggable'), 'true');
  const workerTransfer = makeTransfer();
  await fireDrag(dom, act, flush, workerRow, 'dragstart', workerTransfer);
  assert.equal(workerTransfer.effectAllowed, 'copy');
  assert.equal(workerTransfer.getData('application/x-dsh-session'), 'sess-whale-worker-drag');
  assert.ok(host.calls.addedSessions.some((s) => s.sessionId === 'sess-whale-worker-drag' && s.presentation?.owner === 'dsh-bots:worker'));

  // Cold bot without chatSessionId sets application/x-dsh-bot and dropping on [data-dsh-session-tabs] opens its home chat.
  assert.equal(coldCard.getAttribute('draggable'), 'true');
  const coldTransfer = makeTransfer();
  await fireDrag(dom, act, flush, coldCard, 'dragstart', coldTransfer);
  assert.equal(coldTransfer.getData('application/x-dsh-session'), '');
  assert.equal(coldTransfer.getData('application/x-dsh-bot'), 'bot-cold');
  const tabBar = doc.querySelector('[data-dsh-session-tabs]');
  const coldOver = await fireDrag(dom, act, flush, tabBar, 'dragover', coldTransfer);
  assert.equal(coldOver.defaultPrevented, true, 'cold bot dragover on tab bar must be accepted');
  assert.equal(coldTransfer.dropEffect, 'copy');
  await fireDrag(dom, act, flush, tabBar, 'drop', coldTransfer);
  assert.deepEqual(openedColdBots, ['bot-cold']);
});

domTest('Bot icon tiles in manual sort drag to SessionTabBar with copyMove and preserve sibling reorder', async (t) => {
  const makeTransfer = () => {
    const map = new Map();
    return {
      effectAllowed: 'uninitialized',
      dropEffect: 'none',
      setData(type, val) { map.set(type, String(val)); },
      getData(type) { return map.get(type) ?? ''; },
      get types() { return [...map.keys()]; },
    };
  };
  const fireDrag = async (dom, act, flush, target, type, dataTransfer) => {
    const evt = new dom.window.Event(type, { bubbles: true, cancelable: true });
    Object.defineProperty(evt, 'dataTransfer', { value: dataTransfer });
    await act(async () => { target.dispatchEvent(evt); });
    await flush();
    return evt;
  };

  const manualFixtures = defaultFixtures();
  manualFixtures.botSidebarView = { sortBy: 'manual', displayMode: 'icons', hidePausedBots: false, hideSleepingWorkers: false };
  const manualReorders = [];
  const harness2 = createDomHarness(t, {
    fixtures: manualFixtures,
    rpcOverride: (method, params) => {
      if (method === 'bots.update' && typeof params?.sidebarOrder === 'number') {
        manualReorders.push(params);
        return { ok: true };
      }
      return undefined;
    },
  });
  const SidebarComp2 = harness2.slotComp((d) => d.name === 'sidebar.sections.before');
  await harness2.act(async () => {
    harness2.root.render(harness2.h(SidebarComp2, { wide: true }));
  });
  await harness2.flush();

  const tiles = [...harness2.doc.querySelectorAll('.dsh-bots-icon-tile')];
  assert.equal(tiles.length, 2);
  assert.equal(tiles[0].getAttribute('draggable'), 'true');
  const tileTransfer = makeTransfer();
  await fireDrag(harness2.dom, harness2.act, harness2.flush, tiles[0], 'dragstart', tileTransfer);
  assert.equal(tileTransfer.effectAllowed, 'copyMove');
  assert.equal(tileTransfer.getData('application/x-dsh-session'), 'sess-whale-home');
  assert.ok(harness2.host.calls.addedSessions.some((s) => s.sessionId === 'sess-whale-home'));
  const targetWrap = tiles[1].closest('.dsh-bots-icon-tile-wrap');
  const overEvt = await fireDrag(harness2.dom, harness2.act, harness2.flush, targetWrap, 'dragover', tileTransfer);
  assert.equal(overEvt.defaultPrevented, true);
  assert.equal(tileTransfer.dropEffect, 'move');
  await fireDrag(harness2.dom, harness2.act, harness2.flush, targetWrap, 'drop', tileTransfer);
  assert.ok(manualReorders.length >= 2, 'manual sort sibling drop must still persist sidebarOrder via bots.update');
  const orderedIds = manualReorders.sort((a, b) => a.sidebarOrder - b.sidebarOrder).map((p) => p.botId);
  assert.deepEqual(orderedIds, ['bot-scout', 'bot-whale'], 'manual sort sibling drop must move dragged tile after target');
});

domTest('non-manualSort bot card remains draggable with application/x-dsh-session copy payload', async (t) => {
  const recentFixtures = defaultFixtures();
  recentFixtures.botSidebarView = { ...recentFixtures.botSidebarView, sortBy: 'smart', displayMode: 'list' };
  const { doc, root, act, h, flush, slotComp } = createDomHarness(t, { fixtures: recentFixtures });
  const SidebarComp = slotComp((d) => d.name === 'sidebar.sections.before');
  await act(async () => {
    root.render(h('div', null, h(SidebarComp, { wide: true })));
  });
  await flush();

  const card = doc.querySelector('.dsh-bots-card');
  assert.equal(card?.getAttribute('draggable'), 'true', 'non-manualSort bot card must remain draggable for tab drop');
  const written = {};
  const dt = { effectAllowed: 'uninitialized', setData(type, val) { written[type] = String(val); } };
  const ev = new doc.defaultView.Event('dragstart', { bubbles: true, cancelable: true });
  Object.defineProperty(ev, 'dataTransfer', { value: dt });
  card.dispatchEvent(ev);
  assert.equal(written['application/x-dsh-session'], 'sess-whale-home');
  assert.equal(dt.effectAllowed, 'copy');
});

domTest('icons displayMode BotSidebarIconTile remains draggable with application/x-dsh-session payload', async (t) => {
  const iconFixtures = defaultFixtures();
  iconFixtures.botSidebarView = { ...iconFixtures.botSidebarView, sortBy: 'smart', displayMode: 'icons' };
  const { doc, root, act, h, flush, slotComp } = createDomHarness(t, { fixtures: iconFixtures });
  const SidebarComp = slotComp((d) => d.name === 'sidebar.sections.before');
  await act(async () => {
    root.render(h('div', null, h(SidebarComp, { wide: true })));
  });
  await flush();

  const tile = doc.querySelector('.dsh-bots-icon-tile');
  assert.equal(tile?.getAttribute('draggable'), 'true', 'icon tile must remain draggable for tab drop');
  const written = {};
  const dt = { effectAllowed: 'uninitialized', setData(type, val) { written[type] = String(val); } };
  const ev = new doc.defaultView.Event('dragstart', { bubbles: true, cancelable: true });
  Object.defineProperty(ev, 'dataTransfer', { value: dt });
  tile.dispatchEvent(ev);
  assert.equal(written['application/x-dsh-session'], 'sess-whale-home');
  assert.equal(dt.effectAllowed, 'copy');
});

nodeTest('round-3 source contract: pending handling lives in the bot conversation, child sessions stay view-only', () => {
  const stripSrc = fs.readFileSync(path.join(REPO_ROOT, 'vendor', 'dsh-whale', 'src', 'client', 'components', 'BotLiveStrip.tsx'), 'utf8');
  // The pending jump pill must detect a worker (child) session and redirect the
  // jump target to the parent bot chat instead of jumping inside the child.
  assert.match(stripSrc, /parentChatSessionId/, 'BotPendingJumpPill must resolve the parent chat session');
  assert.match(stripSrc, /inWorkerSession/, 'BotPendingJumpPill must detect worker sessions');
  assert.match(stripSrc, /openBotChat\(effectiveBotId, jumpSessionId\)/, 'pill must open the parent bot chat before jumping');

  const rowsSrc = fs.readFileSync(path.join(REPO_ROOT, 'vendor', 'dsh-whale', 'src', 'client', 'components', 'BotSubChatList.tsx'), 'utf8');
  // Rows open the child session for VIEWING (spec correction: 子代理是可以点进去看的).
  assert.match(rowsSrc, /onOpenSession\(targetSession, isRowActive\)/, 'worker rows must still open the child session');
  // No state text anywhere: the labels map may exist for aria/tooltip only.
  assert.ok(!/dsh-bots-worker-state/.test(rowsSrc), 'round-3: no state text badge element in rows');
  assert.ok(!/dsh-bots-worker-elapsed/.test(rowsSrc), 'round-3: no running timer text in rows');
  // aria + tooltip carry the state name.
  assert.match(rowsSrc, /aria-label=\{stateName\}/, 'state name must survive as aria-label');
  assert.match(rowsSrc, /title=\{stateName\}/, 'state name must survive as hover tooltip');

  const deckSrc = fs.readFileSync(path.join(REPO_ROOT, 'vendor', 'dsh-whale', 'src', 'client', 'components', 'BotTaskDeckCards.tsx'), 'utf8');
  // The round-2 去处理 → variant for needs_you/interrupted must stay removed;
  // only waiting_approval carries the 去审批 jump (which targets parentSessionId).
  assert.ok(!/去处理/.test(deckSrc), 'round-3: 去处理 jump variant must be gone from deck cards');

  const popoverSrc = fs.readFileSync(path.join(REPO_ROOT, 'vendor', 'dsh-whale', 'src', 'client', 'components', 'BotTaskDeckPopover.tsx'), 'utf8');
  assert.match(popoverSrc, /task\.parentSessionId \?\? effectiveSessionId/, 'approval jump must target the parent (bot) conversation');
});

nodeTest('round-3-review source contract: rows open the child in every state, strip pill is the approval jump entry', () => {
  const rowsSrc = fs.readFileSync(path.join(REPO_ROOT, 'vendor', 'dsh-whale', 'src', 'client', 'components', 'BotSubChatList.tsx'), 'utf8');
  // Round-3-review correction: the row click must open the CHILD session in
  // every state including pending approval — no waitingApproval branch may
  // redirect the row click to the parent conversation.
  const clickBlock = rowsSrc.match(/onPrimaryClick=\{\(e\) => \{([\s\S]*?)\n            \}\}/);
  assert.ok(clickBlock, 'row primary click handler must exist');
  assert.ok(!/waitingApproval/.test(clickBlock[1]), 'row click must not branch on waitingApproval');
  assert.ok(!/parentSessionId/.test(clickBlock[1]), 'row click must never target the parent session');
  assert.match(clickBlock[1], /onOpenSession\(targetSession, isRowActive\)/, 'row click opens the child session');

  const stripSrc = fs.readFileSync(path.join(REPO_ROOT, 'vendor', 'dsh-whale', 'src', 'client', 'components', 'BotLiveStrip.tsx'), 'utf8');
  // The 待审批 strip pill is THE jump entry to the approval card: it must jump
  // (not merely toggle the deck) whenever waitingApprovalCount > 0, and target
  // the owning bot chat when clicked inside a child session.
  assert.match(stripSrc, /jumpToChatAnchor\(\{ sessionId: targetSid, focusApproval: true \}\)/, 'strip pill must jump to the approval card');
  assert.match(stripSrc, /if \(snapshot\.waitingApprovalCount > 0\)[\s\S]{0,900}jumpToChatAnchor/, 'the approval-count branch must own the jump');
  assert.match(stripSrc, /ownerChatSessionId/, 'strip must resolve the owning chat session for child-session clicks');
});
