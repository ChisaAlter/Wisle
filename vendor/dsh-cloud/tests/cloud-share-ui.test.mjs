import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';

import {
  canConsumeCloudShare,
  createEmptyCloudState,
  isDeviceBlocked,
  mergeCloudState,
  resetContextSwitchCaches,
  resolveVerifiedAccountHubSpaceId,
} from '../client-src/cloud-store-normalize.js';
import { createCloudStore } from '../client-src/cloud-store.js';
import { bootstrapCloudMultiplexer } from '../client-src/multiplexer-boot.js';
import { translateCloud } from '../client-src/locales.js';

const PLUGIN_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

function loadBundledClient() {
  const bundleCode = fs.readFileSync(path.join(PLUGIN_ROOT, 'client/client.js'), 'utf8');
  let hooks = [];
  let refs = [];
  let hookIdx = 0;

  const reactMock = {
    Fragment: Symbol.for('react.fragment'),
    createElement(type, props, ...children) {
      const flat = children.flat(Infinity).filter((c) => c !== null && c !== undefined && c !== false);
      return { type, props: props || {}, children: flat };
    },
    useState(init) {
      const idx = hookIdx++;
      if (!(idx in hooks)) hooks[idx] = typeof init === 'function' ? init() : init;
      return [hooks[idx], (next) => { hooks[idx] = typeof next === 'function' ? next(hooks[idx]) : next; }];
    },
    useRef(init) {
      const idx = hookIdx++;
      if (!(idx in refs)) refs[idx] = { current: init };
      return refs[idx];
    },
    useCallback(fn) { return fn; },
    useEffect() {},
    useSyncExternalStore(_sub, getSnap) { return getSnap(); },
  };

  const makeIcon = (n) => (p) => reactMock.createElement('span', { 'data-icon': n, size: p?.size });
  const primitivesMock = {
    Button: (p) => reactMock.createElement('button', p, ...(Array.isArray(p.children) ? p.children : [p.children])),
    Input: (p) => reactMock.createElement('input', p),
    StateDot: (p) => reactMock.createElement('span', { 'data-dot': p.state }),
    Tag: (p) => reactMock.createElement('span', { 'data-tag': p.tone, ...p }, ...(Array.isArray(p.children) ? p.children : [p.children])),
    Switch: (p) => reactMock.createElement('button', {
      type: 'button',
      role: 'switch',
      'aria-checked': p.checked,
      'aria-label': p.label,
      disabled: Boolean(p.disabled || p.loading),
      onClick: () => p.onChange?.(!p.checked),
    }),
    Checkbox: (p) => reactMock.createElement('input', { type: 'checkbox', checked: Boolean(p.checked), onChange: (e) => p.onChange?.(Boolean(e?.target?.checked)) }),
    SettingsSelect: (p) => reactMock.createElement('select', p),
    SegmentedControl: (p) => reactMock.createElement('div', { role: 'tablist' }),
    DisclosureRow: (p) => reactMock.createElement(
      'div',
      { 'data-disclosure-open': p.open },
      reactMock.createElement('button', { type: 'button', 'aria-expanded': p.open, onClick: p.onToggle }, p.title),
      p.open ? p.children : null,
    ),
    Toast: (p) => reactMock.createElement('div', { role: 'status', 'data-toast-tone': p.tone }, p.text),
    FishLogo: makeIcon('fish-logo'),
    Menu: (p) => reactMock.createElement(
      'div',
      { 'data-menu-open': Boolean(p.open) },
      p.anchor,
      p.open
        ? reactMock.createElement(
          'div',
          { role: 'menu' },
          ...(p.items || []).map((item) => {
            if (item.type === 'separator') return reactMock.createElement('div', { key: item.id, role: 'separator' });
            if (item.type === 'label') return reactMock.createElement('div', { key: item.id, role: 'presentation', 'data-menu-label': item.id }, item.text);
            return reactMock.createElement('button', { key: item.id, role: 'menuitem', 'data-menu-id': item.id, onClick: () => p.onSelect?.(item.id) }, item.label);
          }),
        )
        : null,
    ),
    Modal: (p) => (p.open ? reactMock.createElement('div', { role: 'dialog' }, p.children) : null),
    Tooltip: (p) => reactMock.createElement('span', null, p.children),
    IconDeviceOutline16: makeIcon('device'),
    IconSettingsOutlineMedium: makeIcon('settings-m'),
    IconSettingsOutlineRegular: makeIcon('settings-r'),
    IconUserOutlineMedium: makeIcon('user-m'),
    IconUserOutlineRegular: makeIcon('user-r'),
    IconGlobeOutlineRegular: makeIcon('globe'),
  };

  let loaded = null;
  const fakeWin = {
    __ModuleLoader__: { load(e) { loaded = e; } },
  };
  vm.runInNewContext(bundleCode, {
    window: fakeWin,
    globalThis: fakeWin,
    console,
    setTimeout,
    clearTimeout,
    setInterval,
    clearInterval,
    URL,
    TextEncoder,
    TextDecoder,
    Headers,
    Request,
    Response,
    AbortController,
  });
  const mod = loaded.factory((spec) => {
    if (spec === 'react') return reactMock;
    if (spec === '@deepseek-ai/dsh-client-ui-primitives') return primitivesMock;
    throw new Error(`Unexpected require ${spec}`);
  });

  function expand(node) {
    if (node === null || node === undefined || typeof node === 'boolean' || typeof node === 'string' || typeof node === 'number') {
      return node;
    }
    if (Array.isArray(node)) return node.map(expand);
    if (typeof node.type === 'function') {
      return expand(node.type({ ...(node.props || {}), children: node.children }));
    }
    if (node.type === reactMock.Fragment) {
      return (node.children || []).map(expand);
    }
    return { ...node, children: (node.children || []).map(expand) };
  }

  function renderTree(Comp, props, { preserveHooks = false } = {}) {
    if (!preserveHooks) {
      hooks = [];
      refs = [];
    }
    hookIdx = 0;
    return expand(Comp(props));
  }

  return { mod, renderTree };
}

function findAll(node, pred, acc = []) {
  if (!node || typeof node !== 'object') return acc;
  if (Array.isArray(node)) {
    for (const item of node) findAll(item, pred, acc);
    return acc;
  }
  if (pred(node)) acc.push(node);
  if (Array.isArray(node.children)) {
    for (const c of node.children) findAll(c, pred, acc);
  }
  return acc;
}

function textOf(node) {
  if (node === null || node === undefined || typeof node === 'boolean') return '';
  if (typeof node === 'string' || typeof node === 'number') return String(node);
  if (Array.isArray(node)) return node.map(textOf).join('');
  return Array.isArray(node.children) ? node.children.map(textOf).join('') : '';
}

test('canConsumeCloudShare allows read-only consumption on broken/unpaired/orphaned while keeping tombstone/foreign/stopped fail-closed', () => {
  assert.equal(canConsumeCloudShare({ signedIn: false, deviceState: { state: 'active' } }), false);
  for (const allowed of ['active', 'broken', 'unpaired', 'orphaned']) {
    assert.equal(canConsumeCloudShare({ signedIn: true, deviceState: { state: allowed, canConnect: false } }), true, `expected ${allowed} allowed`);
  }
  for (const blocked of ['tombstone', 'foreign', 'stopped', 'signed-out']) {
    assert.equal(canConsumeCloudShare({ signedIn: true, deviceState: { state: blocked } }), false, `expected ${blocked} fail-closed`);
  }
  assert.equal(isDeviceBlocked({ deviceState: { state: 'stopped' } }), true);
});

test('resolveVerifiedAccountHubSpaceId verifies personal ownership and NEVER falls back to spaces[0]', () => {
  assert.equal(resolveVerifiedAccountHubSpaceId({
    signedIn: true,
    user: { id: 'u1' },
    accountHubSpaceId: '',
    spaces: [{ spaceId: 'sp-first', kind: 'personal', ownerUserId: 'u1' }],
  }), '');

  assert.equal(resolveVerifiedAccountHubSpaceId({
    signedIn: true,
    user: { id: 'u1' },
    accountHubSpaceId: 'sp-team',
    spaces: [{ spaceId: 'sp-team', kind: 'team', ownerUserId: 'u1' }],
  }), '');

  assert.equal(resolveVerifiedAccountHubSpaceId({
    signedIn: true,
    user: { id: 'u1' },
    accountHubSpaceId: 'sp-other',
    spaces: [{ spaceId: 'sp-other', kind: 'personal', ownerUserId: 'u2' }],
  }), '');

  assert.equal(resolveVerifiedAccountHubSpaceId({
    signedIn: true,
    user: { id: 'u1' },
    accountHubSpaceId: 'sp-hub',
    spaces: [
      { spaceId: 'sp-team', kind: 'team', ownerUserId: 'u2' },
      { spaceId: 'sp-hub', kind: 'personal', ownerUserId: 'u1' },
    ],
  }), 'sp-hub');
});

