import test from 'node:test';
import assert from 'node:assert/strict';
import {
  extractEntityProvenance,
  extractOnlineSharedDevices,
  formatDisambiguatedDeviceName,
  isCloudDeviceOnline,
  isLivePeerDeleteSourceOnlyError,
  isLivePeerEntity,
  isPeerOfflineError,
  mergeDevicesUpdatedList,
  parsePeerId,
  resolveAccountHubSpaceId,
  resolveCloudSourceBadge,
} from './peer-provenance.js';
import {
  applyOfflinePeersToState,
  extractPeerOfflineMachineId,
  mergeCloudLiveRows,
  syncBotsOfflinePeerState,
} from './offline-peer.js';

const MCH_A = 'mch_0123456789abcdef0123456789abcdef';
const MCH_B = 'mch_fedcba9876543210fedcba9876543210';

test('parsePeerId splits strictly on first two tildes and preserves embedded tildes in localRawId', () => {
  const parsed = parsePeerId(`peer~${MCH_A}~sess~alpha~v2`);
  assert.deepEqual(parsed, { machineId: MCH_A, localRawId: 'sess~alpha~v2' });

  assert.equal(parsePeerId('plain-session-id'), null);
  assert.equal(parsePeerId('peer~not-a-machine-id~sess-1'), null);
  assert.equal(parsePeerId(`peer~${MCH_A}~`), null);
  assert.equal(parsePeerId(`peer~${MCH_A}~bad\nline`), null);
});

test('extractOnlineSharedDevices filters to cloudShareEnabled && online and disambiguates duplicate names', () => {
  const raw = [
    { deviceId: 'dev-1', machineId: MCH_A, name: 'MacBook Pro', platform: 'darwin', status: 'online_idle', cloudShareEnabled: true },
    { deviceId: 'dev-2', machineId: MCH_B, name: 'MacBook Pro', platform: 'darwin', online: true, cloudShareEnabled: true },
    { deviceId: 'dev-3', machineId: 'mch_11111111111111111111111111111111', name: 'Office PC', platform: 'win32', status: 'paired_offline', online: true, cloudShareEnabled: true },
    { deviceId: 'dev-4', machineId: 'mch_22222222222222222222222222222222', name: 'Private Mac', platform: 'darwin', online: true, cloudShareEnabled: false },
    { deviceId: 'dev-5', machineId: 'mch_33333333333333333333333333333333', name: 'Revoked PC', platform: 'linux', status: 'revoked', online: true, cloudShareEnabled: true },
  ];
  assert.equal(isCloudDeviceOnline(raw[2]), false);
  assert.equal(isCloudDeviceOnline(raw[4]), false);

  const online = extractOnlineSharedDevices(raw);
  assert.equal(online.length, 2);
  assert.equal(online[0].displayName, 'MacBook Pro · cdef');
  assert.equal(online[0].platformLabel, 'macOS');
  assert.equal(online[1].displayName, 'MacBook Pro · 3210');
  assert.equal(formatDisambiguatedDeviceName('Workstation', MCH_A, raw), 'Workstation');
});

test('resolveCloudSourceBadge formats restrained 云端 vs 云端 · <设备名> badges with disambiguation', () => {
  const devices = [
    { deviceId: 'dev-1', machineId: MCH_A, name: 'MacBook Pro', platform: 'darwin', online: true, cloudShareEnabled: true },
    { deviceId: 'dev-2', machineId: MCH_B, name: 'MacBook Pro', platform: 'darwin', online: true, cloudShareEnabled: true },
  ];

  // Paired PC (non-cloud) renders no redundant badge for normal sessions.
  assert.equal(resolveCloudSourceBadge({ sessionId: 'local-1' }, { isCloud: false, devices }), null);

  // Cloud sandbox session -> 云端
  const cloudBadge = resolveCloudSourceBadge({ sessionId: 'sbx-1', shareSource: 'cloud-sandbox' }, { isCloud: true, devices });
  assert.equal(cloudBadge?.kind, 'cloud-sandbox');
  assert.equal(cloudBadge?.label, '云端');
  assert.equal(cloudBadge?.prefixLabel, '云端');
  assert.equal(cloudBadge?.suffixLabel, '');
  assert.equal(cloudBadge?.tooltip, '云端沙箱');

  // Shared PC session -> 云端 · <disambiguated device> with structured suffix for non-clipping badge rendering
  const peerBadge = resolveCloudSourceBadge(
    { sessionId: `peer~${MCH_A}~s~1` },
    { isCloud: true, devices },
  );
  assert.equal(peerBadge?.kind, 'live-peer');
  assert.equal(peerBadge?.label, '云端 · MacBook Pro · cdef');
  assert.equal(peerBadge?.prefixLabel, '云端 · MacBook Pro');
  assert.equal(peerBadge?.suffixLabel, 'cdef');
  assert.equal(peerBadge?.tooltip, 'MacBook Pro · cdef · macOS · 在线共享');

  // Device-shared bot provenance also maps to live-peer.
  const botProv = extractEntityProvenance({ id: 'b-1', hostKind: 'device-shared', originMachineId: MCH_B, originHostName: 'MacBook Pro' });
  assert.equal(botProv.shareSource, 'live-peer');
  assert.equal(resolveCloudSourceBadge(botProv, { isCloud: true, devices })?.label, '云端 · MacBook Pro · 3210');
});

