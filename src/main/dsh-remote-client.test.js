'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const vm = require('vm');
const { createRequire } = require('node:module');
const { gateTests, harnessDependencies } = require('../../scripts/lib/test-prerequisites.cjs');

const HARNESS_DEPS = harnessDependencies();
const gatedTest = gateTests(test, HARNESS_DEPS);
const clientRequire = createRequire(path.join(__dirname, '..', '..', 'vendor', 'dsh-im', 'package.json'));
const vendorRequire = createRequire(path.join(__dirname, '..', '..', 'vendor', 'deepseek-harness', 'package.json'));

const CLIENT_BUNDLE = path.join(__dirname, '..', '..', 'vendor', 'dsh-remote', 'lib', 'client.js');

// Executes the shipped ModuleLoader bundle and returns its plugin exports.
function loadClientModule({ fetch, react, jsx } = {}) {
  let captured = null;
  const sandbox = {
    window: { __ModuleLoader__: { load: (registration) => { captured = registration; } } },
    document: {
      querySelector: () => null,
      createElement: () => ({ dataset: {}, remove() {} }),
      head: { appendChild() {} },
    },
    URL,
    console,
    fetch,
  };
  vm.runInNewContext(fs.readFileSync(CLIENT_BUNDLE, 'utf8'), sandbox, { filename: CLIENT_BUNDLE });
  assert.ok(captured && captured.id === 'dsh-remote', 'client bundle must register itself as "dsh-remote"');
  const requireStub = (spec) => {
    if (spec === 'react') {
      if (react) return react;
      return {
        createElement: () => null,
        useState: (init) => [init, () => {}],
        useEffect: () => {},
        useMemo: (fn) => fn(),
        useRef: (init) => ({ current: init }),
        useCallback: (fn) => fn,
        Fragment: Symbol('Fragment'),
      };
    }
    if (spec === 'react/jsx-runtime' && jsx) return { jsx, jsxs: jsx };
    return new Proxy({}, { get: () => () => null });
  };
  return captured.factory(requireStub);
}

// Minimal slots service honouring the real contract: inject() runs the
// callback synchronously when the slot is declared, otherwise parks it until
// declaration; declare() commits a spec and then notifies parked waiters.
// subscribe() mirrors SlotCore: listeners fire whenever the key mutates,
// including declaration commits and collapses.
function makeSlots() {
  const specs = new Map();
  const waiters = new Map();
  const subscribers = new Map();
  const registrations = [];
  const notify = (key) => {
    for (const fn of [...(subscribers.get(key) ?? [])]) fn();
  };
  return {
    registrations,
    spec: (key) => specs.get(key),
    subscribe(key, fn) {
      const list = subscribers.get(key) ?? new Set();
      list.add(fn);
      subscribers.set(key, list);
      return () => list.delete(fn);
    },
    register(options, component) {
      const entry = { options, component };
      registrations.push(entry);
      return () => {
        const at = registrations.indexOf(entry);
        if (at !== -1) registrations.splice(at, 1);
      };
    },
    inject(key, callback) {
      if (specs.has(key)) {
        callback();
        return () => {};
      }
      const list = waiters.get(key) ?? [];
      list.push(callback);
      waiters.set(key, list);
      return () => {};
    },
    declareAll(keys) {
      for (const key of keys) specs.set(key, { kind: 'list', scope: 'root' });
      for (const key of keys) notify(key);
      for (const key of keys) {
        const list = waiters.get(key) ?? [];
        waiters.delete(key);
        for (const callback of list) callback();
      }
    },
    declare(key) {
      this.declareAll([key]);
    },
  };
}

function makeCtx(slots) {
  const services = new Map([['slots', slots]]);
  const injectWaiters = [];
  const locales = new Map();
  const rootCtx = {
    slots,
    locale: {
      register: (ns, dicts) => { locales.set(ns, dicts); return () => locales.delete(ns); },
      bind: () => (key) => key,
    },
    effect: (fn) => fn(),
    get: (name) => services.get(name),
    provide(name, service) {
      services.set(name, service);
      for (const waiter of injectWaiters.splice(0)) waiter();
      return () => services.delete(name);
    },
    inject(names, fn) {
      const ready = names.every((name) => services.has(name));
      if (!ready) {
        injectWaiters.push(() => { if (names.every((name) => services.has(name))) fn(rootCtx); });
        return () => {};
      }
      fn(rootCtx);
      return () => {};
    },
    _locales: locales,
  };
  return rootCtx;
}

function applyWith(slots, options) {
  const mod = loadClientModule(options);
  assert.equal(mod.name, 'dsh-remote');
  assert.deepEqual([...mod.inject], ['slots', 'locale']);
  const ctx = makeCtx(slots);
  mod.apply(ctx);
  return { mod, ctx };
}

function registeredSeats(slots) {
  return slots.registrations.map((entry) => `${entry.options.name}#${entry.options.id ?? entry.options.key ?? ''}`);
}

