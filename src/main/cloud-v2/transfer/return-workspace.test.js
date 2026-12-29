'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { returningWorkspace } = require('./return-workspace');
const { createDaemonPlacementBridge } = require('../daemon-placement-bridge');

const local = { nodeId: 'computer' };
const remote = {
  targetKey: 'space-key', origin: 'https://cloud.test', userId: 'user', tenantId: 'tenant', spaceId: 'space',
};
const outbound = {
  entityKind: 'session', opId: 'out', entityId: 'original', placementConfirmed: true,
  direction: 'local-to-cloud', srcTarget: local, dstTarget: remote, state: 'COMPLETED',
  targetNativeSessionId: 'server-assigned', frozenSnapshotDigest: '8'.repeat(64),
};
const returning = {
  entityKind: 'session', opId: 'back', entityId: 'cloud-client-id', cloudRequested: true,
  direction: 'cloud-to-local', srcTarget: remote, dstTarget: local, sourceNativeSessionId: 'server-assigned',
};
const journal = { listEntries: () => [outbound, returning] };

test('session return sends only the matching local export identity over the daemon bridge', async () => {
  const expected = { opId: 'out', entityId: 'original', snapshotDigest: '8'.repeat(64) };
  const origin = returningWorkspace(journal, returning);
  assert.deepEqual(origin, expected);
  let sent;
  const bridge = createDaemonPlacementBridge({
    rpcTransport: async (_method, params) => { sent = params; return { ok: true }; },
  });
  await bridge.importShadowSnapshot({
    opId: 'back', entityKind: 'session', entityId: 'cloud-client-id', targetKey: 'local',
    bundle: {}, returnFrom: { ...origin, cwd: '/untrusted' },
  });
  assert.deepEqual(sent.returnFrom, expected);
});

test('a different account, cloud, machine or native id cannot select the original project', () => {
  for (const field of ['targetKey', 'origin', 'userId', 'tenantId', 'spaceId']) {
    assert.equal(returningWorkspace(journal, { ...returning, srcTarget: { ...remote, [field]: 'other' } }), undefined);
  }
  for (const changes of [
    { dstTarget: { nodeId: 'other' } }, { sourceNativeSessionId: 'other' }, { entityKind: 'bot' },
    { direction: 'local-to-cloud' }, { cloudRequested: false },
  ]) assert.equal(returningWorkspace(journal, { ...returning, ...changes }), undefined);
});

test('skip uncommitted or ambiguous origins, but allow an explicit committed reversal', () => {
  assert.equal(returningWorkspace({ listEntries: () => [outbound, { ...outbound, opId: 'second' }] }, returning), undefined);
  for (const changes of [{ placementConfirmed: false }, { state: 'ROLLED_BACK' }, { frozenSnapshotDigest: null }]) {
    assert.equal(returningWorkspace({ listEntries: () => [{ ...outbound, ...changes }] }, returning), undefined);
  }
  const pending = { listEntries: () => [{ ...outbound, state: 'COMMITTED_PENDING_HYDRATION' }] };
  assert.equal(returningWorkspace(pending, { ...returning, reverseOf: 'out' }).entityId, 'original');
});
