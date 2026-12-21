import test from 'node:test';
import assert from 'node:assert/strict';
import { CloudGatewayClient, loginWithToken } from './cloud-client.js';
import { loadCloudSession, saveCloudSession } from './cloud-store.js';
import { connectCloudGatewaySession } from './cloud-session-sync.js';
import { renderOnlineSharedDevicesBlock, renderSettingsSharedDevicesSection } from './cloud-shared-devices-panel.js';

const MCH_A = 'mch_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
const MCH_B = 'mch_bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb';

function createMemoryStorage() {
  const map = new Map();
  return {
    getItem(k) { return map.has(k) ? map.get(k) : null; },
    setItem(k, v) { map.set(k, String(v)); },
    removeItem(k) { map.delete(k); },
    clear() { map.clear(); },
  };
}

function createFakeWsFactory() {
  /** @type {any[]} */
  const sockets = [];
  class FakeWebSocket {
    constructor(url) {
      this.url = url;
      this.readyState = 0;
      /** @type {string[]} */
      this.sent = [];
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
    removeEventListener(type, fn) {
      this._listeners.get(type)?.delete(fn);
    }
    send(data) {
      this.sent.push(String(data));
    }
    close() {
      if (this.readyState === 3) return;
      this.readyState = 3;
      this._emit('close', { code: 1000, reason: '' });
    }
    _emit(type, evt) {
      const handler = this[`on${type}`];
      if (typeof handler === 'function') handler(evt);
      for (const fn of [...(this._listeners.get(type) || [])]) fn(evt);
    }
    receive(frame) {
      this._emit('message', { data: JSON.stringify(frame) });
    }
  }
  return { FakeWebSocket, sockets };
}

test('loginWithToken and cloud-store persist accountHubSpaceId with clean fallback', async () => {
  const fetchImpl = async () => new Response(JSON.stringify({
    user: { id: 'u-1', username: 'alice', displayName: 'Alice' },
    accountHubSpaceId: 'sp-hub',
    spaces: [
      { id: 'sp-team', name: 'Team', kind: 'team', role: 'member' },
      { id: 'sp-hub', name: 'Personal Hub', kind: 'personal', role: 'owner' },
    ],
  }), { status: 200, headers: { 'content-type': 'application/json' } });

  const me = await loginWithToken('https://cloud.example.com', 'tok-123', { fetchImpl });
  assert.equal(me.accountHubSpaceId, 'sp-hub');

  const storage = createMemoryStorage();
  saveCloudSession({
    serverOrigin: 'https://cloud.example.com',
    serverMode: 'official',
    accessToken: 'tok-123',
    user: me.user,
    spaces: me.spaces,
    activeSpaceId: 'sp-team',
    accountHubSpaceId: me.accountHubSpaceId,
  }, storage, { newSession: true });

  const restored = loadCloudSession(storage);
  assert.equal(restored?.accountHubSpaceId, 'sp-hub');
});

test('CloudGatewayClient supports dshBotsRpc, dshBots.events subscription, and devices.updated presence', async () => {
  const { FakeWebSocket, sockets } = createFakeWsFactory();
  /** @type {any[]} */
  const deviceEvents = [];
  const client = new CloudGatewayClient({
    serverUrl: 'https://cloud.example.com',
    accessToken: 'tok-1',
    spaceId: 'sp-hub',
    webSocketFactory: (url) => /** @type {any} */ (new FakeWebSocket(url)),
    onDevicesUpdated: (frame) => deviceEvents.push(frame),
  });

  const connectPromise = client.connect();
  await new Promise((r) => setTimeout(r, 10));
  const ws = sockets[0];
  assert.ok(ws);
  assert.match(ws.url, /spaceId=sp-hub/);
  ws.receive({
    type: 'mobile.hello_ack',
    spaceId: 'sp-hub',
    role: 'owner',
    devices: [
      { deviceId: 'd1', machineId: MCH_A, name: 'MacBook Pro', platform: 'darwin', online: true, cloudShareEnabled: true },
    ],
  });
  await connectPromise;
  assert.equal(client.getOnlineSharedDevices().length, 1);

  // 1. dshBotsRpc forwards over dshd.host.rpc.request with method='dshBots.rpc'
  const rpcPromise = client.dshBotsRpc('bots.list', {});
  const rpcSent = JSON.parse(ws.sent.at(-1) || '{}');
  assert.equal(rpcSent.type, 'dshd.host.rpc.request');
  assert.equal(rpcSent.method, 'dshBots.rpc');
  assert.deepEqual(rpcSent.payload, { method: 'bots.list', params: {} });
  ws.receive({
    type: 'dshBots.rpc.response',
    requestId: rpcSent.requestId,
    ok: true,
    value: { bots: [{ id: 'bot-1', name: '船长', hostKind: 'cloud-sandbox' }] },
  });
  const rpcRes = await rpcPromise;
  assert.equal(rpcRes.ok, true);
  assert.equal(rpcRes.value.bots[0].id, 'bot-1');

  // 2. subscribeBotsEvents sends subscribe/unsubscribe and delivers inbound events safely
  /** @type {any[]} */
  const receivedEvents = [];
  const unsub = client.subscribeBotsEvents((frame) => receivedEvents.push(frame));
  assert.equal(JSON.parse(ws.sent.at(-1) || '{}').type, 'dshBots.events.subscribe');
  ws.receive({ type: 'dshBots.events', payload: { kind: 'item.updated', uid: 'u-1' } });
  ws.receive({ type: 'unknown.future.frame', data: 123 });
  assert.equal(receivedEvents.length, 1);
  assert.equal(receivedEvents[0].uid, 'u-1');
  unsub();
  assert.equal(JSON.parse(ws.sent.at(-1) || '{}').type, 'dshBots.events.unsubscribe');

  // 3. devices.updated pushes update client.devices and fire callback
  ws.receive({
    type: 'devices.updated',
    devices: [
      { deviceId: 'd1', machineId: MCH_A, name: 'MacBook Pro', platform: 'darwin', online: true, cloudShareEnabled: true },
      { deviceId: 'd2', machineId: MCH_B, name: 'Linux Dev', platform: 'linux', online: true, cloudShareEnabled: true },
    ],
  });
  assert.equal(client.getOnlineSharedDevices().length, 2);
  assert.equal(deviceEvents.length, 1);

  await client.close();
});

test('connectCloudGatewaySession defaults to accountHubSpaceId and propagates devices.updated deltas', async () => {
  const { FakeWebSocket, sockets } = createFakeWsFactory();
  const storage = createMemoryStorage();
  saveCloudSession({
    serverOrigin: 'https://cloud.example.com',
    serverMode: 'official',
    accessToken: 'tok-hub',
    user: { id: 'u-1', username: 'alice', displayName: 'Alice' },
    spaces: [
      { id: 'sp-team', name: 'Team', kind: 'team', role: 'member' },
      { id: 'sp-hub', name: 'Personal Hub', kind: 'personal', role: 'owner' },
    ],
    activeSpaceId: '',
    accountHubSpaceId: 'sp-hub',
  }, storage, { newSession: true });

  /** @type {any[]} */
  const changes = [];
  const form = { spacesSyncSeq: 0, billingSeq: 0 };
  const connPromise = connectCloudGatewaySession({
    form: /** @type {any} */ (form),
    storage: /** @type {any} */ (storage),
    webSocketFactory: (url) => /** @type {any} */ (new FakeWebSocket(url)),
    onDevicesChanged: (change) => changes.push(change),
  });
  await new Promise((r) => setTimeout(r, 10));
  const ws = sockets[0];
  assert.ok(ws);
  assert.match(ws.url, /spaceId=sp-hub/);
  ws.receive({
    type: 'mobile.hello_ack',
    spaceId: 'sp-hub',
    role: 'owner',
    devices: [{ deviceId: 'd1', machineId: MCH_A, name: 'MacBook', platform: 'darwin', online: true, cloudShareEnabled: true }],
  });
  const connected = await connPromise;
  assert.ok(connected);
  try {
    assert.equal(connected.paired.spaceId, 'sp-hub');
    assert.equal(connected.paired.onlineSharedDevices.length, 1);

    ws.receive({ type: 'devices.updated', machineId: MCH_A, online: false, status: 'paired_offline' });
    assert.equal(changes.length, 1);
    assert.deepEqual(changes[0].wentOfflineMachineIds, [MCH_A]);
    assert.equal(connected.paired.onlineSharedDevices.length, 0);
  } finally {
    await connected.paired.client.close();
  }
});

test('renderOnlineSharedDevicesBlock and renderSettingsSharedDevicesSection render online shared PCs without QR', () => {
  class MiniEl {
    constructor(tag) {
      this.tagName = tag.toUpperCase();
      this.className = '';
      this.textContent = '';
      this.disabled = false;
      this.dataset = {};
      this.attrs = {};
      this.children = [];
      this.listeners = new Map();
    }
    setAttribute(k, v) { this.attrs[k] = String(v); }
    append(...nodes) { this.children.push(...nodes.filter(Boolean)); }
    addEventListener(type, fn) {
      if (!this.listeners.has(type)) this.listeners.set(type, []);
      this.listeners.get(type).push(fn);
    }
    click() { for (const fn of this.listeners.get('click') || []) fn(); }
  }
  const prevDoc = globalThis.document;
  globalThis.document = /** @type {any} */ ({ createElement: (t) => new MiniEl(t) });
  try {
    let connected = 0;
    const block = renderOnlineSharedDevicesBlock({
      devices: [
        { deviceId: 'd1', machineId: MCH_A, name: 'Studio Mac', platform: 'darwin', online: true, cloudShareEnabled: true },
        { deviceId: 'd2', machineId: MCH_B, name: 'Sleeping PC', platform: 'win32', online: false, cloudShareEnabled: true },
      ],
      onConnectHub: () => { connected += 1; },
    });
    const list = block.children[1];
    assert.equal(list.children.length, 1);
    assert.equal(list.children[0].dataset.sharedMachineId, MCH_A);
    list.children[0].click();
    assert.equal(connected, 1);

    /** @type {any[]} */
    const sections = [];
    renderSettingsSharedDevicesSection({
      options: /** @type {any} */ ({ append: (n) => sections.push(n) }),
      ui: {
        sectionNode: (title, desc, ...children) => /** @type {any} */ ({ title, desc, children }),
        groupNode: (...rows) => /** @type {any} */ ({ rows }),
        hairRow: (label, hint, control) => /** @type {any} */ ({ label, hint, control }),
        valueNode: (text) => /** @type {any} */ ({ text, dataset: {} }),
        descNode: (text) => /** @type {any} */ ({ text }),
      },
      devices: [{ deviceId: 'd1', machineId: MCH_A, name: 'Studio Mac', platform: 'darwin', online: true, cloudShareEnabled: true }],
    });
    assert.equal(sections.length, 1);
    assert.match(sections[0].title, /1 台在线/);
    assert.equal(sections[0].children[0].rows[0].label, 'Studio Mac');
  } finally {
    globalThis.document = prevDoc;
  }
});