// Reuse the shipped bundle and registered settings component; retain hook
// state across renders so async reads and the visible reload action execute.
function remoteSettingsFixture(fetch) {
  const hooks = [];
  const effects = [];
  let cursor = 0;
  const changed = (previous, deps) => !previous
    || deps.length !== previous.deps.length
    || deps.some((dep, index) => dep !== previous.deps[index]);
  const react = {
    useState(initial) {
      const index = cursor++;
      if (!(index in hooks)) hooks[index] = initial;
      return [hooks[index], (value) => {
        hooks[index] = typeof value === 'function' ? value(hooks[index]) : value;
      }];
    },
    useRef(initial) {
      const index = cursor++;
      if (!(index in hooks)) hooks[index] = { current: initial };
      return hooks[index];
    },
    useCallback(fn, deps) {
      const index = cursor++;
      if (changed(hooks[index], deps)) hooks[index] = { deps: [...deps], value: fn };
      return hooks[index].value;
    },
    useEffect(fn, deps) {
      const index = cursor++;
      const previous = hooks[index];
      if (!changed(previous, deps)) return;
      hooks[index] = { deps: [...deps] };
      effects.push(() => {
        previous?.cleanup?.();
        hooks[index].cleanup = fn();
      });
    },
    Fragment: Symbol('Fragment'),
  };
  const slots = makeSlots();
  const { ctx } = applyWith(slots, { fetch, react, jsx: (type, props) => ({ type, props }) });
  slots.declare('settings.section');
  const section = slots.registrations.find((entry) => entry.options.id === 'remote-workspace').component;
  const dictionary = ctx._locales.get('dsh-remote').zh;
  const t = (key, args = {}) => dictionary[key].replace(/\{(\w+)\}/g, (match, name) => args[name] ?? match);
  return {
    render() {
      cursor = 0;
      const tree = section({ t });
      for (const effect of effects.splice(0)) effect();
      return tree;
    },
    async settle() {
      await new Promise(setImmediate);
      return this.render();
    },
  };
}

const JSX_SLOT_PROPS = [
  'title',
  'description',
  'badge',
  'actions',
  'action',
  'control',
  'children',
  'footer',
];

function elements(node) {
  if (Array.isArray(node)) return node.flatMap(elements);
  if (!node || typeof node !== 'object' || !node.props) return [];
  return [node, ...JSX_SLOT_PROPS.flatMap((prop) => elements(node.props[prop]))];
}

function textContent(node) {
  if (Array.isArray(node)) return node.map(textContent).filter(Boolean).join(' ');
  if (node && typeof node === 'object') {
    if (!node.props) return '';
    return JSX_SLOT_PROPS.map((prop) => textContent(node.props[prop])).filter(Boolean).join(' ');
  }
  return node == null || typeof node === 'boolean' ? '' : String(node);
}

const REMOTE_FLOW_SLOTS = [
  'conversation.hero.workspace.directoryFlow.remote',
  'sidebar.workspaces.directoryFlow.remote',
];

test('dsh-remote registers bilingual dictionaries with key parity', () => {
  const slots = makeSlots();
  const { ctx } = applyWith(slots);
  const dicts = ctx._locales.get('dsh-remote');
  assert.ok(dicts && dicts.zh && dicts.en, 'dsh-remote dict must ship zh and en');
  assert.deepEqual(Object.keys(dicts.zh).sort(), Object.keys(dicts.en).sort(), 'zh/en key parity');
  assert.equal(dicts.zh['settings.nav'], '远程工作区');
  assert.equal(dicts.zh['settings.title'], '远程工作区');
  assert.equal(dicts.en['settings.nav'], 'Remote workspaces');
  assert.equal(dicts.en['settings.title'], 'Remote workspaces');
});

test('dsh-remote registers the settings section and remote-flow occupants when seats declare', () => {
  const slots = makeSlots();
  applyWith(slots);
  assert.deepEqual(registeredSeats(slots), [], 'must not register before the seats declare');
  slots.declare('settings.section');
  assert.deepEqual(registeredSeats(slots), ['settings.section#remote-workspace']);
  for (const key of REMOTE_FLOW_SLOTS) slots.declare(key);
  assert.deepEqual(registeredSeats(slots).sort(), [
    'conversation.hero.workspace.directoryFlow.remote#',
    'settings.section#remote-workspace',
    'sidebar.workspaces.directoryFlow.remote#',
  ]);
});

test('dsh-remote defers sidebar registrations until sidebarRightTabs is provided', () => {
  const slots = makeSlots();
  const { ctx } = applyWith(slots);
  slots.declareAll(['sidebar.right.pane.tab', 'sidebar.right.pane.tab.title']);
  assert.deepEqual(registeredSeats(slots), [], 'sidebar seats must wait for sidebarRightTabs');
  const tabTypes = [];
  ctx.provide('sidebarRightTabs', { register: (def) => { tabTypes.push(def); return () => {}; } });
  assert.deepEqual(tabTypes.map((def) => def.id).sort(), ['dsh-remote/explorer', 'dsh-remote/file']);
  const fileDef = tabTypes.find((def) => def.id === 'dsh-remote/file');
  assert.deepEqual([...fileDef.patterns], ['dsh-resource://dsh-remote/**']);
  assert.deepEqual(registeredSeats(slots).sort(), [
    'sidebar.right.pane.tab.title#dsh-remote/explorer',
    'sidebar.right.pane.tab.title#dsh-remote/file',
    'sidebar.right.pane.tab#dsh-remote/explorer',
    'sidebar.right.pane.tab#dsh-remote/file',
  ].sort());
});

test('dsh-remote survives a composition with no sidebar-right bundle at all', () => {
  const slots = makeSlots();
  applyWith(slots);
  slots.declareAll(['settings.section', ...REMOTE_FLOW_SLOTS]);
  const seats = registeredSeats(slots);
  assert.equal(seats.filter((seat) => seat.startsWith('sidebar.right.')).length, 0);
  assert.ok(seats.includes('settings.section#remote-workspace'));
});

test('dsh-remote file tab title resolves the remote path from the resource address', () => {
  const slots = makeSlots();
  const { ctx } = applyWith(slots);
  const tabTypes = [];
  ctx.provide('sidebarRightTabs', { register: (def) => { tabTypes.push(def); return () => {}; } });
  const fileDef = tabTypes.find((def) => def.id === 'dsh-remote/file');
  const address = 'dsh-resource://dsh-remote/' + encodeURIComponent('sess-1') + '/' + encodeURIComponent('/srv/app/README.md');
  assert.equal(fileDef.title(address), 'README.md');
  assert.equal(typeof fileDef.title('not-a-resource'), 'string');
});

