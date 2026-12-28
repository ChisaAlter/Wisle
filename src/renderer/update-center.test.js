'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');
const { describe, describeCommandError, cleanErrorMessage, formatBytes, formatEta } = require('./update-center');

const MB = 1024 * 1024;
const base = {
  current: '0.3.12', route: 'cnb', autoDownload: true, platform: 'win32', checkedAt: 0,
  routes: [{ id: 'cnb', label: 'CNB' }, { id: 'github', label: 'GitHub' }],
  target: { version: '0.3.13', publishedAt: '2026-10-29T08:00:00Z', notesTabs: [] },
  plan: { method: 'full', downloadBytes: 329 * MB, fullBytes: 329 * MB },
  progress: null, error: null, explicit: true,
};
const ids = (actions) => actions.map((action) => action.id);

test('an available delta shows only its size; full download is a quiet link', () => {
  const view = describe({ ...base, phase: 'available', plan: { method: 'delta', downloadBytes: 21 * MB, fullBytes: 329 * MB } });
  assert.equal(view.headline, '新版本 v0.3.13');
  assert.match(view.subline, /需下载 21\.0 MB/);
  assert.doesNotMatch(JSON.stringify(view), /增量/);
  assert.deepEqual(view.actions.map((a) => [a.id, a.kind]), [['downloadFull', 'link'], ['download', 'primary']]);
  assert.equal(view.actions[0].label, '完整下载（329 MB）');
});

test('without a delta there is no alternative method at all', () => {
  const view = describe({ ...base, phase: 'available' });
  assert.deepEqual(ids(view.actions), ['download']);
  assert.match(view.subline, /需下载 329 MB/);
});

test('downloading shows bytes, speed, time left and the resume position', () => {
  const view = describe({ ...base, phase: 'downloading',
    progress: { received: 128 * MB, total: 329 * MB, bytesPerSecond: 4.5 * MB, etaSeconds: 45, resumedFrom: 120 * MB } });
  assert.equal(view.progress.percent, 38);
  assert.equal(view.progress.text, '128 MB / 329 MB · 4.5 MB/s · 剩余约 45 秒 · 从 120 MB 处继续');
  assert.deepEqual(ids(view.actions), ['cancel', 'pause']);
});

test('pausing before the first byte shows the target and resume, not an active progress bar', () => {
  const view = describe({ ...base, phase: 'paused', userPaused: true });
  assert.equal(view.headline, '已暂停 v0.3.13');
  assert.match(view.subline, /需下载 329 MB/);
  assert.equal(view.progress, null);
  assert.deepEqual(ids(view.actions), ['cancel', 'resume']);
});

test('paused offers resume; ready offers install now or later', () => {
  const paused = describe({ ...base, phase: 'paused', progress: { received: 100 * MB, total: 329 * MB } });
  assert.equal(paused.progress.state, 'paused');
  assert.deepEqual(ids(paused.actions), ['cancel', 'resume']);
  const ready = describe({ ...base, phase: 'ready' });
  assert.equal(ready.headline, 'v0.3.13 已准备好');
  assert.deepEqual(ready.actions.map((a) => a.label), ['稍后', '安装并重启']);
  assert.equal(describe({ ...base, phase: 'ready', platform: 'darwin' }).actions[1].label, '打开安装包');
});

test('a network failure explains itself and offers the other route and a resume', () => {
  const view = describe({ ...base, phase: 'error', progress: { received: 50 * MB, total: 329 * MB },
    error: { operation: 'download', message: '下载连接中断', network: true, suggestRoute: 'github', canResume: true } });
  assert.match(view.problem.text, /^下载未完成：下载连接中断。网络异常或线路不可达/);
  assert.deepEqual(view.problem.actions.map((a) => [a.id, a.arg, a.label]), [['setRoute', 'github', '改用 GitHub 线路']]);
  assert.deepEqual(view.actions.map((a) => a.label), ['继续下载']);
  assert.equal(view.progress.state, 'paused');
});

test('up to date shows the last check and the route', () => {
  const at = new Date(2026, 9, 29, 9, 5).getTime();
  const view = describe({ ...base, phase: 'current', target: null, plan: null, checkedAt: at });
  assert.equal(view.headline, '已是最新版本 v0.3.12');
  assert.equal(view.subline, '上次检查 09:05 · 线路 CNB');
  assert.deepEqual(ids(view.actions), ['check']);
});

test('formatting helpers', () => {
  assert.equal(formatBytes(512), '512 B');
  assert.equal(formatBytes(20 * 1024), '20 KB');
  assert.equal(formatBytes(21.4 * MB), '21.4 MB');
  assert.equal(formatEta(30), '剩余约 30 秒');
  assert.equal(formatEta(125), '剩余约 3 分钟');
  assert.equal(formatEta(3700), '剩余约 1 小时 2 分钟');
});

