import test, { after, afterEach, beforeEach } from 'node:test';
import assert from 'node:assert/strict';

function createFakeStorage() {
  const store = new Map();
  return {
    getItem(key) {
      return store.has(key) ? store.get(key) : null;
    },
    setItem(key, value) {
      store.set(String(key), String(value));
    },
    removeItem(key) {
      store.delete(key);
    },
    clear() {
      store.clear();
    },
  };
}

function createFakeEnv() {
  class FakeClassList {
    constructor(el) {
      this._el = el;
      this._set = new Set();
    }

    _syncFromString(str) {
      this._set = new Set(String(str || '').split(/\s+/).filter(Boolean));
    }

    _syncToString() {
      this._el._className = [...this._set].join(' ');
    }

    add(...names) {
      for (const n of names) {
        if (n) this._set.add(n);
      }
      this._syncToString();
    }

    remove(...names) {
      for (const n of names) this._set.delete(n);
      this._syncToString();
    }

    toggle(name, force) {
      const want = force === undefined ? !this._set.has(name) : Boolean(force);
      if (want) this._set.add(name);
      else this._set.delete(name);
      this._syncToString();
      return want;
    }

    contains(name) {
      return this._set.has(name);
    }
  }

  class FakeElement {
    constructor(tagName, ownerDocument, id = '') {
      this.nodeType = 1;
      this.tagName = String(tagName || 'div').toUpperCase();
      this.ownerDocument = ownerDocument;
      this.id = id;
      this._className = '';
      this.classList = new FakeClassList(this);
      this.textContent = '';
      this.children = [];
      this.childNodes = this.children;
      this.parentNode = null;
      this.attributes = new Map();
      this.listeners = new Map();
      this.dataset = {};
      this.style = {
        cssText: '',
        setProperty() {},
        removeProperty() {},
      };
      this.isConnected = true;
      this.disabled = false;
      this.hidden = false;
      this.value = '';
      this.name = '';
      this.title = '';
      this.src = '';
      this.postedMessages = [];
      if (this.tagName === 'IFRAME') {
        const posted = this.postedMessages;
        this.contentWindow = {
          postMessage(msg, targetOrigin) {
            posted.push({ msg, targetOrigin });
          },
        };
      }
    }

    get className() {
      return this._className;
    }

    set className(val) {
      this._className = String(val || '');
      this.classList._syncFromString(this._className);
    }

    append(...nodes) {
      for (const n of nodes) {
        if (n === null || n === undefined) continue;
        const child = typeof n === 'string' ? this.ownerDocument.createTextNode(n) : n;
        child.parentNode = this;
        this.children.push(child);
      }
    }

    appendChild(child) {
      this.append(child);
      return child;
    }

    replaceChildren(...nodes) {
      for (const child of this.children) {
        if (child && typeof child === 'object') child.parentNode = null;
      }
      this.children.length = 0;
      this.append(...nodes);
    }

    remove() {
      if (!this.parentNode) return;
      const idx = this.parentNode.children.indexOf(this);
      if (idx >= 0) this.parentNode.children.splice(idx, 1);
      this.parentNode = null;
    }

    replaceWith(...nodes) {
      if (!this.parentNode) return;
      const idx = this.parentNode.children.indexOf(this);
      if (idx < 0) return;
      this.parentNode.children.splice(idx, 1, ...nodes);
      for (const node of nodes) node.parentNode = this.parentNode;
      this.parentNode = null;
    }

    click() {
      if (this.disabled) return;
      for (const fn of this.listeners.get('click') || []) fn({ type: 'click', target: this });
    }

    setAttribute(k, v) {
      this.attributes.set(k, String(v));
      if (k === 'class') this.className = String(v);
    }

    getAttribute(k) {
      return this.attributes.has(k) ? this.attributes.get(k) : null;
    }

    hasAttribute(k) {
      return this.attributes.has(k);
    }

    addEventListener(type, fn) {
      if (!this.listeners.has(type)) this.listeners.set(type, []);
      this.listeners.get(type).push(fn);
    }

    removeEventListener(type, fn) {
      const list = this.listeners.get(type);
      if (!list) return;
      const idx = list.indexOf(fn);
      if (idx >= 0) list.splice(idx, 1);
    }

    querySelectorAll(selector) {
      const out = [];
      const isClass = selector.startsWith('.');
      const target = isClass ? selector.slice(1) : selector.toUpperCase();
      const walk = (node) => {
        for (const child of node.children || []) {
          if (child.nodeType === 1) {
            if (isClass ? child.classList.contains(target) : child.tagName === target) out.push(child);
            walk(child);
          }
        }
      };
      walk(this);
      return out;
    }

    querySelector(selector) {
      return this.querySelectorAll(selector)[0] || null;
    }

    contains(target) {
      if (target === this) return true;
      for (const child of this.children) {
        if (child === target) return true;
        if (typeof child.contains === 'function' && child.contains(target)) return true;
      }
      return false;
    }

    closest() {
      return null;
    }

    focus() {}
  }

  class FakeResizeObserver {
    observe() {}
    unobserve() {}
    disconnect() {}
  }

  const windowListeners = new Map();
  const win = {
    location: { origin: 'https://wisle.test', pathname: '/', search: '', hash: '' },
    innerHeight: 800,
    innerWidth: 390,
    ResizeObserver: FakeResizeObserver,
    visualViewport: {
      height: 800,
      width: 390,
      offsetTop: 0,
      offsetLeft: 0,
      addEventListener() {},
      removeEventListener() {},
    },
    matchMedia() {
      return { matches: false, addEventListener() {}, removeEventListener() {} };
    },
    getComputedStyle() {
      return {
        getPropertyValue() {
          return '';
        },
      };
    },
    addEventListener(type, fn) {
      if (!windowListeners.has(type)) windowListeners.set(type, []);
      windowListeners.get(type).push(fn);
    },
    removeEventListener(type, fn) {
      const list = windowListeners.get(type);
      if (!list) return;
      const idx = list.indexOf(fn);
      if (idx >= 0) list.splice(idx, 1);
    },
    dispatchEvent(event) {
      const type = typeof event === 'string' ? event : event?.type;
      for (const fn of [...(windowListeners.get(type) || [])]) fn(event);
      return true;
    },
  };

  const byId = new Map();
  const docListeners = new Map();
  const doc = {
    defaultView: win,
    title: 'Wisle',
    activeElement: null,
    getElementById(id) {
      if (!byId.has(id)) byId.set(id, new FakeElement('div', doc, id));
      return byId.get(id);
    },
    createElement(tag) {
      return new FakeElement(tag, doc);
    },
    createElementNS(_ns, tag) {
      return new FakeElement(tag, doc);
    },
    createTextNode(text) {
      return { nodeType: 3, textContent: String(text), children: [], childNodes: [], parentNode: null };
    },
    addEventListener(type, fn) {
      if (!docListeners.has(type)) docListeners.set(type, []);
      docListeners.get(type).push(fn);
    },
    removeEventListener(type, fn) {
      const list = docListeners.get(type);
      if (!list) return;
      const idx = list.indexOf(fn);
      if (idx >= 0) list.splice(idx, 1);
    },
    dispatchEvent(event) {
      const type = typeof event === 'string' ? event : event?.type;
      for (const fn of [...(docListeners.get(type) || [])]) fn(event);
      return true;
    },
  };
  doc.documentElement = new FakeElement('html', doc);
  doc.body = new FakeElement('body', doc);

  const nav = {
    userAgent: 'Mozilla/5.0 (Mobile)',
    language: 'zh-CN',
    onLine: true,
  };

  return { win, doc, nav, localStorage: createFakeStorage() };
}