test('remote settings show loading before a successful empty registry', async () => {
  const data = {
    '/api/dsh-remote/machines': { machines: [], currentId: null },
    '/api/dsh-remote/status': { connected: false },
    '/api/dsh-remote/forwards': { forwards: [] },
    '/api/dsh-remote/ssh-config': { entries: [] },
  };
  const requested = [];
  const fixture = remoteSettingsFixture(async (url) => {
    requested.push(url);
    assert.ok(Object.hasOwn(data, url), 'unexpected request: ' + url);
    return { status: 200, json: async () => data[url] };
  });
  const loading = fixture.render();
  assert.match(textContent(elements(loading).find((element) => element.props.role === 'status')), /正在加载/);
  assert.doesNotMatch(textContent(loading), /暂无 SSH 主机/);
  const ready = await fixture.settle();
  assert.equal(elements(ready).some((element) => element.props.role === 'status'), false);
  assert.equal(elements(ready).some((element) => element.props.role === 'alert'), false);
  assert.match(textContent(ready), /暂无 SSH 主机/);
  assert.deepEqual(requested.sort(), Object.keys(data).sort());
});

for (const resource of ['machines', 'status', 'forwards']) {
  test('remote settings expose ' + resource + ' read rejection and recover through reload', async () => {
    let fail = true;
    const data = {
      '/api/dsh-remote/machines': { machines: [{ id: 'canary', name: 'Saved SSH canary', host: 'ssh.example', port: 22, username: 'dev' }], currentId: null },
      '/api/dsh-remote/status': { connected: false },
      '/api/dsh-remote/forwards': { forwards: [] },
      '/api/dsh-remote/ssh-config': { entries: [] },
    };
    const fixture = remoteSettingsFixture(async (url) => {
      assert.ok(Object.hasOwn(data, url), 'unexpected request: ' + url);
      if (fail && url === '/api/dsh-remote/' + resource) {
        return { status: 503, json: async () => ({ error: resource + ' read refused' }) };
      }
      return { status: 200, json: async () => data[url] };
    });
    fixture.render();
    const failed = await fixture.settle();
    const alert = elements(failed).find((element) => element.props.role === 'alert');
    assert.ok(alert, resource + ' failure must stay visible instead of becoming null/empty');
    assert.match(textContent(alert), /无法加载远程工作区配置/);
    assert.doesNotMatch(textContent(failed), /暂无 SSH 主机/);
    const reload = elements(alert).find((element) => typeof element.props.onClick === 'function');
    assert.equal(textContent(reload), '重新加载');
    fail = false;
    reload.props.onClick();
    assert.equal(elements(fixture.render()).some((element) => element.props.role === 'status'), true);
    const recovered = await fixture.settle();
    assert.equal(elements(recovered).some((element) => element.props.role === 'alert'), false);
    assert.match(textContent(recovered), /Saved SSH canary/);
  });
}

test('dsh-remote uses short settings.nav in sidebar and full settings.title in header', () => {
  const slotsEn = makeSlots();
  const ctxEn = makeCtx(slotsEn);
  ctxEn.locale = {
    register: (ns, dicts) => { ctxEn._locales.set(ns, dicts); return () => ctxEn._locales.delete(ns); },
    bind: (ns) => (key) => ctxEn._locales.get(ns)?.en?.[key] ?? key,
  };
  const mod = loadClientModule({ jsx: (type, props) => ({ type, props }) });
  mod.apply(ctxEn);
  slotsEn.declare('settings.section');
  const sectionEntry = slotsEn.registrations.find((entry) => entry.options.id === 'remote-workspace');
  assert.equal(sectionEntry.options.label(), 'Remote workspaces');

  const dicts = ctxEn._locales.get('dsh-remote');
  const tEn = (key) => dicts.en[key] ?? key;
  const treeEn = sectionEntry.component({ t: tEn });
  const headerEn = elements(treeEn).find((el) => el.props && 'actions' in el.props && 'title' in el.props);
  assert.equal(headerEn.props.title, 'Remote workspaces');
  assert.equal(headerEn.props.info, dicts.en['settings.summaryInfo']);
});