test('update-center reuses buttons across ticks, implements tablist/radiogroup/focus-trap, and uses scaleX + tokens', async () => {
  const fs = require('node:fs');
  const path = require('node:path');
  const vm = require('node:vm');
  const html = fs.readFileSync(path.join(__dirname, 'update-center.html'), 'utf8');
  const css = fs.readFileSync(path.join(__dirname, 'update-center.css'), 'utf8');
  const tokensCss = fs.readFileSync(path.join(__dirname, '../shared/dsh-webui-tokens.css'), 'utf8');
  assert.match(tokensCss, /--dsw-alias-switch-thumb:/);
  assert.match(css, /var\(--dsw-alias-switch-thumb\)/);
  assert.match(css, /\.toggle input\s*\{[^}]*width:\s*36px[^}]*border:\s*0\.5px solid var\(--dsw-alias-border-l3\)/s);
  assert.match(css, /\.toggle input:checked::after\s*\{[^}]*translateX\(16px\)/s);
  assert.doesNotMatch(css, /\.toggle input::after\s*\{[^}]*box-shadow/s);
  assert.match(css, /\.segmented button\s*\{[^}]*border-radius:\s*var\(--dsw-radius-sm\)/s);
  assert.doesNotMatch(css, /\.segmented button\[aria-checked="true"\]\s*\{[^}]*var\(--dsw-elevation-panel\)/s);
  assert.doesNotMatch(css, /--dsw-elevation-subtle/);
  assert.match(css, /#bar-fill[\s\S]*?transform:\s*scaleX\(0\)/);
  assert.match(html, /<p\b[^>]*id="proxy-error"[^>]*class="[^"]*\bpref-error\b[^"]*"[^>]*role="alert"[^>]*hidden/);
  assert.match(html, /src="\.\.\/shared\/live-announcer\.js"/);
  assert.match(css, /\.pref-error\s*\{[^}]*color:\s*var\(--dsw-alias-state-error-primary\)/s);
  assert.match(html, /href="feedback\.css"/);
  assert.match(html, /src="feedback\.js"/);
  assert.match(html, /src="\.\.\/shared\/focus\.js"/);
  assert.doesNotMatch(css, /flex-direction:\s*row-reverse/);
  assert.match(css, /main#center #actions\s*\{[^}]*flex-direction:\s*row;[^}]*justify-content:\s*flex-end;/s);

  class El {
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
      this.tabIndex = 0;
      this._text = '';
      const cls = new Set();
      this.classList = {
        add: (...names) => names.forEach((n) => cls.add(n)),
        remove: (...names) => names.forEach((n) => cls.delete(n)),
        toggle: (n, on) => (on ? cls.add(n) : cls.delete(n)),
        contains: (n) => cls.has(n),
      };
    }
    set className(v) { this._className = v; }
    get className() { return this._className || ''; }
    set textContent(v) { this._text = String(v); }
    get textContent() { return this._text; }
    setAttribute(k, v) { this.attrs.set(k, String(v)); }
    getAttribute(k) { return this.attrs.get(k) ?? null; }
    removeAttribute(k) { this.attrs.delete(k); }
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
    blur() { if (doc.activeElement === this) doc.activeElement = null; }
    appendChild(child) { child.parentNode = this; this.children.push(child); return child; }
    replaceChildren(...nodes) {
      for (const c of this.children) c.parentNode = null;
      this.children = [];
      for (const n of nodes) this.appendChild(n);
      if (doc.activeElement && doc.activeElement !== center && !center.contains(doc.activeElement)) {
        doc.activeElement = doc.body;
      }
    }
    contains(target) {
      for (let cur = target; cur; cur = cur.parentNode) {
        if (cur === this) return true;
      }
      return false;
    }
    closest(sel) {
      let cur = this;
      while (cur) {
        if (sel === '[hidden]' && cur.hidden) return cur;
        cur = cur.parentNode;
      }
      return null;
    }
    querySelector(sel) {
      if (sel === '.bar') return this.children[0] || null;
      return null;
    }
    querySelectorAll(sel) {
      const all = [];
      const walk = (n) => {
        for (const c of n.children) { all.push(c); walk(c); }
      };
      walk(this);
      if (sel === '[role="tab"]') return all.filter((c) => c.getAttribute('role') === 'tab');
      if (sel === '[role="radio"]') return all.filter((c) => c.getAttribute('role') === 'radio');
      return all.filter((c) => (c.tagName === 'BUTTON' || c.tagName === 'INPUT') && !c.disabled && c.tabIndex !== -1);
    }
  }
  const byId = new Map();
  const make = (id, tag = 'div') => {
    const el = new El(tag, id);
    byId.set(id, el);
    return el;
  };
  const center = make('center', 'section');
  center.tabIndex = -1;
  const barWrap = new El('div');
  barWrap.className = 'bar';
  const progress = make('progress');
  progress.appendChild(barWrap);
  center.appendChild(progress);
  for (const id of ['headline', 'badge', 'subline', 'bar-fill', 'progress-text', 'problem', 'problem-text',
    'problem-actions', 'content', 'notes', 'notes-tabs', 'notes-body', 'routes', 'auto-download', 'proxy',
    'proxy-error', 'proxy-hint', 'actions', 'close']) {
    const tag = (id === 'proxy' || id === 'auto-download') ? 'input' : (id === 'close' ? 'button' : 'div');
    center.appendChild(make(id, tag));
  }
  byId.get('proxy').setAttribute('aria-describedby', 'proxy-hint');
  byId.get('proxy-error').hidden = true;
  const docListeners = new Map();
  const docEl = new El('html');
  docEl.toggleAttribute = (k, on) => { if (on) docEl.attrs.set(k, ''); else docEl.attrs.delete(k); };
  const bodyEl = new El('body');
  bodyEl.toggleAttribute = (k, on) => { if (on) bodyEl.attrs.set(k, ''); else bodyEl.attrs.delete(k); };
  const doc = {
    activeElement: null,
    documentElement: docEl,
    body: bodyEl,
    getElementById: (id) => byId.get(id) || null,
    createElement: (tag) => new El(tag),
    addEventListener: (t, fn) => {
      if (!docListeners.has(t)) docListeners.set(t, []);
      docListeners.get(t).push(fn);
    },
  };
  let onPush = null;
  const calls = [];
  const initial = {
    ...base,
    phase: 'downloading',
    target: {
      ...base.target,
      notesTabs: [{ id: 'zh', label: '中文', text: '内容A' }, { id: 'en', label: 'EN', text: 'Body B' }],
    },
    progress: { received: 10 * MB, total: 100 * MB, bytesPerSecond: 2 * MB, etaSeconds: 45 },
  };
  let rejectProxy = false;
  const notices = [];
  let closedToasts = 0;
  const api = {
    state: async () => initial,
    subscribe: (fn) => { onPush = fn; return () => {}; },
    onTheme: () => () => {},
    onWindowState: () => () => {},
    command: async (id, arg) => {
      calls.push([id, arg]);
      if (id === 'setProxy' && rejectProxy) {
        throw new Error("Error invoking remote method 'shell:update-center-command': Error: 仅支持 HTTP 代理");
      }
      return initial;
    },
    close: async () => {},
  };
  const sandbox = {
    document: doc,
    window: {
      whaleUpdateCenter: api,
      shellFeedback: {
        notice: (opts) => {
          notices.push(opts);
          return { close: () => { closedToasts += 1; } };
        },
      },
    },
    location: { search: '' },
    URLSearchParams,
    console,
    Date,
    Error,
  };
  vm.runInNewContext(fs.readFileSync(path.join(__dirname, '../shared/focus.js'), 'utf8'), sandbox);
  vm.runInNewContext(fs.readFileSync(path.join(__dirname, 'update-center-model.js'), 'utf8'), sandbox);
  vm.runInNewContext(fs.readFileSync(path.join(__dirname, 'update-center.js'), 'utf8'), sandbox);
  await new Promise((r) => setImmediate(r));

  assert.equal(doc.activeElement, center, 'moves initial focus to dialog container');
  assert.deepEqual(byId.get('actions').children.map((b) => b.dataset.actionKey), ['cancel:', 'pause:'], 'renders actions left-to-right');
  const firstAction = byId.get('actions').children[0];
  firstAction.focus();
  onPush({
    ...initial,
    progress: { received: 50 * MB, total: 100 * MB, bytesPerSecond: 2 * MB, etaSeconds: 25 },
  });
  assert.equal(byId.get('actions').children[0], firstAction, 'reuses action buttons across progress ticks');
  assert.equal(doc.activeElement, firstAction, 'preserves focus on action button');
  assert.equal(byId.get('bar-fill').style.transform, 'scaleX(0.5)');

  // Phase transition downloading -> paused replaces buttons; focus stays on matching 'cancel:' button.
  onPush({ ...initial, phase: 'paused' });
  assert.equal(doc.activeElement, byId.get('actions').children[0], 'preserves focus on matching action key across phase replacement');
  assert.equal(doc.activeElement.dataset.actionKey, 'cancel:');

  // Phase transition paused -> verifying removes cancel and disables install; focus falls back to dialog container.
  onPush({ ...initial, phase: 'verifying' });
  assert.equal(doc.activeElement, center, 'falls back to dialog container when previous action disappears and remaining action is disabled');

  // Restore downloading phase for remaining tab/radio/proxy assertions.
  onPush(initial);

  const tabs = byId.get('notes-tabs').children;
  tabs[0].dispatch('keydown', { key: 'ArrowRight' });
  assert.equal(doc.activeElement, tabs[1]);
  assert.equal(tabs[1].getAttribute('aria-selected'), 'true');
  assert.equal(tabs[1].tabIndex, 0);
  assert.equal(tabs[0].tabIndex, -1);

  const radios = byId.get('routes').children;
  radios[0].dispatch('keydown', { key: 'ArrowRight' });
  assert.equal(doc.activeElement, radios[1]);
  assert.deepEqual(calls.at(-1), ['setRoute', 'github']);
  await new Promise((r) => setImmediate(r));

  const focusables = center.querySelectorAll('focusable');
  focusables.at(-1).focus();
  for (const fn of docListeners.get('keydown') || []) {
    fn({ key: 'Tab', shiftKey: false, preventDefault() {} });
  }
  assert.equal(doc.activeElement, focusables[0], 'Tab wraps inside dialog');

  const proxy = byId.get('proxy');
  const proxyError = byId.get('proxy-error');
  rejectProxy = true;
  proxy.value = 'socks5://bad';
  proxy.dispatch('change');
  await new Promise((r) => setImmediate(r));
  assert.equal(proxy.getAttribute('aria-invalid'), 'true');
  assert.equal(proxy.getAttribute('aria-describedby'), 'proxy-error');
  assert.equal(proxy.getAttribute('aria-errormessage'), 'proxy-error');
  assert.equal(proxyError.hidden, false);
  assert.equal(proxyError.textContent, '代理设置无效，请检查 HTTP 代理地址后重试。');
  assert.equal(notices.length, 0, 'proxy validation error uses persistent inline text instead of auto-dismissing toast');

  rejectProxy = false;
  proxy.value = 'http://127.0.0.1:7890';
  proxy.dispatch('change');
  await new Promise((r) => setImmediate(r));
  assert.equal(proxy.getAttribute('aria-invalid'), 'false');
  assert.equal(proxy.getAttribute('aria-describedby'), null);
  assert.equal(proxy.getAttribute('aria-errormessage'), null);
  assert.equal(proxyError.hidden, true);
  assert.equal(proxyError.textContent, '');
  assert.equal(closedToasts, 0);
});

