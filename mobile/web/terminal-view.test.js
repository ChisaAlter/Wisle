import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { runInNewContext } from 'node:vm';
import { renderTerminalView, updateTerminalOutputDom, detachTerminalRenderer } from './app/terminal-renderer.js';

const webDir = dirname(fileURLToPath(import.meta.url));

class FakeElement {
  constructor(tag) {
    this.tagName = String(tag).toUpperCase();
    this.children = [];
    this.parentElement = null;
    this.attributes = new Map();
    this.dataset = {};
    this.style = {};
    this.listeners = new Map();
    this.className = '';
    this.textContent = '';
    this.value = '';
    this.disabled = false;
    this.hidden = false;
    this.isConnected = true;
    this.scrollTop = 0;
    this.scrollHeight = 1000;
    this.clientHeight = 280;
  }

  setAttribute(name, value) {
    const str = String(value);
    this.attributes.set(name, str);
    if (name === 'class') this.className = str;
    if (name === 'hidden') this.hidden = true;
    if (name === 'disabled') this.disabled = true;
    if (name.startsWith('data-')) {
      const key = name.slice(5).replace(/-([a-z])/g, (_, c) => c.toUpperCase());
      this.dataset[key] = str;
    }
  }

  getAttribute(name) {
    return this.attributes.has(name) ? this.attributes.get(name) : null;
  }

  appendChild(node) {
    if (node) {
      if (typeof node === 'object') node.parentElement = this;
      this.children.push(node);
    }
    return node;
  }

  append(...nodes) {
    for (const node of nodes) {
      if (!node) continue;
      this.appendChild(node);
    }
  }

  contains(target) {
    if (!target) return false;
    if (target === this) return true;
    return this.children.some((child) => typeof child?.contains === 'function' && child.contains(target));
  }

  addEventListener(type, fn, opts) {
    const signal = typeof opts === 'object' && opts ? opts.signal : null;
    if (signal?.aborted) return;
    if (!this.listeners.has(type)) this.listeners.set(type, new Set());
    this.listeners.get(type).add(fn);
    if (signal) {
      signal.addEventListener('abort', () => {
        this.listeners.get(type)?.delete(fn);
      }, { once: true });
    }
  }

  removeEventListener(type, fn) {
    this.listeners.get(type)?.delete(fn);
  }

  dispatchEvent(event) {
    for (const fn of [...(this.listeners.get(event.type) || [])]) fn(event);
  }

  getBoundingClientRect() {
    return { width: 360, height: 280 };
  }

  querySelector(selector) {
    const m = /^pre\[data-term-output="(.+)"\]$/.exec(selector);
    const find = (el) => {
      if (!Array.isArray(el?.children)) return null;
      for (const child of el.children) {
        if (!child || typeof child !== 'object') continue;
        if (m && child.tagName === 'PRE' && child.getAttribute('data-term-output') === m[1]) return child;
        if (selector.startsWith('.') && String(child.className || '').split(/\s+/).includes(selector.slice(1))) return child;
        const nested = find(child);
        if (nested) return nested;
      }
      return null;
    };
    return find(this);
  }

  querySelectorAll(selector) {
    const results = [];
    const walk = (el) => {
      for (const child of el.children) {
        if (!child || typeof child !== 'object') continue;
        if (selector.startsWith('.') && String(child.className).split(/\s+/).includes(selector.slice(1))) results.push(child);
        walk(child);
      }
    };
    walk(this);
    return results;
  }
}