test('resetContextSwitchCaches partitions caches by preserved Account Hub spaceId and wipes on sign-out / account switch', () => {
  const base = {
    sessionTargets: {
      'cloud:sp-hub:peer~mch_a~s1': 'live-peer',
      'cloud:sp-team-1:s2': 'cloud-sandbox',
    },
    sessionTargetMeta: {
      'cloud:sp-hub:peer~mch_a~s1': { spaceId: 'sp-hub', mode: 'live-peer' },
      'cloud:sp-team-1:s2': { spaceId: 'sp-team-1', mode: 'cloud-sandbox' },
    },
    devices: [{ deviceId: 'dev-hub', spaceId: 'sp-hub' }, { deviceId: 'dev-team', spaceId: 'sp-team-1' }],
    serverDevices: [{ deviceId: 'dev-hub', spaceId: 'sp-hub' }],
    localDevices: [{ deviceId: 'dev-self' }],
    billingSummary: { balanceCents: 100 },
    syncedCredentials: [{ id: 'c1' }],
  };

  const switchedTeam = { ...base };
  resetContextSwitchCaches(switchedTeam, { preserveSpaceId: 'sp-hub' });
  assert.deepEqual(Object.keys(switchedTeam.sessionTargets), ['cloud:sp-hub:peer~mch_a~s1']);
  assert.deepEqual(Object.keys(switchedTeam.sessionTargetMeta), ['cloud:sp-hub:peer~mch_a~s1']);
  assert.equal(switchedTeam.devices.length, 1);
  assert.equal(switchedTeam.devices[0].deviceId, 'dev-hub');
  assert.equal(switchedTeam.billingSummary, null);
  assert.deepEqual(switchedTeam.syncedCredentials, []);

  const signedOut = { ...base };
  resetContextSwitchCaches(signedOut);
  assert.deepEqual(signedOut.sessionTargets, {});
  assert.deepEqual(signedOut.devices, []);
});

test('cloud-store wires optional Cloud Share IPC methods with graceful fallback when preload omits them', async () => {
  // Missing cloudShare* preload methods -> safe unavailable fallback
  const minimalStore = createCloudStore({
    cloudApi: {
      async getState() { return { signedIn: true, user: { id: 'u1' }, activeSpaceId: 'sp-hub' }; },
      onStateChanged() { return () => {}; },
    },
  });
  await minimalStore.start();
  assert.equal((await minimalStore.cloudShareGet()).unavailable, true);
  assert.equal((await minimalStore.cloudShareSet({ enabled: true })).unavailable, true);
  assert.equal((await minimalStore.cloudShareStatus()).unavailable, true);
  assert.equal((await minimalStore.cloudShareSetExclusion({ kind: 'workspace', workspaceId: 'ws-1', excluded: true })).unavailable, true);
  minimalStore.dispose();

  // Present cloudShare* preload methods -> live state updates
  const calls = [];
  let shareState = {
    enabled: false,
    preventSleep: false,
    status: 'disabled',
    machineId: 'mch_0123456789abcdef0123456789abcdef',
    excludedWorkspaceIds: [],
    excludedWorkspaceRealpaths: [],
  };
  const fullStore = createCloudStore({
    cloudApi: {
      async getState() {
        return {
          signedIn: true,
          user: { id: 'u1' },
          activeSpaceId: 'sp-hub',
          accountHubSpaceId: 'sp-hub',
          spaces: [{ spaceId: 'sp-hub', kind: 'personal', ownerUserId: 'u1' }],
        };
      },
      async cloudShareGet() { calls.push(['cloudShareGet']); return { ok: true, ...shareState }; },
      async cloudShareSet(payload) {
        calls.push(['cloudShareSet', payload]);
        shareState = { ...shareState, enabled: Boolean(payload.enabled), preventSleep: Boolean(payload.preventSleep), status: payload.enabled ? 'online' : 'disabled' };
        return { ok: true, ...shareState };
      },
      async cloudShareStatus() { calls.push(['cloudShareStatus']); return { ok: true, ...shareState }; },
      async cloudShareSetExclusion(payload) {
        calls.push(['cloudShareSetExclusion', payload]);
        const nextIds = payload.excluded ? [payload.workspaceId] : [];
        shareState = { ...shareState, excludedWorkspaceIds: nextIds };
        return { ok: true, ...shareState };
      },
      onStateChanged() { return () => {}; },
    },
  });
  await fullStore.start();
  await fullStore.cloudShareSet({ enabled: true, preventSleep: true });
  assert.equal(fullStore.getSnapshot().cloudShare.enabled, true);
  assert.equal(fullStore.getSnapshot().cloudShare.preventSleep, true);
  await fullStore.cloudShareSetExclusion({ kind: 'workspace', workspaceId: 'ws-local', excluded: true });
  assert.deepEqual(fullStore.getSnapshot().cloudShare.excludedWorkspaceIds, ['ws-local']);
  assert.ok(calls.some((c) => c[0] === 'cloudShareSet'));
  assert.ok(calls.some((c) => c[0] === 'cloudShareSetExclusion'));
  fullStore.dispose();
});

test('multiplexer-boot mounts dual-Space (Hub + Team), keeps Hub alive on Team switch, and enforces read-only vs fail-closed states', async () => {
  const apiListeners = new Set();
  const storeListeners = new Set();
  let state = {
    signedIn: true,
    loaded: true,
    serverOrigin: 'https://cloud.wisle.test',
    proxyBaseUrl: 'http://127.0.0.1:45123',
    user: { id: 'u1' },
    machineId: 'mch_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
    accountHubSpaceId: 'sp-hub',
    activeSpaceId: 'sp-team-1',
    spaces: [
      { spaceId: 'sp-hub', kind: 'personal', ownerUserId: 'u1' },
      { spaceId: 'sp-team-1', kind: 'team', ownerUserId: 'u2' },
      { spaceId: 'sp-team-2', kind: 'team', ownerUserId: 'u3' },
    ],
    deviceState: { state: 'active', canConnect: true, deviceId: 'dev-self' },
  };
  const cloudApi = {
    async getState() { return { ...state }; },
    onStateChanged(fn) {
      apiListeners.add(fn);
      return () => apiListeners.delete(fn);
    },
  };
  const store = {
    isAvailable: () => true,
    getSnapshot: () => state,
    subscribe: (fn) => { storeListeners.add(fn); return () => storeListeners.delete(fn); },
    matchCreateTargetOverride: () => null,
    recordSessionTarget: () => {},
    syncSessionTargets: () => {},
  };
  const emit = (next) => {
    state = { ...state, ...next };
    for (const fn of apiListeners) fn({ ...state });
    for (const fn of storeListeners) fn();
  };

  const createdBackends = [];
  const disposedBackends = [];
  const createStubBackend = (spaceId) => {
    const b = {
      spaceId,
      token: Symbol(spaceId),
      rpc: {
        call: async () => ({ ok: true, value: { items: [] } }),
        open: () => (async function* () {})(),
      },
      dispose() { disposedBackends.push(b); },
    };
    createdBackends.push(b);
    return b;
  };
  const localBackend = {
    rpc: {
      call: async () => ({ ok: true, value: { items: [] } }),
      open: () => (async function* () {})(),
    },
    dispose() {},
  };
  const win = {
    shell: { cloud: cloudApi },
    location: { origin: 'http://127.0.0.1:3000', protocol: 'http:', host: '127.0.0.1:3000' },
  };
  const boot = bootstrapCloudMultiplexer({
    cloudApi,
    cloudStore: store,
    windowObj: win,
    createLocalBackend: () => localBackend,
    createCloudBackend: (spaceId) => createStubBackend(spaceId),
  });
  await boot.sync();

  // Both Account Hub and Team Space 1 mounted; active create target set to sp-team-1
  const hubBackendInitial = createdBackends.find((b) => b.spaceId === 'sp-hub');
  const team1Backend = createdBackends.find((b) => b.spaceId === 'sp-team-1');
  assert.ok(hubBackendInitial, 'expected Account Hub backend mounted');
  assert.ok(team1Backend, 'expected Team Space 1 mounted');
  assert.equal(boot.getMux().transport.$mux.getActiveSpaceId(), 'sp-team-1');
  assert.deepEqual([...boot.getMux().transport.$mux.cloudBackends.keys()].sort(), ['sp-hub', 'sp-team-1']);

  // Switch Team Space 1 -> Team Space 2: Hub backend MUST NOT be recreated or disposed!
  const hubCreateCountBefore = createdBackends.filter((b) => b.spaceId === 'sp-hub').length;
  emit({ activeSpaceId: 'sp-team-2' });
  assert.equal(createdBackends.filter((b) => b.spaceId === 'sp-hub').length, hubCreateCountBefore, 'Account Hub backend must be reused');
  assert.equal(disposedBackends.includes(hubBackendInitial), false, 'Account Hub backend must NOT be disposed on Team switch');
  assert.equal(disposedBackends.includes(team1Backend), true, 'old Team Space 1 backend disposed');
  assert.equal(boot.getMux().transport.$mux.getActiveSpaceId(), 'sp-team-2');
  assert.deepEqual([...boot.getMux().transport.$mux.cloudBackends.keys()].sort(), ['sp-hub', 'sp-team-2']);
  assert.equal(boot.getMux().transport.$mux.cloudBackends.get('sp-hub').raw, hubBackendInitial);

  // Device becomes broken: Team Space detaches, Account Hub stays mounted read-only!
  emit({ deviceState: { state: 'broken', canConnect: false } });
  assert.equal(boot.isActive(), true);
  assert.deepEqual([...boot.getMux().transport.$mux.cloudBackends.keys()], ['sp-hub']);
  assert.equal(boot.getMux().transport.$mux.cloudBackends.get('sp-hub').raw, hubBackendInitial);

  // Device becomes tombstone: strictly fail-closed, detaches ALL including Hub!
  emit({ deviceState: { state: 'tombstone', canConnect: false } });
  assert.equal(boot.isActive(), false);
  assert.equal(disposedBackends.includes(hubBackendInitial), true);

  boot.dispose();
});

