'use strict';

const nodeTest = require('node:test');
const assert = require('node:assert/strict');
const EventEmitter = require('node:events');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const vm = require('node:vm');
const { createRequire } = require('node:module');
const { pathToFileURL } = require('node:url');
require('../../scripts/lib/harness-peer-hook.cjs');
const { gateTests, harnessDependencies } = require('../../scripts/lib/test-prerequisites.cjs');

const HARNESS_DEPS = harnessDependencies();
const test = gateTests(nodeTest, HARNESS_DEPS);

const CLIENT_FILE = path.join(__dirname, '../../vendor/dsh-whale/client/client.js');
const whaleIndexUrl = pathToFileURL(path.join(__dirname, '../../vendor/dsh-whale/lib/index.js')).href;
const sideQaUrl = pathToFileURL(path.join(__dirname, '../../vendor/dsh-whale/lib/side-qa.js')).href;
const sseHubUrl = pathToFileURL(path.join(__dirname, '../../vendor/dsh-whale/lib/sse-hub.js')).href;
const memoryStoreUrl = pathToFileURL(path.join(__dirname, '../../vendor/dsh-whale/lib/memory-store.js')).href;

const vendorRequire = createRequire(path.join(__dirname, '../../vendor/deepseek-harness/package.json'));
const clientRequire = createRequire(path.join(__dirname, '../../vendor/dsh-im/package.json'));
const React = clientRequire('react');
const ReactJsxRuntime = clientRequire('react/jsx-runtime');
const ReactDOM = clientRequire('react-dom');
const { JSDOM } = HARNESS_DEPS.ok ? vendorRequire('jsdom') : {};
const { act, createElement: h } = React;

function makeTempDir(t, prefix) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function createFakeHttpRes() {
  const res = new EventEmitter();
  res.statusCode = 200;
  res.headers = {};
  res.chunks = [];
  res.ended = false;
  res.headersSent = false;
  res.writeHead = (code, headers = {}) => {
    res.statusCode = code;
    res.headers = { ...res.headers, ...headers };
    res.headersSent = true;
  };
  res.setHeader = (k, v) => { res.headers[k.toLowerCase()] = v; };
  res.flushHeaders = () => { res.headersSent = true; };
  res.write = (chunk) => {
    res.chunks.push(typeof chunk === 'string' ? chunk : Buffer.from(chunk).toString('utf8'));
    return true;
  };
  res.end = (chunk) => {
    if (chunk !== undefined) res.write(chunk);
    res.ended = true;
    res.emit('finish');
  };
  res.bodyText = () => res.chunks.join('');
  return res;
}