test('describeCommandError cleans IPC prefixes and maps all commands to accurate error copy and retry actions', () => {
  assert.equal(
    cleanErrorMessage(new Error("Error invoking remote method 'shell:update-center-command': Error: ETIMEDOUT")),
    'ETIMEDOUT',
  );

  const cases = [
    ['check', undefined, 'check', /^检查更新失败：/, 'check', undefined],
    ['download', undefined, 'download', /^下载未完成：/, 'download', undefined],
    ['downloadFull', undefined, 'download', /^下载未完成：/, 'downloadFull', undefined],
    ['resume', undefined, 'download', /^下载未完成：/, 'resume', undefined],
    ['install', undefined, 'install', /^未能启动安装程序：/, 'install', undefined],
    ['installVersion', 'v0.3.13', 'install', /^未能启动安装程序：/, 'installVersion', 'v0.3.13'],
    ['setRoute', 'github', 'setRoute', /^切换线路失败：/, 'setRoute', 'github'],
    ['setAutoDownload', false, 'setAutoDownload', /^自动下载设置保存失败：/, 'setAutoDownload', false],
    ['pause', undefined, 'pause', /^暂停下载失败：/, 'pause', undefined],
    ['cancel', undefined, 'cancel', /^取消下载失败：/, 'cancel', undefined],
  ];

  for (const [cmd, arg, expectedOp, expectedLead, expectedRetryId, expectedRetryArg] of cases) {
    const err = describeCommandError(cmd, arg, new Error(`Error invoking remote method 'shell:update-center-command': Error: ${cmd} boom`));
    assert.equal(err.operation, expectedOp);
    assert.equal(err.message, `${cmd} boom`);
    const model = describe({ ...base, phase: 'error', error: err });
    assert.match(model.problem.text, expectedLead);
    assert.match(model.problem.text, new RegExp(`${cmd} boom`));
    assert.equal(model.actions[0].id, expectedRetryId);
    assert.equal(model.actions[0].arg, expectedRetryArg);
  }
});

