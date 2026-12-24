'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

function makeMiniDom(initialSearch = '?locale=en') {
  class El {
    constructor(tag) {
      this.tagName = String(tag).toUpperCase();
      this.attrs = new Map();
      this.dataset = {};
      this.style = { setProperty() {}, removeProperty() {} };
      this.children = [];
      this.parentNode = null;
      this.parentElement = null;
      this.isConnected = true;
      this.hidden = false;
      this.textContent = '';
      this.listeners = new Map();
      this._classSet = new Set();
      this.classList = {
        add: (...names) => names.forEach((n) => this._classSet.add(n)),
        remove: (...names) => names.forEach((n) => this._classSet.delete(n)),
        toggle: (n, on) => {
          const next = on === undefined ? !this._classSet.has(n) : Boolean(on);
          if (next) this._classSet.add(n);
          else this._classSet.delete(n);
          return next;
        },
        contains: (n) => this._classSet.has(n),
      };
    }
    set className(val) {
      this._classSet = new Set(String(val || '').split(/\s+/).filter(Boolean));
    }
    get className() {
      return [...this._classSet].join(' ');
    }
    setAttribute(k, v) {
      this.attrs.set(k, String(v));
      if (k === 'class') this.className = v;
      if (k === 'lang') this.lang = String(v);
      if (k === 'id') this.id = String(v);
    }
    getAttribute(k) {
      return this.attrs.has(k) ? this.attrs.get(k) : null;
    }
    removeAttribute(k) {
      this.attrs.delete(k);
    }
    toggleAttribute(k, force) {
      const next = force === undefined ? !this.attrs.has(k) : Boolean(force);
      if (next) this.attrs.set(k, '');
      else this.attrs.delete(k);
      return next;
    }
    append(...nodes) {
      for (const n of nodes) {
        if (typeof n === 'string') {
          this.textContent += n;
        } else if (n) {
          n.parentNode = this;
          n.parentElement = this;
          this.children.push(n);
        }
      }
    }
    appendChild(n) {
      this.append(n);
      return n;
    }
    replaceChildren(...nodes) {
      this.children = [];
      this.textContent = '';
      this.append(...nodes);
    }
    remove() {
      if (this.parentNode) {
        const idx = this.parentNode.children.indexOf(this);
        if (idx >= 0) this.parentNode.children.splice(idx, 1);
      }
    }
    addEventListener(type, fn) {
      if (!this.listeners.has(type)) this.listeners.set(type, []);
      this.listeners.get(type).push(fn);
    }
    querySelector(sel) {
      return this.querySelectorAll(sel)[0] || null;
    }
    querySelectorAll(sel) {
      const out = [];
      const walk = (node) => {
        for (const c of node.children) {
          if (matches(c, sel)) out.push(c);
          walk(c);
        }
      };
      walk(this);
      return out;
    }
    getBoundingClientRect() {
      return { left: 0, top: 0, right: 100, bottom: 30, width: 100, height: 30 };
    }
  }

  function matches(el, sel) {
    if (sel.startsWith('.')) return el.classList.contains(sel.slice(1));
    if (sel.startsWith('#')) return el.id === sel.slice(1) || el.attrs.get('id') === sel.slice(1);
    if (sel === '[data-i18n]') return el.attrs.has('data-i18n');
    if (sel === '[data-i18n-attr]') return el.attrs.has('data-i18n-attr');
    const attrMatch = /^\[([a-z0-9-]+)="([^"]+)"\]$/i.exec(sel);
    if (attrMatch) {
      const [, attrName, attrVal] = attrMatch;
      if (el.attrs.get(attrName) === attrVal) return true;
      if (attrName.startsWith('data-')) {
        const camel = attrName.slice(5).replace(/-([a-z])/g, (_, c) => c.toUpperCase());
        return el.dataset[camel] === attrVal;
      }
      return false;
    }
    return el.tagName === sel.toUpperCase();
  }

  const docEl = new El('html');
  docEl.setAttribute('lang', 'zh-CN');
  const body = new El('body');
  const doc = {
    readyState: 'complete',
    documentElement: docEl,
    body,
    createElement: (tag) => new El(tag),
    createElementNS: (_ns, tag) => new El(tag),
    getElementById: (id) => body.querySelector(`#${id}`),
    querySelector: (sel) => body.querySelector(sel),
    querySelectorAll: (sel) => body.querySelectorAll(sel),
    addEventListener: () => {},
  };
  class StubObserver {
    observe() {}
    unobserve() {}
    disconnect() {}
    takeRecords() { return []; }
  }
  const win = {
    document: doc,
    location: { search: initialSearch },
    innerWidth: 1200,
    innerHeight: 800,
    ResizeObserver: StubObserver,
    MutationObserver: StubObserver,
    addEventListener: () => {},
    requestAnimationFrame: (cb) => { cb(); return 1; },
    cancelAnimationFrame: () => {},
    setTimeout,
    clearTimeout,
  };
  win.window = win;
  win.globalThis = win;
  return { win, doc, body, docEl, El };
}

