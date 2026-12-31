import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { launcherMenuCopy } from '../src/client/launcher-menu-copy.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PLUGIN_ROOT = path.resolve(__dirname, '..');
const REPO_ROOT = path.resolve(PLUGIN_ROOT, '..', '..');
const require = createRequire(path.join(REPO_ROOT, 'package.json'));
const esbuild = require('esbuild');

let cachedBundleText = null;
async function getTestBundleText() {
  if (!cachedBundleText) {
    const built = await esbuild.build({
      absWorkingDir: REPO_ROOT,
      entryPoints: [path.join(PLUGIN_ROOT, 'src', 'client', 'index.jsx')],
      bundle: true,
      format: 'cjs',
      platform: 'browser',
      target: ['chrome120', 'es2022'],
      jsx: 'automatic',
      external: ['react', 'react/jsx-runtime'],
      alias: { '@deepseek-ai/dsh-client-ui-primitives': path.resolve(REPO_ROOT, 'src/main/test-fixtures/cloud-host-primitives.mjs') },
      plugins: [{
        name: 'ignore-css',
        setup(b) {
          b.onLoad({ filter: /\.css$/ }, () => ({ contents: 'export default "";', loader: 'js' }));
        },
      }],
      write: false,
    });
    cachedBundleText = built.outputFiles[0].text;
  }
  return cachedBundleText;
}

function createMiniReact() {
  const Fragment = Symbol('Fragment');
  let activeState = null;

  function createElement(type, props, ...children) {
    const flatChildren = children.flat(Infinity).filter((c) => c !== null && c !== undefined && c !== false && c !== true);
    return {
      type,
      props: {
        ...(props || {}),
        ...(flatChildren.length === 1 ? { children: flatChildren[0] } : flatChildren.length > 1 ? { children: flatChildren } : {}),
      },
    };
  }

  const React = {
    Fragment,
    createElement,
    useRef(init) {
      const idx = activeState.cursor++;
      if (!(idx in activeState.hooks)) activeState.hooks[idx] = { current: init };
      return activeState.hooks[idx];
    },
    useState(init) {
      const idx = activeState.cursor++;
      if (!(idx in activeState.hooks)) {
        activeState.hooks[idx] = { value: typeof init === 'function' ? init() : init };
      }
      const slot = activeState.hooks[idx];
      const setVal = (next) => {
        slot.value = typeof next === 'function' ? next(slot.value) : next;
      };
      return [slot.value, setVal];
    },
    useCallback(fn) { return fn; },
    useMemo(factory) { return factory(); },
    useEffect() {},
    useLayoutEffect() {},
    useSyncExternalStore(subscribe, getSnap) {
      subscribe(() => {});
      return getSnap();
    },
  };

  function renderTree(node, hookBuckets = new Map(), pathKey = '0') {
    if (node === null || node === undefined || typeof node === 'boolean') return null;
    if (typeof node === 'string' || typeof node === 'number') return String(node);
    if (Array.isArray(node)) {
      return node.map((item, idx) => renderTree(item, hookBuckets, `${pathKey}.${idx}`)).filter((x) => x !== null);
    }
    if (typeof node.type === 'function') {
      const prev = activeState;
      const bucketKey = `${pathKey}:${node.type.name || 'fn'}`;
      let state = hookBuckets.get(bucketKey);
      if (!state) {
        state = { cursor: 0, hooks: [] };
        hookBuckets.set(bucketKey, state);
      } else {
        state.cursor = 0;
      }
      activeState = state;
      try {
        return renderTree(node.type(node.props || {}), hookBuckets, `${pathKey}.c`);
      } finally {
        activeState = prev;
      }
    }
    if (node.type === Fragment) {
      return renderTree(node.props?.children ?? null, hookBuckets, `${pathKey}.f`);
    }
    const { children, ...rest } = node.props || {};
    const childList = children === undefined
      ? []
      : (Array.isArray(children)
        ? children.map((c, idx) => renderTree(c, hookBuckets, `${pathKey}.${idx}`)).flat()
        : [renderTree(children, hookBuckets, `${pathKey}.0`)].flat()
      ).filter((x) => x !== null);
    return { tag: node.type, props: rest, children: childList };
  }

  function mount(Component, initialProps = {}) {
    const hookBuckets = new Map();
    const instance = {
      tree: null,
      rerender(nextProps = initialProps) {
        instance.tree = renderTree(createElement(Component, nextProps), hookBuckets);
        return instance.tree;
      },
    };
    return instance;
  }

  function collectText(tree) {
    if (tree === null || tree === undefined) return '';
    if (typeof tree === 'string') return tree;
    if (Array.isArray(tree)) return tree.map(collectText).join('');
    return (tree.children || []).map(collectText).join('');
  }

  function findAll(tree, predicate, out = []) {
    if (!tree || typeof tree === 'string') return out;
    if (Array.isArray(tree)) {
      for (const item of tree) findAll(item, predicate, out);
      return out;
    }
    if (predicate(tree)) out.push(tree);
    for (const child of tree.children || []) findAll(child, predicate, out);
    return out;
  }

  const jsxRuntime = { Fragment, jsx: (type, props) => ({ type, props: props || {} }), jsxs: (type, props) => ({ type, props: props || {} }) };
  return { React, jsxRuntime, mount, collectText, findAll };
}

