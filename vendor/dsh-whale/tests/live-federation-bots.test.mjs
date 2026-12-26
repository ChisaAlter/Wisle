// End-to-end UI & component regression tests for Phase 2 Online Bot Live Federation:
// - Restrained source badges (`云端` vs `云端 · <设备名>` + 4-char duplicate hostname disambiguation)
// - Missing `host={bot}` surfaces: BotPanelHeader, BotHoverCard, GlobalBotsSettings
// - Host-prefixed `bot.homePath` in BotFilesTab & BotPanelHeader for non-local bots
// - `botChatFoldKey` using real hostScope in BotSidebarCard (and BotSubChatList)
// - BotSidebarCard context menu: source device info (no switch/delete) for `device-shared`,
//   and 「设为仅本地」 / 「恢复云端共享」 calling `window.shell.cloud.cloudShareSetExclusion` for local bots
// - `openSessionViaHost` peer execution target metadata (no hardcoded `sandbox` for `device-shared`)
// - Non-destructive offline active bot banner in BotRightPanel & BotConversationFrame + auto-restore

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

const require = createRequire(path.join(REPO_ROOT, 'package.json'));
const esbuild = require('esbuild');
const { gateTests, harnessDependencies } = require(path.join(REPO_ROOT, 'scripts', 'lib', 'test-prerequisites.cjs'));

const HARNESS_DEPS = harnessDependencies();
const domTest = gateTests(nodeTest, HARNESS_DEPS);

const vendorRequire = createRequire(path.join(REPO_ROOT, 'vendor', 'deepseek-harness', 'package.json'));
const clientRequire = createRequire(path.join(REPO_ROOT, 'vendor', 'dsh-im', 'package.json'));
const { JSDOM } = HARNESS_DEPS.ok ? vendorRequire('jsdom') : {};

const PEER_A_MCH = 'mch_aaaaaaaaaaaaaaaaaaaaaaaaaaaa1234';
const PEER_B_MCH = 'mch_bbbbbbbbbbbbbbbbbbbbbbbbbbbb9a8b';

async function loadTsModule(entryRelPath, externals = {}) {
  const entry = path.join(REPO_ROOT, entryRelPath);
  const built = await esbuild.build({
    entryPoints: [entry],
    bundle: true,
    format: 'cjs',
    platform: 'browser',
    target: ['chrome120', 'es2022'],
    jsx: 'automatic',
    external: Object.keys(externals),
    write: false,
  });
  const mod = { exports: {} };
  const fn = vm.runInNewContext(
    `(function(require, module, exports) { ${built.outputFiles[0].text} })`,
    {
      console,
      setTimeout,
      clearTimeout,
      URL,
      URLSearchParams,
    },
    { filename: entry },
  );
  fn((id) => {
    if (id in externals) return externals[id];
    throw new Error(`Unexpected require: ${id}`);
  }, mod, mod.exports);
  return mod.exports;
}

