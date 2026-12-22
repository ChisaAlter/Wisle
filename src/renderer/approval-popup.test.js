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
  assert.match(html, /src="\.\.\/shared\/live-announcer\.js"/);
  assert.match(html, /id="toast"[^>]*role="alert"[^>]*hidden/);
  assert.doesNotMatch(html, /id="toast"[^>]*aria-live="polite"/);
  assert.match(html, /id="card"[^>]*tabindex="-1"/);
  assert.match(html, /src="\.\.\/shared\/focus\.js"/);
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
    'body', 'card-title', 'card-description', 'card-preview', 'open-session-btn', 'actions', 'toast']) {
    byId.set(id, new Node('div', id));
  }
  const bodyNode = new Node('body');
  const doc = {
    activeElement: bodyNode,
    body: bodyNode,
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
  const announced = [];
  const win = {
    dshApprovalPopup: bridge,
    whaleLiveAnnouncer: {
      createLiveAnnouncer: () => ({
        announce: (msg, opts) => { announced.push({ msg, opts }); return true; },
      }),
    },
    addEventListener: () => {},
    getComputedStyle: () => ({}),
  };
  const sandbox = {
    document: doc,
    window: win,
    requestAnimationFrame: (fn) => fn(),
    setTimeout: (fn, ms) => { const id = ++tid; timers.set(id, { fn, ms }); return id; },
    clearTimeout: (id) => { timers.delete(id); },
  };
  vm.runInNewContext(fs.readFileSync(path.join(__dirname, '../shared/focus.js'), 'utf8'), sandbox);
  vm.runInNewContext(fs.readFileSync(path.join(__dirname, 'approval-popup.js'), 'utf8'), sandbox);
  await new Promise((r) => setImmediate(r));

  assert.equal(doc.activeElement, byId.get('card'), 'opening popup moves initial focus into #card');

  const firstAllow = byId.get('actions').children.find((b) => b.dataset.actionKey === 'evt-1:allow-once');
  byId.get('body').scrollTop = 72;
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
  assert.equal(byId.get('body').scrollTop, 72, 'status updates keep the reading position');

  assert.equal(announced.length, 1);
  assert.equal(announced[0].msg, '工具审批 · Run command');
  assert.equal(announced[0].opts.politeness, 'assertive');

  // Queue item transition replaces action buttons; focus moves to matching action on next item instead of body.
  firstAllow.focus();
  onStateCb({
    ...viewBase,
    total: 2,
    selectedIndex: 1,
    items: [{ eventId: 'evt-1', kind: 'tool-approval' }, { eventId: 'evt-2', kind: 'permission-approval' }],
    activeItem: { ...viewBase.activeItem, eventId: 'evt-2', kind: 'permission-approval', title: 'Write file', busyAction: null },
    error: null,
  });
  assert.equal(announced.length, 2);
  assert.equal(announced[1].msg, '权限审批 · Write file · 2 / 2');
  assert.equal(byId.get('body').scrollTop, 0, 'next approval starts with its title');
  assert.equal(announced[1].opts.politeness, 'assertive');
  const secondAllow = byId.get('actions').children.find((b) => b.dataset.actionKey === 'evt-2:allow-once');
  assert.ok(secondAllow && secondAllow !== firstAllow, 'renders new buttons for next queue item');
  assert.equal(doc.activeElement, secondAllow, 'preserves focus on matching action across queue transition');
});