const env = createFakeEnv();
const savedGlobals = {
  window: globalThis.window,
  document: globalThis.document,
  localStorage: globalThis.localStorage,
  getComputedStyle: globalThis.getComputedStyle,
  IntersectionObserver: globalThis.IntersectionObserver,
  fetch: globalThis.fetch,
  navigatorDescriptor: Object.getOwnPropertyDescriptor(globalThis, 'navigator'),
};

function installGlobals() {
  globalThis.window = /** @type {any} */ (env.win);
  globalThis.document = /** @type {any} */ (env.doc);
  globalThis.localStorage = /** @type {any} */ (env.localStorage);
  globalThis.getComputedStyle = /** @type {any} */ (env.win.getComputedStyle);
  Object.defineProperty(globalThis, 'navigator', {
    value: env.nav,
    configurable: true,
    writable: true,
  });
}

function restoreGlobals() {
  globalThis.window = savedGlobals.window;
  globalThis.document = savedGlobals.document;
  globalThis.localStorage = savedGlobals.localStorage;
  globalThis.getComputedStyle = savedGlobals.getComputedStyle;
  globalThis.IntersectionObserver = savedGlobals.IntersectionObserver;
  globalThis.fetch = savedGlobals.fetch;
  if (savedGlobals.navigatorDescriptor) {
    Object.defineProperty(globalThis, 'navigator', savedGlobals.navigatorDescriptor);
  }
}

installGlobals();
const whaleUiMod = await import('./app/whale-ui.js?v=20261117-app-split');
const logRowsMod = await import('./app/log-rows.js?v=20261117-app-split');
const contextMod = await import('./app/context.js?v=20261117-app-split');

const {
  applyWhaleUiStatePatchCall,
  reconcileWhaleUiResults,
  buildWhaleUiCapabilities,
  broadcastWhaleUiTheme,
  resetWhaleUiCards,
  whaleUiCardNode,
  whaleUiStatePatchNode,
} = whaleUiMod;
const { logRowNode } = logRowsMod;
const { foldEvents } = await import('./conversation/fold.js');
const { sendPrompt } = await import('./app/session-actions.js?v=20261117-app-split');
const { handle, AppCommands, AppEvents, on: onAppEvent } = await import('./app/events.js?v=20261117-app-split');
handle(AppCommands.SESSION_SEND_PROMPT, sendPrompt);
const { state, store, logEl, attachmentReads } = contextMod;
const { WHALE_UI_HIBERNATE_ROOT_MARGIN, WHALE_UI_MAX_ACTIVE_FRAMES } = await import('./ui/whale-ui-hibernation.js');

function installMockIntersectionObserver() {
  const instances = [];
  class MockIntersectionObserver {
    constructor(callback, options = {}) {
      this.callback = callback;
      this.options = options;
      this.observed = new Set();
      this.disconnected = false;
      instances.push(this);
    }

    observe(target) {
      this.observed.add(target);
    }

    unobserve(target) {
      this.observed.delete(target);
    }

    disconnect() {
      this.disconnected = true;
      this.observed.clear();
    }

    takeRecords() {
      return [];
    }
  }
  env.win.IntersectionObserver = MockIntersectionObserver;
  globalThis.IntersectionObserver = /** @type {any} */ (MockIntersectionObserver);
  return {
    instances,
    trigger(target, isIntersecting) {
      for (const observer of instances) {
        if (!observer.disconnected && observer.observed.has(target)) {
          observer.callback([{ target, isIntersecting, intersectionRatio: isIntersecting ? 1 : 0 }], observer);
        }
      }
    },
  };
}

function dispatchViewerMessage(iframe, instanceId, payload) {
  env.win.dispatchEvent({
    type: 'message',
    source: iframe.contentWindow,
    data: { channel: 'whale-ui', version: 2, instanceId, ...payload },
  });
}

beforeEach(() => {
  installGlobals();
  delete env.win.IntersectionObserver;
  globalThis.IntersectionObserver = undefined;
  globalThis.fetch = savedGlobals.fetch;
  env.doc.activeElement = null;
  env.localStorage.clear();
  resetWhaleUiCards();
  state.sessionId = 'sess-1';
  store.scheme = 'light';
  env.nav.language = 'zh-CN';
  env.nav.onLine = true;
});

afterEach(() => {
  env.doc.activeElement = null;
  delete env.win.IntersectionObserver;
  resetWhaleUiCards();
  restoreGlobals();
});

after(() => {
  restoreGlobals();
});

test('card tabs expose the selected mode and one keyboard stop without remounting the viewer', () => {
  const card = whaleUiCardNode({ cardKey: 'tool:preview', program: 'Title("预览")' });
  const frame = card.querySelector('iframe');
  const [preview, source, copy] = card.querySelectorAll('button');
  assert.deepEqual([preview.tabIndex, source.tabIndex], [0, -1]);
  const keydown = preview.parentNode.listeners.get('keydown')[0];
  keydown({ key: 'ArrowRight', target: preview, preventDefault() {} });
  assert.equal(source.getAttribute('aria-selected'), 'true');
  assert.deepEqual([preview.tabIndex, source.tabIndex], [-1, 0]);
  assert.equal(copy.classList.contains('hidden'), false);
  assert.equal(card.dataset.mode, 'source');
  preview.listeners.get('click')[0]();
  assert.equal(preview.getAttribute('aria-selected'), 'true');
  assert.equal(card.dataset.mode, 'preview');
  assert.equal(card.querySelector('iframe'), frame);
});

test('buildWhaleUiCapabilities reports actions, resources, and live offline flag', () => {
  env.nav.onLine = true;
  assert.deepEqual(buildWhaleUiCapabilities(), {
    actions: ['assistant', 'open-url', 'clipboard', 'download'],
    resources: ['/api/wiki', '/api/image-search', '/api/street-route'],
    offline: false,
  });

  env.nav.onLine = false;
  assert.equal(buildWhaleUiCapabilities().offline, true);
});

test('postWhaleUiRender carries capabilities and broadcastWhaleUiTheme sends context without program', () => {
  const card = whaleUiCardNode({
    cardKey: 'card-1',
    language: 'whale-ui',
    program: 'Title("Demo")',
    streaming: false,
  });
  const iframe = card.querySelector('iframe');
  assert.ok(iframe, 'expected whale-ui iframe element');

  // Viewer ready handshake triggers initial render with capabilities.
  env.win.dispatchEvent({
    type: 'message',
    source: iframe.contentWindow,
    data: {
      channel: 'whale-ui',
      version: 2,
      instanceId: 'sess-1:card-1',
      type: 'ready',
    },
  });

  assert.equal(iframe.postedMessages.length, 1);
  const renderMsg = iframe.postedMessages[0].msg;
  assert.equal(renderMsg.type, 'render');
  assert.equal(renderMsg.program, 'Title("Demo")');
  assert.equal(renderMsg.density, 'coarse');
  assert.equal(renderMsg.locale, 'zh');
  assert.equal(renderMsg.theme.appearance, 'light');
  assert.deepEqual(renderMsg.capabilities, {
    actions: ['assistant', 'open-url', 'clipboard', 'download'],
    resources: ['/api/wiki', '/api/image-search', '/api/street-route'],
    offline: false,
  });

  // Theme switch broadcasts lightweight context update instead of retransmitting program.
  store.scheme = 'dark';
  env.nav.language = 'en-US';
  broadcastWhaleUiTheme();

  assert.equal(iframe.postedMessages.length, 2);
  const contextMsg = iframe.postedMessages[1].msg;
  assert.equal(contextMsg.type, 'context');
  assert.equal(contextMsg.theme.appearance, 'dark');
  assert.equal(contextMsg.locale, 'en');
  assert.equal(contextMsg.density, 'coarse');
  assert.deepEqual(contextMsg.capabilities, {
    actions: ['assistant', 'open-url', 'clipboard', 'download'],
    resources: ['/api/wiki', '/api/image-search', '/api/street-route'],
    offline: false,
  });
  assert.equal('program' in contextMsg, false, 'context update must not retransmit program');
});

