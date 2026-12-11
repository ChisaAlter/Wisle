import test, { after, afterEach, beforeEach } from 'node:test';
import assert from 'node:assert/strict';

function createFakeStorage() {
  const store = new Map();
  return {
    getItem(key) {
      return store.has(key) ? store.get(key) : null;
    },
    setItem(key, value) {
      store.set(String(key), String(value));
    },
    removeItem(key) {
      store.delete(key);
    },
    clear() {
      store.clear();
    },
  };
}

function createFakeEnv() {
  class FakeClassList {
    constructor(el) {
      this._el = el;
      this._set = new Set();
    }

    _syncFromString(str) {
      this._set = new Set(String(str || '').split(/\s+/).filter(Boolean));
    }

    _syncToString() {
      this._el._className = [...this._set].join(' ');
    }

    add(...names) {
      for (const n of names) {
        if (n) this._set.add(n);
      }
      this._syncToString();
    }

    remove(...names) {
      for (const n of names) this._set.delete(n);
      this._syncToString();
    }

    toggle(name, force) {
      const want = force === undefined ? !this._set.has(name) : Boolean(force);
      if (want) this._set.add(name);
      else this._set.delete(name);
      this._syncToString();
      return want;
    }

    contains(name) {
      return this._set.has(name);
    }
  }

  class FakeElement {
    constructor(tagName, ownerDocument, id = '') {
      this.nodeType = 1;
      this.tagName = String(tagName || 'div').toUpperCase();
      this.ownerDocument = ownerDocument;
      this.id = id;
      this._className = '';
      this.classList = new FakeClassList(this);
      this.textContent = '';
      this.children = [];
      this.childNodes = this.children;
      this.parentNode = null;
      this.attributes = new Map();
      this.listeners = new Map();
      this.dataset = {};
      this.style = {
        cssText: '',
        setProperty() {},
        removeProperty() {},
      };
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
      this.scrollWidth = 0;
      this.clientHeight = 800;
      this.clientWidth = 390;
      this.offsetWidth = 0;
      this.offsetHeight = 0;
      this.selectionStart = 0;
      this.selectionEnd = 0;
    }

    get className() {
      return this._className;
    }

    set className(val) {
      this._className = String(val || '');
      this.classList._syncFromString(this._className);
    }

    appendChild(child) {
      if (child !== null && child !== undefined) {
        this.append(child);
      }
      return child;
    }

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
      for (const child of this.children) {
        if (child && typeof child === 'object') child.parentNode = null;
      }
      this.children.length = 0;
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
      return this.attributes.has(k) ? this.attributes.get(k) : null;
    }

    setAttribute(k, v) {
      this.attributes.set(k, String(v));
      if (k === 'class') this.className = String(v);
    }

    removeAttribute(k) {
      this.attributes.delete(k);
    }

    hasAttribute(k) {
      return this.attributes.has(k);
    }

    toggleAttribute(k, force) {
      const want = force === undefined ? !this.attributes.has(k) : Boolean(force);
      if (want) this.attributes.set(k, '');
      else this.attributes.delete(k);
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
      this.dispatchEvent({ type: 'click', target: this, preventDefault() {}, stopPropagation() {} });
    }

    querySelectorAll(selector) {
      const out = [];
      const cls = selector.startsWith('.') ? selector.slice(1) : null;
      const walk = (node) => {
        for (const child of node.children || []) {
          if (child.nodeType === 1) {
            if ((cls && child.classList.contains(cls)) || (!cls && child.tagName === selector.toUpperCase())) {
              out.push(child);
            }
            walk(child);
          }
        }
      };
      walk(this);
      return out;
    }

    querySelector(selector) {
      return this.querySelectorAll(selector)[0] || null;
    }

    closest() {
      return null;
    }

    contains(target) {
      if (target === this) return true;
      for (const child of this.children) {
        if (child === target) return true;
        if (typeof child.contains === 'function' && child.contains(target)) return true;
      }
      return false;
    }

    getBoundingClientRect() {
      return { top: 0, left: 0, bottom: 800, right: 390, width: 390, height: 800 };
    }

    focus() {}
    blur() {}
    select() {}
    setSelectionRange() {}
    scrollIntoView() {}
  }

  class FakeResizeObserver {
    observe() {}
    unobserve() {}
    disconnect() {}
  }

  const location = {
    origin: 'https://wisle.test',
    pathname: '/',
    search: '',
    hash: '',
    replace() {},
    assign() {},
  };

  const windowListeners = new Map();
  const win = {
    location,
    innerHeight: 800,
    innerWidth: 390,
    isSecureContext: true,
    visualViewport: {
      height: 800,
      width: 390,
      offsetTop: 0,
      offsetLeft: 0,
      addEventListener() {},
      removeEventListener() {},
    },
    history: { state: null, replaceState() {}, pushState() {}, back() {} },
    ResizeObserver: FakeResizeObserver,
    matchMedia() {
      return { matches: false, addEventListener() {}, removeEventListener() {} };
    },
    getComputedStyle() {
      return { paddingTop: '0', paddingLeft: '0', paddingBottom: '0', paddingRight: '0' };
    },
    requestAnimationFrame() {
      return 1;
    },
    cancelAnimationFrame() {},
    addEventListener(type, fn) {
      if (!windowListeners.has(type)) windowListeners.set(type, []);
      windowListeners.get(type).push(fn);
    },
    removeEventListener(type, fn) {
      const list = windowListeners.get(type);
      if (!list) return;
      const idx = list.indexOf(fn);
      if (idx >= 0) list.splice(idx, 1);
    },
    dispatchEvent(event) {
      const type = typeof event === 'string' ? event : event?.type;
      for (const fn of [...(windowListeners.get(type) || [])]) fn(event);
      return true;
    },
  };

  const byId = new Map();
  const docListeners = new Map();
  const doc = {
    defaultView: win,
    title: 'Wisle',
    visibilityState: 'visible',
    activeElement: null,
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
    createElement(tag) {
      return new FakeElement(tag, doc);
    },
    createElementNS(ns, tag) {
      const node = new FakeElement(tag, doc);
      node.namespaceURI = ns;
      return node;
    },
    createTextNode(text) {
      return {
        nodeType: 3,
        textContent: String(text),
        children: [],
        childNodes: [],
        parentNode: null,
        remove() {},
        replaceWith() {},
      };
    },
    addEventListener(type, fn) {
      if (!docListeners.has(type)) docListeners.set(type, []);
      docListeners.get(type).push(fn);
    },
    removeEventListener(type, fn) {
      const list = docListeners.get(type);
      if (!list) return;
      const idx = list.indexOf(fn);
      if (idx >= 0) list.splice(idx, 1);
    },
  };
  doc.documentElement = new FakeElement('html', doc);
  doc.body = new FakeElement('body', doc);

  const localStorage = createFakeStorage();

  return { win, doc, localStorage, location };
}