test('approval-popup handles keyboard shortcuts, guards, busy blocking, and renders <kbd> hints', async () => {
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
      this.title = '';
      this.isContentEditable = false;
      this._matchesSelectors = new Set();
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
    closest(selector) {
      const tag = this.tagName.toLowerCase();
      if (selector.split(',').some((part) => {
        const s = part.trim();
        if (s === tag) return true;
        if (s === 'a[href]' && tag === 'a' && this.hasAttribute('href')) return true;
        if (s === '[role="button"]' && this.getAttribute('role') === 'button') return true;
        if ((s === '[contenteditable="true"]' || s === '[contenteditable=""]') && this.hasAttribute('contenteditable')) {
          const val = this.getAttribute('contenteditable');
          return val === 'true' || val === '';
        }
        return this._matchesSelectors.has(s);
      })) {
        return this;
      }
      return null;
    }
    focus() { doc.activeElement = this; }
    getBoundingClientRect() { return { width: 92 }; }
  }

  const byId = new Map();
  for (const id of ['card', 'kind-label', 'pager', 'pager-count', 'prev-btn', 'next-btn', 'dismiss-btn',
    'body', 'meta-row', 'session-name', 'requester-tag', 'subject-row', 'subject-icon', 'subject-name',
    'card-title', 'card-description', 'card-preview', 'open-session-btn', 'actions', 'toast', 'toast-text']) {
    const tag = id.endsWith('-btn') ? 'button' : 'div';
    byId.set(id, new Node(tag, id));
  }
  const doc = {
    activeElement: byId.get('body'),
    documentElement: new Node('html'),
    getElementById: (id) => byId.get(id) || null,
    createElement: (tag) => new Node(tag),
    createDocumentFragment: () => new Node('fragment'),
  };

  const calls = { decide: [], select: [], dismiss: 0 };
  let decideImpl = async (eventId, action) => {
    calls.decide.push([eventId, action]);
    return { ok: true };
  };
  let onStateCb = null;
  const viewBase = {
    visible: true,
    locale: 'en',
    total: 3,
    selectedIndex: 1,
    items: [
      { eventId: 'evt-0', kind: 'tool-approval' },
      { eventId: 'evt-1', kind: 'tool-approval' },
      { eventId: 'evt-2', kind: 'tool-approval' },
    ],
    activeItem: {
      eventId: 'evt-1',
      kind: 'tool-approval',
      sessionId: 's1',
      sessionTitle: 'Refactor auth middleware',
      title: 'Run shell command',
      description: 'Execute unit test suite',
      toolName: 'bash',
      commandPreview: 'npm test',
      planSummary: null,
      subject: null,
      requester: null,
      approveLabel: null,
      capabilities: { allowOnce: true, allowAlways: true, reject: true, requestChanges: true },
      busyAction: null,
    },
    error: null,
  };

  const bridge = {
    getState: async () => viewBase,
    decide: (eventId, action) => decideImpl(eventId, action),
    select: (eventId) => { calls.select.push(eventId); },
    openSession: async () => ({}),
    dismiss: () => { calls.dismiss += 1; },
    onState: (cb) => { onStateCb = cb; return () => {}; },
    onTheme: () => () => {},
  };

  const winListeners = new Map();
  const win = {
    dshApprovalPopup: bridge,
    addEventListener: (type, fn) => {
      if (!winListeners.has(type)) winListeners.set(type, []);
      winListeners.get(type).push(fn);
    },
    getComputedStyle: () => ({}),
  };

  function dispatchWin(type, props = {}) {
    let prevented = false;
    const event = {
      defaultPrevented: false,
      ctrlKey: false,
      metaKey: false,
      altKey: false,
      shiftKey: false,
      repeat: false,
      isComposing: false,
      keyCode: 0,
      target: doc.activeElement,
      preventDefault() { prevented = true; this.defaultPrevented = true; },
      ...props,
    };
    for (const fn of winListeners.get(type) || []) fn(event);
    return { event, prevented };
  }

  vm.runInNewContext(fs.readFileSync(path.join(__dirname, 'approval-popup.js'), 'utf8'), {
    document: doc,
    window: win,
    requestAnimationFrame: (fn) => fn(),
    setTimeout: () => 1,
    clearTimeout: () => {},
  });
  await new Promise((r) => setImmediate(r));

  // Header button titles include shortcut hints while aria-label stays clean.
  assert.equal(byId.get('prev-btn').title, 'Previous (←)');
  assert.equal(byId.get('prev-btn').getAttribute('aria-label'), 'Previous');
  assert.equal(byId.get('next-btn').title, 'Next (→)');
  assert.equal(byId.get('next-btn').getAttribute('aria-label'), 'Next');
  assert.equal(byId.get('dismiss-btn').title, 'Dismiss for now (Esc)');
  assert.equal(byId.get('dismiss-btn').getAttribute('aria-label'), 'Dismiss for now');

  // Action buttons render label span + aria-hidden <kbd> hints (none for request-changes).
  const actionButtons = byId.get('actions').children;
  const byKey = new Map(actionButtons.map((b) => [b.dataset.actionKey, b]));
  for (const [key, expectedLabel, expectedKbd] of [
    ['evt-1:reject', 'Reject', 'R'],
    ['evt-1:request-changes', 'Request changes', null],
    ['evt-1:allow-once', 'Allow once', '↵'],
    ['evt-1:allow-always', 'Always allow', '⇧↵'],
  ]) {
    const btn = byKey.get(key);
    assert.ok(btn, `button ${key} exists`);
    const labelEl = btn.children.find((c) => c.tagName === 'SPAN' && c.className === 'action-label');
    const kbdEl = btn.children.find((c) => c.tagName === 'KBD' && c.className === 'action-kbd');
    assert.equal(labelEl?.textContent, expectedLabel);
    if (expectedKbd) {
      assert.ok(kbdEl, `button ${key} renders <kbd>`);
      assert.equal(kbdEl.textContent, expectedKbd);
      assert.equal(kbdEl.getAttribute('aria-hidden'), 'true');
      assert.equal(kbdEl.hidden, false);
    } else {
      assert.equal(kbdEl, undefined);
    }
  }

  // Decision shortcuts: Enter, Shift+Enter, Backspace, r, R.
  assert.equal(dispatchWin('keydown', { key: 'Enter' }).prevented, true);
  assert.equal(dispatchWin('keydown', { key: 'Enter', shiftKey: true }).prevented, true);
  assert.equal(dispatchWin('keydown', { key: 'Backspace' }).prevented, true);
  assert.equal(dispatchWin('keydown', { key: 'r' }).prevented, true);
  assert.equal(dispatchWin('keydown', { key: 'R', shiftKey: true }).prevented, true);
  assert.deepEqual(calls.decide, [
    ['evt-1', 'allow-once'],
    ['evt-1', 'allow-always'],
    ['evt-1', 'reject'],
    ['evt-1', 'reject'],
    ['evt-1', 'reject'],
  ]);

  // Paging shortcuts: ArrowLeft and ArrowRight.
  assert.equal(dispatchWin('keydown', { key: 'ArrowLeft' }).prevented, true);
  assert.equal(dispatchWin('keydown', { key: 'ArrowRight' }).prevented, true);
  assert.deepEqual(calls.select, ['evt-0', 'evt-2']);

  // Escape dismisses the popup.
  assert.equal(dispatchWin('keydown', { key: 'Escape' }).prevented, true);
  assert.equal(calls.dismiss, 1);

  // Guards: focused button ignores Enter / Shift+Enter so native click handles it.
  calls.decide.length = 0;
  const rejectBtn = byKey.get('evt-1:reject');
  rejectBtn.focus();
  assert.equal(dispatchWin('keydown', { key: 'Enter', target: rejectBtn }).prevented, false);
  assert.equal(dispatchWin('keydown', { key: 'Enter', shiftKey: true, target: rejectBtn }).prevented, false);
  assert.equal(calls.decide.length, 0);
  byId.get('body').focus();

  // Guards: editable targets ignore all shortcuts.
  const input = new Node('input');
  assert.equal(dispatchWin('keydown', { key: 'Enter', target: input }).prevented, false);
  assert.equal(dispatchWin('keydown', { key: 'r', target: input }).prevented, false);
  assert.equal(dispatchWin('keydown', { key: 'Escape', target: input }).prevented, false);
  assert.equal(calls.decide.length, 0);
  assert.equal(calls.dismiss, 1);

  // Guards: key repeat, modifiers, and IME composition (isComposing, keyCode 229, compositionstart..keyup).
  assert.equal(dispatchWin('keydown', { key: 'Enter', repeat: true }).prevented, false);
  assert.equal(dispatchWin('keydown', { key: 'Enter', ctrlKey: true }).prevented, false);
  assert.equal(dispatchWin('keydown', { key: 'Enter', metaKey: true }).prevented, false);
  assert.equal(dispatchWin('keydown', { key: 'Enter', altKey: true }).prevented, false);
  assert.equal(dispatchWin('keydown', { key: 'Enter', isComposing: true }).prevented, false);
  assert.equal(dispatchWin('keydown', { key: 'Enter', keyCode: 229 }).prevented, false);
  dispatchWin('compositionstart');
  assert.equal(dispatchWin('keydown', { key: 'Enter' }).prevented, false);
  dispatchWin('compositionend');
  assert.equal(dispatchWin('keydown', { key: 'Enter' }).prevented, false);
  dispatchWin('keyup');
  assert.equal(calls.decide.length, 0);

  // Capability flags: disabled allowAlways and reject ignore Shift+Enter / R / Backspace.
  onStateCb({
    ...viewBase,
    activeItem: {
      ...viewBase.activeItem,
      capabilities: { allowOnce: true, allowAlways: false, reject: false, requestChanges: false },
    },
  });
  assert.equal(dispatchWin('keydown', { key: 'Enter', shiftKey: true }).prevented, false);
  assert.equal(dispatchWin('keydown', { key: 'r' }).prevented, false);
  assert.equal(dispatchWin('keydown', { key: 'Backspace' }).prevented, false);
  assert.equal(calls.decide.length, 0);

  // Busy state: hides <kbd> hints, locks width, and blocks decision keys.
  onStateCb({
    ...viewBase,
    activeItem: { ...viewBase.activeItem, busyAction: 'allow-once' },
  });
  const busyButtons = byId.get('actions').children;
  const busyAllow = busyButtons.find((b) => b.dataset.actionKey === 'evt-1:allow-once');
  assert.equal(busyAllow.style.minWidth, '92px', 'locks button width from prior keyboard dispatch');
  for (const btn of busyButtons) {
    const kbdEl = btn.children.find((c) => c.tagName === 'KBD');
    if (kbdEl) assert.equal(kbdEl.hidden, true, 'hides <kbd> during busy state');
  }
  assert.equal(dispatchWin('keydown', { key: 'Enter' }).prevented, false);
  assert.equal(dispatchWin('keydown', { key: 'r' }).prevented, false);
  assert.equal(calls.decide.length, 0);

  // Keyboard-triggered error surfaces error toast via shared triggerAction path.
  onStateCb(viewBase);
  decideImpl = async () => ({ ok: false, error: 'Approval expired' });
  dispatchWin('keydown', { key: 'Enter' });
  await new Promise((r) => setImmediate(r));
  assert.equal(byId.get('toast').hidden, false);
  assert.equal(byId.get('toast-text').textContent, 'Approval expired');
});
