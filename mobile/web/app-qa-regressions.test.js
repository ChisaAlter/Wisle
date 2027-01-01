import test, { after, afterEach, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const webDir = dirname(fileURLToPath(import.meta.url));
const MCH_MAC = 'mch_aaaa1111aaaa1111aaaa1111aaaa1111';
const MCH_WIN1 = 'mch_bbbb2222bbbb2222bbbb2222bbbb2222';
const MCH_WIN2 = 'mch_cccc3333cccc3333cccc3333cccc3333';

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
    constructor(el) {
      this._el = el;
      this._set = new Set();
    }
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
      this.placeholder = '';
      this.rows = 0;
      this.tabIndex = 0;
      this.isConnected = true;
      this.scrollTop = 0;
      this.scrollHeight = 48;
      this.clientHeight = 800;
      this.clientWidth = 390;
    }
    get parentElement() { return this.parentNode?.nodeType === 1 ? this.parentNode : null; }
    get firstElementChild() { return this.children.find((c) => c.nodeType === 1) || null; }
    get className() { return this._className; }
    set className(val) { this._className = String(val || ''); this.classList._syncFromString(this._className); }
    get textContent() {
      if (this.children.length) return this.children.map((c) => c.textContent ?? '').join('');
      return this._text;
    }
    set textContent(v) {
      this.children.length = 0;
      this._text = String(v ?? '');
    }
    appendChild(child) { if (child !== null && child !== undefined) this.append(child); return child; }
    append(...nodes) {
      for (const n of nodes) {
        if (n === null || n === undefined) continue;
        const child = typeof n === 'string' ? this.ownerDocument.createTextNode(n) : n;
        child.parentNode = this;
        this.children.push(child);
      }
    }
    prepend(...nodes) {
      const next = [];
      for (const n of nodes) {
        if (n === null || n === undefined) continue;
        const child = typeof n === 'string' ? this.ownerDocument.createTextNode(n) : n;
        child.parentNode = this;
        next.push(child);
      }
      this.children.unshift(...next);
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
    replaceWith(...nodes) {
      if (!this.parentNode) return;
      const idx = this.parentNode.children.indexOf(this);
      if (idx < 0) return;
      const mapped = nodes.map((n) => {
        const child = typeof n === 'string' ? this.ownerDocument.createTextNode(n) : n;
        child.parentNode = this.parentNode;
        return child;
      });
      this.parentNode.children.splice(idx, 1, ...mapped);
      this.parentNode = null;
    }
    getAttribute(k) {
      if (k.startsWith('data-')) {
        const camel = k.slice(5).replace(/-([a-z])/g, (_, c) => c.toUpperCase());
        if (this.dataset[camel] !== undefined) return String(this.dataset[camel]);
      }
      return this.attributes.has(k) ? this.attributes.get(k) : null;
    }
    setAttribute(k, v) {
      this.attributes.set(k, String(v));
      if (k === 'class') this.className = String(v);
      if (k.startsWith('data-')) {
        const camel = k.slice(5).replace(/-([a-z])/g, (_, c) => c.toUpperCase());
        this.dataset[camel] = String(v);
      }
    }
    removeAttribute(k) { this.attributes.delete(k); }
    hasAttribute(k) { return this.attributes.has(k); }
    toggleAttribute(k, force) {
      const want = force === undefined ? !this.attributes.has(k) : Boolean(force);
      if (want) this.attributes.set(k, ''); else this.attributes.delete(k);
      return want;
    }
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
      if (sel.startsWith('.')) return this.classList.contains(sel.slice(1));
      const attrMatch = sel.match(/^\[([^=\]]+)(?:="([^"]*)")?\]$/);
      if (attrMatch) {
        const val = this.getAttribute(attrMatch[1]);
        return attrMatch[2] !== undefined ? val === attrMatch[2] : val !== null;
      }
      return this.tagName === sel.toUpperCase();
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
      for (const child of this.children) {
        if (child === target || child.contains?.(target)) return true;
      }
      return false;
    }
    getBoundingClientRect() { return { top: 0, left: 0, bottom: 800, right: 390, width: 390, height: 800 }; }
    focus() { this.ownerDocument.activeElement = this; }
    blur() {}
    select() {}
    setSelectionRange() {}
    scrollIntoView() {}
  }

  class FakeResizeObserver { observe() {} unobserve() {} disconnect() {} }
  const location = { origin: 'https://wisle.test', pathname: '/', search: '', hash: '', replace() {}, assign() {} };
  const windowListeners = new Map();
  const win = {
    location, innerHeight: 800, innerWidth: 390, isSecureContext: true,
    visualViewport: { height: 800, width: 390, offsetTop: 0, offsetLeft: 0, addEventListener() {}, removeEventListener() {} },
    history: { state: null, replaceState() {}, pushState() {}, back() {} },
    ResizeObserver: FakeResizeObserver,
    matchMedia() { return { matches: false, addEventListener() {}, removeEventListener() {} }; },
    getComputedStyle() { return { paddingTop: '0', paddingLeft: '0', paddingBottom: '0', paddingRight: '0' }; },
    requestAnimationFrame() { return 1; },
    cancelAnimationFrame() {},
    addEventListener(type, fn) { if (!windowListeners.has(type)) windowListeners.set(type, []); windowListeners.get(type).push(fn); },
    removeEventListener() {},
    dispatchEvent() { return true; },
  };
  const byId = new Map();
  const doc = {
    defaultView: win, title: 'Wisle', visibilityState: 'visible', activeElement: null,
    getElementById(id) {
      if (!byId.has(id)) {
        const node = new FakeElement('div', doc, id);
        if (id === 'access-chip' || id === 'model-chip') {
          const label = new FakeElement('span', doc);
          label.className = 'chip-label';
          node.append(label);
        }
        byId.set(id, node);
      }
      return byId.get(id);
    },
    createElement(tag) { return new FakeElement(tag, doc); },
    createElementNS(ns, tag) { const n = new FakeElement(tag, doc); n.namespaceURI = ns; return n; },
    createTextNode(text) { return { nodeType: 3, textContent: String(text), children: [], childNodes: [], parentNode: null, remove() {}, replaceWith() {} }; },
    addEventListener() {},
    removeEventListener() {},
  };
  doc.documentElement = new FakeElement('html', doc);
  doc.body = new FakeElement('body', doc);
  const localStorage = createFakeStorage();
  return { win, doc, localStorage, location, FakeElement };
}