const env = createFakeEnv();
const savedGlobals = {
  window: globalThis.window,
  document: globalThis.document,
  localStorage: globalThis.localStorage,
  location: globalThis.location,
  requestAnimationFrame: globalThis.requestAnimationFrame,
  cancelAnimationFrame: globalThis.cancelAnimationFrame,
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
}

installGlobals();
const connectMod = await import('./app/connect.js');
const contextMod = await import('./app/context.js?v=20261117-app-split');
const chromeMod = await import('./app/chrome.js?v=20261117-app-split');
const sessionMod = await import('./app/session.js?v=20261117-app-split');

const {
  runInitialConnect,
  runReconnectResync,
  resumeRemoteConnection,
  attachChisaCodeSubscriptions,
} = connectMod;
const { state, deviceLine, connBanner, connectError, el } = contextMod;
const { setToast, showError } = chromeMod;
const { startLiveFollow, stopHistoryPoll, stopMux } = sessionMod;

function resetTestState() {
  stopHistoryPoll();
  stopMux();
  setToast('');
  env.localStorage.clear();
  state.route = 'connect';
  state.connected = false;
  state.transport = '';
  state.transportMode = '';
  state.chisacode = null;
  state.cloud = null;
  state.host = null;
  state.hostName = '已连接';
  state.cwd = '';
  state.sessions = [];
  state.catalogSessions = null;
  state.heldSession = null;
  state.subagentRow = null;
  state.sessionsError = '';
  state.workspaces = { items: [], archivedSessionIds: [] };
  state.archivedRows = [];
  state.sessionId = '';
  state.events = [];
  state.pendingApprovals = [];
  state.timelinePage = { hasOlder: false, beforeSeq: null };
  state.timelineLoading = false;
  state.timelineError = '';
  state.banner = '';
  state.connPhase = 'online';
  state.connLabel = '';
  state.catalogBusy = false;
  state.settingsOpen = false;
  state.gitBusy = false;
  state.gitToast = '';
  state.toastTone = 'info';
  state.toastActions = [];
  deviceLine.textContent = '';
  showError('');
  connBanner.replaceChildren();
  connBanner.classList.add('hidden');
  delete connBanner.dataset.phase;
  el('paste-enter').disabled = false;
  el('scan-open').disabled = false;
}

