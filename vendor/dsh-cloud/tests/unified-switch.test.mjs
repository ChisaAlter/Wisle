import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import * as switchMod from '../client-src/cloud-session-switch.js';
import { translateCloud } from '../client-src/locales.js';

const CLIENT_SRC_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'client-src');

test('managed transfer global bypass (__DSH_CLOUD_MANAGED_TRANSFER__ / getManagedTransferHandler) is completely deleted', () => {
  assert.equal('getManagedTransferHandler' in switchMod, false);
  for (const file of fs.readdirSync(CLIENT_SRC_DIR)) {
    if (!file.endsWith('.js')) continue;
    const text = fs.readFileSync(path.join(CLIENT_SRC_DIR, file), 'utf8');
    assert.equal(text.includes('__DSH_CLOUD_MANAGED_TRANSFER__'), false, `${file} must not reference __DSH_CLOUD_MANAGED_TRANSFER__`);
    assert.equal(text.includes('getManagedTransferHandler'), false, `${file} must not reference getManagedTransferHandler`);
  }
});

test('resolveExportTargetMeta never guesses cloud-sandbox when authoritative target metadata is missing', () => {
  assert.deepEqual(switchMod.resolveExportTargetMeta({}, 'spc_1'), {
    mode: 'cloud-unconfirmed',
    spaceId: 'spc_1',
    deviceId: '',
  });
  assert.deepEqual(switchMod.resolveExportTargetMeta({ ok: true, cloudSessionId: 'ses_1' }, 'spc_1'), {
    mode: 'cloud-unconfirmed',
    spaceId: 'spc_1',
    deviceId: '',
  });
  assert.deepEqual(
    switchMod.resolveExportTargetMeta({ placement: { activeHostKind: 'cloud-sandbox', spaceId: 'spc_2' } }, 'spc_1'),
    { mode: 'cloud-sandbox', spaceId: 'spc_2', deviceId: '' },
  );
  assert.deepEqual(
    switchMod.resolveExportTargetMeta({ placement: { activeHostKind: 'local' } }, 'spc_1'),
    { mode: 'local', spaceId: '', deviceId: '' },
  );
  assert.deepEqual(
    switchMod.resolveExportTargetMeta({ verifiedReceipt: { targetMode: 'cloud-sandbox' } }, 'spc_1'),
    { mode: 'cloud-sandbox', spaceId: 'spc_1', deviceId: '' },
  );
  assert.deepEqual(
    switchMod.resolveExportTargetMeta({ targetMode: 'cloud-local-target', targetDeviceId: 'dev_9' }, 'spc_1'),
    { mode: 'cloud-local-target', spaceId: 'spc_1', deviceId: 'dev_9' },
  );
});

test('COMMITTED switch whose openSession throws still succeeds with non-destructive hint and never rolls back', async () => {
  const finished = [];
  const failed = [];
  const recorded = [];
  const cloudStore = {
    getSnapshot: () => ({
      signedIn: true,
      serverOrigin: 'https://cloud.example',
      user: { id: 'u1' },
      activeSpaceId: 'spc_1',
      proxyBaseUrl: 'http://127.0.0.1:41000/cloud-proxy',
      deviceState: { state: 'active', canConnect: true },
    }),
    recordSessionTarget: (sid, mode, meta) => recorded.push({ sid, mode, meta }),
    startCloudSwitch: async () => ({
      ok: true,
      operationId: 'sw_commit_open_fail',
      state: 'COMMITTED',
      spaceId: 'spc_1',
      placement: { activeHostKind: 'cloud-sandbox', spaceId: 'spc_1', activeRawSessionId: 'ses_new' },
    }),
  };

  const res = await switchMod.performDirectSwitchToCloud({
    cloudStore,
    sessionId: 'loc_1',
    uiWorkspaceSvc: {
      openSession: async () => { throw new Error('pane busy'); },
    },
    beginDirect: () => true,
    finishDirect: (text, meta) => finished.push({ text, meta }),
    failDirect: (text, meta) => failed.push({ text, meta }),
    t: (k, v) => translateCloud('zh', k, v),
  });

  assert.equal(res.ok, true);
  assert.equal(res.state, 'COMMITTED');
  assert.equal(res.openFailed, true);
  assert.equal(failed.length, 0);
  assert.equal(finished.length, 1);
  assert.match(finished[0].text, /切换已完成/);
  assert.equal(recorded.length, 1);
  assert.equal(recorded[0].mode, 'cloud-sandbox');
});

