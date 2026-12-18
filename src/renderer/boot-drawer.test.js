'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

function bootHarness() {
  class El {
    constructor(tag = 'div', id = '') {
      this.tagName = tag.toUpperCase();
      this.id = id;
      this.children = [];
      this.parentNode = null;
      this.hidden = false;
      this.disabled = false;
      this.inert = false;
      this.scrollTop = 0;
      this.scrollHeight = 100;
      this.textContent = '';
      this.dataset = {};
      this.listeners = new Map();
      this.attrs = new Map();
      this.style = { setProperty() {} };
      const cls = new Set();
      this.classList = {
        add: (...names) => names.forEach((n) => cls.add(n)),
        remove: (...names) => names.forEach((n) => cls.delete(n)),
        toggle: (n, on) => (on ? cls.add(n) : cls.delete(n)),
        contains: (n) => cls.has(n),
      };
    }
    get parentElement() { return this.parentNode; }
    setAttribute(k, v) { this.attrs.set(k, String(v)); }
    getAttribute(k) { return this.attrs.get(k) ?? null; }
    hasAttribute(k) { return this.attrs.has(k); }
    removeAttribute(k) { this.attrs.delete(k); }
    toggleAttribute(k, force) {
      const on = force === undefined ? !this.attrs.has(k) : Boolean(force);
      if (on) this.attrs.set(k, '');
      else this.attrs.delete(k);
      return on;
    }
    addEventListener(type, fn) {
      if (!this.listeners.has(type)) this.listeners.set(type, []);
      this.listeners.get(type).push(fn);
    }
    dispatch(type, event = {}) {
      const ev = { target: this, preventDefault() { this.defaultPrevented = true; }, defaultPrevented: false, ...event };
      for (const fn of this.listeners.get(type) || []) fn(ev);
      return ev;
    }
    focus() { doc.activeElement = this; }
    appendChild(child) { child.parentNode = this; this.children.push(child); return child; }
    append(...nodes) { for (const n of nodes) this.appendChild(n); }
  }

  const byId = new Map();
  const make = (id, tag = 'div') => {
    const el = new El(tag, id);
    byId.set(id, el);
    return el;
  };

  const windowControls = make('window-controls', 'div');
  const feedbackStack = make('shell-feedback-stack', 'div');
  const preInert = make('pre-inert', 'div');
  preInert.inert = true;
  const mainStage = make('stage', 'main');
  const drawer = make('logdrawer', 'div');
  drawer.hidden = true;
  const scene = new El('div');
  scene.append(mainStage, drawer);
  const body = new El('body');
  body.append(windowControls, scene, feedbackStack, preInert);

  for (const id of ['status', 'status-text', 'failure', 'actions', 'log', 'ticker-inner', 'ticker-line',
    'ticker-count', 'log-count', 'log-close', 'retry', 'cancel-restart', 'open-launcher', 'save-log']) {
    make(id, id === 'log-close' || id === 'retry' ? 'button' : 'div');
  }
  const docListeners = new Map();
  const doc = {
    activeElement: null,
    documentElement: new El('html'),
    body,
    getElementById: (id) => byId.get(id) || null,
    createElement: (tag) => new El(tag),
    querySelector: (sel) => (sel === '.scene' ? scene : null),
    addEventListener: (type, fn) => {
      if (!docListeners.has(type)) docListeners.set(type, []);
      docListeners.get(type).push(fn);
    },
  };
  const win = {
    shellFeedback: {
      mountProgress: () => ({ show() {}, hide() {} }),
      notice() {},
    },
    shell: {
      getState: async () => ({ state: 'starting', logs: [] }),
      onState: () => () => {},
      onLog: () => () => {},
      onAction: () => () => {},
      onTheme: () => () => {},
    },
  };
  const sandbox = { document: doc, window: win, console, setTimeout, clearTimeout, setInterval, clearInterval };
  vm.runInNewContext(fs.readFileSync(path.join(__dirname, '../shared/focus.js'), 'utf8'), sandbox);
  vm.runInNewContext(fs.readFileSync(path.join(__dirname, 'boot.js'), 'utf8'), sandbox);

  return { doc, docListeners, sandbox, win, byId, drawer, mainStage, windowControls, feedbackStack, preInert };
}

