import test, { beforeEach } from 'node:test';
import assert from 'node:assert/strict';

function createFakeStorage() {
  const map = new Map();
  return {
    getItem(k) { return map.has(k) ? map.get(k) : null; },
    setItem(k, v) { map.set(String(k), String(v)); },
    removeItem(k) { map.delete(k); },
    clear() { map.clear(); },
  };
}

function createFakeEnv() {
  class FakeClassList {
    constructor(el) { this._el = el; this._set = new Set(); }
    _syncFromString(str) { this._set = new Set(String(str || '').split(/\s+/).filter(Boolean)); }
    _syncToString() { this._el._className = [...this._set].join(' '); }
    add(...names) { for (const n of names) if (n) this._set.add(n); this._syncToString(); }
    remove(...names) { for (const n of names) this._set.delete(n); this._syncToString(); }
    toggle(name, force) {
      const want = force === undefined ? !this._set.has(name) : Boolean(force);
      if (want) this._set.add(name); else this._set.delete(name);
      this._syncToString();
      return want;
    }
    contains(name) { return this._set.has(name); }
  }

  class FakeElement {
    constructor(tagName, ownerDocument, id = '') {
      this.nodeType = 1;
      this.tagName = String(tagName || 'div').toUpperCase();
      this.ownerDocument = ownerDocument;
      this.id = id;
      this._className = '';
      this.classList = new FakeClassList(this);
      this._text = '';
      this.children = [];
      this.childNodes = this.children;
      this.parentNode = null;
      this.attributes = new Map();
      this.listeners = new Map();
      this.dataset = {};
      this.style = { cssText: '', setProperty() {}, removeProperty() {} };
      this.disabled = false;
      this.hidden = false;
      this.value = '';
      this.type = '';
      this.title = '';
      this.tabIndex = 0;
      this.isConnected = true;
      this.scrollTop = 0;
      this.inert = false;
    }
    get parentElement() { return this.parentNode?.nodeType === 1 ? this.parentNode : null; }
    get firstElementChild() { return this.children.find((c) => c.nodeType === 1) || null; }
    get className() { return this._className; }
    set className(val) { this._className = String(val || ''); this.classList._syncFromString(this._className); }
    get textContent() {
      if (this.children.length) return this.children.map((c) => c.textContent ?? '').join('');
      return this._text;
    }
    set textContent(v) { this.children.length = 0; this._text = String(v ?? ''); }
    appendChild(child) { if (child !== null && child !== undefined) this.append(child); return child; }
    append(...nodes) {
      for (const n of nodes) {
        if (n === null || n === undefined) continue;
        const child = typeof n === 'string' ? this.ownerDocument.createTextNode(n) : n;
        child.parentNode = this;
        this.children.push(child);
      }
    }
    replaceChildren(...nodes) {
      for (const child of this.children) if (child && typeof child === 'object') child.parentNode = null;
      this.children.length = 0;
      this._text = '';
      this.append(...nodes);
    }
    remove() {
      if (!this.parentNode) return;
      const idx = this.parentNode.children.indexOf(this);
      if (idx >= 0) this.parentNode.children.splice(idx, 1);
      this.parentNode = null;
    }
    getAttribute(k) {
      if (k.startsWith('data-')) {
        const camel = k.slice(5).replace(/-([a-z])/g, (_, c) => c.toUpperCase());
        if (this.dataset[camel] !== undefined) return String(this.dataset[camel]);
      }
      if (k === 'class') return this._className;
      if (k === 'aria-pressed' || k === 'aria-expanded' || k === 'aria-label' || k === 'role') return this.attributes.get(k) ?? null;
      return this.attributes.has(k) ? this.attributes.get(k) : null;
    }
    setAttribute(k, v) {
      this.attributes.set(k, String(v));
      if (k === 'class') this.className = String(v);
      if (k === 'disabled') this.disabled = true;
      if (k.startsWith('data-')) {
        const camel = k.slice(5).replace(/-([a-z])/g, (_, c) => c.toUpperCase());
        this.dataset[camel] = String(v);
      }
    }
    removeAttribute(k) { this.attributes.delete(k); if (k === 'disabled') this.disabled = false; }
    hasAttribute(k) { return this.attributes.has(k); }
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
      if (this.disabled) return;
      this.dispatchEvent({ type: 'click', target: this, preventDefault() {}, stopPropagation() {} });
    }
    matches(sel) {
      return String(sel).split(',').map((s) => s.trim()).filter(Boolean).some((part) => {
        if (part.startsWith('.')) {
          return part.slice(1).split('.').every((cls) => this.classList.contains(cls));
        }
        const tagAndClass = part.match(/^([a-zA-Z]+)?(.*)$/);
        if (tagAndClass && (tagAndClass[1] || tagAndClass[2])) {
          if (tagAndClass[1] && this.tagName !== tagAndClass[1].toUpperCase()) return false;
          if (tagAndClass[2]) {
            const cls = tagAndClass[2].replace(/^\./, '');
            if (!this.classList.contains(cls)) return false;
          }
          return true;
        }
        return false;
      });
    }
    querySelectorAll(selector) {
      const parts = selector.split(',').map((s) => s.trim()).filter(Boolean);
      const out = [];
      const walk = (node) => {
        for (const child of node.children || []) {
          if (child.nodeType === 1) {
            if (parts.some((p) => child.matches(p))) out.push(child);
            walk(child);
          }
        }
      };
      walk(this);
      return out;
    }
    querySelector(selector) { return this.querySelectorAll(selector)[0] || null; }
    closest(selector) {
      for (let cur = this; cur; cur = cur.parentElement) if (cur.matches?.(selector)) return cur;
      return null;
    }
    contains(target) {
      if (target === this) return true;
      for (const child of this.children) if (child === target || child.contains?.(target)) return true;
      return false;
    }
    getBoundingClientRect() { return { top: 700, left: 20, bottom: 728, right: 140, width: 120, height: 28 }; }
    focus() { this.ownerDocument.activeElement = this; }
    blur() {}
    scrollIntoView() {}
  }

  class FakeResizeObserver { observe() {} unobserve() {} disconnect() {} }
  const win = {
    ResizeObserver: FakeResizeObserver,
    location: { origin: 'https://wisle.test', pathname: '/', search: '', hash: '' },
    innerHeight: 800, innerWidth: 390, isSecureContext: true,
    visualViewport: { height: 800, width: 390, offsetTop: 0, offsetLeft: 0, addEventListener() {}, removeEventListener() {} },
    history: { state: null, replaceState() {}, pushState() {}, back() {} },
    matchMedia() { return { matches: false, addEventListener() {}, removeEventListener() {} }; },
    getComputedStyle() { return { paddingTop: '0', paddingLeft: '0', paddingBottom: '0', paddingRight: '0' }; },
    requestAnimationFrame() { return 1; },
    cancelAnimationFrame() {},
    addEventListener() {}, removeEventListener() {},
    setTimeout, clearTimeout, setInterval, clearInterval,
    navigator: { userAgent: 'node-test' },
  };
  const byId = new Map();
  const doc = {
    defaultView: win, title: 'Wisle', visibilityState: 'visible', activeElement: null,
    getElementById(id) {
      if (!byId.has(id)) byId.set(id, new FakeElement('div', doc, id));
      return byId.get(id);
    },
    createElement(tag) { return new FakeElement(tag, doc); },
    createElementNS(ns, tag) { const n = new FakeElement(tag, doc); n.namespaceURI = ns; return n; },
    createTextNode(text) { return { nodeType: 3, textContent: String(text), children: [], childNodes: [], parentNode: null }; },
    addEventListener() {}, removeEventListener() {}, querySelectorAll() { return []; }, querySelector() { return null; },
  };
  doc.documentElement = new FakeElement('html', doc);
  doc.body = new FakeElement('body', doc);
  doc.body.append(doc.getElementById('phone'));
  return { win, doc, localStorage: createFakeStorage() };
}

