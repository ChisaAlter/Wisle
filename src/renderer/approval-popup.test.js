'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

test('approval-popup.html narrows img-src and adds base-uri, form-action, and object-src none', () => {
  const html = fs.readFileSync(path.join(__dirname, 'approval-popup.html'), 'utf8');
  assert.match(html, /img-src 'self' data: http:\/\/127\.0\.0\.1:\*/);
  assert.doesNotMatch(html, /http:\/\/localhost:\*/);
  assert.match(html, /base-uri 'none'/);
  assert.match(html, /form-action 'none'/);
  assert.match(html, /object-src 'none'/);
  assert.doesNotMatch(html, /[‹›×]/);
  assert.match(html, /id="prev-btn"[^>]*><svg\b/);
  assert.match(html, /id="next-btn"[^>]*><svg\b/);
  assert.match(html, /id="dismiss-btn"[^>]*><svg\b/);
  assert.match(html, /class="toast-icon"/);
});

test('approval-popup.js validates subject.icon against harnessOrigin/bitmap data URI and syncs colorScheme', () => {
  const src = fs.readFileSync(path.join(__dirname, 'approval-popup.js'), 'utf8');
  assert.match(src, /document\.documentElement\.style\.colorScheme = isDark \? 'dark' : 'light'/);
  assert.match(src, /function sanitizeSubjectIcon\(raw, harnessOrigin\)/);
  assert.match(src, /iconUrl\.origin === originUrl\.origin/);
});

test('approval-popup reuses action buttons across state updates, clears stale toast timer, and wraps narrow footer', async () => {
  const css = fs.readFileSync(path.join(__dirname, 'approval-popup.css'), 'utf8');
  assert.match(css, /\.footer\s*\{[^}]*flex-wrap:\s*wrap/s);
  assert.match(css, /\.actions\s*\{[^}]*flex-wrap:\s*wrap/s);

  const vm = require('node:vm');
  class Node {
    constructor(tag = 'div', id = '') {
      this.tagName = tag.toUpperCase();
      this.id = id;
      this.children = [];
      this.attrs = new Map();
      this.dataset = {};
      this.style = { setProperty() {} };
      this.listeners = new Map();
      this.hidden = false;
      this.disabled = false;
      this.className = '';
      this.textContent = '';
    }
    setAttribute(k, v) { this.attrs.set(k, String(v)); }
    getAttribute(k) { return this.attrs.get(k) ?? null; }
    hasAttribute(k) { return this.attrs.has(k); }
    removeAttribute(k) { this.attrs.delete(k); }
    toggleAttribute(k, on) { if (on) this.attrs.set(k, ''); else this.attrs.delete(k); }
    addEventListener(t, fn) {
      if (!this.listeners.has(t)) this.listeners.set(t, []);
      this.listeners.get(t).push(fn);
    }
    appendChild(c) { this.children.push(c); return c; }
    replaceChildren(...nodes) {
      this.children = nodes.flatMap((n) => (n.tagName === 'FRAGMENT' ? n.children : [n]));
    }
    focus() { doc.activeElement = this; }
    getBoundingClientRect() { return { width: 88 }; }
  }
  const byId = new Map();
  for (const id of ['card', 'kind-label', 'pager', 'pager-count', 'prev-btn', 'next-btn', 'dismiss-btn',
    'meta-row', 'session-name', 'requester-tag', 'subject-row', 'subject-icon', 'subject-name',
    'card-title', 'card-description', 'card-preview', 'open-session-btn', 'actions', 'toast']) {
    byId.set(id, new Node('div', id));
  }
  const doc = {
    activeElement: null,
    documentElement: new Node('html'),
    getElementById: (id) => byId.get(id) || null,
    createElement: (tag) => new Node(tag),
    createDocumentFragment: () => new Node('fragment'),
  };
  const timers = new Map();
  let tid = 0;
  let onStateCb = null;
  const viewBase = {
    visible: true,
    locale: 'zh',
    total: 1,
    selectedIndex: 0,
    items: [{ eventId: 'evt-1', kind: 'tool-approval' }],
    activeItem: {
      eventId: 'evt-1',
      kind: 'tool-approval',
      sessionId: 's1',
      sessionTitle: 'Session',
      title: 'Run command',
      description: null,
      toolName: 'bash',
      commandPreview: 'echo hi',
      planSummary: null,
      subject: null,
      requester: null,
      approveLabel: null,
      capabilities: { allowOnce: true, allowAlways: true, reject: true, requestChanges: false },
      busyAction: null,
    },
    error: null,
  };
  const bridge = {
    getState: async () => viewBase,
    decide: async () => ({ ok: true }),
    select: () => {},
    openSession: async () => ({}),
    dismiss: () => {},
    onState: (cb) => { onStateCb = cb; return () => {}; },
    onTheme: () => () => {},
  };
  const win = {
    dshApprovalPopup: bridge,
    addEventListener: () => {},
    getComputedStyle: () => ({}),
  };
  vm.runInNewContext(fs.readFileSync(path.join(__dirname, 'approval-popup.js'), 'utf8'), {
    document: doc,
    window: win,
    requestAnimationFrame: (fn) => fn(),
    setTimeout: (fn, ms) => { const id = ++tid; timers.set(id, { fn, ms }); return id; },
    clearTimeout: (id) => { timers.delete(id); },
  });
  await new Promise((r) => setImmediate(r));

  const firstAllow = byId.get('actions').children.find((b) => b.dataset.actionKey === 'evt-1:allow-once');
  firstAllow.focus();
  onStateCb({ ...viewBase, error: { eventId: 'evt-1', message: '错误1', at: 1 } });
  const firstShowTimer = [...timers.values()][0];
  assert.equal(firstShowTimer.ms, 4000);
  // Trigger fade-out step so the 200ms hide timer is armed before the second toast arrives.
  firstShowTimer.fn();
  const hideEntry = [...timers.entries()].find(([, entry]) => entry.ms === 200);
  assert.ok(hideEntry, 'arms 200ms toastHideTimer');
  onStateCb({ ...viewBase, activeItem: { ...viewBase.activeItem, busyAction: 'allow-once' }, error: { eventId: 'evt-1', message: '错误2', at: 2 } });

  assert.equal(timers.has(hideEntry[0]), false, 'newer toast clears prior toastHideTimer');
  assert.equal(byId.get('toast').hidden, false);
  assert.equal(byId.get('actions').children.find((b) => b.dataset.actionKey === 'evt-1:allow-once'), firstAllow, 'reuses action buttons for same eventId');
  assert.equal(doc.activeElement, firstAllow, 'preserves focus on active action button');
});