test('bundled UI renders WorkspaceRowBadge, duplicate device suffix, workspace exclusion menu, peer/offline banner, AccountCard Cloud Share, and Launcher status row', async () => {
  const { mod, renderTree } = loadBundledClient();
  const t = (key, vars) => translateCloud('zh', key, vars);

  const duplicateDevices = [
    { deviceId: 'dev-1', machineId: 'mch_0000000000000000000000000000a3f9', name: 'MacBook Pro', platform: 'darwin', online: true, cloudSharing: true },
    { deviceId: 'dev-2', machineId: 'mch_0000000000000000000000000000b7e2', name: 'MacBook Pro', platform: 'darwin', online: false, cloudSharing: false },
  ];
  const cloudState = {
    available: true,
    signedIn: true,
    loaded: true,
    busy: false,
    tunnelConnected: true,
    activeSpaceId: 'sp-hub',
    accountHubSpaceId: 'sp-hub',
    user: { id: 'u1', displayName: 'Alice', email: 'alice@example.com' },
    serverOrigin: 'https://cloud.wisle.test',
    serverInfo: { capabilities: { cloudSharing: true } },
    spaces: [{ spaceId: 'sp-hub', name: 'Personal', kind: 'personal', ownerUserId: 'u1' }],
    devices: duplicateDevices,
    deviceState: { state: 'active', canConnect: true, deviceId: 'dev-1' },
    cloudShare: {
      enabled: true,
      preventSleep: false,
      status: 'online',
      corrupt: false,
      machineId: 'mch_0000000000000000000000000000a3f9',
      excludedWorkspaceIds: [],
      excludedWorkspaceRealpaths: [],
    },
    sessionTargets: {},
    sessionTargetMeta: {},
  };
  const useCloudState = () => cloudState;
  const shareSetCalls = [];
  const exclusionCalls = [];
  const cloudStore = {
    isAvailable: () => true,
    getSnapshot: () => cloudState,
    subscribe: () => () => {},
    refreshDetails: async () => {},
    cloudShareSet: async (payload) => { shareSetCalls.push(payload); return { ok: true }; },
    cloudShareSetExclusion: async (payload) => { exclusionCalls.push(payload); return { ok: true }; },
  };

  // 1) CloudWorkspaceRowBadge: null for local & local-primary merged multi-host;
  //    monochrome 14px Cloud SVG icon (NO text pill!) + rich tooltip for sandbox & live-peer
  const WsBadge = mod.createWorkspaceRowBadge({ useCloudState });
  assert.equal(renderTree(WsBadge, { workspaceId: 'ws-local', t }), null);
  assert.equal(renderTree(WsBadge, { workspaceId: 'cloud:sp-hub:ws-sb', isMergedMultiHost: true, isRemoteOnly: false, t }), null);
  const sandboxBadge = renderTree(WsBadge, {
    workspaceId: 'cloud:sp-hub:ws-sb',
    workspace: { workspaceId: 'cloud:sp-hub:ws-sb', path: '/workspace/demo' },
    t,
  });
  assert.equal(sandboxBadge.props.className, 'dshc-wsCloudIcon');
  assert.equal(sandboxBadge.props['data-cloud-workspace-badge'], 'cloud-sandbox');
  assert.equal(textOf(sandboxBadge), '');
  assert.equal(sandboxBadge.children.length, 1);
  assert.equal(sandboxBadge.children[0].type, 'svg');
  assert.equal(sandboxBadge.children[0].props.width, 14);
  assert.equal(sandboxBadge.props.title, '云端沙箱 · Personal · /workspace/demo');

  const peerWsId = 'cloud:sp-hub:peer~mch_0000000000000000000000000000a3f9~ws-1';
  const peerBadge = renderTree(WsBadge, {
    workspaceId: peerWsId,
    workspace: {
      workspaceId: peerWsId,
      path: '/Users/alice/Wisle',
      shareSource: 'live-peer',
      originMachineId: 'mch_0000000000000000000000000000a3f9',
      originHostName: 'MacBook Pro',
      originPlatform: 'darwin',
    },
    t,
  });
  assert.equal(peerBadge.props.className, 'dshc-wsCloudIcon');
  assert.equal(peerBadge.props['data-cloud-workspace-badge'], 'cloud-live-peer');
  assert.equal(textOf(peerBadge), '');
  assert.equal(peerBadge.children[0].type, 'svg');
  assert.equal(peerBadge.children[0].props.width, 14);
  assert.equal(peerBadge.props.title, 'MacBook Pro · a3f9 · macOS · 在线 · /Users/alice/Wisle');

  const offlinePeerWsId = 'cloud:sp-hub:peer~mch_0000000000000000000000000000b7e2~ws-2';
  const offlinePeerBadge = renderTree(WsBadge, {
    workspaceId: offlinePeerWsId,
    workspace: {
      workspaceId: offlinePeerWsId,
      shareSource: 'live-peer',
      originMachineId: 'mch_0000000000000000000000000000b7e2',
      originHostName: 'MacBook Pro',
      originPlatform: 'darwin',
    },
    t,
  });
  assert.equal(offlinePeerBadge.props.className, 'dshc-wsCloudIcon dshc-wsCloudIconOffline');
  assert.equal(textOf(offlinePeerBadge), '');
  assert.equal(offlinePeerBadge.props.title, 'MacBook Pro · b7e2 · macOS · 离线');

  // 2) target: 'workspace' context menu contribution
  const controller = mod.createCloudSessionController({ cloudStore, translate: t });
  const wsMenu = mod.createCloudWorkspaceMenuContribution({ cloudStore, controller, t });
  assert.equal(wsMenu.target, 'workspace');
  assert.equal(wsMenu.resolve({ workspaceId: peerWsId, path: '/remote/repo' }).length, 0, 'remote workspaces must not show local exclusion menu');
  const localItems = wsMenu.resolve({ workspaceId: 'ws-local-1', path: '/Users/alice/repo' });
  assert.equal(localItems.length, 1);
  assert.equal(localItems[0].id, 'cloud-share-exclude-workspace');
  assert.equal(localItems[0].label, '设为仅本地');
  await localItems[0].run();
  assert.deepEqual({ ...exclusionCalls[0] }, { kind: 'workspace', workspaceId: 'ws-local-1', path: '/Users/alice/repo', excluded: true });

  cloudState.cloudShare.excludedWorkspaceIds = ['ws-local-1'];
  const excludedItems = wsMenu.resolve({ workspaceId: 'ws-local-1', path: '/Users/alice/repo' });
  assert.equal(excludedItems[0].id, 'cloud-share-restore-workspace');
  assert.equal(excludedItems[0].label, '恢复云端共享');

  // 3) CloudSessionOverlayHost restrained peer/offline banner
  const peerSessId = 'cloud:sp-hub:peer~mch_0000000000000000000000000000b7e2~s-1';
  let activeSessSnap = { openState: 'error', removed: true, openError: { code: 'peer/offline', message: 'offline' } };
  const mockSessions = {
    list: {
      subscribe: () => () => {},
      getSnapshot: () => ({
        byId: {
          [peerSessId]: {
            id: peerSessId,
            shareSource: 'live-peer',
            originMachineId: 'mch_0000000000000000000000000000b7e2',
            originHostName: 'MacBook Pro',
            retainedBy: { mainView: 1 },
          },
        },
      }),
    },
    get: () => ({ subscribe: () => () => {}, getSnapshot: () => activeSessSnap }),
  };
  const OverlayHost = mod.createCloudSessionOverlayHost({ cloudStore, useCloudState, sessionController: controller, getSessions: () => mockSessions });
  const offlineTree = renderTree(OverlayHost, { t });
  const banner = findAll(offlineTree, (n) => n.props?.['data-cloud-peer-offline-banner'] === 'true')[0];
  assert.ok(banner, 'expected peer/offline overlay banner');
  assert.equal(textOf(banner), '设备「MacBook Pro · b7e2」已离线，上线后自动恢复');

  activeSessSnap = { openState: 'open', removed: false, openError: undefined };
  const onlineTree = renderTree(OverlayHost, { t });
  assert.equal(findAll(onlineTree, (n) => n.props?.['data-cloud-peer-offline-banner'] === 'true').length, 0);

  // 4) AccountCard top-level Cloud Share toggle + promoted same-account devices status
  const AccountSection = mod.createCloudAccountSection({ cloudStore, useCloudState });
  const accTree = renderTree(AccountSection, { t });
  const shareToggleWrap = findAll(accTree, (n) => n.props?.['data-cloud-action'] === 'toggle-cloud-share')[0];
  const shareToggle = shareToggleWrap && findAll(shareToggleWrap, (n) => n.props?.role === 'switch')[0];
  assert.ok(shareToggle, 'expected top-level Cloud Share switch');
  assert.equal(shareToggle.props.role, 'switch');
  assert.equal(shareToggle.props['aria-checked'], true);
  shareToggle.props.onClick();
  assert.deepEqual({ ...shareSetCalls[0] }, { enabled: false, preventSleep: false, preventSuspendWhenSharing: false });
  const preventSleepWrap = findAll(accTree, (n) => n.props?.['data-cloud-action'] === 'toggle-prevent-sleep')[0];
  const preventSleepToggle = preventSleepWrap && findAll(preventSleepWrap, (n) => n.props?.role === 'switch')[0];
  assert.ok(preventSleepToggle, 'expected preventSleep switch when enabled');
  assert.equal(preventSleepToggle.props.role, 'switch');
  assert.equal(preventSleepToggle.props['aria-checked'], false);
  preventSleepToggle.props.onClick();
  assert.deepEqual({ ...shareSetCalls[1] }, { enabled: true, preventSleep: true, preventSuspendWhenSharing: true });
  const promotedDevices = findAll(accTree, (n) => n.props?.['data-cloud-section'] === 'account-devices')[0];
  assert.ok(promotedDevices, 'expected promoted top-level same-account devices list');
  assert.ok(textOf(promotedDevices).includes('MacBook Pro · a3f9'));
  assert.ok(textOf(promotedDevices).includes('云端共享中'));
  assert.equal(findAll(accTree, (n) => n.props?.['data-cloud-section'] === 'trust-grants').length, 0, 'trust grants stay collapsed in advanced settings');

  // 5) CloudLauncher compact status row (non-menuitem label button clicking to account settings)
  const openedSections = [];
  const Launcher = mod.createCloudLauncher({
    slots: { entries: () => [], subscribe: () => () => {} },
    locale: { current: 'zh-CN', subscribe: () => () => {} },
    cloudStore,
    useCloudState,
  });
  const closedLauncher = renderTree(Launcher, { wide: true, openSettings: (sec) => openedSections.push(sec), t });
  const triggerBtn = findAll(closedLauncher, (n) => n.props?.['data-cloud-launcher'])[0];
  triggerBtn.props.onClick();
  const openLauncher = renderTree(Launcher, { wide: true, openSettings: (sec) => openedSections.push(sec), t }, { preserveHooks: true });
  const shareMenuItem = findAll(openLauncher, (n) => n.props?.role === 'menuitem' && n.props['data-menu-id'] === 'cloud-share-status')[0];
  assert.ok(shareMenuItem, 'expected clickable cloud share item in launcher');
  assert.match(textOf(shareMenuItem), /云端共享/);
  assert.match(textOf(shareMenuItem), /已开启/);
  assert.equal(findAll(openLauncher, (n) => n.props['data-menu-id'] === 'cloud-share-status').length, 1);
  // Current device is excluded and there are no other online devices -> no extra device count line.
  assert.equal(findAll(openLauncher, (n) => n.props['data-menu-label'] === 'cloud-share-other-devices').length, 0);
  const menuItemIds = findAll(openLauncher, (n) => n.props?.role === 'menuitem').map((n) => n.props['data-menu-id']);
  assert.deepEqual(menuItemIds, ['cloud-share-status', 'settings', 'account-open']);
  shareMenuItem.props.onClick();
  assert.deepEqual(openedSections, ['account']);

  // Other online devices (current device excluded) append a device line only while sharing is enabled.
  cloudState.devices = [
    ...duplicateDevices,
    { deviceId: 'dev-3', machineId: 'mch_0000000000000000000000000000c4f0', name: 'Office Mac', online: true },
  ];
  cloudState.cloudShare.enabled = true;
  const reopenTrigger = findAll(openLauncher, (n) => n.type === 'button' && n.props['aria-haspopup'] === 'menu')[0];
  reopenTrigger.props.onClick();
  const openWithOther = renderTree(Launcher, { wide: true, openSettings: (sec) => openedSections.push(sec), t }, { preserveHooks: true });
  const otherLine = findAll(openWithOther, (n) => n.props['data-menu-label'] === 'cloud-share-other-devices')[0];
  assert.ok(otherLine, 'expected other-online-devices line');
  assert.equal(textOf(otherLine), '其他 1 台设备在线');
  assert.equal(textOf(findAll(openWithOther, (n) => n.props['data-menu-id'] === 'cloud-share-status')[0]), '云端共享已开启');

  cloudState.cloudShare.enabled = false;
  const openShareOff = renderTree(Launcher, { wide: true, openSettings: (sec) => openedSections.push(sec), t }, { preserveHooks: true });
  assert.equal(findAll(openShareOff, (n) => n.props['data-menu-label'] === 'cloud-share-other-devices').length, 0);
  assert.equal(textOf(findAll(openShareOff, (n) => n.props['data-menu-id'] === 'cloud-share-status')[0]), '云端共享未开启');
});