const env = createFakeEnv();
globalThis.window = env.win;
globalThis.document = env.doc;
globalThis.localStorage = env.localStorage;
globalThis.location = env.win.location;
globalThis.ResizeObserver = env.win.ResizeObserver;
globalThis.requestAnimationFrame = env.win.requestAnimationFrame;
globalThis.cancelAnimationFrame = env.win.cancelAnimationFrame;
globalThis.Element = Object.getPrototypeOf(env.doc.body).constructor;
if (!env.win.Element) env.win.Element = globalThis.Element;

const contextMod = await import('./app/context.js?v=20261117-app-split');
const { state, sheetRoot } = contextMod;
const presetMod = await import('./app/preset-mode.js?v=20270101-preset-mode');
const pickersMod = await import('./app/pickers.js?v=20261117-app-split');
const chromeMod = await import('./app/chrome.js?v=20261117-app-split');
const sessionMod = await import('./app/session.js?v=20261117-app-split');
const eventsBus = await import('./app/events.js?v=20261117-app-split');
eventsBus.on(eventsBus.AppEvents.RENDER_SHEET, () => pickersMod.renderSheet());
eventsBus.handle(eventsBus.AppCommands.SESSION_REFRESH_PROJECTIONS, sessionMod.refreshProjections);
const newSessionMod = await import('./app/new-session.js?v=20261117-app-split');
eventsBus.handle(eventsBus.AppCommands.NEW_SESSION_CHOOSE_WORKSPACE, newSessionMod.chooseNewSessionWorkspace);