test('renderer HTML documents expose static accessible names, title, inert card, and .body:focus-visible outline', () => {
  const approvalHtml = fs.readFileSync(path.join(__dirname, 'approval-popup.html'), 'utf8');
  const approvalCss = fs.readFileSync(path.join(__dirname, 'approval-popup.css'), 'utf8');
  const launcherHtml = fs.readFileSync(path.join(__dirname, 'launcher.html'), 'utf8');
  const updateDialogHtml = fs.readFileSync(path.join(__dirname, 'update-dialog.html'), 'utf8');

  assert.match(approvalHtml, /<script\s+src="\.\.\/shared\/renderer-a11y\.js"\s+defer><\/script>/);
  assert.match(approvalHtml, /<section\b[^>]*\bid="card"[^>]*\btabindex="-1"[^>]*\binert\b/);
  assert.match(approvalHtml, /<button\b[^>]*\bid="open-session-btn"[^>]*>查看会话<\/button>/);

  assert.match(approvalCss, /\.body:focus-visible\s*\{[^}]*outline:\s*2px solid var\(--dsw-alias-state-business-primary\)/s);
  assert.match(approvalCss, /\.body\s*\{[^}]*outline:\s*none/s);

  assert.match(launcherHtml, /<script\s+src="\.\.\/shared\/renderer-a11y\.js"><\/script>/);
  assert.match(launcherHtml, /<button\b[^>]*\bid="versions-route-btn"[^>]*\baria-label="切换下载线路"/);

  assert.match(updateDialogHtml, /<title>Wisle<\/title>/);
  assert.match(updateDialogHtml, /<span\b[^>]*\bid="request-details-toggle-label"[^>]*>展开详细内容<\/span>/);
});