nodeTest('/dsh-whale/events SSE enforces auth, streams authoritative snapshots & live updates, and projects needsYou', async (t) => {
  const { apply: applyWhaleHost } = await import(whaleIndexUrl);
  const { buildWorkbenchSnapshot } = await import(sseHubUrl);
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'whale-sse-host-'));
  const prevHome = process.env.DSH_HOME;
  process.env.DSH_HOME = home;
  const cleanups = [];
  t.after(async () => {
    for (const fn of cleanups.splice(0).reverse()) await fn?.();
    if (prevHome === undefined) delete process.env.DSH_HOME;
    else process.env.DSH_HOME = prevHome;
    fs.rmSync(home, { recursive: true, force: true });
  });

  const subscribers = new Set();
  const cards = [
    {
      id: 'todo-live-1',
      title: '发布前检查',
      mode: 'workspace-task',
      state: 'running',
      phase: '执行中…',
      pendingInput: [],
      sessionId: 'task-sess-1',
      deliverables: [],
      runs: [],
    },
  ];
  const todosMock = {
    available: true,
    list: () => cards,
    autoAdvanceEnabled: () => false,
    subscribe: (fn) => {
      subscribers.add(fn);
      return () => subscribers.delete(fn);
    },
  };
  const liveTaskAgent = {
    id: 'task-sess-1',
    status: 'running',
    session: { id: 'task-sess-1' },
  };
  let pendingApprovals = [{ id: 'appr-1' }];
  const services = new Map([
    ['whaleTodos', todosMock],
    ['agents', { get: (id) => (id === 'task-sess-1' ? liveTaskAgent : null) }],
    ['approval', { pending: (session) => (session?.id === 'task-sess-1' ? pendingApprovals : []) }],
    ['sessionProjections', { stateOf: () => ({ openTurnStartSeq: 3, lastTurn: 1, lastStepStartSeq: 4 }) }],
  ]);

  let requestHandler = null;
  const hostCtx = {
    get: (name) => services.get(name),
    provide: (name, value) => services.set(name, value),
    on: () => {},
    effect: (fn) => {
      const d = fn();
      if (typeof d === 'function') cleanups.push(d);
      else if (d && typeof d.then === 'function') {
        cleanups.push(async () => {
          const resolved = await d;
          if (typeof resolved === 'function') await resolved();
        });
      }
      return () => {};
    },
    logger: { warn: () => {}, info: () => {} },
    agentPresets: { register: () => () => {} },
    systemPrompt: { section: () => () => {} },
    connection: {
      admit: (req) => (req.headers.authorization === 'Bearer ok-token'
        ? { peer: { principal: { kind: 'owner' } } }
        : { rejection: 401 }),
    },
    webServer: {
      register: (route) => {
        if (route.path === '/dsh-whale') requestHandler = route.handler;
        return () => {};
      },
    },
  };

  applyWhaleHost(hostCtx, {});
  assert.ok(requestHandler, 'webServer.register must register /dsh-whale handler');

  // Direct authoritative snapshot projection sees pending approval from Host service -> waiting_approval + needsYou.
  const snap = buildWorkbenchSnapshot(hostCtx, { get: () => ({ sessionId: 'resident-1', name: '鲸鱼娘' }) });
  assert.equal(snap.cards[0].state, 'waiting_approval');
  assert.deepEqual(snap.cards[0].pendingInput, ['approval']);
  assert.equal(snap.cards[0].rootTurn.open, true);
  assert.equal(snap.needsYou.length, 1);
  assert.equal(snap.needsYou[0].cardId, 'todo-live-1');

  // Unauthenticated SSE request -> 401.
  const unauthReq = Object.assign(new EventEmitter(), { method: 'GET', url: '/dsh-whale/events', headers: {} });
  const unauthRes = createFakeHttpRes();
  await requestHandler(unauthReq, unauthRes);
  assert.equal(unauthRes.statusCode, 401);

  // Authenticated SSE request -> 200 text/event-stream + initial snapshot frame + live broadcast.
  const authReq = Object.assign(new EventEmitter(), {
    method: 'GET',
    url: '/dsh-whale/events',
    headers: { authorization: 'Bearer ok-token' },
  });
  const authRes = createFakeHttpRes();
  await requestHandler(authReq, authRes);
  assert.equal(authRes.statusCode, 200);
  assert.match(String(authRes.headers['Content-Type'] ?? authRes.headers['content-type']), /text\/event-stream/);
  assert.match(authRes.bodyText(), /event: snapshot/);
  assert.match(authRes.bodyText(), /waiting_approval/);

  // Mutate state & broadcast via whaleTodos subscriber -> new snapshot pushed live over SSE.
  pendingApprovals = [];
  cards[0] = { ...cards[0], state: 'review', phase: '待验收', summary: '全部通过' };
  for (const fn of subscribers) fn({ reason: 'card' });
  await new Promise((resolve) => setTimeout(resolve, 60));
  assert.match(authRes.bodyText(), /全部通过/);

  authReq.emit('close');
});

nodeTest('/side side-question runs zero-tool read-only llm.stream, never mutates main session log, and respects taint boundary', async (t) => {
  const { askSideQuestion } = await import(sideQaUrl);
  const store = await import(memoryStoreUrl);
  const home = makeTempDir(t, 'whale-side-qa-');
  store.storeMemoryFact(home, { text: '主人绝密笔记：代号蓝鲸', category: 'fact' });

  const streamCalls = [];
  const mainAppends = [];
  const makeSession = (events) => ({
    id: 'resident-whale',
    header: { id: 'resident-whale', agentPreset: 'whale-girl' },
    snapshotEvents: () => events,
    append: (...args) => mainAppends.push(args),
  });

  const cleanEvents = [
    { seq: 1, type: 'user/message', data: { source: { kind: 'user' }, content: [{ type: 'text', text: '我们正在做 Wave 2' }] } },
    { seq: 2, type: 'assistant/message', data: { content: [{ type: 'text', text: '好的，已经推进到 SSE 工作台。' }] } },
  ];
  const taintedEvents = [
    ...cleanEvents,
    { seq: 3, type: 'user/message', data: { source: { kind: 'user', speaker: { role: 'guest', chat: 'group' } }, content: [{ type: 'text', text: '路人消息' }] } },
  ];

  let activeSession = makeSession(cleanEvents);
  const ctx = {
    get: (name) => {
      if (name === 'agents') return { get: () => ({ id: 'resident-whale', session: activeSession }) };
      if (name === 'sessionProjections') {
        return { stateOf: () => ({ next: { provider: 'deepseek', model: 'deepseek-chat' } }) };
      }
      if (name === 'llm') {
        return {
          stream: async function* (req) {
            streamCalls.push(req);
            yield { type: 'text-delta', text: '旁路回答：' };
            yield { type: 'text-delta', text: '当前正在完成 Wave 2。' };
          },
        };
      }
      return undefined;
    },
  };
  const scope = { get: () => ({ sessionId: 'resident-whale', name: '鲸鱼娘' }) };

  // Empty question rejected cleanly.
  const empty = await askSideQuestion(ctx, scope, { question: '   ', home });
  assert.equal(empty.ok, false);
  assert.equal(empty.error, 'empty-question');

  // Clean session: zero tools, includes owner memory index, NEVER calls session.append.
  const cleanRes = await askSideQuestion(ctx, scope, { question: '现在做到哪一步了？', home });
  assert.equal(cleanRes.ok, true);
  assert.match(cleanRes.answer, /当前正在完成 Wave 2/);
  assert.equal(mainAppends.length, 0, '/side MUST NEVER append to main Session log');
  assert.equal(streamCalls.length, 1);
  assert.deepEqual(streamCalls[0].tools, [], '/side MUST invoke llm.stream with ZERO tools');
  assert.match(streamCalls[0].system, /代号蓝鲸/);

  // Tainted session: NEVER leaks owner memory into /side system prompt.
  activeSession = makeSession(taintedEvents);
  const taintedRes = await askSideQuestion(ctx, scope, { question: '总结刚才的对话', home });
  assert.equal(taintedRes.ok, true);
  assert.equal(streamCalls.length, 2);
  assert.equal(streamCalls[1].system.includes('代号蓝鲸'), false, 'tainted session MUST NOT inject owner memory into /side');
  assert.equal(mainAppends.length, 0);
});