test('window online/offline events broadcast lightweight context updates with updated offline capability', () => {
  const card = whaleUiCardNode({
    cardKey: 'card-net',
    language: 'whale-ui',
    program: 'Title("Net")',
    streaming: false,
  });
  const disconnectedCard = whaleUiCardNode({
    cardKey: 'card-detached',
    language: 'whale-ui',
    program: 'Title("Detached")',
    streaming: false,
  });
  const iframe = card.querySelector('iframe');
  const detachedIframe = disconnectedCard.querySelector('iframe');
  detachedIframe.isConnected = false;

  for (const [instanceId, frame] of [
    ['sess-1:card-net', iframe],
    ['sess-1:card-detached', detachedIframe],
  ]) {
    env.win.dispatchEvent({
      type: 'message',
      source: frame.contentWindow,
      data: { channel: 'whale-ui', version: 2, instanceId, type: 'ready' },
    });
  }
  iframe.postedMessages.length = 0;
  detachedIframe.postedMessages.length = 0;

  env.nav.onLine = false;
  env.win.dispatchEvent({ type: 'offline' });

  assert.equal(iframe.postedMessages.length, 1);
  assert.equal(iframe.postedMessages[0].msg.type, 'context');
  assert.equal(iframe.postedMessages[0].msg.capabilities.offline, true);
  assert.equal('program' in iframe.postedMessages[0].msg, false);
  assert.equal(detachedIframe.postedMessages.length, 0);

  env.nav.onLine = true;
  env.win.dispatchEvent({ type: 'online' });

  assert.equal(iframe.postedMessages.length, 2);
  assert.equal(iframe.postedMessages[1].msg.type, 'context');
  assert.equal(iframe.postedMessages[1].msg.capabilities.offline, false);
});

test('logRowNode leaves user-authored tags alone, including a tag-only example', () => {
  for (const text of ['<whale-ui-state>{"$qty":1}</whale-ui-state>', '示例\n```xml\n<whale-ui-state>{"$qty":1}</whale-ui-state>\n```']) {
    const node = logRowNode({ id: 'u1', role: 'user', text, images: [] });
    assert.equal(node.children[0].textContent, text);
  }
});

test('state-patch routes to live same-session iframe, renders compact status row, and rejects cross-session or missing targets', () => {
  // Mount a live Whale UI card in sess-1.
  state.sessionId = 'sess-1';
  const card1 = whaleUiCardNode({
    cardKey: 'tool:ui-1',
    language: 'whale-ui',
    program: 'Title("Budget")',
    streaming: false,
  });
  const iframe1 = card1.querySelector('iframe');
  env.win.dispatchEvent({
    type: 'message',
    source: iframe1.contentWindow,
    data: { channel: 'whale-ui', version: 2, instanceId: 'sess-1:tool:ui-1', type: 'ready' },
  });
  iframe1.postedMessages.length = 0;

  // Mount another card in sess-2 to verify strict session isolation.
  state.sessionId = 'sess-2';
  const card2 = whaleUiCardNode({
    cardKey: 'tool:ui-2',
    language: 'whale-ui',
    program: 'Title("Other")',
    streaming: false,
  });
  const iframe2 = card2.querySelector('iframe');
  env.win.dispatchEvent({
    type: 'message',
    source: iframe2.contentWindow,
    data: { channel: 'whale-ui', version: 2, instanceId: 'sess-2:tool:ui-2', type: 'ready' },
  });
  iframe2.postedMessages.length = 0;

  // Switch back; the session reconciles the result once, before row rendering.
  state.sessionId = 'sess-1';
  const patch = {
    id: 'patch-call-1',
    role: 'tool',
    text: 'render_ui',
    whaleUi: {
      mode: 'state-patch',
      targetId: 'latest',
      statePatch: { $budget: 5000, $region: 'CN' },
      callId: 'patch-call-1', outcome: 'confirmed',
      streaming: false,
    },
  };
  logRowNode(patch);
  assert.equal(iframe1.postedMessages.length, 0);
  const target = { id: 'ui-1', whaleUi: { program: 'Title("Budget")' } };
  const [orphan] = reconcileWhaleUiResults('sess-1', [patch, target]);
  assert.equal(orphan.whaleUi.result.applied, false, 'latest cannot bind a card from the future');
  const [, settled] = reconcileWhaleUiResults('sess-1', [target, patch]);
  assert.equal(iframe1.postedMessages.length, 1);
  const patchRow = logRowNode(settled);
  logRowNode(settled);
  assert.equal(patchRow.className, 'meta-row whale-ui-state-patch');
  assert.equal(patchRow.querySelector('iframe'), null, 'state-patch must not render a Whale UI card iframe');
  assert.equal(patchRow.textContent, '已更新交互界面状态');
  assert.equal(iframe1.postedMessages.length, 1);
  assert.deepEqual(iframe1.postedMessages[0].msg, {
    channel: 'whale-ui',
    version: 2,
    instanceId: 'sess-1:tool:ui-1',
    type: 'state-patch',
    patch: { $budget: 5000, $region: 'CN' },
  });
  assert.equal(iframe2.postedMessages.length, 0, 'must not leak patch to another session');

  // Cross-session explicit targetId is rejected without touching sess-2 iframe or storage.
  const crossRes = applyWhaleUiStatePatchCall({
    sessionId: 'sess-1',
    callId: 'patch-cross',
    targetId: 'sess-2:tool:ui-2',
    patch: { $budget: 9999 },
  });
  assert.equal(crossRes.applied, false);
  assert.equal(iframe2.postedMessages.length, 0);
  assert.equal(env.localStorage.getItem('whale-ui:state:v2:sess-2:tool:ui-2'), null);

  // Nonexistent targetId is rejected and never creates orphan persisted state.
  const missingNode = whaleUiStatePatchNode({
    outcome: 'confirmed',
    targetId: 'sess-1:tool:does-not-exist',
    statePatch: { $budget: 1 },
    streaming: false,
  });
  assert.equal(missingNode.textContent, '未找到可更新的交互界面。');
  assert.equal(env.localStorage.getItem('whale-ui:state:v2:sess-1:tool:does-not-exist'), null);

  // Invalid non-$var keys are rejected.
  const invalidRes = applyWhaleUiStatePatchCall({
    sessionId: 'sess-1',
    callId: 'patch-invalid',
    targetId: 'sess-1:tool:ui-1',
    patch: { budget: 123 },
  });
  assert.equal(invalidRes.applied, false);
  assert.equal(iframe1.postedMessages.length, 1);
});