const env = createFakeEnv();
const savedGlobals = {
  window: globalThis.window,
  document: globalThis.document,
  localStorage: globalThis.localStorage,
  location: globalThis.location,
  requestAnimationFrame: globalThis.requestAnimationFrame,
  cancelAnimationFrame: globalThis.cancelAnimationFrame,
  WebSocket: globalThis.WebSocket,
};

function installGlobals() {
  globalThis.window = /** @type {any} */ (env.win);
  globalThis.document = /** @type {any} */ (env.doc);
  globalThis.localStorage = /** @type {any} */ (env.localStorage);
  globalThis.location = /** @type {any} */ (env.location);
  globalThis.requestAnimationFrame = env.win.requestAnimationFrame;
  globalThis.cancelAnimationFrame = env.win.cancelAnimationFrame;
}

function restoreGlobals() {
  globalThis.window = savedGlobals.window;
  globalThis.document = savedGlobals.document;
  globalThis.localStorage = savedGlobals.localStorage;
  globalThis.location = savedGlobals.location;
  globalThis.requestAnimationFrame = savedGlobals.requestAnimationFrame;
  globalThis.cancelAnimationFrame = savedGlobals.cancelAnimationFrame;
  globalThis.WebSocket = savedGlobals.WebSocket;
}

installGlobals();
const contextMod = await import('./app/context.js?v=20261117-app-split');
const cloudStoreMod = await import('./cloud/cloud-store.js');
const cloudSessionStateMod = await import('./cloud/cloud-session-state.js');
const cloudConnectMod = await import('./app/cloud-connect.js?v=20261201-wisle-cloud');
const headerMod = await import('./app/header.js?v=20261117-app-split');
const composerMod = await import('./app/composer.js?v=20261117-app-split');
const sessionMod = await import('./app/session.js?v=20261117-app-split');
const sessionActionsMod = await import('./app/session-actions.js?v=20261117-app-split');
const pickersMod = await import('./app/pickers.js?v=20261117-app-split');
const dialogsMod = await import('./app/dialogs.js?v=20261117-app-split');
const botsViewMod = await import('./app/bots-view.js?v=20261117-app-split');
const screensMod = await import('./app/screens.js?v=20261117-app-split');
const nodesMod = await import('./app/nodes.js?v=20261117-app-split');
const peerProvMod = await import('./host/peer-provenance.js');
const offlinePeerMod = await import('./host/offline-peer.js');
const chromeMod = await import('./app/chrome.js?v=20261117-app-split');
const drawerMod = await import('./app/drawer.js?v=20261117-app-split');
const directoryMod = await import('./chisacode/directory.js');
const eventsBus = await import('./app/events.js?v=20261117-app-split');

const { state, cloudDockEl, connBanner, composer, stopBtn, sendBtn, sheetRoot, dialogRoot, phone } = contextMod;

