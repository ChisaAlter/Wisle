import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';
import { apply as applyHost, name as hostName } from '../lib/index.js';
import { translateCloud } from '../client-src/locales.js';
import { createCloudStore } from '../client-src/cloud-store.js';

const PLUGIN_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

/**
 * Minimal deterministic React + UI-primitives mock enabling full execution of
 * the bundled `client/client.js` against real `cloud-runtime.js` & `Menu.tsx` contracts.
 */
function createUiHarness(initialState) {
  let state = { ...initialState };
  const apiCalls = [];
  const stateListeners = new Set();
  let failNextCredentialSync = '';
  let failNextBundleError = '';

  const cloudApi = {
    async getState() { return { ...state }; },
    async setServer(payload) {
      apiCalls.push(['setServer', payload]);
      state = { ...state, serverMode: payload.mode, serverOrigin: payload.serverOrigin ?? state.serverOrigin };
      return { ...state };
    },
    async listAuthProviders(opts) {
      apiCalls.push(['listAuthProviders', opts]);
      return { providers: state.authProviders || [] };
    },
    async signInOAuth(opts) {
      apiCalls.push(['signInOAuth', opts]);
      return { ok: true };
    },
    async cancelSignIn() {
      apiCalls.push(['cancelSignIn']);
      state = { ...state, signInPending: false };
      return { ok: true };
    },
    async signInExternalOAuth(payload) {
      apiCalls.push(['signInExternalOAuth', payload]);
      return { ok: true };
    },
    async getBillingSummary(opts) {
      apiCalls.push(['getBillingSummary', opts]);
      return state.billingSummary || { ok: false, error: 'billing disabled' };
    },
    async redeemSubscriptionCode(payload) {
      apiCalls.push(['redeemSubscriptionCode', payload]);
      if (state.nextRedeemError) {
        const msg = state.nextRedeemError;
        state = { ...state, nextRedeemError: '' };
        throw new Error(msg);
      }
      const nextSub = {
        subscriptionId: 'sub_pro',
        ownerUserId: state.user?.id || 'usr_1',
        planId: 'pro',
        planName: 'Pro',
        status: 'active',
        billingCycle: 'monthly',
        source: 'redemption',
        includedComputeMinutes: 18000,
        usedComputeMinutes: 0,
        remainingComputeMinutes: 18000,
        currentPeriodStartMs: 1700000000000,
        currentPeriodEndMs: 1735689600000,
        activeSandboxes: 0,
        maxConcurrentSandboxes: 1,
        allowedMachineSizes: ['s_1c2g', 'm_2c4g'],
        defaultMachineSize: 's_1c2g',
        sandboxDiskGb: 20,
        bundleStorageGb: 5,
        allowCloudSandbox: true,
        allowHandoff: true,
        allowBundleSync: true,
        maxSyncedCredentials: 100,
        enforcementEnabled: true,
      };
      state = {
        ...state,
        billingSummary: {
          ...(state.billingSummary || { account: { balanceCents: 0, currency: 'USD', quotaLimitCents: null, usedThisPeriodCents: 0, status: 'active' }, items: [] }),
          subscription: nextSub,
        },
      };
      return {
        ok: true,
        subscription: nextSub,
        redemption: {
          id: 'red_1',
          redemptionId: 'red_1',
          code: payload.code,
          planId: 'pro',
          action: 'activate',
          grantedMinutes: 18000,
          durationDays: 30,
        },
      };
    },
    async setSpaceSandboxConfig(payload) {
      apiCalls.push(['setSpaceSandboxConfig', payload]);
      const nextSpaces = (state.spaces || []).map((sp) => {
        const id = sp.spaceId || sp.id;
        return id === payload.spaceId ? { ...sp, sandboxMachineSize: payload.machineSize } : sp;
      });
      state = { ...state, spaces: nextSpaces };
      const updated = nextSpaces.find((sp) => (sp.spaceId || sp.id) === payload.spaceId) || { id: payload.spaceId, sandboxMachineSize: payload.machineSize };
      return { ok: true, spaceId: payload.spaceId, sandboxMachineSize: payload.machineSize, space: updated };
    },
    async signInPassword(payload) {
      apiCalls.push(['signInPassword', payload]);
      return { ok: true };
    },
    async signOut() {
      apiCalls.push(['signOut']);
      state = {
        ...state,
        signedIn: false,
        user: null,
        activeSpaceId: '',
        spaces: [],
        deviceState: { state: 'signed-out', canConnect: false, deviceId: null, reason: null },
        activeTunnelTasks: [],
        proxyBaseUrl: null,
      };
      for (const fn of [...stateListeners]) fn(state);
      return { ok: true };
    },
    async confirmForeignDevice(payload) {
      apiCalls.push(['confirmForeignDevice', payload]);
      if (payload.action === 'replace') {
        state = { ...state, deviceState: { ...(state.deviceState || {}), state: 'active', canConnect: true, reason: null } };
      }
      return { ok: true };
    },
    async repairDevice(payload) {
      apiCalls.push(['repairDevice', payload]);
      if (payload?.confirmed === true) {
        state = {
          ...state,
          tunnelConnected: true,
          tunnelState: 'connected',
          tunnelError: '',
          tunnelReconnectAttempt: 0,
          deviceState: { ...(state.deviceState || {}), state: 'active', canConnect: true, reason: null },
        };
      }
      return { ok: true };
    },
    async reconnect(payload) {
      apiCalls.push(['reconnect', payload]);
      state = {
        ...state,
        tunnelConnected: true,
        tunnelState: 'connected',
        tunnelError: '',
        tunnelReconnectAttempt: 0,
      };
      return { ok: true, state: { ...state } };
    },
    async listDevices(opts) {
      apiCalls.push(['listDevices', opts]);
      return state.devicesPayload || {
        localDevices: [{ deviceId: 'dev-1', state: state.deviceState?.state || 'active', isCurrent: true }],
        serverDevices: [{ deviceId: 'dev-1', name: 'Workstation', platform: 'win32', isCurrent: true }],
      };
    },
    async revokeDevice(payload) {
      apiCalls.push(['revokeDevice', payload]);
      return { revoked: true, deviceId: payload.deviceId };
    },
    async setTrustMode(payload) {
      apiCalls.push(['setTrustMode', payload]);
      state = { ...state, trustMode: { ...(state.trustMode || {}), mode: payload.mode, effectiveMode: payload.mode } };
      return { ...state };
    },
    async grantStanding(payload) {
      apiCalls.push(['grantStanding', payload]);
      const grant = { grantId: 'g-new', ...payload };
      state = { ...state, standingGrants: [...(state.standingGrants || []), grant] };
      return { grant, state };
    },
    async revokeStanding(payload) {
      apiCalls.push(['revokeStanding', payload]);
      state = { ...state, standingGrants: (state.standingGrants || []).filter((g) => g.grantId !== payload.grantId) };
      return { ok: true };
    },
    async listSyncedCredentials(opts) {
      apiCalls.push(['listSyncedCredentials', opts]);
      return {
        items: state.syncedCredentials || [],
        routingPolicy: state.routingPolicy || { tierOrder: ['personal', 'space', 'server_default'], blockServerFallback: false },
      };
    },
    async setCredentialSync(payload) {
      apiCalls.push(['setCredentialSync', payload]);
      if (failNextCredentialSync) {
        const errMsg = failNextCredentialSync;
        failNextCredentialSync = '';
        throw new Error(errMsg);
      }
      if (payload.enabled && (!payload.secret || typeof payload.secret !== 'object')) {
        throw new Error('VALIDATION_ERROR: Enabling credential sync requires secret object');
      }
      const next = (state.syncedCredentials || []).filter(
        (c) => !(c.provider === payload.provider && c.scope === payload.scope),
      );
      if (payload.enabled) {
        next.push({ id: `cred-${payload.provider}-${payload.scope}`, provider: payload.provider, scope: payload.scope, authKind: 'api_key' });
      }
      state = { ...state, syncedCredentials: next };
      return { enabled: payload.enabled, revokedUpstream: false };
    },
    async setModelRouting(payload) {
      apiCalls.push(['setModelRouting', payload]);
      state = { ...state, routingPolicy: payload.policy };
      return payload.policy;
    },
    async handoffToLocal(payload) { apiCalls.push(['handoffToLocal', payload]); return { ok: true, applied: true }; },
    async handoffToCloud(payload) { apiCalls.push(['handoffToCloud', payload]); return { ok: true }; },
    async exportSessionToCloud(payload) {
      apiCalls.push(['exportSessionToCloud', payload]);
      if (failNextBundleError) {
        const msg = failNextBundleError;
        failNextBundleError = '';
        return { ok: false, error: msg };
      }
      return { ok: true, cloudSessionId: 'ses-cloud-exported-1', bundleId: 'bnd-exported-1' };
    },
    async importSessionFromCloud(payload) {
      apiCalls.push(['importSessionFromCloud', payload]);
      if (failNextBundleError) {
        const msg = failNextBundleError;
        failNextBundleError = '';
        return { ok: false, error: msg };
      }
      return { ok: true, localSessionId: 'loc-imported-9' };
    },
    onStateChanged(listener) {
      stateListeners.add(listener);
      return () => stateListeners.delete(listener);
    },
  };

  let activeHookValues = [];
  let activeRefs = [];
  let hookIdx = 0;

  const reactMock = {
    Fragment: Symbol.for('react.fragment'),
    createElement(type, props, ...children) {
      const flat = children.flat(Infinity).filter((c) => c !== null && c !== undefined && c !== false);
      return { type, props: props || {}, children: flat };
    },
    useState(init) {
      const idx = hookIdx++;
      if (!(idx in activeHookValues)) {
        activeHookValues[idx] = typeof init === 'function' ? init() : init;
      }
      const setVal = (next) => {
        activeHookValues[idx] = typeof next === 'function' ? next(activeHookValues[idx]) : next;
      };
      return [activeHookValues[idx], setVal];
    },
    useRef(init) {
      const idx = hookIdx++;
      if (!(idx in activeRefs)) activeRefs[idx] = { current: init };
      return activeRefs[idx];
    },
    useCallback(fn) { return fn; },
    useEffect() {},
    useSyncExternalStore(_sub, getSnap) {
      return getSnap();
    },
  };

  const makeIcon = (iconName) => (p) => reactMock.createElement('span', { 'data-icon': iconName, size: p.size });

  const primitivesMock = {
    Button: (p) => reactMock.createElement('button', p, ...(Array.isArray(p.children) ? p.children : [p.children])),
    Input: (p) => reactMock.createElement('input', p),
    StateDot: (p) => reactMock.createElement('span', { 'data-dot': p.state }),
    Tag: (p) => reactMock.createElement('span', { 'data-tag': p.tone, ...(p['data-seal-status'] ? { 'data-seal-status': p['data-seal-status'] } : {}) }, ...(Array.isArray(p.children) ? p.children : [p.children])),
    Switch: (p) => reactMock.createElement('button', { role: 'switch', 'aria-checked': p.checked, 'aria-label': p.label, onClick: () => p.onChange?.(!p.checked) }),
    Checkbox: (p) => reactMock.createElement('input', {
      type: 'checkbox',
      checked: Boolean(p.checked),
      disabled: Boolean(p.disabled),
      'aria-label': p['aria-label'] || p.label,
      onChange: (e) => p.onChange?.(Boolean(e?.target ? e.target.checked : e)),
    }),
    SettingsSelect: (p) => reactMock.createElement('select', p),
    SegmentedControl: (p) => reactMock.createElement(
      'div',
      { role: 'tablist', 'aria-label': p.label, id: p.id },
      ...(p.options || []).map((opt) => reactMock.createElement(
        'button',
        { key: opt.value, type: 'button', role: 'tab', 'aria-selected': p.value === opt.value, onClick: () => p.onChange?.(opt.value) },
        opt.label,
      )),
    ),
    DisclosureRow: (p) => reactMock.createElement(
      'div',
      { 'data-disclosure-open': p.open },
      reactMock.createElement('button', { type: 'button', role: 'button', 'aria-expanded': p.open, onClick: p.onToggle }, p.title),
      p.open ? p.children : null,
    ),
    Toast: (p) => reactMock.createElement('div', { role: p.tone === 'error' ? 'alert' : 'status', 'data-toast-tone': p.tone }, p.text),
    FishLogo: (p) => reactMock.createElement('span', { 'data-icon': 'fish-logo', size: p.size }),
    Menu: (p) => {
      const renderMenuItem = (item) => {
        if (item.type === 'separator') return reactMock.createElement('div', { key: item.id, role: 'separator' });
        if (item.type === 'label') return reactMock.createElement('div', { key: item.id, role: 'presentation', 'data-menu-label': item.id }, item.text);
        const btn = reactMock.createElement(
          'button',
          { key: item.id, role: 'menuitem', 'data-menu-id': item.id, disabled: item.disabled, onClick: () => p.onSelect?.(item.id) },
          item.label,
        );
        if (Array.isArray(item.submenu) && item.submenu.length > 0) {
          return reactMock.createElement(
            'div',
            { key: item.id, 'data-menu-group': item.id },
            btn,
            reactMock.createElement('div', { 'data-menu-submenu': item.id }, ...item.submenu.map(renderMenuItem)),
          );
        }
        return btn;
      };
      return reactMock.createElement(
        'div',
        { 'data-menu-open': p.open, 'data-menu-side': p.side, 'data-menu-portal': p.portal, 'data-menu-autofocus': p.autoFocus, 'data-menu-selected': p.selectedId, 'data-menu-list-class': p.listClassName },
        p.anchor,
        ...(p.open && Array.isArray(p.items) ? p.items.map(renderMenuItem) : []),
      );
    },
    Modal: (p) => (p.open ? reactMock.createElement('div', { role: 'dialog', 'aria-label': p.title }, p.children, p.footer) : null),
    IconDeviceOutline16: makeIcon('device'),
    IconSettingsOutlineMedium: makeIcon('settings-med'),
    IconSettingsOutlineRegular: makeIcon('settings-reg'),
    IconUserOutlineRegular: makeIcon('user'),
    IconUserOutlineMedium: makeIcon('user-med'),
    IconGlobeOutlineRegular: makeIcon('globe-reg'),
  };

  function renderTree(Component, props) {
    hookIdx = 0;
    const out = Component(props);
    if (out && typeof out.type === 'function') {
      return renderTree(out.type, { ...(out.props || {}), children: out.children });
    }
    const expand = (node) => {
      if (!node || typeof node !== 'object') return node;
      if (typeof node.type === 'function') {
        const sub = node.type({ ...(node.props || {}), children: node.children });
        return expand(sub);
      }
      return {
        ...node,
        children: Array.isArray(node.children) ? node.children.map(expand) : [],
      };
    };
    return expand(out);
  }

  return {
    cloudApi,
    apiCalls,
    reactMock,
    primitivesMock,
    renderTree,
    failNextSync(msg) { failNextCredentialSync = msg; },
    failNextBundle(msg) { failNextBundleError = msg; },
    resetHooks() {
      activeHookValues = [];
      activeRefs = [];
    },
    setState(patch) {
      state = { ...state, ...patch };
    },
  };
}

function findAll(node, predicate, out = []) {
  if (!node || typeof node !== 'object') return out;
  if (predicate(node)) out.push(node);
  for (const child of node.children || []) {
    findAll(child, predicate, out);
  }
  return out;
}

function textOf(node) {
  if (typeof node === 'string' || typeof node === 'number') return String(node);
  if (!node || typeof node !== 'object') return '';
  return (node.children || []).map(textOf).join('');
}

async function loadClientWithMocks(h, envOverrides = {}) {
  const clientCode = fs.readFileSync(path.join(PLUGIN_ROOT, 'client', 'client.js'), 'utf8');
  let loaded = null;
  const fakeWin = {
    shell: { cloud: h.cloudApi, ...(envOverrides.shell || {}) },
    __ModuleLoader__: { load(e) { loaded = e; } },
  };
  vm.runInNewContext(clientCode, {
    window: fakeWin,
    globalThis: fakeWin,
    ...(typeof envOverrides.fetch === 'function' ? { fetch: envOverrides.fetch } : {}),
    URL,
    TextDecoder,
    AbortController,
    Response,
    setTimeout,
    clearTimeout,
    setInterval,
    clearInterval,
    console,
  });
  return loaded.factory((spec) => {
    if (spec === 'react') return h.reactMock;
    if (spec === '@deepseek-ai/dsh-client-ui-primitives') return h.primitivesMock;
    throw new Error(`Unexpected require ${spec}`);
  });
}

test('vendor/dsh-cloud host plugin, package manifest, cordis patch, and browser client bundle load cleanly', async () => {
  const pkg = JSON.parse(fs.readFileSync(path.join(PLUGIN_ROOT, 'package.json'), 'utf8'));
  const patch = fs.readFileSync(path.join(PLUGIN_ROOT, 'cordis.patch.yml'), 'utf8');
  assert.equal(pkg.name, 'dsh-cloud');
  assert.equal(pkg.exports['.'], './lib/index.js');
  assert.equal(pkg.exports['./client'], './client/client.js');
  assert.match(patch, /id:\s*dsh-cloud/);

  const provided = [];
  assert.equal(hostName, 'dsh-cloud');
  applyHost({ provide: (name, value) => provided.push([name, value]) });
  assert.equal(provided[0][0], 'cloudStatus');

  const h = createUiHarness({ signedIn: false });
  const mod = await loadClientWithMocks(h);
  assert.equal(mod.name, 'dsh-cloud');
  assert.deepEqual([...mod.inject], ['slots', 'locale']);

  const specs = new Map([
    ['settings.launcher', { kind: 'single', scope: 'root' }],
    ['settings.launcher.action', { kind: 'list', scope: 'root' }],
    ['settings.notice', { kind: 'single', scope: 'root' }],
    ['settings.section', { kind: 'list', scope: 'root' }],
    ['settings.models.provider-card.extras', { kind: 'list', scope: 'root' }],
    ['settings.models.footer', { kind: 'list', scope: 'root' }],
    ['sidebar.session.row.badge', { kind: 'list', scope: 'root' }],
    ['shell.titlebar.tabs.leading', { kind: 'list', scope: 'root', inline: true }],
    ['conversation.composer.dock.leading', { kind: 'list', scope: 'session-maybe' }],
    ['conversation.session.header.actions', { kind: 'list', scope: 'session' }],
    ['shell.overlay', { kind: 'list', scope: 'root' }],
    ['contextMenu.icon', { kind: 'keyed', scope: 'root' }],
  ]);
  const registered = [];
  const mockCtx = {
    effect(fn) { return fn(); },
    locale: {
      register: () => () => {},
      bind: () => (k, v) => translateCloud('zh', k, v),
      subscribe: () => () => {},
      current: 'zh-CN',
    },
    slots: {
      specDynamic: (key) => specs.get(key),
      entries: () => [],
      subscribe: () => () => {},
      inject(_name, factory) { return factory(); },
      register(opts, Comp) {
        if (opts.children) {
          for (const ck of Object.keys(opts.children)) {
            if (specs.has(ck)) throw new Error(`slot "${ck}" already declared`);
          }
        }
        registered.push({ opts, Comp });
        return () => {};
      },
    },
  };
  mod.apply(mockCtx);
  assert.deepEqual(registered.map((r) => r.opts.name), [
    'settings.launcher',
    'settings.notice',
    'settings.section',
    'settings.models.provider-card.extras',
    'settings.models.footer',
    'sidebar.session.row.badge',
    'sidebar.workspace.row.badge',
    'conversation.hero.workspace.row.badge',
    'workspace.picker.row.badge',
    'shell.titlebar.tabs.leading',
    'conversation.composer.dock.leading',
    'conversation.session.header.actions',
    'shell.overlay',
    'contextMenu.icon',
  ]);
  const tab = registered.find(({ opts }) => opts.name === 'shell.titlebar.tabs.leading').Comp;
  const t = (key) => translateCloud('zh', key);
  const local = h.renderTree(tab, { sessionId: 'local-session', t });
  assert.equal(local.props['aria-label'], '本地');
  assert.equal(textOf(local), '');
  assert.equal(local.children[0].props.width, 16);
  const sessionId = 'cloud:space:session';
  const useSessions = select => select({ byId: { [sessionId]: { targetMode: 'sandbox' } } });
  const cloud = h.renderTree(tab, { sessionId, useSessions, t });
  assert.equal(cloud.props['data-cloud-badge'], 'cloud-sandbox');
  assert.equal(cloud.props.title, '云端沙箱');
  assert.equal(textOf(cloud), '');
  assert.notEqual(cloud.children[0].children[0].props.d, local.children[0].children[0].props.d);
});

test('session locations use cached session mirrors and never misattribute missing cwd to active SSH', async () => {
  const h = createUiHarness({});
  h.reactMock.useEffect = fn => { fn(); };
  const requests = [];
  let failTransient = true;
  const loaded = await loadClientWithMocks(h, {
    shell: { hostname: 'local-mac' },
    fetch: async url => {
      requests.push(url);
      if (url.includes('transient-mirror') && failTransient) {
        failTransient = false;
        return { ok: false, json: async () => null };
      }
      return { ok: true, json: async () => ({ mode: 'remote', host: 'mirror-one' }) };
    },
  });
  loaded.remoteHostRegistry.applySshSelection({ machineId: 'other', connected: true });
  const t = key => translateCloud('en', key);
  const Badge = loaded.createSessionRowBadge({ useCloudState: () => ({}) });
  const Tab = loaded.createSessionRowBadge({ useCloudState: () => ({}), tab: true });
  let cwd = '/work/remote-workspaces/one-user-22/project';
  const props = { t, sessionId: 'conversation', useSessions: select => select({ byId: { conversation: { cwd } } }) };
  h.renderTree(Tab, props);
  h.renderTree(Badge, props);
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(requests, ['/api/dsh-remote/resolve-mirror?local=' + encodeURIComponent(cwd)]);
  assert.equal(h.renderTree(Tab, props).props.title, 'SSH · mirror-one');
  assert.equal(h.renderTree(Badge, props).props['data-cloud-badge'], 'ssh');

  // Remounting virtualized rows reuses cached mirror result synchronously with 0 repeat fetches.
  h.resetHooks();
  assert.equal(h.renderTree(Tab, props).props.title, 'SSH · mirror-one');
  assert.equal(h.renderTree(Badge, props).props['data-cloud-badge'], 'ssh');
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(requests.length, 1);

  // Local cwd and missing cwd (undefined) stay Local on tabs and silent (null) on sidebar rows even while SSH is active.
  cwd = '/work/local';
  assert.equal(h.renderTree(Tab, props).props.title, 'Local · local-mac');
  assert.equal(h.renderTree(Badge, props), null);
  cwd = undefined;
  assert.equal(h.renderTree(Tab, props).props.title, 'Local · local-mac');
  assert.equal(h.renderTree(Badge, props), null);

  // Non-OK mirror lookup is NOT cached, so a subsequent mount retries and succeeds.
  cwd = '/work/remote-workspaces/transient-mirror/repo';
  h.resetHooks();
  h.renderTree(Badge, props);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(h.renderTree(Badge, props), null);
  h.resetHooks();
  h.renderTree(Badge, props);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(h.renderTree(Badge, props).props['data-cloud-badge'], 'ssh');
  assert.equal(requests.filter(url => url.includes('transient-mirror')).length, 2);
});