beforeEach(() => {
  installGlobals();
  resetTestState();
});

afterEach(() => {
  resetTestState();
  restoreGlobals();
});

after(() => {
  restoreGlobals();
});

test('runInitialConnect guards connectBusy when replace is false and aborts prior attempt when replace is true', async () => {
  let releaseFirst;
  let firstSignal = null;
  let secondCalls = 0;

  const firstPromise = runInitialConnect(async (signal) => {
    firstSignal = signal;
    await new Promise((resolve) => { releaseFirst = resolve; });
  }, { serverId: 'srv-1' });

  assert.equal(el('paste-enter').disabled, true);
  assert.equal(el('scan-open').disabled, true);
  assert.equal(deviceLine.textContent, '正在连接…');

  // replace: false must be ignored while busy.
  await runInitialConnect(async () => {
    secondCalls += 1;
  }, { replace: false });
  assert.equal(secondCalls, 0);

  // replace: true aborts the prior pendingConnect controller and takes over.
  let replacementSignal = null;
  const replacePromise = runInitialConnect(async (signal) => {
    replacementSignal = signal;
  }, { replace: true, serverId: 'srv-2' });

  assert.equal(firstSignal.aborted, true);
  assert.equal(replacementSignal.aborted, false);

  await replacePromise;
  assert.equal(el('paste-enter').disabled, false);
  assert.equal(el('scan-open').disabled, false);
  assert.equal(el('paste-enter').getAttribute('aria-busy'), 'false');

  // Stale first attempt resolving or throwing after replacement must not clobber state.
  releaseFirst();
  await firstPromise;
  assert.equal(el('paste-enter').disabled, false);
  assert.equal(state.gitToast, '');
});

test('runInitialConnect maps timeout errors, ignores stale controller errors, and cleans up in finally', async () => {
  await runInitialConnect(async () => {
    throw new Error('request timed out after 5000ms');
  });

  assert.equal(deviceLine.textContent, '连接失败');
  assert.equal(connectError.getAttribute('role'), 'alert');
  assert.equal(connectError.classList.contains('hidden'), false);
  assert.equal(connectError.querySelector('.connect-error-text')?.textContent, '连接超时。请确认服务端已就绪。');
  assert.equal(connectError.querySelector('.connect-retry')?.textContent, '重试');
  assert.equal(el('paste-enter').disabled, false);
  assert.equal(el('scan-open').disabled, false);
  assert.equal(el('paste-enter').getAttribute('aria-busy'), 'false');
  assert.equal(el('scan-open').getAttribute('aria-busy'), 'false');

  // Stale controller throwing after being replaced must not trigger inline error or error toast.
  setToast('');
  showError('');
  let rejectStale;
  const stalePromise = runInitialConnect(async () => {
    await new Promise((_resolve, reject) => { rejectStale = reject; });
  });
  const freshPromise = runInitialConnect(async () => {
    deviceLine.textContent = '已配对';
  }, { replace: true });
  rejectStale(new Error('stale failure'));
  await Promise.all([stalePromise, freshPromise]);
  assert.equal(deviceLine.textContent, '已配对');
  assert.equal(connectError.classList.contains('hidden'), true);
  assert.equal(connectError.children.length, 0);
  assert.equal(state.gitToast, '');
});