test('only a validated result settles a patch, including projected and replayed events', () => {
  const target = 'sess-1:tool:ui';
  const meta = { version: 1, mode: 'state-patch', targetId: target, statePatch: { $qty: 4 } };
  const card = whaleUiCardNode({ cardKey: 'tool:ui', program: 'Title("Quantity")' });
  const iframe = card.querySelector('iframe');
  const dispatch = data => env.win.dispatchEvent({ type: 'message', source: iframe.contentWindow,
    data: { channel: 'whale-ui', version: 2, instanceId: target, ...data } });
  const set = qty => dispatch({ type: 'state', state: { format: 'whale-ui-state', version: 1, values: { $qty: qty } } });
  const qty = () => JSON.parse(env.localStorage.getItem(`whale-ui:state:v2:${target}`)).state.values.$qty;
  dispatch({ type: 'ready' });
  set(1);
  const call = { type: 'tool/call', seq: 1, data: { callId: 'patch', name: 'render_ui', arguments: meta } };
  const end = { type: 'turn/end', seq: 2, data: {} };
  const result = (whaleUi, isError = false) => ({ type: 'tool/result', seq: 3, data: {
    message: { source: { callId: 'patch' }, content: [{ type: 'tool-result', isError, content: [] }] }, meta: { whaleUi },
  } });
  const projected = status => ({ item: { type: 'tool_call', name: 'render_ui', callId: 'patch', status, meta: { whaleUi: meta } } });
  const apply = entries => logRowNode(reconcileWhaleUiResults(state.sessionId, foldEvents(entries))[0]).textContent;
  for (const [events, expected] of [
    [[call], /正在更新/], [[call, result(meta, true)], /失败/], [[call, end, result(meta)], /中断/],
    [[call, result(null)], /无效|没有有效/], [[call, result({ ...meta, statePatch: { qty: 4 } })], /没有有效/],
    [[call, result({ ...meta, callId: 'other' })], /没有有效/], [[projected('failed')], /失败/],
    [[projected('canceled')], /中断/], [[projected('running')], /正在更新/],
  ]) {
    assert.match(apply(events), expected);
    assert.equal(qty(), 1);
    assert.equal(env.localStorage.getItem('whale-ui:applied-patches:v1'), null);
  }
  assert.match(apply([call, result(meta)]), /已更新交互界面状态/);
  assert.equal(qty(), 4);
  set(9);
  apply([projected('completed')]);
  assert.equal(qty(), 9);
  assert.equal(iframe.postedMessages.filter(x => x.msg.type === 'state-patch').length, 1);
});

test('latest includes completed Markdown cards in log order, not a later mounted card', () => {
  const assistant = { role: 'assistant', id: 'answer', text: [
    '```js', 'const example = 1', '```',
    '```whale-ui', 'Title("One")', '```', '```whale-ui', 'Title("Two")', '```',
  ].join('\n') };
  const patch = { whaleUi: { outcome: 'confirmed', mode: 'state-patch', targetId: 'latest',
    callId: 'md-call', statePatch: { $qty: 2 } } };
  const [, , row] = reconcileWhaleUiResults(state.sessionId, [
    { id: 'tool1', whaleUi: { program: 'Title("Previous")' } }, assistant, patch,
    { id: 'tool2', whaleUi: { program: 'Title("Next")' } },
  ]);
  assert.equal(row.whaleUi.result.targetId, 'sess-1:answer:fence:1');
  assert.equal(row.whaleUi.result.applied, true);
});

test('ordinary prompts require an actual receipt and keep the original draft on ambiguous success', async () => {
  const { draft } = contextMod;
  const requests = [];
  let receipt;
  const client = { hostRpc: async (name, body) => {
    if (name !== 'session.prompt') return { ok: true, value: { events: [] } };
    requests.push(body.requestId);
    return { ok: true, value: receipt };
  } };
  const row = { sessionId: 'sess-1', running: false };
  const image = { mediaType: 'image/png', data: 'image-draft' };
  Object.assign(state, { transport: 'cloud', cloud: { client, role: 'member' }, chisacode: null,
    connPhase: 'online', pendingApprovals: [], sessions: [row], attachments: [image],
    outbox: [], events: [], sendBusy: false, promptIdentity: null });
  draft.value = '请查一查';
  for (receipt of [undefined, {}, { handled: true }, { accepted: false, type: 'user/message', id: 'evt' }]) {
    await assert.rejects(sendPrompt(), /未能确认/);
    assert.equal(state.outbox.length, 0);
    assert.equal(state.sendBusy, false);
    assert.equal(row.running, false);
    assert.equal(draft.value, '请查一查');
    assert.deepEqual(state.attachments, [image]);
  }
  assert.ok(requests[0]);
  assert.equal(new Set(requests).size, 1);
  receipt = { type: 'user/message', id: 'legacy' };
  await sendPrompt();
  assert.equal(draft.value, '');
  assert.deepEqual(state.attachments, []);
  assert.equal(row.running, false, 'a stored message is not an executing turn');
  state.cloud.role = 'viewer';
  draft.value = '保留这条草稿';
  receipt = { accepted: true };
  const count = requests.length;
  assert.equal((await sendPrompt()).ok, false);
  assert.equal(requests.length, count);
  assert.equal(draft.value, '保留这条草稿');
  state.cloud = null;
  draft.value = '';
});

test('assistant actions wait for their own receipt and never borrow the composer payload', async () => {
  const requests = [];
  const image = { mediaType: 'image/png', data: 'pending-image' };
  const identity = { key: 'composer', requestId: 'retry-composer' };
  const { draft } = contextMod;
  draft.value = 'unfinished text';
  let receipt = { accepted: true };
  const client = { hostRpc: async (name, body) => {
    if (name !== 'session.prompt') return { ok: true, value: { items: [], events: [] } };
    requests.push(body);
    return { ok: true, value: receipt };
  } };
  Object.assign(state, { transport: 'chisacode', chisacode: { client }, connPhase: 'online', pendingApprovals: [],
    sessionEpoch: 1, sessions: [{ sessionId: 'sess-1' }], attachments: [image], sendBusy: false, promptIdentity: identity });
  const iframe = whaleUiCardNode({ cardKey: 'tool:action', program: 'Title("Action")' }).querySelector('iframe');
  const send = async () => {
    iframe.postedMessages.length = 0;
    env.win.dispatchEvent({ type: 'message', source: iframe.contentWindow, data: {
      channel: 'whale-ui', version: 2, instanceId: 'sess-1:tool:action', type: 'action',
      requestId: 'action-1', action: 'assistant', message: 'calculate',
    } });
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(draft.value, 'unfinished text');
    assert.deepEqual(state.attachments, [image]);
    assert.equal(state.promptIdentity, identity);
    return iframe.postedMessages.find(item => item.msg.type === 'action-response').msg.result;
  };
  for (const change of [{ sendBusy: true }, { pendingApprovals: [{}] }, { connPhase: 'offline' },
    { sessionEpoch: 2 }, { sessionId: 'sess-2' }, { sessions: [{ sessionId: 'sess-1', archived: true }] }]) {
    const key = Object.keys(change)[0];
    const saved = state[key];
    Object.assign(state, change);
    assert.equal((await send()).ok, false);
    state[key] = saved;
  }
  assert.equal(requests.length, 0);
  for (receipt of [{ accepted: false }, {}, { accepted: true }, { type: 'user/message', id: 'msg-1' }]) {
    const response = await send();
    assert.equal(response.ok, receipt.accepted === true || receipt.id === 'msg-1', response.error);
    assert.deepEqual(requests.at(-1).content, [{ type: 'text', text: 'calculate' }]);
    assert.equal(requests.at(-1).sessionId, 'sess-1');
  }
});

