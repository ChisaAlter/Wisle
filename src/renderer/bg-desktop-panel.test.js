'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');

const baseSnapshot = {
  platform: 'win32',
  binaryAvailable: true,
  enabled: true,
  supported: true,
  unsupportedReason: '',
  phase: 'idle',
  authMode: 'credui',
  windowMode: 'pip',
  childSessionId: null,
  hostLocked: false,
  lastError: '',
  precheck: null,
  events: [],
};

function createBgPanelHarness({ getStateImpl, sendCommandImpl, locale = 'zh', shellI18n = null }) {
  class FakeElement {
    constructor(tag, id = '') {
      this.tagName = tag.toUpperCase();
      this.id = id;
      this.hidden = id === 'error-banner' || id === 'reason-list';
      this.disabled = false;
      this.checked = false;
      this.value = '';
      this.className = '';
      this.dataset = {};
      this.style = {};
      this.children = [];
      this.parentNode = null;
      this._text = '';
      this.attrs = new Map();
      this.listeners = new Map();
    }
    set textContent(v) {
      this._text = String(v);
      for (const c of this.children) c.parentNode = null;
      this.children = [];
    }
    get textContent() {
      if (this.children.length) {
        return this.children.map((c) => c.textContent).join('');
      }
      return this._text;
    }
    toggleAttribute(k, on) { if (on) this.attrs.set(k, ''); else this.attrs.delete(k); }
    addEventListener(type, fn) {
      if (!this.listeners.has(type)) this.listeners.set(type, []);
      this.listeners.get(type).push(fn);
    }
    click() {
      for (const fn of this.listeners.get('click') || []) fn({ preventDefault() {} });
    }
    append(...nodes) {
      for (const n of nodes) {
        n.parentNode = this;
        this.children.push(n);
      }
    }
    prepend(...nodes) {
      for (const n of nodes.reverse()) {
        n.parentNode = this;
        this.children.unshift(n);
      }
    }
    replaceChildren(...nodes) {
      this._text = '';
      for (const c of this.children) c.parentNode = null;
      this.children = [];
      for (const n of nodes) {
        n.parentNode = this;
        this.children.push(n);
      }
    }
    remove() {
      if (!this.parentNode) return;
      const idx = this.parentNode.children.indexOf(this);
      if (idx >= 0) this.parentNode.children.splice(idx, 1);
      this.parentNode = null;
    }
  }
  class FakeButtonElement extends FakeElement {}
  class FakeInputElement extends FakeElement {}
  class FakeSelectElement extends FakeElement {}

  const elements = new Map();
  const make = (tag, id = '') => {
    const Cls = tag === 'button' ? FakeButtonElement
      : tag === 'input' ? FakeInputElement
      : tag === 'select' ? FakeSelectElement
      : FakeElement;
    const node = new Cls(tag, id);
    if (id) elements.set(id, node);
    return node;
  };

  for (const [tag, id] of [
    ['span', 'phase-badge'],
    ['section', 'error-banner'],
    ['span', 'session-meta'],
    ['select', 'auth-select'],
    ['dl', 'precheck-facts'],
    ['ul', 'reason-list'],
    ['ul', 'event-list'],
    ['input', 'chk-suppress-min'],
    ['input', 'chk-allow-ts'],
    ['button', 'btn-precheck'],
    ['button', 'btn-enable'],
    ['button', 'btn-restore'],
    ['button', 'btn-start'],
    ['button', 'btn-stop'],
    ['button', 'btn-vis-pip'],
    ['button', 'btn-vis-normal'],
    ['button', 'btn-vis-hidden'],
    ['button', 'btn-focus'],
  ]) {
    make(tag, id);
  }

  const doc = {
    documentElement: make('html'),
    body: make('body'),
    getElementById: (id) => elements.get(id) || null,
      createElement: (tag) => make(tag),
      querySelectorAll: (selector) => selector === '[data-i18n]' ? [] : [],
    createTextNode: (text) => {
      const node = make('#text');
      node.textContent = text;
      return node;
    },
  };

  const win = {
    location: { search: `?locale=${locale}` },
    dshBgDesktopPanel: {
      getState: getStateImpl,
      sendCommand: sendCommandImpl,
      close: () => {},
      onState: () => () => {},
      onTheme: () => () => {},
      shellI18n,
    },
  };
  const sandbox = {
    window: win,
    document: doc,
    console,
    URLSearchParams,
    HTMLButtonElement: FakeButtonElement,
    HTMLInputElement: FakeInputElement,
    HTMLSelectElement: FakeSelectElement,
  };
  vm.runInNewContext(fs.readFileSync(path.join(__dirname, 'ipc-resilience.js'), 'utf8'), sandbox);
  vm.runInNewContext(fs.readFileSync(path.join(__dirname, 'bg-desktop-panel.js'), 'utf8'), sandbox);

  return { elements, win };
}