test('formatSwitchError maps all G1 BOT_SWITCH_BLOCKED_* codes in zh and en', () => {
  const codes = [
    'BOT_SWITCH_BLOCKED_ACTIVE_GROUP',
    'BOT_SWITCH_BLOCKED_ACTIVE_WORKER',
    'BOT_SWITCH_BLOCKED_ACTIVE_SIDE_CHAT',
    'BOT_SWITCH_BLOCKED_UNSUPPORTED_CONSUMER',
    'BOT_SWITCH_BLOCKED_PLAINTEXT_SECRET',
  ];
  for (const code of codes) {
    const zh = switchMod.formatSwitchError({ errorCode: code }, (k, v) => translateCloud('zh', k, v));
    const en = switchMod.formatSwitchError({ errorCode: code }, (k, v) => translateCloud('en', k, v));
    assert.ok(zh && !zh.includes(code), `zh message must translate ${code}`);
    assert.ok(en && !en.includes(code), `en message must translate ${code}`);
  }
});

test('formatSwitchError and failover locale keys cover all G2/G3 resident, failover, and reconcile codes in zh and en', () => {
  const g2g3Codes = [
    'STALE_LEASE_EPOCH',
    'APPROVAL_ALREADY_CONSUMED',
    'APPROVAL_ACTION_DIGEST_MISMATCH',
    'APPROVAL_EXPIRED',
    'STANDING_GRANT_REVOKED',
    'GROUP_DELIVERY_DUPLICATE',
    'FAILOVER_DISABLED',
    'FAILOVER_GRACE_NOT_ELAPSED',
    'FAILOVER_POLICY_CONFLICT',
    'CHANNEL_NOT_TAKEOVER_ELIGIBLE',
    'OUTBOUND_PENDING_RECONCILE',
  ];
  for (const code of g2g3Codes) {
    const zh = switchMod.formatSwitchError({ errorCode: code }, (k, v) => translateCloud('zh', k, v));
    const en = switchMod.formatSwitchError({ errorCode: code }, (k, v) => translateCloud('en', k, v));
    assert.ok(zh && !zh.includes(code), `zh message must translate ${code}`);
    assert.ok(en && !en.includes(code), `en message must translate ${code}`);
  }

  const failoverKeys = [
    'failover.takenOver',
    'failover.staleEpochReconverged',
    'failover.reconcilePending',
    'failover.pendingDrafts',
    'failover.pendingConflicts',
    'failover.outboundPendingReconcile',
  ];
  for (const key of failoverKeys) {
    const zh = translateCloud('zh', key, { count: 2 });
    const en = translateCloud('en', key, { count: 2 });
    assert.notEqual(zh, key, `zh missing ${key}`);
    assert.notEqual(en, key, `en missing ${key}`);
  }
});

test('formatSwitchError translates WORKSPACE_* error codes in zh and en', () => {
  for (const code of ['WORKSPACE_LOCAL_CONFLICT', 'WORKSPACE_SYNC_TOO_LARGE', 'WORKSPACE_SYNC_UNSUPPORTED']) {
    const zh = switchMod.formatSwitchError({ errorCode: code }, (k, v) => translateCloud('zh', k, v));
    const en = switchMod.formatSwitchError({ errorCode: code }, (k, v) => translateCloud('en', k, v));
    assert.ok(zh && !zh.includes(code), `zh must translate ${code}`);
    assert.ok(en && !en.includes(code), `en must translate ${code}`);
  }
});

test('performDirectSwitchToCloud fails fast when serverInfo.capabilities.workspaceSync is false for a real project dir', async () => {
  let startCalled = false;
  const failed = [];
  const cloudStore = {
    getSnapshot: () => ({
      signedIn: true,
      serverOrigin: 'https://cloud.example',
      user: { id: 'u1' },
      activeSpaceId: 'spc_1',
      proxyBaseUrl: 'http://127.0.0.1:41000/cloud-proxy',
      deviceState: { state: 'active', canConnect: true },
      serverInfo: { capabilities: { cloudSandbox: true, workspaceSync: false } },
    }),
    startCloudSwitch: async () => {
      startCalled = true;
      return { ok: true, state: 'COMMITTED' };
    },
  };

  const res = await switchMod.performDirectSwitchToCloud({
    cloudStore,
    sessionId: 'loc_proj_1',
    cwd: 'C:/AI/my-project',
    beginDirect: () => true,
    finishDirect: () => {},
    failDirect: (text) => failed.push(text),
    t: (k, v) => translateCloud('zh', k, v),
  });

  assert.equal(res.ok, false);
  assert.equal(startCalled, false, 'must not invoke startCloudSwitch when workspaceSync capability is false');
  assert.equal(failed.length, 1);
  assert.equal(failed[0], translateCloud('zh', 'transfer.switchWorkspaceUnsupported'));
});