test('update-center renders pending immediately, streams live pushes, maps rejected commands, and clears inline proxy errors on revert/clear', async () => {
  const fs = require('node:fs');
  const path = require('node:path');
  const vm = require('node:vm');

  class El {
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
      this.tabIndex = 0;
      this._text = '';
      this.value = '';
      this.checked = false;
      const cls = new Set();
      this.classList = {
        add: (...names) => names.forEach((n) => cls.add(n)),
        remove: (...names) => names.forEach((n) => cls.delete(n)),
        toggle: (n, on) => (on ? cls.add(n) : cls.delete(n)),
        contains: (n) => cls.has(n),
      };
    }
    set className(v) { this._className = v; }
    get className() { return this._className || ''; }
    set textContent(v) { this._text = String(v); }
    get textContent() { return this._text; }
    setAttribute(k, v) { this.attrs.set(k, String(v)); }
    getAttribute(k) { return this.attrs.get(k) ?? null; }
    removeAttribute(k) { this.attrs.delete(k); }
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
    blur() { if (doc.activeElement === this) doc.activeElement = null; }
    appendChild(child) { child.parentNode = this; this.children.push(child); return child; }
    replaceChildren(...nodes) {
      for (const c of this.children) c.parentNode = null;
      this.children = [];
      for (const n of nodes) this.appendChild(n);
    }
    closest(sel) {
      let cur = this;
      while (cur) {
        if (sel === '[hidden]' && cur.hidden) return cur;
        cur = cur.parentNode;
      }
      return null;
    }
    querySelector(sel) { return sel === '.bar' ? (this.children[0] || null) : null; }
    querySelectorAll() { return []; }
  }

  const byId = new Map();
  const make = (id, tag = 'div') => {
    const el = new El(tag, id);
    byId.set(id, el);
    return el;
  };
  const center = make('center', 'section');
  center.tabIndex = -1;
  const barWrap = new El('div');
  barWrap.className = 'bar';
  const progress = make('progress');
  progress.appendChild(barWrap);
  center.appendChild(progress);
  for (const id of ['headline', 'badge', 'subline', 'bar-fill', 'progress-text', 'problem', 'problem-text',
    'problem-actions', 'content', 'notes', 'notes-tabs', 'routes', 'auto-download', 'proxy',
    'proxy-error', 'proxy-hint', 'actions', 'close']) {
    const tag = (id === 'proxy' || id === 'auto-download') ? 'input' : (id === 'close' ? 'button' : 'div');
    center.appendChild(make(id, tag));
  }
  byId.get('proxy').setAttribute('aria-describedby', 'proxy-hint');
  byId.get('proxy-error').hidden = true;

  const docEl = new El('html');
  docEl.toggleAttribute = (k, on) => { if (on) docEl.attrs.set(k, ''); else docEl.attrs.delete(k); };
  const bodyEl = new El('body');
  bodyEl.toggleAttribute = (k, on) => { if (on) bodyEl.attrs.set(k, ''); else bodyEl.attrs.delete(k); };
  const doc = {
    activeElement: null,
    documentElement: docEl,
    body: bodyEl,
    getElementById: (id) => byId.get(id) || null,
    createElement: (tag) => new El(tag),
    addEventListener: () => {},
  };

  let onPush = null;
  const calls = [];
  /** @type {Array<{ resolve: (v: any) => void, reject: (e: any) => void }>} */
  const deferred = [];
  const initial = { ...base, phase: 'available', proxy: 'http://127.0.0.1:7890' };
  const api = {
    state: async () => initial,
    subscribe: (fn) => { onPush = fn; return () => {}; },
    onTheme: () => () => {},
    onWindowState: () => () => {},
    command: (id, arg) => {
      calls.push([id, arg]);
      return new Promise((resolve, reject) => { deferred.push({ resolve, reject }); });
    },
    close: async () => {},
  };

  const liveSandbox = {
    document: doc,
    window: { whaleUpdateCenter: api },
    location: { search: '' },
    URLSearchParams,
    console,
    Date,
    Error,
  };
  vm.runInNewContext(fs.readFileSync(path.join(__dirname, 'update-center-model.js'), 'utf8'), liveSandbox);
  vm.runInNewContext(fs.readFileSync(path.join(__dirname, 'update-center.js'), 'utf8'), liveSandbox);
  await new Promise((r) => setImmediate(r));

  // 1. Immediate pending render + live subscribe updates during an active download command.
  const downloadBtn = byId.get('actions').children[0];
  assert.equal(downloadBtn.disabled, false);
  downloadBtn.dispatch('click');
  assert.deepEqual(calls.at(-1), ['download', undefined]);
  assert.equal(byId.get('actions').children[0].disabled, true, 'disables action immediately while pending');
  assert.equal(byId.get('proxy').disabled, true, 'disables proxy immediately while pending');
  assert.equal(byId.get('auto-download').disabled, true, 'disables auto-download immediately while pending');

  // Stream live downloading + verifying snapshots while command is still pending.
  onPush({
    ...initial,
    phase: 'downloading',
    progress: { received: 40 * MB, total: 100 * MB, bytesPerSecond: 4 * MB, etaSeconds: 15 },
  });
  assert.equal(byId.get('headline').textContent, '正在下载 v0.3.13');
  assert.equal(byId.get('bar-fill').style.transform, 'scaleX(0.4)');
  assert.equal(byId.get('actions').children[0].disabled, true, 'keeps controls disabled during live push while pending');

  onPush({ ...initial, phase: 'verifying' });
  assert.equal(byId.get('headline').textContent, '正在验证 v0.3.13');

  // If the command rejects after a push, the error still paints with the mapped 'download' operation and retry command.
  deferred.shift().reject(new Error("Error invoking remote method 'shell:update-center-command': Error: 下载连接中断"));
  await new Promise((r) => setImmediate(r));
  assert.equal(byId.get('problem').hidden, false);
  assert.equal(byId.get('problem-text').textContent, '下载未完成：下载连接中断');
  assert.equal(byId.get('actions').children[0].disabled, false);
  byId.get('actions').children[0].dispatch('click');
  assert.deepEqual(calls.at(-1), ['download', undefined], 'retries the failed download command');
  deferred.shift().resolve({ ...initial, phase: 'ready' });
  await new Promise((r) => setImmediate(r));

  // 2. Rejected install command shows install error copy and retries install.
  byId.get('actions').children.find((b) => b.dataset.actionKey === 'install:').dispatch('click');
  assert.deepEqual(calls.at(-1), ['install', undefined]);
  onPush({ ...initial, phase: 'installing' });
  assert.equal(byId.get('headline').textContent, '正在安装 v0.3.13');
  deferred.shift().reject(new Error('权限不足'));
  await new Promise((r) => setImmediate(r));
  assert.equal(byId.get('problem-text').textContent, '未能启动安装程序：权限不足');
  byId.get('actions').children[0].dispatch('click');
  assert.deepEqual(calls.at(-1), ['install', undefined], 'retries the failed install command');
  deferred.shift().resolve(initial);
  await new Promise((r) => setImmediate(r));

  // 3. Rejected setRoute command shows route error copy and retries setRoute with the same route argument.
  byId.get('routes').children[1].dispatch('click');
  assert.deepEqual(calls.at(-1), ['setRoute', 'github']);
  deferred.shift().reject(new Error('线路不可用'));
  await new Promise((r) => setImmediate(r));
  assert.equal(byId.get('problem-text').textContent, '切换线路失败：线路不可用');
  byId.get('actions').children[0].dispatch('click');
  assert.deepEqual(calls.at(-1), ['setRoute', 'github'], 'retries setRoute with the original route arg');
  deferred.shift().resolve(initial);
  await new Promise((r) => setImmediate(r));

  // 4. saveProxy renders pending immediately, shows persistent inline error on rejection, and clears on revert or clear.
  const proxy = byId.get('proxy');
  const proxyError = byId.get('proxy-error');
  proxy.value = 'socks5://127.0.0.1:1080';
  proxy.dispatch('change');
  assert.equal(proxy.disabled, true, 'saveProxy disables controls immediately while pending');
  assert.equal(proxy.value, 'socks5://127.0.0.1:1080', 'preserves typed proxy while saveProxy is pending');
  deferred.shift().reject(new Error("Error invoking remote method 'shell:update-center-command': Error: 仅支持 HTTP 代理"));
  await new Promise((r) => setImmediate(r));
  assert.equal(proxy.disabled, false);
  assert.equal(proxy.value, 'socks5://127.0.0.1:1080', 'preserves rejected proxy value so the user can edit it');
  assert.equal(proxy.getAttribute('aria-invalid'), 'true');
  assert.equal(proxy.getAttribute('aria-describedby'), 'proxy-error');
  assert.equal(proxy.getAttribute('aria-errormessage'), 'proxy-error');
  assert.equal(proxyError.hidden, false);
  assert.equal(proxyError.textContent, '代理设置无效，请检查 HTTP 代理地址后重试。');

  // Clearing the invalid value while focused clears inline error without overwriting input on background push.
  proxy.focus();
  proxy.value = '';
  proxy.dispatch('input');
  assert.equal(proxy.getAttribute('aria-invalid'), 'false');
  assert.equal(proxy.getAttribute('aria-describedby'), null);
  assert.equal(proxy.getAttribute('aria-errormessage'), null);
  assert.equal(proxyError.hidden, true);
  onPush({ ...initial, phase: 'checking' });
  assert.equal(proxy.value, '', 'preserves focused unsaved input across pushes');

  // Re-trigger error and revert to view.proxy to verify clearing on revert.
  proxy.blur();
  proxy.value = 'ftp://bad';
  proxy.dispatch('change');
  deferred.shift().reject(new Error('仅支持 HTTP 代理'));
  await new Promise((r) => setImmediate(r));
  assert.equal(proxyError.hidden, false);
  proxy.value = 'http://127.0.0.1:7890';
  proxy.dispatch('input');
  assert.equal(proxy.getAttribute('aria-invalid'), 'false');
  assert.equal(proxy.getAttribute('aria-errormessage'), null);
  assert.equal(proxyError.hidden, true);
});