test('Orca Bots client mounts single right-panel tab + BotsModalHost, reconciles /dsh-bots/events SSE reconnects, and renders panel tabs & modal portal', async (t) => {
  const dom = new JSDOM('<!doctype html><html><head></head><body><main></main></body></html>', {
    url: 'http://localhost:3123/',
    pretendToBeVisual: true,
  });

  const eventSources = [];
  class FakeEventSource {
    constructor(url) {
      this.url = url;
      this.readyState = 0;
      this.listeners = new Map();
      this.closed = false;
      eventSources.push(this);
    }
    addEventListener(type, fn) {
      if (!this.listeners.has(type)) this.listeners.set(type, new Set());
      this.listeners.get(type).add(fn);
    }
    removeEventListener(type, fn) { this.listeners.get(type)?.delete(fn); }
    close() { this.closed = true; this.readyState = 2; }
    emit(type, event = {}) {
      if (type === 'open') { this.readyState = 1; this.onopen?.(event); }
      if (type === 'error') { this.onerror?.(event); }
      for (const fn of this.listeners.get(type) ?? []) fn(event);
    }
  }

  const rpcCalls = [];
  const botsPayload = {
    botsEnabled: true,
    hideBotCreatedWorkspaces: true,
    petBotId: 'bot-1',
    bots: [
      {
        id: 'bot-1',
        name: '鲸鱼娘',
        purpose: '研发助理',
        avatar: 'whale',
        avatarColor: '#3b82f6',
        paused: false,
        dotState: 'working',
        homeSessionId: 'sess-bot-1',
        chatSessionId: 'sess-bot-1',
        homePath: 'C:/Users/demo/.whaleisle/bots/bot-1',
        needsYouCount: 1,
      },
    ],
    groups: [],
    chatsByBot: {
      'bot-1': {
        botId: 'bot-1',
        chats: [
          {
            chatId: 'sess-bot-1',
            sessionId: 'sess-bot-1',
            origin: 'home',
            title: 'Home Chat',
            running: [
              {
                id: 'task-run-1',
                title: '审批生产发布计划',
                state: 'running',
                startedAt: Date.now() - 10_000,
                parentSessionId: 'sess-bot-1',
              },
            ],
            finished: [
              {
                id: 'task-done-1',
                title: '整理本周周报',
                state: 'done',
                startedAt: Date.now() - 20_000,
                finishedAt: Date.now() - 1_000,
                parentSessionId: 'sess-bot-1',
              },
            ],
          },
          { chatId: 'sess-side-1', sessionId: 'sess-side-1', origin: 'side', title: '发布复盘' },
        ],
      },
    },
    needsYou: { 'bot-1': 1 },
    needsYouAt: Date.now(),
  };

  const workItems = [
    {
      uid: 'item-1',
      number: 1,
      botId: 'bot-1',
      title: '审批生产发布计划',
      status: 'needs_you',
      kind: 'ask',
      body: '是否现在合并并发布？',
      createdAt: Date.now() - 10_000,
      updatedAt: Date.now() - 5_000,
    },
    {
      uid: 'item-2',
      number: 2,
      botId: 'bot-1',
      title: '整理本周周报',
      status: 'working',
      kind: 'task',
      body: '正在汇总提交记录',
      createdAt: Date.now() - 20_000,
      updatedAt: Date.now() - 1_000,
    },
  ];

  const fakeFetch = async (url, init = {}) => {
    const rawUrl = String(url);
    if (rawUrl.endsWith('/dsh-bots/rpc')) {
      const body = init.body ? JSON.parse(String(init.body)) : {};
      rpcCalls.push(body);
      const { method } = body;
      let result = { ok: true };
      if (method === 'bots.list') result = botsPayload;
      else if (method === 'bots.items.owner.list') result = { items: workItems };
      else if (method === 'bots.automations.list') result = { automations: [] };
      else if (method === 'bots.access.list') result = { requests: [] };
      else if (method === 'bots.suggest') result = { suggestions: [] };
      else if (method === 'bots.chats.own' || method === 'bots.chats') result = { chats: botsPayload.chatsByBot['bot-1'].chats };
      else if (method === 'bots.files.list') result = { files: [{ path: 'SOUL.md', size: 120, mtimeMs: Date.now() }] };
      else if (method === 'bots.connectors') result = { connectors: [] };
      else if (method === 'bots.agentChoices') result = { models: [] };
      else if (method === 'bots.taskDeck.standing.list') {
        result = {
          items: [
            {
              id: 'standing-1',
              botId: 'bot-1',
              kind: 'schedule',
              title: '每日巡检构建状态',
              enabled: true,
              status: 'active',
              cadenceLabel: '每天 09:00',
              schedule: { kind: 'daily', at: '09:00' },
            },
          ],
        };
      } else if (method === 'bots.taskDeck.task.detail') {
        result = {
          id: body.params?.taskId || 'task-run-1',
          botId: 'bot-1',
          title: '审批生产发布计划',
          status: 'running',
          kind: 'remote-execution',
          startedAt: Date.now() - 10_000,
          todos: [],
          subagents: [],
          toolActivity: [],
        };
      }
      return { ok: true, status: 200, statusText: 'OK', json: async () => ({ ok: true, result }) };
    }
    return { ok: true, status: 200, statusText: 'OK', json: async () => ({ ok: true, result: {} }), text: async () => '<svg></svg>' };
  };

  const intervals = [];
  const origSetInterval = dom.window.setInterval.bind(dom.window);
  const origClearInterval = dom.window.clearInterval.bind(dom.window);
  const wrappedSetInterval = (fn, ms) => {
    intervals.push(ms);
    return origSetInterval(fn, ms);
  };
  dom.window.setInterval = wrappedSetInterval;

  const globalValues = {
    window: dom.window,
    document: dom.window.document,
    navigator: dom.window.navigator,
    localStorage: dom.window.localStorage,
    EventSource: FakeEventSource,
    fetch: fakeFetch,
    IS_REACT_ACT_ENVIRONMENT: true,
  };
  const savedGlobals = Object.fromEntries(Object.keys(globalValues).map((k) => [k, Object.getOwnPropertyDescriptor(globalThis, k)]));
  for (const [k, v] of Object.entries(globalValues)) {
    Object.defineProperty(globalThis, k, { configurable: true, writable: true, value: v });
  }

  let registration = null;
  dom.window.__ModuleLoader__ = { load: (entry) => { registration = entry; } };
  dom.window.EventSource = FakeEventSource;
  dom.window.fetch = fakeFetch;
  vm.runInNewContext(fs.readFileSync(CLIENT_FILE, 'utf8'), {
    window: dom.window,
    document: dom.window.document,
    localStorage: dom.window.localStorage,
    EventSource: FakeEventSource,
    fetch: fakeFetch,
    setTimeout: dom.window.setTimeout.bind(dom.window),
    clearTimeout: dom.window.clearTimeout.bind(dom.window),
    setInterval: wrappedSetInterval,
    clearInterval: origClearInterval,
    AbortController,
    URL,
    URLSearchParams,
    CustomEvent: dom.window.CustomEvent,
    console,
  }, { filename: CLIENT_FILE });

  const { createRoot } = clientRequire('react-dom/client');
  const plugin = registration.factory((name) => {
    if (name === 'react') return React;
    if (name === 'react/jsx-runtime') return ReactJsxRuntime;
    if (name === 'react-dom') return ReactDOM;
    if (name === 'react-dom/client') return { createRoot };
    return {};
  });

  const registeredSlots = new Map();
  const rightTabs = [];
  const openedSessions = [];
  const cleanups = [];
  const declared = new Set([
    'sidebar.right.pane.tab',
    'shell.overlay',
    'sidebar.sections.before',
    'conversation.session.header.utilities',
    'conversation.hero.frame',
    'conversation.input.dock',
    'tool.call.toolview',
  ]);
  const sidebarRight = { openTab: () => {}, openTabIn: () => true };
  const sidebarRightTabs = {
    register: (def) => {
      rightTabs.push(def);
      return () => {};
    },
  };
  const ctx = {
    effect: (fn) => { const d = fn(); if (typeof d === 'function') cleanups.push(d); return () => d?.(); },
    locale: {
      register: () => () => {},
      getLocale: () => ({ active: 'zh-CN' }),
      subscribe: () => () => {},
    },
    slots: {
      spec: (name) => declared.has(name),
      subscribe: () => () => {},
      inject: (_name, fn) => fn(),
      register: (opts, comp) => { registeredSlots.set(`${opts.name}:${opts.key ?? opts.id ?? ''}`, { opts, comp }); return () => {}; },
    },
    uiWorkspace: { openSession: (id) => openedSessions.push(id) },
    sessions: { list: { getSnapshot: () => ({ byId: {} }), subscribe: () => () => {} } },
    layout: { selectPanel: () => {} },
    settingsNavigation: { open: () => {}, close: () => {} },
    sidebarRight,
    sidebarRightTabs,
    get: (name) => ({ sidebarRight, sidebarRightTabs, uiWorkspace: ctx.uiWorkspace, sessions: ctx.sessions })[name],
    inject: (_deps, fn) => { fn(ctx); return () => {}; },
  };

  plugin.apply(ctx);

  // Zero fixed right-sidebar tab for Bots; Floating Right Task Deck + lightweight BotsModalHost instead.
  assert.equal(rightTabs.length, 0, 'Bots must NOT register a fixed sidebarRightTabs entry');
  assert.equal(
    registeredSlots.has('sidebar.right.pane.tab:dsh-whale:bots-panel'),
    false,
    'fixed sidebar.right.pane.tab slot must be removed for Bots',
  );
  const deckToggleSlot = registeredSlots.get('conversation.session.header.utilities:dsh-bots-task-deck');
  const frameSlot = registeredSlots.get('conversation.hero.frame:dsh-bots-frame');
  const liveStripSlot = registeredSlots.get('conversation.input.dock:dsh-bots-live-strip');
  const delegateToolSlot = registeredSlots.get('tool.call.toolview:bot_delegate');
  const modalHostSlot = registeredSlots.get('shell.overlay:dsh-bots.modals');
  const sidebarSlot = registeredSlots.get('sidebar.sections.before:dsh-bots');
  assert.ok(deckToggleSlot, 'conversation.session.header.utilities:dsh-bots-task-deck slot must be registered');
  assert.ok(frameSlot, 'conversation.hero.frame:dsh-bots-frame slot must be registered');
  assert.ok(liveStripSlot, 'conversation.input.dock:dsh-bots-live-strip slot must be registered');
  assert.ok(delegateToolSlot, 'tool.call.toolview:bot_delegate slot must be registered');
  assert.ok(modalHostSlot, 'shell.overlay:dsh-bots.modals slot must be registered');
  assert.equal(registeredSlots.has('shell.overlay:dsh-whale.workbench'), false, 'legacy Big Fish workbench overlay must be removed');

  const root = createRoot(dom.window.document.querySelector('main'));
  t.after(async () => {
    await act(async () => root.unmount());
    for (const d of cleanups.splice(0).reverse()) d?.();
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

  await act(async () => {
    root.render(h('div', null,
      h(sidebarSlot.comp, { wide: true }),
      h(deckToggleSlot.comp, { sessionId: 'sess-bot-1' }),
      h(frameSlot.comp, { sessionId: 'sess-bot-1' },
        h('div', { id: 'chat-stream' }, 'chat'),
        h(liveStripSlot.comp, { sessionId: 'sess-bot-1' }),
      ),
      h(modalHostSlot.comp, {}),
    ));
  });
  await flush();

  // Subscribes via EventSource /dsh-bots/events (NO 3000ms polling interval).
  assert.equal(intervals.includes(3000), false, '3s setInterval polling must not exist');
  assert.ok(eventSources.some((es) => es.url.includes('/dsh-bots/events')), 'must subscribe via EventSource /dsh-bots/events');

  // Open Floating Right Task Deck via header trigger button -> renders <aside data-bot-task-deck="true"> (never role="dialog").
  const deckToggle = dom.window.document.querySelector('[data-bot-task-deck-toggle="true"]');
  assert.ok(deckToggle, 'header must render BotTaskDeckToggle');
  await act(async () => { deckToggle.click(); });
  await flush();
  const deckAside = dom.window.document.querySelector('aside[data-bot-task-deck="true"]');
  assert.ok(deckAside, 'clicking BotTaskDeckToggle must mount floating Task Deck aside');
  assert.notEqual(deckAside.getAttribute('role'), 'dialog', 'Task Deck popover must not use role="dialog"');

  // Floating Task Deck displays bot name, running/recent tasks, and standing tasks.
  const initialText = dom.window.document.body.textContent;
  assert.match(initialText, /鲸鱼娘/);
  assert.match(initialText, /审批生产发布计划/);
  assert.match(initialText, /整理本周周报/);
  assert.match(initialText, /每日巡检构建状态/);

  // Clicking a running task card opens BotTaskDetailModal without dismissing the Task Deck behind it; Escape dismisses modal first.
  const runCardTrigger = deckAside.querySelector('[data-task-card-id="task-run-1"] .dsh-td-card-trigger');
  assert.ok(runCardTrigger, 'running task card trigger must render in Task Deck');
  await act(async () => { runCardTrigger.click(); });
  await flush();
  assert.ok(dom.window.document.querySelector('[data-task-detail-variant="task"]'), 'clicking task card must open BotTaskDetailModal');
  await act(async () => {
    dom.window.document.dispatchEvent(new dom.window.KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
  });
  await flush();
  assert.equal(dom.window.document.querySelector('[data-task-detail-variant="task"]'), null, 'Escape must dismiss BotTaskDetailModal');
  assert.ok(dom.window.document.querySelector('aside[data-bot-task-deck="true"]'), 'Task Deck must stay open while modal was dismissed');

  // Emit initial ready + granular bots:changed SSE event updating needsYou badge.
  await act(async () => {
    eventSources[0].emit('open');
    eventSources[0].emit('ready');
    eventSources[0].emit('bots:changed', {
      data: JSON.stringify({
        botIds: ['bot-1'],
        kinds: ['items'],
        needsYou: { counts: { 'bot-1': 3 }, at: Date.now() },
      }),
    });
  });
  await flush();
  assert.match(dom.window.document.body.textContent, /3/);

  // SSE disconnect preserves rendered items; reconnect ready triggers bots.list reconciliation.
  const listBeforeReconnect = rpcCalls.filter((c) => c.method === 'bots.list').length;
  await act(async () => {
    eventSources[0].emit('error', { wasClean: false });
  });
  await flush();
  assert.match(dom.window.document.body.textContent, /审批生产发布计划/, 'SSE disconnect must not clear rendered items');

  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 1100));
  });
  await flush();
  const reconnectedEs = eventSources.at(-1);
  assert.ok(reconnectedEs && reconnectedEs !== eventSources[0], 'SSE client must open a fresh EventSource on retry');
  await act(async () => {
    reconnectedEs.emit('open');
    reconnectedEs.emit('ready');
  });
  await flush();
  assert.ok(rpcCalls.filter((c) => c.method === 'bots.list').length > listBeforeReconnect, 'SSE reconnect ready must trigger bots.list reconciliation');

  // Opening Create menu -> New bot from sidebar triggers BotsModalHost portal dialog without legacy fullscreen overlay.
  const createTrigger = dom.window.document.querySelector('.dsh-bots-header-actions button[data-dsh-bots-trigger="create"]');
  assert.ok(createTrigger, 'sidebar header must expose create (+) trigger button');
  await act(async () => { createTrigger.click(); });
  await flush();
  const newBotItem = [...dom.window.document.querySelectorAll('.dsh-bots-popover .dsh-bots-menu-item')][0];
  assert.ok(newBotItem, 'create popover must render New bot menu item');
  await act(async () => { newBotItem.click(); });
  await flush();
  const dialog = dom.window.document.querySelector('[role="dialog"]');
  assert.ok(dialog, 'BotsModalHost must portal NewBotDialog into document.body');
  assert.equal(dom.window.document.documentElement.hasAttribute('data-dsh-whale-mode'), false);

  // Escape on the dialog closes the modal cleanly.
  await act(async () => {
    dialog.dispatchEvent(new dom.window.KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
  });
  await flush();
  assert.equal(dom.window.document.querySelector('[role="dialog"]'), null, 'Escape must dismiss BotsModalHost dialog');
});