gatedTest('MachineForm auto-scrolls revealed jump-host fields into view only when toggled open', async (t) => {
  const React = clientRequire('react');
  const { act, createElement: h } = React;
  const { JSDOM } = vendorRequire('jsdom');
  const dom = new JSDOM('<!doctype html><html><head></head><body><main></main></body></html>', {
    url: 'http://localhost',
    pretendToBeVisual: true,
  });
  const globals = {
    window: dom.window,
    document: dom.window.document,
    navigator: dom.window.navigator,
    requestAnimationFrame: (cb) => { cb(); return 1; },
    cancelAnimationFrame: () => {},
    IS_REACT_ACT_ENVIRONMENT: true,
  };
  const saved = Object.fromEntries(Object.keys(globals).map((k) => [k, Object.getOwnPropertyDescriptor(globalThis, k)]));
  for (const [k, v] of Object.entries(globals)) {
    Object.defineProperty(globalThis, k, { configurable: true, writable: true, value: v });
  }
  const { createRoot } = clientRequire('react-dom/client');

  let registration = null;
  dom.window.__ModuleLoader__ = { load: (reg) => { registration = reg; } };
  const apiData = {
    '/api/dsh-remote/machines': {
      machines: [{ id: 'm-proxy', name: 'With Proxy', host: 'app.internal', port: 22, username: 'dev', proxy: { host: 'bastion.internal', port: 22 } }],
      currentId: null,
    },
    '/api/dsh-remote/status': { connected: false },
    '/api/dsh-remote/forwards': { forwards: [] },
    '/api/dsh-remote/ssh-config': { entries: [] },
  };
  vm.runInNewContext(fs.readFileSync(CLIENT_BUNDLE, 'utf8'), {
    window: dom.window,
    document: dom.window.document,
    URL,
    console,
    fetch: async (url) => ({ status: 200, json: async () => apiData[url] }),
  }, { filename: CLIENT_BUNDLE });

  const SimpleStub = ({ children }) => h('div', null, children);
  const primitives = {
    Button: ({ children, loading: _loading, shape: _s, variant: _v, size: _sz, icon: _ic, ...p }) => h('button', { type: 'button', ...p }, children),
    Input: ({ variant: _v, ...p }) => h('input', p),
    Modal: ({ open, title, children, footer, contentClassName }) => (open ? h('div', { role: 'dialog', 'aria-label': title }, h('div', { className: contentClassName }, children), footer) : null),
    SettingsPage: SimpleStub,
    SettingsPageHeader: ({ title, description, actions }) => h('header', null, h('h1', null, title), h('p', null, description), actions),
    SettingsGroup: ({ title, children }) => h('section', null, h('h2', null, title), children),
    SettingsRow: ({ title, children, actions, control }) => h('div', null, h('span', null, title), actions, control, children),
    SettingsSelect: ({ value, options = [], onChange, ...p }) => h('select', { ...p, value, onChange: (e) => onChange?.(e.target.value) }, options.map((o) => h('option', { key: o.id, value: o.id }, o.label))),
    Switch: ({ checked, onChange, label }) => h('input', { type: 'checkbox', checked: Boolean(checked), 'aria-label': label, onChange: (e) => onChange?.(e.target.checked) }),
    StateDot: () => null,
    Tag: ({ children }) => h('span', null, children),
    Toast: ({ text }) => h('div', { role: 'status' }, text),
    IconCheckOutline16: () => null,
    IconChevronDownOutline14: () => null,
    IconChevronRightOutline14: () => null,
    IconCopyOutline14: () => null,
    IconEditOutline16: () => null,
    IconPlusOutline16: () => null,
    IconRefreshOutline16: () => null,
    IconTrashOutline16: () => null,
  };
  const slots = makeSlots();
  const ctx = makeCtx(slots);
  const primitiveProxy = new Proxy(primitives, {
    get: (target, prop) => (prop in target ? target[prop] : () => null),
  });
  const mod = registration.factory((spec) => {
    if (spec === 'react') return React;
    if (spec === 'react/jsx-runtime') return clientRequire('react/jsx-runtime');
    if (spec === '@deepseek-ai/dsh-client-ui-primitives') return primitiveProxy;
    throw new Error(`Unexpected spec ${spec}`);
  });
  mod.apply(ctx);
  slots.declare('settings.section');
  const sectionEntry = slots.registrations.find((entry) => entry.options.id === 'remote-workspace');
  const dict = ctx._locales.get('dsh-remote').zh;
  const tFn = (k) => dict[k] ?? k;

  const scrollCalls = [];
  dom.window.HTMLElement.prototype.scrollIntoView = function scrollIntoView(opts) {
    scrollCalls.push({ className: this.className, opts });
  };

  const root = createRoot(dom.window.document.querySelector('main'));
  t.after(async () => {
    await act(async () => root.unmount());
    dom.window.close();
    for (const [k, desc] of Object.entries(saved)) {
      if (desc) Object.defineProperty(globalThis, k, desc);
      else delete globalThis[k];
    }
  });

  await act(async () => {
    root.render(h(sectionEntry.component, { t: tFn }));
    await new Promise((r) => setImmediate(r));
  });

  // 1. Opening edit modal for existing proxy machine must NOT scroll proxy section on open
  const editBtn = [...dom.window.document.querySelectorAll('button')].find((b) => b.textContent.includes('编辑'));
  assert.ok(editBtn);
  await act(async () => { editBtn.click(); });
  assert.equal(scrollCalls.length, 0, 'opening edit form with existing proxy does not hijack initial scroll/focus');
  const cancelBtn = [...dom.window.document.querySelectorAll('button')].find((b) => b.textContent === '取消');
  await act(async () => { cancelBtn.click(); });

  // 2. Opening add modal and toggling 跳板机（可选） scrolls revealed fields into view
  const addBtn = [...dom.window.document.querySelectorAll('button')].find((b) => b.textContent.includes('添加主机'));
  await act(async () => { addBtn.click(); });
  assert.equal(scrollCalls.length, 0);
  const toggleBtn = dom.window.document.querySelector('button.dshr-proxyToggle');
  assert.ok(toggleBtn);
  assert.equal(toggleBtn.getAttribute('aria-expanded'), 'false');
  await act(async () => { toggleBtn.click(); });
  assert.equal(toggleBtn.getAttribute('aria-expanded'), 'true');
  assert.match(dom.window.document.body.textContent, /跳板主机/);
  assert.match(dom.window.document.body.textContent, /跳板端口/);
  assert.equal(scrollCalls.length, 1);
  assert.equal(scrollCalls[0].className, 'dshr-formGrid');
});