test('BUG-016: performDirectSwitchToCloud fails fast when serverInfo.capabilities omits workspaceSync (undefined, e.g. official cloud)', async () => {
  let startCalled = false;
  const failed = [];
  const cloudStore = {
    getSnapshot: () => ({
      signedIn: true,
      serverOrigin: 'https://whaleisle.net',
      user: { id: 'u1' },
      activeSpaceId: 'spc_1',
      proxyBaseUrl: 'http://127.0.0.1:41000/cloud-proxy',
      deviceState: { state: 'active', canConnect: true },
      serverInfo: { capabilities: { cloudSandbox: true, portableBundle: true } },
    }),
    startCloudSwitch: async () => {
      startCalled = true;
      return { ok: true, state: 'COMMITTED' };
    },
  };

  const res = await switchMod.performDirectSwitchToCloud({
    cloudStore,
    sessionId: 'loc_proj_official',
    cwd: 'C:/AI/my-project',
    beginDirect: () => true,
    finishDirect: () => {},
    failDirect: (text) => failed.push(text),
    t: (k, v) => translateCloud('zh', k, v),
  });

  assert.equal(res.ok, false);
  assert.equal(startCalled, false, 'must not invoke startCloudSwitch when workspaceSync capability is omitted');
  assert.equal(failed.length, 1);
  assert.equal(failed[0], translateCloud('zh', 'transfer.switchWorkspaceUnsupported'));
});

test('performDirectSwitchToLocal re-adopts local workspace via workspacesSvc.create before opening session and shows code-sync toast', async () => {
  const order = [];
  const finished = [];
  const createTargets = [];
  const cloudStore = {
    getSnapshot: () => ({
      signedIn: true,
      serverOrigin: 'https://cloud.example',
      user: { id: 'u1' },
      activeSpaceId: 'spc_1',
      proxyBaseUrl: 'http://127.0.0.1:41000/cloud-proxy',
      deviceState: { state: 'active', canConnect: true },
    }),
    runWithCreateTarget: async (target, fn) => {
      createTargets.push(target);
      return await fn();
    },
    startCloudSwitch: async () => ({
      ok: true,
      operationId: 'sw_to_local_ws',
      state: 'COMMITTED',
      spaceId: 'spc_1',
      verifiedReceipt: { rawSessionId: 'loc_restored_1', cwd: 'C:/AI/my-project' },
      workspaceSync: { synced: true, localCwd: 'C:/AI/my-project' },
    }),
  };

  const res = await switchMod.performDirectSwitchToLocal({
    cloudStore,
    sessionId: 'cloud:spc_1:ses_cloud_1',
    cwd: '/home/wisle/.dsh/workspaces/spc_1/my-project-12345678',
    workspacesSvc: {
      create: async (arg) => {
        order.push(['workspace.create', arg.path]);
        return { ok: true };
      },
    },
    sessionsSvc: {
      refresh: async () => { order.push(['sessions.refresh']); },
      list: { getSnapshot: () => ({ byId: { loc_restored_1: { id: 'loc_restored_1' } } }) },
    },
    uiWorkspaceSvc: {
      openSession: async (sid) => { order.push(['openSession', sid]); },
    },
    beginDirect: () => true,
    finishDirect: (text, meta) => finished.push({ text, meta }),
    failDirect: () => { throw new Error('must not fail'); },
    t: (k, v) => translateCloud('zh', k, v),
  });

  assert.equal(res.ok, true);
  assert.equal(res.sessionId, 'loc_restored_1');
  assert.equal(createTargets.length, 1);
  assert.equal(createTargets[0].backend, 'local');
  assert.equal(createTargets[0].path, 'C:/AI/my-project');
  assert.deepEqual(order, [
    ['workspace.create', 'C:/AI/my-project'],
    ['sessions.refresh'],
    ['openSession', 'loc_restored_1'],
  ]);
  assert.equal(finished[0].text, translateCloud('zh', 'transfer.switchedToLocalWithCode'));
});
