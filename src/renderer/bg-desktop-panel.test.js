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

function createBgPanelHarness({ getStateImpl, sendCommandImpl }) {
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
      this._text = '';
      this.attrs = new Map();
      this.listeners = new Map();
    }
    set textContent(v) {
      this._text = String(v);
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
    append(...nodes) { this.children.push(...nodes); }
    replaceChildren(...nodes) {
      this._text = '';
      this.children = nodes;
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
  };

  const win = {
    dshBgDesktopPanel: {
      getState: getStateImpl,
      sendCommand: sendCommandImpl,
      close: () => {},
      onState: () => () => {},
      onTheme: () => () => {},
    },
  };
  const sandbox = {
    window: win,
    document: doc,
    console,
    HTMLButtonElement: FakeButtonElement,
    HTMLInputElement: FakeInputElement,
    HTMLSelectElement: FakeSelectElement,
  };
  vm.runInNewContext(fs.readFileSync(path.join(__dirname, 'ipc-resilience.js'), 'utf8'), sandbox);
  vm.runInNewContext(fs.readFileSync(path.join(__dirname, 'bg-desktop-panel.js'), 'utf8'), sandbox);

  return { elements };
}

test('bg-desktop-panel.html adds role="alert" on #error-banner and loads ipc-resilience.js', () => {
  const html = fs.readFileSync(path.join(__dirname, 'bg-desktop-panel.html'), 'utf8');
  assert.match(html, /script-src 'self'/);
  assert.match(html, /<script\s+src="ipc-resilience\.js"\s+defer><\/script>/);
  assert.match(html, /id="error-banner"[^>]*role="alert"/);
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