test('runReconnectResync guards concurrency, merges catalog and history, handles stale paired identity and errors', async () => {
  // Early return when transport is not chisacode/cloud or paired is already resyncing.
  state.transport = '';
  await runReconnectResync();
  assert.equal(state.catalogBusy, false);

  const calls = [];
  const paired = {
    serverId: 'srv-1',
    computerName: 'Desktop',
    resyncing: true,
    client: {
      async hostRpc(method, payload) {
        calls.push({ method, payload });
        return { ok: true, value: {} };
      },
    },
  };
  state.transport = 'chisacode';
  state.connected = true;
  state.chisacode = paired;
  await runReconnectResync();
  assert.equal(calls.length, 0);

  // Full resync updates catalog, merges history, clears timelineError, and shows toast.
  paired.resyncing = false;
  state.sessionId = 'sess-1';
  state.timelineError = '旧错误';
  state.timelineLoading = true;
  state.events = [
    { seq: 1, type: 'user/message', content: 'hi' },
  ];
  paired.client.hostRpc = async (method, payload) => {
    calls.push({ method, payload });
    if (method === 'session.list') {
      return {
        ok: true,
        value: {
          items: [
            { sessionId: 'sess-1', cwd: '/repo/wisle', running: false, projections: { values: { title: 'Main' } } },
          ],
        },
      };
    }
    if (method === 'workspace.list') {
      return { ok: true, value: { items: [], archivedSessionIds: [] } };
    }
    if (method === 'session.history') {
      return {
        ok: true,
        value: {
          events: [
            { seq: 1, type: 'user/message', content: 'hi' },
            { seq: 2, type: 'assistant/message', content: 'hello' },
          ],
          hasOlder: false,
          beforeSeq: null,
        },
      };
    }
    return { ok: true, value: {} };
  };

  await runReconnectResync();
  assert.equal(paired.resyncing, false);
  assert.equal(state.catalogBusy, false);
  assert.equal(state.timelineError, '');
  assert.equal(state.timelineLoading, false);
  assert.equal(state.cwd, '/repo/wisle');
  assert.equal(state.sessions.length, 1);
  assert.equal(state.events.length, 2);
  assert.equal(state.toastTone, 'success');
  assert.equal(state.gitToast, '已重新连接并同步');

  // Stale paired identity guard: replacing state.chisacode mid-flight prevents mutating state.
  let resolveStaleList;
  const stalePaired = {
    serverId: 'srv-old',
    computerName: 'Old',
    resyncing: false,
    client: {
      async hostRpc(method) {
        if (method === 'session.list') {
          return await new Promise((resolve) => { resolveStaleList = resolve; });
        }
        return { ok: true, value: { items: [], archivedSessionIds: [] } };
      },
    },
  };
  state.chisacode = stalePaired;
  state.gitToast = '';
  const staleResync = runReconnectResync();
  state.chisacode = paired; // swap active connection
  resolveStaleList({ ok: true, value: { items: [] } });
  await staleResync;
  assert.equal(stalePaired.resyncing, false);
  assert.equal(state.sessions.length, 1);
  assert.equal(state.gitToast, '');

  // Error path updates sessionsError, banner, toast, and resets flags in finally.
  const failingPaired = {
    serverId: 'srv-err',
    computerName: 'Broken',
    resyncing: false,
    client: {
      async hostRpc() {
        return { ok: false, error: { message: 'daemon offline' } };
      },
    },
  };
  state.chisacode = failingPaired;
  await runReconnectResync();
  assert.equal(failingPaired.resyncing, false);
  assert.equal(state.catalogBusy, false);
  assert.equal(state.sessionsError, '同步失败：daemon offline');
  assert.equal(state.banner, '同步失败：daemon offline');
  assert.equal(state.toastTone, 'error');
  assert.equal(state.gitToast, '同步失败：daemon offline');
});