test('CloudLauncher uses standard Menu items/side=top, preserves single Settings entry & remote action, and restores focus', async () => {
  const h = createUiHarness({ signedIn: false, serverMode: 'official' });
  const specs = new Map();
  const slotEntries = new Map([
    ['settings.launcher.action', [{ options: { id: 'remote', order: 50, label: () => '远程' } }]],
  ]);
  const slotRecords = [];
  const ctx = {
    effect(fn) { return fn(); },
    locale: {
      register: () => () => {},
      bind: () => (k, v) => translateCloud('zh', k, v),
      subscribe: () => () => {},
      current: 'zh-CN',
    },
    slots: {
      specDynamic: (k) => specs.get(k),
      entries: (k) => slotEntries.get(k) || [],
      subscribe: () => () => {},
      inject: (_k, fn) => fn(),
      register(opts, Comp) {
        if (opts.children) {
          for (const [k, v] of Object.entries(opts.children)) specs.set(k, v);
        }
        slotRecords.push({ opts, Comp });
        return () => {};
      },
    },
  };

  const loaded = await loadClientWithMocks(h);
  loaded.apply(ctx);
  assert.deepEqual({ ...specs.get('settings.launcher.action') }, { kind: 'list', scope: 'root' });
  assert.equal(slotRecords.find((r) => r.opts.name === 'settings.launcher').opts.priority, -10);

  const store = createCloudStore({ cloudApi: h.cloudApi });
  await store.start();
  const CloudLauncher = loaded.createCloudLauncher({
    slots: ctx.slots,
    locale: ctx.locale,
    cloudStore: store,
    useCloudState: () => store.getSnapshot(),
  });

  let openedSettingsArgs = 'untouched';
  let capturedActionOwner = null;
  const t = (k, v) => translateCloud('zh', k, v);
  const renderSlot = (key, owner) => {
    if (key === 'settings.launcher.action') {
      capturedActionOwner = owner;
      return h.reactMock.createElement('div', { 'data-testid': 'remote-popup' });
    }
    return null;
  };

  let tree = h.renderTree(CloudLauncher, {
    wide: true,
    settingsOpen: false,
    settingsShortcut: { keys: ['Ctrl', ','] },
    openSettings: (id) => { openedSettingsArgs = id; },
    renderSlot,
    t,
  });
  const menuNode = findAll(tree, (n) => n.props['data-menu-side'] !== undefined)[0];
  assert.equal(menuNode.props['data-menu-side'], 'top');
  assert.equal(menuNode.props['data-menu-portal'], true);
  assert.equal(menuNode.props['data-menu-autofocus'], true);

  const triggerBtn = findAll(tree, (n) => n.type === 'button' && n.props['aria-haspopup'] === 'menu')[0];
  let focusCalls = 0;
  triggerBtn.props.ref.current = { focus: () => { focusCalls += 1; } };

  // Open menu: verify strictly ONE Settings item, '远程' item, separator, and 'account-open' (NEVER blind signInOAuth!)
  triggerBtn.props.onClick();
  tree = h.renderTree(CloudLauncher, { wide: true, settingsOpen: false, openSettings: (id) => { openedSettingsArgs = id; }, renderSlot, t });
  const signedOutBtn = findAll(tree, (n) => n.type === 'button' && n.props['aria-haspopup'] === 'menu')[0];
  assert.equal(signedOutBtn.props.title, '设置');
  assert.equal(signedOutBtn.props['aria-label'], '账号与设置菜单');
  assert.equal(findAll(tree, (n) => n.props.role === 'separator').length, 1);
  const menuItems = findAll(tree, (n) => n.type === 'button' && n.props.role === 'menuitem');
  const ids = menuItems.map((m) => m.props['data-menu-id']);
  assert.deepEqual(ids, ['settings', 'action:remote', 'account-open']);

  // Selecting 'settings' restores focus synchronously BEFORE calling openSettings()
  menuItems.find((m) => m.props['data-menu-id'] === 'settings').props.onClick();
  assert.equal(focusCalls, 1);
  assert.equal(openedSettingsArgs, undefined);

  // Selecting 'account-open' opens Settings -> 'account' and NEVER blindly fires signInOAuth
  triggerBtn.props.onClick();
  tree = h.renderTree(CloudLauncher, { wide: true, settingsOpen: false, openSettings: (id) => { openedSettingsArgs = id; }, renderSlot, t });
  findAll(tree, (n) => n.props['data-menu-id'] === 'account-open')[0].props.onClick();
  assert.equal(openedSettingsArgs, 'account');
  assert.equal(h.apiCalls.some((c) => c[0] === 'signInOAuth'), false);

  // Selecting 'action:remote' -> close() synchronously restores focus to trigger button
  triggerBtn.props.onClick();
  tree = h.renderTree(CloudLauncher, { wide: true, settingsOpen: false, openSettings: () => {}, renderSlot, t });
  findAll(tree, (n) => n.props['data-menu-id'] === 'action:remote')[0].props.onClick();
  tree = h.renderTree(CloudLauncher, { wide: true, settingsOpen: false, openSettings: () => {}, renderSlot, t });
  capturedActionOwner.close();
  assert.equal(focusCalls, 3);

  // Dual-account launcher: DeepSeek-only signed in displays avatar + name, and Wisle takes priority when signed in
  const deepseekListeners = new Map();
  let deepseekSignOutCalls = 0;
  let deepseekSnap = {
    view: { status: 'credential-stored', attempt: null, links: { usageUrl: 'https://platform.deepseek.com/usage', topUpUrl: 'https://platform.deepseek.com/top_up' } },
    details: {
      profile: { status: 'ready', value: { id: 'ds_1', name: '深求测试', contact: 'ds@deepseek.com', avatarUrl: '' } },
      balance: { status: 'ready', value: [{ currency: 'CNY', balance: '12.50' }], bonusWallets: [{ currency: 'CNY', balance: '3.00' }] },
    },
    avatar: null,
    failed: false,
  };
  const dsCtx = {
    get: (k) => (k === 'accountUi'
      ? { getSnapshot: () => deepseekSnap, clientMetadata: (loc) => ({ version: '0.3.17', locale: loc, timezoneOffsetSeconds: 28800 }) }
      : (k === 'remote'
        ? {
          account: {
            getProfile: async () => ({ ok: true, value: deepseekSnap.details.profile }),
            getBalance: async () => ({ ok: true, value: deepseekSnap.details.balance }),
            startSignIn: async () => ({ ok: true, value: { id: 'att_1', phase: 'waiting-browser', authorizeUrl: 'https://platform.deepseek.com/auth' } }),
            cancelSignIn: async () => ({ ok: true }),
            signOut: async () => { deepseekSignOutCalls += 1; return { ok: true }; },
          },
        }
        : null)),
    on: (evt, fn) => { deepseekListeners.set(evt, fn); return () => deepseekListeners.delete(evt); },
    locale: { current: 'zh-CN', getSnapshot: () => ({ active: 'zh-CN' }), subscribe: () => () => {} },
  };
  const dsStore = loaded.createDeepSeekAccountStore({ ctx: dsCtx });
  const stopDs = dsStore.start();
  const DualLauncher = loaded.createCloudLauncher({
    slots: ctx.slots,
    locale: ctx.locale,
    cloudStore: store,
    useCloudState: () => store.getSnapshot(),
    deepseekStore: dsStore,
    useDeepSeekState: () => dsStore.getSnapshot(),
  });
  h.resetHooks();
  let dualTree = h.renderTree(DualLauncher, { wide: true, settingsOpen: false, openSettings: () => {}, renderSlot, t });
  let dualBtn = findAll(dualTree, (n) => n.type === 'button' && n.props['aria-haspopup'] === 'menu')[0];
  assert.equal(dualBtn.props['data-launcher-source'], 'deepseek');
  assert.equal(dualBtn.props.title, '深求测试');
  dualBtn.props.onClick();
  dualTree = h.renderTree(DualLauncher, { wide: true, settingsOpen: false, openSettings: () => {}, renderSlot, t });
  const dsMenuIds = findAll(dualTree, (n) => n.type === 'button' && n.props.role === 'menuitem').map((m) => m.props['data-menu-id']);
  assert.deepEqual(dsMenuIds, ['settings', 'action:remote', 'account-open']);

  // Signing into Wisle (healthy online) prefers Wisle displayName, renders ZERO avatar badge, and preserves single account-open entry in menu
  h.setState({
    signedIn: true,
    user: { id: 'w_1', displayName: '鲸屿用户' },
    deviceState: { state: 'active', canConnect: true, deviceId: 'dev-1', reason: null },
    tunnelConnected: true,
    tunnelState: 'connected',
  });
  await store.refreshDetails();
  dualTree = h.renderTree(DualLauncher, { wide: true, settingsOpen: false, openSettings: () => {}, renderSlot, t });
  dualBtn = findAll(dualTree, (n) => n.type === 'button' && n.props['aria-haspopup'] === 'menu')[0];
  assert.equal(dualBtn.props['data-launcher-source'], 'wisle');
  assert.equal(dualBtn.props.title, '鲸屿用户');
  assert.ok(dualBtn.props['aria-label'].includes('鲸屿用户'));
  assert.equal(findAll(dualTree, (n) => n.props?.className === 'dshc-avatarDot').length, 0);
  assert.equal(findAll(dualTree, (n) => n.props?.['data-avatar-badge'] !== undefined).length, 0);

  const dualIds = findAll(dualTree, (n) => n.type === 'button' && n.props.role === 'menuitem').map((m) => m.props['data-menu-id']);
  assert.deepEqual(dualIds, ['cloud-share-status', 'settings', 'action:remote', 'account-open']);
  // Healthy online state shows no connection-status row.
  assert.equal(findAll(dualTree, (n) => n.props?.['data-menu-label'] === 'connection-status').length, 0);
  const shareItem = findAll(dualTree, (n) => n.props['data-menu-id'] === 'cloud-share-status')[0];
  assert.match(textOf(shareItem), /云端共享/);
  assert.match(textOf(shareItem), /未开启/);
  assert.equal(textOf(findAll(dualTree, (n) => n.props['data-menu-id'] === 'action:remote')[0]), '远程连接');
  assert.equal(textOf(findAll(dualTree, (n) => n.props['data-menu-id'] === 'account-open')[0]), '账号设置');
  findAll(dualTree, (n) => n.props['data-menu-id'] === 'account-open')[0].props.onClick();
  await new Promise((r) => setTimeout(r, 5));
  assert.equal(deepseekSignOutCalls, 0);

  stopDs();
  dsStore.dispose();
});

test('CloudAccountSection, ModelSyncExtras, HybridExecutionUi, and CloudNotices match real cloud-runtime & credential-broker schemas', async () => {
  const h = createUiHarness({
    signedIn: false,
    officialAvailable: true,
    serverMode: 'official',
    serverOrigin: 'https://cloud.wisle.dev',
    user: null,
    activeSpaceId: '',
    spaces: [],
    deviceState: { state: 'unpaired', canConnect: false, deviceId: null, reason: null },
    trustMode: { mode: 'enforce', effectiveMode: 'enforce', sealIntact: true, tamperDetected: false, lockedToEnforce: false, canDowngrade: true, canIssueStandingGrant: true, reason: null },
    standingGrants: [],
    tunnelConnected: false,
    activeTunnelTasks: [],
    proxyBaseUrl: null,
  });
  const loaded = await loadClientWithMocks(h);
  const store = createCloudStore({ cloudApi: h.cloudApi });
  await store.start();
  const useCloudState = () => store.getSnapshot();
  const t = (k, v) => translateCloud('zh', k, v);

  let deepseekSignInCalls = 0;
  let deepseekSnap = {
    view: { status: 'signed-out', attempt: null, links: { usageUrl: 'https://platform.deepseek.com/usage', topUpUrl: 'https://platform.deepseek.com/top_up' } },
    details: {},
    avatar: null,
    failed: false,
  };
  const dsCtx = {
    get: (k) => (k === 'accountUi'
      ? { getSnapshot: () => deepseekSnap, clientMetadata: (loc) => ({ version: '0.3.17', locale: loc, timezoneOffsetSeconds: 28800 }) }
      : (k === 'remote'
        ? {
          account: {
            getProfile: async () => ({ ok: true, value: deepseekSnap.details.profile }),
            getBalance: async () => ({ ok: true, value: deepseekSnap.details.balance }),
            startSignIn: async () => { deepseekSignInCalls += 1; return { ok: true, value: { id: 'att_2', phase: 'waiting-browser' } }; },
            cancelSignIn: async () => ({ ok: true }),
            signOut: async () => ({ ok: true }),
          },
        }
        : null)),
    on: () => () => {},
    locale: { current: 'zh-CN', getSnapshot: () => ({ active: 'zh-CN' }), subscribe: () => () => {} },
  };
  const dsStore = loaded.createDeepSeekAccountStore({ ctx: dsCtx });
  const stopDs = dsStore.start();

  const AccountSection = loaded.createCloudAccountSection({
    cloudStore: store,
    useCloudState,
    deepseekStore: dsStore,
    useDeepSeekState: () => dsStore.getSnapshot(),
  });
  const Notices = loaded.createCloudNotices({ useCloudState });
  const ModelExtras = loaded.createModelSyncExtras({ cloudStore: store, useCloudState });
  const ModelRoutingFooter = loaded.createCloudModelRoutingFooter({ cloudStore: store, useCloudState });
  const Badge = loaded.createSessionRowBadge({ useCloudState });
  const HeroTarget = loaded.createHeroTargetSelector({ cloudStore: store, useCloudState });
  const HandoffActions = loaded.createSessionHandoffActions({ cloudStore: store, useCloudState });

  // Signed-out renders symmetrical Wisle & DeepSeek cards without inline forms and triggers direct OAuth sign-in
  let accTree = h.renderTree(AccountSection, { t });
  const wisleCard = findAll(accTree, (n) => n.props['data-cloud-section'] === 'wisle')[0];
  assert.ok(wisleCard);
  assert.ok(findAll(accTree, (n) => n.props['data-cloud-section'] === 'deepseek')[0]);
  assert.ok(findAll(wisleCard, (n) => n.props['data-wisle-action'] === 'signin')[0]);
  assert.equal(findAll(wisleCard, (n) => n.type === 'input').length, 0);
  await findAll(accTree, (n) => n.props['data-deepseek-action'] === 'signin')[0].props.onClick();
  assert.equal(deepseekSignInCalls, 1);

  // Transition DeepSeek to signed in with balance + bonus balance
  deepseekSnap = {
    view: { status: 'credential-stored', attempt: null, links: { usageUrl: 'https://platform.deepseek.com/usage', topUpUrl: 'https://platform.deepseek.com/top_up' } },
    details: {
      profile: { status: 'ready', value: { id: 'ds_2', name: 'DeepSeek 用户', contact: '138****0000', avatarUrl: '' } },
      balance: { status: 'ready', value: [{ currency: 'CNY', balance: '25.50' }], bonusWallets: [{ currency: 'CNY', balance: '5.00' }] },
    },
    avatar: null,
    failed: false,
  };
  await dsStore.refresh();

  // Signed-in transition with real object shapes
  h.resetHooks();
  h.setState({
    signedIn: true,
    user: { id: 'usr_99', displayName: 'Bob', email: 'bob@wisle.test' },
    activeSpaceId: 'sp-1',
    spaces: [{ spaceId: 'sp-1', name: 'Workspace One' }],
    deviceState: { state: 'foreign', canConnect: false, deviceId: 'dev-1', reason: 'cross-account binding' },
    trustMode: { mode: 'enforce', effectiveMode: 'enforce', sealIntact: true, tamperDetected: false, lockedToEnforce: false, canDowngrade: true, canIssueStandingGrant: true, reason: null },
    standingGrants: [{ grantId: 'g-1', allowedTier: 'read-only', pathPrefixes: ['D:\\repo'], label: 'repo' }],
    tunnelConnected: true,
    activeTunnelTasks: [{ id: 't-1' }, { id: 't-2' }],
    proxyBaseUrl: 'http://127.0.0.1:41000',
  });
  await store.refreshDetails();

  // Identity reads user displayName, activeTunnelTasks array length, DeepSeek wallet balance, and collapsed advanced row
  accTree = h.renderTree(AccountSection, { t });
  assert.match(textOf(accTree), /进行中的协作任务：2/);
  assert.match(textOf(accTree), /DeepSeek 用户/);
  assert.match(textOf(accTree), /¥25\.50/);
  assert.match(textOf(accTree), /¥5\.00/);
  assert.equal(findAll(accTree, (n) => n.props['data-cloud-section'] === 'trust-grants').length, 0);

  // Notice appears for object deviceState.state === 'foreign'
  const noticeNode = h.renderTree(Notices, { openSettings: () => {}, t });
  assert.equal(noticeNode.props['data-cloud-notice'], 'foreign');

  // Foreign confirm banner is visible directly; open DisclosureRow for DevicesPanel & TrustAndGrantsPanel
  findAll(accTree, (n) => n.type === 'button' && textOf(n) === '切换到当前账号')[0].props.onClick();
  await new Promise((r) => setTimeout(r, 5));
  assert.equal(h.apiCalls.some((c) => c[0] === 'confirmForeignDevice' && c[1].action === 'replace'), true);

  // Open DisclosureRow ("高级与安全设置") to interact with devices and trust-grants
  findAll(accTree, (n) => n.props['data-cloud-advanced-toggle'] !== undefined)[0]
    .children.find((c) => c.type === 'div')
    .children.find((c) => c.type === 'button').props.onClick();
  accTree = h.renderTree(AccountSection, { t });
  assert.equal(findAll(accTree, (n) => n.props['data-cloud-section'] === 'trust-grants').length, 1);

  findAll(accTree, (n) => n.type === 'button' && textOf(n) === '移除')[0].props.onClick();
  await new Promise((r) => setTimeout(r, 5));
  assert.equal(h.apiCalls.some((c) => c[0] === 'revokeDevice' && c[1].deviceId === 'dev-1' && c[1].reason === 'revoked'), true);

  const pathInput = findAll(accTree, (n) => n.type === 'input' && n.props.placeholder === '工作区绝对路径（例如：/path/to/repo）')[0];
  pathInput.props.onChange({ target: { value: 'D:\\repo' } });
  // Verify localized SpacesPanel active tag and 2-row TrustAndGrantsPanel form grid
  accTree = h.renderTree(AccountSection, { t });
  assert.equal(findAll(accTree, (n) => textOf(n) === '当前').length >= 1, true);
  assert.ok(findAll(accTree, (n) => n.props.className === 'dshc-grantForm')[0]);
  findAll(accTree, (n) => n.type === 'button' && textOf(n) === '添加授权')[0].props.onClick();
  await new Promise((r) => setTimeout(r, 5));
  assert.equal(
    h.apiCalls.some((c) => c[0] === 'grantStanding' && c[1].scope === 'read-only' && c[1].workspacePath === 'D:\\repo'),
    true,
  );

  // Tampered/locked trustMode disables downgrade buttons and grant creation (without resetting DisclosureRow open state)
  h.setState({
    trustMode: { mode: 'observe', effectiveMode: 'enforce', sealIntact: false, tamperDetected: true, lockedToEnforce: true, canDowngrade: false, canIssueStandingGrant: false, reason: 'seal tampered' },
  });
  await store.refreshDetails();
  accTree = h.renderTree(AccountSection, { t });
  assert.equal(findAll(accTree, (n) => n.type === 'button' && textOf(n).includes('仅记录'))[0].props.disabled, true);
  assert.equal(findAll(accTree, (n) => n.type === 'button' && textOf(n) === '添加授权')[0].props.disabled, true);
  stopDs();
  dsStore.dispose();

  // ModelSyncExtras: skips deepseek-account, slim row hides scope until enabled/prompting, and global routing moves to settings.models.footer
  h.resetHooks();
  assert.equal(h.renderTree(ModelExtras, { provider: { provider: 'deepseek-account' }, t }), null);

  h.resetHooks();
  let extrasTree = h.renderTree(ModelExtras, { provider: { provider: 'deepseek-official' }, t });
  const syncSwitch = findAll(extrasTree, (n) => n.props.role === 'switch')[0];
  assert.equal(syncSwitch.props['aria-checked'], false);
  assert.equal(findAll(extrasTree, (n) => n.type === 'select' && n.props['aria-label'] === '路由策略').length, 0);
  assert.equal(findAll(extrasTree, (n) => n.type === 'select' && n.props['aria-label'] === '同步范围').length, 0);

  // Turning ON opens explicit secret form without firing setCredentialSync prematurely, and shows scope selector
  syncSwitch.props.onClick();
  assert.equal(h.apiCalls.some((c) => c[0] === 'setCredentialSync'), false);
  extrasTree = h.renderTree(ModelExtras, { provider: { provider: 'deepseek-official' }, t });
  assert.ok(findAll(extrasTree, (n) => n.props['data-cloud-secret-form'] === 'deepseek-official')[0]);
  assert.equal(findAll(extrasTree, (n) => n.type === 'select' && n.props['aria-label'] === '同步范围').length, 1);

  // Failure renders error Toast and does not falsely mark synced; the sync title exposes the ⓘ detail trigger
  assert.equal(
    findAll(extrasTree, (n) => n.props?.['aria-label'] === '关于「模型凭据同步」的说明').length,
    1,
  );
  h.failNextSync('upload rejected');
  findAll(extrasTree, (n) => n.type === 'input' && n.props.type === 'password')[0].props.onChange({ target: { value: 'sk-wisle-test' } });
  extrasTree = h.renderTree(ModelExtras, { provider: { provider: 'deepseek-official' }, t });
  findAll(extrasTree, (n) => n.type === 'button' && textOf(n) === '加密同步')[0].props.onClick();
  await new Promise((r) => setTimeout(r, 10));
  extrasTree = h.renderTree(ModelExtras, { provider: { provider: 'deepseek-official' }, t });
  assert.equal(findAll(extrasTree, (n) => n.props['data-toast-tone'] === 'error').length, 1);

  // Successful upload passes { apiKey }, revokeUpstream:false, turns switch ON and surfaces success Toast
  findAll(extrasTree, (n) => n.type === 'button' && textOf(n) === '加密同步')[0].props.onClick();
  await new Promise((r) => setTimeout(r, 10));
  extrasTree = h.renderTree(ModelExtras, { provider: { provider: 'deepseek-official' }, t });
  assert.equal(
    h.apiCalls.some((c) => c[0] === 'setCredentialSync' && c[1].enabled === true && c[1].secret?.apiKey === 'sk-wisle-test' && c[1].revokeUpstream === false),
    true,
  );
  assert.equal(findAll(extrasTree, (n) => n.props.role === 'switch')[0].props['aria-checked'], true);
  assert.equal(findAll(extrasTree, (n) => n.props['data-toast-tone'] === 'success').length, 1);

  // Unsync error must NOT show off-notice; confirmed unsync shows off-notice via success Toast
  h.failNextSync('delete failed');
  findAll(extrasTree, (n) => n.props.role === 'switch')[0].props.onClick();
  await new Promise((r) => setTimeout(r, 5));
  extrasTree = h.renderTree(ModelExtras, { provider: { provider: 'deepseek-official' }, t });
  assert.equal(findAll(extrasTree, (n) => n.props['data-toast-tone'] === 'error').length, 1);

  findAll(extrasTree, (n) => n.props.role === 'switch')[0].props.onClick();
  await new Promise((r) => setTimeout(r, 5));
  extrasTree = h.renderTree(ModelExtras, { provider: { provider: 'deepseek-official' }, t });
  assert.equal(findAll(extrasTree, (n) => n.props['data-toast-tone'] === 'success').length, 1);
  assert.match(textOf(extrasTree), /已清除云端加密副本，未影响本机及提供商原有密钥/);

  // This node supports a fixed tier order and a server fallback policy.
  h.resetHooks();
  const routingFooterTree = h.renderTree(ModelRoutingFooter, { t });
  assert.ok(findAll(routingFooterTree, (n) => n.props['data-cloud-routing-footer'] === 'true')[0]);
  const routingSelect = findAll(routingFooterTree, (n) => n.type === 'select' && n.props['aria-label'] === '路由策略')[0];
  assert.deepEqual(Array.from(routingSelect.props.options, option => option.id), ['personal-first', 'personal-no-fallback']);
  routingSelect.props.onChange('personal-no-fallback');
  await new Promise((r) => setTimeout(r, 5));
  assert.equal(
    h.apiCalls.some((c) => c[0] === 'setModelRouting' && JSON.stringify(c[1].policy.tierOrder) === JSON.stringify(['personal', 'space', 'server_default']) && c[1].policy.blockServerFallback === true),
    true,
  );

  // Session locations stay independent of the next conversation's machine selector.
  // Sidebar rows stay icon-only (zero inline text) with rich tooltips; local rows return null.
  store.recordSessionTarget('cloud:sp-1:s-hybrid', 'cloud-local-target', { deviceId: 'dev-1' });
  const unconfirmedBadge = h.renderTree(Badge, { sessionId: 'cloud:sp-1:s-box', t });
  assert.equal(textOf(unconfirmedBadge), '');
  assert.equal(unconfirmedBadge.props['data-cloud-badge'], 'cloud-unconfirmed');
  assert.equal(unconfirmedBadge.props.title, '云端 · 待确认 · 需要确认运行环境');
  store.recordSessionTarget('cloud:sp-1:s-box', 'cloud-sandbox');
  const sandboxRowBadge = h.renderTree(Badge, { sessionId: 'cloud:sp-1:s-box', t });
  assert.equal(textOf(sandboxRowBadge), '');
  assert.equal(sandboxRowBadge.props['data-cloud-badge'], 'cloud-sandbox');
  assert.equal(sandboxRowBadge.children[0].props.width, 13);
  assert.equal(sandboxRowBadge.props.title, '云端沙箱 · Workspace One');
  const hybridRowBadge = h.renderTree(Badge, { sessionId: 'cloud:sp-1:s-hybrid', t });
  assert.equal(textOf(hybridRowBadge), '');
  assert.equal(hybridRowBadge.props['data-cloud-badge'], 'cloud-local');
  assert.equal(hybridRowBadge.props.title, '云端 · 本机 · 本机执行');
  assert.equal(h.renderTree(Badge, { sessionId: 'loc-1', t }), null);
  assert.equal(h.renderTree(Badge, { sessionId: '', t }), null);

  h.resetHooks();
  h.setState({
    devicesPayload: {
      localDevices: [{ deviceId: 'dev-1', name: 'This PC', isCurrent: true, online: true }],
      serverDevices: [
        { deviceId: 'dev-1', name: 'This PC', platform: 'win32', isCurrent: true, online: true },
        { deviceId: 'dev-macbook', name: 'Studio Mac', platform: 'darwin', arch: 'arm64', online: true },
      ],
    },
  });
  await store.refreshDetails();
  let heroTree = h.renderTree(HeroTarget, { t, onOpenWorkspacePicker: () => {} });
  const heroMenu = findAll(heroTree, (n) => n.props['data-menu-open'] !== undefined)[0];
  assert.equal(heroMenu?.props?.['data-menu-list-class'], 'dshc-machineMenu');
  const triggerBtn = findAll(heroTree, (n) => n.type === 'button' && n.props['data-cloud-target-selector'] === 'true')[0];
  assert.ok(triggerBtn);
  assert.equal(triggerBtn.props.className, 'dshc-machineTrigger');
  assert.equal(triggerBtn.props['aria-expanded'], false);
  triggerBtn.props.onClick();
  heroTree = h.renderTree(HeroTarget, { t, onOpenWorkspacePicker: () => {} });
  assert.equal(findAll(heroTree, (n) => n.props['data-menu-open'] === true).length, 1);
  assert.ok(findAll(heroTree, (n) => n.props['data-menu-id'] === 'cloud-dev:dev-macbook')[0]);
  findAll(heroTree, (n) => n.props['data-menu-id'] === 'cloud-dev:dev-macbook')[0].props.onClick();
  assert.equal(store.getSnapshot().executionTarget, 'cloud-local-target');
  assert.equal(store.getSnapshot().targetDeviceId, 'dev-macbook');

  h.resetHooks();
  let handoffTree = h.renderTree(HandoffActions, { sessionId: 'cloud:sp-1:s-box', useSessions: (sel) => sel({ byId: {} }), t });
  const headerTrigger = findAll(handoffTree, (n) => n.type === 'button' && n.props['data-cloud-header-menu'] === 'true')[0];
  assert.ok(headerTrigger);
  headerTrigger.props.onClick();
  handoffTree = h.renderTree(HandoffActions, { sessionId: 'cloud:sp-1:s-box', useSessions: (sel) => sel({ byId: {} }), t });
  findAll(handoffTree, (n) => n.props['data-menu-id'] === 'transfer-to-local')[0].props.onClick();
  handoffTree = h.renderTree(HandoffActions, { sessionId: 'cloud:sp-1:s-box', useSessions: (sel) => sel({ byId: {} }), t });
  findAll(handoffTree, (n) => n.props['data-transfer-mode'] === 'live')[0].props.onClick();
  handoffTree = h.renderTree(HandoffActions, { sessionId: 'cloud:sp-1:s-box', useSessions: (sel) => sel({ byId: {} }), t });
  assert.equal(findAll(handoffTree, (n) => n.props['data-transfer-submit'] === 'true')[0].props.disabled, true);
  findAll(handoffTree, (n) => n.props['aria-label'] === '版本编号' && n.type === 'input')[0].props.onChange({ target: { value: 'hnd-1' } });
  const repoInput = findAll(handoffTree, (n) => n.type === 'input' && n.props['aria-label'] === '本地仓库文件夹')[0];
  assert.equal(repoInput.props.variant, 'form');
  repoInput.props.onChange({ target: { value: 'D:\\repo' } });
  handoffTree = h.renderTree(HandoffActions, { sessionId: 'cloud:sp-1:s-box', useSessions: (sel) => sel({ byId: {} }), t });
  await findAll(handoffTree, (n) => n.type === 'button' && textOf(n) === '恢复仓库版本')[0].props.onClick();
  assert.equal(h.apiCalls.some((c) => c[0] === 'handoffToLocal' && c[1].targetRepoPath === 'D:\\repo' && c[1].sessionId === 's-box' && c[1].snapshotId === 'hnd-1'), true);

  store.dispose();
});