test('persisted callId prevents historical state-patch replay from overwriting newer user edits after reload', () => {
  state.sessionId = 'sess-reload';
  const card = whaleUiCardNode({
    cardKey: 'tool:ui-1',
    language: 'whale-ui',
    program: 'Title("Planner")',
    streaming: false,
  });
  const iframe = card.querySelector('iframe');
  env.win.dispatchEvent({
    type: 'message',
    source: iframe.contentWindow,
    data: { channel: 'whale-ui', version: 2, instanceId: 'sess-reload:tool:ui-1', type: 'ready' },
  });

  // 1. Model applies patch-1 ($budget = 5000).
  const first = applyWhaleUiStatePatchCall({
    sessionId: 'sess-reload',
    callId: 'patch-1',
    targetId: 'sess-reload:tool:ui-1',
    patch: { $budget: 5000 },
  });
  assert.equal(first.applied, true);
  assert.equal(first.deduplicated, false);

  // 2. User edits the live card ($budget = 8000); iframe reports state update.
  env.win.dispatchEvent({
    type: 'message',
    source: iframe.contentWindow,
    data: {
      channel: 'whale-ui',
      version: 2,
      instanceId: 'sess-reload:tool:ui-1',
      type: 'state',
      state: { format: 'whale-ui-state', version: 1, values: { $budget: 8000, $note: 'user-edit' } },
    },
  });

  // 3. Simulate full page reload / reopening the historical session (in-memory instances cleared, localStorage kept).
  resetWhaleUiCards();
  const reloadedCard = whaleUiCardNode({
    cardKey: 'tool:ui-1',
    language: 'whale-ui',
    program: 'Title("Planner")',
    streaming: false,
  });
  const reloadedIframe = reloadedCard.querySelector('iframe');
  env.win.dispatchEvent({
    type: 'message',
    source: reloadedIframe.contentWindow,
    data: { channel: 'whale-ui', version: 2, instanceId: 'sess-reload:tool:ui-1', type: 'ready' },
  });
  assert.equal(reloadedIframe.postedMessages.length, 1);
  assert.deepEqual(reloadedIframe.postedMessages[0].msg.state, {
    format: 'whale-ui-state',
    version: 1,
    values: { $budget: 8000, $note: 'user-edit' },
  });
  reloadedIframe.postedMessages.length = 0;

  // 4. Historical patch-1 renders again: strictly read-only deduplicated, does NOT replay or overwrite $budget=8000.
  const replayed = applyWhaleUiStatePatchCall({
    sessionId: 'sess-reload',
    callId: 'patch-1',
    targetId: 'sess-reload:tool:ui-1',
    patch: { $budget: 5000 },
  });
  assert.equal(replayed.applied, true);
  assert.equal(replayed.deduplicated, true);
  assert.equal(reloadedIframe.postedMessages.length, 0);
  const storedAfterReplay = JSON.parse(env.localStorage.getItem('whale-ui:state:v2:sess-reload:tool:ui-1'));
  assert.deepEqual(storedAfterReplay.state.values, { $budget: 8000, $note: 'user-edit' });
});

test('off-screen hibernation preserves height, tears down iframe, and scroll-back restores persisted InteractionState', () => {
  const io = installMockIntersectionObserver();
  const card = whaleUiCardNode({
    cardKey: 'tool:trip-planner',
    language: 'whale-ui',
    program: 'Title("Trip Planner")',
    streaming: false,
  });
  const initialIframe = card.querySelector('iframe');
  const previewWrap = card.querySelector('.whale-ui-preview');
  assert.ok(initialIframe);
  assert.ok(previewWrap);

  assert.equal(io.instances.length, 1);
  assert.equal(io.instances[0].options.root, logEl);
  assert.equal(io.instances[0].options.rootMargin, WHALE_UI_HIBERNATE_ROOT_MARGIN);
  assert.equal(io.instances[0].observed.has(card), true);

  const instanceId = 'sess-1:tool:trip-planner';
  dispatchViewerMessage(initialIframe, instanceId, { type: 'ready' });
  dispatchViewerMessage(initialIframe, instanceId, { type: 'height', height: 460 });
  assert.equal(initialIframe.style.height, '460px');

  const editedState = {
    format: 'whale-ui-state',
    version: 1,
    values: { $days: 5, $selectedMarker: 'kyoto', $sortBy: 'price', $flipped: true },
  };
  dispatchViewerMessage(initialIframe, instanceId, { type: 'state', state: editedState });
  initialIframe.postedMessages.length = 0;

  // Scroll card off-screen -> hibernate with preserved height and restrained placeholder.
  io.trigger(card, false);
  assert.equal(card.dataset.hibernated, 'true');
  assert.equal(card.querySelector('iframe'), null, 'iframe must be torn down while hibernated');
  assert.equal(previewWrap.style.height, '460px', 'wrapper height must be locked to prevent scroll jumps');
  assert.equal(previewWrap.style.minHeight, '460px');
  const placeholder = card.querySelector('.whale-ui-placeholder');
  const resumeBtn = card.querySelector('.whale-ui-placeholder-btn');
  assert.ok(placeholder, 'placeholder must render while hibernated');
  assert.ok(resumeBtn, 'placeholder resume button must render while hibernated');
  assert.match(resumeBtn.getAttribute('aria-label') || '', /Trip Planner/);

  // Context broadcasts & state-patches while hibernated must stay safe and persist without mounting.
  store.scheme = 'dark';
  broadcastWhaleUiTheme();
  assert.equal(initialIframe.postedMessages.length, 0);
  const patchRes = applyWhaleUiStatePatchCall({
    sessionId: 'sess-1',
    callId: 'patch-while-hibernated',
    targetId: instanceId,
    patch: { $budget: 9200 },
  });
  assert.equal(patchRes.applied, true);
  assert.equal(card.querySelector('iframe'), null);

  // Scroll card back into margin -> remount iframe and restore merged persisted InteractionState.
  io.trigger(card, true);
  assert.equal(card.dataset.hibernated, undefined);
  assert.equal(card.querySelector('.whale-ui-placeholder'), null);
  const wokenIframe = card.querySelector('iframe');
  assert.ok(wokenIframe);
  assert.notEqual(wokenIframe, initialIframe);
  assert.equal(wokenIframe.style.height, '460px');
  assert.equal(previewWrap.style.height, '');
  assert.equal(previewWrap.style.minHeight, '460px');

  dispatchViewerMessage(wokenIframe, instanceId, { type: 'ready' });
  assert.equal(wokenIframe.postedMessages.length, 1);
  const renderMsg = wokenIframe.postedMessages[0].msg;
  assert.equal(renderMsg.type, 'render');
  assert.equal(renderMsg.theme.appearance, 'dark');
  assert.deepEqual(renderMsg.state, {
    format: 'whale-ui-state',
    version: 1,
    values: { $days: 5, $selectedMarker: 'kyoto', $sortBy: 'price', $flipped: true, $budget: 9200 },
  });

  // Subsequent height measurement unlocks minHeight cleanly.
  dispatchViewerMessage(wokenIframe, instanceId, { type: 'height', height: 480 });
  assert.equal(wokenIframe.style.height, '480px');
  assert.equal(previewWrap.style.minHeight, '');

  resetWhaleUiCards();
  assert.equal(io.instances[0].disconnected, true);
});