test('mergeCloudState ingests Wave 1B cloudShareState / preventSuspendWhenSharing / online aliases', () => {
  const merged = mergeCloudState(createEmptyCloudState(), {
    signedIn: true,
    user: { id: 'u1' },
    activeSpaceId: 'sp-hub',
    accountHubSpaceId: 'sp-hub',
    cloudShareState: {
      enabled: true,
      preventSuspendWhenSharing: true,
      online: true,
      machineId: 'mch_0123456789abcdef0123456789abcdef',
      exclusions: { excludedWorkspaceIds: ['ws-1'] },
    },
  });
  assert.equal(merged.machineId, 'mch_0123456789abcdef0123456789abcdef');
  assert.equal(merged.cloudShare.enabled, true);
  assert.equal(merged.cloudShare.preventSleep, true);
  assert.equal(merged.cloudShare.status, 'online');
  assert.deepEqual(merged.cloudShare.excludedWorkspaceIds, ['ws-1']);
});

test('profileSync initializes to null and resets across sign-out and account switch while surviving same-account space switch', () => {
  const empty = createEmptyCloudState();
  assert.equal(empty.profileSync, null, 'createEmptyCloudState must initialize profileSync to null');

  const signedInU1 = {
    ...mergeCloudState(empty, {
      signedIn: true,
      serverOrigin: 'https://cloud.example',
      user: { id: 'u1' },
      activeSpaceId: 'sp-hub-1',
      accountHubSpaceId: 'sp-hub-1',
      spaces: [
        { spaceId: 'sp-hub-1', kind: 'personal', ownerUserId: 'u1' },
        { spaceId: 'sp-team-1', kind: 'team', ownerUserId: 'u9' },
      ],
    }),
    profileSync: { enabled: true, syncing: false, accountHubReady: true, lastSyncAtMs: 1234, lastSyncStatus: 'ok', lastError: '' },
  };

  // Same-account space switch preserves profileSync
  const switchedSpace = mergeCloudState(signedInU1, {
    signedIn: true,
    serverOrigin: 'https://cloud.example',
    user: { id: 'u1' },
    activeSpaceId: 'sp-team-1',
    accountHubSpaceId: 'sp-hub-1',
    spaces: signedInU1.spaces,
  });
  assert.equal(switchedSpace.profileSync?.enabled, true, 'same-account space switch should keep profileSync');

  // Account switch (u1 -> u2) resets profileSync to null
  const switchedAccount = mergeCloudState(switchedSpace, {
    signedIn: true,
    serverOrigin: 'https://cloud.example',
    user: { id: 'u2' },
    activeSpaceId: 'sp-hub-2',
    accountHubSpaceId: 'sp-hub-2',
    spaces: [{ spaceId: 'sp-hub-2', kind: 'personal', ownerUserId: 'u2' }],
  });
  assert.equal(switchedAccount.profileSync, null, 'account switch must reset stale profileSync to null');

  // Sign-out resets profileSync to null
  const signedOut = mergeCloudState(signedInU1, { signedIn: false });
  assert.equal(signedOut.profileSync, null, 'sign-out must reset stale profileSync to null');
});