test('resolveAccountHubSpaceId prefers verified personal accountHubSpaceId and falls back cleanly on older servers', () => {
  assert.equal(resolveAccountHubSpaceId({
    accountHubSpaceId: 'sp-hub',
    activeSpaceId: 'sp-team',
    spaces: [
      { id: 'sp-team', kind: 'team' },
      { id: 'sp-hub', kind: 'personal' },
    ],
  }), 'sp-hub');

  // Rejects non-personal hub id and falls back to personal space.
  assert.equal(resolveAccountHubSpaceId({
    accountHubSpaceId: 'sp-team',
    activeSpaceId: 'sp-team',
    spaces: [
      { id: 'sp-team', kind: 'team' },
      { id: 'sp-personal', kind: 'personal' },
    ],
  }), 'sp-personal');

  // Older servers without accountHubSpaceId fall back to personal -> activeSpaceId -> first space.
  assert.equal(resolveAccountHubSpaceId({
    activeSpaceId: 'sp-legacy',
    spaces: [{ id: 'sp-legacy', kind: 'team' }],
  }), 'sp-legacy');
});

test('mergeDevicesUpdatedList tracks online shared devices and emits offline/online machineId deltas', () => {
  const initial = [
    { deviceId: 'd1', machineId: MCH_A, name: 'Studio Mac', platform: 'darwin', online: true, cloudShareEnabled: true },
    { deviceId: 'd2', machineId: MCH_B, name: 'Win Desktop', platform: 'win32', online: true, cloudShareEnabled: true },
  ];

  const dropB = mergeDevicesUpdatedList(initial, {
    machineId: MCH_B,
    online: false,
    status: 'paired_offline',
  });
  assert.deepEqual(dropB.wentOfflineMachineIds, [MCH_B]);
  assert.deepEqual(dropB.cameOnlineMachineIds, []);
  assert.equal(dropB.onlineSharedDevices.length, 1);
  assert.equal(dropB.onlineSharedDevices[0].machineId, MCH_A);

  const rejoinB = mergeDevicesUpdatedList(dropB.devices, {
    devices: [
      { deviceId: 'd1', machineId: MCH_A, name: 'Studio Mac', platform: 'darwin', online: true, cloudShareEnabled: true },
      { deviceId: 'd2', machineId: MCH_B, name: 'Win Desktop', platform: 'win32', online: true, cloudShareEnabled: true },
    ],
  });
  assert.deepEqual(rejoinB.wentOfflineMachineIds, []);
  assert.deepEqual(rejoinB.cameOnlineMachineIds, [MCH_B]);
  assert.equal(rejoinB.onlineSharedDevices.length, 2);
});

test('applyOfflinePeersToState removes offline peer drawer items while preserving open chat banner non-destructively', () => {
  assert.equal(isPeerOfflineError({ code: 'peer/offline', message: 'Device offline' }), true);
  assert.equal(extractPeerOfflineMachineId({ type: 'peer/offline', sessionId: `peer~${MCH_A}~s1` }), MCH_A);

  const appState = {
    sessionId: `peer~${MCH_A}~s1`,
    heldSession: null,
    offlinePeerBanner: null,
    cloud: {
      devices: [
        { deviceId: 'd1', machineId: MCH_A, name: 'MacBook Pro', platform: 'darwin', online: false, cloudShareEnabled: true },
      ],
    },
    workspaces: {
      items: [
        { workspaceId: `peer~${MCH_A}~ws1`, title: 'Repo A', sessionIds: [`peer~${MCH_A}~s1`, `peer~${MCH_A}~s2`] },
        { workspaceId: 'sbx-ws', title: 'Cloud Repo', sessionIds: ['sbx-s1'] },
      ],
      archivedSessionIds: [`peer~${MCH_A}~arch1`, 'sbx-arch1'],
    },
    catalogSessions: {
      items: [
        { sessionId: `peer~${MCH_A}~s1`, projections: { values: { title: 'Peer Chat 1' } } },
        { sessionId: `peer~${MCH_A}~s2`, projections: { values: { title: 'Peer Chat 2' } } },
        { sessionId: 'sbx-s1', projections: { values: { title: 'Cloud Chat' } } },
      ],
    },
    sessions: [
      { sessionId: `peer~${MCH_A}~s1`, shareSource: 'live-peer', originMachineId: MCH_A, originHostName: 'MacBook Pro', projections: { values: { title: 'Peer Chat 1' } } },
      { sessionId: `peer~${MCH_A}~s2`, shareSource: 'live-peer', originMachineId: MCH_A, originHostName: 'MacBook Pro', projections: { values: { title: 'Peer Chat 2' } } },
      { sessionId: 'sbx-s1', shareSource: 'cloud-sandbox', projections: { values: { title: 'Cloud Chat' } } },
    ],
    archivedRows: [
      { sessionId: `peer~${MCH_A}~arch1`, shareSource: 'live-peer', originMachineId: MCH_A },
      { sessionId: 'sbx-arch1', shareSource: 'cloud-sandbox' },
    ],
  };

  const res = applyOfflinePeersToState(appState, [MCH_A]);
  assert.deepEqual(res, { pruned: true, activeAffected: true });

  // Drawer lists only cloud-sandbox rows; offline peer rows & workspaces are dropped immediately.
  assert.deepEqual(appState.sessions.map((r) => r.sessionId), ['sbx-s1']);
  assert.deepEqual(appState.workspaces.items.map((w) => w.workspaceId), ['sbx-ws']);
  assert.deepEqual(appState.workspaces.archivedSessionIds, ['sbx-arch1']);
  assert.deepEqual(appState.archivedRows.map((r) => r.sessionId), ['sbx-arch1']);

  // Open chat stays mounted via heldSession with a restrained offline banner.
  assert.equal(appState.heldSession?.sessionId, `peer~${MCH_A}~s1`);
  assert.equal(appState.offlinePeerBanner?.machineId, MCH_A);
  assert.equal(appState.offlinePeerBanner?.message, '设备 MacBook Pro 已离线，重新上线后会自动恢复连接。');

  // mergeCloudLiveRows retains provenance on ungrouped cloud items.
  const merged = mergeCloudLiveRows([], { items: [{ sessionId: `peer~${MCH_B}~scratch`, isScratch: true, originHostName: 'Linux Box' }] }, []);
  assert.equal(merged.length, 1);
  assert.equal(merged[0].shareSource, 'live-peer');
  assert.equal(merged[0].originMachineId, MCH_B);
  assert.equal(merged[0].isScratch, true);
});