test('update-center stylesheet themes full-viewport backdrop, 28px rounded close button, and monochrome toggle', () => {
  const fs = require('node:fs');
  const path = require('node:path');
  const html = fs.readFileSync(path.join(__dirname, 'update-center.html'), 'utf8');
  const css = fs.readFileSync(path.join(__dirname, 'update-center.css'), 'utf8');
  assert.match(html, /<body\b[^>]*class="[^"]*\bupdate-center\b/);
  assert.match(html, /<button\b[^>]*id="close"[^>]*class="[^"]*\bclose\b/);
  assert.match(css, /body\.update-center::before\s*\{[^}]*background:\s*var\(--dsw-alias-bg-base\);[^}]*backdrop-filter:\s*none;/s);
  assert.match(css, /main#center\s+header\s+\.close\s*\{[^}]*width:\s*28px;[^}]*height:\s*28px;[^}]*border-radius:\s*var\(--dsw-radius-sm\);[^}]*background:\s*transparent;/s);
  assert.match(css, /main#center\s+header\s+\.close:hover:not\(:disabled\)\s*\{[^}]*background:\s*var\(--dsw-alias-interactive-bg-hover\);/s);
  assert.match(css, /\.toggle\s+input:checked\s*\{[^}]*background:\s*var\(--dsw-alias-switch-track-checked\);/s);
  assert.match(css, /\.toggle\s+input:checked::after\s*\{[^}]*background:\s*var\(--dsw-alias-switch-thumb-checked\);/s);
});