test('createCloudStore queries listDevices with verified accountHubSpaceId even when activeSpaceId is a Team Space', async () => {
  const listDevicesCalls = [];
  const store = createCloudStore({
    cloudApi: {
      async getState() {
        return {
          signedIn: true,
          serverOrigin: 'https://cloud.example',
          user: { id: 'u1' },
          activeSpaceId: 'sp-team-1',
          accountHubSpaceId: 'sp-hub-1',
          spaces: [
            { spaceId: 'sp-hub-1', kind: 'personal', ownerUserId: 'u1' },
            { spaceId: 'sp-team-1', kind: 'team', ownerUserId: 'u9' },
          ],
          deviceState: { state: 'active', canConnect: true, deviceId: 'dev-self' },
          tunnelConnected: true,
        };
      },
      onStateChanged() { return () => {}; },
      async listDevices(opts) {
        listDevicesCalls.push(opts);
        return {
          localDevices: [],
          serverDevices: [
            { deviceId: 'dev-peer', machineId: 'mch_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa', name: 'Office Mac', spaceId: 'sp-hub-1', online: true, cloudShareEnabled: true },
          ],
        };
      },
      async listSyncedCredentials() { return { items: [] }; },
      async getBillingSummary() { return { ok: false, enabled: false, code: 'BILLING_DISABLED' }; },
      async listLinkedServers() { return { enabled: false, servers: [] }; },
    },
  });

  await store.start();
  assert.equal(listDevicesCalls.length, 1);
  assert.deepEqual(listDevicesCalls[0], { spaceId: 'sp-hub-1' }, 'listDevices must query accountHubSpaceId rather than Team activeSpaceId');
  assert.equal(store.getSnapshot().devices.length, 1);
  assert.equal(store.getSnapshot().devices[0].deviceId, 'dev-peer');
  store.dispose();
});

test('BUG-E2: PeerOfflineOverlayBanner renders after api-session/removed deletes list.byId and HeroTargetSelector flips footer dot offline', async () => {
  const { mod, renderTree } = loadBundledClient();
  const t = (key, vars) => translateCloud('zh', key, vars);
  const peerSessId = 'cloud:spc_hub_qa:peer~mch_00000000000000000000000000001111~sess_win_api_1';
  const cloudState = {
    signedIn: true,
    busy: false,
    activeSpaceId: 'spc_hub_qa',
    accountHubSpaceId: 'spc_hub_qa',
    spaces: [{ spaceId: 'spc_hub_qa', name: '个人云端中枢', kind: 'personal' }],
    serverDevices: [
      { deviceId: 'dev_win_a', machineId: 'mch_00000000000000000000000000001111', name: 'Windows-Workstation', platform: 'win32', online: true, cloudShareEnabled: true },
      { deviceId: 'dev_win_b', machineId: 'mch_00000000000000000000000000002222', name: 'Windows-Workstation', platform: 'win32', online: true, cloudShareEnabled: true },
    ],
    devices: [],
    localDevices: [],
    deviceState: { deviceId: 'dev_self', state: 'active', canConnect: true },
    tunnelConnected: true,
    sessionTargets: {},
    sessionTargetMeta: {},
  };
  const useCloudState = () => cloudState;
  const cloudStore = { isAvailable: () => true, getSnapshot: () => cloudState, subscribe: () => () => {} };
  const controller = mod.createCloudSessionController({ cloudStore, translate: t });

  let sessionSnap = {
    openState: 'error',
    removed: true,
    openError: {
      code: 'peer/offline',
      message: 'Device Windows-Workstation is offline',
      details: { originMachineId: 'mch_00000000000000000000000000001111', originHostName: 'Windows-Workstation' },
    },
  };
  const sessionFace = { subscribe: () => () => {}, getSnapshot: () => sessionSnap };
  // Real ClientSessions shape: api-session/removed deleted peerSessId from list.byId, NO .get() method, ONLY .binding()/.retainInfo().
  const evictedSessionsSvc = {
    list: { subscribe: () => () => {}, getSnapshot: () => ({ byId: {} }) },
    binding: (id) => (id === peerSessId ? { sessionId: peerSessId, session: sessionFace } : undefined),
    retainInfo: (id) => ({
      subscribe: () => () => {},
      getSnapshot: () => ({ retainedBy: id === peerSessId ? { mainView: 1 } : {} }),
    }),
  };
  const uiSessionSvc = {
    adapter: {
      current: {
        subscribe: () => () => {},
        getSnapshot: () => ({ key: peerSessId, props: { sessionId: peerSessId }, hooks: { session: sessionFace } }),
      },
    },
  };
  let activePanelId = null;
  const layoutSvc = {
    panelInfo: { subscribe: () => () => {}, getSnapshot: () => ({ activePanelId }) },
  };

  // 1) Banner renders cleanly after api-session/removed empties list.byId (and AppFrame passes no usePanelInfo)
  const OverlayHost = mod.createCloudSessionOverlayHost({
    cloudStore,
    useCloudState,
    sessionController: controller,
    getSessions: () => evictedSessionsSvc,
    getUiSession: () => uiSessionSvc,
    getLayout: () => layoutSvc,
  });
  const offlineTree = renderTree(OverlayHost, { t });
  const banner = findAll(offlineTree, (n) => n.props?.['data-cloud-peer-offline-banner'] === 'true')[0];
  assert.ok(banner, 'PeerOfflineOverlayBanner must render even when list.byId has evicted the removed session');
  assert.equal(textOf(banner), '设备「Windows-Workstation · 1111」已离线，上线后自动恢复');

  // Hides while global settings panel is open
  activePanelId = 'settings';
  const settingsTree = renderTree(OverlayHost, { t });
  assert.equal(findAll(settingsTree, (n) => n.props?.['data-cloud-peer-offline-banner'] === 'true').length, 0);
  activePanelId = null;

  // 2) Fallback without uiSessionSvc: remembers mainView session across list.byId eviction via retainInfo/binding
  let listedById = {
    [peerSessId]: { id: peerSessId, retainedBy: { mainView: 1 }, shareSource: 'live-peer' },
  };
  const fallbackSessionsSvc = {
    list: { subscribe: () => () => {}, getSnapshot: () => ({ byId: listedById }) },
    binding: (id) => (id === peerSessId ? { sessionId: peerSessId, session: sessionFace } : undefined),
    retainInfo: (id) => ({ getSnapshot: () => ({ retainedBy: id === peerSessId ? { mainView: 1 } : {} }) }),
  };
  const FallbackOverlay = mod.createCloudSessionOverlayHost({
    cloudStore,
    useCloudState,
    sessionController: controller,
    getSessions: () => fallbackSessionsSvc,
  });
  sessionSnap = { openState: 'open', removed: false, openError: null };
  assert.equal(findAll(renderTree(FallbackOverlay, { t }), (n) => n.props?.['data-cloud-peer-offline-banner'] === 'true').length, 0);
  listedById = {};
  sessionSnap = {
    openState: 'error',
    removed: true,
    openError: { code: 'peer/offline', message: 'offline', details: { originHostName: 'Windows-Workstation' } },
  };
  const rememberedTree = renderTree(FallbackOverlay, { t }, { preserveHooks: true });
  const rememberedBanner = findAll(rememberedTree, (n) => n.props?.['data-cloud-peer-offline-banner'] === 'true')[0];
  assert.ok(rememberedBanner, 'banner must still render after list.byId deletes the retained mainView session');

  // 3) HeroTargetSelector footer dot flips from green online dot to muted neutral offline dot on peer/offline
  const Selector = mod.createHeroTargetSelector({
    cloudStore,
    useCloudState,
    sessionController: controller,
    getSessions: () => evictedSessionsSvc,
  });
  const offlineSelTree = renderTree(Selector, { t, sessionId: peerSessId, variant: 'composer' });
  const offlineDots = findAll(offlineSelTree, (n) => typeof n.props?.className === 'string' && n.props.className.includes('dshc-machineDot'));
  assert.ok(offlineDots.length > 0, 'expected footer status dot');
  assert.equal(offlineDots[0].props.className, 'dshc-machineDot', 'peer/offline session must render neutral offline dot, not green online dot');

  sessionSnap = { openState: 'open', removed: false, openError: null };
  const onlineSelTree = renderTree(Selector, { t, sessionId: peerSessId, variant: 'composer' });
  const onlineDots = findAll(onlineSelTree, (n) => typeof n.props?.className === 'string' && n.props.className.includes('dshc-machineDot'));
  assert.equal(onlineDots[0].props.className, 'dshc-machineDot dshc-machineDotOnline', 'recovered online peer session restores green dot');
});

