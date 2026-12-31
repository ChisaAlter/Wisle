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
  m.apply({
    connection: { state: { subscribe: () => () => {}, getSnapshot: () => 'connected' }, reconnect: async () => {} },
    locale: { subscribe: () => () => {}, getSnapshot: () => ({ active: locale }) },
    slots: {
      inject: (_, fn) => fn(),
      register(spec, component) { slotsMap.set(spec.name, component); return () => {}; },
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
    renderSlot: () => null,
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
    findCube: (id) => mini.findAll(tree(), n => n.props?.['data-theme-cube'] === id)[0],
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

test('account menu renders widened 320px card, two light/dark tiles, and clean production copy', async () => {
  const cssText = fs.readFileSync(path.join(PLUGIN_ROOT, 'src/client/components/account-launcher.css'), 'utf8');
  const cardRule = cssText.match(/\.dshc-am-card\s*\{([^}]*)\}/)?.[1] || '';
  assert.match(cardRule, /width:\s*320px/);
  assert.match(cardRule, /min-width:\s*min\(320px,\s*calc\(100vw - 24px\)\)/);
  assert.doesNotMatch(cssText, /dshc-theme-switch|dshc-ts-|dshc-am-appearance/);

  const h = await makeHarness({ language: 'zh-CN' });
  h.openMenu();
  assert.equal(h.menuProps().open, true);
  const orderedIds = h.mini.findAll(h.tree(), n => n.props?.['data-launcher-item'] !== undefined)
    .map(n => n.props['data-launcher-item']);
  assert.deepEqual(orderedIds, ['settings', 'action:remote', 'account-open', 'devices', 'color-scheme-tiles', 'sign-out']);
  assert.equal(h.mini.findAll(h.tree(), n => n.props?.type === 'button' && n.props?.['data-theme-cube'] !== undefined).length, 2);
  assert.equal(h.findCube('system'), undefined);
  assert.equal(h.mini.findAll(h.tree(), n => n.props?.role === 'switch').length, 0);

  const text = h.mini.collectText(h.tree());
  for (const label of ['Ayase', '云端已连接', '设置', '远程连接', '账号设置', '设备与共享', '浅色', '深色', '退出登录']) {
    assert.ok(text.includes(label), `missing zh label ${label}`);
  }
  assert.ok(!text.includes('外观'), 'appearance text row label removed');
  assert.ok(!text.includes('跟随系统'), 'menu must not show system tile');
  assert.doesNotMatch(text, /云端共享已开启|其他在线设备|Cloud sharing on|Cloud sharing enabled|Other devices online/);
  assert.equal(h.mini.findAll(h.tree(), n => n.props?.role === 'tablist' || n.props?.role === 'radio').length, 0);

  h.setLocale('en-US');
  const enText = h.mini.collectText(h.tree());
  for (const label of ['Ayase', 'Cloud connected', 'Settings', 'Remote', 'Account settings', 'Devices & sharing', 'Light', 'Dark', 'Sign out']) {
    assert.ok(enText.includes(label), `missing en label ${label}`);
  }
  assert.ok(!enText.includes('Appearance'), 'en appearance text row label removed');
  assert.ok(!enText.includes('System'), 'en menu must not show System tile');
});

test('color scheme tiles show explicit preference and resolve system preference to active colorScheme', async () => {
  const h = await makeHarness({ preference: 'system', colorScheme: 'light' });
  h.openMenu();
  assert.ok(h.subscribedEvents.includes('theme/change'));
  assert.equal(h.findCube('light').props['aria-pressed'], true, 'system preference highlights resolved light scheme');
  assert.equal(h.findCube('dark').props['aria-pressed'], false);
  assert.equal(h.findCube('system'), undefined);
  assert.equal(h.findItem('theme-switch'), undefined);

  const setThemeCalls = [];
  const origSetTheme = h.theme.setTheme;
  h.theme.setTheme = (id) => { setThemeCalls.push(id); origSetTheme(id); };
  const clickCube = (id) => h.findCube(id).props.onClick({ stopPropagation() {} });

  clickCube('dark');
  assert.deepEqual(setThemeCalls, ['dark']);
  assert.equal(h.theme.getTheme().preference, 'dark');
  assert.equal(h.findCube('dark').props['aria-pressed'], true);
  assert.equal(h.findCube('light').props['aria-pressed'], false);
  assert.equal(h.menuProps().open, true, 'menu must stay open after switching to dark');

  clickCube('light');
  assert.deepEqual(setThemeCalls, ['dark', 'light']);
  assert.equal(h.theme.getTheme().preference, 'light');
  assert.equal(h.findCube('light').props['aria-pressed'], true);
  assert.equal(h.menuProps().open, true, 'menu must stay open after switching to light');

  // Persisted system preference highlights whichever active colorScheme is live.
  h.setThemeState({ preference: 'system', active: { colorScheme: 'dark' } });
  assert.equal(h.findCube('dark').props['aria-pressed'], true);
  assert.equal(h.findCube('light').props['aria-pressed'], false);
  h.setThemeState({ preference: 'system', active: { colorScheme: 'light' } });
  assert.equal(h.findCube('light').props['aria-pressed'], true);
  assert.equal(h.findCube('dark').props['aria-pressed'], false);
  assert.equal(h.menuProps().open, true);

  const darkSystem = await makeHarness({ preference: 'system', colorScheme: 'dark' });
  darkSystem.openMenu();
  assert.equal(darkSystem.findCube('dark').props['aria-pressed'], true, 'system + dark active highlights dark tile');
});

test('color scheme tiles degrade safely when theme service is absent or getTheme throws', async () => {
  const missing = await makeHarness({ withTheme: false });
  missing.openMenu();
  assert.equal(missing.findItem('color-scheme-tiles'), undefined);
  assert.equal(missing.menuProps().open, true);

  const h = await makeHarness({ withTheme: true });
  h.theme.getTheme = () => { throw new Error('boom'); };
  h.openMenu();
  assert.equal(h.findCube('light').props['aria-pressed'], true);
  assert.equal(h.findCube('dark').props['aria-pressed'], false);
  assert.equal(h.menuProps().open, true);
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

test('launcherMenuCopy resolves localized labels and settings-matching theme tile strings', () => {
  assert.equal(launcherMenuCopy('zh-CN').settings, '设置');
  assert.equal(launcherMenuCopy('zh-Hant').signOut, '退出登录');
  assert.equal(launcherMenuCopy('en-US').settings, 'Settings');
  assert.equal(launcherMenuCopy('ja-JP').settings, 'Settings');
  assert.equal(launcherMenuCopy('zh-CN').appearanceLight, '浅色');
  assert.equal(launcherMenuCopy('zh-CN').appearanceDark, '深色');
  assert.equal(launcherMenuCopy('en-US').appearanceLight, 'Light');
  assert.equal(launcherMenuCopy('en-US').appearanceDark, 'Dark');
  assert.equal(launcherMenuCopy('ja-JP').appearanceDark, 'ダーク');
  assert.equal(launcherMenuCopy('de-DE').appearanceLight, 'Hell');
  assert.equal('appearance' in launcherMenuCopy('zh-CN'), false);
});