test('hibernated card stays asleep when viewing source and wakes with focus on placeholder click or focus', () => {
  const io = installMockIntersectionObserver();
  const card = whaleUiCardNode({
    cardKey: 'tool:wake-click',
    language: 'whale-ui',
    program: 'Title("Interactive Map")',
    streaming: false,
  });
  const instanceId = 'sess-1:tool:wake-click';
  const iframe = card.querySelector('iframe');
  dispatchViewerMessage(iframe, instanceId, { type: 'ready' });
  dispatchViewerMessage(iframe, instanceId, {
    type: 'state',
    state: { format: 'whale-ui-state', version: 1, values: { $zoom: 12 } },
  });

  io.trigger(card, false);
  assert.equal(card.querySelector('iframe'), null);

  // Toggling Source / Preview tabs must not wake a hibernated iframe.
  const [previewTab, sourceTab] = card.querySelectorAll('button');
  sourceTab.listeners.get('click')[0]();
  assert.equal(card.dataset.mode, 'source');
  assert.equal(card.querySelector('iframe'), null);
  previewTab.listeners.get('click')[0]();
  assert.equal(card.dataset.mode, 'preview');
  assert.equal(card.querySelector('iframe'), null);

  // Clicking the placeholder button wakes the iframe and focuses it once ready.
  const resumeBtn = card.querySelector('.whale-ui-placeholder-btn');
  resumeBtn.listeners.get('click')[0]();
  const wokenByClick = card.querySelector('iframe');
  assert.ok(wokenByClick);
  let focusCalls = 0;
  wokenByClick.focus = () => { focusCalls += 1; };
  dispatchViewerMessage(wokenByClick, instanceId, { type: 'ready' });
  assert.equal(focusCalls, 1);
  assert.deepEqual(wokenByClick.postedMessages[0].msg.state, {
    format: 'whale-ui-state',
    version: 1,
    values: { $zoom: 12 },
  });

  // Hibernate again and wake via keyboard focus on the placeholder button.
  io.trigger(card, false);
  assert.equal(card.querySelector('iframe'), null);
  const resumeBtnAgain = card.querySelector('.whale-ui-placeholder-btn');
  resumeBtnAgain.listeners.get('focus')[0]();
  const wokenByFocus = card.querySelector('iframe');
  assert.ok(wokenByFocus);
  let focusCalls2 = 0;
  wokenByFocus.focus = () => { focusCalls2 += 1; };
  dispatchViewerMessage(wokenByFocus, instanceId, { type: 'ready' });
  assert.equal(focusCalls2, 1);
});

test('never hibernates cards that are streaming, focused, or have pending host actions or resource requests', async () => {
  const io = installMockIntersectionObserver();
  const card = whaleUiCardNode({
    cardKey: 'tool:guarded',
    language: 'whale-ui',
    program: 'Title("Guarded")',
    streaming: true,
  });
  const instanceId = 'sess-1:tool:guarded';
  const iframe = card.querySelector('iframe');
  dispatchViewerMessage(iframe, instanceId, { type: 'ready' });

  // 1. Streaming card must NOT hibernate off-screen.
  io.trigger(card, false);
  assert.equal(card.querySelector('iframe'), iframe);
  assert.equal(card.dataset.hibernated, undefined);

  // Settling streaming while still off-screen allows hibernation.
  whaleUiCardNode({
    cardKey: 'tool:guarded',
    language: 'whale-ui',
    program: 'Title("Guarded")',
    streaming: false,
  });
  assert.equal(card.querySelector('iframe'), null);
  assert.equal(card.dataset.hibernated, 'true');

  // 2. Focused card (document.activeElement === iframe) must NOT hibernate.
  io.trigger(card, true);
  const liveIframe = card.querySelector('iframe');
  assert.ok(liveIframe);
  dispatchViewerMessage(liveIframe, instanceId, { type: 'ready' });
  env.doc.activeElement = liveIframe;
  io.trigger(card, false);
  assert.equal(card.querySelector('iframe'), liveIframe);
  env.doc.activeElement = null;

  // Focus event also protects until blur reconciles.
  io.trigger(card, true);
  liveIframe.listeners.get('focus')[0]();
  io.trigger(card, false);
  assert.equal(card.querySelector('iframe'), liveIframe);
  liveIframe.listeners.get('blur')[0]();
  assert.equal(card.querySelector('iframe'), null);

  // 3. Pending host action request protects card until response is delivered.
  io.trigger(card, true);
  const actionIframe = card.querySelector('iframe');
  assert.ok(actionIframe);
  dispatchViewerMessage(actionIframe, instanceId, { type: 'ready' });
  let resolveAction;
  const actionClient = {
    hostRpc: (name) => {
      if (name !== 'session.prompt') return Promise.resolve({ ok: true, value: { items: [], events: [] } });
      return new Promise((resolve) => { resolveAction = resolve; });
    },
  };
  Object.assign(state, {
    transport: 'chisacode',
    chisacode: { client: actionClient },
    connPhase: 'online',
    pendingApprovals: [],
    sessions: [{ sessionId: 'sess-1' }],
    attachments: [],
    sendBusy: false,
    promptIdentity: null,
  });
  dispatchViewerMessage(actionIframe, instanceId, {
    type: 'action',
    requestId: 'act-pending-1',
    action: 'assistant',
    message: 'run',
  });
  io.trigger(card, false);
  assert.equal(card.querySelector('iframe'), actionIframe, 'pending host action must prevent hibernation');
  resolveAction({ ok: true, value: { accepted: true } });
  await new Promise((resolve) => setImmediate(resolve));
  assert.ok(actionIframe.postedMessages.some((m) => m.msg.type === 'action-response' && m.msg.requestId === 'act-pending-1'));
  assert.equal(card.querySelector('iframe'), null, 'off-screen card should hibernate once pending action settles');

  // 4. Pending resource request protects card until response is delivered.
  io.trigger(card, true);
  const resIframe = card.querySelector('iframe');
  assert.ok(resIframe);
  dispatchViewerMessage(resIframe, instanceId, { type: 'ready' });
  const pendingFetches = [];
  globalThis.fetch = /** @type {any} */ (() => new Promise((resolve) => { pendingFetches.push(resolve); }));
  dispatchViewerMessage(resIframe, instanceId, {
    type: 'resource',
    requestId: 'res-pending-1',
    path: '/api/wiki',
    query: { title: 'Blue whale hibernation test' },
  });
  io.trigger(card, false);
  assert.equal(card.querySelector('iframe'), resIframe, 'pending resource request must prevent hibernation');
  assert.equal(pendingFetches.length, 2);
  for (const resolveFetch of pendingFetches) {
    resolveFetch({ ok: true, json: async () => ({ coordinates: { lat: 35, lon: 139 }, items: [] }) });
  }
  await new Promise((resolve) => setImmediate(resolve));
  await new Promise((resolve) => setImmediate(resolve));
  assert.ok(resIframe.postedMessages.some((m) => m.msg.type === 'resource-response' && m.msg.requestId === 'res-pending-1'));
  assert.equal(card.querySelector('iframe'), null, 'off-screen card should hibernate once resource request settles');
});