const rosterWithBoth = {
  presets: [{ id: 'ptc', order: 1, isDefault: true }, { id: 'chat', order: 2, isDefault: false }],
  unavailable: { standard: { id: 'standard', order: 3 }, minimal: { id: 'minimal', order: 4 }, cordis: { id: 'standard', order: 3 } },
};

function makeFakeClient(handler) {
  const calls = [];
  const client = {
    calls,
    async hostRpc(method, payload) {
      calls.push({ method, payload });
      if (handler) {
        const custom = await handler(method, payload);
        if (custom !== undefined) return custom;
      }
      if (method === 'agentPreset.select') return { ok: true, value: payload?.agentPreset };
      if (method === 'session.create') return { ok: true, value: { sessionId: 'created-1', agentPreset: payload?.agentPreset || 'ptc' } };
      if (method === 'session.projections') {
        return { ok: true, value: { values: state.sessionValues } };
      }
      return { ok: true, value: { items: [] } };
    },
  };
  return client;
}

function setSession(sessionId, row, values) {
  state.sessionId = sessionId;
  state.sessions = row ? [row] : [];
  state.events = values?.sessionListMetadata?.blank === false ? [{ type: 'user/message', seq: 1, message: { content: 'hi' } }] : [];
  state.sessionValues = values;
  state.sessionEpoch += 1;
  state.timelineLoading = false;
  state.timelineError = '';
  state.pickerSheet = '';
  state.sessionPanel = '';
  state.newSession = null;
  state.offlinePeerBanner = null;
  state.connected = true;
  state.connPhase = 'online';
  if (row) row.projections = { values: { ...values } };
}

function textsOf(nodes) {
  return nodes.map((n) => n.textContent);
}

beforeEach(() => {
  sheetRoot.replaceChildren();
  state.presetCatalog = null;
  state.connected = true;
  state.connPhase = 'online';
  state.transport = 'chisacode';
  state.cloud = null;
  state.chisacode = null;
  state.offlinePeerBanner = null;
  state.gitToast = '';
  state.toastActions = [];
  state.modeBusy = false;
  state.modelBusy = false;
  state.gitBusy = false;
  state.gitDialog = '';
  state.attachOpen = false;
  state.approvalInboxOpen = false;
  state.subagentSheet = false;
  state.history = null;
  state.sessionMenu = '';
  state.workspaceMenu = '';
  state.workspaces = { items: [], archivedSessionIds: [] };
  contextMod.blankWorkspaceChip.classList.add('hidden');
  contextMod.blankAgentPresetChip.classList.add('hidden');
  contextMod.topbarPresetLabel.classList.add('hidden');
  contextMod.topbarPresetSep.classList.add('hidden');
  contextMod.topbarStatusDot.classList.remove('hidden');
});

