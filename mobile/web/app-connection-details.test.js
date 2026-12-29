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
      this.disabled = false;
      this.value = '';
      this.type = '';
      this.title = '';
      this.placeholder = '';
      this.rows = 0;
      this.isConnected = true;
      this.scrollTop = 0;
      this.scrollHeight = 48;
      this.scrollWidth = 0;
      this.clientWidth = 390;
    }

    get className() {
      return this._className;
    }

    set className(val) {
      this._className = String(val || '');
      this.classList._syncFromString(this._className);
    }

    appendChild(child) {
      if (child !== null && child !== undefined) {
        this.append(child);
      }
      return child;
    }

    append(...nodes) {
      for (const n of nodes) {
        if (n === null || n === undefined) continue;
        const child = typeof n === 'string' ? this.ownerDocument.createTextNode(n) : n;
        child.parentNode = this;
        this.children.push(child);
      }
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

    getAttribute(k) {
      return this.attributes.has(k) ? this.attributes.get(k) : null;
    }

    setAttribute(k, v) {
      this.attributes.set(k, String(v));
      if (k === 'class') this.className = String(v);
    }

    removeAttribute(k) {
      this.attributes.delete(k);
    }

    hasAttribute(k) {
      return this.attributes.has(k);
    }

    toggleAttribute(k, force) {
      const want = force === undefined ? !this.attributes.has(k) : Boolean(force);
      if (want) this.attributes.set(k, '');
      else this.attributes.delete(k);
      return want;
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

    dispatchEvent(event) {
      const type = typeof event === 'string' ? event : event?.type;
      for (const fn of [...(this.listeners.get(type) || [])]) fn(event);
      return true;
    }

    click() {
      this.dispatchEvent({ type: 'click', target: this, preventDefault() {}, stopPropagation() {} });
    }

    querySelectorAll(selector) {
      const out = [];
      const cls = selector.startsWith('.') ? selector.slice(1) : null;
      const walk = (node) => {
        for (const child of node.children || []) {
          if (child.nodeType === 1) {
            if ((cls && child.classList.contains(cls)) || (!cls && child.tagName === selector.toUpperCase())) {
              out.push(child);
            }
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

    closest() {
      return null;
    }

    contains() {
      return false;
    }

    cloneNode() {
      const copy = new FakeElement(this.tagName, this.ownerDocument);
      copy.textContent = this.textContent;
      copy.className = this.className;
      return copy;
    }
  }

  class FakeResizeObserver {
    observe() {}
    unobserve() {}
    disconnect() {}
  }

  const location = {
    origin: 'https://wisle.test',
    pathname: '/',
    search: '',
    hash: '',
  };

  const win = {
    location,
    innerHeight: 800,
    innerWidth: 390,
    visualViewport: { height: 800, width: 390, offsetTop: 0, offsetLeft: 0, addEventListener() {}, removeEventListener() {} },
    history: { state: null, replaceState() {}, pushState() {}, back() {} },
    ResizeObserver: FakeResizeObserver,
    matchMedia() {
      return { matches: false, addEventListener() {}, removeEventListener() {} };
    },
    getComputedStyle() {
      return { paddingTop: '0', paddingLeft: '0', paddingBottom: '0', paddingRight: '0' };
    },
    requestAnimationFrame() {
      return 1;
    },
    cancelAnimationFrame() {},
    addEventListener() {},
    removeEventListener() {},
    dispatchEvent() {
      return true;
    },
  };

  const byId = new Map();
  const doc = {
    defaultView: win,
    title: 'Wisle',
    visibilityState: 'visible',
    activeElement: null,
    getElementById(id) {
      if (!byId.has(id)) byId.set(id, new FakeElement('div', doc, id));
      return byId.get(id);
    },
    createElement(tag) {
      return new FakeElement(tag, doc);
    },
    createElementNS(ns, tag) {
      const node = new FakeElement(tag, doc);
      node.namespaceURI = ns;
      return node;
    },
    createTextNode(text) {
      return {
        nodeType: 3,
        textContent: String(text),
        children: [],
        childNodes: [],
        parentNode: null,
      };
    },
    addEventListener() {},
    removeEventListener() {},
  };
  doc.documentElement = new FakeElement('html', doc);
  doc.body = new FakeElement('body', doc);

  const localStorage = createFakeStorage();

  return { win, doc, localStorage, location };
}

function findNodes(root, predicate, out = []) {
  if (!root || typeof root !== 'object') return out;
  if (predicate(root)) out.push(root);
  if (Array.isArray(root.children)) {
    for (const child of root.children) findNodes(child, predicate, out);
  }
  return out;
}

const env = createFakeEnv();
const savedGlobals = {
  window: globalThis.window,
  document: globalThis.document,
  localStorage: globalThis.localStorage,
  location: globalThis.location,
  requestAnimationFrame: globalThis.requestAnimationFrame,
  cancelAnimationFrame: globalThis.cancelAnimationFrame,
};

function installGlobals() {
  globalThis.window = /** @type {any} */ (env.win);
  globalThis.document = /** @type {any} */ (env.doc);
  globalThis.localStorage = /** @type {any} */ (env.localStorage);
  globalThis.location = /** @type {any} */ (env.location);
  globalThis.requestAnimationFrame = env.win.requestAnimationFrame;
  globalThis.cancelAnimationFrame = env.win.cancelAnimationFrame;
}

function restoreGlobals() {
  globalThis.window = savedGlobals.window;
  globalThis.document = savedGlobals.document;
  globalThis.localStorage = savedGlobals.localStorage;
  globalThis.location = savedGlobals.location;
  globalThis.requestAnimationFrame = savedGlobals.requestAnimationFrame;
  globalThis.cancelAnimationFrame = savedGlobals.cancelAnimationFrame;
}

installGlobals();
const detailsMod = await import('./app/connection-details.js');
const contextMod = await import('./app/context.js?v=20261117-app-split');
const chromeMod = await import('./app/chrome.js?v=20261117-app-split');
const sessionMod = await import('./chisacode/session.js');

const { renderConnectionDetailsPane, renderCustomRelayServersSection } = detailsMod;
const { connBanner, options, state } = contextMod;
const { renderConnBanner, setToast } = chromeMod;
const { loadCustomIceServers, saveCustomIceServers } = sessionMod;

beforeEach(() => {
  installGlobals();
  env.localStorage.clear();
  options.replaceChildren();
  setToast('');
  state.gitBusy = false;
  state.gitToast = '';
  state.toastTone = 'info';
  state.toastActions = [];
});

afterEach(() => {
  setToast('');
  options.replaceChildren();
  env.localStorage.clear();
  restoreGlobals();
});

after(() => {
  restoreGlobals();
});

test('renderCustomRelayServersSection formats initial custom ICE servers and saves valid STUN/TURN lines', () => {
  saveCustomIceServers([
    { urls: 'stun:stun.cloudflare.com:3478' },
    { urls: 'turn:turn.example.com:3478?transport=tcp', username: 'alice', credential: 'secret' },
  ]);

  let refreshCount = 0;
  renderCustomRelayServersSection(() => { refreshCount += 1; });

  const textarea = findNodes(options, (n) => n.tagName === 'TEXTAREA')[0];
  assert.ok(textarea);
  assert.equal(
    textarea.value,
    'stun:stun.cloudflare.com:3478\nturn:turn.example.com:3478?transport=tcp | alice | secret',
  );

  const saveBtn = findNodes(options, (n) => n.tagName === 'BUTTON' && n.textContent === '保存配置')[0];
  assert.ok(saveBtn);

  textarea.value = 'stun:stun.l.google.com:19302\nturn:relay.example.com:3478 | bob | pw123';
  saveBtn.click();

  assert.equal(refreshCount, 1);
  assert.equal(state.toastTone, 'success');
  assert.equal(state.gitToast, '已保存 2 条自定义网络服务器，下次连接生效');
  assert.deepEqual(loadCustomIceServers(), [
    { urls: 'stun:stun.l.google.com:19302' },
    { urls: 'turn:relay.example.com:3478', username: 'bob', credential: 'pw123' },
  ]);
});

test('renderCustomRelayServersSection restores defaults when saving empty input and reports errors on invalid lines', () => {
  saveCustomIceServers([{ urls: 'stun:stun.cloudflare.com:3478' }]);

  let refreshCount = 0;
  renderCustomRelayServersSection(() => { refreshCount += 1; });

  const textarea = findNodes(options, (n) => n.tagName === 'TEXTAREA')[0];
  const saveBtn = findNodes(options, (n) => n.tagName === 'BUTTON' && n.textContent === '保存配置')[0];

  // Invalid input shows operationError with jargon-free fallback and does not refresh or overwrite stored config.
  textarea.value = 'http://not-stun.example.com:3478';
  saveBtn.click();

  assert.equal(refreshCount, 0);
  assert.equal(state.toastTone, 'error');
  assert.equal(state.gitToast, '服务器地址格式无效，请检查后重试');
  assert.deepEqual(loadCustomIceServers(), [{ urls: 'stun:stun.cloudflare.com:3478' }]);

  // Empty input restores defaults.
  textarea.value = '   \n  ';
  saveBtn.click();

  assert.equal(refreshCount, 1);
  assert.equal(state.toastTone, 'success');
  assert.equal(state.gitToast, '已恢复默认网络服务器，下次连接生效');
  assert.deepEqual(loadCustomIceServers(), []);
});

test('renderCustomRelayServersSection handles 恢复默认 for both success and storage-error paths', () => {
  saveCustomIceServers([{ urls: 'stun:stun.cloudflare.com:3478' }]);

  let refreshCount = 0;
  renderCustomRelayServersSection(() => { refreshCount += 1; });

  const textarea = findNodes(options, (n) => n.tagName === 'TEXTAREA')[0];
  const resetBtn = findNodes(options, (n) => n.tagName === 'BUTTON' && n.textContent === '恢复默认')[0];
  assert.ok(resetBtn);

  resetBtn.click();
  assert.equal(textarea.value, '');
  assert.equal(refreshCount, 1);
  assert.equal(state.toastTone, 'success');
  assert.equal(state.gitToast, '已恢复默认网络服务器，下次连接生效');
  assert.deepEqual(loadCustomIceServers(), []);

  // Storage failure path on 恢复默认 shows operationError and does not call onRefresh.
  const origRemove = env.localStorage.removeItem;
  env.localStorage.removeItem = () => {
    throw new Error('storage locked');
  };
  try {
    textarea.value = 'stun:stun.cloudflare.com:3478';
    resetBtn.click();
    assert.equal(refreshCount, 1);
    assert.equal(state.toastTone, 'error');
    assert.equal(state.gitToast, '无法清除自定义网络服务器配置，请重试。');
    assert.equal(textarea.value, 'stun:stun.cloudflare.com:3478');
  } finally {
    env.localStorage.removeItem = origRemove;
  }
});

test('renderConnectionDetailsPane renders online shared PCs in cloud mode and renderConnBanner handles peer-offline', () => {
  const mchMac = 'mch_0123456789abcdef0123456789abcdef';
  state.transport = 'cloud';
  state.connected = true;
  state.connPhase = 'online';
  state.hostName = 'Personal Hub';
  state.offlinePeerBanner = {
    machineId: mchMac,
    hostName: 'MacBook Pro',
    message: '设备 MacBook Pro 已离线，重新上线后会自动恢复连接。',
  };
  state.cloud = {
    spaceId: 'sp-hub',
    spaceName: 'Personal Hub',
    serverOrigin: 'https://cloud.example.com',
    serverDisplayName: 'Wisle Cloud',
    role: 'owner',
    spaces: [{ id: 'sp-hub', name: 'Personal Hub', kind: 'personal', role: 'owner' }],
    devices: [
      { deviceId: 'dev-1', machineId: mchMac, name: 'MacBook Pro', platform: 'darwin', online: true, cloudShareEnabled: true },
      { deviceId: 'dev-2', machineId: 'mch_ffffffffffffffffffffffffffffffff', name: 'Offline PC', platform: 'win32', online: false, cloudShareEnabled: true },
    ],
  };

  renderConnectionDetailsPane({ onLogout: () => {} });
  const textNodes = findNodes(options, (n) => Boolean(n.textContent)).map((n) => n.textContent).join(' | ');
  assert.match(textNodes, /同账号在线共享设备（1 台在线）/);
  assert.match(textNodes, /MacBook Pro/);
  assert.doesNotMatch(textNodes, /Offline PC/);
  assert.match(textNodes, /1 台设备在线共享/);

  // Non-destructive peer-offline banner renders while cloud gateway itself stays online.
  renderConnBanner();
  assert.equal(connBanner.classList.contains('hidden'), false);
  assert.equal(connBanner.dataset.phase, 'peer-offline');
  assert.equal(connBanner.children[0]?.textContent, '设备 MacBook Pro 已离线，重新上线后会自动恢复连接。');

  state.offlinePeerBanner = null;
  state.cloud = null;
  state.transport = '';
  state.connected = false;
  renderConnBanner();
  assert.equal(connBanner.classList.contains('hidden'), true);
});