test('LRU cap bounds active iframes while prioritizing recently interacted and protected cards', () => {
  installMockIntersectionObserver();
  const cards = [];
  for (let i = 1; i <= WHALE_UI_MAX_ACTIVE_FRAMES; i += 1) {
    const card = whaleUiCardNode({
      cardKey: `tool:lru-${i}`,
      language: 'whale-ui',
      program: `Title("Card ${i}")`,
      streaming: i === 3,
    });
    const iframe = card.querySelector('iframe');
    const instanceId = `sess-1:tool:lru-${i}`;
    dispatchViewerMessage(iframe, instanceId, { type: 'ready' });
    dispatchViewerMessage(iframe, instanceId, { type: 'height', height: 200 + i * 20 });
    cards.push({ i, card, instanceId });
  }
  const activeCount = () => cards.filter((c) => c.card.querySelector('iframe') !== null).length;
  assert.equal(activeCount(), WHALE_UI_MAX_ACTIVE_FRAMES);

  // User interacts with Card 1 -> promotes Card 1 to MRU.
  const card1Iframe = cards[0].card.querySelector('iframe');
  dispatchViewerMessage(card1Iframe, cards[0].instanceId, {
    type: 'state',
    state: { format: 'whale-ui-state', version: 1, values: { $pinned: 'yes' } },
  });

  // Focus Card 2 (Card 3 is already streaming) -> both are protected from LRU eviction.
  env.doc.activeElement = cards[1].card.querySelector('iframe');

  // Mount Card 7 -> Card 4 (oldest unprotected & not recently interacted) is evicted with height preserved.
  const card7 = whaleUiCardNode({
    cardKey: 'tool:lru-7',
    language: 'whale-ui',
    program: 'Title("Card 7")',
    streaming: false,
  });
  cards.push({ i: 7, card: card7, instanceId: 'sess-1:tool:lru-7' });
  assert.equal(activeCount(), WHALE_UI_MAX_ACTIVE_FRAMES);
  assert.ok(cards[0].card.querySelector('iframe'), 'recently interacted Card 1 must stay live');
  assert.ok(cards[1].card.querySelector('iframe'), 'focused Card 2 must stay live');
  assert.ok(cards[2].card.querySelector('iframe'), 'streaming Card 3 must stay live');
  assert.equal(cards[3].card.querySelector('iframe'), null, 'oldest eligible Card 4 must be evicted');
  assert.equal(cards[3].card.dataset.hibernated, 'true');
  assert.equal(cards[3].card.querySelector('.whale-ui-preview').style.height, '280px');

  // Mount Card 8 -> Card 5 is evicted next.
  const card8 = whaleUiCardNode({
    cardKey: 'tool:lru-8',
    language: 'whale-ui',
    program: 'Title("Card 8")',
    streaming: false,
  });
  cards.push({ i: 8, card: card8, instanceId: 'sess-1:tool:lru-8' });
  assert.equal(activeCount(), WHALE_UI_MAX_ACTIVE_FRAMES);
  assert.equal(cards[4].card.querySelector('iframe'), null, 'next oldest eligible Card 5 must be evicted');

  // Clicking Card 4's placeholder wakes Card 4 and evicts Card 6 to maintain the LRU cap.
  cards[3].card.querySelector('.whale-ui-placeholder-btn').listeners.get('click')[0]();
  assert.ok(cards[3].card.querySelector('iframe'), 'woken Card 4 must mount an iframe');
  assert.equal(cards[5].card.querySelector('iframe'), null, 'Card 6 must be evicted to maintain active cap');
  assert.equal(activeCount(), WHALE_UI_MAX_ACTIVE_FRAMES);
});

test('parent-document focusin and window focus hibernate an off-screen iframe after focus leaves without iframe blur', () => {
  const io = installMockIntersectionObserver();
  const card = whaleUiCardNode({
    cardKey: 'tool:sandbox-focus-exit',
    language: 'whale-ui',
    program: 'Title("Sandboxed Card")',
    streaming: false,
  });
  const instanceId = 'sess-1:tool:sandbox-focus-exit';
  const iframe = card.querySelector('iframe');
  const previewWrap = card.querySelector('.whale-ui-preview');
  assert.ok(iframe);
  dispatchViewerMessage(iframe, instanceId, { type: 'ready' });
  dispatchViewerMessage(iframe, instanceId, { type: 'height', height: 340 });

  // Simulate Chromium clicking inside a sandboxed iframe: document.activeElement === iframe,
  // no iframe focus/blur events fire on parent.
  env.doc.activeElement = iframe;
  io.trigger(card, false);
  assert.equal(card.querySelector('iframe'), iframe, 'focused off-screen iframe must stay alive');
  assert.equal(card.dataset.hibernated, undefined);

  // Moving focus to #draft in parent document fires focusin without firing blur on iframe.
  const draft = env.doc.getElementById('draft');
  env.doc.activeElement = draft;
  env.doc.dispatchEvent({ type: 'focusin', target: draft });
  assert.equal(card.querySelector('iframe'), null, 'off-screen iframe must hibernate when parent receives focusin');
  assert.equal(card.dataset.hibernated, 'true');
  assert.equal(previewWrap.style.height, '340px');

  // Also verify window focus (e.g. clicking non-focusable parent background -> activeElement = body) reconciles.
  io.trigger(card, true);
  const wokenIframe = card.querySelector('iframe');
  assert.ok(wokenIframe);
  dispatchViewerMessage(wokenIframe, instanceId, { type: 'ready' });
  env.doc.activeElement = wokenIframe;
  io.trigger(card, false);
  assert.equal(card.querySelector('iframe'), wokenIframe);

  env.doc.activeElement = env.doc.body;
  env.win.dispatchEvent({ type: 'focus' });
  assert.equal(card.querySelector('iframe'), null, 'off-screen iframe must hibernate when window regains focus');
  assert.equal(card.dataset.hibernated, 'true');
});

const flushImageMicrotasks = () => new Promise((resolve) => setTimeout(resolve, 0));

function setupImageSession(t, { sessionId = 'sess-img-1', hostRpc }) {
  const saved = {
    chisacode: state.chisacode,
    cloud: state.cloud,
    sessionId: state.sessionId,
    epoch: state.sessionEpoch,
    lightbox: state.lightbox,
  };
  const calls = [];
  const client = {
    async hostRpc(method, payload) {
      calls.push({ method, payload });
      return hostRpc(method, payload, calls.length);
    },
  };
  state.chisacode = { client };
  state.cloud = null;
  state.sessionId = sessionId;
  state.lightbox = null;
  attachmentReads.clear();
  t.after(() => {
    state.chisacode = saved.chisacode;
    state.cloud = saved.cloud;
    state.sessionId = saved.sessionId;
    state.sessionEpoch = saved.epoch;
    state.lightbox = saved.lightbox;
    attachmentReads.clear();
  });
  return { calls };
}

test('logRowNode loads history image via nested session.attachment ref and opens lightbox on click', async (t) => {
  const ref = { attachmentId: 'sha256:img1', mediaType: 'image/png', bytes: 134, width: 32, height: 32 };
  const base64 = 'iVBORw0KGgo=';
  const { calls } = setupImageSession(t, {
    sessionId: 'sess-img-1',
    hostRpc: async (method, payload) => {
      assert.equal(method, 'session.attachment');
      return { ok: true, value: { attachment: payload.attachment, data: base64 } };
    },
  });
  const lightboxRenders = [];
  const off = onAppEvent(AppEvents.RENDER_LIGHTBOX, () => lightboxRenders.push(1));
  t.after(off);

  const rows = foldEvents([{
    event: {
      type: 'user/message',
      seq: 1,
      data: {
        source: { kind: 'user' },
        content: [{ type: 'image', attachment: ref }, { type: 'text', text: '看图' }],
      },
    },
  }]);
  const node = logRowNode(rows[0]);
  const btn = node.querySelector('.bubble-image-btn');
  assert.ok(btn);
  assert.equal(btn.disabled, true);
  const img = btn.querySelector('img');
  assert.equal(img.classList.contains('is-loading'), true);

  await flushImageMicrotasks();
  assert.deepEqual(calls, [{ method: 'session.attachment', payload: { sessionId: 'sess-img-1', attachment: ref } }]);
  assert.equal(Object.hasOwn(calls[0].payload, 'attachmentId'), false, 'must not send flat attachmentId');
  assert.equal(img.src, `data:image/png;base64,${base64}`);
  assert.equal(img.classList.contains('is-loading'), false);
  assert.equal(btn.disabled, false);
  assert.equal(node.querySelector('.image-failed'), null);

  btn.click();
  assert.deepEqual(state.lightbox, { mediaType: 'image/png', data: base64 });
  assert.equal(lightboxRenders.length, 1);

  logRowNode(rows[0]);
  assert.equal(calls.length, 1, 'settled read is reused within the same open session');
});

