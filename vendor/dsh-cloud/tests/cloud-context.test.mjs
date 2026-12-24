import assert from 'node:assert/strict';
import test from 'node:test';
import { createCloudStore, getRoutableRemoteDevices, normalizeBillingSummary } from '../client-src/cloud-store.js';
import {
  formatRelativeOfflineTime,
  partitionCloudDevices,
  readDeviceLastSeenMs,
  reportedTarget,
  targetUnavailable,
} from '../client-src/execution-location.js';
import { translateCloud } from '../client-src/locales.js';

function context() {
  return {
    signedIn: true,
    serverOrigin: 'https://one.example',
    user: { id: 'alice' },
    activeSpaceId: 'personal',
    spaces: [{ id: 'personal', role: 'owner' }, { id: 'team', role: 'member' }],
    proxyBaseUrl: 'http://127.0.0.1:50120',
    deviceState: { state: 'active', canConnect: true, deviceId: 'laptop' },
    activeTunnelTasks: [{ spaceId: 'personal', id: 'previous-task' }],
    tunnelConnected: true,
  };
}

test('Space switch discards delayed billing, task and execution metadata without changing the new owner', async (t) => {
  const state = context();
  const late = Promise.withResolvers();
  const bridge = {
    getState: async () => ({ ...state }),
    syncProfile: async ({ spaceId }) => {
      state.activeSpaceId = spaceId;
      return { ok: true, state: { ...state } };
    },
    getBillingSummary: async ({ spaceId }) => ({ account: { ownerUserId: spaceId, balanceCents: spaceId === 'team' ? 0 : 120 } }),
  };
  const store = createCloudStore({ cloudApi: bridge });
  t.after(() => store.dispose());
  await store.start();
  assert.equal(store.getSnapshot().billingSummary.balanceCents, 120);
  store.recordSessionTarget('cloud:personal:previous', 'cloud-sandbox');
  store.setExecutionTarget('cloud-local-target', { targetDeviceId: 'old-pc' });
  const getBilling = bridge.getBillingSummary;
  bridge.getBillingSummary = async () => late.promise;
  const pending = store.getBillingSummary();
  bridge.getBillingSummary = getBilling;
  assert.equal((await store.switchSpace('team')).ok, true);
  late.resolve({ account: { ownerUserId: 'personal', balanceCents: 2200 } });
  assert.equal((await pending).stale, true);
  const team = store.getSnapshot();
  assert.equal(team.billingSummary.ownerUserId, 'team');
  assert.equal(team.billingSummary.balanceCents, 0);
  assert.equal(team.targetDeviceId, '');
  assert.deepEqual(team.activeTunnelTasks, []);
  assert.deepEqual(team.sessionTargets, {});
  assert.deepEqual(team.sessionTargetMeta, {});
  bridge.getBillingSummary = async () => { throw new Error('Offline'); };
  await store.getBillingSummary();
  assert.equal(store.getSnapshot().billingStatus, 'unknown');
  assert.equal(store.getSnapshot().billingSummary, null);
  bridge.getBillingSummary = async () => ({ ok: false, code: 'BILLING_DISABLED' });
  await store.getBillingSummary();
  assert.equal(store.getSnapshot().billingStatus, 'disabled');
  assert.equal(normalizeBillingSummary({ ok: true, account: {} }), null);
  assert.equal(normalizeBillingSummary({ account: { balanceCents: 0 } }).usedThisPeriodCents, null);
});

test('Execution availability distinguishes device location, node capability, and exhausted included minutes', () => {
  const state = context();
  state.serverDevices = [
    { deviceId: 'desk', spaceId: 'personal', status: 'paired_offline', online: false },
    { deviceId: 'remote', spaceId: 'team', status: 'online_idle', online: true },
  ];
  const availability = id => targetUnavailable(state, 'cloud-local-target', id);
  assert.equal(availability('desk'), 'machine.offline');
  assert.equal(availability('remote'), 'machine.removed');
  assert.equal(availability(''), '');
  state.tunnelConnected = false;
  assert.equal(availability(''), 'machine.offline');
  assert.equal(targetUnavailable(state, 'local', ''), '');
  state.billingSummary = { status: 'exhausted', subscription: { enforcementEnabled: true, allowCloudSandbox: true, remainingComputeMinutes: 2 } };
  assert.equal(targetUnavailable(state, 'cloud-sandbox', ''), '');
  state.billingSummary.subscription.remainingComputeMinutes = 0;
  assert.equal(targetUnavailable(state, 'cloud-sandbox', ''), 'machine.noQuota');
  state.spaces[0].role = 'viewer';
  assert.equal(targetUnavailable(state, 'cloud-sandbox', ''), 'machine.readonly');
  assert.deepEqual(reportedTarget({ sessionId: 's1' }), { mode: 'cloud-unconfirmed', deviceId: '' });
  assert.deepEqual(reportedTarget({ executionTarget: { kind: 'local-daemon', deviceId: 'desk' } }), { mode: 'cloud-local-target', deviceId: 'desk' });
});