nodeTest('bot-host-display resolves restrained cloud badges, 4-char duplicate hostname suffix, host-prefixed homePath, and hostScope', async () => {
  const display = await loadTsModule('vendor/dsh-whale/src/client/components/bot-host-display.ts');
  const routing = await loadTsModule('vendor/dsh-whale/src/client/store/peer-routing.ts');

  const localBot = { id: 'b-local', name: '本地鱼', activeHostKind: 'local', homePath: '/Users/me/.dsh/bots/local' };
  const sandboxBot = { id: 'b-cloud', name: '沙箱鱼', activeHostKind: 'cloud-sandbox', spaceId: 'spc_hub', homePath: '/home/sandbox/.dsh/bots/cloud' };
  const peerA = {
    id: `peer~${PEER_A_MCH}~b1`,
    name: '甲鱼',
    activeHostKind: 'device-shared',
    shareSource: 'live-peer',
    spaceId: 'spc_hub',
    originMachineId: PEER_A_MCH,
    originHostName: 'MacBook Pro',
    originPlatform: 'darwin',
    homePath: '/Users/alice/.dsh/bots/b1',
  };
  const peerB = {
    id: `peer~${PEER_B_MCH}~b2`,
    name: '乙鱼',
    activeHostKind: 'device-shared',
    shareSource: 'live-peer',
    spaceId: 'spc_hub',
    originMachineId: PEER_B_MCH,
    originHostName: 'MacBook Pro',
    originPlatform: 'darwin',
    homePath: '/Users/bob/.dsh/bots/b2',
  };

  // Local bot has no source badge and unprefixed homePath
  assert.equal(display.resolveBotSourceBadge(localBot, [localBot], [], 'zh-CN'), null);
  assert.equal(display.formatBotHomePathDisplay(localBot, localBot.homePath, [localBot], [], 'zh-CN'), '/Users/me/.dsh/bots/local');
  assert.equal(routing.botHostScopeOf(localBot), 'local');

  // Cloud-runtime bot renders `云端` (tooltip `云端运行`) and prefixed path
  const sandboxBadge = display.resolveBotSourceBadge(sandboxBot, [sandboxBot], [], 'zh-CN');
  assert.equal(sandboxBadge?.label, '云端');
  assert.equal(sandboxBadge?.tooltip, '云端运行');
  assert.equal(display.formatBotHomePathDisplay(sandboxBot, sandboxBot.homePath, [sandboxBot], [], 'zh-CN'), '云端运行: /home/sandbox/.dsh/bots/cloud');
  assert.equal(routing.botHostScopeOf(sandboxBot), 'cloud-sandbox:spc_hub');

  // Single unique peer hostname renders `云端 · MacBook Pro` (no suffix needed)
  const uniqueBadge = display.resolveBotSourceBadge(peerA, [localBot, peerA], [], 'zh-CN');
  assert.equal(uniqueBadge?.label, '云端 · MacBook Pro');
  assert.match(uniqueBadge?.tooltip || '', /macOS/);

  // Two distinct devices with identical hostname disambiguate with 4-char suffix
  const dupBadgeA = display.resolveBotSourceBadge(peerA, [peerA, peerB], [], 'zh-CN');
  const dupBadgeB = display.resolveBotSourceBadge(peerB, [peerA, peerB], [], 'zh-CN');
  assert.equal(dupBadgeA?.label, '云端 · MacBook Pro · 1234');
  assert.equal(dupBadgeB?.label, '云端 · MacBook Pro · 9a8b');
  assert.equal(
    display.formatBotHomePathDisplay(peerA, peerA.homePath, [peerA, peerB], [], 'zh-CN'),
    'MacBook Pro · 1234: /Users/alice/.dsh/bots/b1',
  );
  assert.equal(routing.botHostScopeOf(peerA), `device-shared:spc_hub:${PEER_A_MCH}`);
  assert.notEqual(routing.botHostScopeOf(peerA), routing.botHostScopeOf(peerB));
});