test('boot ambient effects share a clock, leave the drawer native and stop when hidden or disabled', () => {
  const { doc, docListeners, sandbox, win } = bootHarness();
  let now = 0;
  let serial = 0;
  const timers = new Map();
  const fire = (type, animationName) => {
    for (const run of docListeners.get(type) || []) run({ animationName });
  };
  class Effect {
    constructor(name) { this.animationName = name; this.playState = 'running'; this.currentTime = 17; }
    pause() { this.playState = 'paused'; }
  }
  const stars = new Effect('twinkle'), dots = new Effect('dot-blink'), drawer = new Effect('drawer-rise');
  doc.getAnimations = () => [stars, dots, drawer];
  sandbox.CSSAnimation = Effect;
  sandbox.performance = { now: () => now };
  win.setInterval = (tick, interval) => {
    timers.set(++serial, { tick, interval });
    return serial;
  };
  win.clearInterval = id => timers.delete(id);
  fire('DOMContentLoaded');
  fire('animationstart', 'dot-blink');
  assert.equal(timers.size, 1);
  const [{ tick, interval }] = timers.values();
  assert.ok(interval >= 1000 / 24);
  assert.equal(stars.playState, 'paused');
  assert.equal(drawer.playState, 'running');
  now += 120;
  tick();
  assert.equal(stars.currentTime, 137);
  assert.equal(dots.currentTime, 137);
  assert.equal(drawer.currentTime, 17);
  doc.hidden = true;
  fire('visibilitychange');
  assert.equal(timers.size, 0);
  doc.hidden = false;
  fire('visibilitychange');
  assert.equal(timers.size, 1);
  doc.getAnimations = () => [];
  fire('animationcancel', 'twinkle');
  assert.equal(timers.size, 0);
});

test('boot logdrawer sets aria-modal, manages inert background, traps Tab, and restores focus', () => {
  const html = fs.readFileSync(path.join(__dirname, 'boot.html'), 'utf8');
  assert.match(html, /class="logdrawer-panel"[^>]*role="dialog"[^>]*aria-modal="true"/);
  assert.match(html, /<ol class="logdrawer-lines" id="log" tabindex="0"/);
  assert.match(html, /src="\.\.\/shared\/focus\.js"/);

  const { doc, docListeners, byId, drawer, mainStage, windowControls, feedbackStack, preInert } = bootHarness();
  const ticker = byId.get('ticker-inner');
  const logClose = byId.get('log-close');
  const log = byId.get('log');

  ticker.focus();
  ticker.dispatch('click');
  assert.equal(drawer.hidden, false);
  assert.equal(mainStage.inert, true, 'background sibling becomes inert while drawer is open');
  assert.equal(windowControls.inert, true, '.window-controls becomes inert while drawer is open');
  assert.equal(feedbackStack.inert, true, '#shell-feedback-stack becomes inert while drawer is open');
  assert.equal(doc.activeElement, logClose, 'opening drawer moves focus to close button');

  const keydown = (key, shiftKey = false) => {
    const ev = { key, shiftKey, defaultPrevented: false, preventDefault() { this.defaultPrevented = true; } };
    for (const fn of docListeners.get('keydown') || []) fn(ev);
    return ev;
  };

  const tabForward = keydown('Tab', false);
  assert.equal(tabForward.defaultPrevented, true);
  assert.equal(doc.activeElement, log, 'Tab moves from close button to scrollable log');

  const tabWrap = keydown('Tab', false);
  assert.equal(tabWrap.defaultPrevented, true);
  assert.equal(doc.activeElement, logClose, 'Tab wraps back to close button');

  const esc = keydown('Escape', false);
  assert.equal(esc.defaultPrevented, true);
  assert.equal(drawer.hidden, true);
  assert.equal(mainStage.inert, false);
  assert.equal(windowControls.inert, false, '.window-controls inertness is restored on close');
  assert.equal(feedbackStack.inert, false, '#shell-feedback-stack inertness is restored on close');
  assert.equal(preInert.inert, true, 'pre-existing inert state is preserved on close');
  assert.equal(doc.activeElement, ticker, 'closing drawer restores prior focus');
});