const tick = () => new Promise(resolve => setImmediate(resolve));

async function makeHarness({ language = 'zh-CN', preference = 'dark', colorScheme = 'dark', withTheme = true, snapshotExtra = {} } = {}) {
  const code = await getTestBundleText();
  const mini = createMiniReact();
  let snapshot = {
    signedIn: true, loaded: true, available: true, primaryConnectionId: 'a',
    connections: [{ kind: 'primary-cloud', connectionId: 'a', displayName: 'Ayase', generationId: 1, authState: 'authenticated', linkState: 'online' }],
    targets: [], devices: [
      { deviceId: 'me', name: 'Windows 工作站', current: true, online: true },
      { deviceId: 'mac', name: 'Mac mini', current: false, online: true },
      { deviceId: 'ipad', name: 'Studio Display', current: false, online: false },
    ],
    cloudShare: { enabled: true, online: true },
    ...snapshotExtra,
  };
  const authCalls = [];
  const opened = [];
  let authReply = { ok: true };
  let pushSnapshot = null;
  const bridge = {
    getState: async () => snapshot,
    onStateChanged(fn) { pushSnapshot = fn; return () => {}; },
    authAction: async (input) => {
      authCalls.push(JSON.parse(JSON.stringify(input)));
      if (input.action === 'setCloudShare') {
        snapshot = { ...snapshot, cloudShare: { enabled: input.enabled, online: input.enabled } };
      }
      if (input.action === 'logout' && authReply?.serverLoggedOut === false) {
        snapshot = { ...snapshot, signedIn: false, primaryConnectionId: null, connections: [] };
      }
      return authReply;
    },
  };
  const sandbox = {
    console, setTimeout, clearTimeout, setInterval, clearInterval, queueMicrotask,
    URL, URLSearchParams, AbortController, Response, Headers,
    fetch: async () => new Response(JSON.stringify({ ok: true }), { status: 200 }),
    window: { innerWidth: 1280, innerHeight: 800, shell: { cloudV2: bridge } },
  };
  sandbox.globalThis = sandbox;
  const mod = { exports: {} };
  vm.runInNewContext(`(function(require, module, exports) { ${code} })`, sandbox)((id) => {
    if (id === 'react') return mini.React;
    if (id === 'react/jsx-runtime') return mini.jsxRuntime;
    throw new Error(`Unexpected external require: ${id}`);
  }, mod, mod.exports);
  const m = mod.exports;

  let locale = language;
  let themeState = { preference, active: { colorScheme } };
  const themeListeners = new Set();
  const subscribedEvents = [];
  const theme = {
    getTheme: () => themeState,
    setTheme(id) {
      themeState = { preference: id, active: { colorScheme: id === 'system' ? themeState.active.colorScheme : id } };
      for (const fn of themeListeners) fn(themeState);
    },
  };
  const slotsMap = new Map();
  const slotSpecs = [];
  const renderSlotCalls = [];
  m.apply({
    connection: { state: { subscribe: () => () => {}, getSnapshot: () => 'connected' }, reconnect: async () => {} },
    locale: { subscribe: () => () => {}, getSnapshot: () => ({ active: locale }) },
    slots: {
      inject: (_, fn) => fn(),
      register(spec, component) { slotSpecs.push(spec); slotsMap.set(spec.name, component); return () => {}; },
      subscribe: () => () => {}, getVersion: () => 1,
      entriesOfSlot: (key) => key === 'settings.launcher.action' ? [{ options: { id: 'remote', label: (lang) => lang.startsWith('zh') ? '远程连接' : 'Remote' } }] : [],
    },
    on(event, fn) {
      subscribedEvents.push(event);
      if (event === 'theme/change') { themeListeners.add(fn); return () => themeListeners.delete(fn); }
      return () => {};
    },
    effect(fn) { return fn(); },
    get(key) {
      if (key === 'theme') return withTheme ? theme : undefined;
      if (key === 'accountUi') return { getSnapshot: () => null };
      return undefined;
    },
    sessions: {}, workspaces: {}, uiWorkspace: {}, modelDirectories: {},
  });
  await tick();
  if (pushSnapshot) pushSnapshot(snapshot);

  const props = {
    settingsOpen: false,
    openSettings: id => opened.push(id),
    renderSlot: (key, owner, opts) => {
      renderSlotCalls.push({ key, owner, opts });
      if (key === 'theme.eclipse-toggle') {
        return { type: 'button', props: { type: 'button', role: 'switch', 'aria-label': '明暗切换', 'data-eclipse-slot-switch': 'true' }, children: [] };
      }
      return null;
    },
  };
  const mounted = mini.mount(slotsMap.get('settings.launcher'), props);
  const tree = () => mounted.rerender(props);
  const menuProps = () => mini.findAll(tree(), n => n.tag === 'host-menu')[0].props;
  const findItem = id => mini.findAll(tree(), n => n.props?.['data-launcher-item'] === id)[0];
  const findAction = id => mini.findAll(tree(), n => n.props?.['data-launcher-action'] === id)[0];
  const clickItem = (id) => { findItem(id).props.onClick(); return tree(); };
  const openMenu = () => { if (!menuProps().open) menuProps().anchor.props.onClick(); return tree(); };

  return {
    mini, tree, menuProps, findItem, findAction, clickItem, openMenu, authCalls, opened, subscribedEvents, theme, themeListeners,
    renderSlotCalls, slotSpecs,
    setAuthReply: (next) => { authReply = next; },
    setLocale: (next) => { locale = next; tree(); },
    setThemeState: (next) => { themeState = next; for (const fn of themeListeners) fn(themeState); tree(); },
    setStoreState: (patch) => {
      snapshot = { ...snapshot, ...patch };
      if (pushSnapshot) pushSnapshot(snapshot);
      tree();
    },
  };
}