function parseSseFrames(text) {
  return text
    .split('\n\n')
    .map((raw) => raw.trim())
    .filter((raw) => raw && !raw.startsWith(':'))
    .map((raw) => {
      const frame = {};
      for (const line of raw.split('\n')) {
        if (line.startsWith('id: ')) frame.id = Number(line.slice(4));
        else if (line.startsWith('event: ')) frame.event = line.slice(7);
        else if (line.startsWith('data: ')) frame.data = JSON.parse(line.slice(6));
      }
      return frame;
    });
}

nodeTest('createWhaleSseHub coalesces burst events into leading + trailing snapshots with latest reason', async (t) => {
  const { createWhaleSseHub } = await import(sseHubUrl);
  const listeners = new Map();
  let listCalls = 0;
  const activeBySession = new Set(['task-sess-1']);
  const cards = [
    {
      id: 'todo-1',
      title: 'Burst card',
      mode: 'workspace-task',
      state: 'running',
      phase: 'running',
      pendingInput: [],
      sessionId: 'task-sess-1',
      deliverables: [],
      runs: [],
    },
  ];
  const todosMock = {
    available: true,
    activeBySession,
    list: () => {
      listCalls += 1;
      return cards;
    },
    autoAdvanceEnabled: () => false,
    subscribe: () => () => {},
  };
  const services = new Map([['whaleTodos', todosMock]]);
  const ctx = {
    get: (name) => services.get(name),
    on: (ev, fn) => {
      if (!listeners.has(ev)) listeners.set(ev, new Set());
      listeners.get(ev).add(fn);
      return () => listeners.get(ev)?.delete(fn);
    },
  };
  const emit = (ev, ...args) => {
    for (const fn of listeners.get(ev) ?? []) fn(...args);
  };
  const scope = { get: () => ({ sessionId: 'resident-1', name: '鲸鱼娘' }) };

  const hub = createWhaleSseHub(ctx, scope, { coalesceMs: 220 });
  t.after(() => hub.close());

  const req = new EventEmitter();
  const res = createFakeHttpRes();
  hub.handleStream(req, res);

  // Initial connect frame is synchronous and unthrottled.
  assert.equal(listCalls, 1);
  let frames = parseSseFrames(res.bodyText());
  assert.equal(frames.length, 1);
  assert.equal(frames[0].data.reason, 'connect');

  // 100 synchronous tool/call events coalesce into 1 leading snapshot.
  for (let i = 0; i < 100; i += 1) {
    emit('session/event', { id: 'task-sess-1' }, { type: 'tool/call', data: { idx: i } });
  }
  await new Promise((resolve) => setTimeout(resolve, 25));
  frames = parseSseFrames(res.bodyText());
  assert.equal(frames.length, 2, '100-event synchronous burst must coalesce into 1 leading snapshot');
  assert.equal(frames[1].data.reason, 'session:tool/call');
  assert.equal(listCalls, 2);

  // Events during cooldown are coalesced into 1 trailing snapshot carrying the latest reason.
  emit('session/event', { id: 'task-sess-1' }, { type: 'tool/call', data: {} });
  emit('session/event', { id: 'task-sess-1' }, { type: 'turn/end', data: {} });
  await new Promise((resolve) => setTimeout(resolve, 25));
  assert.equal(parseSseFrames(res.bodyText()).length, 2, 'must not emit immediately during cooldown');

  await new Promise((resolve) => setTimeout(resolve, 260));
  frames = parseSseFrames(res.bodyText());
  assert.equal(frames.length, 3, 'must emit 1 trailing snapshot when cooldown expires');
  assert.equal(frames[2].data.reason, 'session:turn/end');
  assert.equal(listCalls, 3);

  // After trailing cooldown expires with no new events, no further snapshot is emitted.
  await new Promise((resolve) => setTimeout(resolve, 280));
  assert.equal(parseSseFrames(res.bodyText()).length, 3);
  assert.equal(listCalls, 3);

  // Next event after idle window flushes on the leading edge immediately.
  emit('session/event', { id: 'task-sess-1' }, { type: 'turn/start', data: {} });
  await new Promise((resolve) => setTimeout(resolve, 25));
  frames = parseSseFrames(res.bodyText());
  assert.equal(frames.length, 4);
  assert.equal(frames[3].data.reason, 'session:turn/start');
});