function mountDshRemoteDom(t, fetchHandler) {
  const React = clientRequire('react');
  const { act, createElement: h } = React;
  const { JSDOM } = vendorRequire('jsdom');
  const dom = new JSDOM('<!doctype html><html><head></head><body><main></main></body></html>', {
    url: 'http://localhost',
    pretendToBeVisual: true,
  });
  const FakeDOMRect = dom.window.DOMRect || class DOMRect {
    constructor(x = 0, y = 0, width = 0, height = 0) {
      this.x = x; this.y = y; this.width = width; this.height = height;
    }
  };
  const globals = {
    window: dom.window,
    document: dom.window.document,
    navigator: dom.window.navigator,
    DOMRect: FakeDOMRect,
    requestAnimationFrame: (cb) => { cb(); return 1; },
    cancelAnimationFrame: () => {},
    IS_REACT_ACT_ENVIRONMENT: true,
  };
  const saved = Object.fromEntries(Object.keys(globals).map((k) => [k, Object.getOwnPropertyDescriptor(globalThis, k)]));
  for (const [k, v] of Object.entries(globals)) {
    Object.defineProperty(globalThis, k, { configurable: true, writable: true, value: v });
  }
  const { createRoot } = clientRequire('react-dom/client');

  let registration = null;
  dom.window.__ModuleLoader__ = { load: (reg) => { registration = reg; } };
  vm.runInNewContext(fs.readFileSync(CLIENT_BUNDLE, 'utf8'), {
    window: dom.window,
    document: dom.window.document,
    DOMRect: FakeDOMRect,
    URL,
    console,
    fetch: fetchHandler,
  }, { filename: CLIENT_BUNDLE });

  const SimpleStub = ({ children }) => h('div', null, children);
  const primitives = {
    Button: ({ children, loading: _loading, shape: _s, variant: _v, size: _sz, icon: _ic, ...p }) => h('button', { type: 'button', ...p }, children),
    Input: ({ variant: _v, ...p }) => h('input', p),
    Modal: ({ open, title, children, footer, contentClassName }) => (open
      ? h('div', { role: 'dialog', 'aria-label': title }, h('div', { className: contentClassName }, children), footer)
      : null),
    Menu: ({ open, items = [], onSelect }) => (open
      ? h(
        'div',
        { role: 'menu' },
        items
          .filter((it) => it && it.type !== 'separator')
          .map((it) => h('button', {
            key: it.id,
            type: 'button',
            role: 'menuitem',
            'data-menu-item': it.id,
            onClick: () => onSelect?.(it.id),
          }, it.label)),
      )
      : null),
    SettingsPage: SimpleStub,
    SettingsPageHeader: ({ title, description, actions }) => h('header', null, h('h1', null, title), h('p', null, description), actions),
    SettingsGroup: ({ title, children }) => h('section', null, h('h2', null, title), children),
    SettingsRow: ({ title, children, actions, control }) => h('div', null, h('span', null, title), actions, control, children),
    SettingsSelect: ({ value, options = [], onChange, loading: _l, variant: _v, ...p }) => h(
      'select',
      { ...p, value, onChange: (e) => onChange?.(e.target.value) },
      options.map((o) => h('option', { key: o.id, value: o.id }, o.label)),
    ),
    Switch: ({ checked, onChange, label }) => h('input', {
      type: 'checkbox',
      checked: Boolean(checked),
      'aria-label': label,
      onChange: (e) => onChange?.(e.target.checked),
    }),
    StateDot: () => null,
    Tag: ({ children }) => h('span', null, children),
    Toast: ({ text, tone, actions = [] }) => h(
      'div',
      { role: tone === 'error' ? 'alert' : 'status', 'data-tone': tone },
      text,
      actions.map((a, idx) => h('button', { key: idx, type: 'button', onClick: a.onClick, disabled: a.disabled }, a.label)),
    ),
    FileTypeIcon: () => null,
  };
  const primitiveProxy = new Proxy(primitives, {
    get: (target, prop) => (prop in target ? target[prop] : () => null),
  });

  const slots = makeSlots();
  const ctx = makeCtx(slots);
  const mod = registration.factory((spec) => {
    if (spec === 'react') return React;
    if (spec === 'react/jsx-runtime') return clientRequire('react/jsx-runtime');
    if (spec === '@deepseek-ai/dsh-client-ui-primitives') return primitiveProxy;
    throw new Error(`Unexpected spec ${spec}`);
  });
  mod.apply(ctx);
  ctx.provide('sidebarRightTabs', { register: () => () => {} });
  slots.declareAll([
    'settings.section',
    ...REMOTE_FLOW_SLOTS,
    'sidebar.right.pane.tab',
    'sidebar.right.pane.tab.title',
  ]);
  const dict = ctx._locales.get('dsh-remote').zh;
  const tFn = (key, args = {}) => (dict[key] ?? key).replace(/\{(\w+)\}/g, (match, name) => args[name] ?? match);

  const root = createRoot(dom.window.document.querySelector('main'));
  t.after(async () => {
    await act(async () => root.unmount());
    dom.window.close();
    for (const [k, desc] of Object.entries(saved)) {
      if (desc) Object.defineProperty(globalThis, k, desc);
      else delete globalThis[k];
    }
  });

  const setControlValue = async (el, value) => {
    const prev = el.value;
    const proto = el.tagName === 'TEXTAREA'
      ? dom.window.HTMLTextAreaElement.prototype
      : el.tagName === 'SELECT'
        ? dom.window.HTMLSelectElement.prototype
        : dom.window.HTMLInputElement.prototype;
    const setter = Object.getOwnPropertyDescriptor(proto, 'value').set;
    await act(async () => {
      setter.call(el, value);
      el._valueTracker?.setValue(prev);
      el.dispatchEvent(new dom.window.Event('input', { bubbles: true }));
      el.dispatchEvent(new dom.window.Event('change', { bubbles: true }));
    });
  };

  const flush = async () => {
    await act(async () => {
      await new Promise((r) => setImmediate(r));
    });
  };

  return {
    dom,
    doc: dom.window.document,
    act,
    h,
    root,
    slots,
    tFn,
    setControlValue,
    flush,
    componentFor(name, idOrKey) {
      return slots.registrations.find((e) => e.options.name === name && (idOrKey == null || (e.options.id ?? e.options.key) === idOrKey)).component;
    },
  };
}