test('account menu renders 224px card, header without hairline, chevronless devices row, and inline appearance slot row', async () => {
  const cssText = fs.readFileSync(path.join(PLUGIN_ROOT, 'src/client/components/account-launcher.css'), 'utf8');
  const cardRule = cssText.match(/\.dshc-am-card\.dshc-am-card\s*\{([^}]*)\}/)?.[1] || '';
  assert.match(cardRule, /width:\s*224px/);
  assert.match(cardRule, /min-width:\s*min\(224px,\s*calc\(100vw - 24px\)\)/);
  assert.doesNotMatch(cardRule, /max-height:\s*none|overflow:\s*visible/);
  assert.doesNotMatch(cssText, /\.dshc-am-card[^{}]*>\s*div\s*\{[^}]*max-height:\s*none/);
  assert.match(cssText, /\.dshc-am-item\.dshc-am-eclipse-row\s*\{[^}]*padding:\s*6px 8px/);
  const viewportClipRule = cssText.match(/\.dshc-am-card\s*>\s*div\[role='presentation'\]:has\(>\s*\.dshc-am-body\)\s*\{([^}]*)\}/)?.[1] || '';
  assert.match(viewportClipRule, /overflow-x:\s*clip\s*!important/);
  assert.doesNotMatch(viewportClipRule, /overflow-x:\s*hidden|max-height:/);
  assert.match(cssText, /\.dshc-am-item\.dshc-am-eclipse-row\s*\{[^}]*overflow-x:\s*clip/);
  assert.match(cssText, /\.dshc-am-item\.dshc-am-eclipse-row\s*\{[^}]*overflow-y:\s*clip/);
  assert.doesNotMatch(viewportClipRule, /overflow(?:-y)?:/);
  assert.doesNotMatch(cssText, /[A-Za-z0-9]+_viewport/);
  assert.doesNotMatch(cssText, /dshc-am-cube|dshc-am-theme-cubes|dshc-theme-switch/);

  const h = await makeHarness({ language: 'zh-CN' });
  h.openMenu();
  assert.equal(h.menuProps().open, true);
  const orderedIds = h.mini.findAll(h.tree(), n => n.props?.['data-launcher-item'] !== undefined)
    .map(n => n.props['data-launcher-item']);
  assert.deepEqual(orderedIds, ['settings', 'action:remote', 'account-open', 'devices', 'appearance-eclipse-row', 'sign-out']);

  // Header has no trailing hairline separator before 设置.
  const body = h.mini.findAll(h.tree(), n => n.props?.className === 'dshc-am-body')[0];
  const headerIdx = body.children.findIndex(n => n.props?.['data-launcher-header'] === 'identity');
  assert.ok(headerIdx >= 0);
  assert.equal(body.children[headerIdx + 1]?.props?.['data-launcher-item'], 'settings');
  assert.notEqual(body.children[headerIdx + 1]?.props?.role, 'separator');

  // Devices row has no chevron > icon but keeps drill-in semantics.
  const devices = h.findItem('devices');
  assert.equal(devices.props['aria-haspopup'], 'menu');
  assert.equal(h.mini.findAll(devices, n => n.props?.className === 'dshc-am-chevron').length, 0);

  // Appearance row is a non-button group with icon, label, and shared eclipse slot switch.
  const row = h.findItem('appearance-eclipse-row');
  assert.equal(row.tag, 'div');
  assert.equal(row.props.role, 'group');
  assert.equal(row.props['aria-label'], '外观');
  assert.ok(h.mini.findAll(row, n => n.props?.className === 'dshc-am-icon').length >= 1);
  assert.equal(h.mini.findAll(row, n => n.props?.role === 'switch').length, 1, 'only the planet switch role is rendered inside row');
  assert.equal(h.mini.findAll(h.tree(), n => n.props?.['data-theme-cube'] !== undefined).length, 0);
  assert.equal(h.mini.findAll(h.tree(), n => n.props?.role === 'tablist' || n.props?.role === 'radio').length, 0);

  // Slot declaration authorizes theme.eclipse-toggle on settings.launcher entry.
  const launcherSpec = h.slotSpecs.find(spec => spec.name === 'settings.launcher');
  assert.ok(launcherSpec.children['theme.eclipse-toggle']);
  assert.equal(launcherSpec.children['theme.eclipse-toggle'].kind, 'single');
  assert.equal(launcherSpec.children['theme.eclipse-toggle'].scope, 'root');
  const call = h.renderSlotCalls.find(c => c.key === 'theme.eclipse-toggle');
  assert.ok(call);
  assert.equal(call.opts?.fallback, null);

  // Clicking row container stops propagation so menu never dismisses.
  let stopped = false;
  row.props.onClick({ stopPropagation() { stopped = true; } });
  assert.equal(stopped, true);

  const text = h.mini.collectText(h.tree());
  for (const label of ['Ayase', '云端已连接', '设置', '远程连接', '账号设置', '设备与共享', '外观', '退出登录']) {
    assert.ok(text.includes(label), `missing zh label ${label}`);
  }
  assert.ok(!text.includes('跟随系统'), 'menu must not show system option');
  assert.doesNotMatch(text, /云端共享已开启|其他在线设备|Cloud sharing on|Cloud sharing enabled|Other devices online/);

  h.setLocale('en-US');
  assert.equal(h.findItem('appearance-eclipse-row').props['aria-label'], 'Appearance');
  const enText = h.mini.collectText(h.tree());
  assert.ok(enText.includes('Appearance'));
  assert.ok(!enText.includes('System'), 'en menu must not show System option');
});