nodeTest('buildWorkbenchSnapshot pre-indexes gateway pending events once and handles fallback and gateway errors', async () => {
  const { buildWorkbenchSnapshot, readAuthoritativeSessionState } = await import(sseHubUrl);
  let gatewayCalls = 0;
  let gatewayIterations = 0;

  const rawEvents = [];
  for (let i = 0; i < 100; i += 1) {
    rawEvents.push({
      agentId: i === 0 ? 'busy-0' : i === 1 ? 'busy-1' : i === 2 ? 'resident-1' : `other-${i}`,
      event: i === 0 ? 'approval/request' : i === 1 ? 'user-questions/request' : i === 2 ? 'user-questions/request' : 'other/event',
    });
  }
  const trackedEvents = {
    [Symbol.iterator]() {
      let idx = 0;
      return {
        next() {
          if (idx < rawEvents.length) {
            gatewayIterations += 1;
            return { value: rawEvents[idx++], done: false };
          }
          return { value: undefined, done: true };
        },
      };
    },
  };

  const cards = [];
  for (let i = 0; i < 100; i += 1) {
    const busy = i < 20;
    cards.push({
      id: `card-${i}`,
      title: `Card ${i}`,
      mode: 'workspace-task',
      state: busy ? 'running' : 'completed',
      phase: busy ? 'running' : 'done',
      pendingInput: [],
      sessionId: busy ? `busy-${i}` : `done-${i}`,
      deliverables: [],
      runs: [],
    });
  }

  let shouldThrow = false;
  const services = new Map([
    ['whaleTodos', { available: true, list: () => cards, autoAdvanceEnabled: () => false }],
    ['agents', { get: () => null }],
    ['typertGateway', {
      getPendingRemoteEvents: () => {
        gatewayCalls += 1;
        if (shouldThrow) throw new Error('gateway unavailable');
        return trackedEvents;
      },
    }],
  ]);
  const ctx = { get: (name) => services.get(name) };
  const scope = { get: () => ({ sessionId: 'resident-1', name: '鲸鱼娘' }) };

  const snap = buildWorkbenchSnapshot(ctx, scope);
  assert.equal(gatewayCalls, 1, 'buildWorkbenchSnapshot must query gateway.getPendingRemoteEvents() once');
  assert.equal(gatewayIterations, 100, 'buildWorkbenchSnapshot must iterate gateway events once, not per card');
  assert.equal(snap.cards[0].state, 'waiting_approval');
  assert.deepEqual(snap.cards[0].pendingInput, ['approval']);
  assert.equal(snap.cards[1].state, 'waiting_input');
  assert.deepEqual(snap.cards[1].pendingInput, ['question']);
  assert.deepEqual(snap.resident.pendingInput, ['question']);
  assert.equal(snap.needsYou.length, 3);

  // External readAuthoritativeSessionState fallback without pre-indexed map still scans gateway.
  const direct = readAuthoritativeSessionState(ctx, 'busy-0');
  assert.deepEqual(direct.pendingInput, ['approval']);
  assert.equal(gatewayCalls, 2);

  // Throwing gateway degrades cleanly without breaking snapshot builds.
  shouldThrow = true;
  const degraded = buildWorkbenchSnapshot(ctx, scope);
  assert.equal(degraded.cards.length, 100);
  assert.deepEqual(degraded.resident.pendingInput, []);
});

