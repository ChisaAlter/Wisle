// Regression tests for scoped image paste handling in `BotSettingsView` (`vendor/dsh-whale/client/client.js`).
// Verifies that avatar image paste only runs for non-editable targets inside the root profile view,
// leaving external chat composer pastes, inline rename inputs, contenteditable editors, drill-down
// subpages, and AvatarPickerPopover portal pastes unaffected and free of duplicate uploads.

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
    close() {
      this.closed = true;
      this.readyState = 2;
    }
  };
}

class FakeImage {
  constructor() {
    this.naturalWidth = 128;
    this.naturalHeight = 128;
    this.onload = null;
    this.onerror = null;
  }
  set src(_value) {
    queueMicrotask(() => {
      this.onload?.();
    });
  }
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
    ],
    groups: [],
    chatsByBot: {
      'bot-whale': {
        botId: 'bot-whale',
        chats: [
          { chatId: 'sess-whale-home', sessionId: 'sess-whale-home', origin: 'home', title: 'Home Chat' },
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
  const services = {
    sessions: {
      list: {
        getSnapshot: () => ({ byId: {} }),
        subscribe: () => () => {},
      },
    },
    uiWorkspace: { openSession: async () => {} },
    sidebarRight: { openTab: () => {}, openTabIn: () => true },
    sidebarRightTabs: { register: () => () => {} },
  };
  const selectedPanels = [];
  const ctx = {
    locale: {
      register: () => () => {},
      getLocale: () => ({ active: 'zh-CN' }),
      subscribe: () => () => {},
    },
    layout: { selectPanel: (id) => { selectedPanels.push(id); } },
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
  return { ctx, registrations, selectedPanels };
}

function createDomHarness(t, options = {}) {
  const dom = new JSDOM(
    '<!doctype html><html><head></head><body><main></main><div id="chat-shell"><textarea id="chat-composer"></textarea></div></body></html>',
    {
      url: 'http://localhost:3123/',
      pretendToBeVisual: true,
    },
  );
  dom.window.document.documentElement.setAttribute('data-dsh-minimal', 'true');

  // Stub 2D canvas APIs so cropImageFileToPng512 succeeds cleanly under JSDOM.
  const canvasProto = dom.window.HTMLCanvasElement.prototype;
  canvasProto.getContext = function getContext(kind) {
    if (kind !== '2d') return null;
    return {
      drawImage() {},
      getImageData(_x, _y, w, h) {
        const data = new Uint8ClampedArray(w * h * 4);
        for (let i = 0; i < data.length; i += 4) {
          data[i] = 59;
          data[i + 1] = 130;
          data[i + 2] = 246;
          data[i + 3] = 255;
        }
        return { data };
      },
    };
  };
  canvasProto.toDataURL = function toDataURL() {
    return 'data:image/png;base64,ZmFrZS1wbmctZGF0YQ==';
  };

  const eventSources = [];
  const rpcCalls = [];
  const fixtures = options.fixtures ?? defaultFixtures();
  const FakeEventSource = createFakeEventSourceClass(eventSources);

  const fetchImpl = async (url, init = {}) => {
    const rawUrl = String(url);
    if (rawUrl.endsWith('/dsh-bots/rpc')) {
      const body = init.body ? JSON.parse(String(init.body)) : {};
      rpcCalls.push(body);
      let result = { ok: true, items: [], chats: [], files: [], requests: [], automations: [], suggestions: [] };
      if (body.method === 'bots.list') result = fixtures;
      else if (body.method === 'bots.chatTree') result = fixtures.chatsByBot[body.params?.botId] ?? { chats: [] };
      else if (body.method === 'bots.avatar.upload') result = { ok: true, avatar: 'upload:avatar-1.png' };
      else if (body.method === 'bots.agentChoices') result = { models: [] };
      else if (body.method === 'bots.crew.list') result = [];
      else if (body.method === 'bots.update') result = { ok: true };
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

  const fakeUrl = Object.assign(URL, {
    createObjectURL: () => 'blob:mock-avatar',
    revokeObjectURL: () => {},
  });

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
    Image: FakeImage,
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
  dom.window.Image = FakeImage;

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
      Image: FakeImage,
      URL: fakeUrl,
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
    for (let i = 0; i < 8; i += 1) {
      await act(async () => {
        await new Promise((resolve) => setImmediate(resolve));
      });
    }
  };

  const click = async (target) => {
    await act(async () => {
      target.dispatchEvent(new dom.window.MouseEvent('click', { bubbles: true, cancelable: true, button: 0 }));
    });
    await flush();
  };

  const makeImageFile = () => ({
    name: 'pasted.png',
    type: 'image/png',
    size: 1024,
  });

  const dispatchPaste = async (target, { kind = 'image' } = {}) => {
    const pasteEvent = new dom.window.Event('paste', { bubbles: true, cancelable: true });
    const items = kind === 'image'
      ? [{ type: 'image/png', getAsFile: () => makeImageFile() }]
      : [{ type: 'text/plain', getAsFile: () => null }];
    Object.defineProperty(pasteEvent, 'clipboardData', {
      configurable: true,
      value: { items },
    });
    await act(async () => {
      target.dispatchEvent(pasteEvent);
    });
    await flush();
    return pasteEvent;
  };

  const uploadCalls = () => rpcCalls.filter((c) => c.method === 'bots.avatar.upload');
  const slotComp = (predicate) => host.registrations.find((r) => predicate(r.decl))?.component;

  return {
    dom,
    doc: dom.window.document,
    root,
    act,
    h,
    host,
    rpcCalls,
    uploadCalls,
    flush,
    click,
    dispatchPaste,
    slotComp,
  };
}

domTest('BotSettingsView (opened full-page from conversation header) scopes image paste to non-editable targets in the root profile view', async (t) => {
  const { doc, root, act, h, host, flush, click, dispatchPaste, uploadCalls, slotComp } = createDomHarness(t);
  assert.equal(
    slotComp((d) => d.name === 'sidebar.right.pane.tab'),
    undefined,
    'fixed sidebar.right.pane.tab slot must be removed for Bots',
  );
  const ConvActionsComp = slotComp((d) => d.name === 'conversation.session.header.actions');
  const SettingsPageComp = slotComp((d) => d.name === 'main' && d.key === 'dsh-bots:settings');
  assert.ok(ConvActionsComp && SettingsPageComp, 'header actions and full-page settings slots must be registered');

  await act(async () => {
    root.render(h('div', { id: 'workspace-shell' },
      h('textarea', { id: 'in-tree-composer' }),
      h('header', { id: 'conv-actions-host' }, h(ConvActionsComp, { sessionId: 'sess-whale-home' })),
      h('section', { id: 'settings-page-host' }, h(SettingsPageComp, {})),
    ));
  });
  await flush();

  // Clicking conversation header settings button routes directly to full-page BotSettingsView (host="page").
  const openSettingsBtn = doc.querySelector('#conv-actions-host [data-dsh-bots-conv-action="settings"]');
  assert.ok(openSettingsBtn, 'conversation header settings button must render');
  await click(openSettingsBtn);
  assert.ok(host.selectedPanels.includes('dsh-bots:settings'), 'settings button must select main dsh-bots:settings panel');

  const settingsRoot = doc.querySelector('[data-dsh-bots-settings-host="page"]');
  assert.ok(settingsRoot, 'BotSettingsView host="page" must render');
  assert.equal(settingsRoot.getAttribute('tabindex'), '-1', 'settings root must be programmatically focusable');

  // 1. External chat composer pastes (both outside React root and sibling inside React tree) must NOT be intercepted.
  const externalComposer = doc.querySelector('#chat-composer');
  const extEvent = await dispatchPaste(externalComposer, { kind: 'image' });
  assert.equal(extEvent.defaultPrevented, false, 'external chat composer paste must not be prevented');
  assert.equal(uploadCalls().length, 0, 'external chat composer paste must not upload bot avatar');

  const siblingComposer = doc.querySelector('#in-tree-composer');
  const sibEvent = await dispatchPaste(siblingComposer, { kind: 'image' });
  assert.equal(sibEvent.defaultPrevented, false, 'sibling chat composer paste must not be prevented');
  assert.equal(uploadCalls().length, 0, 'sibling chat composer paste must not upload bot avatar');

  // 2. Inline rename <input> inside BotSettingsView must NOT trigger avatar upload.
  const renameBtn = settingsRoot.querySelector('.dsh-bots-settings-hero .dsh-bots-pbtn-icon');
  assert.ok(renameBtn, 'inline rename trigger button must render');
  await click(renameBtn);
  const renameInput = settingsRoot.querySelector('.dsh-bots-settings-hero input.dsh-bots-pinput');
  assert.ok(renameInput, 'inline rename input must render');

  const inputPaste = await dispatchPaste(renameInput, { kind: 'image' });
  assert.equal(inputPaste.defaultPrevented, false, 'inline rename input paste must not be prevented');
  assert.equal(uploadCalls().length, 0, 'inline rename input paste must not upload bot avatar');

  // Exit rename mode cleanly via Escape.
  await act(async () => {
    renameInput.dispatchEvent(new doc.defaultView.KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
  });
  await flush();

  // 3. Contenteditable descendants (both element and nested text node) must NOT trigger avatar upload.
  const editableHost = doc.createElement('div');
  editableHost.setAttribute('contenteditable', 'true');
  const editablePara = doc.createElement('p');
  const editableText = doc.createTextNode('draft');
  editablePara.appendChild(editableText);
  editableHost.appendChild(editablePara);
  settingsRoot.appendChild(editableHost);

  const ceElPaste = await dispatchPaste(editablePara, { kind: 'image' });
  assert.equal(ceElPaste.defaultPrevented, false, 'contenteditable element paste must not be prevented');
  const ceTextPaste = await dispatchPaste(editableText, { kind: 'image' });
  assert.equal(ceTextPaste.defaultPrevented, false, 'text node inside contenteditable must not be prevented');
  assert.equal(uploadCalls().length, 0, 'contenteditable pastes must not upload bot avatar');
  editableHost.remove();

  // 4. Drill-down subpage must NOT trigger avatar upload even on non-editable targets.
  const agentRow = settingsRoot.querySelector('[data-settings-subpage-row="agent"]');
  assert.ok(agentRow, 'agent subpage trigger row must render');
  await click(agentRow);

  const subpagePaste = await dispatchPaste(settingsRoot, { kind: 'image' });
  assert.equal(subpagePaste.defaultPrevented, false, 'paste while on a drill-down subpage must not be prevented');
  assert.equal(uploadCalls().length, 0, 'paste while on a drill-down subpage must not upload bot avatar');

  // Return to root profile view via breadcrumb.
  const settingsCrumb = [...settingsRoot.querySelectorAll('.dsh-bots-settings-crumb-link')][1];
  assert.ok(settingsCrumb, 'Settings breadcrumb button must render');
  await click(settingsCrumb);
  assert.ok(settingsRoot.querySelector('.dsh-bots-panel-avatar-trigger'), 'root profile view must be restored');

  // 5. Plain text paste on root profile view must NOT preventDefault or upload.
  const textPaste = await dispatchPaste(settingsRoot, { kind: 'text' });
  assert.equal(textPaste.defaultPrevented, false, 'plain text paste on root profile view must not be prevented');
  assert.equal(uploadCalls().length, 0, 'plain text paste must not upload bot avatar');

  // 6. Image paste on root profile view (avatar trigger button, inner SVG child, and text node) uploads and shows undo bar.
  const avatarTrigger = settingsRoot.querySelector('.dsh-bots-panel-avatar-trigger');
  assert.ok(avatarTrigger, 'avatar trigger must render');
  const rootPaste = await dispatchPaste(avatarTrigger, { kind: 'image' });
  assert.equal(rootPaste.defaultPrevented, true, 'root avatar trigger image paste must call preventDefault()');
  assert.equal(uploadCalls().length, 1, 'root avatar trigger image paste must trigger bots.avatar.upload once');
  assert.ok(settingsRoot.querySelector('.dsh-bots-undo-bar'), 'undo bar must appear after avatar paste');

  const innerSvg = avatarTrigger.querySelector('svg') ?? avatarTrigger;
  const svgPaste = await dispatchPaste(innerSvg, { kind: 'image' });
  assert.equal(svgPaste.defaultPrevented, true, 'inner SVG image paste must call preventDefault()');
  assert.equal(uploadCalls().length, 2, 'inner SVG image paste must trigger bots.avatar.upload');

  const nameSpan = [...settingsRoot.querySelectorAll('.dsh-bots-settings-hero span')]
    .find((el) => el.firstChild && el.firstChild.nodeType === 3 && el.textContent === '鲸鱼娘');
  const heroTextNode = nameSpan?.firstChild;
  assert.ok(heroTextNode && heroTextNode.nodeType === 3, 'hero card must contain a text node');
  const heroTextPaste = await dispatchPaste(heroTextNode, { kind: 'image' });
  assert.equal(heroTextPaste.defaultPrevented, true, 'text node inside root hero card must allow image paste');
  assert.equal(uploadCalls().length, 3, 'text node inside root hero card must trigger bots.avatar.upload');

  // 7. AvatarPickerPopover portal paste must upload strictly once (no duplicate from BotSettingsView).
  await click(avatarTrigger);
  const pickerEl = doc.querySelector('[data-dsh-bots-popover="avatar-picker"] .dsh-bots-picker');
  assert.ok(pickerEl, 'AvatarPickerPopover must open in document.body portal');

  const uploadsBeforePicker = uploadCalls().length;
  const pickerPaste = await dispatchPaste(pickerEl, { kind: 'image' });
  assert.equal(pickerPaste.defaultPrevented, true, 'AvatarPickerPopover image paste must call preventDefault()');
  assert.equal(
    uploadCalls().length,
    uploadsBeforePicker + 1,
    'AvatarPickerPopover image paste must trigger bots.avatar.upload strictly once (no duplicate)',
  );
});

domTest('BotSettingsView (host="page") scopes image paste to root profile view and ignores external pastes', async (t) => {
  const { doc, root, act, h, flush, dispatchPaste, uploadCalls, slotComp } = createDomHarness(t);
  const SettingsPageComp = slotComp((d) => d.name === 'main' && d.key === 'dsh-bots:settings');
  assert.ok(SettingsPageComp, 'BotSettingsPageSeat slot must be registered');

  await act(async () => {
    root.render(h(SettingsPageComp, {}));
  });
  await flush();

  const pageRoot = doc.querySelector('[data-dsh-bots-settings-host="page"]');
  assert.ok(pageRoot, 'BotSettingsView host="page" must render');
  assert.equal(pageRoot.getAttribute('tabindex'), '-1', 'page settings root must be programmatically focusable');

  // External paste outside the page container must not be intercepted.
  const externalComposer = doc.querySelector('#chat-composer');
  const extEvent = await dispatchPaste(externalComposer, { kind: 'image' });
  assert.equal(extEvent.defaultPrevented, false, 'external paste must not be prevented in host="page"');
  assert.equal(uploadCalls().length, 0);

  // Image paste inside the page root must upload once and display undo bar.
  const pagePaste = await dispatchPaste(pageRoot, { kind: 'image' });
  assert.equal(pagePaste.defaultPrevented, true, 'host="page" root image paste must call preventDefault()');
  assert.equal(uploadCalls().length, 1, 'host="page" root image paste must trigger bots.avatar.upload once');
  assert.ok(pageRoot.querySelector('.dsh-bots-undo-bar'), 'undo bar must appear in host="page"');
});
