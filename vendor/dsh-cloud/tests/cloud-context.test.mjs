import assert from 'node:assert/strict';
import test from 'node:test';
import { createCloudStore, normalizeBillingSummary } from '../client-src/cloud-store.js';
import { reportedTarget, targetUnavailable } from '../client-src/execution-location.js';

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
