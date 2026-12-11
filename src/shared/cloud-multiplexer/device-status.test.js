'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const {
  DEVICE_PRESENCE_STATUSES,
  decodeDevicePresence,
  enrichDeviceWithPresence,
  isDeviceOnline,
} = require('./device-status');

test('device-status decodes Wisle-Cloud ServerDeviceStatus and legacy fallbacks consistently', () => {
  assert.deepEqual([...DEVICE_PRESENCE_STATUSES], ['online_idle', 'busy', 'offline', 'revoked']);

  // Standard Wisle-Cloud ServerDeviceStatus values: online_idle | busy | paired_offline | revoked
  const idle = decodeDevicePresence({ status: 'online_idle', activeJobs: 0 });
  assert.equal(idle.status, 'online_idle');
  assert.equal(idle.online, true);
  assert.equal(idle.busy, false);
  assert.equal(idle.lastDisconnectedAtMs, null);
  assert.equal(isDeviceOnline({ status: 'online_idle' }), true);

  const busy = decodeDevicePresence({ status: 'busy', activeJobs: 3 });
  assert.equal(busy.status, 'busy');
  assert.equal(busy.online, true);
  assert.equal(busy.busy, true);
  assert.equal(busy.activeJobs, 3);

  const pairedOffline = decodeDevicePresence({ status: 'paired_offline', online: true });
  assert.equal(pairedOffline.status, 'offline');
  assert.equal(pairedOffline.online, false);
  assert.equal(pairedOffline.busy, false);
  assert.equal(isDeviceOnline({ status: 'paired_offline' }), false);

  const revoked = decodeDevicePresence({ state: 'tombstone', status: 'online_idle', online: true });
  assert.equal(revoked.status, 'revoked');
  assert.equal(revoked.online, false);
  assert.equal(revoked.revoked, true);
  assert.equal(decodeDevicePresence({ status: 'revoked' }).revoked, true);

  // Local pairing slot with state='active' alone (no server online status) stays honestly offline
  assert.equal(decodeDevicePresence({ deviceId: 'dev_local', state: 'active' }).online, false);

  // Legacy compatibility: status='active' or online=true maps to online_idle / busy
  assert.equal(decodeDevicePresence({ status: 'active' }).status, 'online_idle');
  assert.equal(decodeDevicePresence({ online: true, activeJobs: 1 }).status, 'busy');

  // Optional local lastDisconnectedAtMs preserved when provided, omitted when absent
  const offlineWithTs = decodeDevicePresence({ status: 'offline', lastDisconnectedAtMs: 1700000000000 });
  assert.equal(offlineWithTs.lastDisconnectedAtMs, 1700000000000);

  const enrichedNoTs = enrichDeviceWithPresence({
    deviceId: 'dev_1',
    name: 'Box',
    status: 'online_idle',
    capabilities: ['fs', 'fs', 'subprocess'],
  });
  assert.equal(enrichedNoTs.status, 'online_idle');
  assert.equal(enrichedNoTs.online, true);
  assert.deepEqual(enrichedNoTs.capabilities, ['fs', 'subprocess']);
  assert.equal('lastDisconnectedAtMs' in enrichedNoTs, false);
  assert.equal(decodeDevicePresence(null).status, 'offline');

  // Signed-out state must always resolve to offline even if stale online=true is present
  const signedOut = decodeDevicePresence({ state: 'signed-out', online: true });
  assert.equal(signedOut.status, 'offline');
  assert.equal(signedOut.online, false);
});