function withTerminalEnv(fn) {
  const prevDoc = globalThis.document;
  const prevWin = globalThis.window;
  const prevCss = globalThis.CSS;
  const prevRO = globalThis.ResizeObserver;
  const prevRAF = globalThis.requestAnimationFrame;
  const prevCAF = globalThis.cancelAnimationFrame;

  const docListeners = new Map();
  const winListeners = new Map();
  const vvListeners = new Map();
  let selection = { isCollapsed: true, rangeCount: 0, anchorNode: null, focusNode: null };
  let activeObservers = [];
  let nextFrameId = 1;
  const frames = new Map();

  const bindMap = (map) => ({
    addEventListener(type, fn, opts) {
      const signal = typeof opts === 'object' && opts ? opts.signal : null;
      if (signal?.aborted) return;
      if (!map.has(type)) map.set(type, new Set());
      map.get(type).add(fn);
      if (signal) signal.addEventListener('abort', () => { map.get(type)?.delete(fn); }, { once: true });
    },
    removeEventListener(type, fn) { map.get(type)?.delete(fn); },
    dispatch(type, event = { type }) { for (const h of [...(map.get(type) || [])]) h(event); },
    count(type) { return map.get(type)?.size || 0; },
  });

  const docBus = bindMap(docListeners);
  const winBus = bindMap(winListeners);
  const vvBus = bindMap(vvListeners);

  globalThis.document = {
    createElement: (tag) => new FakeElement(tag),
    createTextNode: (text) => ({ nodeType: 3, textContent: String(text) }),
    addEventListener: docBus.addEventListener,
    removeEventListener: docBus.removeEventListener,
  };
  globalThis.window = {
    addEventListener: winBus.addEventListener,
    removeEventListener: winBus.removeEventListener,
    visualViewport: {
      addEventListener: vvBus.addEventListener,
      removeEventListener: vvBus.removeEventListener,
    },
    setTimeout: globalThis.setTimeout.bind(globalThis),
    clearTimeout: globalThis.clearTimeout.bind(globalThis),
    getSelection: () => selection,
  };
  globalThis.CSS = { escape: (s) => String(s) };
  globalThis.ResizeObserver = class FakeResizeObserver {
    constructor(cb) {
      this.cb = cb;
      this.disconnected = false;
      activeObservers.push(this);
    }
    observe() {}
    disconnect() { this.disconnected = true; }
  };
  globalThis.requestAnimationFrame = (cb) => {
    const id = nextFrameId++;
    frames.set(id, cb);
    return id;
  };
  globalThis.cancelAnimationFrame = (id) => {
    frames.delete(id);
  };

  try {
    return fn({
      docBus,
      winBus,
      vvBus,
      activeObservers,
      setSelection: (next) => { selection = next; },
      flushFrames: () => {
        const list = [...frames.values()];
        frames.clear();
        for (const cb of list) cb();
      },
    });
  } finally {
    detachTerminalRenderer();
    globalThis.document = prevDoc;
    globalThis.window = prevWin;
    globalThis.CSS = prevCss;
    globalThis.ResizeObserver = prevRO;
    globalThis.requestAnimationFrame = prevRAF;
    globalThis.cancelAnimationFrame = prevCAF;
  }
}

test('terminal-renderer preserves scroll position and selection when scrolled up, then resumes on scroll-to-bottom click', () => {
  withTerminalEnv(({ docBus, setSelection }) => {
    const container = new FakeElement('div');
    const pane = {
      activeId: 't1',
      terminals: [{ id: 't1', title: 'bash' }],
      commands: new Map(),
      buffers: new Map([['t1', { getText: () => 'line 1\nline 2' }]]),
      loading: false,
      busy: false,
      error: '',
      renaming: false,
      confirmKillId: '',
      registration: null,
    };
    renderTerminalView(container, {
      pane,
      cwd: '/repo',
      busy: false,
      onCreate: () => {},
      onSelect: () => {},
      onRequestKill: () => {},
      onRefresh: () => {},
      onSendText: () => true,
      onResize: () => {},
    });

    const viewport = container.querySelector('.term-viewport');
    const pre = container.querySelector('pre[data-term-output="t1"]');
    const jumpBtn = container.querySelector('.term-scroll-bottom');
    assert.ok(viewport && pre && jumpBtn);
    assert.equal(jumpBtn.hidden, true);

    // At bottom: new output auto-follows bottom.
    viewport.scrollHeight = 1000;
    viewport.clientHeight = 280;
    viewport.scrollTop = 720;
    assert.equal(updateTerminalOutputDom(container, 't1', 'line 1\nline 2\nline 3'), true);
    assert.equal(pre.textContent, 'line 1\nline 2\nline 3');
    assert.equal(viewport.scrollTop, 1000);
    assert.equal(jumpBtn.hidden, true);

    // User scrolls up > 24px: output must not hijack scrollTop and jump button becomes visible.
    viewport.scrollTop = 200;
    viewport.dispatchEvent({ type: 'scroll' });
    assert.equal(jumpBtn.hidden, false);

    assert.equal(updateTerminalOutputDom(container, 't1', 'line 1\nline 2\nline 3\nline 4'), true);
    assert.equal(pre.textContent, 'line 1\nline 2\nline 3\nline 4');
    assert.equal(viewport.scrollTop, 200, 'scrollTop must stay pinned at user reading position');

    // User selects text while scrolled up: incoming output defers DOM rewrite until selection clears.
    setSelection({ isCollapsed: false, rangeCount: 1, anchorNode: pre, focusNode: pre });
    assert.equal(updateTerminalOutputDom(container, 't1', 'line 1\nline 2\nline 3\nline 4\nline 5'), true);
    assert.equal(pre.textContent, 'line 1\nline 2\nline 3\nline 4', 'selection must not be disrupted by textContent rewrite');

    // Clearing selection flushes deferred text without hijacking scroll position.
    setSelection({ isCollapsed: true, rangeCount: 0, anchorNode: null, focusNode: null });
    docBus.dispatch('selectionchange');
    assert.equal(pre.textContent, 'line 1\nline 2\nline 3\nline 4\nline 5');
    assert.equal(viewport.scrollTop, 200);

    // Clicking jump button scrolls back to bottom and hides button.
    jumpBtn.dispatchEvent({ type: 'click' });
    assert.equal(jumpBtn.hidden, true);
    assert.equal(viewport.scrollTop, 1000);
  });
});