gatedTest('RemoteFileBody preserves user draft on 409 conflict and downloads into mirror', async (t) => {
  const requests = [];
  const env = mountDshRemoteDom(t, async (url, opts = {}) => {
    const body = opts.body ? JSON.parse(opts.body) : null;
    requests.push({ url, method: opts.method || 'GET', body });
    if (url === '/api/dsh-remote/read') {
      return { status: 200, json: async () => ({ ok: true, binary: false, content: 'initial text', mtime: 500 }) };
    }
    if (url === '/api/dsh-remote/write') {
      return { status: 409, json: async () => ({ ok: false, error: '远端文件已变化（mtime 501 ≠ 500）' }) };
    }
    if (url === '/api/dsh-remote/fs') {
      return { status: 200, json: async () => ({ ok: true, local: '/tmp/mirror/app.js' }) };
    }
    throw new Error('Unexpected fetch: ' + url);
  });

  const RemoteFileBody = env.componentFor('sidebar.right.pane.tab', 'dsh-remote/file');
  const address = 'dsh-resource://dsh-remote/' + encodeURIComponent('sess-file') + '/' + encodeURIComponent('/srv/app/app.js');
  await env.act(async () => {
    env.root.render(env.h(RemoteFileBody, {
      useTabInfo: () => ({ tab: { navigation: { address } } }),
      t: env.tFn,
    }));
  });
  await env.flush();

  assert.match(env.doc.body.textContent, /initial text/);

  // Download file into mirror
  const downloadBtn = [...env.doc.querySelectorAll('button')].find((b) => b.textContent === '下载到镜像');
  assert.ok(downloadBtn);
  await env.act(async () => { downloadBtn.click(); });
  await env.flush();
  const dlReq = requests.find((r) => r.url === '/api/dsh-remote/fs');
  assert.deepEqual(dlReq.body, { op: 'download', path: '/srv/app/app.js', sessionId: 'sess-file' });
  assert.match(env.doc.querySelector('[role="status"]').textContent, /\/tmp\/mirror\/app\.js/);

  // Enter edit mode, modify draft, save → 409 conflict preserves draft and stays in edit mode
  const editBtn = [...env.doc.querySelectorAll('button')].find((b) => b.textContent === '编辑');
  await env.act(async () => { editBtn.click(); });
  const textarea = env.doc.querySelector('textarea.dshr-editorText');
  assert.ok(textarea);
  assert.equal(textarea.value, 'initial text');

  await env.setControlValue(textarea, 'my unsaved draft');
  const saveBtn = [...env.doc.querySelectorAll('button')].find((b) => b.textContent === '保存到远程');
  assert.equal(saveBtn.disabled, false);
  await env.act(async () => { saveBtn.click(); });
  await env.flush();

  const writeReq = requests.find((r) => r.url === '/api/dsh-remote/write');
  assert.deepEqual(writeReq.body, {
    path: '/srv/app/app.js',
    content: 'my unsaved draft',
    expectedMtime: 500,
    sessionId: 'sess-file',
  });
  assert.match(env.doc.querySelector('[role="alert"]').textContent, /远端文件已被修改/);
  const textareaAfter = env.doc.querySelector('textarea.dshr-editorText');
  assert.ok(textareaAfter, '409 conflict must keep editor open');
  assert.equal(textareaAfter.value, 'my unsaved draft', '409 conflict must preserve user draft');
});