test('window-controls.js renders English aria-labels and updates live on shellI18n.setLocale', () => {
  const { win, doc, body } = makeMiniDom('?locale=en');
  const host = doc.createElement('div');
  host.className = 'window-controls';
  body.appendChild(host);

  let onWinState = null;
  win.shell = {
    minimize: () => {},
    toggleMaximize: () => {},
    closeWindow: () => {},
    isMaximized: async () => false,
    onWindowState: (cb) => { onWinState = cb; return () => {}; },
  };

  const sandbox = { ...win, URLSearchParams, console };
  vm.runInNewContext(fs.readFileSync(path.join(__dirname, '..', 'shared', 'dom.js'), 'utf8'), sandbox);
  vm.runInNewContext(fs.readFileSync(path.join(__dirname, '..', 'shared', 'shell-i18n.js'), 'utf8'), sandbox);
  vm.runInNewContext(fs.readFileSync(path.join(__dirname, 'window-controls.js'), 'utf8'), sandbox);

  const buttons = host.children;
  assert.equal(buttons.length, 3);
  assert.equal(buttons[0].getAttribute('aria-label'), 'Minimize');
  assert.equal(buttons[1].getAttribute('aria-label'), 'Maximize');
  assert.equal(buttons[2].getAttribute('aria-label'), 'Close');

  onWinState({ maximized: true });
  assert.equal(buttons[1].getAttribute('aria-label'), 'Restore');

  win.shellI18n.setLocale('zh');
  assert.equal(buttons[0].getAttribute('aria-label'), '最小化');
  assert.equal(buttons[1].getAttribute('aria-label'), '还原');
  assert.equal(buttons[2].getAttribute('aria-label'), '关闭');

  win.shellI18n.setLocale('en');
  assert.equal(buttons[0].getAttribute('aria-label'), 'Minimize');
  assert.equal(buttons[1].getAttribute('aria-label'), 'Restore');
  assert.equal(buttons[2].getAttribute('aria-label'), 'Close');
});

test('feedback.js uses English defaults and updates mounted progress panels live on locale change', () => {
  const { win, doc, body } = makeMiniDom('?locale=en');
  const sandbox = { ...win, URLSearchParams, console };
  vm.runInNewContext(fs.readFileSync(path.join(__dirname, '..', 'shared', 'dom.js'), 'utf8'), sandbox);
  vm.runInNewContext(fs.readFileSync(path.join(__dirname, '..', 'shared', 'shell-i18n.js'), 'utf8'), sandbox);
  vm.runInNewContext(fs.readFileSync(path.join(__dirname, 'feedback.js'), 'utf8'), sandbox);

  // Notice with default title 'Notice' suppresses the heading and uses English close label
  win.shellFeedback.notice({ title: 'Notice', body: 'Saved successfully', tone: 'success', holdMs: null });
  const closeNoticeBtn = body.querySelector('.shell-feedback-close');
  assert.ok(closeNoticeBtn, 'notice close button should exist');
  assert.equal(closeNoticeBtn.getAttribute('aria-label'), 'Close notice');
  assert.equal(body.querySelector('.shell-feedback-title'), null, 'default Notice title is suppressed');

  // Mounted progress panel defaults to English labels and updates live on setLocale
  const content = doc.createElement('div');
  content.hidden = true;
  body.appendChild(content);
  const panel = win.shellFeedback.mountProgress(content, {});
  panel.show({ active: true });

  const progressClose = body.querySelector('.shell-feedback-pane-close');
  const summaryBtn = body.querySelector('.shell-feedback-task-summary');
  assert.ok(progressClose, 'progress close button should exist');
  assert.equal(progressClose.getAttribute('aria-label'), 'Close progress');
  assert.equal(summaryBtn.textContent, 'View Operation progress');

  win.shellI18n.setLocale('zh');
  assert.equal(progressClose.getAttribute('aria-label'), '关闭进度提示');
  assert.equal(summaryBtn.textContent, '查看 操作进度');
});