test('approval-popup syncs card inert state and focus across open, same-event update, close, and reopen', async () => {
  const vm = require('node:vm');
  class Node {
    constructor(tag = 'div', id = '') {
      this.tagName = tag.toUpperCase();
      this.id = id;
      this.parentElement = null;
      this.children = [];
      this.attrs = new Map();
      this.dataset = {};
      this.style = { setProperty() {} };
      this.listeners = new Map();
      this.hidden = false;
      this.disabled = false;
      this.inert = false;
      this.isConnected = true;
      this.className = '';
      this.textContent = '';
    }
    setAttribute(k, v) {
      this.attrs.set(k, String(v));
      if (k === 'inert') this.inert = true;
    }
    getAttribute(k) { return this.attrs.get(k) ?? null; }
    hasAttribute(k) { return this.attrs.has(k); }
    removeAttribute(k) {
      this.attrs.delete(k);
      if (k === 'inert') this.inert = false;
    }
    toggleAttribute(k, on) { if (on) this.setAttribute(k, ''); else this.removeAttribute(k); }
    addEventListener(t, fn) {
      if (!this.listeners.has(t)) this.listeners.set(t, []);
      this.listeners.get(t).push(fn);
    }
    contains(node) {
      for (let cur = node; cur; cur = cur.parentElement) {
        if (cur === this) return true;
      }
      return false;
    }
    closest(selector) {
      if (selector !== '[inert]') return null;
      for (let cur = this; cur; cur = cur.parentElement) {
        if (cur.inert === true || cur.hasAttribute('inert')) return cur;
      }
      return null;
    }
    appendChild(c) { c.parentElement = this; this.children.push(c); return c; }
    replaceChildren(...nodes) {
      const next = nodes.flatMap((n) => (n.tagName === 'FRAGMENT' ? n.children : [n]));
      for (const child of next) child.parentElement = this;
      this.children = next;
    }
    focus() { doc.activeElement = this; }
    blur() { if (doc.activeElement === this) doc.activeElement = doc.body; }
    getBoundingClientRect() { return { width: 88 }; }
  }

  const byId = new Map();
  for (const id of ['card', 'kind-label', 'pager', 'pager-count', 'prev-btn', 'next-btn', 'dismiss-btn',
    'body', 'meta-row', 'session-name', 'requester-tag', 'subject-row', 'subject-icon', 'subject-name',
    'card-title', 'card-description', 'card-preview', 'open-session-btn', 'actions', 'toast', 'toast-text']) {
    byId.set(id, new Node('div', id));
  }
  const card = byId.get('card');
  card.setAttribute('inert', '');
  card.setAttribute('tabindex', '-1');
  card.appendChild(byId.get('actions'));
  card.appendChild(byId.get('body'));

  const doc = {
    body: new Node('body', 'doc-body'),
    activeElement: null,
    documentElement: new Node('html'),
    getElementById: (id) => byId.get(id) || null,
    createElement: (tag) => new Node(tag),
    createDocumentFragment: () => new Node('fragment'),
  };
  doc.activeElement = doc.body;

  let onStateCb = null;
  const openView = {
    visible: true,
    locale: 'zh',
    total: 1,
    selectedIndex: 0,
    items: [{ eventId: 'evt-1', kind: 'tool-approval' }],
    activeItem: {
      eventId: 'evt-1',
      kind: 'tool-approval',
      sessionId: 's1',
      sessionTitle: 'Session',
      title: 'Run command',
      description: null,
      toolName: 'bash',
      commandPreview: 'echo hi',
      planSummary: null,
      subject: null,
      requester: null,
      approveLabel: null,
      capabilities: { allowOnce: true, allowAlways: true, reject: true, requestChanges: false },
      busyAction: null,
    },
    error: null,
  };
  const closedView = { ...openView, visible: false, activeItem: null, items: [], total: 0 };

  const win = {
    dshApprovalPopup: {
      getState: async () => closedView,
      decide: async () => ({ ok: true }),
      select: () => {},
      openSession: async () => ({}),
      dismiss: () => {},
      onState: (cb) => { onStateCb = cb; return () => {}; },
      onTheme: () => () => {},
    },
    addEventListener: () => {},
    getComputedStyle: () => ({}),
  };

  const ctx = vm.createContext({
    document: doc,
    window: win,
    requestAnimationFrame: (fn) => fn(),
    setTimeout,
    clearTimeout,
  });
  vm.runInContext(fs.readFileSync(path.join(__dirname, '..', 'shared', 'renderer-a11y.js'), 'utf8'), ctx);
  vm.runInContext(fs.readFileSync(path.join(__dirname, 'approval-popup.js'), 'utf8'), ctx);
  await new Promise((r) => setImmediate(r));

  // Starts closed and inert.
  assert.equal(card.inert, true);
  assert.equal(card.hasAttribute('inert'), true);
  assert.equal(doc.activeElement, doc.body);

  // Opening removes inert and focuses #card.
  onStateCb(openView);
  assert.equal(card.inert, false);
  assert.equal(card.hasAttribute('inert'), false);
  assert.equal(doc.activeElement, card);

  // Focusing an action button and receiving a same-eventId update preserves focus.
  const allowBtn = byId.get('actions').children.find((b) => b.dataset.actionKey === 'evt-1:allow-once');
  allowBtn.focus();
  onStateCb({ ...openView, activeItem: { ...openView.activeItem, busyAction: 'allow-once' } });
  assert.equal(doc.activeElement, allowBtn);
  assert.equal(card.inert, false);

  // Closing restores inert and clears trapped focus.
  onStateCb(closedView);
  assert.equal(card.inert, true);
  assert.equal(card.hasAttribute('inert'), true);
  assert.equal(doc.activeElement, doc.body);

  // Re-opening removes inert and moves focus back into #card.
  onStateCb(openView);
  assert.equal(card.inert, false);
  assert.equal(doc.activeElement, card);
});