gatedTest('RemoteExplorerBody renders local empty state, expands dirs, and submits rename, mkdir, and delete menu actions', async (t) => {
  let resolvePayload = { remotePath: '', mirrorDir: '' };
  const fsCalls = [];
  const lsCalls = [];
  const env = mountDshRemoteDom(t, async (url, opts = {}) => {
    const body = opts.body ? JSON.parse(opts.body) : null;
    if (url.startsWith('/api/dsh-remote/resolve-mirror')) {
      return { status: 200, json: async () => resolvePayload };
    }
    if (url.startsWith('/api/dsh-remote/ls')) {
      lsCalls.push(url);
      if (url.includes(encodeURIComponent('/srv/app/src'))) {
        return {
          status: 200,
          json: async () => ({
            path: '/srv/app/src',
            items: [{ type: 'file', name: 'index.js', path: '/srv/app/src/index.js' }],
          }),
        };
      }
      return {
        status: 200,
        json: async () => ({
          path: '/srv/app',
          items: [
            { type: 'dir', name: 'src', path: '/srv/app/src' },
            { type: 'file', name: 'README.md', path: '/srv/app/README.md' },
          ],
        }),
      };
    }
    if (url === '/api/dsh-remote/fs') {
      fsCalls.push(body);
      return { status: 200, json: async () => ({ ok: true }) };
    }
    throw new Error('Unexpected fetch: ' + url);
  });

  const RemoteExplorerBody = env.componentFor('sidebar.right.pane.tab', 'dsh-remote/explorer');
  const opened = [];
  const makeProps = (cwd) => ({
    sessionId: 'sess-exp',
    useTabInfo: () => ({ tab: { visible: true, actions: { openResource: (addr) => opened.push(addr) } } }),
    useSessions: (sel) => sel({ byId: { 'sess-exp': { cwd } } }),
    t: env.tFn,
  });

  // 1. Local session shows explicit empty state without calling /ls
  await env.act(async () => { env.root.render(env.h(RemoteExplorerBody, makeProps('/local/project'))); });
  await env.flush();
  assert.match(env.doc.body.textContent, /非远程工作区会话/);
  assert.equal(lsCalls.length, 0);

  // 2. Remote mirror resolves, loads root, expands subdirectory, and opens file
  resolvePayload = { remotePath: '/srv/app', mirrorDir: '/mirrors/app' };
  await env.act(async () => { env.root.render(env.h(RemoteExplorerBody, makeProps('/mirrors/app'))); });
  await env.flush();
  assert.match(env.doc.body.textContent, /README\.md/);

  const srcRow = [...env.doc.querySelectorAll('button.dshr-treeRow')].find((b) => b.textContent.includes('src'));
  assert.ok(srcRow);
  await env.act(async () => { srcRow.click(); });
  await env.flush();
  assert.match(env.doc.body.textContent, /index\.js/);

  // 3. Context menu rename submits /dsh-remote/fs rename
  const readmeRow = [...env.doc.querySelectorAll('button.dshr-treeRow')].find((b) => b.textContent.includes('README.md'));
  await env.act(async () => {
    readmeRow.dispatchEvent(new env.dom.window.MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: 10, clientY: 20 }));
  });
  const renameMenuItem = env.doc.querySelector('[data-menu-item="rename"]');
  assert.ok(renameMenuItem);
  await env.act(async () => { renameMenuItem.click(); });
  const nameInput = env.doc.querySelector('[role="dialog"] input');
  assert.ok(nameInput);
  await env.setControlValue(nameInput, 'DOCS.md');
  const saveRename = [...env.doc.querySelectorAll('[role="dialog"] button')].find((b) => b.textContent === '保存');
  await env.act(async () => { saveRename.click(); });
  await env.flush();
  assert.deepEqual(fsCalls[0], { op: 'rename', path: '/srv/app/README.md', dest: '/srv/app/DOCS.md', sessionId: 'sess-exp' });

  // 4. Context menu mkdir on src dir submits /dsh-remote/fs mkdir
  await env.act(async () => {
    srcRow.dispatchEvent(new env.dom.window.MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: 10, clientY: 20 }));
  });
  await env.act(async () => { env.doc.querySelector('[data-menu-item="mkdir"]').click(); });
  const mkdirInput = env.doc.querySelector('[role="dialog"] input');
  await env.setControlValue(mkdirInput, 'utils');
  const saveMkdir = [...env.doc.querySelectorAll('[role="dialog"] button')].find((b) => b.textContent === '保存');
  await env.act(async () => { saveMkdir.click(); });
  await env.flush();
  assert.deepEqual(fsCalls[1], { op: 'mkdir', path: '/srv/app/src/utils', sessionId: 'sess-exp' });

  // 5. Context menu delete closes menu without issuing an unconfirmed remove
  await env.act(async () => {
    readmeRow.dispatchEvent(new env.dom.window.MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: 10, clientY: 20 }));
  });
  const delMenuItem = env.doc.querySelector('[data-menu-item="delete"]');
  assert.ok(delMenuItem);
  await env.act(async () => { delMenuItem.click(); });
  assert.equal(env.doc.querySelector('[role="menu"]'), null);
  assert.equal(fsCalls.length, 2, 'delete menu item must not silently remove without confirmation');
});

gatedTest('RemoteFlowPane switches machines, navigates directories, and picks a workspace mirror', async (t) => {
  const requests = [];
  let activeMachine = 'm1';
  const env = mountDshRemoteDom(t, async (url, opts = {}) => {
    const body = opts.body ? JSON.parse(opts.body) : null;
    requests.push({ url, method: opts.method || 'GET', body });
    if (url === '/api/dsh-remote/machines') {
      return {
        status: 200,
        json: async () => ({
          currentId: 'm1',
          machines: [
            { id: 'm1', name: 'Alpha', host: 'alpha.example', port: 22, username: 'dev' },
            { id: 'm2', name: 'Beta', host: 'beta.example', port: 2222, username: 'ops' },
          ],
        }),
      };
    }
    if (url === '/api/dsh-remote/current') {
      activeMachine = body.id;
      return { status: 200, json: async () => ({ ok: true }) };
    }
    if (url === '/api/dsh-remote/home') {
      return { status: 200, json: async () => ({ home: '/home/ops' }) };
    }
    if (url.startsWith('/api/dsh-remote/ls')) {
      const reqPath = decodeURIComponent(new URL('http://localhost' + url).searchParams.get('path') || '');
      if (reqPath === '/srv/app') {
        return {
          status: 200,
          json: async () => ({
            path: '/srv/app',
            platform: 'posix',
            items: [{ type: 'dir', name: 'packages', path: '/srv/app/packages' }],
          }),
        };
      }
      if (reqPath === '/home/ops') {
        return { status: 200, json: async () => ({ path: '/home/ops', platform: 'posix', items: [] }) };
      }
      return {
        status: 200,
        json: async () => ({
          path: activeMachine === 'm2' ? '/opt' : '/srv',
          platform: 'posix',
          items: activeMachine === 'm2'
            ? [{ type: 'dir', name: 'app', path: '/srv/app' }]
            : [{ type: 'dir', name: 'app', path: '/srv/app' }],
        }),
      };
    }
    if (url === '/api/dsh-remote/mirror') {
      return { status: 200, json: async () => ({ ok: true, localMirror: '/mirrors/beta/app' }) };
    }
    throw new Error('Unexpected fetch: ' + url);
  });

  const RemoteFlowPane = env.componentFor('conversation.hero.workspace.directoryFlow.remote');
  const picked = [];
  await env.act(async () => {
    env.root.render(env.h(RemoteFlowPane, {
      open: true,
      active: true,
      busy: false,
      onPicked: (mirror) => picked.push(mirror),
      onCancel: () => {},
      t: env.tFn,
    }));
  });
  await env.flush();

  // Switch machine from m1 to m2
  const select = env.doc.querySelector('select[aria-label="远程主机"]');
  assert.ok(select);
  assert.equal(select.value, 'm1');
  await env.setControlValue(select, 'm2');
  await env.flush();
  assert.ok(requests.some((r) => r.url === '/api/dsh-remote/current' && r.body.id === 'm2'));

  // Enter subdirectory /srv/app
  const dirBtn = [...env.doc.querySelectorAll('button.dshr-listItem')].find((b) => b.textContent.includes('app'));
  assert.ok(dirBtn);
  await env.act(async () => { dirBtn.click(); });
  await env.flush();
  assert.match(env.doc.body.textContent, /packages/);

  // Navigate to home and back to /srv/app via pick
  const homeBtn = env.doc.querySelector('button[aria-label="用户主目录"]');
  await env.act(async () => { homeBtn.click(); });
  await env.flush();
  assert.ok(requests.some((r) => r.url === '/api/dsh-remote/home'));

  // Pick workspace
  const chooseBtn = [...env.doc.querySelectorAll('button')].find((b) => b.textContent === '打开');
  assert.ok(chooseBtn);
  assert.equal(chooseBtn.disabled, false);
  await env.act(async () => { chooseBtn.click(); });
  await env.flush();
  assert.deepEqual(picked, ['/mirrors/beta/app']);
  assert.ok(requests.some((r) => r.url === '/api/dsh-remote/mirror' && r.body.path === '/home/ops'));
});