test('resumeRemoteConnection handles early returns, healthy liveness resync, and probe failures', async () => {
  let livenessCalls = 0;
  let ensureCalls = 0;
  let hostRpcCalls = 0;
  let authError = null;

  const paired = {
    serverId: 'srv-1',
    computerName: 'Desktop',
    checkingForeground: false,
    getAuthError: () => authError,
    client: {
      getConnectionState: () => ({ status: 'connected' }),
      ensureConnected: () => { ensureCalls += 1; },
      checkLiveness: async () => { livenessCalls += 1; },
      hostRpc: async (method) => {
        hostRpcCalls += 1;
        if (method === 'session.list' || method === 'workspace.list') {
          return { ok: true, value: { items: [], archivedSessionIds: [] } };
        }
        return { ok: true, value: {} };
      },
    },
  };

  state.transport = 'chisacode';
  state.chisacode = paired;

  // Early return when disconnected.
  state.connected = false;
  await resumeRemoteConnection();
  assert.equal(livenessCalls, 0);

  // Early return when auth error is present.
  state.connected = true;
  authError = new Error('token expired');
  await resumeRemoteConnection();
  assert.equal(livenessCalls, 0);

  // Healthy foreground check triggers runReconnectResync and resets checkingForeground.
  authError = null;
  await resumeRemoteConnection();
  assert.equal(livenessCalls, 1);
  assert.ok(hostRpcCalls >= 2);
  assert.equal(paired.checkingForeground, false);
  assert.equal(state.gitToast, '已重新连接并同步');

  // Non-connected state triggers ensureConnected without resync.
  hostRpcCalls = 0;
  paired.client.getConnectionState = () => ({ status: 'disconnected' });
  await resumeRemoteConnection();
  assert.equal(ensureCalls, 1);
  assert.equal(hostRpcCalls, 0);
  assert.equal(paired.checkingForeground, false);

  // Probe failure renders connBanner and resets checkingForeground.
  paired.client.getConnectionState = () => ({ status: 'connected' });
  paired.client.checkLiveness = async () => {
    throw new Error('liveness timeout');
  };
  state.connPhase = 'offline';
  state.connLabel = '连接已断开；正在等待重连';
  await resumeRemoteConnection();
  assert.equal(paired.checkingForeground, false);
  assert.equal(connBanner.classList.contains('hidden'), false);
  assert.equal(connBanner.dataset.phase, 'offline');
});

test('attachChisaCodeSubscriptions updates status/transport, stops mux offline, filters stale events, resyncs on reconnect, and disposes cleanly', async () => {
  let statusListener = null;
  let transportListener = null;
  let watchDisposed = 0;
  let transportDisposed = 0;
  let muxDisposed = 0;
  let resyncRpcCalls = 0;
  let authError = null;

  const paired = {
    serverId: 'srv-1',
    computerName: 'OldName',
    refreshComputerName: () => 'FreshName',
    getAuthError: () => authError,
    client: {
      subscribeConnectionStatus(fn) {
        statusListener = fn;
        fn({ status: 'connected' });
        return () => { watchDisposed += 1; };
      },
      subscribeTransportMode(fn) {
        transportListener = fn;
        return () => { transportDisposed += 1; };
      },
      subscribeHostMux() {
        return () => { muxDisposed += 1; };
      },
      async hostRpc(method) {
        resyncRpcCalls += 1;
        if (method === 'session.list' || method === 'workspace.list') {
          return { ok: true, value: { items: [], archivedSessionIds: [] } };
        }
        return { ok: true, value: {} };
      },
    },
  };

  state.transport = 'chisacode';
  state.connected = true;
  state.chisacode = paired;

  attachChisaCodeSubscriptions(paired, 'chisacode');
  startLiveFollow();
  assert.equal(state.connPhase, 'online');
  assert.equal(state.connLabel, '');
  assert.equal(resyncRpcCalls, 0);

  // Going offline stops mux/polling and prefers auth error message when present.
  authError = new Error('配对凭据已失效');
  statusListener({ status: 'disconnected', reason: 'network' });
  assert.equal(state.connPhase, 'offline');
  assert.equal(state.connLabel, '配对凭据已失效');
  assert.equal(muxDisposed, 1);
  assert.equal(connBanner.classList.contains('hidden'), false);

  // Reconnecting after drop updates computerName/hostName and triggers runReconnectResync.
  authError = null;
  statusListener({ status: 'connected' });
  await new Promise((resolve) => setTimeout(resolve, 10));
  assert.equal(state.connPhase, 'online');
  assert.equal(paired.computerName, 'FreshName');
  assert.equal(state.hostName, 'FreshName');
  assert.ok(resyncRpcCalls >= 2);

  // Transport mode updates when current.
  transportListener('p2p');
  assert.equal(state.transportMode, 'p2p');

  // Stale events are ignored when state.chisacode points to another connection.
  state.chisacode = { serverId: 'srv-other' };
  statusListener({ status: 'disconnected', reason: 'stale' });
  transportListener('relay');
  assert.equal(state.connPhase, 'online');
  assert.equal(state.transportMode, 'p2p');

  // paired.dispose() cleans up all subscriptions and stops mux.
  state.chisacode = paired;
  startLiveFollow();
  const muxBeforeDispose = muxDisposed;
  paired.dispose();
  assert.equal(watchDisposed, 1);
  assert.equal(transportDisposed, 1);
  assert.equal(muxDisposed, muxBeforeDispose + 1);
});