test('signed-out launcher starts primary OAuth directly from its first row and guards repeated activation', async () => {
  const h = await makeHarness({ snapshotExtra: { signedIn: false, connections: [] } });
  h.openMenu();
  const body = h.mini.findAll(h.tree(), n => n.props?.className === 'dshc-am-body')[0];
  const login = body.children[0];
  assert.equal(login.tag, 'button');
  assert.equal(login.props.role, 'menuitem');
  assert.equal(login.props['data-launcher-item'], 'sign-in');
  assert.equal(h.mini.collectText(login), '登录 Wisle 账号');
  assert.equal(h.mini.findAll(body, n => n.props?.['data-launcher-header'] === 'identity').length, 0);
  assert.equal(h.findItem('sign-out'), undefined);
  const pending = Promise.withResolvers();
  h.setAuthReply(pending.promise);
  login.props.onClick();
  login.props.onClick();
  assert.equal(h.findItem('sign-in').props.disabled, true);
  assert.deepEqual(h.authCalls, [{ action: 'startOAuth', kind: 'primary-cloud' }]);
  pending.resolve({ ok: true });
  await tick();
  assert.deepEqual(h.opened, []);
  assert.equal(h.menuProps().open, false);
});

test('launcher sign-in respects pending flows, account recovery and stale clicks', async () => {
  const h = await makeHarness({ language: 'en-US', snapshotExtra: { signedIn: false, connections: [] } });
  h.openMenu();
  const login = h.findItem('sign-in');
  assert.equal(h.mini.collectText(login), 'Sign in to Wisle');
  for (const kind of ['primary-cloud', 'other-cloud']) {
    h.setStoreState({ pendingOAuth: { kind, flowId: 'pending' } });
    assert.equal(h.findItem('sign-in').props.disabled, true);
    login.props.onClick();
  }
  const primary = { kind: 'primary-cloud', connectionId: 'a' };
  h.setStoreState({ pendingOAuth: null, connections: [{ ...primary, authState: 'restoring' }] });
  assert.equal(h.findItem('sign-in').props.disabled, true);
  login.props.onClick();
  h.setStoreState({ connections: [{ ...primary, authState: 'auth_expired' }] });
  assert.equal(h.findItem('sign-in'), undefined);
  assert.equal(h.mini.collectText(h.findItem('connection-action')), 'Sign in again');
  login.props.onClick();
  h.setStoreState({ signedIn: true, connections: [{ ...primary, authState: 'authenticated' }] });
  login.props.onClick();
  assert.deepEqual(h.authCalls, []);
});

