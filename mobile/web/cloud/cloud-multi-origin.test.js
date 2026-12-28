import test from 'node:test';
import assert from 'node:assert/strict';
import {
  CLOUD_SESSION_KEY,
  CLOUD_SESSIONS_MAP_KEY,
  OFFICIAL_CLOUD_URL,
  clearCloudSession,
  loadAllCloudSessions,
  loadCloudSession,
  loadCloudSessionForOrigin,
  saveCloudSession,
  switchActiveCloudOrigin,
} from './cloud-store.js';
import {
  runSwitchLinkedNode,
} from './cloud-linked-servers.js';
import { createLinkedServersUiState } from './cloud-session-ops.js';
import {
  buildUnifiedTargetItems,
  renderUnifiedTargetSwitcher,
} from './cloud-target-switcher.js';

function createMemoryStorage() {
  const map = new Map();
  return {
    getItem(k) { return map.has(k) ? map.get(k) : null; },
    setItem(k, v) { map.set(k, String(v)); },
    removeItem(k) { map.delete(k); },
    clear() { map.clear(); },
  };
}

function createFakeDom() {
  class FakeNode {
    constructor(tagName) {
      this.tagName = String(tagName || '').toUpperCase();
      this.className = '';
      this.textContent = '';
      this.children = [];
      this.attributes = new Map();
      this.dataset = {};
      this.listeners = new Map();
      this.disabled = false;
      this.type = '';
    }

    append(...nodes) {
      for (const n of nodes) {
        if (n !== null && n !== undefined) this.children.push(n);
      }
    }

    appendChild(node) {
      if (node !== null && node !== undefined) this.children.push(node);
      return node;
    }

    setAttribute(k, v) { this.attributes.set(k, String(v)); }
    getAttribute(k) { return this.attributes.get(k) ?? null; }
    addEventListener(type, fn) {
      if (!this.listeners.has(type)) this.listeners.set(type, []);
      this.listeners.get(type).push(fn);
    }

    click() {
      for (const fn of this.listeners.get('click') || []) fn({ stopPropagation() {} });
    }
  }

  return {
    createElement(tag) { return new FakeNode(tag); },
    createElementNS(_ns, tag) { return new FakeNode(tag); },
  };
}

function findNodes(root, predicate, out = []) {
  if (!root || typeof root !== 'object') return out;
  if (predicate(root)) out.push(root);
  for (const child of root.children || []) findNodes(child, predicate, out);
  return out;
}