test('update-center reveals error state on startup IPC rejection, supports guarded retry, and falls back to window.close()', async () => {
  const fs = require('node:fs');
  const path = require('node:path');
  const vm = require('node:vm');
  const html = fs.readFileSync(path.join(__dirname, 'update-center.html'), 'utf8');
  assert.match(html, /<script\s+src="ipc-resilience\.js"><\/script>/);
  assert.match(html, /id="problem"[^>]*role="alert"/);

  class El {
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
      this.tabIndex = 0;
      this._text = '';
      const cls = new Set();
      this.classList = {
        add: (...names) => names.forEach((n) => cls.add(n)),
        remove: (...names) => names.forEach((n) => cls.delete(n)),
        toggle: (n, on) => (on ? cls.add(n) : cls.delete(n)),
        contains: (n) => cls.has(n),
      };
    }
    set className(v) { this._className = v; }
    get className() { return this._className || ''; }
    set textContent(v) { this._text = String(v); }
    get textContent() { return this._text; }
    setAttribute(k, v) { this.attrs.set(k, String(v)); }
    getAttribute(k) { return this.attrs.get(k) ?? null; }
    removeAttribute(k) { this.attrs.delete(k); }
    toggleAttribute(k, on) { if (on) this.attrs.set(k, ''); else this.attrs.delete(k); }
    addEventListener(type, fn) {
      if (!this.listeners.has(type)) this.listeners.set(type, []);
      this.listeners.get(type).push(fn);
    }
    click() {
      for (const fn of this.listeners.get('click') || []) fn({ target: this, preventDefault() {} });
    }
    focus() { doc.activeElement = this; }
    appendChild(child) { child.parentNode = this; this.children.push(child); return child; }
    replaceChildren(...nodes) {
      for (const c of this.children) c.parentNode = null;
      this.children = [];
      for (const n of nodes) this.appendChild(n);
    }
    closest(sel) {
      let cur = this;
      while (cur) {
        if (sel === '[hidden]' && cur.hidden) return cur;
        cur = cur.parentNode;
      }
      return null;
    }
    querySelector() { return null; }
    querySelectorAll() { return []; }
  }

  const byId = new Map();
  const make = (id, tag = 'div') => {
    const el = new El(tag, id);
    byId.set(id, el);
    return el;
  };
  const center = make('center', 'main');
  center.tabIndex = -1;
  for (const id of ['headline', 'badge', 'subline', 'progress', 'bar-fill', 'progress-text',
    'problem', 'problem-text', 'problem-actions', 'content', 'notes', 'notes-tabs',
    'preferences', 'routes', 'auto-download', 'proxy', 'actions', 'close']) {
    const tag = (id === 'proxy' || id === 'auto-download') ? 'input' : (id === 'close' ? 'button' : 'div');
    center.appendChild(make(id, tag));
  }
  byId.get('problem').hidden = true;
  const docListeners = new Map();
  const doc = {
    activeElement: null,
    documentElement: new El('html'),
    body: new El('body'),
    getElementById: (id) => byId.get(id) || null,
    createElement: (tag) => new El(tag),
    addEventListener: (t, fn) => {
      if (!docListeners.has(t)) docListeners.set(t, []);
      docListeners.get(t).push(fn);
    },
  };

  let stateCalls = 0;
  let shouldRejectState = true;
  let closeCalls = 0;
  let windowClosed = 0;
  const api = {
    state: async () => {
      stateCalls += 1;
      if (shouldRejectState) {
        throw new Error("Error invoking remote method 'shell:update-center-state': Error: 无法连接到更新服务");
      }
      return { ...base, phase: 'current', target: null, plan: null };
    },
    subscribe: () => () => {},
    onTheme: () => () => {},
    onWindowState: () => () => {},
    command: async () => ({ ...base, phase: 'current', target: null, plan: null }),
    close: async () => {
      closeCalls += 1;
      throw new Error('close ipc rejected');
    },
  };
  const win = {
    whaleUpdateCenter: api,
    shellI18n: (() => {
      const shellI18n = require('../shared/shell-i18n');
      return {
        t: (key, vars, locale) => shellI18n.t(key, vars, locale || 'en'),
        getLocale: () => 'en',
        setLocale: () => 'en',
        hydrate: () => {},
        subscribe: () => () => {},
      };
    })(),
    close: () => { windowClosed += 1; },
  };
  const sandbox = {
    document: doc,
    window: win,
    location: { search: '?locale=en' },
    URLSearchParams,
    console,
    Date,
    Error,
  };
  vm.runInNewContext(fs.readFileSync(path.join(__dirname, 'ipc-resilience.js'), 'utf8'), sandbox);
  sandbox.window.dshIpcResilience = sandbox.dshIpcResilience;
  vm.runInNewContext(fs.readFileSync(path.join(__dirname, 'update-center-model.js'), 'utf8'), sandbox);
  vm.runInNewContext(fs.readFileSync(path.join(__dirname, 'update-center.js'), 'utf8'), sandbox);
  await new Promise((r) => setImmediate(r));

  assert.equal(doc.body.classList.contains('visible'), true, 'reveals overlay on startup rejection');
  assert.equal(byId.get('problem').hidden, false);
  assert.equal(byId.get('headline').textContent, 'Couldn’t load update status');
  assert.equal(byId.get('subline').textContent, 'Couldn’t start the update service. Try again.');
  assert.equal(byId.get('problem-text').textContent, 'Unknown cause. Try again.');
  assert.equal(byId.get('preferences').getAttribute('data-startup-error'), 'true');
  assert.equal(byId.get('proxy').disabled, true);
  assert.equal(byId.get('auto-download').disabled, true);
  assert.equal(doc.activeElement, center, 'moves focus into #center on startup failure');

  const actionButtons = byId.get('actions').children;
  assert.deepEqual(actionButtons.map((b) => b.textContent), ['Retry', 'Close']);
  const cjk = /[\u3400-\u9fff]/u;
  for (const id of ['headline', 'subline', 'problem-text', 'problem-actions', 'actions']) {
    assert.doesNotMatch(byId.get(id).textContent, cjk, `English startup UI #${id}`);
  }

  // Escape dismisses safely and falls back to window.close() when api.close() rejects.
  for (const fn of docListeners.get('keydown') || []) {
    fn({ key: 'Escape', preventDefault() {} });
  }
  await new Promise((r) => setImmediate(r));
  assert.equal(closeCalls, 1);
  assert.equal(windowClosed, 1);

  // Close button also falls back to window.close().
  byId.get('close').click();
  await new Promise((r) => setImmediate(r));
  assert.equal(closeCalls, 2);
  assert.equal(windowClosed, 2);

  // Retry recovers into live state and re-enables preferences.
  shouldRejectState = false;
  actionButtons[0].click();
  await new Promise((r) => setImmediate(r));
  assert.equal(stateCalls, 2);
  assert.equal(byId.get('problem').hidden, true);
  assert.equal(byId.get('preferences').getAttribute('data-startup-error'), null);
  assert.equal(byId.get('proxy').disabled, false);
  assert.equal(byId.get('headline').textContent, 'Up to date v0.3.12');
});