test('Phase 2 UI renders third-party OAuth providers, billing summary, session bundle migration, and client reconnect', async () => {
  const h = createUiHarness({
    signedIn: false,
    officialAvailable: true,
    serverMode: 'official',
    serverOrigin: 'https://cloud.wisle.dev',
    authProviders: [
      { id: 'github', name: 'GitHub', kind: 'github' },
      { id: 'google', name: 'Google', kind: 'google' },
      { id: 'oidc', name: 'Corp OIDC', kind: 'oidc' },
    ],
    user: null,
    activeSpaceId: '',
    spaces: [],
    deviceState: { state: 'unpaired', canConnect: false, deviceId: null, reason: null },
    trustMode: { mode: 'enforce', effectiveMode: 'enforce', sealIntact: true, tamperDetected: false, lockedToEnforce: false, canDowngrade: true, canIssueStandingGrant: true, reason: null },
    standingGrants: [],
    tunnelConnected: false,
    activeTunnelTasks: [],
    proxyBaseUrl: null,
  });

  const loaded = await loadClientWithMocks(h);
  const store = createCloudStore({ cloudApi: h.cloudApi });
  await store.start();
  const useCloudState = () => store.getSnapshot();
  const t = (k, v) => translateCloud('zh', k, v);

  const AccountSection = loaded.createCloudAccountSection({ cloudStore: store, useCloudState });
  const HandoffActions = loaded.createSessionHandoffActions({ cloudStore: store, useCloudState });

  // 1) Open Private Server modal and switch to self-hosted to expose external OAuth buttons & invoke signInExternalOAuth
  let accTree = h.renderTree(AccountSection, { t });
  findAll(accTree, (n) => n.props['data-cloud-action'] === 'open-server-modal')[0].props.onClick();
  accTree = h.renderTree(AccountSection, { t });
  const modalSelfBtn = findAll(accTree, (n) => n.type === 'button' && textOf(n) === '自建服务器')[0];
  assert.ok(modalSelfBtn);
  modalSelfBtn.props.onClick();
  accTree = h.renderTree(AccountSection, { t });
  const modalOriginInput = findAll(accTree, (n) => n.type === 'input' && n.props['aria-label'] === '服务器地址')[0];
  modalOriginInput.props.onChange({ target: { value: 'https://cloud.wisle.dev' } });
  accTree = h.renderTree(AccountSection, { t });
  const githubBtn = findAll(accTree, (n) => n.type === 'button' && n.props['data-auth-provider'] === 'github')[0];
  const googleBtn = findAll(accTree, (n) => n.type === 'button' && n.props['data-auth-provider'] === 'google')[0];
  const oidcBtn = findAll(accTree, (n) => n.type === 'button' && n.props['data-auth-provider'] === 'oidc')[0];
  assert.ok(githubBtn && googleBtn && oidcBtn);
  githubBtn.props.onClick();
  await new Promise((r) => setTimeout(r, 5));
  assert.equal(
    h.apiCalls.some((c) => c[0] === 'signInExternalOAuth' && c[1].provider === 'github' && c[1].serverOrigin === 'https://cloud.wisle.dev'),
    true,
  );

  // 2) Signed-in billing card renders balance, usage/quota, and recent ledger entries
  h.resetHooks();
  h.setState({
    signedIn: true,
    user: { id: 'usr_2', displayName: 'Alice' },
    activeSpaceId: 'sp-9',
    spaces: [{ spaceId: 'sp-9', name: 'Prod Space' }],
    deviceState: { state: 'active', canConnect: true, deviceId: 'dev-9', reason: null },
    proxyBaseUrl: 'http://127.0.0.1:41999/spaces/sp-9',
    billingSummary: {
      account: {
        balanceCents: 4250,
        currency: 'USD',
        quotaLimitCents: 10000,
        usedThisPeriodCents: 1850,
        status: 'active',
      },
      items: [
        { id: 'led-1', kind: 'usage', amountCents: -150, description: 'Cloud Sandbox Run' },
      ],
    },
  });
  await store.refreshDetails();

  accTree = h.renderTree(AccountSection, { t });
  // Expand collapsed advanced DisclosureRow before checking billing summary
  findAll(accTree, (n) => n.props['data-cloud-advanced-toggle'] !== undefined)[0]
    .children.find((c) => c.type === 'div')
    .children.find((c) => c.type === 'button').props.onClick();
  accTree = h.renderTree(AccountSection, { t });
  const billingCard = findAll(accTree, (n) => n.props['data-cloud-section'] === 'billing')[0];
  assert.ok(billingCard);
  assert.match(textOf(billingCard), /\$42\.50/);
  assert.match(textOf(billingCard), /\$18\.50 \/ \$100\.00/);
  assert.match(textOf(billingCard), /Cloud Sandbox Run/);
  assert.match(textOf(billingCard), /-\$1\.50/);

  findAll(accTree, (n) => n.props['data-cloud-action'] === 'refresh-billing')[0].props.onClick();
  await new Promise((r) => setTimeout(r, 5));
  assert.equal(h.apiCalls.some((c) => c[0] === 'getBillingSummary'), true);

  // 3) Local sessions render zero header buttons; cloud actions live in contextMenus + shell.overlay host,
  // while cloud sessions keep a single compact header Menu trigger.
  h.resetHooks();
  const sharedController = loaded.createCloudSessionController({ cloudStore: store, translate: t });
  const SessionOverlayHost = loaded.createCloudSessionOverlayHost({ cloudStore: store, useCloudState, sessionController: sharedController });
  const SharedHandoffActions = loaded.createSessionHandoffActions({ cloudStore: store, useCloudState, sessionController: sharedController });
  assert.equal(
    h.renderTree(SharedHandoffActions, { sessionId: 'loc-42', useSessions: (sel) => sel({ byId: { 'loc-42': { cwd: 'D:\\repos\\demo' } } }), t }),
    null,
  );

  const sessionMenuContrib = loaded.createCloudSessionMenuContribution({
    target: 'session',
    cloudStore: store,
    controller: sharedController,
    getSessions: () => ({ list: { getSnapshot: () => ({ byId: { 'loc-42': { cwd: 'D:\\repos\\demo' } } }) } }),
    t,
  });
  const localMenuGroups = sessionMenuContrib.resolve({ sessionId: 'loc-42' });
  assert.equal(localMenuGroups.length, 1);
  assert.equal(localMenuGroups[0].label, '云端协同');
  assert.deepEqual([...localMenuGroups[0].children.map((c) => c.id)], ['switch-to-cloud', 'transfer-to-cloud', 'transfer-from-cloud']);

  // Open unified transfer modal from context menu ("更多传输选项…"), select Copy session, and export to cloud
  localMenuGroups[0].children[1].run();
  let overlayTree = h.renderTree(SessionOverlayHost, { t });
  findAll(overlayTree, (n) => n.props['data-transfer-mode'] === 'copy')[0].props.onClick();
  overlayTree = h.renderTree(SessionOverlayHost, { t });
  await findAll(overlayTree, (n) => n.props['data-transfer-submit'] === 'true')[0].props.onClick();
  assert.equal(
    h.apiCalls.some((c) => c[0] === 'exportSessionToCloud' && c[1].sessionId === 'loc-42' && c[1].spaceId === 'sp-9' && c[1].cwd === 'D:\\repos\\demo'),
    true,
  );
  overlayTree = h.renderTree(SessionOverlayHost, { t });
  const exportOk = findAll(overlayTree, (n) => n.props['data-toast-tone'] === 'success')[0];
  assert.ok(exportOk);
  assert.match(textOf(exportOk), /ses-cloud-exported-1/);

  h.failNextBundle('quota exceeded');
  localMenuGroups[0].children[1].run();
  overlayTree = h.renderTree(SessionOverlayHost, { t });
  findAll(overlayTree, (n) => n.props['data-transfer-mode'] === 'copy')[0].props.onClick();
  overlayTree = h.renderTree(SessionOverlayHost, { t });
  await findAll(overlayTree, (n) => n.props['data-transfer-submit'] === 'true')[0].props.onClick();
  overlayTree = h.renderTree(SessionOverlayHost, { t });
  const exportErr = findAll(overlayTree, (n) => n.props['data-toast-tone'] === 'error')[0];
  assert.ok(exportErr);
  assert.match(textOf(exportErr), /无法传输，请重试。/);
  sharedController.closeTransfer();

  // Open unified transfer modal on a cloud session, switch to Copy session, expand Advanced options, and import an explicit cloud session ID
  h.resetHooks();
  let cloudActions = h.renderTree(SharedHandoffActions, { sessionId: 'cloud:sp-9:ses-c9', useSessions: (sel) => sel({ byId: {} }), t });
  const cloudHeaderBtn = findAll(cloudActions, (n) => n.type === 'button' && n.props['data-cloud-header-menu'] === 'true')[0];
  assert.ok(cloudHeaderBtn);
  cloudHeaderBtn.props.onClick();
  cloudActions = h.renderTree(SharedHandoffActions, { sessionId: 'cloud:sp-9:ses-c9', useSessions: (sel) => sel({ byId: {} }), t });
  const cloudHeaderMenuItems = findAll(cloudActions, (n) => n.type === 'button' && n.props.role === 'menuitem');
  assert.deepEqual(cloudHeaderMenuItems.map((m) => m.props['data-menu-id']), ['switch-to-local', 'transfer-to-local']);
  cloudHeaderMenuItems[1].props.onClick();

  overlayTree = h.renderTree(SessionOverlayHost, { t });
  findAll(overlayTree, (n) => n.props['data-transfer-mode'] === 'copy')[0].props.onClick();
  overlayTree = h.renderTree(SessionOverlayHost, { t });
  // Expand collapsed Advanced options disclosure to edit explicit Cloud Session ID
  assert.equal(findAll(overlayTree, (n) => n.props['data-transfer-advanced'] === 'closed').length, 1);
  findAll(overlayTree, (n) => n.props['data-transfer-advanced'] === 'closed')[0]
    .children.find((c) => c.type === 'div')
    .children.find((c) => c.type === 'button').props.onClick();
  overlayTree = h.renderTree(SessionOverlayHost, { t });
  const cloudSessInput = findAll(overlayTree, (n) => n.type === 'input' && n.props['aria-label'] === '云端会话 ID（可选）')[0];
  assert.equal(cloudSessInput.props.variant, 'form');
  cloudSessInput.props.onChange({ target: { value: 'ses-remote-77' } });
  overlayTree = h.renderTree(SessionOverlayHost, { t });
  await findAll(overlayTree, (n) => n.props['data-transfer-submit'] === 'true')[0].props.onClick();
  assert.equal(
    h.apiCalls.some((c) => c[0] === 'importSessionFromCloud' && c[1].cloudSessionId === 'ses-remote-77' && c[1].spaceId === 'sp-9'),
    true,
  );

  // 4) Compiled client bundle wires ctx.get('connection').reconnect() on bootstrap
  const disposers = [];
  let reconnectCalls = 0;
  const fakeWindow = {
    shell: { cloud: h.cloudApi },
    __DSH_TRANSPORT__: { rpc: { call: async () => ({ ok: true }), open: () => (async function* () {})() } },
    __ModuleLoader__: null,
  };
  let bundleLoaded = null;
  fakeWindow.__ModuleLoader__ = { load(e) { bundleLoaded = e; } };
  const clientCode = fs.readFileSync(path.join(PLUGIN_ROOT, 'client', 'client.js'), 'utf8');
  vm.runInNewContext(clientCode, { window: fakeWindow, globalThis: fakeWindow, URL, TextDecoder, AbortController, Response, setTimeout, clearTimeout, setInterval, clearInterval, console });
  const clientMod = bundleLoaded.factory((spec) => {
    if (spec === 'react') return h.reactMock;
    if (spec === '@deepseek-ai/dsh-client-ui-primitives') return h.primitivesMock;
    throw new Error(`Unexpected require ${spec}`);
  });
  const bootCtx = {
    get(key) {
      return key === 'connection' ? { reconnect: () => { reconnectCalls += 1; } } : null;
    },
    effect(fn) {
      const cleanup = fn();
      if (typeof cleanup === 'function') disposers.push(cleanup);
      return cleanup;
    },
    locale: {
      register: () => () => undefined,
      bind: () => (k, v) => translateCloud('zh', k, v),
      subscribe: () => () => undefined,
      current: 'zh-CN',
    },
    slots: {
      specDynamic: () => ({ kind: 'list', scope: 'root' }),
      entries: () => [],
      subscribe: () => () => undefined,
      inject: (_n, f) => f(),
      register: () => () => undefined,
    },
  };
  clientMod.apply(bootCtx);
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(reconnectCalls, 1);
  disposers.forEach((d) => d());
});

test('cloud-store commits getState immediately without blocking officialAvailable on slow listAuthProviders', async () => {
  const h = createUiHarness({
    signedIn: false,
    officialAvailable: true,
    serverMode: 'official',
    serverOrigin: 'https://whaleisle.net',
    spaces: [],
    deviceState: { state: 'unpaired', canConnect: false },
  });
  let listProvidersStarted = false;
  h.cloudApi.listAuthProviders = () => {
    listProvidersStarted = true;
    return new Promise(() => {});
  };

  const store = createCloudStore({ cloudApi: h.cloudApi });
  void store.start();
  // Yield microtasks so synchronous/local getState() finishes while listAuthProviders remains pending
  await new Promise((r) => setTimeout(r, 10));

  assert.equal(listProvidersStarted, true);
  const snap = store.getSnapshot();
  assert.equal(snap.loaded, true);
  assert.equal(snap.officialAvailable, true);
  assert.equal(snap.serverMode, 'official');
  assert.equal(snap.serverOrigin, 'https://whaleisle.net');

  const clientCode = fs.readFileSync(path.join(PLUGIN_ROOT, 'client', 'client.js'), 'utf8');
  let loaded = null;
  const fakeWin = { shell: { cloud: h.cloudApi }, __ModuleLoader__: { load(e) { loaded = e; } } };
  vm.runInNewContext(clientCode, { window: fakeWin, globalThis: fakeWin, URL, TextDecoder, AbortController, Response, setTimeout, clearTimeout, console });
  const mod = loaded.factory((spec) => (spec === 'react' ? h.reactMock : h.primitivesMock));
  const AccountSection = mod.createCloudAccountSection({
    cloudStore: store,
    useCloudState: () => store.getSnapshot(),
  });
  const t = (k, v) => translateCloud('zh', k, v);
  let tree = h.renderTree(AccountSection, { t });
  findAll(tree, (n) => n.props['data-cloud-action'] === 'open-server-modal')[0].props.onClick();
  tree = h.renderTree(AccountSection, { t });
  assert.ok(findAll(tree, (n) => n.type === 'button' && textOf(n) === '官方云')[0]);
  assert.ok(findAll(tree, (n) => n.type === 'button' && textOf(n) === '自建服务器')[0]);

  store.dispose();
});

test('Subscription UI displays Free enforcement notice, redeems Pro code, computes 1C/2G & 2C/4G hours, and gates space machineSize by plan and role', async () => {
  const h = createUiHarness({
    signedIn: true,
    officialAvailable: true,
    serverMode: 'official',
    serverOrigin: 'https://whaleisle.net',
    user: { id: 'usr_sub', displayName: 'SubTester', email: 'sub@wisle.test' },
    activeSpaceId: 'sp-sub',
    spaces: [{ id: 'sp-sub', spaceId: 'sp-sub', ownerUserId: 'usr_sub', name: 'Main Space', role: 'owner', sandboxMachineSize: 's_1c2g' }],
    deviceState: { state: 'active', canConnect: true, deviceId: 'dev-sub', reason: null },
    trustMode: { mode: 'enforce', effectiveMode: 'enforce', sealIntact: true, tamperDetected: false, lockedToEnforce: false, canDowngrade: true, canIssueStandingGrant: true, reason: null },
    standingGrants: [],
    tunnelConnected: true,
    activeTunnelTasks: [],
    proxyBaseUrl: 'http://127.0.0.1:41999/spaces/sp-sub',
    billingSummary: {
      account: {
        balanceCents: 0,
        currency: 'USD',
        quotaLimitCents: null,
        usedThisPeriodCents: 0,
        status: 'active',
        subscription: {
          subscriptionId: 'sub_free',
          ownerUserId: 'usr_sub',
          planId: 'free',
          planName: 'Free',
          status: 'active',
          billingCycle: 'monthly',
          source: 'default',
          includedComputeMinutes: 0,
          usedComputeMinutes: 0,
          remainingComputeMinutes: 0,
          currentPeriodStartMs: null,
          currentPeriodEndMs: null,
          activeSandboxes: 0,
          maxConcurrentSandboxes: 0,
          allowedMachineSizes: [],
          defaultMachineSize: null,
          sandboxDiskGb: 0,
          bundleStorageGb: 0,
          allowCloudSandbox: false,
          allowHandoff: false,
          allowBundleSync: false,
          maxSyncedCredentials: 10,
          enforcementEnabled: true,
        },
      },
      items: [],
    },
  });

  const loaded = await loadClientWithMocks(h);
  const store = createCloudStore({ cloudApi: h.cloudApi });
  await store.start();
  const useCloudState = () => store.getSnapshot();
  const t = (k, v) => translateCloud('zh', k, v);
  const AccountSection = loaded.createCloudAccountSection({ cloudStore: store, useCloudState });

  let tree = h.renderTree(AccountSection, { t });
  assert.equal(textOf(findAll(tree, (n) => n.props['data-cloud-subscription'] === 'header-plan')[0]), 'Free');

  // Expand DisclosureRow to access BillingSummaryPanel subscription block
  findAll(tree, (n) => n.props['data-cloud-advanced-toggle'] !== undefined)[0]
    .children.find((c) => c.type === 'div')
    .children.find((c) => c.type === 'button').props.onClick();
  tree = h.renderTree(AccountSection, { t });

  const subPanel = findAll(tree, (n) => n.props['data-cloud-subscription'] === 'panel')[0];
  assert.ok(subPanel);
  assert.ok(findAll(subPanel, (n) => n.props['data-cloud-subscription'] === 'free-notice')[0]);
  assert.match(textOf(subPanel), /0 \/ 0 分钟/);
  assert.match(textOf(subPanel), /0 \/ 0/);
  assert.ok(findAll(subPanel, (n) => n.props['data-cloud-machine-hint'] === 'disabled')[0]);
  assert.equal(findAll(subPanel, (n) => n.props['data-cloud-machine-size'] === 's_1c2g')[0].props.disabled, true);
  assert.equal(findAll(subPanel, (n) => n.props['data-cloud-machine-size'] === 'm_2c4g')[0].props.disabled, true);

  // Failed redemption renders error Toast without shifting layout
  h.setState({ nextRedeemError: 'REDEMPTION_CODE_INVALID: 兑换码无效' });
  findAll(tree, (n) => n.props['data-cloud-input'] === 'redeem-code')[0].props.onChange({ target: { value: 'invalid' } });
  tree = h.renderTree(AccountSection, { t });
  await findAll(tree, (n) => n.props['data-cloud-action'] === 'redeem-code')[0].props.onClick();
  tree = h.renderTree(AccountSection, { t });
  const redeemErr = findAll(tree, (n) => n.props['data-toast-tone'] === 'error' && textOf(n).includes('兑换码无效'))[0];
  assert.ok(redeemErr);

  // Valid Pro code redeems, refreshes billing & state, enables machine spec selector
  findAll(tree, (n) => n.props['data-cloud-input'] === 'redeem-code')[0].props.onChange({ target: { value: 'wisle-pro-2026' } });
  tree = h.renderTree(AccountSection, { t });
  await findAll(tree, (n) => n.props['data-cloud-action'] === 'redeem-code')[0].props.onClick();
  tree = h.renderTree(AccountSection, { t });

  assert.equal(h.apiCalls.some((c) => c[0] === 'redeemSubscriptionCode' && c[1].code === 'WISLE-PRO-2026'), true);
  assert.ok(findAll(tree, (n) => n.props['data-toast-tone'] === 'success' && textOf(n).includes('Pro'))[0]);
  const proPanel = findAll(tree, (n) => n.props['data-cloud-subscription'] === 'panel')[0];
  assert.equal(textOf(findAll(proPanel, (n) => n.props['data-cloud-subscription'] === 'plan-name')[0]), 'Pro');
  assert.match(textOf(proPanel), /2025-01-01/);
  assert.match(textOf(proPanel), /18000 \/ 18000 分钟/);
  assert.match(textOf(proPanel), /1C\/2G 约 300 小时 · 2C\/4G 约 150 小时/);
  assert.match(textOf(proPanel), /0 \/ 1/);
  assert.equal(findAll(proPanel, (n) => n.props['data-cloud-subscription'] === 'free-notice').length, 0);

  const m2Btn = findAll(proPanel, (n) => n.props['data-cloud-machine-size'] === 'm_2c4g')[0];
  assert.equal(m2Btn.props.disabled, false);
  await m2Btn.props.onClick();
  tree = h.renderTree(AccountSection, { t });
  assert.equal(
    h.apiCalls.some((c) => c[0] === 'setSpaceSandboxConfig' && c[1].spaceId === 'sp-sub' && c[1].machineSize === 'm_2c4g'),
    true,
  );
  assert.equal(store.getSnapshot().spaces[0].sandboxMachineSize, 'm_2c4g');
  assert.ok(findAll(tree, (n) => n.props['data-toast-tone'] === 'success' && textOf(n).includes('2C/4G'))[0]);

  // Member role disables machine spec selector with role hint even on Pro plan
  h.setState({
    spaces: [{ id: 'sp-sub', spaceId: 'sp-sub', name: 'Main Space', role: 'member', sandboxMachineSize: 'm_2c4g', sandboxConfigAllowed: false }],
  });
  await store.refreshDetails();
  tree = h.renderTree(AccountSection, { t });
  assert.equal(findAll(tree, (n) => n.props['data-cloud-machine-size'] === 's_1c2g')[0].props.disabled, true);
  assert.match(textOf(findAll(tree, (n) => n.props['data-cloud-machine-hint'] === 'disabled')[0]), /所有者|管理员/);

  // P2-3 & P2-4: Personal-Free admin inside Pro Team Space:
  // - manual refresh passes activeSpaceId
  // - sandboxConfigAllowed: true enables machine selector even when actor is non-owner admin
  // - redeeming in non-owner team space omits spaceId & shows personal redemption hint
  h.setState({
    activeSpaceId: 'sp-team',
    spaces: [{
      id: 'sp-team',
      spaceId: 'sp-team',
      name: 'Team Pro Space',
      ownerUserId: 'usr_team_owner',
      role: 'admin',
      sandboxMachineSize: 's_1c2g',
      sandboxConfigAllowed: true,
    }],
    billingSummary: {
      account: {
        balanceCents: 0,
        currency: 'USD',
        quotaLimitCents: null,
        usedThisPeriodCents: 0,
        status: 'active',
        subscription: {
          planId: 'free',
          planName: 'Free',
          status: 'active',
          includedComputeMinutes: 0,
          usedComputeMinutes: 0,
          remainingComputeMinutes: 0,
          activeSandboxes: 0,
          maxConcurrentSandboxes: 0,
          allowedMachineSizes: [],
          defaultMachineSize: null,
          allowCloudSandbox: false,
          enforcementEnabled: true,
        },
      },
      items: [],
    },
  });
  await store.refreshDetails();
  tree = h.renderTree(AccountSection, { t });
  assert.equal(findAll(tree, (n) => n.props['data-cloud-machine-size'] === 'm_2c4g')[0].props.disabled, false);
  assert.ok(findAll(tree, (n) => n.props['data-cloud-subscription'] === 'redeem-personal-hint')[0]);

  const callLenBeforeRefresh = h.apiCalls.length;
  await findAll(tree, (n) => n.props['data-cloud-action'] === 'refresh-billing')[0].props.onClick();
  const refreshCall = h.apiCalls.slice(callLenBeforeRefresh).find((c) => c[0] === 'getBillingSummary');
  assert.equal(refreshCall?.[1]?.spaceId, 'sp-team');

  findAll(tree, (n) => n.props['data-cloud-input'] === 'redeem-code')[0].props.onChange({ target: { value: 'wisle-pro-personal' } });
  tree = h.renderTree(AccountSection, { t });
  await findAll(tree, (n) => n.props['data-cloud-action'] === 'redeem-code')[0].props.onClick();
  const teamRedeemCall = h.apiCalls.filter((c) => c[0] === 'redeemSubscriptionCode').at(-1);
  assert.equal(teamRedeemCall?.[1].code, 'WISLE-PRO-PERSONAL');
  assert.equal('spaceId' in (teamRedeemCall?.[1] || {}), false);

  // Unknown-owner Space (omits ownerUserId even if role is 'owner') also triggers personal redemption hint and omits spaceId
  h.setState({
    activeSpaceId: 'sp-unknown',
    spaces: [{
      id: 'sp-unknown',
      spaceId: 'sp-unknown',
      name: 'Unknown Owner Space',
      role: 'owner',
      sandboxMachineSize: 's_1c2g',
      sandboxConfigAllowed: true,
    }],
  });
  await store.refreshDetails();
  tree = h.renderTree(AccountSection, { t });
  assert.ok(findAll(tree, (n) => n.props['data-cloud-subscription'] === 'redeem-personal-hint')[0]);
  findAll(tree, (n) => n.props['data-cloud-input'] === 'redeem-code')[0].props.onChange({ target: { value: 'wisle-pro-unknown' } });
  tree = h.renderTree(AccountSection, { t });
  await findAll(tree, (n) => n.props['data-cloud-action'] === 'redeem-code')[0].props.onClick();
  const unknownRedeemCall = h.apiCalls.filter((c) => c[0] === 'redeemSubscriptionCode').at(-1);
  assert.equal(unknownRedeemCall?.[1].code, 'WISLE-PRO-UNKNOWN');
  assert.equal('spaceId' in (unknownRedeemCall?.[1] || {}), false);

  // P2-5: Wallet status badge renders independently from subscription status (frozen wallet + active Pro never shows "生效中" in billing header)
  const setWalletAndSubStatus = async (walletStatus, subStatus) => {
    h.setState({
      billingSummary: {
        account: {
          balanceCents: 0,
          currency: 'USD',
          quotaLimitCents: null,
          usedThisPeriodCents: 0,
          status: walletStatus,
          subscription: {
            planId: 'pro',
            planName: 'Pro',
            status: subStatus,
            includedComputeMinutes: 18000,
            usedComputeMinutes: 0,
            remainingComputeMinutes: 18000,
            activeSandboxes: 0,
            maxConcurrentSandboxes: 1,
            allowedMachineSizes: ['s_1c2g', 'm_2c4g'],
            defaultMachineSize: 's_1c2g',
            allowCloudSandbox: true,
            enforcementEnabled: true,
          },
        },
        items: [],
      },
    });
    await store.refreshDetails();
  };

  await setWalletAndSubStatus('frozen', 'active');
  tree = h.renderTree(AccountSection, { t });
  const frozenBadge = findAll(tree, (n) => n.props['data-cloud-billing'] === 'wallet-status')[0];
  assert.equal(textOf(frozenBadge), '钱包已冻结');
  assert.equal(frozenBadge.children[0]?.props['data-tag'], 'danger');
  const subStatusTag = findAll(tree, (n) => n.props['data-cloud-subscription'] === 'status')[0];
  assert.equal(textOf(subStatusTag), '生效中');
  assert.equal(subStatusTag.children[0]?.props['data-tag'], 'outline');

  const tEn = (k, v) => translateCloud('en', k, v);
  tree = h.renderTree(AccountSection, { t: tEn });
  assert.equal(textOf(findAll(tree, (n) => n.props['data-cloud-billing'] === 'wallet-status')[0]), 'Wallet frozen');
  assert.equal(textOf(findAll(tree, (n) => n.props['data-cloud-subscription'] === 'status')[0]), 'Active');

  await setWalletAndSubStatus('exhausted', 'expired');
  tree = h.renderTree(AccountSection, { t });
  const exhaustedBadge = findAll(tree, (n) => n.props['data-cloud-billing'] === 'wallet-status')[0];
  assert.equal(textOf(exhaustedBadge), '钱包余额已耗尽');
  assert.equal(exhaustedBadge.children[0]?.props['data-tag'], 'warning');
  assert.equal(findAll(tree, (n) => n.props['data-cloud-subscription'] === 'status')[0].children[0]?.props['data-tag'], 'warning');

  await setWalletAndSubStatus('suspended', 'active');
  tree = h.renderTree(AccountSection, { t });
  const suspendedBadge = findAll(tree, (n) => n.props['data-cloud-billing'] === 'wallet-status')[0];
  assert.equal(textOf(suspendedBadge), '钱包已停用');
  assert.equal(suspendedBadge.children[0]?.props['data-tag'], 'danger');

  await setWalletAndSubStatus('active', 'active');
  tree = h.renderTree(AccountSection, { t });
  const activeWalletBadge = findAll(tree, (n) => n.props['data-cloud-billing'] === 'wallet-status')[0];
  assert.equal(textOf(activeWalletBadge), '钱包正常');
  assert.equal(activeWalletBadge.children[0]?.props['data-tag'], 'outline');

  store.dispose();
});