test('multi-origin store automatically migrates legacy single cloudSession and preserves credentials across origins', () => {
  const storage = createMemoryStorage();
  // Seed legacy single CLOUD_SESSION_KEY (using legacy official placeholder origin)
  storage.setItem(CLOUD_SESSION_KEY, JSON.stringify({
    serverOrigin: 'https://cloud.wisle.ai',
    serverMode: 'official',
    serverDisplayName: 'Wisle Cloud',
    accessToken: 'jwt_official_legacy',
    refreshToken: 'ref_official_legacy',
    activeSpaceId: 'sp_personal',
    user: { id: 'u_alice', username: 'alice', displayName: 'Alice' },
    spaces: [{ id: 'sp_personal', name: '个人空间', kind: 'personal', role: 'owner', ownerUserId: 'u_alice' }],
    savedAt: 1000,
  }));

  // Reading migrates into CLOUD_SESSIONS_MAP_KEY under normalized OFFICIAL_CLOUD_URL
  const migrated = loadCloudSession(storage, { bootstrapWebSession: false });
  assert.ok(migrated);
  assert.equal(migrated.serverOrigin, OFFICIAL_CLOUD_URL);
  assert.equal(migrated.accessToken, 'jwt_official_legacy');
  assert.ok(storage.getItem(CLOUD_SESSIONS_MAP_KEY), 'multi-origin map must be persisted after migration');

  // Sign in to a self-hosted Linked Server — MUST NOT overwrite Official Cloud credentials!
  const selfHosted = saveCloudSession({
    serverOrigin: 'https://tokyo.example.com/',
    serverMode: 'self-hosted',
    serverDisplayName: 'Tokyo VPS',
    accessToken: 'jwt_tokyo',
    refreshToken: 'ref_tokyo',
    activeSpaceId: 'sp_tokyo',
    user: { id: 'u_alice_vps', username: 'alice', displayName: 'Alice VPS' },
    spaces: [{ id: 'sp_tokyo', name: 'Tokyo Space', kind: 'personal', role: 'owner', ownerUserId: 'u_alice_vps' }],
  }, storage, { syncWebSession: false });

  assert.equal(selfHosted.serverOrigin, 'https://tokyo.example.com');
  assert.equal(loadCloudSession(storage, { bootstrapWebSession: false })?.accessToken, 'jwt_tokyo');

  // Both origins remain independently retrievable
  const all = loadAllCloudSessions(storage, { bootstrapWebSession: false });
  assert.equal(all.length, 2);
  assert.equal(loadCloudSessionForOrigin(OFFICIAL_CLOUD_URL, storage)?.accessToken, 'jwt_official_legacy');
  assert.equal(loadCloudSessionForOrigin('https://tokyo.example.com', storage)?.accessToken, 'jwt_tokyo');

  // Switch back to Official Cloud without losing Tokyo VPS credentials
  const switched = switchActiveCloudOrigin(OFFICIAL_CLOUD_URL, storage, { syncWebSession: false });
  assert.equal(switched?.serverOrigin, OFFICIAL_CLOUD_URL);
  assert.equal(switched?.accessToken, 'jwt_official_legacy');
  assert.equal(loadCloudSession(storage, { bootstrapWebSession: false })?.accessToken, 'jwt_official_legacy');
  assert.equal(loadCloudSessionForOrigin('https://tokyo.example.com', storage)?.accessToken, 'jwt_tokyo');

  // Clearing only Tokyo VPS keeps Official Cloud active and signed in
  clearCloudSession(storage, { origin: 'https://tokyo.example.com', syncWebSession: false });
  assert.equal(loadCloudSessionForOrigin('https://tokyo.example.com', storage), null);
  assert.equal(loadCloudSession(storage, { bootstrapWebSession: false })?.accessToken, 'jwt_official_legacy');
});

test('runSwitchLinkedNode switches directly via saved multi-origin session without forcing OIDC re-login', async () => {
  const storage = createMemoryStorage();
  const official = saveCloudSession({
    serverOrigin: OFFICIAL_CLOUD_URL,
    serverMode: 'official',
    serverDisplayName: 'Wisle Cloud',
    accessToken: 'jwt_official',
    activeSpaceId: 'sp_off',
    user: { id: 'u_1', username: 'alice', displayName: 'Alice' },
  }, storage, { syncWebSession: false });
  saveCloudSession({
    serverOrigin: 'https://lab.example.com',
    serverMode: 'self-hosted',
    serverDisplayName: 'Home Lab',
    accessToken: 'jwt_lab',
    activeSpaceId: 'sp_lab',
    user: { id: 'u_lab', username: 'alice', displayName: 'Alice Lab' },
  }, storage, { syncWebSession: false });
  switchActiveCloudOrigin(OFFICIAL_CLOUD_URL, storage, { syncWebSession: false });

  const state = createLinkedServersUiState();
  let externalAuthCalls = 0;
  let directSwitchedTo = null;
  let prepareCalled = false;

  await runSwitchLinkedNode({
    state,
    target: { mode: 'self-hosted', serverOrigin: 'https://lab.example.com', name: 'Home Lab' },
    session: official,
    storage,
    startExternalAuthImpl: async () => {
      externalAuthCalls += 1;
      throw new Error('should not call external auth when saved session exists');
    },
    onDirectSwitch: (sess) => { directSwitchedTo = sess; },
    onPrepareSwitch: () => { prepareCalled = true; },
  });

  assert.equal(externalAuthCalls, 0);
  assert.equal(prepareCalled, false);
  assert.equal(directSwitchedTo?.serverOrigin, 'https://lab.example.com');
  assert.equal(directSwitchedTo?.accessToken, 'jwt_lab');
  // Official Cloud session still preserved!
  assert.equal(loadCloudSessionForOrigin(OFFICIAL_CLOUD_URL, storage)?.accessToken, 'jwt_official');

  // Switch back to Official Cloud directly as well
  let backToOfficial = null;
  await runSwitchLinkedNode({
    state,
    target: { mode: 'official' },
    session: directSwitchedTo,
    storage,
    onDirectSwitch: (sess) => { backToOfficial = sess; },
  });
  assert.equal(backToOfficial?.serverOrigin, OFFICIAL_CLOUD_URL);
  assert.equal(backToOfficial?.accessToken, 'jwt_official');
  assert.equal(loadCloudSessionForOrigin('https://lab.example.com', storage)?.accessToken, 'jwt_lab');
});