test('bg-desktop-panel #event-list is keyboard-focusable and labeled by its heading', () => {
  const html = fs.readFileSync(path.join(__dirname, 'bg-desktop-panel.html'), 'utf8');
  const css = fs.readFileSync(path.join(__dirname, 'bg-desktop-panel.css'), 'utf8');
  assert.match(html, /<h2 id="event-list-heading"[^>]*>运行日志<\/h2>/);
  assert.match(html, /<ul[^>]*id="event-list"[^>]*tabindex="0"[^>]*aria-labelledby="event-list-heading"/);
  assert.match(css, /\.event-list:focus-visible\s*\{[^}]*--dsw-alias-state-business-primary/s);
});

test('bg-desktop-panel.html exposes live-region semantics and loads ipc-resilience.js', () => {
  const html = fs.readFileSync(path.join(__dirname, 'bg-desktop-panel.html'), 'utf8');
  assert.match(html, /script-src 'self'/);
  assert.match(html, /<script\s+src="ipc-resilience\.js"\s+defer><\/script>/);
  assert.match(html, /id="phase-badge"[^>]*role="status"/);
  assert.match(html, /id="error-banner"[^>]*role="alert"/);
  assert.match(html, /id="session-meta"[^>]*role="status"/);
  assert.match(html, /id="event-list"[^>]*role="log"[^>]*aria-live="polite"[^>]*aria-relevant="additions"/);
});

test('bg-desktop-panel displays error badge and Retry inside #error-banner when getState() rejects, and recovers on retry', async () => {
  let getStateCalls = 0;
  let shouldReject = true;
  const h = createBgPanelHarness({
    getStateImpl: async () => {
      getStateCalls += 1;
      if (shouldReject) {
        throw new Error("Error invoking remote method 'dsh:bg-desktop-state': Error: 后端服务未就绪");
      }
      return { ...baseSnapshot, phase: 'idle' };
    },
    sendCommandImpl: async () => ({ ok: true, snapshot: baseSnapshot }),
  });
  await new Promise((r) => setImmediate(r));

  const badge = h.elements.get('phase-badge');
  const banner = h.elements.get('error-banner');
  assert.equal(badge.dataset.phase, 'error');
  assert.equal(badge.textContent, '异常');
  assert.equal(banner.hidden, false);
  assert.match(banner.textContent, /后端服务未就绪/);

  const row = banner.children[0];
  const retryBtn = row.children[1];
  assert.equal(retryBtn.textContent, '重试');
  assert.equal(h.elements.get('btn-precheck').disabled, true);

  shouldReject = false;
  retryBtn.click();
  await new Promise((r) => setImmediate(r));
  assert.equal(getStateCalls, 2);
  assert.equal(badge.dataset.phase, 'idle');
  assert.equal(badge.textContent, '待命');
  assert.equal(banner.hidden, true);
  assert.equal(h.elements.get('btn-precheck').disabled, false);
});