test('cloud-store guards getBillingSummary, redeemSubscriptionCode, and setSpaceSandboxConfig against stale response races', async () => {
  /** @type {Array<(val: any) => void>} */
  const pendingResolvers = [];
  let activeSpaceId = 'sp-a';
  let currentBilling = {
    account: { balanceCents: 100, currency: 'USD', quotaLimitCents: null, usedThisPeriodCents: 0, status: 'active' },
    items: [],
  };
  let spaces = [
    { id: 'sp-a', spaceId: 'sp-a', name: 'Space A', sandboxMachineSize: 's_1c2g' },
    { id: 'sp-b', spaceId: 'sp-b', name: 'Space B', sandboxMachineSize: 's_1c2g' },
  ];
  const listeners = new Set();
  let state = {
    signedIn: true,
    serverMode: 'official',
    serverOrigin: 'https://whaleisle.net',
    user: { id: 'u1', displayName: 'Tester' },
    activeSpaceId,
    spaces,
  };

  const cloudApi = {
    async getState() { return { ...state, activeSpaceId, spaces }; },
    async listDevices() { return { localDevices: [], serverDevices: [] }; },
    async listSyncedCredentials() { return { items: [] }; },
    async getBillingSummary(opts) {
      if (opts?.spaceId === 'sp-a') {
        return await new Promise((resolve) => pendingResolvers.push(resolve));
      }
      return {
        account: {
          balanceCents: 2500,
          currency: 'USD',
          quotaLimitCents: null,
          usedThisPeriodCents: 0,
          status: 'active',
          subscription: { planId: 'max', planName: 'Max', includedComputeMinutes: 45000, remainingComputeMinutes: 45000 },
        },
        items: [],
      };
    },
    async setSpaceSandboxConfig(payload) {
      if (payload.machineSize === 'm_2c4g') {
        return await new Promise((resolve) => pendingResolvers.push(resolve));
      }
      spaces = spaces.map((sp) => (sp.id === payload.spaceId ? { ...sp, sandboxMachineSize: payload.machineSize } : sp));
      return { ok: true, spaceId: payload.spaceId, sandboxMachineSize: payload.machineSize, space: spaces.find((s) => s.id === payload.spaceId) };
    },
    async redeemSubscriptionCode() {
      return await new Promise((resolve) => pendingResolvers.push(resolve));
    },
    async signOut() {
      state = { ...state, signedIn: false, user: null, activeSpaceId: '', spaces: [] };
      for (const fn of [...listeners]) fn(state);
      return { ok: true };
    },
    onStateChanged(fn) {
      listeners.add(fn);
      return () => listeners.delete(fn);
    },
  };

  const store = createCloudStore({ cloudApi });
  const startPromise = store.start();
  while (pendingResolvers.length === 0) {
    await new Promise((r) => setTimeout(r, 5));
  }
  // Drain initial getBillingSummary for sp-a
  pendingResolvers.shift()?.(currentBilling);
  await startPromise;

  // 1) Stale getBillingSummary for sp-a finishing after switching to sp-b must not overwrite sp-b billing
  const staleBillPromise = store.getBillingSummary({ spaceId: 'sp-a' });
  activeSpaceId = 'sp-b';
  state = { ...state, activeSpaceId: 'sp-b' };
  for (const fn of [...listeners]) fn(state);
  await new Promise((r) => setTimeout(r, 15));
  assert.equal(store.getSnapshot().billingSummary?.subscription?.planId, 'max');
  assert.equal(store.getSnapshot().billingSummary?.balanceCents, 2500);

  pendingResolvers.shift()?.({
    account: {
      balanceCents: 0,
      currency: 'USD',
      quotaLimitCents: null,
      usedThisPeriodCents: 0,
      status: 'active',
      subscription: { planId: 'free', planName: 'Free', includedComputeMinutes: 0, remainingComputeMinutes: 0 },
    },
    items: [],
  });
  const staleBillRes = await staleBillPromise;
  assert.equal(staleBillRes.stale, true);
  assert.equal(store.getSnapshot().billingSummary?.subscription?.planId, 'max');
  assert.equal(store.getSnapshot().billingSummary?.balanceCents, 2500);

  // 2) Overlapping setSpaceSandboxConfig: slow m_2c4g resolving after fast s_1c2g must be ignored
  const slowSandbox = store.setSpaceSandboxConfig({ spaceId: 'sp-b', machineSize: 'm_2c4g' });
  assert.equal(store.getSnapshot().busy, true);
  const fastSandbox = await store.setSpaceSandboxConfig({ spaceId: 'sp-b', machineSize: 's_1c2g' });
  assert.equal(fastSandbox.ok, true);
  assert.equal(store.getSnapshot().spaces.find((s) => s.id === 'sp-b')?.sandboxMachineSize, 's_1c2g');
  pendingResolvers.shift()?.({
    ok: true,
    spaceId: 'sp-b',
    sandboxMachineSize: 'm_2c4g',
    space: { id: 'sp-b', sandboxMachineSize: 'm_2c4g' },
  });
  const slowSandboxRes = await slowSandbox;
  assert.equal(slowSandboxRes.stale, true);
  assert.equal(store.getSnapshot().spaces.find((s) => s.id === 'sp-b')?.sandboxMachineSize, 's_1c2g');

  // 3) Stale redeemSubscriptionCode resolving after signOut must not restore billingSummary or clear newer busy
  const slowRedeem = store.redeemSubscriptionCode({ code: 'WISLE-PRO-1' });
  assert.equal(store.getSnapshot().busy, true);
  await store.signOut();
  pendingResolvers.shift()?.({
    ok: true,
    subscription: { planId: 'pro', planName: 'Pro', includedComputeMinutes: 18000, remainingComputeMinutes: 18000 },
    redemption: { id: 'red_stale', planId: 'pro' },
  });
  const staleRedeemRes = await slowRedeem;
  assert.equal(staleRedeemRes.stale, true);
  assert.equal(store.getSnapshot().signedIn, false);
  assert.equal(store.getSnapshot().billingSummary, null);

  store.dispose();
});

test('cloud-store resets stale context on space/user/server switch, isolates personal redeem in non-owner space, and shares billingGen across refreshDetails & getBillingSummary', async () => {
  const listeners = new Set();
  /** @type {Array<(val: any) => void>} */
  const slowRefreshBilling = [];
  let state = {
    signedIn: true,
    serverMode: 'official',
    serverOrigin: 'https://srv1.wisle.test',
    user: { id: 'usr_a', displayName: 'User A' },
    activeSpaceId: 'sp-team',
    spaces: [
      { id: 'sp-team', spaceId: 'sp-team', ownerUserId: 'usr_team_owner', name: 'Shared Team Space', role: 'admin', sandboxMachineSize: 's_1c2g' },
      { id: 'sp-other', spaceId: 'sp-other', ownerUserId: 'usr_a', name: 'Personal Space', role: 'owner', sandboxMachineSize: 's_1c2g' },
    ],
  };
  let nextBillingMode = 'pro-team';
  let slowNextBilling = false;

  const makeBilling = (planId, balanceCents) => ({
    account: {
      balanceCents,
      currency: 'USD',
      quotaLimitCents: null,
      usedThisPeriodCents: 0,
      status: 'active',
      subscription: {
        subscriptionId: `sub_${planId}`,
        planId,
        planName: planId === 'max' ? 'Max' : (planId === 'pro' ? 'Pro' : 'Free'),
        includedComputeMinutes: planId === 'max' ? 45000 : (planId === 'pro' ? 18000 : 0),
        remainingComputeMinutes: planId === 'max' ? 45000 : (planId === 'pro' ? 18000 : 0),
      },
    },
    items: [],
  });

  const cloudApi = {
    async getState() { return { ...state }; },
    async listDevices() {
      return {
        localDevices: [{ deviceId: `dev-${state.user.id}`, state: 'active', isCurrent: true }],
        serverDevices: [],
      };
    },
    async listSyncedCredentials() {
      return { items: [{ id: `cred-${state.user.id}`, provider: 'openai', scope: 'personal' }] };
    },
    async getBillingSummary() {
      if (slowNextBilling) {
        slowNextBilling = false;
        return await new Promise((resolve) => slowRefreshBilling.push(resolve));
      }
      if (nextBillingMode === 'max-manual') return makeBilling('max', 4200);
      return makeBilling('pro', 1500);
    },
    async redeemSubscriptionCode() {
      return {
        ok: true,
        subscription: {
          subscriptionId: 'sub_personal_max',
          planId: 'max',
          planName: 'Max',
          includedComputeMinutes: 45000,
          remainingComputeMinutes: 45000,
        },
        redemption: { id: 'red_personal', planId: 'max' },
      };
    },
    onStateChanged(fn) {
      listeners.add(fn);
      return () => listeners.delete(fn);
    },
  };

  const store = createCloudStore({ cloudApi });
  await store.start();
  assert.equal(store.getSnapshot().billingSummary?.subscription?.planId, 'pro');
  assert.equal(store.getSnapshot().syncedCredentials.length, 1);

  // P2-2: Personal redeem inside non-owner team space must NOT overwrite shared Space billingSummary.subscription
  const redeemRes = await store.redeemSubscriptionCode({ code: 'WISLE-MAX-PERSONAL' });
  assert.equal(redeemRes.ok, true);
  assert.equal(store.getSnapshot().billingSummary?.subscription?.planId, 'pro');

  // P2-4: refreshDetails billing response older than manual getBillingSummary must not clobber newer manual billing
  slowNextBilling = true;
  const refreshPromise = store.refreshDetails();
  while (slowRefreshBilling.length === 0) {
    await new Promise((r) => setTimeout(r, 5));
  }
  nextBillingMode = 'max-manual';
  const manualRes = await store.getBillingSummary({ spaceId: 'sp-team' });
  assert.equal(manualRes.ok, true);
  assert.equal(store.getSnapshot().billingSummary?.subscription?.planId, 'max');
  assert.equal(store.getSnapshot().billingSummary?.balanceCents, 4200);

  // Slow refreshDetails resolves with stale 'pro' billing -> must be ignored
  slowRefreshBilling.shift()?.(makeBilling('pro', 1500));
  await refreshPromise;
  assert.equal(store.getSnapshot().billingSummary?.subscription?.planId, 'max');
  assert.equal(store.getSnapshot().billingSummary?.balanceCents, 4200);

  // P1-1a: Switching activeSpaceId while signed in immediately clears billingSummary, devices, and syncedCredentials
  assert.equal(store.getSnapshot().devices.length, 1);
  assert.equal(store.getSnapshot().localDevices.length, 1);
  state = { ...state, activeSpaceId: 'sp-other' };
  for (const fn of [...listeners]) fn(state);
  assert.equal(store.getSnapshot().billingSummary, null);
  assert.equal(store.getSnapshot().localDevices.length, 0);
  assert.equal(store.getSnapshot().serverDevices.length, 0);
  assert.equal(store.getSnapshot().devices.length, 0);
  assert.equal(store.getSnapshot().syncedCredentials.length, 0);

  // Allow refresh for sp-other to populate credentials/devices before testing user/server switch
  await new Promise((r) => setTimeout(r, 15));
  assert.equal(store.getSnapshot().syncedCredentials.length, 1);
  assert.equal(store.getSnapshot().devices.length, 1);

  // P1-1b: Switching userId/serverOrigin while signed in clears billingSummary, syncedCredentials, and devices immediately
  state = {
    ...state,
    serverOrigin: 'https://srv2.wisle.test',
    user: { id: 'usr_b', displayName: 'User B' },
    activeSpaceId: 'sp-b',
  };
  for (const fn of [...listeners]) fn(state);
  assert.equal(store.getSnapshot().billingSummary, null);
  assert.equal(store.getSnapshot().localDevices.length, 0);
  assert.equal(store.getSnapshot().serverDevices.length, 0);
  assert.equal(store.getSnapshot().syncedCredentials.length, 0);
  assert.equal(store.getSnapshot().devices.length, 0);

  store.dispose();
});

test('Machine Switcher renders desktop hostname while signed out, opens settings, and loads SSH remotes under dedicated group', async () => {
  const h = createUiHarness({
    signedIn: false,
    serverMode: 'official',
    spaces: [],
    devices: [],
  });
  const seenEffects = [];
  h.reactMock.useEffect = (fn, deps) => {
    const key = JSON.stringify(deps || []);
    if (!seenEffects.includes(key)) {
      seenEffects.push(key);
      fn();
    }
  };

  const openedSettings = [];
  const fetchCalls = [];
  let workspacePickCount = 0;
  const loaded = await loadClientWithMocks(h, {
    shell: {
      hostname: 'AYASE-PC',
      openSettings: (sectionId) => { openedSettings.push(sectionId); },
    },
    fetch: async (url, opts) => {
      fetchCalls.push([url, opts?.method || 'GET', opts?.body || '']);
      if (url === '/api/dsh-remote/status') {
        return {
          ok: true,
          json: async () => ({
            connected: false,
            currentId: 'ssh-prod',
            machines: [
              { id: 'ssh-prod', name: 'Prod Box', host: '10.0.0.8', port: 2222, username: 'dev', workspace: '/srv/app' },
            ],
          }),
        };
      }
      if (url === '/api/dsh-remote/current') {
        return { ok: true, json: async () => ({ ok: true }) };
      }
      return { ok: false, json: async () => ({}) };
    },
  });

  const store = loaded.createCloudStore({ cloudApi: h.cloudApi });
  await store.start();
  const useCloudState = () => store.getSnapshot();
  const HeroTarget = loaded.createHeroTargetSelector({ cloudStore: store, useCloudState });
  const t = (k, v) => translateCloud('zh', k, v);

  let tree = h.renderTree(HeroTarget, { t, onOpenWorkspacePicker: () => { workspacePickCount += 1; } });
  const btn = findAll(tree, (n) => n.type === 'button' && n.props['data-cloud-target-selector'] === 'true')[0];
  assert.ok(btn);
  assert.match(textOf(btn), /AYASE-PC/);

  btn.props.onClick();
  await new Promise((r) => setTimeout(r, 15));
  tree = h.renderTree(HeroTarget, { t, onOpenWorkspacePicker: () => { workspacePickCount += 1; } });
  assert.match(textOf(tree), /设备/);
  assert.match(textOf(tree), /未登录/);
  assert.match(textOf(tree), /本机/);
  assert.equal(findAll(tree, (n) => n.props['data-menu-id'] === 'local:open-folder').length, 0);
  assert.equal(findAll(tree, (n) => n.props['data-menu-id'] === 'cloud-this-pc').length, 0);
  assert.equal(findAll(tree, (n) => n.props['data-cloud-open-folder'] === 'true').length, 0);
  assert.equal(findAll(tree, (n) => n.props['data-menu-label'] === 'other-ssh-label').length, 1);
  const sshItem = findAll(tree, (n) => n.props['data-menu-id'] === 'ssh:ssh-prod')[0];
  assert.ok(sshItem);
  assert.equal(findAll(sshItem, (n) => n.props?.className === 'dshc-menuMeta').length, 1);
  assert.match(textOf(tree), /Prod Box/);
  assert.equal(fetchCalls.some((c) => c[0] === '/api/dsh-remote/machines'), false);
  assert.equal(fetchCalls.some((c) => c[0] === '/api/dsh-remote/status'), true);

  await findAll(tree, (n) => n.props['data-menu-id'] === 'cloud-sandbox')[0].props.onClick();
  assert.deepEqual([...openedSettings], ['account']);

  findAll(tree, (n) => n.props['data-cloud-target-selector'] === 'true')[0].props.onClick();
  tree = h.renderTree(HeroTarget, { t, onOpenWorkspacePicker: () => { workspacePickCount += 1; } });
  await findAll(tree, (n) => n.props['data-menu-id'] === 'ssh:ssh-prod')[0].props.onClick();
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(fetchCalls.some((c) => c[0] === '/api/dsh-remote/current' && c[1] === 'POST' && JSON.parse(c[2]).id === 'ssh-prod'), true);
  assert.equal(workspacePickCount, 1);

  findAll(tree, (n) => n.props['data-cloud-target-selector'] === 'true')[0].props.onClick();
  tree = h.renderTree(HeroTarget, { t, onOpenWorkspacePicker: () => { workspacePickCount += 1; } });
  await findAll(tree, (n) => n.props['data-menu-id'] === 'manage-remote')[0].props.onClick();
  assert.deepEqual(openedSettings, ['account', 'remote-workspace']);

  store.dispose();
});