test('Web new-session sheet hides single-only mode selector and separates staged modes from workspace creation', async () => {
  const client = makeFakeClient();
  state.chisacode = { client };
  state.newSession = {
    step: 'workspace', loading: false, error: '',
    presets: [], presetRoster: rosterWithBoth, chatValue: false, chatSwitchSupported: true,
    selectedPresetId: '',
    workspaces: [
      { id: '', name: '通用对话', cwd: '' },
      { id: 'ws-1', name: 'wisle', cwd: '/Users/dev/wisle' },
    ],
    workspace: null,
  };

  // chatEnabled=false -> only ptc visible, single-only current -> mode section hidden
  pickersMod.renderSheet();
  let titles = sheetRoot.querySelectorAll('.sheet-title').map((n) => n.textContent);
  assert.ok(!titles.includes('会话模式'), `single-only hides section: ${titles}`);
  assert.ok(titles.includes('选择工作区'));
  assert.equal(sheetRoot.querySelectorAll('.mode-row').length, 0);
  assert.equal(sheetRoot.querySelectorAll('.sheet-item').length, 2);

  // Enable chat -> two localized mode rows with no raw ids, click mode stages without creating session
  state.newSession.chatValue = true;
  pickersMod.renderSheet();
  titles = sheetRoot.querySelectorAll('.sheet-title').map((n) => n.textContent);
  assert.ok(titles.includes('会话模式'));
  assert.ok(titles.includes('选择工作区'));
  const modeRows = sheetRoot.querySelectorAll('.mode-row');
  assert.equal(modeRows.length, 2);
  assert.match(modeRows[0].textContent, /智能体模式/);
  assert.match(modeRows[1].textContent, /聊天模式/);
  assert.equal(modeRows[0].textContent.includes('ptc'), false);
  assert.equal(modeRows[1].textContent.includes('chat'), false);
  assert.equal(modeRows[0].getAttribute('aria-pressed'), 'true');
  assert.equal(modeRows[1].getAttribute('aria-pressed'), 'false');

  modeRows[1].click();
  assert.equal(state.newSession.selectedPresetId, 'chat');
  assert.equal(client.calls.filter((c) => c.method === 'session.create').length, 0, 'staging a mode never creates a session');
  assert.equal(state.newSession !== null, true);
  const rerenderedRows = sheetRoot.querySelectorAll('.mode-row');
  assert.equal(rerenderedRows[1].getAttribute('aria-pressed'), 'true');

  // Clicking workspace creates session in that workspace with staged agentPreset
  const wsItems = sheetRoot.querySelectorAll('.sheet-item').filter((n) => !n.classList.contains('mode-row'));
  assert.equal(wsItems.length, 2);
  wsItems[1].click();
  await new Promise((resolve) => setTimeout(resolve, 20));
  const creates = client.calls.filter((c) => c.method === 'session.create');
  assert.equal(creates.length, 1);
  assert.equal(creates[0].payload.workspaceId, 'ws-1');
  assert.equal(creates[0].payload.agentPreset, 'chat');
});

test('Web new-session sheet keeps legacy/BUG-07 presets:[] fallback rendering workspace rows unchanged', () => {
  state.transport = 'cloud';
  state.newSession = {
    step: 'workspace', loading: false, error: '', presets: [],
    workspaces: [
      { id: '', name: '通用对话', cwd: '' },
      { id: 'ws-b', name: '云端仓库', cwd: '/repo' },
    ],
  };
  pickersMod.renderSheet();
  assert.equal(sheetRoot.querySelectorAll('.mode-row').length, 0);
  assert.equal(sheetRoot.querySelectorAll('.sheet-item').length, 2);
});

test('Web session mode menu opens as composer menu, calls agentPreset.select with {agentId, agentPreset}, and handles lock refusal', async () => {
  let lockMode = false;
  const client = makeFakeClient((method) => {
    if (method === 'agentPreset.select' && lockMode) {
      return { ok: false, error: { code: 'agent-preset/locked', message: 'This session has already started' } };
    }
    return undefined;
  });
  state.chisacode = { client };
  state.presetCatalog = {
    client, sessionId: 's-1', loaded: true, roster: rosterWithBoth, chatValue: true, chatSwitchSupported: true,
  };
  setSession('s-1', { sessionId: 's-1', title: '新会话', blank: true, running: false }, {
    agentPreset: 'ptc', agentPresetSelectable: true, sessionListMetadata: { blank: true },
  });
  contextMod.blankWorkspaceChip.classList.remove('hidden');
  presetMod.syncPresetModeChrome();
  assert.equal(contextMod.blankAgentPresetChip.classList.contains('hidden'), false);
  assert.equal(contextMod.blankAgentPresetChipLabel.textContent, '智能体模式');

  // Toggle open -> toggle off -> open again (mirrors openPicker toggle semantics)
  presetMod.installPresetModeUi();
  pickersMod.openPicker('agentPreset');
  assert.equal(state.pickerSheet, 'agentPreset');
  pickersMod.openPicker('agentPreset');
  assert.equal(state.pickerSheet, '');
  pickersMod.openPicker('agentPreset');
  assert.equal(state.pickerSheet, 'agentPreset');
  const menu = sheetRoot.querySelector('.menu-layer');
  assert.ok(menu, 'mode menu is a floating menu layer');
  assert.equal(menu.dataset.anchor, 'composer');
  await new Promise((resolve) => queueMicrotask(resolve));
  assert.equal(contextMod.blankAgentPresetChip.getAttribute('aria-expanded'), 'true');

  const rows = sheetRoot.querySelectorAll('.mode-row');
  assert.equal(rows.length, 2);
  assert.equal(rows[0].textContent.includes('ptc'), false);
  assert.match(rows[1].textContent, /聊天模式/);
  rows[1].click();
  assert.equal(state.pickerSheet, '', 'menu closes immediately on selection');
  await new Promise((resolve) => setTimeout(resolve, 25));
  const selectCalls = client.calls.filter((c) => c.method === 'agentPreset.select');
  assert.equal(selectCalls.length, 1);
  assert.deepEqual(selectCalls[0].payload, { agentId: 's-1', agentPreset: 'chat' });
  assert.ok(client.calls.some((c) => c.method === 'session.projections'), 'projections refreshed after switch');

  // Lock refusal surfaces commercial copy without raw preset id and refreshes projections
  lockMode = true;
  const ok = await presetMod.selectSessionPresetMode('minimal');
  assert.equal(ok, false);
  assert.equal(state.gitToast, '会话已开始，会话模式已锁定');
  assert.equal(state.gitToast.includes('minimal'), false);
});

