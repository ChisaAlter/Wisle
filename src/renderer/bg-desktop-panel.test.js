'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

test('bg-desktop-panel #event-list is keyboard-focusable and labeled by its heading', () => {
  const html = fs.readFileSync(path.join(__dirname, 'bg-desktop-panel.html'), 'utf8');
  const css = fs.readFileSync(path.join(__dirname, 'bg-desktop-panel.css'), 'utf8');
  assert.match(html, /<h2 id="event-list-heading">运行日志<\/h2>/);
  assert.match(html, /<ul[^>]*id="event-list"[^>]*tabindex="0"[^>]*aria-labelledby="event-list-heading"/);
  assert.match(css, /\.event-list:focus-visible\s*\{[^}]*--dsw-alias-state-business-primary/s);
});

test('bg-desktop-panel.html exposes status, alert, and log live-region semantics', () => {
  const html = fs.readFileSync(path.join(__dirname, 'bg-desktop-panel.html'), 'utf8');
  assert.match(html, /id="phase-badge"[^>]*role="status"/);
  assert.match(html, /id="error-banner"[^>]*role="alert"/);
  assert.match(html, /id="session-meta"[^>]*role="status"/);
  assert.match(html, /id="event-list"[^>]*role="log"[^>]*aria-live="polite"[^>]*aria-relevant="additions"/);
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
  for (const id of [
    'phase-badge', 'error-banner', 'session-meta', 'auth-select',
    'precheck-facts', 'reason-list', 'event-list',
    'btn-precheck', 'btn-enable', 'btn-restore', 'btn-start', 'btn-stop',
    'btn-vis-pip', 'btn-vis-normal', 'btn-vis-hidden', 'btn-focus',
    'chk-suppress-min', 'chk-allow-ts',
  ]) {
    byId.set(id, new FakeNode('div', id));
  }

  const doc = {
    documentElement: new FakeNode('html'),
    body: new FakeNode('body'),
    getElementById: (id) => byId.get(id) || null,
    createElement: (tag) => new FakeNode(tag),
    createTextNode: (text) => {
      const node = new FakeNode('#text');
      node.textContent = text;
      return node;
    },
  };

  let onStateCb = null;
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
  };

  const sandbox = {
    document: doc,
    window: { dshBgDesktopPanel: bridge },
    HTMLButtonElement: class {},
    HTMLSelectElement: class {},
    HTMLInputElement: class {},
    console,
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
  assert.equal(byId.get('session-meta').textContent, 'Session 2 | 窗口模式: pip');
});