nodeTest('createWhaleSseHub skips work with zero clients and cancels pending timers on disconnect and close()', async () => {
  const { createWhaleSseHub } = await import(sseHubUrl);
  const listeners = new Map();
  const todoSubscribers = new Set();
  let listCalls = 0;
  let gatewayCalls = 0;
  const todosMock = {
    available: true,
    activeBySession: new Set(['task-sess-1']),
    list: () => {
      listCalls += 1;
      return [{ id: 'c1', title: 'T', mode: 'workspace-task', state: 'running', pendingInput: [], sessionId: 'task-sess-1' }];
    },
    autoAdvanceEnabled: () => false,
    subscribe: (fn) => {
      todoSubscribers.add(fn);
      return () => todoSubscribers.delete(fn);
    },
  };
  const services = new Map([
    ['whaleTodos', todosMock],
    ['typertGateway', { getPendingRemoteEvents: () => { gatewayCalls += 1; return []; } }],
  ]);
  const ctx = {
    get: (name) => services.get(name),
    on: (ev, fn) => {
      if (!listeners.has(ev)) listeners.set(ev, new Set());
      listeners.get(ev).add(fn);
      return () => listeners.get(ev)?.delete(fn);
    },
  };
  const emit = (ev, ...args) => {
    for (const fn of listeners.get(ev) ?? []) fn(...args);
  };
  const scope = { get: () => ({ sessionId: 'resident-1', name: '鲸鱼娘' }) };

  const hub = createWhaleSseHub(ctx, scope, { coalesceMs: 60 });

  // Zero clients: session events and direct pushSnapshot do not build snapshots.
  emit('session/event', { id: 'task-sess-1' }, { type: 'tool/call' });
  hub.pushSnapshot('manual');
  await new Promise((resolve) => setTimeout(resolve, 25));
  assert.equal(listCalls, 0);
  assert.equal(gatewayCalls, 0);

  // Connect client -> 1 connect snapshot, then schedule flush and disconnect before flush fires.
  const req1 = new EventEmitter();
  const res1 = createFakeHttpRes();
  hub.handleStream(req1, res1);
  assert.equal(listCalls, 1);
  assert.equal(hub.clientCount(), 1);

  for (const fn of todoSubscribers) fn({ kind: 'updated' });
  req1.emit('close');
  assert.equal(hub.clientCount(), 0);
  await new Promise((resolve) => setTimeout(resolve, 30));
  assert.equal(listCalls, 1, 'disconnecting last client must cancel pending flushTimer');

  // Connect second client, trigger leading flush + pending trailing cooldown, then close() before cooldown expires.
  const req2 = new EventEmitter();
  const res2 = createFakeHttpRes();
  hub.handleStream(req2, res2);
  assert.equal(listCalls, 2);

  hub.pushSnapshot('leading');
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.equal(listCalls, 3);
  const chunksBeforeClose = res2.chunks.length;

  hub.pushSnapshot('trailing-should-cancel');
  hub.close();
  assert.equal(res2.ended, true);
  assert.equal(hub.clientCount(), 0);

  // Events after close() and expired cooldown timer must not build snapshots or write to closed responses.
  hub.pushSnapshot('after-close');
  emit('session/event', { id: 'task-sess-1' }, { type: 'turn/end' });
  await new Promise((resolve) => setTimeout(resolve, 90));
  assert.equal(listCalls, 3, 'close() must cancel pending cooldownTimer and ignore subsequent events');
  assert.equal(res2.chunks.length, chunksBeforeClose, 'close() must prevent writes to closed responses');
});