gatedTest('MachineForm validates ports, submits encryptPassword flag, and shows test-connect feedback', async (t) => {
  const requests = [];
  let testConnectResponse = { ok: true, latencyMs: 18, platform: 'linux' };
  const env = mountDshRemoteDom(t, async (url, opts = {}) => {
    const body = opts.body ? JSON.parse(opts.body) : null;
    requests.push({ url, method: opts.method || 'GET', body });
    if (url === '/api/dsh-remote/machines' && (opts.method || 'GET') === 'GET') {
      return { status: 200, json: async () => ({ machines: [], currentId: null }) };
    }
    if (url === '/api/dsh-remote/status') return { status: 200, json: async () => ({ connected: false }) };
    if (url === '/api/dsh-remote/forwards') return { status: 200, json: async () => ({ forwards: [] }) };
    if (url === '/api/dsh-remote/ssh-config') return { status: 200, json: async () => ({ entries: [] }) };
    if (url === '/api/dsh-remote/test-connect') return { status: 200, json: async () => testConnectResponse };
    if (url === '/api/dsh-remote/machines' && opts.method === 'POST') {
      return { status: 200, json: async () => ({ ok: true, machine: { id: 'm-new' } }) };
    }
    throw new Error('Unexpected fetch: ' + url);
  });

  const SettingsSection = env.componentFor('settings.section', 'remote-workspace');
  await env.act(async () => { env.root.render(env.h(SettingsSection, { t: env.tFn })); });
  await env.flush();

  // Open Add Machine modal
  const addBtn = [...env.doc.querySelectorAll('button')].find((b) => b.textContent.includes('添加主机'));
  await env.act(async () => { addBtn.click(); });

  const inputByLabel = (labelText) => {
    const label = [...env.doc.querySelectorAll('[role="dialog"] label')].find((l) => l.textContent === labelText);
    assert.ok(label, `missing label ${labelText}`);
    return env.doc.getElementById(label.getAttribute('for'));
  };

  await env.setControlValue(inputByLabel('主机'), 'prod.example');
  await env.setControlValue(inputByLabel('端口'), '70000');

  // Invalid port blocks save and shows error notice
  const saveBtn = [...env.doc.querySelectorAll('[role="dialog"] button')].find((b) => b.textContent === '保存');
  await env.act(async () => { saveBtn.click(); });
  assert.match(env.doc.querySelector('[role="alert"]').textContent, /1–65535/);
  assert.equal(requests.some((r) => r.url === '/api/dsh-remote/machines' && r.method === 'POST'), false);

  // Fix port, test-connect success then failure
  await env.setControlValue(inputByLabel('端口'), '2222');
  const testBtn = [...env.doc.querySelectorAll('[role="dialog"] button')].find((b) => b.textContent === '测试连接');
  await env.act(async () => { testBtn.click(); });
  await env.flush();
  assert.match(env.doc.querySelector('[role="status"]').textContent, /18 ms.*linux/);

  testConnectResponse = { ok: false, error: 'auth failed' };
  await env.act(async () => { testBtn.click(); });
  await env.flush();
  assert.match(env.doc.querySelector('[role="alert"]').textContent, /连接失败，请检查主机地址、端口和认证信息后重试/);

  // Toggle encryptPassword switch and submit save payload
  const encryptSwitch = env.doc.querySelector('[role="dialog"] input[type="checkbox"][aria-label="存入系统密钥链"]');
  assert.ok(encryptSwitch);
  assert.equal(encryptSwitch.checked, false);
  await env.act(async () => { encryptSwitch.click(); });
  assert.equal(encryptSwitch.checked, true);

  await env.setControlValue(inputByLabel('密码'), 'my-ssh-pw');
  await env.act(async () => { saveBtn.click(); });
  await env.flush();

  const saveReq = requests.find((r) => r.url === '/api/dsh-remote/machines' && r.method === 'POST');
  assert.ok(saveReq);
  assert.equal(saveReq.body.action, 'add');
  assert.equal(saveReq.body.host, 'prod.example');
  assert.equal(saveReq.body.port, 2222);
  assert.equal(saveReq.body.password, 'my-ssh-pw');
  assert.equal(saveReq.body.encryptPassword, true);
});