test('CloudLinkedServersPanel & cloud-store support directory CRUD, one-time secret snippet, node switch, cached fallback, and secret auto-clear on user change/signOut', async () => {
  const listeners = new Set();
  let state = {
    signedIn: true,
    officialAvailable: true,
    serverMode: 'official',
    serverOrigin: 'https://whaleisle.net',
    user: { id: 'usr_fed', displayName: 'FedTester', email: 'fed@wisle.test' },
    activeSpaceId: 'sp-fed',
    spaces: [{ id: 'sp-fed', spaceId: 'sp-fed', ownerUserId: 'usr_fed', name: 'Fed Space', role: 'owner', sandboxMachineSize: 's_1c2g' }],
    deviceState: { state: 'active', canConnect: true, deviceId: 'dev-fed', reason: null },
    trustMode: { mode: 'enforce', effectiveMode: 'enforce', sealIntact: true, tamperDetected: false, lockedToEnforce: false, canDowngrade: true, canIssueStandingGrant: true, reason: null },
    standingGrants: [],
    tunnelConnected: true,
    activeTunnelTasks: [],
    proxyBaseUrl: 'http://127.0.0.1:41999/spaces/sp-fed',
  };
  let serversDb = [];
  let cachedFallback = false;
  let linkedEnabled = true;

  const h = createUiHarness(state);
  const loaded = await loadClientWithMocks(h);
  const customApi = {
    ...h.cloudApi,
    async getState() { return { ...state }; },
    async listLinkedServers() {
      h.apiCalls.push(['listLinkedServers']);
      return {
        ok: true,
        enabled: linkedEnabled,
        cached: cachedFallback,
        oidcIssuer: 'https://whaleisle.net',
        servers: serversDb,
      };
    },
    async createLinkedServer(payload) {
      h.apiCalls.push(['createLinkedServer', payload]);
      const created = {
        id: 'ls_ui_1',
        name: payload.name,
        serverOrigin: payload.serverOrigin,
        serverId: null,
        oidcProviderId: 'wisle',
        oidcClientId: 'woc_ui_1',
        redirectUri: `${payload.serverOrigin}/api/v1/auth/external/wisle/callback`,
        allowAnyWisleUser: Boolean(payload.allowAnyWisleUser),
        createdAtMs: 1000,
        updatedAtMs: 1000,
        lastUsedAtMs: null,
      };
      serversDb = [created];
      return {
        ok: true,
        server: created,
        oidcClientSecret: 'wos_ui_secret_1',
        oidcIssuer: 'https://whaleisle.net',
        oidcEnvSnippet: 'OIDC_CLIENT_ID=woc_ui_1\nOIDC_CLIENT_SECRET=wos_ui_secret_1',
      };
    },
    async updateLinkedServer(payload) {
      h.apiCalls.push(['updateLinkedServer', payload]);
      serversDb = serversDb.map((s) => (s.id === payload.id ? { ...s, ...payload } : s));
      return { ok: true, server: serversDb.find((s) => s.id === payload.id) };
    },
    async rotateLinkedServerSecret(payload) {
      h.apiCalls.push(['rotateLinkedServerSecret', payload]);
      const srv = serversDb.find((s) => s.id === payload.id);
      return {
        ok: true,
        server: srv,
        oidcClientSecret: 'wos_ui_secret_rotated',
        oidcIssuer: 'https://whaleisle.net',
        oidcEnvSnippet: 'OIDC_CLIENT_ID=woc_ui_1\nOIDC_CLIENT_SECRET=wos_ui_secret_rotated',
      };
    },
    async deleteLinkedServer(payload) {
      h.apiCalls.push(['deleteLinkedServer', payload]);
      serversDb = serversDb.filter((s) => s.id !== payload.id);
      return { ok: true, deleted: true, id: payload.id };
    },
    async switchLinkedServer(payload) {
      h.apiCalls.push(['switchLinkedServer', payload]);
      if (payload.mode === 'official') {
        state = { ...state, serverMode: 'official', serverOrigin: 'https://whaleisle.net' };
        linkedEnabled = true;
        cachedFallback = false;
      } else {
        state = { ...state, serverMode: 'self-hosted', serverOrigin: payload.serverOrigin };
        linkedEnabled = false;
        cachedFallback = true;
      }
      for (const fn of [...listeners]) fn(state);
      return { ok: true };
    },
    async signOut() {
      h.apiCalls.push(['signOut']);
      state = { ...state, signedIn: false, user: null, activeSpaceId: '', spaces: [] };
      for (const fn of [...listeners]) fn(state);
      return { ok: true };
    },
    onStateChanged(fn) {
      listeners.add(fn);
      return () => listeners.delete(fn);
    },
  };

  const store = createCloudStore({ cloudApi: customApi });
  await store.start();
  const useCloudState = () => store.getSnapshot();
  const t = (k, v) => translateCloud('zh', k, v);
  const AccountSection = loaded.createCloudAccountSection({ cloudStore: store, useCloudState });

  let tree = h.renderTree(AccountSection, { t });
  findAll(tree, (n) => n.props['data-cloud-advanced-toggle'] !== undefined)[0]
    .children.find((c) => c.type === 'div')
    .children.find((c) => c.type === 'button').props.onClick();
  tree = h.renderTree(AccountSection, { t });

  assert.ok(findAll(tree, (n) => n.props['data-linked-empty'] === 'true')[0]);
  assert.equal(textOf(findAll(tree, (n) => n.props['data-cloud-current-node-badge'])[0]), '官方云');

  // 1) Create node from inline form & inspect one-time secret snippet + dismiss
  findAll(tree, (n) => n.props['data-linked-input'] === 'name')[0].props.onChange({ target: { value: 'Tokyo VPS' } });
  findAll(tree, (n) => n.props['data-linked-input'] === 'origin')[0].props.onChange({ target: { value: 'https://tokyo.example.com' } });
  findAll(tree, (n) => n.type === 'input' && n.props.type === 'checkbox' && n.props['aria-label'] === t('account.linkedAllowAnyLabel'))[0].props.onChange({ target: { checked: true } });
  tree = h.renderTree(AccountSection, { t });
  await findAll(tree, (n) => n.props['data-linked-action'] === 'create')[0].props.onClick();
  tree = h.renderTree(AccountSection, { t });

  const createCall = h.apiCalls.find((c) => c[0] === 'createLinkedServer');
  assert.deepEqual({ ...createCall?.[1] }, { name: 'Tokyo VPS', serverOrigin: 'https://tokyo.example.com', allowAnyWisleUser: true });
  assert.match(textOf(findAll(tree, (n) => n.props['data-linked-server-snippet'] === 'true')[0]), /wos_ui_secret_1/);
  assert.ok(findAll(tree, (n) => n.props['data-linked-server-item'] === 'ls_ui_1')[0]);

  findAll(tree, (n) => n.props['data-linked-action'] === 'dismiss-secret')[0].props.onClick();
  tree = h.renderTree(AccountSection, { t });
  assert.equal(store.getSnapshot().lastLinkedServerSecret, null);
  assert.equal(findAll(tree, (n) => n.props['data-linked-server-secret'] === 'true').length, 0);

  // 2) Toggle policy & rotate secret
  await findAll(tree, (n) => n.props['data-linked-action'] === 'toggle-policy')[0].props.onClick();
  assert.equal(store.getSnapshot().linkedServers[0].allowAnyWisleUser, false);
  await findAll(tree, (n) => n.props['data-linked-action'] === 'rotate')[0].props.onClick();
  tree = h.renderTree(AccountSection, { t });
  assert.match(textOf(findAll(tree, (n) => n.props['data-linked-server-snippet'] === 'true')[0]), /wos_ui_secret_rotated/);

  // 3) Switching to self-hosted clears in-memory secret snippet & renders cached directory + "切回官方云"
  await findAll(tree, (n) => n.props['data-linked-action'] === 'connect')[0].props.onClick();
  await new Promise((r) => setTimeout(r, 15));
  assert.equal(store.getSnapshot().lastLinkedServerSecret, null);
  tree = h.renderTree(AccountSection, { t });
  assert.equal(textOf(findAll(tree, (n) => n.props['data-cloud-current-node-badge'])[0]), '已关联自建服务器');
  assert.ok(findAll(tree, (n) => n.props['data-linked-cached-hint'] === 'true')[0]);
  assert.equal(findAll(tree, (n) => n.props['data-linked-server-form'] === 'true').length, 0);
  const officialSwitchBtn = findAll(tree, (n) => n.props['data-linked-action'] === 'switch-official')[0];
  assert.ok(officialSwitchBtn);

  // 4) Switch back to official cloud -> re-enables management & delete works
  await officialSwitchBtn.props.onClick();
  await new Promise((r) => setTimeout(r, 15));
  tree = h.renderTree(AccountSection, { t });
  assert.equal(textOf(findAll(tree, (n) => n.props['data-cloud-current-node-badge'])[0]), '官方云');
  await findAll(tree, (n) => n.props['data-linked-action'] === 'delete')[0].props.onClick();
  assert.equal(store.getSnapshot().linkedServers.length, 0);

  // 5) Account switch & signOut auto-clear lastLinkedServerSecret & linkedServers
  await store.createLinkedServer({ name: 'Node 2', serverOrigin: 'https://n2.example.com', allowAnyWisleUser: false });
  assert.ok(store.getSnapshot().lastLinkedServerSecret);
  state = { ...state, user: { id: 'usr_other', displayName: 'Other' } };
  for (const fn of [...listeners]) fn(state);
  assert.equal(store.getSnapshot().lastLinkedServerSecret, null);

  await store.createLinkedServer({ name: 'Node 3', serverOrigin: 'https://n3.example.com', allowAnyWisleUser: false });
  assert.ok(store.getSnapshot().lastLinkedServerSecret);
  await store.signOut();
  assert.equal(store.getSnapshot().lastLinkedServerSecret, null);
  assert.deepEqual(store.getSnapshot().linkedServers, []);

  store.dispose();
});

test('Machine Switcher aborts SSH switch and renders error toast without opening folder picker on 404 or network failure', async () => {
  for (const mode of ['http-404', 'network-error']) {
    const h = createUiHarness({
      signedIn: true,
      serverMode: 'official',
      user: { id: 'u-ssh' },
      activeSpaceId: 'sp-ssh',
      spaces: [{ spaceId: 'sp-ssh', name: 'SSH Space' }],
      executionTarget: 'cloud-sandbox',
    });
    h.reactMock.useEffect = (fn) => { fn(); };
    let workspacePickCount = 0;
    const loaded = await loadClientWithMocks(h, {
      shell: { hostname: 'TEST-HOST' },
      fetch: async (url) => {
        if (url === '/api/dsh-remote/status') {
          return {
            ok: true,
            json: async () => ({
              connected: false,
              currentId: '',
              machines: [{ id: 'ssh-gone', name: 'Gone Box', host: '10.0.0.9', port: 22, username: 'dev' }],
            }),
          };
        }
        if (url === '/api/dsh-remote/current') {
          if (mode === 'network-error') throw new Error('connect ECONNREFUSED');
          return { ok: false, status: 404, json: async () => ({ ok: false, error: 'Machine not found' }) };
        }
        return { ok: false, status: 500, json: async () => ({}) };
      },
    });
    const store = loaded.createCloudStore({ cloudApi: h.cloudApi });
    await store.start();
    store.setExecutionTarget('cloud-sandbox');
    const useCloudState = () => store.getSnapshot();
    const HeroTarget = loaded.createHeroTargetSelector({ cloudStore: store, useCloudState });
    const t = (k, v) => translateCloud('zh', k, v);

    let tree = h.renderTree(HeroTarget, { t, onOpenWorkspacePicker: () => { workspacePickCount += 1; } });
    findAll(tree, (n) => n.props['data-cloud-target-selector'] === 'true')[0].props.onClick();
    await new Promise((r) => setTimeout(r, 15));
    tree = h.renderTree(HeroTarget, { t, onOpenWorkspacePicker: () => { workspacePickCount += 1; } });
    await findAll(tree, (n) => n.props['data-menu-id'] === 'ssh:ssh-gone')[0].props.onClick();
    await new Promise((r) => setTimeout(r, 15));

    assert.equal(workspacePickCount, 0);
    assert.equal(store.getSnapshot().executionTarget, 'cloud-sandbox');
    tree = h.renderTree(HeroTarget, { t, onOpenWorkspacePicker: () => { workspacePickCount += 1; } });
    const toastNode = findAll(tree, (n) => n.props['data-toast-tone'] === 'error')[0];
    assert.ok(toastNode, `Expected error toast for ${mode}`);
    if (mode === 'http-404') {
      assert.match(textOf(toastNode), /Machine not found/);
    } else {
      assert.match(textOf(toastNode), /ECONNREFUSED|切换远程工作区失败/);
    }
    store.dispose();
  }
});

test('Machine Switcher ignores stale SSH switch completion after user chooses another target', async () => {
  const h = createUiHarness({
    signedIn: true,
    serverMode: 'official',
    user: { id: 'u-ssh-race' },
    activeSpaceId: 'sp-ssh-race',
    spaces: [{ spaceId: 'sp-ssh-race', name: 'SSH Race Space' }],
    executionTarget: 'local',
  });
  h.reactMock.useEffect = (fn) => { fn(); };
  let workspacePickCount = 0;
  let resolveCurrentReq;
  const loaded = await loadClientWithMocks(h, {
    shell: { hostname: 'TEST-HOST' },
    fetch: async (url) => {
      if (url === '/api/dsh-remote/status') {
        return {
          ok: true,
          json: async () => ({
            connected: false,
            currentId: '',
            machines: [{ id: 'ssh-slow', name: 'Slow Box', host: '10.0.0.10', port: 22, username: 'dev' }],
          }),
        };
      }
      if (url === '/api/dsh-remote/current') {
        return await new Promise((resolve) => { resolveCurrentReq = resolve; });
      }
      return { ok: false, status: 500, json: async () => ({}) };
    },
  });
  const store = loaded.createCloudStore({ cloudApi: h.cloudApi });
  await store.start();
  const useCloudState = () => store.getSnapshot();
  const HeroTarget = loaded.createHeroTargetSelector({ cloudStore: store, useCloudState });
  const t = (k, v) => translateCloud('zh', k, v);

  let tree = h.renderTree(HeroTarget, { t, onOpenWorkspacePicker: () => { workspacePickCount += 1; } });
  findAll(tree, (n) => n.props['data-cloud-target-selector'] === 'true')[0].props.onClick();
  await new Promise((r) => setTimeout(r, 15));
  tree = h.renderTree(HeroTarget, { t, onOpenWorkspacePicker: () => { workspacePickCount += 1; } });
  const sshClickPromise = findAll(tree, (n) => n.props['data-menu-id'] === 'ssh:ssh-slow')[0].props.onClick();

  // While POST /api/dsh-remote/current is pending, user selects Cloud Sandbox
  tree = h.renderTree(HeroTarget, { t, onOpenWorkspacePicker: () => { workspacePickCount += 1; } });
  findAll(tree, (n) => n.props['data-cloud-target-selector'] === 'true')[0].props.onClick();
  tree = h.renderTree(HeroTarget, { t, onOpenWorkspacePicker: () => { workspacePickCount += 1; } });
  findAll(tree, (n) => n.props['data-menu-id'] === 'cloud-sandbox')[0].props.onClick();
  assert.equal(store.getSnapshot().executionTarget, 'cloud-sandbox');

  resolveCurrentReq({ ok: true, json: async () => ({ ok: true }) });
  await sshClickPromise;
  await new Promise((r) => setTimeout(r, 15));

  assert.equal(store.getSnapshot().executionTarget, 'cloud-sandbox');
  assert.equal(workspacePickCount, 0);
  store.dispose();
});

test('Machine Switcher rebinds blank session on cloud switch with rollback on failure and clears SSH on This PC', async () => {
  const fetchCalls = [];
  let createOutcome = { ok: true, value: 'cloud:sp-rebind:ses-cloud-1' };
  const openedSessions = [];
  const createdWorkspaces = [];

  const h = createUiHarness({
    signedIn: true,
    serverMode: 'official',
    user: { id: 'u-rebind' },
    activeSpaceId: 'sp-rebind',
    spaces: [{ spaceId: 'sp-rebind', name: 'Rebind Space' }],
    devices: [{ deviceId: 'dev-remote', name: 'Remote Box', status: 'active', online: true }],
    executionTarget: 'local',
    proxyBaseUrl: 'http://127.0.0.1:41000/spaces/sp-rebind',
  });
  h.reactMock.useEffect = (fn) => { fn(); };

  const loaded = await loadClientWithMocks(h, {
    shell: { hostname: 'MY-DESKTOP' },
    fetch: async (url, opts) => {
      fetchCalls.push([url, opts?.method || 'GET', opts?.body || '']);
      if (url === '/api/dsh-remote/status') {
        return {
          ok: true,
          json: async () => ({
            connected: true,
            machineId: 'ssh-1',
            currentId: 'ssh-1',
            host: '10.0.0.2',
            machines: [{ id: 'ssh-1', name: 'Build Host', host: '10.0.0.2', port: 22, username: 'dev' }],
          }),
        };
      }
      if (url === '/api/dsh-remote/current') {
        return { ok: true, json: async () => ({ ok: true }) };
      }
      return { ok: false, json: async () => ({}) };
    },
  });

  const store = loaded.createCloudStore({ cloudApi: h.cloudApi });
  await store.start();
  const useCloudState = () => store.getSnapshot();
  const HeroTarget = loaded.createHeroTargetSelector({
    cloudStore: store,
    useCloudState,
    getSessions: () => ({
      create: async (payload) => {
        createdWorkspaces.push(payload);
        if (!createOutcome.ok) throw new Error(createOutcome.error);
        return createOutcome.value;
      },
    }),
    getWorkspaces: () => ({
      list: { getSnapshot: () => ({ items: [{ workspaceId: 'lw-1', path: 'D:\\repo' }] }) },
    }),
    getUiWorkspace: () => ({
      openSession: (sid) => { openedSessions.push(sid); },
    }),
  });
  const t = (k, v) => translateCloud('zh', k, v);

  // 1) Switching from active blank local session to Cloud Sandbox when ClientSessions.create throws -> rolls back & shows toast.
  createOutcome = { ok: false, error: 'cloud unreachable' };
  let tree = h.renderTree(HeroTarget, { t, sessionId: 'loc-blank-1', openWithDraft: (id) => openedSessions.push(id) });
  findAll(tree, (n) => n.props['data-cloud-target-selector'] === 'true')[0].props.onClick();
  await new Promise((r) => setTimeout(r, 15));
  tree = h.renderTree(HeroTarget, { t, sessionId: 'loc-blank-1', openWithDraft: (id) => openedSessions.push(id) });
  await findAll(tree, (n) => n.props['data-menu-id'] === 'cloud-sandbox')[0].props.onClick();
  await new Promise((r) => setTimeout(r, 15));
  assert.equal(store.getSnapshot().executionTarget, 'local');
  tree = h.renderTree(HeroTarget, { t, sessionId: 'loc-blank-1', openWithDraft: (id) => openedSessions.push(id) });
  assert.match(textOf(findAll(tree, (n) => n.props['data-toast-tone'] === 'error')[0]), /cloud unreachable/);

  // 2) Switching to Cloud Sandbox when ClientSessions.create resolves only an ID -> opens once but does not fabricate an execution receipt.
  createOutcome = { ok: true, value: 'cloud:sp-rebind:ses-cloud-1' };
  findAll(tree, (n) => n.props['data-cloud-target-selector'] === 'true')[0].props.onClick();
  tree = h.renderTree(HeroTarget, { t, sessionId: 'loc-blank-1', openWithDraft: (id) => openedSessions.push(id) });
  await findAll(tree, (n) => n.props['data-menu-id'] === 'cloud-sandbox')[0].props.onClick();
  await new Promise((r) => setTimeout(r, 15));
  assert.equal(store.getSnapshot().executionTarget, 'cloud-sandbox');
  assert.deepEqual(openedSessions, ['cloud:sp-rebind:ses-cloud-1']);
  assert.equal(store.getSnapshot().sessionTargets['cloud:sp-rebind:ses-cloud-1'], 'cloud-unconfirmed');

  // 3) Selecting "This PC" clears active SSH via POST /api/dsh-remote/current { id: '' } and rebinds away from cloud session.
  createOutcome = { ok: true, value: 'loc-fresh-2' };
  findAll(tree, (n) => n.props['data-cloud-target-selector'] === 'true')[0].props.onClick();
  tree = h.renderTree(HeroTarget, { t, sessionId: 'cloud:sp-rebind:ses-cloud-1', openWithDraft: (id) => openedSessions.push(id) });
  await findAll(tree, (n) => n.props['data-menu-id'] === 'local')[0].props.onClick();
  await new Promise((r) => setTimeout(r, 15));
  assert.equal(fetchCalls.some((c) => c[0] === '/api/dsh-remote/current' && JSON.parse(c[2]).id === ''), true);
  assert.equal(store.getSnapshot().executionTarget, 'local');
  assert.equal(openedSessions.at(-1), 'loc-fresh-2');
  store.dispose();
});

test('ModelSyncExtras surfaces space-only synced credential automatically and keeps scope selector visible on switch', async () => {
  const h = createUiHarness({
    signedIn: true,
    serverMode: 'official',
    user: { id: 'u-space-sync' },
    activeSpaceId: 'sp-shared',
    spaces: [{ spaceId: 'sp-shared', name: 'Shared Space' }],
    syncedCredentials: [
      { id: 'cred-openai-space', provider: 'openai', scope: 'space', enabled: true },
    ],
  });
  const loaded = await loadClientWithMocks(h);
  const store = loaded.createCloudStore({ cloudApi: h.cloudApi });
  await store.start();
  const useCloudState = () => store.getSnapshot();
  const Extras = loaded.createModelSyncExtras({ cloudStore: store, useCloudState });
  const t = (k, v) => translateCloud('zh', k, v);

  // Space-only sync opens with scope='space', Switch checked=true, and scope selector visible.
  let tree = h.renderTree(Extras, { provider: { id: 'openai' }, t });
  const sw = findAll(tree, (n) => n.type === 'button' && n.props.role === 'switch')[0];
  assert.equal(sw.props['aria-checked'], true);
  const sel = findAll(tree, (n) => n.type === 'select')[0];
  assert.ok(sel);
  assert.equal(sel.props.value, 'space');

  // Switching selector to unsynced 'personal' keeps scope selector mounted so user can toggle back.
  sel.props.onChange('personal');
  tree = h.renderTree(Extras, { provider: { id: 'openai' }, t });
  assert.equal(findAll(tree, (n) => n.type === 'button' && n.props.role === 'switch')[0].props['aria-checked'], false);
  const selAfter = findAll(tree, (n) => n.type === 'select')[0];
  assert.ok(selAfter);
  assert.equal(selAfter.props.value, 'personal');

  // Switching back to 'space' and turning off disables the space credential.
  selAfter.props.onChange('space');
  tree = h.renderTree(Extras, { provider: { id: 'openai' }, t });
  await findAll(tree, (n) => n.type === 'button' && n.props.role === 'switch')[0].props.onClick();
  const syncCall = h.apiCalls.find((c) => c[0] === 'setCredentialSync');
  assert.equal(syncCall[1].scope, 'space');
  assert.equal(syncCall[1].enabled, false);
  assert.equal(syncCall[1].credentialId, 'cred-openai-space');
  store.dispose();
});

test('ModelSyncExtras locks upload scope when opening form before async space credential arrives', async () => {
  const h = createUiHarness({
    signedIn: true,
    serverMode: 'official',
    user: { id: 'u-lock-scope' },
    activeSpaceId: 'sp-locked',
    spaces: [{ spaceId: 'sp-locked', name: 'Locked Space' }],
    syncedCredentials: [],
  });
  const loaded = await loadClientWithMocks(h);
  const store = loaded.createCloudStore({ cloudApi: h.cloudApi });
  await store.start();
  const useCloudState = () => store.getSnapshot();
  const Extras = loaded.createModelSyncExtras({ cloudStore: store, useCloudState });
  const t = (k, v) => translateCloud('zh', k, v);

  // Open secret upload form when personal is selected and no credentials are synced yet.
  let tree = h.renderTree(Extras, { provider: { id: 'openai' }, t });
  findAll(tree, (n) => n.type === 'button' && n.props.role === 'switch')[0].props.onClick();
  tree = h.renderTree(Extras, { provider: { id: 'openai' }, t });

  // Simulate background fetch delivering a space credential while the personal upload form stays open.
  await h.cloudApi.setCredentialSync({ provider: 'openai', scope: 'space', spaceId: 'sp-locked', enabled: true, secret: { apiKey: 'sp-existing' } });
  await store.refreshDetails();
  h.apiCalls.length = 0;

  tree = h.renderTree(Extras, { provider: { id: 'openai' }, t });
  const pwInput = findAll(tree, (n) => n.type === 'input' && n.props.type === 'password')[0];
  pwInput.props.onChange('sk-personal-only');
  tree = h.renderTree(Extras, { provider: { id: 'openai' }, t });
  const submitBtn = findAll(tree, (n) => n.type === 'button' && textOf(n).includes(t('modelSync.confirmUpload')))[0];
  submitBtn.props.onClick();
  await new Promise((r) => setTimeout(r, 15));

  const uploadCall = h.apiCalls.find((c) => c[0] === 'setCredentialSync');
  assert.ok(uploadCall);
  assert.equal(uploadCall[1].scope, 'personal');
  assert.equal('spaceId' in uploadCall[1], false);
  store.dispose();
});

test('Machine Switcher verifies rebind mode/space/device and falls back legacy cloud-local-target without targetDeviceId to local', async () => {
  let mockCreateImpl = null;
  const openedSessions = [];

  const h = createUiHarness({
    signedIn: true,
    serverMode: 'official',
    user: { id: 'u-verify' },
    activeSpaceId: 'sp-main',
    spaces: [{ spaceId: 'sp-main', name: 'Main Space' }, { spaceId: 'sp-other', name: 'Other Space' }],
    devicesPayload: {
      localDevices: [],
      serverDevices: [
        { deviceId: 'dev-1', name: 'Box One', status: 'active', online: true },
        { deviceId: 'dev-2', name: 'Box Two', status: 'active', online: true },
      ],
    },
    devices: [
      { deviceId: 'dev-1', name: 'Box One', status: 'active', online: true },
      { deviceId: 'dev-2', name: 'Box Two', status: 'active', online: true },
    ],
    executionTarget: 'cloud-sandbox',
    proxyBaseUrl: 'http://127.0.0.1:41000/spaces/sp-main',
  });
  h.reactMock.useEffect = (fn) => { fn(); };

  const loaded = await loadClientWithMocks(h, {
    shell: { hostname: 'WORKSTATION' },
    fetch: async (url) => {
      if (url === '/api/dsh-remote/machines') {
        return { ok: true, json: async () => ({ currentId: '', machines: [] }) };
      }
      if (url === '/api/dsh-remote/status') {
        return { ok: true, json: async () => ({ connected: false }) };
      }
      return { ok: false, json: async () => ({}) };
    },
  });

  const store = loaded.createCloudStore({ cloudApi: h.cloudApi });
  await store.start();
  const useCloudState = () => store.getSnapshot();
  const HeroTarget = loaded.createHeroTargetSelector({
    cloudStore: store,
    useCloudState,
    getSessions: () => ({
      create: async (payload) => mockCreateImpl(payload),
    }),
    getWorkspaces: () => ({
      list: { getSnapshot: () => ({ items: [{ workspaceId: 'lw-1', path: 'D:\\repo' }] }) },
    }),
    getUiWorkspace: () => ({
      openSession: (sid) => openedSessions.push(sid),
    }),
  });
  const t = (k, v) => translateCloud('zh', k, v);

  // 1) Legacy persisted cloud-local-target without targetDeviceId smoothly falls back to local in Hero
  store.setExecutionTarget('cloud-local-target', { targetDeviceId: '' });
  let tree = h.renderTree(HeroTarget, { t, sessionId: 'loc-blank', openWithDraft: (id) => openedSessions.push(id) });
  const fallbackTrigger = findAll(tree, (n) => n.props['data-cloud-target-selector'] === 'true')[0];
  assert.equal(textOf(fallbackTrigger), 'WORKSTATION');
  const fallbackMenu = findAll(tree, (n) => n.props['data-menu-open'] !== undefined)[0];
  assert.equal(fallbackMenu.props['data-menu-selected'], 'local');

  // 2) Choosing Cloud Sandbox when transport recorded created session as cloud-local-target -> rejects,
  //    rolls back executionTarget, does NOT open session, and preserves 'cloud-local-target' in sessionTargets.
  store.setExecutionTarget('local');
  mockCreateImpl = async () => {
    store.recordSessionTarget('cloud:sp-main:ses-dev-real', 'cloud-local-target', { spaceId: 'sp-main', deviceId: 'dev-1' });
    return 'cloud:sp-main:ses-dev-real';
  };
  tree = h.renderTree(HeroTarget, { t, sessionId: 'loc-blank', openWithDraft: (id) => openedSessions.push(id) });
  findAll(tree, (n) => n.props['data-cloud-target-selector'] === 'true')[0].props.onClick();
  tree = h.renderTree(HeroTarget, { t, sessionId: 'loc-blank', openWithDraft: (id) => openedSessions.push(id) });
  await findAll(tree, (n) => n.props['data-menu-id'] === 'cloud-sandbox')[0].props.onClick();
  await new Promise((r) => setTimeout(r, 15));
  assert.equal(store.getSnapshot().executionTarget, 'local');
  assert.equal(openedSessions.includes('cloud:sp-main:ses-dev-real'), false);
  assert.equal(store.getSnapshot().sessionTargets['cloud:sp-main:ses-dev-real'], 'cloud-local-target');

  // 3) Choosing Cloud Sandbox when returned session belongs to wrong space -> rejects & rolls back.
  mockCreateImpl = async () => 'cloud:sp-other:ses-wrong-space';
  tree = h.renderTree(HeroTarget, { t, sessionId: 'loc-blank', openWithDraft: (id) => openedSessions.push(id) });
  findAll(tree, (n) => n.props['data-cloud-target-selector'] === 'true')[0].props.onClick();
  tree = h.renderTree(HeroTarget, { t, sessionId: 'loc-blank', openWithDraft: (id) => openedSessions.push(id) });
  await findAll(tree, (n) => n.props['data-menu-id'] === 'cloud-sandbox')[0].props.onClick();
  await new Promise((r) => setTimeout(r, 15));
  assert.equal(store.getSnapshot().executionTarget, 'local');
  assert.equal(openedSessions.includes('cloud:sp-other:ses-wrong-space'), false);

  // 4) Choosing remote device dev-2 when transport created dev-1 session -> rejects & rolls back without overwriting metadata.
  mockCreateImpl = async () => {
    store.recordSessionTarget('cloud:sp-main:ses-dev-1', 'cloud-local-target', { spaceId: 'sp-main', deviceId: 'dev-1' });
    return 'cloud:sp-main:ses-dev-1';
  };
  tree = h.renderTree(HeroTarget, { t, sessionId: 'loc-blank', openWithDraft: (id) => openedSessions.push(id) });
  findAll(tree, (n) => n.props['data-cloud-target-selector'] === 'true')[0].props.onClick();
  tree = h.renderTree(HeroTarget, { t, sessionId: 'loc-blank', openWithDraft: (id) => openedSessions.push(id) });
  await findAll(tree, (n) => n.props['data-menu-id'] === 'cloud-dev:dev-2')[0].props.onClick();
  await new Promise((r) => setTimeout(r, 15));
  assert.equal(store.getSnapshot().executionTarget, 'local');
  assert.equal(openedSessions.includes('cloud:sp-main:ses-dev-1'), false);
  assert.equal(store.getSnapshot().sessionTargetMeta['cloud:sp-main:ses-dev-1']?.deviceId, 'dev-1');
  store.dispose();
});