function resetState() {
  sessionMod.stopHistoryPoll();
  sessionMod.stopMux();
  chromeMod.setToast('');
  cloudConnectMod.resetCloudAccountCache();
  env.localStorage.clear();
  contextMod.resetHostView();
  state.connected = false;
  state.transport = '';
  state.cloud = null;
  state.chisacode = null;
  state.connPhase = 'online';
  state.botsView = null;
  state.botsOpen = false;
  cloudDockEl.replaceChildren();
  connBanner.replaceChildren();
  connBanner.classList.add('hidden');
  delete connBanner.dataset.phase;
  sheetRoot.replaceChildren();
  dialogRoot.replaceChildren();
  phone.replaceChildren();
  stopBtn.classList.add('hidden');
  composer.classList.remove('is-running');
}

beforeEach(() => {
  installGlobals();
  resetState();
});

afterEach(() => {
  resetState();
  restoreGlobals();
});

after(() => {
  restoreGlobals();
});

test('BUG-01: account switch clears activeCloudRuntime and never leaks Account A shared PCs inside Account B cloud dock', async (t) => {
  /** @type {any[]} */
  const sockets = [];
  class FakeWS {
    constructor(url) {
      this.url = url;
      this.readyState = 0;
      this.closed = false;
      this._listeners = new Map();
      sockets.push(this);
      queueMicrotask(() => {
        if (this.readyState !== 0) return;
        this.readyState = 1;
        this._emit('open', {});
      });
    }
    addEventListener(type, fn) {
      if (!this._listeners.has(type)) this._listeners.set(type, new Set());
      this._listeners.get(type).add(fn);
    }
    removeEventListener(type, fn) { this._listeners.get(type)?.delete(fn); }
    send() {}
    close() {
      if (this.readyState === 3) return;
      this.readyState = 3;
      this.closed = true;
      this._emit('close', { code: 1000, reason: '' });
    }
    _emit(type, evt) {
      for (const fn of [...(this._listeners.get(type) || [])]) fn(evt);
    }
    receive(frame) { this._emit('message', { data: JSON.stringify(frame) }); }
  }
  globalThis.WebSocket = /** @type {any} */ (FakeWS);
  t.mock.method(globalThis, 'fetch', async () => new Response(JSON.stringify({ devices: [] }), {
    status: 200,
    headers: { 'content-type': 'application/json' },
  }));

  // 1. Sign in as Account A with 3 online shared PCs.
  cloudStoreMod.saveCloudSession({
    serverOrigin: 'https://cloud.example.com',
    serverMode: 'self-hosted',
    serverDisplayName: 'QA Hub',
    accessToken: 'tok-alice',
    user: { id: 'u-alice', displayName: '林晚晴' },
    spaces: [{ id: 'sp-alice', name: '个人账号中心', kind: 'personal', role: 'owner' }],
    activeSpaceId: 'sp-alice',
    accountHubSpaceId: 'sp-alice',
  }, env.localStorage, { newSession: true });

  const openA = cloudConnectMod.openCloudPairedConnection({ spaceId: 'sp-alice' });
  await new Promise((r) => setTimeout(r, 15));
  sockets[0].receive({
    type: 'mobile.hello_ack',
    spaceId: 'sp-alice',
    userId: 'u-alice',
    role: 'owner',
    devices: [
      { deviceId: 'd-mac', machineId: MCH_MAC, name: '工作室-MacBookPro', platform: 'darwin', online: true, cloudShareEnabled: true },
      { deviceId: 'd-win1', machineId: MCH_WIN1, name: '办公主机-Win11', platform: 'win32', online: true, cloudShareEnabled: true },
      { deviceId: 'd-win2', machineId: MCH_WIN2, name: '办公主机-Win11', platform: 'win32', online: true, cloudShareEnabled: true },
    ],
  });
  await openA;

  cloudConnectMod.renderCloudDock();
  assert.match(cloudDockEl.textContent, /工作室-MacBookPro/);
  assert.match(cloudDockEl.textContent, /办公主机-Win11 · 2222/);

  // 2. Logout Account A -> resetCloudAccountCache closes & clears activeCloudRuntime.
  cloudConnectMod.resetCloudAccountCache();
  cloudStoreMod.clearCloudSession(env.localStorage, { keepServer: true });
  assert.equal(sockets[0].closed, true);

  // 3. Sign in as Account B and render cloud dock BEFORE Account B WS opens.
  cloudStoreMod.saveCloudSession({
    serverOrigin: 'https://cloud.example.com',
    serverMode: 'self-hosted',
    serverDisplayName: 'QA Hub',
    accessToken: 'tok-bob',
    user: { id: 'u-bob', displayName: '陈启明' },
    spaces: [{ id: 'sp-bob', name: 'Bob 个人空间', kind: 'personal', role: 'owner' }],
    activeSpaceId: 'sp-bob',
    accountHubSpaceId: 'sp-bob',
  }, env.localStorage, { newSession: true });

  cloudConnectMod.renderCloudDock();
  assert.match(cloudDockEl.textContent, /陈启明/);
  assert.doesNotMatch(cloudDockEl.textContent, /工作室-MacBookPro|办公主机-Win11/);

  // 4. Even directly, runtimeMatchesCloudSession blocks cross-account and cross-epoch runtimes.
  assert.equal(
    cloudSessionStateMod.runtimeMatchesCloudSession(
      { identity: { serverOrigin: 'https://cloud.example.com', userId: 'u-alice', sessionEpoch: 1 }, paired: { devices: [{}] } },
      /** @type {any} */ ({ serverOrigin: 'https://cloud.example.com', user: { id: 'u-bob' }, sessionEpoch: 2 }),
    ),
    false,
  );
  assert.equal(
    cloudSessionStateMod.runtimeMatchesCloudSession(
      { identity: { serverOrigin: 'https://cloud.example.com', userId: 'u-alice', sessionEpoch: 1 }, paired: { devices: [{}] } },
      /** @type {any} */ ({ serverOrigin: 'https://cloud.example.com', user: { id: 'u-alice' }, sessionEpoch: 2 }),
    ),
    false,
  );
});