test('boot.html removes aria-live from .ticker and boot.js routes transitions through shellFeedback.announce without 250ms tick spam', async () => {
  const html = fs.readFileSync(path.join(__dirname, 'boot.html'), 'utf8');
  assert.doesNotMatch(html, /<div class="ticker"[^>]*aria-live/);
  assert.match(html, /src="\.\.\/shared\/live-announcer\.js"/);

  class El {
    constructor(tag = 'div', id = '') {
      this.tagName = tag.toUpperCase();
      this.id = id;
      this.children = [];
      this.hidden = false;
      this.disabled = false;
      this.inert = false;
      this.scrollTop = 0;
      this.scrollHeight = 100;
      this.textContent = '';
      this.className = '';
      this.dataset = {};
      this.listeners = new Map();
      this.attrs = new Map();
      this.style = { setProperty() {} };
      const cls = new Set();
      this.classList = {
        add: (...names) => names.forEach((n) => cls.add(n)),
        remove: (...names) => names.forEach((n) => cls.delete(n)),
        toggle: (n, on) => (on ? cls.add(n) : cls.delete(n)),
        contains: (n) => cls.has(n),
      };
    }
    setAttribute(k, v) { this.attrs.set(k, String(v)); }
    getAttribute(k) { return this.attrs.get(k) ?? null; }
    addEventListener(type, fn) {
      if (!this.listeners.has(type)) this.listeners.set(type, []);
      this.listeners.get(type).push(fn);
    }
    appendChild(child) { this.children.push(child); return child; }
    append(...nodes) { this.children.push(...nodes); }
    replaceChildren(...nodes) { this.children = [...nodes]; }
  }

  const byId = new Map();
  for (const id of ['status', 'status-text', 'failure', 'actions', 'log', 'ticker-inner', 'ticker-line',
    'ticker-count', 'log-count', 'log-close', 'retry', 'cancel-restart', 'open-launcher', 'save-log']) {
    byId.set(id, new El(id === 'log-close' || id === 'retry' ? 'button' : 'div', id));
  }
  const doc = {
    activeElement: null,
    documentElement: new El('html'),
    body: new El('body'),
    getElementById: (id) => byId.get(id) || null,
    createElement: (tag) => new El(tag),
    querySelector: () => null,
    addEventListener: () => {},
  };
  let onStateCb = null;
  const announced = [];
  const intervals = [];
  const win = {
    shellFeedback: {
      mountProgress: () => ({ show() {}, hide() {} }),
      notice() {},
      announce: (message, options) => { announced.push({ message, options }); return true; },
    },
    shell: {
      getState: async () => ({ state: 'starting', logs: [] }),
      onState: (cb) => { onStateCb = cb; return () => {}; },
      onLog: () => () => {},
      onPluginBoot: () => () => {},
    },
  };
  const sandbox = {
    document: doc,
    window: win,
    console,
    Date,
    setTimeout,
    clearTimeout,
    setInterval: (fn, ms) => { intervals.push({ fn, ms }); return intervals.length; },
    clearInterval: () => {},
  };
  vm.runInNewContext(fs.readFileSync(path.join(__dirname, 'boot.js'), 'utf8'), sandbox);
  await new Promise((r) => setImmediate(r));

  const countBeforeSchedule = announced.length;
  onStateCb({
    state: 'error',
    failure: { phase: 'runtime', message: 'dsh 进程结束' },
    recovery: { status: 'scheduled', attempt: 1, maxAttempts: 3, nextRetryAt: Date.now() + 5000 },
    logs: [],
  });
  assert.ok(announced.length > countBeforeSchedule, 'error + scheduled recovery transition should announce');
  assert.equal(intervals.length, 1);
  assert.equal(intervals[0].ms, 250);

  const countAfterSchedule = announced.length;
  // Simulate multiple 250ms countdown ticks — visual ticker updates, zero live-region spam.
  intervals[0].fn();
  intervals[0].fn();
  intervals[0].fn();
  assert.equal(announced.length, countAfterSchedule, '250ms countdown ticks must not fire live-region announcements');
});