test('bg-desktop-panel preserves res.error when snapshot.lastError is empty and handles sendCommand rejections', async () => {
  let mode = 'res-error';
  const h = createBgPanelHarness({
    getStateImpl: async () => ({ ...baseSnapshot, phase: 'ready' }),
    sendCommandImpl: async () => {
      if (mode === 'res-error') {
        return {
          ok: false,
          error: '后台桌面尚未启动。',
          snapshot: { ...baseSnapshot, phase: 'ready', lastError: '' },
        };
      }
      if (mode === 'reject') {
        throw new Error("Error invoking remote method 'dsh:bg-desktop-command': Error: IPC 通道断开");
      }
      return { ok: true, snapshot: { ...baseSnapshot, phase: 'ready', lastError: '' } };
    },
  });
  await new Promise((r) => setImmediate(r));

  const banner = h.elements.get('error-banner');
  assert.equal(banner.hidden, true);

  // Case 1: { ok: false, error, snapshot } where snapshot.lastError === ''
  h.elements.get('btn-focus').click();
  await new Promise((r) => setImmediate(r));
  assert.equal(banner.hidden, false);
  assert.equal(banner.textContent, '后台桌面尚未启动。');

  // Case 2: sendCommand rejects with Electron IPC prefix
  mode = 'reject';
  h.elements.get('btn-precheck').click();
  await new Promise((r) => setImmediate(r));
  assert.equal(banner.hidden, false);
  assert.equal(banner.textContent, 'IPC 通道断开');

  // Case 3: subsequent successful command clears transient error
  mode = 'ok';
  h.elements.get('btn-precheck').click();
  await new Promise((r) => setImmediate(r));
  assert.equal(banner.hidden, true);
  assert.equal(banner.textContent, '');
});