test('an unsuccessful browser launch leaves a localized, retryable sign-in row', async () => {
  const h = await makeHarness({ snapshotExtra: { signedIn: false, connections: [] } });
  h.openMenu();
  h.setAuthReply({ ok: false, message: 'RAW_ERR_CODE' });
  h.clickItem('sign-in');
  await tick();
  assert.equal(h.menuProps().open, true);
  assert.equal(h.findItem('sign-in').props.disabled, false);
  const alert = h.mini.findAll(h.tree(), n => n.props?.role === 'alert')[0];
  assert.equal(h.mini.collectText(alert), '登录失败，请重试');
  h.setAuthReply({ ok: true });
  h.clickItem('sign-in');
  await tick();
  assert.equal(h.authCalls.length, 2);
  assert.equal(h.menuProps().open, false);
});

test('account recovery uses the action glyph instead of the Settings gear', async () => {
  const h = await makeHarness({ snapshotExtra: { signedIn: false, connections: [] } });
  h.openMenu();
  const glyph = id => h.mini.findAll(h.findItem(id), n => n.tag === 'svg')[0];
  const signIn = glyph('sign-in');
  const primary = { kind: 'primary-cloud', connectionId: 'a', generationId: 1 };
  h.setStoreState({ connections: [{ ...primary, authState: 'auth_expired' }] });
  assert.deepEqual(glyph('connection-action'), signIn);
  assert.notDeepEqual(glyph('settings'), signIn);
  h.setStoreState({ connections: [{ ...primary, authState: 'authenticated', linkState: 'offline' }] });
  assert.equal(glyph('connection-action').props['data-icon'], 'dsw-icon-refresh-outline-regular');
  h.setStoreState({ connections: [{ ...primary, disabledReason: 'ACCOUNT_MISMATCH' }] });
  assert.deepEqual(glyph('connection-action'), glyph('account-open'));
});