test('BUG-01 & BUG-02: bundled CSS replaces text pills with clean monochrome .dshc-wsCloudIcon and .dshc-sessionCloudIcon', () => {
  const bundle = fs.readFileSync(path.join(PLUGIN_ROOT, 'client/client.js'), 'utf8');
  assert.doesNotMatch(bundle, /\.dshc-wsBadge\s*\{/);
  assert.doesNotMatch(bundle, /\.dshc-wsBadgeText\s*\{/);
  assert.match(bundle, /\.dshc-wsCloudIcon\s*\{[^}]*display:\s*inline-flex;[^}]*align-items:\s*center;[^}]*flex:\s*none;[^}]*color:\s*var\(--dsw-alias-label-tertiary\);/s);
  assert.match(bundle, /\.dshc-sessionCloudIcon\s*\{[^}]*display:\s*inline-flex;[^}]*align-items:\s*center;[^}]*flex:\s*none;[^}]*color:\s*var\(--dsw-alias-label-tertiary\);/s);
});

test('BUG-02: sidebar session row badge silences local sessions while showing 13px cloud icon across single-source remote, merged, and card modes', () => {
  const { mod, renderTree } = loadBundledClient();
  const t = (key, vars) => translateCloud('zh', key, vars);
  const peerSessId = 'cloud:sp-hub:peer~mch_0000000000000000000000000000d9ea~s-1';
  const offlinePeerSessId = 'cloud:sp-hub:peer~mch_0000000000000000000000000000cafe~s-2';
  const sandboxSessId = 'cloud:sp-hub:sb-1';
  const cloudState = {
    signedIn: true,
    activeSpaceId: 'sp-hub',
    spaces: [{ spaceId: 'sp-hub', name: 'Personal' }],
    serverDevices: [
      { deviceId: 'dev-mac', machineId: 'mch_0000000000000000000000000000d9ea', name: 'chisadeMac-mini.local', platform: 'darwin', online: true },
      { deviceId: 'dev-linux', machineId: 'mch_0000000000000000000000000000cafe', name: 'build-box', platform: 'linux', online: false },
    ],
    devices: [],
    localDevices: [],
    sessionTargets: { [sandboxSessId]: 'cloud-sandbox' },
    sessionTargetMeta: {},
  };
  const RowBadge = mod.createSessionRowBadge({ useCloudState: () => cloudState });
  const useSessions = (sel) => sel({
    byId: {
      'local-s1': { cwd: 'C:\\repo\\Wisle' },
      [peerSessId]: { shareSource: 'live-peer', originMachineId: 'mch_0000000000000000000000000000d9ea', originHostName: 'chisadeMac-mini.local', originPlatform: 'darwin' },
      [offlinePeerSessId]: { shareSource: 'live-peer', originMachineId: 'mch_0000000000000000000000000000cafe', originHostName: 'build-box', originPlatform: 'linux' },
    },
  });

  // Local sessions ALWAYS return null in directory mode and card mode (no LaptopIcon!)
  assert.equal(renderTree(RowBadge, { sessionId: 'local-s1', useSessions, cardLayout: false, isMergedMultiHost: false, isRemoteOnly: false, t }), null);
  assert.equal(renderTree(RowBadge, { sessionId: 'local-s1', useSessions, cardLayout: true, isMergedMultiHost: false, isRemoteOnly: false, t }), null);
  assert.equal(renderTree(RowBadge, { sessionId: 'local-s1', useSessions, cardLayout: false, isMergedMultiHost: true, isRemoteOnly: false, t }), null);

  // Remote session inside single-source remote workspace also renders 13px monochrome Cloud SVG icon + tooltip
  const singleRemotePeerBadge = renderTree(RowBadge, { sessionId: peerSessId, useSessions, cardLayout: false, isMergedMultiHost: false, isRemoteOnly: true, t });
  assert.equal(singleRemotePeerBadge.props.className, 'dshc-sessionCloudIcon');
  assert.equal(singleRemotePeerBadge.props['data-cloud-badge'], 'cloud-live-peer');
  assert.equal(textOf(singleRemotePeerBadge), '');
  assert.equal(singleRemotePeerBadge.children[0].type, 'svg');
  assert.equal(singleRemotePeerBadge.children[0].props.width, 13);
  assert.equal(singleRemotePeerBadge.props.title, 'chisadeMac-mini · macOS · 在线');

  // Offline peer session inside single-source remote workspace keeps muted class & offline tooltip
  const singleRemoteOfflineBadge = renderTree(RowBadge, { sessionId: offlinePeerSessId, useSessions, cardLayout: false, isMergedMultiHost: false, isRemoteOnly: true, t });
  assert.equal(singleRemoteOfflineBadge.props.className, 'dshc-sessionCloudIcon dshc-sessionCloudIconOffline');
  assert.equal(singleRemoteOfflineBadge.props['data-cloud-badge'], 'cloud-live-peer');
  assert.equal(textOf(singleRemoteOfflineBadge), '');
  assert.equal(singleRemoteOfflineBadge.children[0].type, 'svg');
  assert.equal(singleRemoteOfflineBadge.children[0].props.width, 13);
  assert.equal(singleRemoteOfflineBadge.props.title, 'build-box · Linux · 离线');

  // Cloud sandbox session inside single-source remote workspace also renders 13px monochrome Cloud SVG icon
  const singleRemoteSandboxBadge = renderTree(RowBadge, { sessionId: sandboxSessId, useSessions, cardLayout: false, isMergedMultiHost: false, isRemoteOnly: true, t });
  assert.equal(singleRemoteSandboxBadge.props.className, 'dshc-sessionCloudIcon');
  assert.equal(singleRemoteSandboxBadge.props['data-cloud-badge'], 'cloud-sandbox');
  assert.equal(textOf(singleRemoteSandboxBadge), '');
  assert.equal(singleRemoteSandboxBadge.children[0].type, 'svg');
  assert.equal(singleRemoteSandboxBadge.children[0].props.width, 13);
  assert.equal(singleRemoteSandboxBadge.props.title, '云端沙箱 · Personal');

  // Remote session inside merged multi-host folder renders 13px monochrome Cloud SVG icon + clean tooltip (no .local, no d9ea)
  const mergedPeerBadge = renderTree(RowBadge, { sessionId: peerSessId, useSessions, cardLayout: false, isMergedMultiHost: true, isRemoteOnly: false, t });
  assert.equal(mergedPeerBadge.props.className, 'dshc-sessionCloudIcon');
  assert.equal(mergedPeerBadge.props['data-cloud-badge'], 'cloud-live-peer');
  assert.equal(textOf(mergedPeerBadge), '');
  assert.equal(mergedPeerBadge.children[0].type, 'svg');
  assert.equal(mergedPeerBadge.children[0].props.width, 13);
  assert.equal(mergedPeerBadge.props.title, 'chisadeMac-mini · macOS · 在线');

  // Remote session in card/flat mode renders 13px monochrome Cloud SVG icon even if isRemoteOnly is true
  const cardPeerBadge = renderTree(RowBadge, { sessionId: peerSessId, useSessions, cardLayout: true, isMergedMultiHost: false, isRemoteOnly: true, t });
  assert.equal(cardPeerBadge.props.className, 'dshc-sessionCloudIcon');
  assert.equal(textOf(cardPeerBadge), '');
  assert.equal(cardPeerBadge.props.title, 'chisadeMac-mini · macOS · 在线');

  // Offline peer session uses restrained muted class & offline tooltip
  const offlineBadge = renderTree(RowBadge, { sessionId: offlinePeerSessId, useSessions, cardLayout: true, t });
  assert.equal(offlineBadge.props.className, 'dshc-sessionCloudIcon dshc-sessionCloudIconOffline');
  assert.equal(offlineBadge.props.title, 'build-box · Linux · 离线');
});