test('BUG-02: structured peer/offline RPC race error preserves code and opens clean peer-offline banner', async () => {
  const sid = `peer~${MCH_WIN1}~ses~foo~bar`;
  state.connected = true;
  state.transport = 'cloud';
  state.sessionId = sid;
  state.cloud = {
    client: {
      async hostRpc() {
        return { ok: false, error: { code: 'peer/offline', message: 'Target shared device is offline' } };
      },
    },
    devices: [
      { deviceId: 'd-win1', machineId: MCH_WIN1, name: '办公主机-Win11', platform: 'win32', online: true, cloudShareEnabled: true },
      { deviceId: 'd-win2', machineId: MCH_WIN2, name: '办公主机-Win11', platform: 'win32', online: true, cloudShareEnabled: true },
    ],
  };
  state.sessions = [{ sessionId: sid, shareSource: 'live-peer', originMachineId: MCH_WIN1, originHostName: '办公主机-Win11', running: false }];

  let caught;
  try {
    await sessionMod.call('session.prompt', { sessionId: sid, content: [] });
  } catch (error) {
    caught = error;
  }
  assert.ok(caught instanceof Error);
  assert.equal(/** @type {any} */ (caught).code, 'peer/offline');
  assert.equal(sessionMod.markActivePeerOfflineFromError(caught), true);
  assert.equal(connBanner.classList.contains('hidden'), false);
  assert.equal(connBanner.dataset.phase, 'peer-offline');
  assert.equal(connBanner.textContent, '设备 办公主机-Win11 · 2222 已离线，重新上线后会自动恢复连接。');
});