test('ModelSyncExtras rejects Space sync without activeSpaceId and binds explicit spaceId when locked', async () => {
  const listeners = new Set();
  let rawState = {
    signedIn: true,
    serverMode: 'official',
    user: { id: 'u-space-req' },
    activeSpaceId: '',
    spaces: [],
    syncedCredentials: [],
  };
  const h = createUiHarness(rawState);
  const customCloudApi = {
    ...h.cloudApi,
    async getState() { return { ...rawState }; },
    onStateChanged(fn) {
      listeners.add(fn);
      return () => listeners.delete(fn);
    },
  };
  const loaded = await loadClientWithMocks(h);
  const store = loaded.createCloudStore({ cloudApi: customCloudApi });
  await store.start();
  const useCloudState = () => store.getSnapshot();
  const Extras = loaded.createModelSyncExtras({ cloudStore: store, useCloudState });
  const t = (k, v) => translateCloud('zh', k, v);

  // 1) Open personal form first so scope Select renders, then try switching to 'space' while activeSpaceId is empty -> blocked with error toast.
  let tree = h.renderTree(Extras, { provider: { id: 'openai' }, t });
  findAll(tree, (n) => n.type === 'button' && n.props.role === 'switch')[0].props.onClick();
  tree = h.renderTree(Extras, { provider: { id: 'openai' }, t });
  findAll(tree, (n) => n.type === 'select')[0].props.onChange('space');
  tree = h.renderTree(Extras, { provider: { id: 'openai' }, t });
  assert.equal(findAll(tree, (n) => n.type === 'select')[0].props.value, 'personal');
  assert.match(textOf(findAll(tree, (n) => n.props['data-toast-tone'] === 'error')[0]), /工作区/);

  // 2) After activeSpaceId loads ('sp-first'), switching to 'space' binds 'sp-first' explicitly even if background switches activeSpaceId to 'sp-second'.
  rawState = { ...rawState, activeSpaceId: 'sp-first', spaces: [{ spaceId: 'sp-first', name: 'First' }, { spaceId: 'sp-second', name: 'Second' }] };
  for (const fn of [...listeners]) fn(rawState);
  tree = h.renderTree(Extras, { provider: { id: 'openai' }, t });
  findAll(tree, (n) => n.type === 'select')[0].props.onChange('space');
  tree = h.renderTree(Extras, { provider: { id: 'openai' }, t });
  assert.equal(findAll(tree, (n) => n.type === 'select')[0].props.value, 'space');

  rawState = { ...rawState, activeSpaceId: 'sp-second' };
  for (const fn of [...listeners]) fn(rawState);
  h.apiCalls.length = 0;
  tree = h.renderTree(Extras, { provider: { id: 'openai' }, t });
  findAll(tree, (n) => n.type === 'input' && n.props.type === 'password')[0].props.onChange('sk-space-locked');
  tree = h.renderTree(Extras, { provider: { id: 'openai' }, t });
  findAll(tree, (n) => n.type === 'button' && textOf(n).includes(t('modelSync.confirmUpload')))[0].props.onClick();
  await new Promise((r) => setTimeout(r, 15));

  const uploadCall = h.apiCalls.find((c) => c[0] === 'setCredentialSync');
  assert.ok(uploadCall);
  assert.equal(uploadCall[1].scope, 'space');
  assert.equal(uploadCall[1].spaceId, 'sp-first');
  store.dispose();
});

test('cloud-store.refreshDetails commits devices, credentials, and billing without waiting on slow listLinkedServers', async () => {
  let releaseLinked = null;
  const baseState = {
    signedIn: true,
    serverMode: 'official',
    serverOrigin: 'https://wisle.test',
    user: { id: 'u-nonblock' },
    activeSpaceId: 'sp-nb',
    spaces: [{ spaceId: 'sp-nb', name: 'NB' }],
  };
  const api = {
    async getState() { return { ...baseState }; },
    async listDevices() { return { localDevices: [], serverDevices: [{ deviceId: 'dev-fast', online: true }] }; },
    async listSyncedCredentials() { return { items: [{ id: 'cred-fast', provider: 'openai', scope: 'personal' }] }; },
    async getBillingSummary() { return { account: { balanceCents: 777, currency: 'USD', status: 'active' }, items: [] }; },
    listLinkedServers() {
      return new Promise((resolve) => { releaseLinked = resolve; });
    },
  };
  const store = createCloudStore({ cloudApi: api });
  await store.start();
  assert.equal(store.getSnapshot().devices.length, 1);
  assert.equal(store.getSnapshot().syncedCredentials.length, 1);
  assert.equal(store.getSnapshot().billingSummary?.balanceCents, 777);
  assert.deepEqual(store.getSnapshot().linkedServers, []);

  releaseLinked({
    ok: true,
    enabled: true,
    cached: false,
    oidcIssuer: 'https://wisle.test',
    servers: [{
      id: 'ls-slow',
      name: 'Slow Node',
      serverOrigin: 'https://slow.example.com',
      oidcProviderId: 'wisle',
      oidcClientId: 'woc-slow',
      redirectUri: 'https://slow.example.com/cb',
      allowAnyWisleUser: false,
      createdAtMs: 1,
      updatedAtMs: 1,
    }],
  });
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(store.getSnapshot().linkedServers.length, 1);
  assert.equal(store.getSnapshot().linkedServers[0].id, 'ls-slow');
  store.dispose();
});

test('CloudAccountSection surfaces broken/tombstone/orphaned diagnosis directly on WisleAccountCard and repairs via repairDevice', async () => {
  const h = createUiHarness({
    signedIn: true,
    user: { id: 'usr_1', displayName: 'Alice', email: 'alice@wisle.test' },
    activeSpaceId: 'sp-1',
    spaces: [{ spaceId: 'sp-1', name: 'Personal' }],
    deviceState: { state: 'broken', canConnect: false, deviceId: 'dev-broken', reason: 'unauthorized' },
    tunnelConnected: false,
  });
  const loaded = await loadClientWithMocks(h);
  const store = createCloudStore({ cloudApi: h.cloudApi });
  await store.start();
  const useCloudState = () => store.getSnapshot();
  const Notices = loaded.createCloudNotices({ useCloudState });
  const AccountSection = loaded.createCloudAccountSection({ cloudStore: store, useCloudState });
  const t = (key, vars) => translateCloud('zh', key, vars);

  // Notice card renders broken warning with specific reason and details button opens account settings
  let openedSection = null;
  const noticeNode = h.renderTree(Notices, { openSettings: (sec) => { openedSection = sec; }, t });
  assert.equal(noticeNode.props['data-cloud-notice'], 'broken');
  assert.match(textOf(noticeNode), /本机连接凭据异常/);
  assert.match(textOf(noticeNode), /服务器拒绝了本机设备凭据/);
  const detailsBtn = findAll(noticeNode, (n) => n.props?.['data-cloud-notice-action'] === 'details')[0];
  assert.ok(detailsBtn, 'expected details button on CloudNotices');
  detailsBtn.props.onClick();
  assert.equal(openedSection, 'account');

  // Account page immediately surfaces broken diagnosis + repair button without expanding advanced row
  h.resetHooks();
  let accTree = h.renderTree(AccountSection, { t });
  const wisleCard = findAll(accTree, (n) => n.props['data-cloud-section'] === 'wisle')[0];
  assert.match(wisleCard.props.className, /dshc-cardWarn/);
  const brokenBanner = findAll(wisleCard, (n) => n.props['data-cloud-device-banner'] === 'broken')[0];
  assert.ok(brokenBanner, 'expected top-level broken device banner on WisleAccountCard');
  assert.match(textOf(brokenBanner), /服务器拒绝了本机设备凭据/);
  const repairBtn = findAll(brokenBanner, (n) => n.props['data-cloud-action'] === 'repair-device')[0];
  assert.ok(repairBtn, 'expected repair-device action button');
  repairBtn.props.onClick();
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(h.apiCalls.some((c) => c[0] === 'repairDevice' && c[1].spaceId === 'sp-1' && c[1].confirmed === true), true);

  // After repair succeeds, banner disappears and notice clears
  h.resetHooks();
  accTree = h.renderTree(AccountSection, { t });
  assert.equal(findAll(accTree, (n) => n.props['data-cloud-device-banner'] !== undefined).length, 0);
  assert.equal(h.renderTree(Notices, { openSettings: () => {}, t }), null);

  // Tombstone and orphaned states also render top-level recovery banners
  h.setState({ deviceState: { state: 'tombstone', canConnect: false, deviceId: 'dev-revoked', reason: 'revoked' }, tunnelConnected: false });
  await store.refreshDetails();
  h.resetHooks();
  accTree = h.renderTree(AccountSection, { t });
  assert.ok(findAll(accTree, (n) => n.props['data-cloud-device-banner'] === 'tombstone')[0]);
  assert.match(textOf(accTree), /重新配对/);

  h.setState({ deviceState: { state: 'orphaned', canConnect: false, deviceId: 'dev-orphan', reason: 'device-not-found' }, tunnelConnected: false });
  await store.refreshDetails();
  h.resetHooks();
  accTree = h.renderTree(AccountSection, { t });
  assert.ok(findAll(accTree, (n) => n.props['data-cloud-device-banner'] === 'orphaned')[0]);
  assert.match(textOf(accTree), /重新注册本机/);

  store.dispose();
});

test('HeroTargetSelector omits workspace directory names and renders Capy-style session environment popup in active conversations', async () => {
  const openedSettings = [];
  const handoffCalls = [];
  const exportCalls = [];
  const importCalls = [];
  const panelCalls = [];

  const h = createUiHarness({
    signedIn: true,
    serverMode: 'official',
    user: { id: 'u-env', displayName: 'EnvUser' },
    activeSpaceId: 'sp-1',
    spaces: [{ spaceId: 'sp-1', name: 'Space One' }],
    deviceState: { state: 'active', canConnect: true, deviceId: 'dev-pc', reason: null },
    devicesPayload: {
      localDevices: [{ deviceId: 'dev-pc', name: 'AYASE', isCurrent: true, online: true }],
      serverDevices: [
        { deviceId: 'dev-pc', name: 'AYASE', platform: 'win32', isCurrent: true, online: true },
        { deviceId: 'dev-mac-online', name: 'Mac Studio', platform: 'darwin', status: 'active', online: true },
        { deviceId: 'dev-linux-off', name: 'Build Box', platform: 'linux', status: 'offline', online: false },
      ],
    },
    executionTarget: 'cloud-sandbox',
    tunnelConnected: true,
    proxyBaseUrl: 'http://127.0.0.1:41000/spaces/sp-1',
  });
  h.reactMock.useEffect = (fn) => { fn(); };

  const loaded = await loadClientWithMocks(h, {
    shell: {
      hostname: 'AYASE',
      openSettings: (sec) => { openedSettings.push(sec); },
    },
  });
  const store = loaded.createCloudStore({ cloudApi: h.cloudApi });
  await store.start();
  store.setExecutionTarget('cloud-sandbox');
  store.recordSessionTarget('cloud:sp-1:ses-1', 'cloud-sandbox');
  store.recordSessionTarget('cloud:sp-1:ses-local-pc', 'cloud-local-target', { spaceId: 'sp-1', deviceId: 'dev-pc' });
  store.recordSessionTarget('cloud:sp-1:ses-mac', 'cloud-local-target', { spaceId: 'sp-1', deviceId: 'dev-mac-online' });
  store.recordSessionTarget('cloud:sp-1:ses-off', 'cloud-local-target', { spaceId: 'sp-1', deviceId: 'dev-linux-off' });
  store.recordSessionTarget('cloud:sp-1:ses-unknown', 'cloud-local-target', { spaceId: 'sp-1', deviceId: 'dev-missing' });

  const t = (k, v) => translateCloud('zh', k, v);
  const locationProps = { useCloudState: () => store.getSnapshot() };
  const row = loaded.createSessionRowBadge(locationProps);
  const tab = loaded.createSessionRowBadge({ ...locationProps, tab: true });
  assert.equal(h.renderTree(row, { sessionId: 'loc-1', t }), null);
  assert.equal(h.renderTree(tab, { sessionId: 'loc-1', t }).props.title, '本地 · AYASE');
  for (const component of [row, tab]) {
    assert.equal(h.renderTree(component, { sessionId: 'cloud:sp-1:ses-1', t }).props.title, '云端沙箱 · Space One');
    assert.equal(h.renderTree(component, { sessionId: 'cloud:sp-1:ses-mac', t }).props.title, '云端 · 设备 · Mac Studio');
  }

  const transferCalls = [];
  const sessionController = {
    openTransfer: (arg) => { transferCalls.push(arg); },
  };
  const workspacesSnap = {
    items: [
      { workspaceId: 'ws-1', title: 'MyAwesomeRepo', path: 'D:\\repos\\MyAwesomeRepo', sessionIds: ['loc-1', 'cloud:sp-1:ses-1'] },
    ],
  };
  const sessionsSnap = {
    byId: {
      'loc-1': { cwd: 'D:\\repos\\MyAwesomeRepo', presentation: { workingDirectory: 'D:\\repos\\MyAwesomeRepo' } },
      'cloud:sp-1:ses-1': { cwd: '/workspace/MyAwesomeRepo' },
    },
  };
  const HeroTarget = loaded.createHeroTargetSelector({
    cloudStore: store,
    useCloudState: () => store.getSnapshot(),
    sessionController,
    getWorkspaces: () => ({ list: { getSnapshot: () => workspacesSnap, subscribe: () => () => {} } }),
    getSessions: () => ({ list: { getSnapshot: () => sessionsSnap, subscribe: () => () => {} } }),
  });
  // 1) Hero does NOT append workspace name and does NOT include session transfer items even when sessionId & sessionController exist
  h.resetHooks();
  let heroTree = h.renderTree(HeroTarget, { t, sessionId: 'loc-1', variant: 'hero' });
  let triggerBtn = findAll(heroTree, (n) => n.type === 'button' && n.props['data-cloud-target-selector'] === 'true')[0];
  assert.equal(textOf(triggerBtn), '云端');
  assert.equal(textOf(triggerBtn).includes('MyAwesomeRepo'), false);
  triggerBtn.props.onClick();
  heroTree = h.renderTree(HeroTarget, { t, sessionId: 'loc-1', variant: 'hero' });
  assert.equal(findAll(heroTree, (n) => n.props['data-menu-label'] === 'machine-label').length, 1);
  assert.equal(findAll(heroTree, (n) => n.props['data-menu-id'] === 'session:transfer-to-cloud').length, 0);
  assert.equal(findAll(heroTree, (n) => n.props['data-menu-id'] === 'session:transfer-to-local').length, 0);

  // 2) Active local conversation (sessionId: 'loc-1', variant: 'composer') ignores global executionTarget ('cloud-sandbox')
  h.resetHooks();
  let localTree = h.renderTree(HeroTarget, { t, sessionId: 'loc-1', variant: 'composer' });
  triggerBtn = findAll(localTree, (n) => n.type === 'button' && n.props['data-cloud-target-selector'] === 'true')[0];
  assert.equal(textOf(triggerBtn), 'AYASE');
  assert.equal(textOf(triggerBtn).includes('MyAwesomeRepo'), false);
  assert.ok(findAll(triggerBtn, (n) => n.props.className === 'dshc-machineDot dshc-machineDotOnline')[0]);

  triggerBtn.props.onClick();
  localTree = h.renderTree(HeroTarget, { t, sessionId: 'loc-1', variant: 'composer' });
  const localMenu = findAll(localTree, (n) => n.props['data-menu-open'] === true)[0];
  assert.ok(localMenu);
  assert.equal(localMenu.props['data-menu-selected'], undefined);
  const localHeader = findAll(localTree, (n) => n.props['data-session-env-header'] === 'true')[0];
  assert.ok(localHeader);
  assert.equal(textOf(findAll(localHeader, (n) => n.props.className === 'dshc-sessionEnvTitle')[0]), 'AYASE');
  assert.equal(textOf(findAll(localHeader, (n) => n.props.className === 'dshc-sessionEnvSub')[0]), '本地工作区');
  assert.equal(findAll(localHeader, (n) => n.props.className === 'dshc-locationHint').length, 0);
  assert.ok(findAll(localHeader, (n) => n.props.className === 'dshc-machineDot dshc-machineDotOnline')[0]);

  assert.equal(findAll(localTree, (n) => n.props['data-menu-label'] === 'machine-label').length, 0);
  assert.equal(findAll(localTree, (n) => n.props['data-menu-id'] === 'cloud-sandbox').length, 0);
  assert.equal(findAll(localTree, (n) => n.props['data-menu-id'] === 'local').length, 0);
  assert.equal(findAll(localTree, (n) => n.props['data-menu-id'] === 'local:open-folder').length, 0);
  assert.equal(findAll(localTree, (n) => n.props['data-menu-id'] === 'other-devices').length, 0);

  const localMenuItems = findAll(localTree, (n) => n.type === 'button' && n.props.role === 'menuitem');
  assert.deepEqual(localMenuItems.map((m) => m.props['data-menu-id']), ['session:transfer-to-cloud']);
  assert.deepEqual(localMenuItems.map((m) => textOf(m)), ['移到云端']);

  localMenuItems[0].props.onClick();
  assert.deepEqual({ ...transferCalls.at(-1) }, { direction: 'toCloud', sessionId: 'loc-1', cwd: 'D:\\repos\\MyAwesomeRepo', title: '' });

  // 3) Active cloud sandbox conversation ignores global executionTarget ('local')
  store.setExecutionTarget('local');
  h.resetHooks();
  let cloudTree = h.renderTree(HeroTarget, { t, sessionId: 'cloud:sp-1:ses-1', variant: 'composer' });
  triggerBtn = findAll(cloudTree, (n) => n.type === 'button' && n.props['data-cloud-target-selector'] === 'true')[0];
  assert.equal(textOf(triggerBtn), '云端');
  assert.equal(textOf(triggerBtn).includes('MyAwesomeRepo'), false);
  assert.ok(findAll(triggerBtn, (n) => n.props.className === 'dshc-machineDot dshc-machineDotCloud')[0]);

  triggerBtn.props.onClick();
  cloudTree = h.renderTree(HeroTarget, { t, sessionId: 'cloud:sp-1:ses-1', variant: 'composer' });
  const cloudMenu = findAll(cloudTree, (n) => n.props['data-menu-open'] === true)[0];
  assert.equal(cloudMenu.props['data-menu-selected'], undefined);
  const cloudHeader = findAll(cloudTree, (n) => n.props['data-session-env-header'] === 'true')[0];
  assert.equal(textOf(findAll(cloudHeader, (n) => n.props.className === 'dshc-sessionEnvTitle')[0]), '云端');
  assert.equal(textOf(findAll(cloudHeader, (n) => n.props.className === 'dshc-sessionEnvSub')[0]), '云端沙箱');
  assert.equal(findAll(cloudHeader, (n) => n.props.className === 'dshc-locationHint').length, 0);
  assert.ok(findAll(cloudHeader, (n) => n.props.className === 'dshc-machineDot dshc-machineDotCloud')[0]);

  const cloudMenuItems = findAll(cloudTree, (n) => n.type === 'button' && n.props.role === 'menuitem');
  assert.deepEqual(cloudMenuItems.map((m) => m.props['data-menu-id']), ['session:transfer-to-local']);
  assert.deepEqual(cloudMenuItems.map((m) => textOf(m)), ['移回本机']);

  cloudMenuItems[0].props.onClick();
  assert.deepEqual({ ...transferCalls.at(-1) }, { direction: 'toLocal', sessionId: 'cloud:sp-1:ses-1', cwd: '/workspace/MyAwesomeRepo' });

  // 4) Active cloud-local conversations resolve current PC, remote online/offline device, and fallback
  h.resetHooks();
  let pcHybridTree = h.renderTree(HeroTarget, { t, sessionId: 'cloud:sp-1:ses-local-pc', variant: 'composer' });
  let pcBtn = findAll(pcHybridTree, (n) => n.type === 'button' && n.props['data-cloud-target-selector'] === 'true')[0];
  assert.equal(textOf(pcBtn), 'AYASE');
  assert.ok(findAll(pcBtn, (n) => n.props.className === 'dshc-machineDot dshc-machineDotOnline')[0]);
  pcBtn.props.onClick();
  pcHybridTree = h.renderTree(HeroTarget, { t, sessionId: 'cloud:sp-1:ses-local-pc', variant: 'composer' });
  const pcHeader = findAll(pcHybridTree, (n) => n.props['data-session-env-header'] === 'true')[0];
  assert.equal(textOf(findAll(pcHeader, (n) => n.props.className === 'dshc-sessionEnvTitle')[0]), 'AYASE');
  assert.equal(textOf(findAll(pcHeader, (n) => n.props.className === 'dshc-sessionEnvSub')[0]), '云端 · 本机');
  assert.equal(findAll(pcHeader, (n) => n.props.className === 'dshc-locationHint').length, 0);

  h.resetHooks();
  let macHybridTree = h.renderTree(HeroTarget, { t, sessionId: 'cloud:sp-1:ses-mac', variant: 'composer' });
  let macBtn = findAll(macHybridTree, (n) => n.type === 'button' && n.props['data-cloud-target-selector'] === 'true')[0];
  assert.equal(textOf(macBtn), 'Mac Studio');
  assert.ok(findAll(macBtn, (n) => n.props.className === 'dshc-machineDot dshc-machineDotOnline')[0]);

  h.resetHooks();
  let offHybridTree = h.renderTree(HeroTarget, { t, sessionId: 'cloud:sp-1:ses-off', variant: 'composer' });
  let offBtn = findAll(offHybridTree, (n) => n.type === 'button' && n.props['data-cloud-target-selector'] === 'true')[0];
  assert.equal(textOf(offBtn), 'Build Box');
  assert.ok(findAll(offBtn, (n) => n.props.className === 'dshc-machineDot')[0]);
  offBtn.props.onClick();
  offHybridTree = h.renderTree(HeroTarget, { t, sessionId: 'cloud:sp-1:ses-off', variant: 'composer' });
  const offHeader = findAll(offHybridTree, (n) => n.props['data-session-env-header'] === 'true')[0];
  assert.equal(textOf(findAll(offHeader, (n) => n.props.className === 'dshc-locationHint')[0]), '设备离线');

  h.resetHooks();
  let unknownHybridTree = h.renderTree(HeroTarget, { t, sessionId: 'cloud:sp-1:ses-unknown', variant: 'composer' });
  let unknownBtn = findAll(unknownHybridTree, (n) => n.type === 'button' && n.props['data-cloud-target-selector'] === 'true')[0];
  assert.equal(textOf(unknownBtn), 'dev-missing');
  assert.ok(findAll(unknownBtn, (n) => n.props.className === 'dshc-machineDot')[0]);
  unknownBtn.props.onClick();
  unknownHybridTree = h.renderTree(HeroTarget, { t, sessionId: 'cloud:sp-1:ses-unknown', variant: 'composer' });
  const unknownHeader = findAll(unknownHybridTree, (n) => n.props['data-session-env-header'] === 'true')[0];
  assert.equal(textOf(findAll(unknownHeader, (n) => n.props.className === 'dshc-locationHint')[0]), '设备已移除');

  // 5) Signed-out active conversation shows "切换到云端" + "未登录" and opens account settings on click
  await store.signOut();
  h.resetHooks();
  let signedOutTree = h.renderTree(HeroTarget, { t, sessionId: 'loc-1', variant: 'composer' });
  triggerBtn = findAll(signedOutTree, (n) => n.type === 'button' && n.props['data-cloud-target-selector'] === 'true')[0];
  assert.equal(textOf(triggerBtn), 'AYASE');
  triggerBtn.props.onClick();
  signedOutTree = h.renderTree(HeroTarget, { t, sessionId: 'loc-1', variant: 'composer' });
  const signedOutItems = findAll(signedOutTree, (n) => n.type === 'button' && n.props.role === 'menuitem');
  assert.deepEqual(signedOutItems.map((m) => m.props['data-menu-id']), ['session:signin-to-cloud']);
  assert.match(textOf(signedOutItems[0]), /登录以移到云端/);
  assert.match(textOf(signedOutItems[0]), /未登录/);
  await signedOutItems[0].props.onClick();
  assert.deepEqual([...openedSettings], ['account']);

  // 6) Verify English translations for new sessionEnv keys
  const tEn = (k, v) => translateCloud('en', k, v);
  assert.equal(tEn('sessionEnv.localSubtitle'), 'Local workspace');
  assert.equal(tEn('sessionEnv.sshSubtitle'), 'SSH remote');
  assert.equal(tEn('sessionEnv.cloudSandboxSubtitle'), 'Cloud sandbox');
  assert.equal(tEn('sessionEnv.cloudLocalSubtitle'), 'Cloud · Local');
  assert.equal(tEn('sessionEnv.moveToCloud'), 'Transfer to cloud…');
  assert.equal(tEn('sessionEnv.moveToLocal'), 'Retrieve from cloud…');

  store.dispose();
});

