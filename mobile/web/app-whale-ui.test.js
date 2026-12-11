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
      const walk = (node) => {
        for (const child of node.children || []) {
          if (child.nodeType === 1) {
            if (child.tagName === selector.toUpperCase()) out.push(child);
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
    createTextNode(text) {
      return { nodeType: 3, textContent: String(text), children: [], childNodes: [], parentNode: null };
    },
    addEventListener() {},
    removeEventListener() {},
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
  if (savedGlobals.navigatorDescriptor) {
    Object.defineProperty(globalThis, 'navigator', savedGlobals.navigatorDescriptor);
  }
}

installGlobals();
const whaleUiMod = await import('./app/whale-ui.js');
const contextMod = await import('./app/context.js?v=20261117-app-split');

const {
  buildWhaleUiCapabilities,
  broadcastWhaleUiTheme,
  resetWhaleUiCards,
  whaleUiCardNode,
} = whaleUiMod;
const { state, store } = contextMod;

beforeEach(() => {
  installGlobals();
  resetWhaleUiCards();
  state.sessionId = 'sess-1';
  store.scheme = 'light';
  env.nav.language = 'zh-CN';
  env.nav.onLine = true;
});

afterEach(() => {
  resetWhaleUiCards();
  restoreGlobals();
});

after(() => {
  restoreGlobals();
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