test('BUG-03: open remote Bot room shows restrained peer-offline banner, disables sending, and auto-recovers on reconnect', async () => {
  const groupId = `peer~${MCH_WIN1}~grp~win1~ops`;
  let peerOnline = true;
  const fakeClient = {
    async dshBotsRpc(method) {
      if (method === 'bots.list') {
        return {
          ok: true,
          value: {
            bots: peerOnline
              ? [{ id: `peer~${MCH_WIN1}~bot1`, name: '运维大肥鱼', hostKind: 'device-shared', originMachineId: MCH_WIN1, originHostName: '办公主机-Win11' }]
              : [],
          },
        };
      }
      if (method === 'bots.items.owner.list') return { ok: true, value: { items: [] } };
      if (method === 'bots.access.list') return { ok: true, value: { requests: [] } };
      if (method === 'bots.groups.list') {
        return {
          ok: true,
          value: {
            groups: peerOnline
              ? [{ id: groupId, name: 'Windows 协作群', memberCount: 1, threads: [{ id: '', title: '主话题' }], originMachineId: MCH_WIN1, originHostName: '办公主机-Win11' }]
              : [],
          },
        };
      }
      if (method === 'bots.groups.messages') {
        if (!peerOnline) return { ok: false, error: { code: 'peer/offline', message: 'Target shared device is offline' } };
        return { ok: true, value: { messages: [{ id: 'm1', senderName: '运维大肥鱼', text: 'Windows #1 监控就绪' }] } };
      }
      if (method === 'bots.budget.usage') return { ok: true, value: { botId: `peer~${MCH_WIN1}~bot1`, costUsd: 0 } };
      return { ok: true, value: {} };
    },
  };

  state.connected = true;
  state.transport = 'cloud';
  state.botsOpen = true;
  state.cloud = {
    client: fakeClient,
    spaceId: 'sp-hub',
    accountKey: 'acc-1',
    devices: [
      { deviceId: 'd-win1', machineId: MCH_WIN1, name: '办公主机-Win11', platform: 'win32', online: true, cloudShareEnabled: true },
      { deviceId: 'd-win2', machineId: MCH_WIN2, name: '办公主机-Win11', platform: 'win32', online: true, cloudShareEnabled: true },
    ],
  };

  const view = botsViewMod.ensureBotsState(state);
  view.tab = 'groups';
  view.selectedGroupId = groupId;
  const surface = { phone, state, onBack: () => {} };
  await botsViewMod.refreshBotsOverview(surface);

  const overlay = botsViewMod.getBotsOverlayElement(phone);
  assert.ok(overlay);
  assert.equal(overlay.querySelector('[data-bots-offline-banner="true"]'), null);
  assert.match(overlay.textContent, /Windows #1 监控就绪/);

  // Disconnect Windows #1 peer -> refreshBotsOverview encounters peer/offline on readCurrentThread.
  peerOnline = false;
  state.cloud.devices[0].online = false;
  await botsViewMod.refreshBotsOverview(surface);

  const banner = overlay.querySelector('[data-bots-offline-banner="true"]');
  assert.ok(banner, 'renders restrained peer-offline banner inside Bots overlay');
  assert.equal(banner.dataset.phase, 'peer-offline');
  assert.equal(banner.textContent, '设备 办公主机-Win11 · 2222 已离线，重新上线后会自动恢复连接。');
  assert.equal(overlay.querySelector('.error'), null, 'must not render raw English p.error');
  assert.match(overlay.textContent, /Windows #1 监控就绪/, 'preserves existing group messages non-destructively');
  const sendButton = overlay.querySelectorAll('button').find((b) => b.textContent === '发送');
  assert.ok(sendButton);
  assert.equal(sendButton.disabled, true, 'disables Send button while peer is offline');

  // Reconnect Windows #1 peer -> handleBotsDevicesChanged auto-recovers and re-enables sending.
  peerOnline = true;
  state.cloud.devices[0].online = true;
  screensMod.handleBotsDevicesChanged({ wentOfflineMachineIds: [], cameOnlineMachineIds: [MCH_WIN1] });
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(overlay.querySelector('[data-bots-offline-banner="true"]'), null);
  const recoveredSend = overlay.querySelectorAll('button').find((b) => b.textContent === '发送');
  assert.ok(recoveredSend);
  assert.equal(recoveredSend.disabled, false);
});

test('BUG-04: sourceBadgeNode splits duplicate-hostname suffixes cleanly and app.css avoids clipping/crushing layout', () => {
  const devices = [
    { deviceId: 'd-win1', machineId: MCH_WIN1, name: '办公主机-Win11', platform: 'win32', online: true, cloudShareEnabled: true },
    { deviceId: 'd-win2', machineId: MCH_WIN2, name: '办公主机-Win11', platform: 'win32', online: true, cloudShareEnabled: true },
  ];
  const badge1 = peerProvMod.resolveCloudSourceBadge({ workspaceId: `peer~${MCH_WIN1}~ws~x~y` }, { isCloud: true, devices });
  const badge2 = peerProvMod.resolveCloudSourceBadge({ workspaceId: `peer~${MCH_WIN2}~ws~win2~ml` }, { isCloud: true, devices });
  const node1 = nodesMod.sourceBadgeNode(badge1);
  const node2 = nodesMod.sourceBadgeNode(badge2);
  assert.ok(node1 && node2);
  assert.equal(node1.textContent, '云端 · 办公主机-Win11 · 2222');
  assert.equal(node2.textContent, '云端 · 办公主机-Win11 · 3333');
  assert.equal(node1.querySelector('.source-badge-main')?.textContent, '云端 · 办公主机-Win11');
  assert.equal(node1.querySelector('.source-badge-suffix')?.textContent, ' · 2222');
  assert.equal(node2.querySelector('.source-badge-suffix')?.textContent, ' · 3333');

  const css = readFileSync(join(webDir, 'app.css'), 'utf8');
  assert.doesNotMatch(css, /\.source-badge[\s\S]{0,200}max-width:\s*124px/, 'must not hard-cap .source-badge at 124px');
  assert.match(css, /\.source-badge-main\s*\{[^}]*display:\s*block;[^}]*text-overflow:\s*ellipsis;/);
  assert.match(css, /\.source-badge-suffix\s*\{[^}]*flex:\s*none;[^}]*white-space:\s*nowrap;/);
  assert.match(css, /\.session-title-row,\s*\.workspace-title-row\s*\{[^}]*flex-direction:\s*column;/);
});