test('bg-desktop-panel.js incrementally prepends new events without replacing existing log nodes', async () => {
  class FakeNode {
    constructor(tag = 'div', id = '') {
      this.tagName = tag.toUpperCase();
      this.id = id;
      this.children = [];
      this.parentNode = null;
      this.dataset = {};
      this.style = {};
      this.attrs = new Map();
      this.listeners = new Map();
      this.hidden = false;
      this.disabled = false;
      this.className = '';
      this._textContent = '';
      this.replaceChildrenCalls = 0;
    }
    get textContent() {
      if (this.children.length > 0) return this.children.map((c) => c.textContent).join('');
      return this._textContent;
    }
    set textContent(v) {
      this._textContent = String(v ?? '');
      for (const c of this.children) c.parentNode = null;
      this.children = [];
    }
    setAttribute(k, v) { this.attrs.set(k, String(v)); }
    getAttribute(k) { return this.attrs.get(k) ?? null; }
    toggleAttribute(k, on) { if (on) this.attrs.set(k, ''); else this.attrs.delete(k); }
    addEventListener(type, fn) {
      if (!this.listeners.has(type)) this.listeners.set(type, []);
      this.listeners.get(type).push(fn);
    }
    append(...nodes) {
      for (const n of nodes) {
        n.parentNode = this;
        this.children.push(n);
      }
    }
    prepend(...nodes) {
      for (const n of nodes.reverse()) {
        n.parentNode = this;
        this.children.unshift(n);
      }
    }
    replaceChildren(...nodes) {
      this.replaceChildrenCalls += 1;
      for (const c of this.children) c.parentNode = null;
      this.children = [];
      for (const n of nodes) {
        n.parentNode = this;
        this.children.push(n);
      }
    }
    remove() {
      if (!this.parentNode) return;
      const idx = this.parentNode.children.indexOf(this);
      if (idx >= 0) this.parentNode.children.splice(idx, 1);
      this.parentNode = null;
    }
  }

  const byId = new Map();
  const htmlText = new Map();
  const htmlNodes = ['title', 'heading', 'aboutLabel', 'aboutText', 'aboutAria', 'securityTitle', 'securityBody', 'precheckTitle', 'precheck', 'suppressTitle', 'suppressMin', 'allowTsTitle', 'allowTs', 'enable', 'restore', 'controlsTitle', 'disconnected', 'authLabel', 'auth.credui', 'auth.sso', 'auth.rdp', 'start', 'stop', 'mode.pip', 'mode.normal', 'mode.hidden', 'focus', 'log'].map((key) => {
    const node = new FakeNode('span');
    node.dataset.i18n = key;
    htmlText.set(key, node);
    return node;
  });
  for (const id of [
    'phase-badge', 'error-banner', 'session-meta', 'auth-select',
    'precheck-facts', 'reason-list', 'event-list',
    'btn-precheck', 'btn-enable', 'btn-restore', 'btn-start', 'btn-stop',
    'btn-vis-pip', 'btn-vis-normal', 'btn-vis-hidden', 'btn-focus',
    'chk-suppress-min', 'chk-allow-ts',
  ]) {
    byId.set(id, new FakeNode('div', id));
  }

  const documentElement = new FakeNode('html');
  documentElement.lang = 'zh';
  const doc = {
    documentElement,
    body: new FakeNode('body'),
    getElementById: (id) => byId.get(id) || null,
    querySelectorAll: (selector) => selector === '[data-i18n]' ? htmlNodes : [],
    set title(value) { this._title = value; },
    get title() { return this._title; },
    createElement: (tag) => new FakeNode(tag),
    createTextNode: (text) => {
      const node = new FakeNode('#text');
      node.textContent = text;
      return node;
    },
  };

  let onStateCb = null;
  let localeListener = null;
  const baseSnap = {
    platform: 'win32',
    binaryAvailable: true,
    enabled: true,
    supported: true,
    unsupportedReason: '',
    phase: 'starting',
    authMode: 'credui',
    windowMode: 'pip',
    childSessionId: 2,
    hostLocked: false,
    lastError: '',
    precheck: null,
    events: [
      { at: '2026-12-10T10:00:01Z', level: 'info', code: 'start', message: '正在启动子会话' },
    ],
  };

  const bridge = {
    getState: async () => baseSnap,
    sendCommand: async () => ({ ok: true }),
    close: () => {},
    onState: (cb) => { onStateCb = cb; return () => {}; },
    onTheme: () => () => {},
    onLocale: (cb) => { localeListener = cb; return () => {}; },
  };

  const sandbox = {
    document: doc,
    window: { dshBgDesktopPanel: bridge, location: { search: '?locale=zh' } },
    HTMLButtonElement: class {},
    HTMLSelectElement: class {},
    HTMLInputElement: class {},
    console,
    URLSearchParams,
  };
  vm.runInNewContext(fs.readFileSync(path.join(__dirname, 'bg-desktop-panel.js'), 'utf8'), sandbox);
  await new Promise((r) => setImmediate(r));

  const eventList = byId.get('event-list');
  assert.equal(eventList.children.length, 1);
  const firstNode = eventList.children[0];
  assert.equal(firstNode.textContent, '[10:00:01] 正在启动子会话');
  const initialReplaceCalls = eventList.replaceChildrenCalls;

  onStateCb({
    ...baseSnap,
    phase: 'ready',
    events: [
      ...baseSnap.events,
      { at: '2026-12-10T10:00:05Z', level: 'info', code: 'ready', message: '后台桌面已就绪' },
    ],
  });

  assert.equal(eventList.replaceChildrenCalls, initialReplaceCalls, 'incremental event addition must not call replaceChildren()');
  assert.equal(eventList.children.length, 2);
  assert.equal(eventList.children[0].textContent, '[10:00:05] 后台桌面已就绪');
  assert.equal(eventList.children[1], firstNode, 'existing event DOM node must be preserved');
  assert.equal(byId.get('phase-badge').textContent, '运行中');
  assert.equal(byId.get('session-meta').textContent, '后台桌面 2 · 窗口模式： 画中画窗口');
  assert.equal(typeof localeListener, 'function');
  localeListener('en');
  assert.equal(documentElement.lang, 'en');
  assert.equal(doc.title, 'Background Desktop Console - Wisle');
  assert.equal(htmlText.get('heading').textContent, 'Windows Background Desktop');
  assert.equal(byId.get('phase-badge').textContent, 'Running');
  assert.match(byId.get('session-meta').textContent, /Background desktop 2 · Window mode: Picture-in-picture window/);
  localeListener('zh-CN');
  assert.equal(documentElement.lang, 'zh');
  assert.equal(doc.title, '后台桌面控制台 - Wisle');
  assert.equal(htmlText.get('heading').textContent, 'Windows 后台桌面');
  assert.equal(byId.get('phase-badge').textContent, '运行中');
});