test('detachTerminalRenderer releases ResizeObserver and AbortController-bound global listeners', () => {
  withTerminalEnv(({ docBus, winBus, vvBus, activeObservers }) => {
    const container = new FakeElement('div');
    const pane = {
      activeId: 't1',
      terminals: [{ id: 't1', title: 'bash' }],
      commands: new Map(),
      buffers: new Map([['t1', { getText: () => '' }]]),
      loading: false,
      busy: false,
      error: '',
      renaming: false,
      confirmKillId: '',
      registration: null,
    };
    renderTerminalView(container, {
      pane,
      cwd: '/repo',
      busy: false,
      onCreate: () => {},
      onSelect: () => {},
      onRequestKill: () => {},
      onRefresh: () => {},
      onSendText: () => true,
      onResize: () => {},
    });

    assert.equal(activeObservers.length, 1);
    assert.equal(activeObservers[0].disconnected, false);
    assert.equal(winBus.count('resize'), 1);
    assert.equal(vvBus.count('resize'), 1);
    assert.equal(docBus.count('selectionchange'), 1);

    detachTerminalRenderer();

    assert.equal(activeObservers[0].disconnected, true);
    assert.equal(winBus.count('resize'), 0);
    assert.equal(vvBus.count('resize'), 0);
    assert.equal(docBus.count('selectionchange'), 0);
  });
});