test('BUG-05: peer disconnect mid-stream hides #stop-btn, clears .composer.is-running, and disables #send-btn', () => {
  const sid = `peer~${MCH_WIN1}~ses~stream`;
  state.connected = true;
  state.transport = 'cloud';
  state.sessionId = sid;
  state.cloud = {
    devices: [{ deviceId: 'd-win1', machineId: MCH_WIN1, name: '办公主机-Win11', platform: 'win32', online: true, cloudShareEnabled: true }],
  };
  state.sessions = [{ sessionId: sid, running: true, shareSource: 'live-peer', originMachineId: MCH_WIN1, projections: { values: { title: 'Streaming' } } }];
  contextMod.draft.value = 'follow-up';

  headerMod.renderHeader();
  composerMod.renderComposer({ nativeSnapshot: false });
  assert.equal(state.running, true);
  assert.equal(stopBtn.classList.contains('hidden'), false);
  assert.equal(composer.classList.contains('is-running'), true);

  offlinePeerMod.applyOfflinePeersToState(state, [MCH_WIN1]);
  headerMod.renderHeader();
  composerMod.renderComposer({ nativeSnapshot: false });

  assert.equal(state.running, false);
  assert.equal(state.heldSession?.running, false);
  assert.equal(stopBtn.classList.contains('hidden'), true);
  assert.equal(composer.classList.contains('is-running'), false);
  assert.equal(sendBtn.disabled, true);
});

test('BUG-06: live-peer workspaces & archived sessions disable delete with guidance, confirm dialog renders inline error, and toast omits 重试', async () => {
  state.connected = true;
  state.transport = 'cloud';
  state.cloud = {
    client: {
      async hostRpc() {
        return { ok: false, error: { code: 'LIVE_PEER_DELETE_SOURCE_ONLY', message: 'LIVE_PEER_DELETE_SOURCE_ONLY: 共享工作区仅允许在源设备本地移除' } };
      },
    },
    devices: [{ deviceId: 'd-win1', machineId: MCH_WIN1, name: '办公主机-Win11', platform: 'win32', online: true, cloudShareEnabled: true }],
  };
  state.workspaces = {
    items: [
      { workspaceId: `peer~${MCH_WIN1}~ws~x~y`, title: '后端网关', path: 'C:\\Work', shareSource: 'live-peer', originMachineId: MCH_WIN1 },
      { workspaceId: 'sbx-ws-hub', title: '云端沙箱仓库', path: '/workspace', shareSource: 'cloud-sandbox' },
    ],
    archivedSessionIds: [`peer~${MCH_WIN1}~arch1`, 'sbx-arch1'],
  };

  // 1. Live-peer workspace menu disables "从列表移除" with restrained guidance.
  state.workspaceMenu = `peer~${MCH_WIN1}~ws~x~y`;
  pickersMod.renderSheet();
  const wsRemoveBtn = sheetRoot.querySelectorAll('button').find((b) => b.textContent.includes('从列表移除'));
  assert.ok(wsRemoveBtn);
  assert.equal(wsRemoveBtn.disabled, true);
  assert.match(wsRemoveBtn.textContent, /请前往来源设备删除/);

  // Cloud-sandbox workspace keeps "从列表移除" enabled.
  state.workspaceMenu = 'sbx-ws-hub';
  pickersMod.renderSheet();
  const sbxRemoveBtn = sheetRoot.querySelectorAll('button').find((b) => b.textContent.includes('从列表移除'));
  assert.ok(sbxRemoveBtn);
  assert.equal(sbxRemoveBtn.disabled, false);

  // 2. Archived sessions sheet disables delete on live-peer row while allowing cloud-sandbox delete.
  state.workspaceMenu = '';
  state.history = {
    rows: [
      { sessionId: `peer~${MCH_WIN1}~arch1`, shareSource: 'live-peer', originMachineId: MCH_WIN1, projections: { values: { title: 'Win 归档' } } },
      { sessionId: 'sbx-arch1', shareSource: 'cloud-sandbox', projections: { values: { title: '沙箱归档' } } },
    ],
    loading: false,
    busyId: '',
    error: '',
    hasMore: false,
  };
  pickersMod.renderSheet();
  const peerArchDel = sheetRoot.querySelectorAll('button').find((b) => b.textContent.includes('删除「Win 归档」'));
  const sbxArchDel = sheetRoot.querySelectorAll('button').find((b) => b.textContent.includes('删除「沙箱归档」'));
  assert.ok(peerArchDel && sbxArchDel);
  assert.equal(peerArchDel.disabled, true);
  assert.match(peerArchDel.textContent, /请前往来源设备删除/);
  assert.equal(sbxArchDel.disabled, false);

  // 3. Server LIVE_PEER_DELETE_SOURCE_ONLY renders inline alert in confirm dialog and omits 重试 toast button.
  state.history = null;
  state.sessionConfirm = {
    kind: 'workspace-delete',
    sessionId: `peer~${MCH_WIN1}~ws~x~y`,
    title: '后端网关',
    busy: false,
    error: '',
  };
  await sessionActionsMod.runSessionConfirm();
  dialogsMod.renderDialog();
  const alertNode = dialogRoot.querySelector('[role="alert"]');
  assert.ok(alertNode, 'confirm dialog renders state.sessionConfirm.error inline');
  assert.match(alertNode.textContent, /共享工作区仅支持在来源设备移除/);
  const confirmOkBtn = dialogRoot.querySelectorAll('button').find((b) => b.textContent === '移除');
  assert.equal(confirmOkBtn?.disabled, true);
  assert.equal(state.toastActions.length, 0, 'permanent source-only denial must not offer 重试 toast button');
});