test('logRowNode wraps flat image fields into a nested attachment request object', async (t) => {
  const { calls } = setupImageSession(t, {
    hostRpc: async (_method, payload) => ({ ok: true, value: { attachment: payload.attachment, data: 'aGk=' } }),
  });
  const row = {
    id: 'u-flat',
    role: 'user',
    text: '',
    images: [{ mediaType: 'image/png', data: '', attachmentId: 'att-flat', bytes: 88, width: 8, height: 9 }],
  };
  const node = logRowNode(row);
  await flushImageMicrotasks();
  assert.deepEqual(calls, [{
    method: 'session.attachment',
    payload: {
      sessionId: 'sess-img-1',
      attachment: { attachmentId: 'att-flat', mediaType: 'image/png', bytes: 88, width: 8, height: 9 },
    },
  }]);
  assert.equal(node.querySelector('img').src, 'data:image/png;base64,aGk=');
});

test('logRowNode renders legacy inline base64 images without session.attachment RPC', async (t) => {
  const { calls } = setupImageSession(t, {
    hostRpc: async () => { throw new Error('inline images must not call hostRpc'); },
  });
  const rows = foldEvents([{
    event: {
      type: 'user/message',
      seq: 2,
      data: { source: { kind: 'user' }, content: [{ type: 'image', mediaType: 'image/jpeg', data: 'aGk=' }] },
    },
  }]);
  const node = logRowNode(rows[0]);
  const btn = node.querySelector('.bubble-image-btn');
  assert.ok(btn);
  assert.equal(btn.disabled, false);
  assert.equal(btn.querySelector('img').src, 'data:image/jpeg;base64,aGk=');
  await flushImageMicrotasks();
  assert.equal(calls.length, 0);
  btn.click();
  assert.deepEqual(state.lightbox, { mediaType: 'image/jpeg', data: 'aGk=' });
});

test('logRowNode keeps rejected or invalid attachment reads in error placeholder without lightbox', async (t) => {
  t.mock.method(console, 'warn', () => {});
  const ref = { attachmentId: 'sha256:bad', mediaType: 'image/png', bytes: 12, width: 2, height: 2 };
  const scenarios = [
    { name: 'host rejects', reply: () => ({ ok: false, error: { code: 'session/attachment-invalid', message: 'digest mismatch' } }), calls: 1 },
    { name: 'mismatched attachmentId', reply: () => ({ ok: true, value: { attachment: { ...ref, attachmentId: 'sha256:other' }, data: 'aGk=' } }), calls: 1 },
    { name: 'empty data', reply: () => ({ ok: true, value: { attachment: ref, data: '' } }), calls: 1 },
  ];
  for (const scenario of scenarios) {
    await t.test(scenario.name, async (st) => {
      const { calls } = setupImageSession(st, { hostRpc: async () => scenario.reply() });
      const row = { id: `u-${scenario.name}`, role: 'user', text: '', images: [{ mediaType: 'image/png', data: '', attachmentId: ref.attachmentId, attachment: { ...ref } }] };
      const node = logRowNode(row);
      await flushImageMicrotasks();
      assert.equal(node.querySelector('.bubble-image-btn'), null);
      const failed = node.querySelector('.image-failed');
      assert.ok(failed);
      assert.equal(failed.textContent, '图片无法读取，请重试。');
      assert.equal(state.lightbox, null);

      const rerun = logRowNode(row);
      await flushImageMicrotasks();
      assert.equal(calls.length, scenario.calls, 'failed read must not re-request on every render');
      assert.ok(rerun.querySelector('.image-failed'));
    });
  }
});

test('logRowNode errors on reference-less non-inline images without issuing RPC', async (t) => {
  t.mock.method(console, 'warn', () => {});
  const { calls } = setupImageSession(t, { hostRpc: async () => ({ ok: true, value: {} }) });
  const node = logRowNode({ id: 'u-no-ref', role: 'user', text: '', images: [{ mediaType: 'image/png', data: '' }] });
  await flushImageMicrotasks();
  assert.equal(calls.length, 0);
  const failed = node.querySelector('.image-failed');
  assert.ok(failed);
  assert.equal(failed.textContent, '图片无法读取，请重试。');
  assert.equal(state.lightbox, null);
});

test('logRowNode isolates late session.attachment results across session switches and A-B-A epochs', async (t) => {
  const pending = [];
  const ref = { attachmentId: 'sha256:shared', mediaType: 'image/png', bytes: 20, width: 4, height: 5 };
  const { calls } = setupImageSession(t, {
    sessionId: 'sess-a',
    hostRpc: (_method, payload) => new Promise((resolve) => pending.push({ sessionId: payload.sessionId, resolve })),
  });
  const row = { id: 'u-shared', role: 'user', text: '', images: [{ mediaType: 'image/png', data: '', attachmentId: ref.attachmentId, attachment: { ...ref } }] };

  const nodeA1 = logRowNode(row);
  assert.equal(pending.length, 1);

  state.sessionId = 'sess-b';
  state.sessionEpoch += 1;
  attachmentReads.clear();
  const nodeB = logRowNode(row);
  assert.equal(pending.length, 2);

  pending[1].resolve({ ok: true, value: { attachment: ref, data: 'Qg==' } });
  await flushImageMicrotasks();
  assert.equal(nodeB.querySelector('img').src, 'data:image/png;base64,Qg==');

  pending[0].resolve({ ok: true, value: { attachment: ref, data: 'QQ==' } });
  await flushImageMicrotasks();
  assert.equal(nodeB.querySelector('img').src, 'data:image/png;base64,Qg==', 'late session A read must not overwrite session B');
  assert.equal(nodeA1.querySelector('img').src, '', 'detached session A1 node must not be mutated');
  assert.equal(nodeA1.querySelector('.bubble-image-btn').disabled, true);
  assert.equal(state.lightbox, null);

  state.sessionId = 'sess-a';
  state.sessionEpoch += 1;
  attachmentReads.clear();
  const nodeA2 = logRowNode(row);
  assert.equal(pending.length, 3, 'reopened session issues its own fresh read');
  pending[2].resolve({ ok: true, value: { attachment: ref, data: 'QQ==' } });
  await flushImageMicrotasks();
  assert.equal(nodeA2.querySelector('img').src, 'data:image/png;base64,QQ==');
  assert.equal(nodeA1.querySelector('img').src, '', 'A1 node still ignored after A-B-A epoch change');
  assert.deepEqual(calls.map((c) => c.payload.sessionId), ['sess-a', 'sess-b', 'sess-a']);
});