domTest('compiled client bundle renders host badges on all 3 missing surfaces, peer context menu, local-only exclusion, host-prefixed paths, peer openSession target & offline banner', async () => {
  const React = clientRequire('react');
  const ReactJsxRuntime = clientRequire('react/jsx-runtime');
  const ReactDOM = clientRequire('react-dom');
  const { createRoot } = clientRequire('react-dom/client');
  const { act, createElement: h } = React;

  const dom = new JSDOM('<!doctype html><html lang="zh-CN"><body><div id="root"></div></body></html>', {
    url: 'http://127.0.0.1:41234/',
    pretendToBeVisual: true,
  });

  const { window } = dom;
  const { document } = window;
  const addedSessions = [];
  const exclusionCalls = [];
  const copiedTexts = [];
  let cloudStateListener = null;
  let currentCloudState = {
    signedIn: true,
    serverOrigin: 'https://cloud.example',
    user: { id: 'u1' },
    proxyBaseUrl: 'http://127.0.0.1:41999/cloud-proxy/tok',
    accountHubSpaceId: 'spc_hub',
    activeSpaceId: 'spc_hub',
    selfMachineId: 'mch_00000000000000000000000000000000',
    cloudShare: {
      enabled: true,
      machineId: 'mch_00000000000000000000000000000000',
      excludedBotIds: [],
    },
    spaces: [{ id: 'spc_hub', kind: 'personal', ownerUserId: 'u1' }],
    devices: [
      { machineId: PEER_A_MCH, name: 'Studio Mac', platform: 'darwin', online: true, cloudShareEnabled: true },
      { machineId: PEER_B_MCH, name: 'Studio Mac', platform: 'darwin', online: true, cloudShareEnabled: true },
    ],
    deviceState: { state: 'active', canConnect: true },
  };

  let hubPeerOnline = true;
  const localBot = {
    id: 'bot-local-1',
    name: '本机小鲸',
    avatar: 'mascot:W1',
    homePath: '/Users/me/.dsh/bots/local-1',
    chatSessionId: 'ses-local-1',
    homeSessionId: 'ses-local-1',
  };
  const sandboxBot = {
    id: 'bot-sandbox-1',
    name: '云端沙箱鱼',
    avatar: 'mascot:W2',
    activeHostKind: 'cloud-sandbox',
    spaceId: 'spc_hub',
    homePath: '/workspace/.dsh/bots/sandbox-1',
    chatSessionId: 'ses-sbx-1',
    homeSessionId: 'ses-sbx-1',
  };
  const peerBotA = {
    id: `peer~${PEER_A_MCH}~bot-a`,
    name: '共享鱼甲',
    avatar: 'mascot:W3',
    activeHostKind: 'device-shared',
    shareSource: 'live-peer',
    spaceId: 'spc_hub',
    originMachineId: PEER_A_MCH,
    originDeviceId: 'dev_a',
    originHostName: 'Studio Mac',
    originPlatform: 'darwin',
    homePath: '/Users/alice/.dsh/bots/bot-a',
    chatSessionId: `peer~${PEER_A_MCH}~ses-a`,
    homeSessionId: `peer~${PEER_A_MCH}~ses-a`,
  };
  const peerBotB = {
    id: `peer~${PEER_B_MCH}~bot-b`,
    name: '共享鱼乙',
    avatar: 'mascot:W4',
    activeHostKind: 'device-shared',
    shareSource: 'live-peer',
    spaceId: 'spc_hub',
    originMachineId: PEER_B_MCH,
    originDeviceId: 'dev_b',
    originHostName: 'Studio Mac',
    originPlatform: 'darwin',
    homePath: '/Users/bob/.dsh/bots/bot-b',
    chatSessionId: `peer~${PEER_B_MCH}~ses-b`,
    homeSessionId: `peer~${PEER_B_MCH}~ses-b`,
  };

  class FakeEventSource {
    constructor(url) { this.url = url; this.closed = false; }
    addEventListener() {}
    removeEventListener() {}
    close() { this.closed = true; }
  }

  const fakeFetch = async (url, init = {}) => {
    const body = typeof init.body === 'string' ? JSON.parse(init.body) : {};
    const urlStr = String(url);
    if (body.method === 'bots.list') {
      if (urlStr.includes('/spaces/spc_hub/')) {
        return {
          ok: true,
          status: 200,
          statusText: 'OK',
          headers: new Headers(),
          json: async () => ({
            ok: true,
            result: {
              bots: hubPeerOnline ? [sandboxBot, peerBotA, peerBotB] : [sandboxBot, peerBotB],
              chatsByBot: hubPeerOnline
                ? {
                  [peerBotA.id]: {
                    botId: peerBotA.id,
                    chats: [
                      { chatId: `peer~${PEER_A_MCH}~ses-a`, sessionId: `peer~${PEER_A_MCH}~ses-a`, origin: 'home', title: 'Home Chat' },
                      {
                        chatId: `peer~${PEER_A_MCH}~side-1`,
                        sessionId: `peer~${PEER_A_MCH}~side-1`,
                        origin: 'side',
                        title: 'Peer Side Chat',
                        running: [{ id: 'w1', sessionId: `peer~${PEER_A_MCH}~wrk-1`, state: 'running', title: 'Worker 1' }],
                      },
                    ],
                  },
                }
                : {},
              groups: [],
              needsYou: {},
            },
          }),
        };
      }
      return {
        ok: true,
        status: 200,
        statusText: 'OK',
        headers: new Headers(),
        json: async () => ({
          ok: true,
          result: {
            botsEnabled: true,
            bots: [localBot],
            chatsByBot: {},
            groups: [],
            needsYou: {},
          },
        }),
      };
    }
    if (body.method === 'bots.chat.open') {
      return {
        ok: true,
        status: 200,
        statusText: 'OK',
        headers: new Headers(),
        json: async () => ({ ok: true, result: { sessionId: body.params?.botId === peerBotA.id ? peerBotA.chatSessionId : 'ses-local-1' } }),
      };
    }
    if (body.method === 'bots.files.list') {
      return {
        ok: true,
        status: 200,
        statusText: 'OK',
        headers: new Headers(),
        json: async () => ({ ok: true, result: { entries: [{ name: 'SOUL.md', path: 'SOUL.md', kind: 'file', size: 12 }] } }),
      };
    }
    if (body.method === 'bots.files.read') {
      return {
        ok: true,
        status: 200,
        statusText: 'OK',
        headers: new Headers(),
        json: async () => ({ ok: true, result: { content: '# Soul' } }),
      };
    }
    if (body.method === 'bots.activity' || body.method === 'bots.automations.list') {
      return {
        ok: true,
        status: 200,
        statusText: 'OK',
        headers: new Headers(),
        json: async () => ({ ok: true, result: { items: [], recent: [], automations: [] } }),
      };
    }
    return {
      ok: true,
      status: 200,
      statusText: 'OK',
      headers: new Headers(),
      json: async () => ({ ok: true, result: { ok: true } }),
    };
  };

  window.fetch = fakeFetch;
  window.EventSource = FakeEventSource;
  window.ResizeObserver = class { observe() {} disconnect() {} };
  window.IntersectionObserver = class { observe() {} disconnect() {} };
  window.matchMedia = () => ({ matches: false, addEventListener() {}, removeEventListener() {} });
  window.navigator.clipboard = { writeText: async (text) => { copiedTexts.push(text); } };
  window.shell = {
    hostname: 'Local-PC',
    cloud: {
      getState: async () => currentCloudState,
      onStateChanged: (fn) => { cloudStateListener = fn; return () => { cloudStateListener = null; }; },
      startCloudSwitch: async () => ({ ok: true, state: 'COMMITTED' }),
      cloudShareSetExclusion: async (payload) => {
        exclusionCalls.push(payload);
        const nextIds = payload.excluded ? [payload.botId] : [];
        currentCloudState = {
          ...currentCloudState,
          cloudShare: { ...currentCloudState.cloudShare, excludedBotIds: nextIds },
        };
        return { ok: true, cloudShare: currentCloudState.cloudShare };
      },
    },
  };

  const prevGlobals = {};
  const injectGlobals = {
    window,
    document,
    navigator: window.navigator,
    HTMLElement: window.HTMLElement,
    HTMLInputElement: window.HTMLInputElement,
    Element: window.Element,
    Node: window.Node,
    Event: window.Event,
    MouseEvent: window.MouseEvent,
    CustomEvent: window.CustomEvent,
    EventSource: FakeEventSource,
    ResizeObserver: window.ResizeObserver,
    IntersectionObserver: window.IntersectionObserver,
    fetch: fakeFetch,
    IS_REACT_ACT_ENVIRONMENT: true,
  };
  for (const [k, v] of Object.entries(injectGlobals)) {
    prevGlobals[k] = Object.getOwnPropertyDescriptor(globalThis, k);
    Object.defineProperty(globalThis, k, { configurable: true, writable: true, value: v });
  }

  let root = null;
  const cleanups = [];
  try {
    // Load compiled client.js via window.__ModuleLoader__.load
    let loadedExports = null;
    window.__ModuleLoader__ = {
      load: ({ factory }) => {
        loadedExports = factory((id) => {
          if (id === 'react') return React;
          if (id === 'react/jsx-runtime') return ReactJsxRuntime;
          if (id === 'react-dom') return ReactDOM;
          if (id === 'react-dom/client') return { createRoot };
          if (id === '@deepseek-ai/dsh-client-ui-primitives') return {};
          return {};
        });
      },
    };
    const bundleSource = fs.readFileSync(CLIENT_FILE, 'utf8');
    vm.runInThisContext(bundleSource, { filename: CLIENT_FILE });
    assert.ok(loadedExports, 'dsh-whale client bundle must export plugin');

    const registrations = [];
    let mainSessionId = null;
    const sessionListeners = new Set();
    const sessionsById = {};
    let peerBotASessionSnap = { openState: 'open', removed: false, openError: null };
    let peerBotAResyncCount = 0;
    const peerBotASessionFace = {
      getSnapshot: () => peerBotASessionSnap,
      resync: () => {
        peerBotAResyncCount += 1;
        peerBotASessionSnap = { openState: 'open', removed: false, openError: null };
      },
    };
    const sessions = {
      list: {
        getSnapshot: () => ({ byId: sessionsById }),
        subscribe: (fn) => { sessionListeners.add(fn); return () => sessionListeners.delete(fn); },
      },
      mainSessionId: {
        getSnapshot: () => mainSessionId,
        subscribe: (fn) => { sessionListeners.add(fn); return () => sessionListeners.delete(fn); },
      },
      binding: (sid) => (sid === `cloud:spc_hub:${peerBotA.chatSessionId}`
        ? { session: peerBotASessionFace }
        : undefined),
      handleSessionAdded: (meta) => {
        addedSessions.push(meta);
        sessionsById[meta.sessionId] = meta;
        if (meta.sessionId === `cloud:spc_hub:${peerBotA.chatSessionId}`
          && (peerBotASessionSnap.openState === 'error' || peerBotASessionSnap.removed)) {
          peerBotASessionFace.resync();
        }
      },
      open: (sid) => {
        mainSessionId = sid;
        for (const fn of sessionListeners) fn();
      },
    };
    const services = {
      sessions,
      uiWorkspace: {
        openSession: async (sid) => {
          mainSessionId = sid;
          for (const fn of sessionListeners) fn();
        },
      },
      sidebarRight: { openTab: () => {}, openTabIn: () => true },
      sidebarRightTabs: { register: () => () => {} },
    };

    const ctx = {
      locale: {
        register: () => () => {},
        getLocale: () => ({ active: 'zh-CN' }),
        subscribe: () => () => {},
      },
      ...services,
      layout: {
        panelInfo: { getSnapshot: () => ({ activePanelId: null }), subscribe: () => () => {} },
        chrome: { getSnapshot: () => ({ rightbarShown: true }), subscribe: () => () => {} },
        selectPanel: () => {},
        openRightbar: () => {},
      },
      settingsNavigation: { open: () => {}, close: () => {} },
      slots: {
        spec: () => ({}),
        inject: (_name, fn) => fn(),
        register: (decl, component) => {
          registrations.push({ decl, component });
          return () => {};
        },
        subscribe: () => () => {},
      },
      get: (key) => services[key],
      inject: (_deps, cb) => {
        cb(ctx);
        return () => {};
      },
      effect: (fn) => {
        const dispose = fn();
        if (typeof dispose === 'function') cleanups.push(dispose);
      },
    };

    loadedExports.apply(ctx);
    await act(async () => {
      await new Promise((r) => setTimeout(r, 30));
    });

    const slotComp = (predicate) => registrations.find((r) => predicate(r.decl))?.component;
    const SidebarComp = slotComp((d) => d?.name === 'sidebar.sections.before');
    const RightPanelComp = slotComp((d) => d?.name === 'sidebar.right.pane.tab');
    const SettingsComp = slotComp((d) => d?.name === 'settings.pet.item');
    const FrameComp = slotComp((d) => d?.name === 'conversation.hero.frame');
    const OverlayComp = slotComp((d) => d?.name === 'shell.overlay' && d?.id === 'dsh-bots.modals');

    assert.equal(RightPanelComp, undefined, 'fixed sidebar.right.pane.tab must not be registered for Bots');
    assert.ok(SidebarComp && SettingsComp && FrameComp, 'core slots must mount');

    const container = document.getElementById('root');
    root = createRoot(container);

    await act(async () => {
      root.render(
        h('div', null,
          h('section', { id: 'sidebar-host' }, h(SidebarComp, { wide: true })),
          h('section', { id: 'settings-host' }, h(SettingsComp)),
          h('section', { id: 'frame-host' }, h(FrameComp, null, h('div', { id: 'chat-body' }, 'chat'))),
          OverlayComp ? h('section', { id: 'overlay-host' }, h(OverlayComp)) : null,
        ),
      );
      await new Promise((r) => setTimeout(r, 40));
    });

    // 1. Source badges on sidebar cards: inline pill removed on narrow sidebar cards; avatar host mark aria-label carries full disambiguated label
    const sidebarHost = document.getElementById('sidebar-host');
    assert.equal(sidebarHost.querySelectorAll('.dsh-bots-source-badge').length, 0);
    const sidebarAvatarLabels = [...sidebarHost.querySelectorAll('.dsh-bots-avatar-host')].map((el) => el.getAttribute('aria-label') || '');
    assert.ok(sidebarAvatarLabels.some((label) => label.includes('云端')), `expected sandbox aria-label 云端, got ${JSON.stringify(sidebarAvatarLabels)}`);
    assert.ok(sidebarAvatarLabels.some((label) => label.includes('云端 · Studio Mac · 1234')), `expected disambiguated peer A aria-label, got ${JSON.stringify(sidebarAvatarLabels)}`);
    assert.ok(sidebarAvatarLabels.some((label) => label.includes('云端 · Studio Mac · 9a8b')), `expected disambiguated peer B aria-label, got ${JSON.stringify(sidebarAvatarLabels)}`);

    // 2. GlobalBotsSettings renders `host={bot}` avatar badge + source badge
    const settingsHost = document.getElementById('settings-host');
    const settingsHostMarks = settingsHost.querySelectorAll('.dsh-bots-avatar-host');
    assert.ok(settingsHostMarks.length >= 4, 'GlobalBotsSettings must pass host={bot} to BotAvatar');
    const settingsBadges = [...settingsHost.querySelectorAll('.dsh-bots-source-badge')].map((el) => el.textContent);
    assert.ok(settingsBadges.includes('云端 · Studio Mac · 1234'));

    // 3. Click peer bot A -> openSessionViaHost passes live-peer/device-shared target (NOT hardcoded sandbox!)
    const peerCardBtn = [...sidebarHost.querySelectorAll('.dsh-bots-card button')].find((b) => b.textContent?.includes('共享鱼甲'));
    assert.ok(peerCardBtn, 'peer bot A card button must render');
    await act(async () => {
      peerCardBtn.click();
      await new Promise((r) => setTimeout(r, 30));
    });
    const peerAdded = addedSessions.find((s) => s.botId === peerBotA.id);
    assert.ok(peerAdded, 'opening peer bot must register session metadata');
    assert.equal(peerAdded.targetMode, 'live-peer', 'device-shared bot must NOT hardcode targetMode=sandbox');
    assert.equal(peerAdded.executionTarget?.kind, 'device-shared', 'device-shared bot must pass executionTarget.kind=device-shared');
    assert.equal(peerAdded.originMachineId, PEER_A_MCH);
    assert.equal(peerAdded.originHostName, 'Studio Mac');
    assert.equal(peerAdded.presentation?.rightbar, 'none', 'opened bot sessions must suppress fixed rightbar');

    // 3b. Click cloud-sandbox bot -> still passes targetMode='sandbox' & executionTarget.kind='sandbox'
    const sandboxCardBtn = [...sidebarHost.querySelectorAll('.dsh-bots-card button')].find((b) => b.textContent?.includes('云端沙箱鱼'));
    assert.ok(sandboxCardBtn, 'sandbox bot card button must render');
    await act(async () => {
      sandboxCardBtn.click();
      await new Promise((r) => setTimeout(r, 20));
    });
    const sandboxAdded = addedSessions.find((s) => s.botId === sandboxBot.id);
    assert.ok(sandboxAdded, 'opening sandbox bot must register session metadata');
    assert.equal(sandboxAdded.targetMode, 'sandbox');
    assert.equal(sandboxAdded.executionTarget?.kind, 'sandbox');

    // Switch back to peer bot A and verify botChatFoldKey uses real hostScope (NOT hardcoded 'local')
    await act(async () => {
      peerCardBtn.click();
      await new Promise((r) => setTimeout(r, 20));
    });
    const foldToggleBtn = sidebarHost.querySelector('.dsh-bots-subrow [aria-label="收起后台任务"], .dsh-bots-subrow [aria-label="展开后台任务"]');
    assert.ok(foldToggleBtn, 'peer sub-chat worker fold toggle must render');
    await act(async () => {
      foldToggleBtn.click();
      await new Promise((r) => setTimeout(r, 15));
    });
    const storedFolds = JSON.parse(window.localStorage.getItem('dsh-bots.chatFolds') || '{}');
    const foldKeys = Object.keys(storedFolds);
    assert.ok(foldKeys.length > 0, 'toggling peer sub-chat fold must persist fold key');
    assert.ok(
      foldKeys.some((k) => k.startsWith(`device-shared:spc_hub:${PEER_A_MCH}\u0000${peerBotA.id}\u0000`)),
      `expected hostScope-prefixed fold key, got ${JSON.stringify(foldKeys)}`,
    );
    assert.equal(
      foldKeys.some((k) => k.startsWith(`local\u0000${peerBotA.id}\u0000`)),
      false,
      'peer bot fold key must NOT hardcode local hostScope',
    );

    // 4. BotHoverCard renders host={bot} avatar mark + source badge on hover
    const peerCardEl = [...sidebarHost.querySelectorAll('.dsh-bots-card')].find((el) => el.textContent?.includes('共享鱼甲'));
    assert.ok(peerCardEl, 'peer card element must exist');
    await act(async () => {
      peerCardEl.dispatchEvent(new window.MouseEvent('mouseover', { bubbles: true }));
      peerCardEl.dispatchEvent(new window.MouseEvent('mouseenter', { bubbles: false }));
      await new Promise((r) => setTimeout(r, 480));
    });
    const hoverCard = document.querySelector('.dsh-bots-hovercard');
    assert.ok(hoverCard, 'BotHoverCard must open on hover');
    assert.ok(hoverCard.querySelector('.dsh-bots-avatar-host'), 'BotHoverCard must pass host={bot} to BotAvatar');
    assert.equal(hoverCard.querySelector('.dsh-bots-source-badge')?.textContent, '云端 · Studio Mac · 1234');
    await act(async () => {
      peerCardEl.dispatchEvent(new window.MouseEvent('mouseout', { bubbles: true }));
      peerCardEl.dispatchEvent(new window.MouseEvent('mouseleave', { bubbles: false }));
      await new Promise((r) => setTimeout(r, 160));
    });

    // 5. Context menu on peer bot A: shows source device info, hides switch-host & delete
    const peerMoreBtn = [...sidebarHost.querySelectorAll('.dsh-bots-card')].find((el) => el.textContent?.includes('共享鱼甲'))
      ?.querySelector('.dsh-bots-card-more-btn');
    assert.ok(peerMoreBtn, 'peer bot more button must render');
    await act(async () => {
      peerMoreBtn.click();
      await new Promise((r) => setTimeout(r, 20));
    });
    const peerSourceInfo = document.querySelector('[data-bot-source-info="true"]');
    assert.ok(peerSourceInfo, 'peer bot context menu must show source device info');
    assert.match(peerSourceInfo.textContent || '', /Studio Mac · 1234/);
    assert.equal(document.querySelector('[data-bot-action="switch-host"]'), null, 'peer bot menu must NOT show local host switch');
    assert.equal(document.querySelector('[role="menu"] [data-danger="true"]'), null, 'peer bot menu must NOT show delete action');

    // Close peer menu by clicking trigger again
    await act(async () => {
      peerMoreBtn.click();
      await new Promise((r) => setTimeout(r, 10));
    });

    // 6. Context menu on local bot when cloudShareEnabled=true: shows 「设为仅本地」 -> toggles to 「恢复云端共享」
    const localMoreBtn = [...sidebarHost.querySelectorAll('.dsh-bots-card')].find((el) => el.textContent?.includes('本机小鲸'))
      ?.querySelector('.dsh-bots-card-more-btn');
    assert.ok(localMoreBtn, 'local bot more button must render');
    await act(async () => {
      localMoreBtn.click();
      await new Promise((r) => setTimeout(r, 20));
    });
    const exclBtn = document.querySelector('[data-bot-action="cloud-share-exclusion"]');
    assert.ok(exclBtn, 'local bot menu must render cloud share exclusion item when cloudShareEnabled=true');
    assert.match(exclBtn.textContent || '', /设为仅本地/);
    await act(async () => {
      exclBtn.click();
      await new Promise((r) => setTimeout(r, 20));
    });
    assert.deepEqual(exclusionCalls[0], { kind: 'bot', botId: 'bot-local-1', excluded: true });

    // Re-open local bot menu -> should now say 「恢复云端共享」
    await act(async () => {
      localMoreBtn.click();
      await new Promise((r) => setTimeout(r, 20));
    });
    const restoreBtn = document.querySelector('[data-bot-action="cloud-share-exclusion"]');
    assert.ok(restoreBtn);
    assert.match(restoreBtn.textContent || '', /恢复云端共享/);
    await act(async () => {
      restoreBtn.click();
      await new Promise((r) => setTimeout(r, 20));
    });
    assert.deepEqual(exclusionCalls[1], { kind: 'bot', botId: 'bot-local-1', excluded: false });

    // 7. Peer A goes offline -> dropped from sidebar immediately, BotConversationFrame shows restrained offline banner (no crash!), then auto-restore + resync when peer reconnects (BUG-D2)
    hubPeerOnline = false;
    peerBotASessionSnap = {
      openState: 'error',
      removed: true,
      openError: { code: 'peer/offline', message: 'Device Studio Mac is offline' },
    };
    const addedBeforeReconnect = addedSessions.length;
    await act(async () => {
      cloudStateListener?.({
        ...currentCloudState,
        devices: [
          { machineId: PEER_A_MCH, name: 'Studio Mac', platform: 'darwin', online: false, cloudShareEnabled: true },
          { machineId: PEER_B_MCH, name: 'Studio Mac', platform: 'darwin', online: true, cloudShareEnabled: true },
        ],
      });
      await new Promise((r) => setTimeout(r, 40));
    });
    assert.equal(sidebarHost.textContent?.includes('共享鱼甲'), false, 'offline peer bot must vanish from sidebar immediately');
    const frameHost = document.getElementById('frame-host');
    const frameOfflineBanner = frameHost.querySelector('[data-dsh-bots-offline-banner="true"]');
    assert.ok(frameOfflineBanner, 'BotConversationFrame must show non-destructive offline banner');
    assert.match(frameOfflineBanner.textContent || '', /已离线，重新上线后会自动恢复连接/);

    // Peer A reconnects -> sidebar shows bot again, offline banner auto-clears, AND open peer/offline Bot session resyncs!
    hubPeerOnline = true;
    await act(async () => {
      cloudStateListener?.({
        ...currentCloudState,
        devices: [
          { machineId: PEER_A_MCH, name: 'Studio Mac', platform: 'darwin', online: true, cloudShareEnabled: true },
          { machineId: PEER_B_MCH, name: 'Studio Mac', platform: 'darwin', online: true, cloudShareEnabled: true },
        ],
      });
      await new Promise((r) => setTimeout(r, 40));
    });
    assert.equal(sidebarHost.textContent?.includes('共享鱼甲'), true, 'reconnected peer bot must reappear in sidebar');
    assert.equal(frameHost.querySelector('[data-dsh-bots-offline-banner="true"]'), null, 'offline banner must auto-clear on reconnect');
    assert.equal(frameHost.querySelector('[data-dsh-bots-conv-frame]')?.getAttribute('data-dsh-bots-conv-frame'), peerBotA.id);
    assert.ok(peerBotAResyncCount >= 1, 'BUG-D2: reconnected peer bot must trigger session resync on open peer/offline Bot session');
    assert.equal(peerBotASessionSnap.openState, 'open', 'BUG-D2: Bot session must recover from error to open state');
    assert.ok(addedSessions.length > addedBeforeReconnect, 'BUG-D2: host.resyncSession must invoke sessions.handleSessionAdded');

    // 8. BUG-D1: Direct Account A -> Account B switch (proxyBaseUrl still truthy!) drops ALL Account A peer/cloud bots immediately
    hubPeerOnline = false;
    await act(async () => {
      cloudStateListener?.({
        ...currentCloudState,
        user: { id: 'u2' },
        accountHubSpaceId: 'sp-hub-b',
        activeSpaceId: 'sp-hub-b',
        spaces: [{ spaceId: 'sp-hub-b', kind: 'personal', ownerUserId: 'u2' }],
        devices: [],
      });
      await new Promise((r) => setTimeout(r, 40));
    });
    assert.equal(sidebarHost.textContent?.includes('共享鱼甲'), false, 'BUG-D1: Account A peer bot must vanish immediately on Account B switch');
    assert.equal(sidebarHost.textContent?.includes('本机小鲸'), true, 'BUG-D1: local bot remains intact across cloud account switch');
  } finally {
    if (root) {
      await act(async () => {
        root.unmount();
      });
    }
    for (const dispose of cleanups) {
      try { dispose(); } catch {}
    }
    for (const [k, desc] of Object.entries(prevGlobals)) {
      if (desc) Object.defineProperty(globalThis, k, desc);
      else delete globalThis[k];
    }
    dom.window.close();
  }
});