test('applyOfflinePeersToState clears running on mid-stream disconnect and syncBotsOfflinePeerState handles disconnect/recovery', () => {
  assert.equal(isLivePeerEntity({ workspaceId: `peer~${MCH_A}~ws1` }), true);
  assert.equal(isLivePeerEntity({ workspaceId: 'sbx-ws', shareSource: 'cloud-sandbox' }), false);
  assert.equal(isLivePeerDeleteSourceOnlyError({ code: 'LIVE_PEER_DELETE_SOURCE_ONLY', message: 'source only' }), true);
  assert.equal(isLivePeerDeleteSourceOnlyError(new Error('other error')), false);

  const streamingState = {
    sessionId: `peer~${MCH_A}~s1`,
    running: true,
    heldSession: null,
    offlinePeerBanner: null,
    cloud: {
      devices: [
        { deviceId: 'd1', machineId: MCH_A, name: '办公主机-Win11', platform: 'win32', online: false, cloudShareEnabled: true },
        { deviceId: 'd2', machineId: MCH_B, name: '办公主机-Win11', platform: 'win32', online: true, cloudShareEnabled: true },
      ],
    },
    workspaces: { items: [], archivedSessionIds: [] },
    catalogSessions: { items: [] },
    sessions: [
      { sessionId: `peer~${MCH_A}~s1`, running: true, shareSource: 'live-peer', originMachineId: MCH_A, originHostName: '办公主机-Win11' },
    ],
    archivedRows: [],
  };

  applyOfflinePeersToState(streamingState, [MCH_A]);
  assert.equal(streamingState.running, false);
  assert.equal(streamingState.heldSession?.running, false);
  assert.equal(streamingState.offlinePeerBanner?.message, '设备 办公主机-Win11 · cdef 已离线，重新上线后会自动恢复连接。');

  const botState = {
    cloud: streamingState.cloud,
    botsView: {
      selectedGroupId: `peer~${MCH_A}~grp~win1~ops`,
      heldGroup: null,
      offlinePeerBanner: null,
      error: 'Target shared device is offline',
      bots: [{ id: `peer~${MCH_A}~bot1`, name: '运维大肥鱼' }, { id: 'sbx-bot', name: '云端船长' }],
      groups: [{ id: `peer~${MCH_A}~grp~win1~ops`, name: 'Windows 协作群', originMachineId: MCH_A, originHostName: '办公主机-Win11' }],
      items: [],
    },
  };
  const dropRes = syncBotsOfflinePeerState(botState, { wentOfflineMachineIds: [MCH_A] });
  assert.equal(dropRes.activeOffline, true);
  assert.equal(botState.botsView.error, '');
  assert.equal(botState.botsView.heldGroup?.id, `peer~${MCH_A}~grp~win1~ops`);
  assert.equal(botState.botsView.offlinePeerBanner?.message, '设备 办公主机-Win11 · cdef 已离线，重新上线后会自动恢复连接。');
  assert.deepEqual(botState.botsView.bots.map((b) => b.id), ['sbx-bot']);

  const recoverRes = syncBotsOfflinePeerState(botState, { cameOnlineMachineIds: [MCH_A] });
  assert.equal(recoverRes.recovered, true);
  assert.equal(botState.botsView.offlinePeerBanner, null);
});