test('terminal.js coalesces streaming output via requestAnimationFrame and resets failed dynamic imports for retry', async () => {
  const terminalSrc = readFileSync(join(webDir, 'app/terminal.js'), 'utf8');
  const settingsSrc = readFileSync(join(webDir, 'app/settings.js'), 'utf8');
  const cssSrc = readFileSync(join(webDir, 'app.css'), 'utf8');

  // Verify settings.js detaches terminal listeners on closeSettings and before replacing options DOM.
  assert.match(settingsSrc, /import\s*\{[^}]*\bdetachTerminalView\b[^}]*\}\s*from\s*'\.\/terminal\.js/);
  assert.match(settingsSrc, /export function closeSettings\(\)\s*\{\s*detachTerminalView\(\);/);
  assert.match(settingsSrc, /detachTerminalView\(\);\s*clearButtonBusy\(options\);\s*options\.replaceChildren\(\);/);

  // Verify dark-mode semantic tokens on .term-send-btn (no hardcoded #1b1b1e).
  const sendBtnBlock = cssSrc.match(/\.term-send-btn\s*\{[^}]*\}/)?.[0] || '';
  assert.match(sendBtnBlock, /var\(--dsw-alias-button-primary-fill\)/);
  assert.match(sendBtnBlock, /var\(--dsw-alias-label-primary-foreground\)/);
  assert.doesNotMatch(sendBtnBlock, /#1b1b1e/);

  // Execute terminal.js frame-coalescing + retryable loader logic in isolation.
  let importAttempts = 0;
  let shouldFailImport = true;
  const domUpdates = [];
  const frames = [];
  const fakeRenderer = {
    detachTerminalRenderer: () => {},
    renderTerminalView: () => {},
    updateTerminalOutputDom: (_root, id, text) => { domUpdates.push({ id, text }); return true; },
  };
  let streamCallback = null;
  const paneState = {
    workspaceOpen: true,
    wsTab: 'terminal',
    transport: 'chisacode',
    cwd: '/repo',
    terminalPane: null,
  };
  const fakeClient = {
    terminalClient: {
      onStreamEvent: (cb) => { streamCallback = cb; return () => {}; },
    },
  };
  const container = new FakeElement('div');
  const stripped = terminalSrc
    .replace(/\r\n/g, '\n')
    .replace(/^import\b[^;]*;\n/gm, '')
    .replace(/^export /gm, '')
    .replace(/import\('\.\/terminal-renderer\.js\?v=20261209-terminal-auto'\)/g, 'mockImportRenderer()');

  const ctx = {
    state: paneState,
    options: container,
    workspaceBody: container,
    document: { createElement: (tag) => new FakeElement(tag) },
    sessionOwner: () => ({ client: fakeClient, owns: () => true }),
    createTerminalBuffer: () => {
      let text = '';
      return {
        append(chunk) { text += chunk; },
        replaceFromRestore(chunk) { text = String(chunk); },
        replaceFromSnapshot() {},
        getText() { return text; },
      };
    },
    composerOffline: () => false,
    setToast: () => {},
    AppEvents: { RENDER_SETTINGS: 'render-settings', RENDER_WORKSPACE: 'render-workspace' },
    emit: () => {},
    descNode: (text) => Object.assign(new FakeElement('p'), { textContent: text }),
    noticeNode: (text) => Object.assign(new FakeElement('p'), { textContent: text }),
    errorNode: (text, cls) => Object.assign(new FakeElement('p'), { className: cls, textContent: text }),
    primaryButton: (label, onClick) => {
      const btn = new FakeElement('button');
      btn.textContent = label;
      btn.addEventListener('click', onClick);
      return btn;
    },
    requestAnimationFrame: (cb) => { frames.push(cb); return frames.length; },
    cancelAnimationFrame: () => {},
    mockImportRenderer: () => {
      importAttempts += 1;
      if (shouldFailImport) return Promise.reject(new Error('network offline'));
      return Promise.resolve(fakeRenderer);
    },
  };

  runInNewContext(stripped, ctx);

  // 1. First load fails -> does not throw unhandled rejection, renders retry button.
  ctx.renderTerminalInto(container);
  await new Promise((r) => setTimeout(r, 0));
  assert.equal(importAttempts, 1);

  container.children = [];
  ctx.renderTerminalInto(container);
  const errorBox = container.querySelector('.term-load-error');
  assert.ok(errorBox, 'load failure must render .term-load-error container');
  const retryBtn = errorBox.children.find((c) => c.tagName === 'BUTTON');
  assert.equal(retryBtn.textContent, '重试加载');

  // 2. Network recovers -> clicking retry re-invokes import and succeeds.
  shouldFailImport = false;
  retryBtn.dispatchEvent({ type: 'click' });
  await new Promise((r) => setTimeout(r, 0));
  assert.equal(importAttempts, 2);

  // 3. High-frequency chunks in the same frame coalesce to one DOM update.
  const pane = ctx.ensureTerminalPane();
  pane.activeId = 'term-1';
  ctx.bindStreamListener(pane, fakeClient.terminalClient);
  streamCallback({ terminalId: 'term-1', type: 'output', data: 'a' });
  streamCallback({ terminalId: 'term-1', type: 'output', data: 'b' });
  streamCallback({ terminalId: 'term-1', type: 'output', data: 'c' });
  assert.equal(frames.length, 1, 'multiple chunks in one frame should schedule a single rAF');
  assert.equal(domUpdates.length, 0, 'DOM must not update synchronously per chunk');

  frames.shift()();
  assert.deepEqual(domUpdates, [{ id: 'term-1', text: 'abc' }]);
});