test('devices use the account desktop and laptop glyphs in their own scroll region', async () => {
  const h = await makeHarness({ snapshotExtra: { devices: [
    { deviceId: 'desk', name: 'Office', platform: 'desktop', current: true, online: true },
    { deviceId: 'mac', name: 'Mac mini', online: false },
    { deviceId: 'book', name: 'Laptop', online: true },
  ] } });
  h.openMenu();
  h.clickItem('devices');
  const [list] = h.mini.findAll(h.tree(), n => n.props?.className === 'dshc-am-device-list');
  const icons = h.mini.findAll(list, n => n.tag === 'svg');
  assert.equal(icons.length, 3);
  assert.deepEqual(icons[0], icons[1]);
  assert.notDeepEqual(icons[0], icons[2]);
  assert.deepEqual(icons.map(icon => icon.props.viewBox), ['0 0 24 24', '0 0 24 24', '0 0 24 24']);
  assert.equal(h.mini.findAll(list, n => n.tag === 'button').length, 0);
});

test('devices row without chevron still drills in and returns to appearance row cleanly', async () => {
  const h = await makeHarness({ language: 'zh-CN' });
  h.openMenu();
  assert.ok(h.findItem('appearance-eclipse-row'));
  h.clickItem('devices');
  assert.equal(h.menuProps().open, true);
  assert.ok(h.findItem('devices-back'));
  assert.equal(h.findItem('appearance-eclipse-row'), undefined);

  const body = h.mini.findAll(h.tree(), n => n.props?.className === 'dshc-am-body')[0];
  body.props.onKeyDown({ key: 'ArrowLeft', target: { closest: () => null }, preventDefault() {}, stopPropagation() {} });
  assert.equal(h.menuProps().open, true);
  assert.ok(h.findItem('devices'));
  assert.ok(h.findItem('appearance-eclipse-row'), 'appearance row restored when returning from devices');
});

test('devices & sharing drill-in keeps menu open, exposes cloud share switch and clean device states', async () => {
  const h = await makeHarness({ language: 'zh-CN' });
  h.openMenu();
  h.clickItem('devices');
  assert.equal(h.menuProps().open, true);
  assert.ok(h.findItem('devices-back'));
  assert.equal(h.findItem('devices'), undefined);

  const shareSwitch = h.findItem('cloud-share-switch');
  assert.equal(shareSwitch.props.role, 'switch');
  assert.equal(shareSwitch.props['aria-checked'], true);
  assert.equal(shareSwitch.props['aria-label'], '云端共享');
  shareSwitch.props.onClick();
  await tick();
  assert.deepEqual(h.authCalls, [{ action: 'setCloudShare', connectionId: 'a', enabled: false }]);

  const text = h.mini.collectText(h.tree());
  assert.ok(text.includes('本机'));
  assert.ok(text.includes('离线'));
  assert.equal(h.mini.findAll(h.tree(), n => n.props?.role === 'img' && n.props?.['aria-label'] === '在线').length, 1);
  assert.doesNotMatch(text, /云端共享已开启|其他在线设备|Cloud sharing on|Other devices online|共享中/);

  // ArrowLeft returns to main view without closing the menu (real-Escape path is verified in browser).
  const body = h.mini.findAll(h.tree(), n => n.props?.className === 'dshc-am-body')[0];
  body.props.onKeyDown({ key: 'ArrowLeft', target: { closest: () => null }, preventDefault() {}, stopPropagation() {} });
  assert.equal(h.menuProps().open, true);
  assert.ok(h.findItem('settings'));
  assert.equal(h.findItem('devices-back'), undefined);

  // English labels inside drill-in.
  h.setLocale('en-US');
  h.clickItem('devices');
  const enText = h.mini.collectText(h.tree());
  assert.ok(enText.includes('Cloud sharing'));
  assert.ok(enText.includes('This device'));
  assert.ok(enText.includes('Offline'));
  assert.equal(h.mini.findAll(h.tree(), n => n.props?.role === 'img' && n.props?.['aria-label'] === 'Online').length, 1);
});