test('getRoutableRemoteDevices excludes revoked zombies and partitionCloudDevices sorts online/offline with relative timestamps', () => {
  const nowMs = 1_750_000_000_000;
  const state = {
    ...context(),
    serverDevices: [
      { deviceId: 'laptop', spaceId: 'personal', status: 'online_idle', online: true },
      { deviceId: 'revoked-1', spaceId: 'personal', status: 'revoked', online: false },
      { deviceId: 'tomb-1', spaceId: 'personal', state: 'tombstone', online: false },
      { deviceId: 'busy-1', spaceId: 'personal', status: 'busy', online: true, activeJobs: 2 },
      { deviceId: 'idle-1', spaceId: 'personal', status: 'online_idle', online: true },
      { deviceId: 'off-iso', spaceId: 'personal', status: 'offline', online: false, lastSeenAt: new Date(nowMs - (5 * 60_000)).toISOString() },
      { deviceId: 'off-none', spaceId: 'personal', status: 'offline', online: false },
      { deviceId: 'off-hours', spaceId: 'personal', status: 'paired_offline', online: false, updatedAtMs: nowMs - (2 * 3_600_000) },
    ],
  };
  const routable = getRoutableRemoteDevices(state);
  assert.deepEqual(
    routable.map((d) => d.deviceId),
    ['busy-1', 'idle-1', 'off-iso', 'off-none', 'off-hours'],
  );

  const { onlineDevices, offlineDevices } = partitionCloudDevices(routable);
  assert.deepEqual(onlineDevices.map((d) => d.deviceId), ['idle-1', 'busy-1']);
  assert.deepEqual(offlineDevices.map((d) => d.deviceId), ['off-iso', 'off-hours', 'off-none']);

  const tZh = (k, v) => translateCloud('zh', k, v);
  const tEn = (k, v) => translateCloud('en', k, v);
  assert.equal(formatRelativeOfflineTime(nowMs - 10_000, tZh, nowMs), '刚刚');
  assert.equal(formatRelativeOfflineTime(nowMs - 10_000, tEn, nowMs), 'Just now');
  assert.equal(formatRelativeOfflineTime(readDeviceLastSeenMs(offlineDevices[0]), tZh, nowMs), '5 分钟前');
  assert.equal(formatRelativeOfflineTime(readDeviceLastSeenMs(offlineDevices[0]), tEn, nowMs), '5m ago');
  assert.equal(formatRelativeOfflineTime(readDeviceLastSeenMs(offlineDevices[1]), tZh, nowMs), '2 小时前');
  assert.equal(formatRelativeOfflineTime(readDeviceLastSeenMs(offlineDevices[1]), tEn, nowMs), '2h ago');
  assert.equal(formatRelativeOfflineTime(nowMs - (2 * 86_400_000), tZh, nowMs), '2 天前');
  assert.equal(formatRelativeOfflineTime(nowMs - (2 * 86_400_000), tEn, nowMs), '2d ago');
  assert.equal(formatRelativeOfflineTime(readDeviceLastSeenMs(offlineDevices[2]), tZh, nowMs), '');
});

test('cloud-store skips billing requests when capabilities.billing is false and marks cloudSandbox paused', async (t) => {
  let billingCalls = 0;
  const freeState = {
    ...context(),
    serverInfo: {
      serverMode: 'official',
      capabilities: { billing: false, cloudSandbox: false, accountRemote: true, crossAccountRemote: true },
    },
  };
  const bridge = {
    getState: async () => freeState,
    listDevices: async () => ({ localDevices: [], serverDevices: [] }),
    listSyncedCredentials: async () => ({ items: [] }),
    getBillingSummary: async () => { billingCalls += 1; return { ok: false, code: 'BILLING_DISABLED' }; },
  };
  const store = createCloudStore({ cloudApi: bridge });
  t.after(() => store.dispose());
  await store.start();
  assert.equal(billingCalls, 0);
  assert.equal(store.getSnapshot().billingStatus, 'disabled');
  assert.equal(store.getSnapshot().billingSummary, null);
  assert.equal(targetUnavailable(store.getSnapshot(), 'cloud-sandbox', ''), 'machine.nodeNoSandbox');
});

test('getExecutionAvailability handles Free Beta (paidBillingEnabled=false) with 600 min quota and exhaustion', () => {
  const state = context();
  state.serverInfo = {
    serverMode: 'official',
    capabilities: { billing: true, paidBilling: false, cloudSandbox: true, accountRemote: true },
  };
  state.billingStatus = 'ready';
  state.billingSummary = {
    status: 'active',
    subscription: {
      planId: 'free',
      planName: 'Free Beta',
      enforcementEnabled: true,
      allowCloudSandbox: true,
      paidBillingEnabled: false,
      includedComputeMinutes: 600,
      remainingComputeMinutes: 600,
      allowedMachineSizes: ['s_2c2g'],
    },
  };
  assert.equal(targetUnavailable(state, 'cloud-sandbox', ''), '');

  state.billingSummary.status = 'exhausted';
  assert.equal(targetUnavailable(state, 'cloud-sandbox', ''), '');

  state.billingSummary.subscription.remainingComputeMinutes = 0;
  assert.equal(targetUnavailable(state, 'cloud-sandbox', ''), 'machine.noQuota');
});