test('boot.js routes startup and action errors into the unified bottom ticker without corner toasts', async () => {
  class El {
    constructor(tag = 'div', id = '') {
      this.tagName = tag.toUpperCase();
      this.id = id;
      this.children = [];
      this.hidden = false;
      this.disabled = false;
      this.textContent = '';
      this.className = '';
      this.dataset = {};
      this.listeners = new Map();
      this.attrs = new Map();
      const cls = new Set();
      this.classList = {
        add: (...names) => names.forEach((n) => cls.add(n)),
        remove: (...names) => names.forEach((n) => cls.delete(n)),
        toggle: (n, on) => (on ? cls.add(n) : cls.delete(n)),
        contains: (n) => cls.has(n),
      };
    }
    setAttribute(k, v) { this.attrs.set(k, String(v)); }
    getAttribute(k) { return this.attrs.get(k) ?? null; }
    removeAttribute(k) { this.attrs.delete(k); }
    addEventListener(type, fn) {
      if (!this.listeners.has(type)) this.listeners.set(type, []);
      this.listeners.get(type).push(fn);
    }
    dispatch(type, event = {}) {
      const ev = { target: this, preventDefault() {}, ...event };
      for (const fn of this.listeners.get(type) || []) fn(ev);
    }
    focus() {}
    appendChild(child) { this.children.push(child); return child; }
    append(...nodes) { this.children.push(...nodes); }
    replaceChildren(...nodes) { this.children = [...nodes]; }
  }

  const byId = new Map();
  for (const id of [
    'status', 'status-text', 'ticker', 'ticker-inner', 'ticker-pill-row', 'ticker-line',
    'ticker-count', 'ticker-open', 'ticker-expand', 'ticker-pill-logs', 'ticker-error-panel',
    'ticker-collapse', 'ticker-error-count', 'ticker-recovery', 'ticker-notice',
    'failure', 'failure-detail', 'failure-toggle', 'failure-copy', 'failure-dismiss',
    'failure-open-logs', 'actions', 'log', 'logdrawer', 'log-count', 'log-copy', 'log-close',
    'retry', 'cancel-restart', 'open-launcher', 'save-log',
  ]) {
    byId.set(id, new El('div', id));
  }
  byId.get('logdrawer').hidden = true;
  let onStateCb = null;
  let noticeCalls = 0;
  const win = {
    shellFeedback: {
      buttonBusy: () => () => {},
      notice: () => { noticeCalls += 1; },
      announce: () => true,
    },
    shell: {
      getState: async () => ({ state: 'starting', logs: [] }),
      onState: (cb) => { onStateCb = cb; return () => {}; },
      onLog: () => () => {},
      onPluginBoot: () => () => {},
      openLauncher: async () => ({ ok: false, error: 'Error: launcher missing' }),
      saveBootLog: async () => ({ ok: true, path: 'C:\\tmp\\boot.log' }),
    },
  };
  const doc = {
    activeElement: null,
    documentElement: new El('html'),
    body: new El('body'),
    getElementById: (id) => byId.get(id) || null,
    createElement: (tag) => new El(tag),
    querySelector: () => null,
    addEventListener: () => {},
  };
  const sandbox = { document: doc, window: win, console, Date, setTimeout, clearTimeout, setInterval, clearInterval };
  vm.runInNewContext(fs.readFileSync(path.join(__dirname, 'boot.js'), 'utf8'), sandbox);
  await new Promise((r) => setImmediate(r));

  onStateCb({ state: 'error', failure: { phase: 'startup', message: 'startup boom\n    at x (a.js:1:1)' }, logs: [] });
  assert.equal(byId.get('ticker').dataset.mode, 'error');
  assert.equal(byId.get('ticker').dataset.expanded, 'true');
  assert.equal(byId.get('ticker-error-panel').hidden, false);
  assert.equal(byId.get('ticker-pill-row').hidden, true);
  assert.equal(byId.get('failure').textContent, 'startup boom');
  assert.equal(byId.get('failure-detail').hidden, true);

  // Fold and re-expand via bottom pill controls.
  byId.get('ticker-collapse').dispatch('click');
  assert.equal(byId.get('ticker').dataset.folded, 'true');
  assert.equal(byId.get('ticker-error-panel').hidden, true);
  assert.equal(byId.get('ticker-pill-row').hidden, false);
  assert.equal(byId.get('ticker-line').textContent, 'startup boom');
  assert.equal(byId.get('ticker-expand').hidden, false);
  byId.get('ticker-expand').dispatch('click');
  assert.equal(byId.get('ticker').dataset.folded, undefined);
  assert.equal(byId.get('ticker-error-panel').hidden, false);

  // Action error routes into the same bottom popup with back/dismiss button.
  byId.get('open-launcher').dispatch('click');
  await new Promise((r) => setImmediate(r));
  assert.match(byId.get('failure').textContent, /打开启动器失败：launcher missing/);
  assert.equal(byId.get('failure-dismiss').hidden, false);
  byId.get('failure-dismiss').dispatch('click');
  assert.equal(byId.get('failure').textContent, 'startup boom');
  assert.equal(byId.get('failure-dismiss').hidden, true);

  // Save log confirmation renders inline in ticker-notice, zero corner toasts.
  byId.get('save-log').dispatch('click');
  await new Promise((r) => setImmediate(r));
  assert.equal(byId.get('ticker-notice').hidden, false);
  assert.match(byId.get('ticker-notice').textContent, /日志已保存：C:\\tmp\\boot\.log/);
  assert.equal(noticeCalls, 0, 'boot.js must never invoke shellFeedback.notice');
});