test('buildUnifiedTargetItems and renderUnifiedTargetSwitcher unify computers, official spaces, linked servers, and inline reconnect', async () => {
  const prevDoc = globalThis.document;
  globalThis.document = /** @type {any} */ (createFakeDom());
  try {
    const storage = createMemoryStorage();
    saveCloudSession({
      serverOrigin: OFFICIAL_CLOUD_URL,
      serverMode: 'official',
      serverDisplayName: 'Wisle Cloud',
      accessToken: 'jwt_official',
      activeSpaceId: 'sp_personal',
      user: { id: 'u_1', username: 'alice', displayName: 'Alice' },
      spaces: [
        { id: 'sp_personal', name: '个人空间', kind: 'personal', role: 'owner', ownerUserId: 'u_1' },
        { id: 'sp_team', name: '团队空间', kind: 'team', role: 'member', ownerUserId: 'u_2' },
      ],
    }, storage, { syncWebSession: false });
    saveCloudSession({
      serverOrigin: 'https://vps.example.com',
      serverMode: 'self-hosted',
      serverDisplayName: '团队私有云',
      accessToken: 'jwt_vps',
      activeSpaceId: 'sp_vps',
      user: { id: 'u_vps', username: 'alice', displayName: 'Alice' },
    }, storage, { syncWebSession: false });

    const items = buildUnifiedTargetItems({
      computers: [{ serverId: 'pc_1', computerName: 'kvm18048', relayEndpoint: 'relay.wisle.net' }],
      storage,
      activeTransport: 'cloud',
      activeCloudOrigin: OFFICIAL_CLOUD_URL,
      activeSpaceId: 'sp_personal',
      offline: true,
    });

    assert.equal(items.length, 4);
    assert.deepEqual(items.map((x) => x.kind), ['local', 'primary-cloud', 'primary-cloud', 'other-cloud']);
    const activeSpace = items.find((x) => x.id === `cloud:${OFFICIAL_CLOUD_URL}:sp_personal`);
    assert.ok(activeSpace?.active);
    assert.equal(activeSpace?.status, 'error');
    assert.equal(activeSpace?.needsReconnect, true);

    const selectedIds = [];
    const reconnectedIds = [];
    const el = renderUnifiedTargetSwitcher({
      items,
      onSelect: (item) => selectedIds.push(item.id),
      onReconnect: (item) => reconnectedIds.push(item.id),
    });

    const reconnectButtons = findNodes(el, (n) => n.className === 'target-switcher-reconnect');
    assert.equal(reconnectButtons.length, 1);
    reconnectButtons[0].click();
    assert.deepEqual(reconnectedIds, [`cloud:${OFFICIAL_CLOUD_URL}:sp_personal`]);

    const rowButtons = findNodes(el, (n) => n.className === 'target-switcher-row');
    assert.equal(rowButtons.length, 4);
    rowButtons[3].click();
    assert.deepEqual(selectedIds, ['ext:https://vps.example.com']);
  } finally {
    globalThis.document = prevDoc;
  }
});