test('Web topbar read-only label resolves old cordis -> 传统模式 and hides for blank/selectable sessions', () => {
  state.chisacode = { client: makeFakeClient() };
  state.presetCatalog = {
    client: state.chisacode.client, sessionId: 's-old', loaded: true, roster: rosterWithBoth, chatValue: false, chatSwitchSupported: true,
  };
  setSession('s-old', { sessionId: 's-old', title: '旧会话', blank: false, running: false }, {
    agentPreset: 'cordis', agentPresetSelectable: false, sessionListMetadata: { blank: false },
  });
  presetMod.syncPresetModeChrome();
  assert.equal(contextMod.topbarPresetLabel.classList.contains('hidden'), false);
  assert.equal(contextMod.topbarPresetLabelText.textContent, '传统模式');
  assert.equal(contextMod.topbarPresetSep.classList.contains('hidden'), false);
  assert.equal(contextMod.topbarStatusDot.classList.contains('hidden'), true);
  assert.equal(contextMod.blankAgentPresetChip.classList.contains('hidden'), true);

  const detail = presetMod.sessionModeDetailRow();
  assert.deepEqual(detail, { visible: true, name: '传统模式', interactive: false });

  // Locked picker refuses to open
  pickersMod.openPicker('agentPreset');
  assert.equal(state.pickerSheet, '');

  // Single-only selectable blank session: hero chip hidden even though selectable
  setSession('s-blank', { sessionId: 's-blank', title: '新会话', blank: true, running: false }, {
    agentPreset: 'ptc', agentPresetSelectable: true, sessionListMetadata: { blank: true },
  });
  presetMod.sessionModeSnapshot();
  presetMod.syncPresetModeChrome();
  assert.equal(contextMod.topbarPresetLabel.classList.contains('hidden'), true);
  assert.equal(contextMod.topbarStatusDot.classList.contains('hidden'), false);
  assert.equal(contextMod.blankAgentPresetChip.classList.contains('hidden'), true);
});

test('Web details row opens mode picker for selectable multi-choice session via PICKER_OPEN', () => {
  const client = makeFakeClient();
  state.chisacode = { client };
  state.presetCatalog = {
    client, sessionId: 's-c', loaded: true, roster: rosterWithBoth, chatValue: true, chatSwitchSupported: true,
  };
  setSession('s-c', { sessionId: 's-c', title: '切换中', blank: false, running: false }, {
    agentPreset: 'chat', agentPresetSelectable: true, sessionListMetadata: { blank: false },
  });
  const detail = presetMod.sessionModeDetailRow();
  assert.equal(detail.visible, true);
  assert.equal(detail.name, '聊天模式');
  assert.equal(detail.interactive, true);
  pickersMod.openPicker('agentPreset');
  assert.equal(state.pickerSheet, 'agentPreset');
  const rows = sheetRoot.querySelectorAll('.mode-row');
  assert.equal(rows.length, 2);
  assert.equal(rows[1].getAttribute('aria-pressed'), 'true');
  chromeMod.setToast('');
});