test('BUG-10: single machine with revoked history or mixed deviceId/machineId records never gets bogus suffix while true duplicates disambiguate', () => {
  const { mod, renderTree } = loadBundledClient();
  const t = (key, vars) => translateCloud('zh', key, vars);
  const singleMachineState = {
    signedIn: true,
    activeSpaceId: 'sp-hub',
    spaces: [{ spaceId: 'sp-hub', name: 'Personal' }],
    serverDevices: [
      { deviceId: 'dev_active_1', machineId: 'mch_0000000000000000000000000000d9ea', name: 'Ayase', platform: 'win32', online: true },
      { deviceId: 'dev_revoked_1', machineId: 'mch_00000000000000000000000000001111', name: 'Ayase', platform: 'win32', revoked: true },
      { deviceId: 'dev_tombstone_1', machineId: 'mch_00000000000000000000000000002222', name: 'Ayase', platform: 'win32', state: 'tombstone' },
      { deviceId: 'dev_revoked_status', machineId: 'mch_00000000000000000000000000003333', name: 'Ayase', platform: 'win32', status: 'revoked' },
    ],
    // Mixed record missing machineId across devices & localDevices
    devices: [
      { deviceId: 'dev_active_1', name: 'Ayase', platform: 'win32', online: true },
    ],
    localDevices: [
      { deviceId: 'dev_active_1', name: 'Ayase', isCurrent: true },
    ],
  };

  const WsBadge = mod.createWorkspaceRowBadge({ useCloudState: () => singleMachineState });
  const peerWsId = 'cloud:sp-hub:peer~mch_0000000000000000000000000000d9ea~ws-1';
  const singleBadge = renderTree(WsBadge, {
    workspaceId: peerWsId,
    workspace: {
      workspaceId: peerWsId,
      shareSource: 'live-peer',
      originMachineId: 'mch_0000000000000000000000000000d9ea',
      originDeviceId: 'dev_active_1',
      originHostName: 'Ayase',
      originPlatform: 'win32',
    },
    t,
  });
  assert.equal(singleBadge.props.title, 'Ayase · Windows · 在线');
  assert.equal(singleBadge.props.title.includes('d9ea'), false);

  // Even when serverDevices record omits machineId entirely (only deviceId matches originDeviceId)
  const noMachineIdState = {
    signedIn: true,
    activeSpaceId: 'sp-hub',
    serverDevices: [{ deviceId: 'dev_mac_only', name: 'chisadeMac-mini.local', platform: 'darwin', online: true }],
    devices: [],
    localDevices: [],
  };
  const WsBadgeNoMch = mod.createWorkspaceRowBadge({ useCloudState: () => noMachineIdState });
  const macWsId = 'cloud:sp-hub:peer~mch_0000000000000000000000000000d9ea~ws-mac';
  const macBadge = renderTree(WsBadgeNoMch, {
    workspaceId: macWsId,
    workspace: {
      workspaceId: macWsId,
      shareSource: 'live-peer',
      originMachineId: 'mch_0000000000000000000000000000d9ea',
      originDeviceId: 'dev_mac_only',
      originHostName: 'chisadeMac-mini.local',
      originPlatform: 'darwin',
    },
    t,
  });
  assert.equal(macBadge.props.title, 'chisadeMac-mini · macOS · 在线');
  assert.equal(macBadge.props.title.includes('d9ea'), false);

  // Two genuinely distinct active machines with identical name still disambiguate cleanly
  const twoActiveState = {
    signedIn: true,
    activeSpaceId: 'sp-hub',
    serverDevices: [
      { deviceId: 'dev_1', machineId: 'mch_0000000000000000000000000000a3f9', name: 'MacBook Pro', platform: 'darwin', online: true },
      { deviceId: 'dev_2', machineId: 'mch_0000000000000000000000000000b7e2', name: 'MacBook Pro', platform: 'darwin', online: true },
    ],
    devices: [],
    localDevices: [],
  };
  const WsBadgeDup = mod.createWorkspaceRowBadge({ useCloudState: () => twoActiveState });
  const dupBadge = renderTree(WsBadgeDup, {
    workspaceId: 'cloud:sp-hub:peer~mch_0000000000000000000000000000a3f9~ws-dup',
    workspace: {
      workspaceId: 'cloud:sp-hub:peer~mch_0000000000000000000000000000a3f9~ws-dup',
      shareSource: 'live-peer',
      originMachineId: 'mch_0000000000000000000000000000a3f9',
      originDeviceId: 'dev_1',
      originHostName: 'MacBook Pro',
      originPlatform: 'darwin',
    },
    t,
  });
  assert.equal(dupBadge.props.title, 'MacBook Pro · a3f9 · macOS · 在线');
});

test('BUG-D1 & BUG-D3: multiplexer-boot clears cloud sessions BEFORE detach/reconnect on sign-out & account switch and localizes LIVE_PEER_DELETE_SOURCE_ONLY', async () => {
  const apiListeners = new Set();
  const eventsOrder = [];
  let state = {
    signedIn: true,
    loaded: true,
    serverOrigin: 'https://cloud.wisle.test',
    proxyBaseUrl: 'http://127.0.0.1:45123',
    user: { id: 'user_a' },
    machineId: 'mch_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
    accountHubSpaceId: 'spc_hub_qa_a',
    activeSpaceId: 'spc_hub_qa_a',
    spaces: [{ spaceId: 'spc_hub_qa_a', kind: 'personal', ownerUserId: 'user_a' }],
    deviceState: { state: 'active', canConnect: true, deviceId: 'dev_a' },
  };
  const fakeWin = {};
  const cloudApi = {
    async getState() { return { ...state }; },
    onStateChanged(fn) {
      apiListeners.add(fn);
      return () => apiListeners.delete(fn);
    },
  };
  const store = {
    isAvailable: () => true,
    getSnapshot: () => state,
    subscribe: () => () => {},
    matchCreateTargetOverride: () => null,
    recordSessionTarget: () => {},
    syncSessionTargets: () => {},
  };
  const emit = (next) => {
    state = { ...state, ...next };
    for (const fn of apiListeners) fn({ ...state });
  };
  const boot = bootstrapCloudMultiplexer({
    cloudApi,
    cloudStore: store,
    windowObj: fakeWin,
    connection: { reconnect: () => eventsOrder.push('reconnect') },
    onAccountContextCleared: (info) => eventsOrder.push(`cleared:${info.reason}`),
    createLocalBackend: () => ({
      rpc: {
        async call() { return { ok: true, value: {} }; },
        open() { return { [Symbol.asyncIterator]: () => ({ next: () => new Promise(() => {}) }) }; },
      },
      dispose: () => eventsOrder.push('dispose-local'),
    }),
    createCloudBackend: (spaceId) => ({
      spaceId,
      rpc: {
        async call(_ch, ep) {
          if (ep === 'workspace/delete') {
            return {
              ok: false,
              error: { code: 'LIVE_PEER_DELETE_SOURCE_ONLY', message: 'Shared peer sessions and workspaces can only be deleted on their source device' },
            };
          }
          return { ok: true, value: {} };
        },
        open() { return { [Symbol.asyncIterator]: () => ({ next: () => new Promise(() => {}) }) }; },
      },
      dispose: () => eventsOrder.push(`dispose-cloud:${spaceId}`),
    }),
  });

  await boot.sync();
  assert.equal(boot.isActive(), true);

  // BUG-D3: LIVE_PEER_DELETE_SOURCE_ONLY error message is localized by wrappedRpc.call
  const delRes = await fakeWin.__DSH_TRANSPORT__.rpc.call('/api', 'workspace/delete', {
    args: { workspaceId: 'cloud:spc_hub_qa_a:peer~mch_00000000000000000000000000001111~ws_1' },
  });
  assert.equal(delRes.ok, false);
  assert.equal(delRes.error.code, 'LIVE_PEER_DELETE_SOURCE_ONLY');
  assert.equal(delRes.error.message, translateCloud('zh', 'cloudShare.livePeerDeleteSourceOnly'));

  // BUG-D1 (sign-out): onAccountContextCleared fires BEFORE dispose/reconnect
  eventsOrder.length = 0;
  emit({ signedIn: false, user: null, activeSpaceId: '', accountHubSpaceId: '', spaces: [], proxyBaseUrl: null });
  assert.equal(boot.isActive(), false);
  assert.equal(eventsOrder[0], 'cleared:sign-out');
  assert.ok(eventsOrder.indexOf('cleared:sign-out') < eventsOrder.indexOf('dispose-cloud:spc_hub_qa_a'));
  assert.ok(eventsOrder.indexOf('cleared:sign-out') < eventsOrder.indexOf('reconnect'));

  // Sign back in as Account A, then switch directly to Account B
  emit({
    signedIn: true,
    user: { id: 'user_a' },
    proxyBaseUrl: 'http://127.0.0.1:45123',
    accountHubSpaceId: 'spc_hub_qa_a',
    activeSpaceId: 'spc_hub_qa_a',
    spaces: [{ spaceId: 'spc_hub_qa_a', kind: 'personal', ownerUserId: 'user_a' }],
  });
  eventsOrder.length = 0;
  emit({
    signedIn: true,
    user: { id: 'user_b' },
    proxyBaseUrl: 'http://127.0.0.1:45123',
    accountHubSpaceId: 'spc_hub_qa_b',
    activeSpaceId: 'spc_hub_qa_b',
    spaces: [{ spaceId: 'spc_hub_qa_b', kind: 'personal', ownerUserId: 'user_b' }],
  });
  assert.equal(eventsOrder[0], 'cleared:account-switch');
  assert.ok(eventsOrder.indexOf('cleared:account-switch') < eventsOrder.indexOf('dispose-cloud:spc_hub_qa_a'));
  boot.dispose();
});