test('describe() and formatEta() render English copy with zero Chinese characters when locale is en', () => {
  const cjk = /[\u4e00-\u9fff]/;
  const views = [
    { ...base, phase: 'idle', target: null, plan: null },
    { ...base, phase: 'current', target: null, plan: null, checkedAt: new Date(2026, 3, 18, 9, 5).getTime() },
    { ...base, phase: 'checking', target: null, plan: null },
    { ...base, phase: 'available', plan: { method: 'delta', downloadBytes: 12 * MB, fullBytes: 140 * MB } },
    { ...base, phase: 'downloading', explicit: false, progress: { received: 20 * MB, total: 100 * MB, bytesPerSecond: 4 * MB, etaSeconds: 20, resumedFrom: 5 * MB, retrying: { attempt: 2, maxAttempts: 3 } } },
    { ...base, phase: 'paused', progress: { received: 20 * MB, total: 100 * MB } },
    { ...base, phase: 'verifying' },
    { ...base, phase: 'ready', platform: 'win32' },
    { ...base, phase: 'ready', platform: 'darwin', error: { manual: true } },
    { ...base, phase: 'installing' },
    { ...base, phase: 'error', plan: { method: 'delta', downloadBytes: 12 * MB, fullBytes: 140 * MB }, progress: { received: 10 * MB, total: 100 * MB }, error: { operation: 'download', message: 'timeout', network: true, canResume: true, suggestRoute: 'github' } },
  ];

  for (const snapshot of views) {
    const model = describe(snapshot, 'en');
    assert.doesNotMatch(model.headline, cjk, `headline: ${model.headline}`);
    assert.doesNotMatch(model.subline, cjk, `subline: ${model.subline}`);
    if (model.badge) assert.doesNotMatch(model.badge.text, cjk, `badge: ${model.badge.text}`);
    if (model.progress) assert.doesNotMatch(model.progress.text, cjk, `progress: ${model.progress.text}`);
    if (model.problem) {
      assert.doesNotMatch(model.problem.text, cjk, `problem: ${model.problem.text}`);
      for (const act of model.problem.actions) assert.doesNotMatch(act.label, cjk);
    }
    for (const act of model.actions) assert.doesNotMatch(act.label, cjk, `action: ${act.label}`);
  }

  assert.equal(formatEta(25, 'en'), '~25s left');
  assert.equal(formatEta(180, 'en'), '~3m left');
  assert.equal(formatEta(3700, 'en'), '~1h 2m left');
  assert.deepEqual(
    describe({ ...base, phase: 'ready', platform: 'win32' }, 'en').actions.map((a) => a.label),
    ['Later', 'Install and restart'],
  );
  assert.deepEqual(
    describe({ ...base, phase: 'ready', platform: 'darwin' }, 'en').actions.map((a) => a.label),
    ['Later', 'Open installer'],
  );
});