test('Flattened menu promotes Open folder… to peer menuitem, unifies SessionTransferModal with Browse/empty-space/error guards, and resolves active SSH hosts', async () => {
  const h = createUiHarness({
    signedIn: true,
    serverMode: 'official',
    user: { id: 'u-transfer', displayName: 'Alex' },
    activeSpaceId: '',
    spaces: [],
    deviceState: { state: 'active', canConnect: true, deviceId: 'dev-1', reason: null },
  });
  h.reactMock.useEffect = (fn) => { fn(); };
  h.primitivesMock.IconServerOutline16 = (p) => h.reactMock.createElement('span', { 'data-icon': 'server', size: p.size });

  let handoffResponse = { ok: false };
  h.cloudApi.handoffToCloud = async (payload) => {
    h.apiCalls.push(['handoffToCloud', payload]);
    return handoffResponse;
  };

  const fetchCalls = [];
  const sshMirrorCwd = '/work/remote-workspaces/ssh-gpu-1/app';
  const fakeFetch = async (url) => {
    fetchCalls.push(url);
    if (url === '/api/dsh-remote/status') {
      return {
        ok: true,
        json: async () => ({
          connected: true,
          machineId: 'ssh-gpu-1',
          currentId: 'ssh-gpu-1',
          host: '10.0.0.8',
          machines: [{ id: 'ssh-gpu-1', name: 'prod-gpu-01', host: '10.0.0.8', username: 'alex' }],
        }),
      };
    }
    if (url === '/api/dsh-remote/resolve-mirror?local=' + encodeURIComponent(sshMirrorCwd)) {
      return { ok: true, json: async () => ({ mode: 'remote', host: 'prod-gpu-01' }) };
    }
    return { ok: false, json: async () => null };
  };

  const loaded = await loadClientWithMocks(h, {
    shell: { hostname: 'dev-macbook' },
    fetch: fakeFetch,
  });
  const store = loaded.createCloudStore({ cloudApi: h.cloudApi });
  await store.start();
  const useCloudState = () => store.getSnapshot();
  const tEn = (k, v) => translateCloud('en', k, v);
  const tZh = (k, v) => translateCloud('zh', k, v);

  // 1) Blank draft menu keeps only clean mutually-exclusive targets (local, cloud-sandbox, other-devices) without open-folder or cloud-this-pc
  const controller = loaded.createCloudSessionController({ cloudStore: store, translate: tEn });
  const sessionsSnap = { byId: { 'loc-ssh-1': { cwd: sshMirrorCwd }, 'loc-missing-cwd': {} } };
  const HeroTarget = loaded.createHeroTargetSelector({
    cloudStore: store,
    useCloudState,
    sessionController: controller,
    getSessions: () => ({ list: { getSnapshot: () => sessionsSnap, subscribe: () => () => {} } }),
  });
  let heroTree = h.renderTree(HeroTarget, { t: tEn, variant: 'hero' });
  findAll(heroTree, (n) => n.props['data-cloud-target-selector'] === 'true')[0].props.onClick();
  heroTree = h.renderTree(HeroTarget, { t: tEn, variant: 'hero' });
  const topItems = findAll(heroTree, (n) => n.type === 'button' && n.props.role === 'menuitem');
  assert.equal(topItems.some((m) => m.props['data-menu-id'] === 'local:open-folder'), false);
  assert.equal(topItems.some((m) => m.props['data-menu-id'] === 'cloud-this-pc'), false);
  assert.equal(topItems.findIndex((m) => m.props['data-menu-id'] === 'local'), 0);
  assert.equal(topItems.findIndex((m) => m.props['data-menu-id'] === 'cloud-sandbox'), 1);
  assert.equal(topItems.findIndex((m) => m.props['data-menu-id'] === 'other-devices'), 2);
  for (const item of topItems) {
    const nestedInteractive = findAll(item, (n) => n !== item && (n.type === 'button' || n.props?.role === 'button'));
    assert.equal(nestedInteractive.length, 0);
  }

  // 2) Active non-cloud conversation reuses RemoteHostRegistry singleton with 0 new fetches and shows SSH server icon, host name, and SSH remote workspace subtitle
  fetchCalls.length = 0;
  h.resetHooks();
  let sshTree = h.renderTree(HeroTarget, { t: tEn, sessionId: 'loc-ssh-1', variant: 'composer' });
  await new Promise((r) => setTimeout(r, 15));
  assert.equal(fetchCalls.includes('/api/dsh-remote/machines'), false);
  assert.equal(fetchCalls.includes('/api/dsh-remote/status'), false);
  sshTree = h.renderTree(HeroTarget, { t: tEn, sessionId: 'loc-ssh-1', variant: 'composer' });
  const sshTrigger = findAll(sshTree, (n) => n.props['data-cloud-target-selector'] === 'true')[0];
  assert.equal(textOf(sshTrigger), 'prod-gpu-01');
  assert.equal(findAll(sshTrigger, (n) => n.props['data-icon'] === 'server').length, 1);
  sshTrigger.props.onClick();
  sshTree = h.renderTree(HeroTarget, { t: tEn, sessionId: 'loc-ssh-1', variant: 'composer' });
  const sshHeader = findAll(sshTree, (n) => n.props['data-session-env-header'] === 'true')[0];
  assert.equal(textOf(findAll(sshHeader, (n) => n.props.className === 'dshc-sessionEnvTitle')[0]), 'prod-gpu-01');
  assert.equal(textOf(findAll(sshHeader, (n) => n.props.className === 'dshc-sessionEnvSub')[0]), 'SSH remote');
  assert.equal(findAll(sshHeader, (n) => n.props.className === 'dshc-locationHint').length, 0);

  // Active conversation with missing cwd must NOT inherit the active SSH machine.
  h.resetHooks();
  const missingCwdTree = h.renderTree(HeroTarget, { t: tEn, sessionId: 'loc-missing-cwd', variant: 'composer' });
  const missingCwdTrigger = findAll(missingCwdTree, (n) => n.props['data-cloud-target-selector'] === 'true')[0];
  assert.equal(textOf(missingCwdTrigger), 'dev-macbook');
  assert.equal(findAll(missingCwdTrigger, (n) => n.props['data-icon'] === 'server').length, 0);

  // 3) Opening SessionTransferModal with empty activeSpaceId disables submit button, shows inline warning, and Browse… fills repo path
  let pickedPath = '/Users/alex/repos/wisle-app';
  const OverlayHost = loaded.createCloudSessionOverlayHost({
    useCloudState,
    sessionController: controller,
    getUiWorkspace: () => ({ selectDirectory: async () => pickedPath }),
  });
  h.resetHooks();
  controller.openTransfer({ direction: 'toCloud', mode: 'live', sessionId: 'loc-ssh-1', cwd: '' });
  let modalTree = h.renderTree(OverlayHost, { t: tEn });
  assert.equal(findAll(modalTree, (n) => n.props['data-transfer-no-space'] === 'true').length, 1);
  const disabledSubmit = findAll(modalTree, (n) => n.props['data-transfer-submit'] === 'true')[0];
  assert.equal(disabledSubmit.props.disabled, true);

  // Zero technical jargon in default modal view (both en and zh)
  const forbiddenTerms = ['Portable Session Bundle', 'SQLite', 'SHA-256', 'ses_01J', 'bundleId', 'logicalRepoKey'];
  const defaultEnText = textOf(modalTree);
  const defaultZhText = textOf(h.renderTree(OverlayHost, { t: tZh }));
  for (const term of forbiddenTerms) {
    assert.equal(defaultEnText.includes(term), false, `EN default modal leaked ${term}`);
    assert.equal(defaultZhText.includes(term), false, `ZH default modal leaked ${term}`);
  }
  for (const dict of [loaded.en, loaded.zh]) {
    for (const [k, val] of Object.entries(dict)) {
      for (const term of forbiddenTerms) {
        assert.equal(String(val).includes(term), false, `Locale ${k} leaked ${term}`);
      }
    }
  }

  // Clicking Browse… invokes pickDirectoryPath and populates the local repository folder input
  findAll(modalTree, (n) => n.props['data-transfer-browse'] === 'true')[0].props.onClick();
  await new Promise((r) => setTimeout(r, 10));
  modalTree = h.renderTree(OverlayHost, { t: tEn });
  const folderInput = findAll(modalTree, (n) => n.type === 'input' && n.props['aria-label'] === 'Local repository folder')[0];
  assert.equal(folderInput.props.value, '/Users/alex/repos/wisle-app');

  // 4) Once activeSpaceId is present, { ok: false } without error shows localized handoff.failed toast (never Handoff started)
  h.setState({ activeSpaceId: 'sp-active', spaces: [{ spaceId: 'sp-active', name: 'Main' }] });
  await store.refreshDetails();
  modalTree = h.renderTree(OverlayHost, { t: tEn });
  assert.equal(findAll(modalTree, (n) => n.props['data-transfer-no-space'] === 'true').length, 0);
  const enabledSubmit = findAll(modalTree, (n) => n.props['data-transfer-submit'] === 'true')[0];
  assert.equal(enabledSubmit.props.disabled, false);

  handoffResponse = { ok: false };
  await enabledSubmit.props.onClick();
  modalTree = h.renderTree(OverlayHost, { t: tEn });
  const failToast = findAll(modalTree, (n) => n.props['data-toast-tone'] === 'error')[0];
  assert.ok(failToast);
  assert.notEqual(textOf(failToast), tEn('handoff.success'));
  assert.equal(textOf(failToast).includes('handoffToCloud'), false);
  assert.ok(textOf(failToast).trim().length > 0);

  // Bare { ok: false } from store without res.error falls back to localized handoff.failed
  const origHandoffToCloud = store.handoffToCloud;
  store.handoffToCloud = async () => ({ ok: false });
  await enabledSubmit.props.onClick();
  store.handoffToCloud = origHandoffToCloud;
  modalTree = h.renderTree(OverlayHost, { t: tEn });
  const bareFailToast = findAll(modalTree, (n) => n.props['data-toast-tone'] === 'error')[0];
  assert.ok(bareFailToast);
  assert.equal(textOf(bareFailToast), tEn('handoff.failed'));
  assert.notEqual(textOf(bareFailToast), tEn('handoff.success'));
  handoffResponse = {};
  await enabledSubmit.props.onClick();
  assert.equal(controller.getSnapshot().receipt, null);
  assert.equal(controller.getSnapshot().toast.kind, 'error');
  handoffResponse = { ok: true, handoffId: '   ' };
  await enabledSubmit.props.onClick();
  assert.equal(controller.getSnapshot().receipt, null);
  assert.equal(controller.getSnapshot().toast.kind, 'error');
  handoffResponse = { ok: true, handoffId: 'hnd-actual', snapshotId: 'snap-client' };
  await enabledSubmit.props.onClick();
  assert.equal(controller.getSnapshot().receipt.id, 'hnd-actual');
  controller.closeTransfer();
  controller.openBundlePanel({ sessionId: 'local-copy' });
  const count = h.apiCalls.length;
  const original = store.exportSessionToCloud;
  store.exportSessionToCloud = async () => ({});
  await controller.submitTransfer();
  assert.equal(controller.getSnapshot().toast.kind, 'error');
  assert.equal(controller.getSnapshot().receipt, null);
  assert.equal(h.apiCalls.length, count);
  store.exportSessionToCloud = async () => ({ ok: true, bundleId: 'copy-only' });
  await controller.submitTransfer();
  assert.equal(controller.getSnapshot().receipt.id, 'copy-only');
  assert.equal(controller.getSnapshot().receipt.label, 'Session copy ID');
  modalTree = h.renderTree(OverlayHost, { t: tEn });
  assert.match(textOf(modalTree), /Session copy ID/);
  controller.closeTransfer();
  controller.openTransfer({ direction: 'toLocal', sessionId: 'local-copy' });
  modalTree = h.renderTree(OverlayHost, { t: tEn });
  assert.match(textOf(modalTree), /Enter a session ID or a copy ID/);
  assert.equal(findAll(modalTree, (n) => n.props['data-transfer-submit'] === 'true')[0].props.disabled, true);
  const sourceField = findAll(modalTree, n => n.type === 'input' && n.props['aria-label'] === 'Cloud session ID')[0];
  assert.equal(sourceField.props.placeholder, 'Paste the cloud session ID from the receipt');
  const copyField = findAll(modalTree, n => n.type === 'input' && n.props['aria-label'] === 'Session copy ID')[0];
  copyField.props.onChange({ target: { value: 'copy-only' } });
  modalTree = h.renderTree(OverlayHost, { t: tEn });
  assert.equal(findAll(modalTree, (n) => n.props['data-transfer-submit'] === 'true')[0].props.disabled, false);
  store.exportSessionToCloud = original;

  store.dispose();
});

test('CloudLauncher avatar micro-badge stays absent when healthy, surfaces warn/error badges on anomalies, and offers 1-click menu reconnect/repair', async () => {
  const h = createUiHarness({
    signedIn: true,
    user: { id: 'usr_ux', displayName: 'WisleDev' },
    activeSpaceId: 'sp-ux',
    spaces: [{ spaceId: 'sp-ux', name: 'Main' }],
    deviceState: { state: 'active', canConnect: true, deviceId: 'dev-ux', reason: null },
    tunnelConnected: true,
    tunnelState: 'connected',
  });
  const loaded = await loadClientWithMocks(h);
  const store = createCloudStore({ cloudApi: h.cloudApi });
  await store.start();

  let localConnState = 'connected';
  let localReconnectCalls = 0;
  let openedSection = null;
  const slots = {
    entries: () => [{ options: { id: 'remote', order: 50, label: () => '远程' } }],
    subscribe: () => () => {},
  };
  const locale = { current: 'zh-CN', subscribe: () => () => {} };
  const Launcher = loaded.createCloudLauncher({
    slots,
    locale,
    cloudStore: store,
    useCloudState: () => store.getSnapshot(),
    useConnectionState: () => localConnState,
    reconnectConnection: () => { localReconnectCalls += 1; },
  });
  const t = (k, v) => translateCloud('zh', k, v);

  // 1) Healthy state -> ZERO badge in both expanded Dock and collapsed Rail
  let tree = h.renderTree(Launcher, { wide: true, openSettings: (s) => { openedSection = s; }, renderSlot: () => null, t });
  assert.equal(findAll(tree, (n) => n.props?.['data-avatar-badge'] !== undefined).length, 0);
  h.resetHooks();
  tree = h.renderTree(Launcher, { wide: false, openSettings: (s) => { openedSection = s; }, renderSlot: () => null, t });
  assert.equal(findAll(tree, (n) => n.props?.['data-avatar-badge'] !== undefined).length, 0);

  // 2) Cloud reconnecting -> warn pulsing badge + menu 1-click reconnect calls cloudStore.reconnect()
  h.setState({ tunnelConnected: false, tunnelState: 'reconnecting', tunnelReconnectAttempt: 2 });
  await store.refreshDetails();
  h.resetHooks();
  tree = h.renderTree(Launcher, { wide: true, openSettings: (s) => { openedSection = s; }, renderSlot: () => null, t });
  let badge = findAll(tree, (n) => n.props?.['data-avatar-badge'] !== undefined)[0];
  assert.ok(badge);
  assert.equal(badge.props['data-avatar-badge'], 'warn');
  assert.equal(badge.props['data-avatar-badge-pulse'], 'true');

  // Open menu and trigger 1-click reconnect
  let trigger = findAll(tree, (n) => n.type === 'button' && n.props['aria-haspopup'] === 'menu')[0];
  let focusCalls = 0;
  trigger.props.ref.current = { focus: () => { focusCalls += 1; } };
  trigger.props.onClick();
  tree = h.renderTree(Launcher, { wide: true, openSettings: (s) => { openedSection = s; }, renderSlot: () => null, t });
  assert.equal(textOf(findAll(tree, (n) => n.props?.['data-menu-label'] === 'connection-status')[0]), 'Wisle 云端重连中…');
  let menuIds = findAll(tree, (n) => n.type === 'button' && n.props.role === 'menuitem').map((m) => m.props['data-menu-id']);
  assert.deepEqual(menuIds, ['cloud-share-status', 'connection-action', 'settings', 'action:remote', 'account-open']);
  findAll(tree, (n) => n.props?.['data-menu-id'] === 'connection-action')[0].props.onClick();
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(focusCalls, 1);
  assert.equal(h.apiCalls.some((c) => c[0] === 'reconnect'), true);

  // 3) Cloud broken -> error badge (no pulse) + menu 1-click repair calls repairDevice({ spaceId, confirmed: true })
  h.setState({
    deviceState: { state: 'broken', canConnect: false, deviceId: 'dev-ux', reason: 'unauthorized' },
    tunnelConnected: false,
    tunnelState: 'disconnected',
  });
  await store.refreshDetails();
  h.resetHooks();
  tree = h.renderTree(Launcher, { wide: false, openSettings: (s) => { openedSection = s; }, renderSlot: () => null, t });
  badge = findAll(tree, (n) => n.props?.['data-avatar-badge'] !== undefined)[0];
  assert.equal(badge.props['data-avatar-badge'], 'error');
  assert.equal(badge.props['data-avatar-badge-pulse'], 'false');
  trigger = findAll(tree, (n) => n.type === 'button' && n.props['aria-haspopup'] === 'menu')[0];
  trigger.props.onClick();
  tree = h.renderTree(Launcher, { wide: false, openSettings: (s) => { openedSection = s; }, renderSlot: () => null, t });
  const repairItem = findAll(tree, (n) => n.props?.['data-menu-id'] === 'connection-action')[0];
  assert.equal(textOf(repairItem), '修复连接');
  repairItem.props.onClick();
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(h.apiCalls.some((c) => c[0] === 'repairDevice' && c[1].spaceId === 'sp-ux' && c[1].confirmed === true), true);

  // 4) Cloud foreign -> opens settings('account') for explicit switch confirmation
  h.setState({
    deviceState: { state: 'foreign', canConnect: false, deviceId: 'dev-ux', reason: 'user-mismatch' },
    tunnelConnected: false,
  });
  await store.refreshDetails();
  h.resetHooks();
  tree = h.renderTree(Launcher, { wide: true, openSettings: (s) => { openedSection = s; }, renderSlot: () => null, t });
  findAll(tree, (n) => n.type === 'button' && n.props['aria-haspopup'] === 'menu')[0].props.onClick();
  tree = h.renderTree(Launcher, { wide: true, openSettings: (s) => { openedSection = s; }, renderSlot: () => null, t });
  findAll(tree, (n) => n.props?.['data-menu-id'] === 'connection-action')[0].props.onClick();
  assert.equal(openedSection, 'account');

  // 5) Local connection disconnected -> warn badge + menu 1-click calls connection.reconnect()
  h.setState({
    deviceState: { state: 'active', canConnect: true, deviceId: 'dev-ux', reason: null },
    tunnelConnected: true,
    tunnelState: 'connected',
  });
  await store.refreshDetails();
  localConnState = 'disconnected';
  h.resetHooks();
  tree = h.renderTree(Launcher, { wide: true, openSettings: (s) => { openedSection = s; }, renderSlot: () => null, t });
  badge = findAll(tree, (n) => n.props?.['data-avatar-badge'] !== undefined)[0];
  assert.equal(badge.props['data-avatar-badge'], 'warn');
  findAll(tree, (n) => n.type === 'button' && n.props['aria-haspopup'] === 'menu')[0].props.onClick();
  tree = h.renderTree(Launcher, { wide: true, openSettings: (s) => { openedSection = s; }, renderSlot: () => null, t });
  assert.equal(textOf(findAll(tree, (n) => n.props?.['data-menu-label'] === 'connection-status')[0]), 'Wisle 服务未连接');
  findAll(tree, (n) => n.props?.['data-menu-id'] === 'connection-action')[0].props.onClick();
  assert.equal(localReconnectCalls, 1);

  store.dispose();
});

test('CloudNotices stays silent on transient offline, executes in-place repair/switch, supports signature dismiss, and CloudAccountSection exposes offline reconnect', async () => {
  const h = createUiHarness({
    signedIn: true,
    user: { id: 'usr_n', displayName: 'NoticeUser', email: 'n@wisle.test' },
    activeSpaceId: 'sp-n',
    spaces: [{ spaceId: 'sp-n', name: 'Main' }],
    deviceState: { state: 'active', canConnect: true, deviceId: 'dev-n', reason: null },
    tunnelConnected: false,
    tunnelState: 'disconnected',
  });
  const loaded = await loadClientWithMocks(h);
  const store = createCloudStore({ cloudApi: h.cloudApi });
  await store.start();
  const useCloudState = () => store.getSnapshot();
  const Notices = loaded.createCloudNotices({ cloudStore: store, useCloudState });
  const AccountSection = loaded.createCloudAccountSection({ cloudStore: store, useCloudState });
  const t = (k, v) => translateCloud('zh', k, v);

  // 1) Transient offline (active && !tunnelConnected) MUST NOT pop up CloudNotices
  assert.equal(h.renderTree(Notices, { openSettings: () => {}, t }), null);

  // 2) WisleAccountCard distinguishes offline & reconnecting and provides inline reconnect button
  h.resetHooks();
  let accTree = h.renderTree(AccountSection, { t });
  assert.match(textOf(accTree), /设备未连接/);
  const reconnectBtn = findAll(accTree, (n) => n.props?.['data-wisle-action'] === 'reconnect')[0];
  assert.ok(reconnectBtn, 'expected inline reconnect button on WisleAccountCard when offline');
  reconnectBtn.props.onClick();
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(h.apiCalls.some((c) => c[0] === 'reconnect'), true);

  // Reconnecting state shows warning tag with reconnecting label
  h.setState({ tunnelConnected: false, tunnelState: 'reconnecting' });
  await store.refreshDetails();
  h.resetHooks();
  accTree = h.renderTree(AccountSection, { t });
  assert.match(textOf(accTree), /正在重连…/);

  // 3) Blocking broken state pops up frosted-glass card with in-place repair + dismiss by state signature
  h.setState({
    deviceState: { state: 'broken', canConnect: false, deviceId: 'dev-n', reason: 'decrypt-failed' },
    tunnelConnected: false,
  });
  await store.refreshDetails();
  h.resetHooks();
  let noticeTree = h.renderTree(Notices, { openSettings: () => {}, t });
  assert.equal(noticeTree.props['data-cloud-notice'], 'broken');
  assert.match(textOf(noticeTree), /无法通过系统密钥链读取设备凭据/);

  // Dismiss hides card for current state signature
  const dismissBtn = findAll(noticeTree, (n) => n.props?.['data-cloud-notice-action'] === 'dismiss')[0];
  assert.ok(dismissBtn);
  dismissBtn.props.onClick();
  assert.equal(h.renderTree(Notices, { openSettings: () => {}, t }), null);

  // New blocking state signature (orphaned) re-surfaces card and primary button invokes repairDevice directly
  h.setState({
    deviceState: { state: 'orphaned', canConnect: false, deviceId: 'dev-n', reason: 'device-not-found' },
  });
  await store.refreshDetails();
  noticeTree = h.renderTree(Notices, { openSettings: () => {}, t });
  assert.equal(noticeTree.props['data-cloud-notice'], 'orphaned');
  const repairPrimary = findAll(noticeTree, (n) => n.props?.['data-cloud-notice-action'] === 'primary')[0];
  assert.ok(repairPrimary);
  repairPrimary.props.onClick();
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(h.apiCalls.some((c) => c[0] === 'repairDevice' && c[1].spaceId === 'sp-n' && c[1].confirmed === true), true);

  // 4) Foreign state primary button directly invokes confirmForeignDevice({ action: 'replace' })
  h.setState({
    deviceState: { state: 'foreign', canConnect: false, deviceId: 'dev-n', reason: 'user-mismatch' },
  });
  await store.refreshDetails();
  h.resetHooks();
  noticeTree = h.renderTree(Notices, { openSettings: () => {}, t });
  assert.equal(noticeTree.props['data-cloud-notice'], 'foreign');
  assert.equal(noticeTree.props['data-cloud-notice-tone'], 'warn');
  findAll(noticeTree, (n) => n.props?.['data-cloud-notice-action'] === 'primary')[0].props.onClick();
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(h.apiCalls.some((c) => c[0] === 'confirmForeignDevice' && c[1].action === 'replace'), true);

  // 5) Stopped state surfaces card with details button and no broken repair button
  h.setState({
    deviceState: { state: 'stopped', canConnect: false, deviceId: 'dev-n', reason: 'update-required', minClientVersion: '2.0.0' },
  });
  await store.refreshDetails();
  h.resetHooks();
  noticeTree = h.renderTree(Notices, { openSettings: () => {}, t });
  assert.equal(noticeTree.props['data-cloud-notice'], 'stopped');
  assert.match(textOf(noticeTree), /2\.0\.0/);
  assert.equal(findAll(noticeTree, (n) => n.props?.['data-cloud-notice-action'] === 'primary').length, 0);

  // 6) Verify bilingual zh/en parity for all new launcher & account keys
  for (const key of [
    'launcher.statusCloudReconnecting',
    'launcher.statusCloudOffline',
    'launcher.statusCloudAlert',
    'launcher.statusLocalDisconnected',
    'launcher.statusLocalConnecting',
    'launcher.reconnectNow',
    'launcher.repairConnection',
    'launcher.resolveAccountConflict',
    'launcher.checkConnectionDetails',
    'launcher.noticeStopped',
    'launcher.noticeActionRepair',
    'launcher.noticeActionReregister',
    'launcher.noticeDetails',
    'launcher.noticeDismiss',
    'account.tunnelReconnecting',
    'account.tunnelReconnect',
  ]) {
    const zhVal = translateCloud('zh', key, { state: '异常' });
    const enVal = translateCloud('en', key, { state: 'Issue' });
    assert.notEqual(zhVal, key, `missing zh translation for ${key}`);
    assert.notEqual(enVal, key, `missing en translation for ${key}`);
    assert.notEqual(zhVal, enVal, `expected distinct zh/en copy for ${key}`);
  }

  store.dispose();
});