test('BUG-D1: PeerOfflineOverlayBanner clears remembered Account A session on sign-out and signed-out peer never shows online green dot', () => {
  const { mod, renderTree } = loadBundledClient();
  const t = (key, vars) => translateCloud('zh', key, vars);
  const peerSessId = 'cloud:spc_hub_qa_a:peer~mch_00000000000000000000000000001111~sess_a';
  let cloudState = {
    signedIn: true,
    busy: false,
    serverOrigin: 'https://cloud.wisle.test',
    user: { id: 'user_a' },
    activeSpaceId: 'spc_hub_qa_a',
    accountHubSpaceId: 'spc_hub_qa_a',
    spaces: [{ spaceId: 'spc_hub_qa_a', name: 'A Hub', kind: 'personal' }],
    serverDevices: [{ deviceId: 'dev_a', machineId: 'mch_00000000000000000000000000001111', name: 'Win-A', online: true, cloudShareEnabled: true }],
    devices: [],
    localDevices: [],
    deviceState: { deviceId: 'dev_self', state: 'active', canConnect: true },
    tunnelConnected: true,
    sessionTargets: {},
    sessionTargetMeta: {},
  };
  const useCloudState = () => cloudState;
  const cloudStore = { isAvailable: () => true, getSnapshot: () => cloudState, subscribe: () => () => {} };
  const controller = mod.createCloudSessionController({ cloudStore, translate: t });
  const sessionSnap = {
    openState: 'error',
    removed: true,
    openError: { code: 'peer/offline', message: 'offline', details: { originHostName: 'Win-A' } },
  };
  const sessionFace = { subscribe: () => () => {}, getSnapshot: () => sessionSnap };
  const sessionsSvc = {
    list: { subscribe: () => () => {}, getSnapshot: () => ({ byId: { [peerSessId]: { id: peerSessId, retainedBy: { mainView: 1 } } } }) },
    binding: (id) => (id === peerSessId ? { sessionId: peerSessId, session: sessionFace } : undefined),
    retainInfo: (id) => ({ getSnapshot: () => ({ retainedBy: id === peerSessId ? { mainView: 1 } : {} }) }),
  };
  const OverlayHost = mod.createCloudSessionOverlayHost({
    cloudStore,
    useCloudState,
    sessionController: controller,
    getSessions: () => sessionsSvc,
  });
  // While signed in as Account A, banner renders
  assert.equal(findAll(renderTree(OverlayHost, { t }), (n) => n.props?.['data-cloud-peer-offline-banner'] === 'true').length, 1);

  // Sign out -> banner immediately vanishes even if stale session ref existed
  cloudState = { ...cloudState, signedIn: false, user: null, serverDevices: [], spaces: [] };
  assert.equal(
    findAll(renderTree(OverlayHost, { t }, { preserveHooks: true }), (n) => n.props?.['data-cloud-peer-offline-banner'] === 'true').length,
    0,
    'signed-out state must never render Account A PeerOfflineOverlayBanner',
  );

  // HeroTargetSelector for a stale peer session while signed out must NOT show a green online dot
  const Selector = mod.createHeroTargetSelector({
    cloudStore,
    useCloudState,
    sessionController: controller,
    getSessions: () => sessionsSvc,
  });
  const selTree = renderTree(Selector, { t, sessionId: peerSessId, variant: 'composer' });
  const greenDots = findAll(selTree, (n) => typeof n.props?.className === 'string' && n.props.className.includes('dshc-machineDotOnline'));
  assert.equal(greenDots.length, 0, 'signed-out peer session must NEVER render a green online dot');
});

test('formatDisambiguatedDeviceName ignores offline legacy rows without machineId when active device has machineId', async () => {
  const { formatDisambiguatedDeviceName } = await import('../client-src/device-display.js');
  const devices = [
    { deviceId: 'dev_active', machineId: 'mch_0fb2670220284d4284a62a3d8730d9ea', name: 'Ayase', online: true },
    { deviceId: 'dev_old1', machineId: null, name: 'Ayase', online: false, status: 'offline' },
    { deviceId: 'dev_old2', machineId: null, name: 'Ayase', online: false, status: 'offline' },
  ];
  assert.equal(formatDisambiguatedDeviceName('Ayase', 'mch_0fb2670220284d4284a62a3d8730d9ea', devices), 'Ayase');
});

test('createSessionHandoffActions and tab CloudSessionRowBadge return null for managed bot sessions', () => {
  const { mod, renderTree } = loadBundledClient();
  const t = (key) => key;
  const peerSessId = 'cloud:sp_hub:peer~mch_0fb2670220284d4284a62a3d8730d9ea~sess_home';
  const cloudState = {
    signedIn: true,
    user: { id: 'u_alice' },
    accountHubSpaceId: 'sp_hub',
    activeSpaceId: 'sp_hub',
    spaces: [{ id: 'sp_hub', spaceId: 'sp_hub', kind: 'personal' }],
    serverDevices: [{ deviceId: 'dev_a', machineId: 'mch_0fb2670220284d4284a62a3d8730d9ea', name: 'Ayase', online: true, cloudShareEnabled: true }],
    devices: [],
    localDevices: [],
    deviceState: { deviceId: 'dev_self', state: 'active', canConnect: true },
    tunnelConnected: true,
    sessionTargets: {},
    sessionTargetMeta: {},
  };
  const useCloudState = () => cloudState;
  const cloudStore = { isAvailable: () => true, getSnapshot: () => cloudState, subscribe: () => () => {} };
  const useSessions = (sel) => sel({
    byId: {
      [peerSessId]: {
        id: peerSessId,
        botId: 'peer~mch_0fb2670220284d4284a62a3d8730d9ea~bot_fish',
        presentation: { owner: 'dsh-bots:home' },
      },
    },
  });
  const HeaderActions = mod.createSessionHandoffActions({ cloudStore, useCloudState });
  assert.equal(renderTree(HeaderActions, { sessionId: peerSessId, useSessions, t }), null);
  const TabBadge = mod.createSessionRowBadge({ useCloudState, tab: true });
  assert.equal(renderTree(TabBadge, { sessionId: peerSessId, useSessions, t }), null);
});