test('BUG-07: New Session workspace chooser renders restrained .source-badge for cloud and live-peer workspaces', () => {
  state.connected = true;
  state.transport = 'cloud';
  state.cloud = {
    devices: [
      { deviceId: 'd-win1', machineId: MCH_WIN1, name: '办公主机-Win11', platform: 'win32', online: true, cloudShareEnabled: true },
      { deviceId: 'd-win2', machineId: MCH_WIN2, name: '办公主机-Win11', platform: 'win32', online: true, cloudShareEnabled: true },
    ],
  };
  state.newSession = {
    step: 'workspace',
    loading: false,
    error: '',
    presets: [],
    workspaces: [
      { id: '', name: '通用对话', cwd: '/workspace/.dsh/scratch' },
      { id: 'sbx-ws-hub', name: '云端沙箱仓库', cwd: '/workspace/repo', shareSource: 'cloud-sandbox' },
      { id: `peer~${MCH_WIN1}~ws~x~y`, name: '后端网关', cwd: 'C:\\Work\\gw', shareSource: 'live-peer', originMachineId: MCH_WIN1 },
      { id: `peer~${MCH_WIN2}~ws~ml`, name: '后端网关', cwd: 'D:\\Work\\gw', shareSource: 'live-peer', originMachineId: MCH_WIN2 },
      { id: '__browse__', name: '浏览云端目录…', cwd: '', browse: true },
    ],
  };

  pickersMod.renderSheet();
  const items = sheetRoot.querySelectorAll('.sheet-item');
  assert.equal(items.length, 5);
  assert.equal(items[0].querySelector('.source-badge'), null, '通用对话 stays unbadged');
  assert.equal(items[1].querySelector('.source-badge')?.textContent, '云端');
  assert.equal(items[2].querySelector('.source-badge')?.textContent, '云端 · 办公主机-Win11 · 2222');
  assert.equal(items[2].querySelector('.source-badge-suffix')?.textContent, ' · 2222');
  assert.equal(items[3].querySelector('.source-badge')?.textContent, '云端 · 办公主机-Win11 · 3333');
  assert.equal(items[4].querySelector('.source-badge'), null, '浏览云端目录 stays unbadged');
});

test('BUG-08: mobile/web/index.html declares a valid <link rel="icon"> pointing to an existing asset', () => {
  const html = readFileSync(join(webDir, 'index.html'), 'utf8');
  const match = html.match(/<link\b[^>]*rel="icon"[^>]*href="([^"]+)"[^>]*>/i);
  assert.ok(match, 'index.html must include <link rel="icon" href="...">');
  const href = match[1].replace(/^\.\//, '').split('?')[0];
  assert.ok(existsSync(join(webDir, href)), `favicon target ${href} must exist under mobile/web/`);
});

function stubSessionCall(fn) {
  eventsBus.handle(eventsBus.AppCommands.SESSION_CALL, fn);
  return () => eventsBus.handle(eventsBus.AppCommands.SESSION_CALL, async () => undefined);
}

function resetSubagentFixture() {
  state.transport = 'chisacode';
  state.chisacode = { client: { id: 'subagent-test-client' } };
  state.cloud = null;
  state.sessionId = 'p-1';
  state.sessionEpoch += 1;
  state.sessions = [{
    sessionId: 'child-loaded', origin: 'subagent', parentSessionId: 'p-1',
    title: '已加载子任务', lastActivityAt: '2027-01-01T00:00:00.000Z', running: false,
  }];
  state.subagentCatalog = null;
}