test('sign out requires explicit confirmation, supports cancel, and runs logout action on confirm', async () => {
  const h = await makeHarness({ language: 'zh-CN' });
  h.openMenu();
  h.clickItem('sign-out');
  assert.deepEqual(h.authCalls, [], 'first click must never sign out immediately');
  assert.equal(h.menuProps().open, true);
  assert.ok(h.mini.collectText(h.tree()).includes('确认退出当前账号？'));

  h.findAction('sign-out-cancel').props.onClick();
  assert.equal(h.findAction('sign-out-cancel'), undefined);
  assert.deepEqual(h.authCalls, []);

  h.clickItem('sign-out');
  h.findAction('sign-out-confirm').props.onClick();
  await tick();
  assert.deepEqual(h.authCalls, [{ action: 'logout', connectionId: 'a' }]);
  assert.equal(h.menuProps().open, false, 'menu closes after confirmed sign out');

  // Failure keeps menu open with localized error copy.
  const fail = await makeHarness({ language: 'en-US' });
  fail.setAuthReply({ ok: false, message: 'RAW_ERR_CODE' });
  fail.openMenu();
  fail.clickItem('sign-out');
  assert.equal(fail.mini.collectText(fail.findAction('sign-out-confirm')), 'Confirm');
  fail.findAction('sign-out-confirm').props.onClick();
  await tick();
  assert.equal(fail.menuProps().open, true);
  assert.ok(fail.mini.collectText(fail.tree()).includes('Could not sign out. Try again'));
  assert.ok(!fail.mini.collectText(fail.tree()).includes('RAW_ERR_CODE'));

  // Local sign-out succeeded (connection now gone, showSignOut unmounts) but server revocation is unconfirmed.
  const partial = await makeHarness({ language: 'zh-CN' });
  partial.setAuthReply({ ok: true, serverLoggedOut: false });
  partial.openMenu();
  partial.clickItem('sign-out');
  partial.findAction('sign-out-confirm').props.onClick();
  await tick();
  assert.equal(partial.menuProps().open, true);
  assert.equal(partial.findItem('sign-out'), undefined, 'local session revoked so sign-out row unmounts');
  assert.ok(partial.mini.collectText(partial.tree()).includes('已在本机退出，服务端会话注销尚未确认'));
  const alerts = partial.mini.findAll(partial.tree(), n => n.props?.role === 'alert');
  assert.equal(alerts.length, 1);
  assert.equal(alerts[0]?.props['data-tone'], 'warn');
});

test('launcherMenuCopy resolves localized appearance labels without legacy tile strings', () => {
  assert.equal(launcherMenuCopy('zh-CN').settings, '设置');
  assert.equal(launcherMenuCopy('zh-Hant').signOut, '退出登录');
  assert.equal(launcherMenuCopy('en-US').settings, 'Settings');
  assert.equal(launcherMenuCopy('zh-CN').appearance, '外观');
  assert.equal(launcherMenuCopy('en-US').appearance, 'Appearance');
  assert.equal(launcherMenuCopy('ja-JP').appearance, '外観');
  assert.equal(launcherMenuCopy('fr-FR').appearance, 'Apparence');
  assert.equal(launcherMenuCopy('de-DE').appearance, 'Erscheinungsbild');
  assert.equal('appearanceLight' in launcherMenuCopy('zh-CN'), false);
  assert.equal('appearanceDark' in launcherMenuCopy('zh-CN'), false);
});