test('CloudAccountSection DevicesPanel maps remote revoked and offline devices via decodeDevicePresence without falling back to active', async () => {
  const h = createUiHarness({
    signedIn: true,
    officialAvailable: true,
    serverMode: 'official',
    serverOrigin: 'https://cloud.wisle.dev',
    user: { id: 'u_dev', displayName: 'Dev Tester', email: 'dev@wisle.test' },
    activeSpaceId: 'sp_1',
    spaces: [{ spaceId: 'sp_1', name: 'Main Space' }],
    deviceState: { state: 'active', canConnect: true, deviceId: 'dev_local', reason: null },
    trustMode: { mode: 'enforce', effectiveMode: 'enforce', sealIntact: true },
    tunnelConnected: true,
    tunnelState: 'connected',
    devicesPayload: {
      localDevices: [{ deviceId: 'dev_local', name: 'Local PC', state: 'active', isCurrent: true }],
      serverDevices: [
        { deviceId: 'dev_revoked', name: 'Old Laptop', status: 'revoked' },
        { deviceId: 'dev_offline', name: 'Home Box', status: 'paired_offline', online: false },
        { deviceId: 'dev_online', name: 'Work Mac', status: 'online_idle', online: true },
      ],
    },
  });
  const loaded = await loadClientWithMocks(h);
  const store = createCloudStore({ cloudApi: h.cloudApi });
  await store.start();
  await store.refreshDetails();
  const AccountSection = loaded.createCloudAccountSection({
    cloudStore: store,
    useCloudState: () => store.getSnapshot(),
  });
  const t = (k, v) => translateCloud('zh', k, v);

  let tree = h.renderTree(AccountSection, { t });
  const advToggle = findAll(tree, (n) => n.props?.['data-cloud-advanced-toggle'] !== undefined)[0];
  findAll(advToggle, (n) => n.type === 'button')[0].props.onClick();
  tree = h.renderTree(AccountSection, { t });

  const devicesSection = findAll(tree, (n) => n.props?.['data-cloud-section'] === 'devices')[0];
  const rows = findAll(devicesSection, (n) => n.props?.className === 'dshc-listItem');
  const revokedRow = rows.find((r) => textOf(r).includes('dev_revoked'));
  const offlineRow = rows.find((r) => textOf(r).includes('dev_offline'));
  const onlineRow = rows.find((r) => textOf(r).includes('dev_online'));

  assert.ok(revokedRow);
  assert.ok(textOf(revokedRow).includes(t('account.deviceState.tombstone')));
  assert.equal(findAll(revokedRow, (n) => n.type === 'button')[0].props.disabled, true);

  assert.ok(offlineRow);
  assert.ok(textOf(offlineRow).includes(t('account.deviceState.offline')));
  assert.equal(textOf(offlineRow).includes(t('account.deviceState.active')), false);

  assert.ok(onlineRow);
  assert.ok(textOf(onlineRow).includes(t('account.deviceState.active')));

  store.dispose();
});

test('Unified bidirectional switch routes ordinary & managed bot sessions via startCloudSwitch/getCloudSwitch with 4-state UI feedback', async () => {
  let resolveSwitch;
  let switchOutcome = null;
  let getSwitchOutcome = null;
  const h = createUiHarness({
    signedIn: true,
    serverMode: 'official',
    user: { id: 'u-capy', displayName: 'Ayase' },
    activeSpaceId: 'sp-1',
    spaces: [{ spaceId: 'sp-1', name: 'Ayase Personal' }],
    deviceState: { state: 'active', canConnect: true, deviceId: 'dev-pc', reason: null },
    tunnelConnected: true,
    proxyBaseUrl: 'http://127.0.0.1:41000/cloud-proxy',
  });
  h.reactMock.useEffect = (fn) => { fn(); };
  h.cloudApi.startCloudSwitch = (payload) => {
    h.apiCalls.push(['startCloudSwitch', payload]);
    if (switchOutcome) return Promise.resolve(switchOutcome);
    return new Promise((resolve) => { resolveSwitch = resolve; });
  };
  h.cloudApi.getCloudSwitch = (payload) => {
    h.apiCalls.push(['getCloudSwitch', payload]);
    return Promise.resolve(getSwitchOutcome || { ok: false, state: 'UNKNOWN_PENDING_CONFIRMATION', confirmationPending: true });
  };

  const loaded = await loadClientWithMocks(h, { shell: { hostname: 'AYASE' } });
  const store = loaded.createCloudStore({ cloudApi: h.cloudApi });
  await store.start();
  const t = (k, v) => translateCloud('zh', k, v);

  const openedSessions = [];
  let refreshedCount = 0;
  const sessionsState = {
    byId: {
      'loc-ordinary': { cwd: 'D:\\repos\\app', title: '普通任务对话' },
      'loc-bot-home': {
        cwd: 'C:\\Users\\a\\.dsh\\bots\\duojiao',
        title: '剁椒',
        botId: 'bot-duojiao',
        presentation: { owner: 'dsh-bots:home', title: '剁椒' },
      },
      'cloud:sp-1:ses-direct-1': {
        cwd: '/workspace/app',
        title: '普通任务对话',
        targetMode: 'cloud-sandbox',
        executionTarget: { kind: 'sandbox' },
      },
    },
  };
  const sessionsSvc = {
    list: { getSnapshot: () => sessionsState, subscribe: () => () => {} },
    refresh: async () => {
      refreshedCount += 1;
      sessionsState.byId['loc-back-1'] = { cwd: 'D:\\repos\\app', title: '普通任务对话' };
    },
  };
  const uiWorkspaceSvc = {
    openSession: async (sid) => { openedSessions.push(sid); },
  };
  const sessionController = loaded.createCloudSessionController({
    cloudStore: store,
    translate: t,
    getSessions: () => sessionsSvc,
    getUiWorkspace: () => uiWorkspaceSvc,
  });
  const HeroTarget = loaded.createHeroTargetSelector({
    cloudStore: store,
    useCloudState: () => store.getSnapshot(),
    sessionController,
    getSessions: () => sessionsSvc,
    getUiWorkspace: () => uiWorkspaceSvc,
  });
  const OverlayHost = loaded.createCloudSessionOverlayHost({
    cloudStore: store,
    useCloudState: () => store.getSnapshot(),
    sessionController,
    getUiWorkspace: () => uiWorkspaceSvc,
  });
  const RowBadge = loaded.createSessionRowBadge({ useCloudState: () => store.getSnapshot() });

  // 1) Ordinary local conversation switches directly via startCloudSwitch without opening modal
  let tree = h.renderTree(HeroTarget, { t, sessionId: 'loc-ordinary', variant: 'composer' });
  let trigger = findAll(tree, (n) => n.type === 'button' && n.props['data-cloud-target-selector'] === 'true')[0];
  trigger.props.onClick();
  tree = h.renderTree(HeroTarget, { t, sessionId: 'loc-ordinary', variant: 'composer' });
  const switchItem = findAll(tree, (n) => n.type === 'button' && n.props['data-menu-id'] === 'session:transfer-to-cloud')[0];
  assert.equal(textOf(switchItem), '移到云端');
  switchItem.props.onClick();

  let overlay = h.renderTree(OverlayHost, { t });
  assert.equal(findAll(overlay, (n) => n.props?.['data-session-transfer-modal'] === 'true').length, 0);
  tree = h.renderTree(HeroTarget, { t, sessionId: 'loc-ordinary', variant: 'composer' });
  trigger = findAll(tree, (n) => n.type === 'button' && n.props['data-cloud-target-selector'] === 'true')[0];
  assert.equal(trigger.props['aria-busy'], true);
  assert.equal(trigger.props.disabled, true);
  assert.match(textOf(trigger), /正在切换到云端沙箱…/);

  resolveSwitch({
    ok: true,
    operationId: 'sw-ord-1',
    state: 'COMMITTED',
    spaceId: 'sp-1',
    verifiedReceipt: { rawSessionId: 'ses-direct-1', targetMode: 'cloud-sandbox' },
    placement: { activeHostKind: 'cloud-sandbox', spaceId: 'sp-1', activeRawSessionId: 'ses-direct-1' },
  });
  await new Promise((r) => setTimeout(r, 15));
  const startCall = h.apiCalls.find((c) => c[0] === 'startCloudSwitch');
  assert.equal(startCall[1].resourceKind, 'session');
  assert.equal(startCall[1].resourceId, 'loc-ordinary');
  assert.equal(startCall[1].direction, 'local-to-cloud');
  assert.equal(startCall[1].cwd, 'D:\\repos\\app');
  assert.equal(refreshedCount, 1);
  assert.deepEqual(openedSessions, ['cloud:sp-1:ses-direct-1']);
  assert.equal(store.getSnapshot().sessionTargets['cloud:sp-1:ses-direct-1'], 'cloud-sandbox');

  const badgeTree = h.renderTree(RowBadge, { sessionId: 'cloud:sp-1:ses-direct-1', t });
  assert.equal(badgeTree.props['data-cloud-badge'], 'cloud-sandbox');
  assert.equal(badgeTree.props.className, 'dshc-sessionCloudIcon');
  assert.equal(textOf(badgeTree), '');
  assert.equal(badgeTree.props.title, '云端沙箱 · Ayase Personal');

  // 2) Cloud conversation switches directly back to local via startCloudSwitch
  switchOutcome = {
    ok: true,
    operationId: 'sw-back-1',
    state: 'COMMITTED',
    spaceId: 'sp-1',
    placement: { activeHostKind: 'local', activeRawSessionId: 'loc-back-1' },
  };
  h.resetHooks();
  let cloudTree = h.renderTree(HeroTarget, { t, sessionId: 'cloud:sp-1:ses-direct-1', variant: 'composer' });
  const cloudTrigger = findAll(cloudTree, (n) => n.type === 'button' && n.props['data-cloud-target-selector'] === 'true')[0];
  cloudTrigger.props.onClick();
  cloudTree = h.renderTree(HeroTarget, { t, sessionId: 'cloud:sp-1:ses-direct-1', variant: 'composer' });
  const backItem = findAll(cloudTree, (n) => n.type === 'button' && n.props['data-menu-id'] === 'session:transfer-to-local')[0];
  assert.equal(textOf(backItem), '移回本机');
  backItem.props.onClick();
  await new Promise((r) => setTimeout(r, 15));
  const backCall = h.apiCalls.filter((c) => c[0] === 'startCloudSwitch').at(-1);
  assert.equal(backCall[1].direction, 'cloud-to-local');
  assert.equal(backCall[1].resourceId, 'ses-direct-1');
  assert.deepEqual(openedSessions, ['cloud:sp-1:ses-direct-1', 'loc-back-1']);

  // 3) Managed bot session (dsh-bots:home) uses the exact same unified startCloudSwitch with resourceKind='bot'
  switchOutcome = {
    ok: false,
    operationId: 'sw-bot-1',
    state: 'ABORTED',
    errorCode: 'BOT_SWITCH_BLOCKED_ACTIVE_GROUP',
  };
  const botSwitchRes = await sessionController.switchToCloud({ sessionId: 'loc-bot-home' });
  assert.equal(botSwitchRes.ok, false);
  const botCall = h.apiCalls.filter((c) => c[0] === 'startCloudSwitch').at(-1);
  assert.equal(botCall[1].resourceKind, 'bot');
  assert.equal(botCall[1].resourceId, 'bot-duojiao');
  overlay = h.renderTree(OverlayHost, { t });
  assert.match(textOf(findAll(overlay, (n) => n.props['data-toast-tone'] === 'error')[0]), /进行中的群聊/);

  // 4) UNKNOWN_PENDING_CONFIRMATION shows non-destructive confirming status and converges via getCloudSwitch
  switchOutcome = {
    ok: false,
    operationId: 'sw-pending-1',
    spaceId: 'sp-1',
    state: 'UNKNOWN_PENDING_CONFIRMATION',
    confirmationPending: true,
  };
  const pendingRes = await sessionController.switchToCloud({ sessionId: 'loc-ordinary' });
  assert.equal(pendingRes.pendingConfirmation, true);
  overlay = h.renderTree(OverlayHost, { t });
  assert.match(textOf(findAll(overlay, (n) => n.props['data-toast-tone'] === 'warning')[0]), /正在确认切换结果/);

  getSwitchOutcome = {
    ok: true,
    operationId: 'sw-pending-1',
    spaceId: 'sp-1',
    state: 'COMMITTED',
    placement: { activeHostKind: 'cloud-sandbox', spaceId: 'sp-1', activeRawSessionId: 'ses-direct-1' },
  };
  const reconciled = await sessionController.reconcilePendingSwitch();
  assert.equal(reconciled.ok, true);
  assert.equal(reconciled.state, 'COMMITTED');
  assert.equal(sessionController.getSnapshot().pendingSwitch, null);

  // 5) SessionTransferModal (toCloud) omits empty-shell advanced DisclosureRow and exposes busy feedback copy
  sessionController.openTransfer({ direction: 'toCloud', mode: 'copy', sessionId: 'loc-ordinary', cwd: 'D:\\repos\\app' });
  overlay = h.renderTree(OverlayHost, { t });
  assert.equal(findAll(overlay, (n) => n.props?.['data-transfer-advanced'] !== undefined).length, 0);
  assert.equal(findAll(overlay, (n) => n.props?.['data-transfer-hint'] === 'copy').length, 1);

  store.dispose();
});

test('Capy-style HeroTargetSelector filters revoked devices, nests offline devices in 3-level submenu with relative timestamps, and isolates SSH remotes', async () => {
  const nowMs = Date.now();
  const h = createUiHarness({
    signedIn: true,
    serverMode: 'official',
    user: { id: 'u-capy-hero', displayName: 'Ayase' },
    activeSpaceId: 'sp-1',
    spaces: [{ spaceId: 'sp-1', name: 'Personal' }],
    deviceState: { state: 'active', canConnect: true, deviceId: 'dev-pc', reason: null },
    tunnelConnected: true,
    proxyBaseUrl: 'http://127.0.0.1:41000/cloud-proxy',
    devicesPayload: {
      localDevices: [{ deviceId: 'dev-pc', name: 'AYASE', isCurrent: true, online: true }],
      serverDevices: [
        { deviceId: 'dev-pc', name: 'AYASE', platform: 'win32', isCurrent: true, status: 'online_idle', online: true },
        { deviceId: 'dev-busy', name: 'Work Linux', platform: 'linux', status: 'busy', online: true, activeJobs: 1 },
        { deviceId: 'dev-idle', name: 'Ayase Mac', platform: 'darwin', status: 'online_idle', online: true },
        { deviceId: 'dev-off-old', name: 'Old Laptop', platform: 'win32', status: 'paired_offline', online: false, lastDisconnectedAtMs: nowMs - (3 * 86_400_000) },
        { deviceId: 'dev-off-recent', name: 'chisa的Mac mini', platform: 'darwin', status: 'paired_offline', online: false, lastSeenAtMs: nowMs - (26 * 3_600_000) },
        { deviceId: 'dev-off-notime', name: 'Dormant Box', platform: 'linux', status: 'offline', online: false },
        { deviceId: 'dev-revoked', name: 'Stale Ghost', platform: 'win32', status: 'revoked', online: false },
      ],
    },
  });
  h.reactMock.useEffect = (fn) => { fn(); };

  const loaded = await loadClientWithMocks(h, {
    shell: { hostname: 'AYASE' },
    fetch: async (url) => {
      if (url === '/api/dsh-remote/status') {
        return {
          ok: true,
          json: async () => ({
            connected: false,
            currentId: '',
            machines: [{ id: 'ssh-kvm', name: 'kvm18048', host: '10.0.0.9', port: 22, username: 'root' }],
          }),
        };
      }
      return { ok: false, json: async () => ({}) };
    },
  });

  const store = loaded.createCloudStore({ cloudApi: h.cloudApi });
  await store.start();
  const HeroTarget = loaded.createHeroTargetSelector({
    cloudStore: store,
    useCloudState: () => store.getSnapshot(),
  });
  const tZh = (k, v) => translateCloud('zh', k, v);
  const tEn = (k, v) => translateCloud('en', k, v);

  let tree = h.renderTree(HeroTarget, { t: tZh, variant: 'hero' });
  findAll(tree, (n) => n.props['data-cloud-target-selector'] === 'true')[0].props.onClick();
  await new Promise((r) => setTimeout(r, 15));
  tree = h.renderTree(HeroTarget, { t: tZh, variant: 'hero' });

  // 1) Top-level Hero menu is cleanly [local, cloud-sandbox, other-devices], no open-folder, no cloud-this-pc, no menuRowMain
  assert.equal(findAll(tree, (n) => n.props['data-menu-id'] === 'local:open-folder').length, 0);
  assert.equal(findAll(tree, (n) => n.props['data-menu-id'] === 'cloud-this-pc').length, 0);
  assert.equal(findAll(tree, (n) => n.props?.className === 'dshc-menuRowMain').length, 0);
  const localItem = findAll(tree, (n) => n.props['data-menu-id'] === 'local')[0];
  assert.equal(textOf(localItem), 'AYASE本机');
  const sandboxItem = findAll(tree, (n) => n.props['data-menu-id'] === 'cloud-sandbox')[0];
  assert.equal(textOf(sandboxItem), '云端沙箱云端托管');

  // 2) Revoked device is completely filtered out; total count = 2 online + 3 offline + 1 SSH = 6
  assert.equal(findAll(tree, (n) => n.props['data-menu-id'] === 'cloud-dev:dev-revoked').length, 0);
  const otherTrigger = findAll(tree, (n) => n.props['data-menu-id'] === 'other-devices')[0];
  assert.equal(textOf(otherTrigger), '其他设备6');

  // 3) Online devices render directly in level-2 submenu with idle before busy; idle stays clean without subtitle
  const otherSub = findAll(tree, (n) => n.props['data-menu-submenu'] === 'other-devices')[0];
  assert.ok(otherSub);
  const directButtons = otherSub.children.filter((c) => c?.type === 'button' && c.props.role === 'menuitem');
  assert.deepEqual(
    directButtons.map((b) => b.props['data-menu-id']),
    ['cloud-dev:dev-idle', 'cloud-dev:dev-busy', 'ssh:ssh-kvm', 'manage-remote'],
  );
  assert.equal(textOf(directButtons[0]), 'Ayase Mac');
  assert.equal(textOf(directButtons[1]), 'Work Linux工作中');

  // 4) Offline devices collapse into 3rd-level submenu 'other-offline', sorted most-recent-first with relative times
  const offlineTrigger = findAll(otherSub, (n) => n.props['data-menu-id'] === 'other-offline')[0];
  assert.ok(offlineTrigger);
  assert.equal(textOf(offlineTrigger), '离线3');
  const offlineSub = findAll(otherSub, (n) => n.props['data-menu-submenu'] === 'other-offline')[0];
  assert.ok(offlineSub);
  const offlineButtons = findAll(offlineSub, (n) => n.type === 'button' && n.props.role === 'menuitem');
  assert.deepEqual(
    offlineButtons.map((b) => b.props['data-menu-id']),
    ['cloud-dev:dev-off-recent', 'cloud-dev:dev-off-old', 'cloud-dev:dev-off-notime'],
  );
  assert.equal(offlineButtons.every((b) => b.props.disabled === true), true);
  assert.equal(textOf(offlineButtons[0]), 'chisa的Mac mini1 天前');
  assert.equal(textOf(offlineButtons[1]), 'Old Laptop3 天前');
  assert.equal(textOf(offlineButtons[2]), 'Dormant Box');

  // 5) SSH remotes are isolated under their own 'SSH 远程' label
  const sshLabel = findAll(otherSub, (n) => n.props['data-menu-label'] === 'other-ssh-label')[0];
  assert.ok(sshLabel);
  assert.equal(textOf(sshLabel), 'SSH 远程');

  // 6) English copy check for Hero + 3-level offline submenu + active Capy actions
  tree = h.renderTree(HeroTarget, { t: tEn, variant: 'hero' });
  assert.equal(textOf(findAll(tree, (n) => n.props['data-menu-label'] === 'machine-label')[0]), 'Devices');
  assert.equal(textOf(findAll(tree, (n) => n.props['data-menu-id'] === 'local')[0]), 'AYASEThis computer');
  assert.equal(textOf(findAll(tree, (n) => n.props['data-menu-id'] === 'other-offline')[0]), 'Offline3');
  assert.equal(textOf(findAll(tree, (n) => n.props['data-menu-id'] === 'cloud-dev:dev-off-recent')[0]), 'chisa的Mac mini1d ago');
  assert.equal(textOf(findAll(tree, (n) => n.props['data-menu-label'] === 'other-ssh-label')[0]), 'SSH Remote');
  assert.equal(tEn('sessionEnv.moveToCloudAction'), 'Move to Cloud');
  assert.equal(tEn('sessionEnv.signInMoveToCloud'), 'Sign in to move to Cloud');
  assert.equal(tEn('sessionEnv.moveToLocalAction'), 'Move to Local');

  store.dispose();
});


test('CloudInfoTip supports click-to-pin/second-click close, keyboard focus, Escape, multiline bullets, and accessible labels', async () => {
  const h = createUiHarness({
    signedIn: false,
    officialAvailable: true,
    serverMode: 'official',
    serverOrigin: 'https://cloud.wisle.dev',
    deviceState: { state: 'unpaired', canConnect: false, deviceId: null, reason: null },
    tunnelConnected: false,
  });
  const loaded = await loadClientWithMocks(h);
  const store = createCloudStore({ cloudApi: h.cloudApi });
  await store.start();
  const t = (k, v) => translateCloud('zh', k, v);
  const AccountSection = loaded.createCloudAccountSection({ cloudStore: store, useCloudState: () => store.getSnapshot() });
  let tree = h.renderTree(AccountSection, { t });
  const trigger = findAll(tree, (n) => n.props?.['aria-label'] === '关于「Wisle 账号」的说明')[0];
  assert.ok(trigger, 'expected Wisle account info trigger');
  assert.equal(trigger.props['aria-expanded'], false);

  const anchor = { getBoundingClientRect: () => ({ left: 100, top: 80, bottom: 96, width: 16 }) };
  const evt = { currentTarget: anchor, preventDefault() {}, stopPropagation() {} };
  trigger.props.onClick(evt);
  tree = h.renderTree(AccountSection, { t });
  const pinnedTrigger = findAll(tree, (n) => n.props?.['aria-label'] === '关于「Wisle 账号」的说明')[0];
  assert.equal(pinnedTrigger.props['aria-expanded'], true);
  const popover = findAll(tree, (n) => n.props?.role === 'tooltip')[0];
  assert.ok(popover, 'expected pinned info popover');
  assert.equal(popover.props['data-pinned'], 'true');
  assert.match(textOf(popover), /免费注册并登录 Wisle 账号后/);
  assert.ok(findAll(popover, (n) => n.type === 'ul').length >= 1);
  assert.ok(findAll(popover, (n) => n.type === 'li').length >= 3);

  // Second click on the pinned trigger closes it.
  pinnedTrigger.props.onClick({ ...evt, currentTarget: anchor });
  tree = h.renderTree(AccountSection, { t });
  assert.equal(findAll(tree, (n) => n.props?.['aria-label'] === '关于「Wisle 账号」的说明')[0].props['aria-expanded'], false);
  assert.equal(findAll(tree, (n) => n.props?.role === 'tooltip').length, 0);

  // Keyboard focus opens; Escape closes.
  const focusTrigger = findAll(tree, (n) => n.props?.['aria-label'] === '关于「Wisle 账号」的说明')[0];
  focusTrigger.props.onFocus({ currentTarget: anchor });
  tree = h.renderTree(AccountSection, { t });
  assert.equal(findAll(tree, (n) => n.props?.['aria-label'] === '关于「Wisle 账号」的说明')[0].props['aria-expanded'], true);
  const openTrigger = findAll(tree, (n) => n.props?.['aria-label'] === '关于「Wisle 账号」的说明')[0];
  openTrigger.props.onKeyDown({ key: 'Escape', currentTarget: anchor, preventDefault() {}, stopPropagation() {} });
  tree = h.renderTree(AccountSection, { t });
  assert.equal(findAll(tree, (n) => n.props?.['aria-label'] === '关于「Wisle 账号」的说明')[0].props['aria-expanded'], false);

  // English accessible label
  const tEn = (k, v) => translateCloud('en', k, v);
  h.resetHooks();
  tree = h.renderTree(AccountSection, { t: tEn });
  assert.ok(findAll(tree, (n) => n.props?.['aria-label'] === 'About Wisle account').length >= 1);

  store.dispose();
});