test('子智能体目录：当前宿主读取 subagentCatalog 投影，不再回退调用 404 的 subagent.list', async () => {
  resetSubagentFixture();
  const calls = [];
  const restore = stubSessionCall(async (method, payload) => {
    calls.push([method, payload]);
    if (method === 'session.projections') {
      return {
        ok: true,
        value: {
          kind: 'sequenced',
          values: {
            subagentCatalog: [
              { id: 'child-loaded', mode: 'continuable', label: '审查员', createdAt: 1 },
              { id: 'child-catalog-only', mode: 'one-shot', label: '补录子任务', createdAt: 2 },
              { id: '' },
              null,
            ],
          },
        },
      };
    }
    throw new Error(`unexpected host method ${method}`);
  });
  try {
    await drawerMod.loadSubagentCatalog('p-1');
    assert.deepEqual(calls, [['session.projections', { sessionId: 'p-1' }]]);
    assert.equal(state.subagentCatalog.loading, false);
    assert.equal(state.subagentCatalog.error, '');
    assert.equal(state.subagentCatalog.entries.length, 2);
    const items = directoryMod.subagentSheetItems(state.sessions, 'p-1', state.subagentCatalog.entries);
    assert.deepEqual(items.map((item) => item.sessionId), ['child-loaded', 'child-catalog-only']);
    assert.equal(items[1].row, null, 'catalog-only child is not required to be in session.list rows');
  } finally {
    restore();
  }
});

test('子智能体目录：当前宿主返回空 subagentCatalog 数组时不误报 subagent.list 错误且保留已加载子行', async () => {
  resetSubagentFixture();
  const calls = [];
  const restore = stubSessionCall(async (method) => {
    calls.push(method);
    return { ok: true, value: { kind: 'sequenced', values: { subagentCatalog: [] } } };
  });
  try {
    await drawerMod.loadSubagentCatalog('p-1');
    assert.deepEqual(calls, ['session.projections']);
    assert.equal(state.subagentCatalog.error, '');
    assert.deepEqual(state.subagentCatalog.entries, []);
    const items = directoryMod.subagentSheetItems(state.sessions, 'p-1', state.subagentCatalog.entries);
    assert.deepEqual(items.map((item) => item.sessionId), ['child-loaded']);
  } finally {
    restore();
  }
});

test('子智能体目录：旧桥接缺 subagentCatalog 投影或 session.projections 失败时回退 subagent.list', async () => {
  resetSubagentFixture();
  for (const projectionsMode of ['missing-key', 'reject']) {
    const calls = [];
    const restore = stubSessionCall(async (method, payload) => {
      calls.push([method, payload]);
      if (method === 'session.projections') {
        if (projectionsMode === 'reject') throw new Error('HTTP 404');
        return { ok: true, value: { values: {} } };
      }
      if (method === 'subagent.list') {
        return { ok: true, value: { entries: [{ kind: 'child', id: 'legacy-child', mode: 'one-shot', label: '旧目录子项' }] } };
      }
      throw new Error(`unexpected host method ${method}`);
    });
    try {
      await drawerMod.loadSubagentCatalog('p-1');
      assert.deepEqual(calls, [
        ['session.projections', { sessionId: 'p-1' }],
        ['subagent.list', { parentSessionId: 'p-1' }],
      ]);
      assert.equal(state.subagentCatalog.error, '');
      assert.equal(state.subagentCatalog.entries[0].id, 'legacy-child');
    } finally {
      restore();
    }
  }
});

test('子智能体目录：投影与旧接口同时失败时报错不崩溃，过期会话结果不落地', async () => {
  resetSubagentFixture();
  const restoreFail = stubSessionCall(async (method) => {
    if (method === 'session.projections') return { ok: true, value: { values: {} } };
    throw new Error('host HTTP 404');
  });
  try {
    await drawerMod.loadSubagentCatalog('p-1');
    assert.equal(state.subagentCatalog.loading, false);
    assert.match(state.subagentCatalog.error, /404/);
    assert.deepEqual(state.subagentCatalog.entries, []);
  } finally {
    restoreFail();
  }

  resetSubagentFixture();
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  const restoreSlow = stubSessionCall(async () => {
    await gate;
    return { ok: true, value: { values: { subagentCatalog: [{ id: 'stale-child', mode: 'one-shot' }] } } };
  });
  try {
    const pending = drawerMod.loadSubagentCatalog('p-1');
    state.sessionId = 'p-2';
    state.sessionEpoch += 1;
    state.subagentCatalog = { sessionId: 'p-2', loading: true, error: '', entries: [] };
    release();
    await pending;
    assert.equal(state.subagentCatalog.sessionId, 'p-2');
    assert.deepEqual(state.subagentCatalog.entries, []);
  } finally {
    restoreSlow();
  }
});

