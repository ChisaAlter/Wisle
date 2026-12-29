/**
 * Shared leaf utilities for Wisle v4 Online-Only Live Federation on Mobile Web:
 * - Lossless `peer~<machineId>~<localRawId>` parsing (splitting strictly on first 2 `~`)
 * - Canonical online shared device presence & duplicate-name 4-char suffix disambiguation
 * - Provenance extraction & restrained `云端` / `云端 · <设备名>` source badge resolution
 * - Account Hub space resolution & offline-peer error / catalog pruning helpers
 */

export const MACHINE_ID_RE = /^mch_[0-9a-f]{32}$/;
const PEER_PREFIX = 'peer~';

const OFFLINE_STATUSES = new Set(['paired_offline', 'offline']);
const OFFLINE_STATES = new Set(['stopped', 'foreign', 'broken', 'orphaned', 'unpaired', 'signed-out']);
const ONLINE_STATUSES = new Set(['online_idle', 'busy', 'online', 'active']);

/**
 * @typedef {{
 *   deviceId: string,
 *   id: string,
 *   machineId: string,
 *   name: string,
 *   hostname: string,
 *   alias: string,
 *   platform: string,
 *   os: string,
 *   status: string,
 *   state: string,
 *   online: boolean,
 *   cloudShareEnabled: boolean,
 *   lastSeenAtMs: number | null,
 *   displayName: string,
 *   platformLabel: string,
 * }} CloudSharedDevice
 *
 * @typedef {{
 *   shareSource: '' | 'live-peer' | 'cloud-sandbox',
 *   originMachineId: string,
 *   originDeviceId: string,
 *   originHostName: string,
 *   originPlatform: string,
 * }} EntityProvenance
 *
 * @typedef {{
 *   kind: 'live-peer' | 'cloud-sandbox',
 *   label: string,
 *   prefixLabel: string,
 *   suffixLabel: string,
 *   deviceName: string,
 *   platform: string,
 *   originMachineId: string,
 *   tooltip: string,
 * }} CloudSourceBadge
 */

/** @param {unknown[]} values @returns {string} */
function firstTrimmed(values) {
  for (const val of values) {
    if (typeof val === 'string' && val.trim()) return val.trim();
  }
  return '';
}

/**
 * Parse `peer~<machineId>~<localRawId>` strictly on the first two `~` delimiters,
 * validating `^mch_[0-9a-f]{32}$` so arbitrary `<localRawId>` values containing `~` stay lossless.
 * @param {unknown} id
 * @returns {{ machineId: string, localRawId: string } | null}
 */
export function parsePeerId(id) {
  if (typeof id !== 'string' || !id.startsWith(PEER_PREFIX)) return null;
  const second = id.indexOf('~', PEER_PREFIX.length);
  if (second <= PEER_PREFIX.length) return null;
  const machineId = id.slice(PEER_PREFIX.length, second);
  if (!MACHINE_ID_RE.test(machineId)) return null;
  const localRawId = id.slice(second + 1);
  if (!localRawId || !localRawId.trim() || /[\0\r\n]/.test(localRawId)) return null;
  return { machineId, localRawId };
}

/**
 * Format raw OS/platform identifiers into human-readable labels.
 * @param {unknown} rawPlatform
 * @returns {string}
 */
function formatDevicePlatformLabel(rawPlatform) {
  const val = typeof rawPlatform === 'string' ? rawPlatform.trim() : '';
  if (!val) return '';
  const low = val.toLowerCase();
  if (low === 'darwin' || low === 'macos' || low === 'mac') return 'macOS';
  if (low === 'win32' || low === 'windows' || low === 'win') return 'Windows';
  if (low === 'linux') return 'Linux';
  if (low === 'android') return 'Android';
  if (low === 'ios') return 'iOS';
  return val;
}

/** @param {unknown} id */
function formatDeviceShortSuffix(id) {
  const clean = String(id || '').replace(/[^a-z0-9]/gi, '').toLowerCase();
  return clean.length >= 4 ? clean.slice(-4) : clean;
}

/**
 * Canonical device online check matching `src/shared/cloud-multiplexer/device-status.js`.
 * @param {any} dev
 * @returns {boolean}
 */
export function isCloudDeviceOnline(dev) {
  if (!dev || typeof dev !== 'object') return false;
  if (dev.revoked === true) return false;
  const rawStatus = typeof dev.status === 'string' ? dev.status.trim().toLowerCase() : '';
  const rawState = typeof dev.state === 'string' ? dev.state.trim().toLowerCase() : '';
  if (rawStatus === 'revoked' || rawState === 'tombstone' || rawState === 'revoked') return false;
  if (OFFLINE_STATUSES.has(rawStatus) || OFFLINE_STATES.has(rawState)) return false;
  if (ONLINE_STATUSES.has(rawStatus)) return true;
  return dev.online === true || dev.connected === true;
}

/**
 * Append a 4-char ID suffix (`MacBook Pro · a3f9`) when 2+ distinct devices in the same account
 * share an identical case-insensitive display name.
 * @param {string} rawName
 * @param {string} id
 * @param {any[]} [devices]
 * @returns {string}
 */
export function formatDisambiguatedDeviceName(rawName, id, devices = []) {
  const base = String(rawName || '').trim();
  const selfId = String(id || '').trim();
  if (!base) return selfId;
  const targetNorm = base.toLowerCase();
  const seenKeys = new Set();
  const list = Array.isArray(devices) ? devices : [];
  for (const dev of list) {
    if (!dev || typeof dev !== 'object') continue;
    const label = firstTrimmed([dev.alias, dev.name, dev.hostname]);
    if (!label || label.toLowerCase() !== targetNorm) continue;
    seenKeys.add(firstTrimmed([dev.machineId, dev.deviceId, dev.id]) || label);
  }
  if (selfId) {
    const matchedSelf = list.some((dev) => dev && (
      String(dev.machineId || '').trim() === selfId
      || String(dev.deviceId || '').trim() === selfId
      || String(dev.id || '').trim() === selfId
    ));
    if (!matchedSelf) seenKeys.add(selfId);
  }
  if (seenKeys.size < 2) return base;
  const suffix = formatDeviceShortSuffix(selfId);
  return suffix ? `${base} · ${suffix}` : base;
}

/**
 * Normalize a single account device record from `/api/v1/devices` or `devices.updated`.
 * @param {any} raw
 * @param {any[]} [allDevices]
 * @returns {CloudSharedDevice | null}
 */
function normalizeAccountDevice(raw, allDevices = []) {
  if (!raw || typeof raw !== 'object') return null;
  const deviceId = firstTrimmed([raw.deviceId, raw.id]);
  const machineId = firstTrimmed([raw.machineId]);
  if (!deviceId && !machineId) return null;
  const alias = firstTrimmed([raw.alias]);
  const name = firstTrimmed([raw.name]);
  const hostname = firstTrimmed([raw.hostname]);
  const rawName = firstTrimmed([alias, name, hostname, deviceId, machineId]);
  const platform = firstTrimmed([raw.platform, raw.os]);
  const online = isCloudDeviceOnline(raw);
  const cloudShareEnabled = raw.cloudShareEnabled === true || raw.cloudShare?.enabled === true;
  const disambigId = machineId || deviceId;
  return {
    deviceId: deviceId || machineId,
    id: deviceId || machineId,
    machineId,
    name: name || rawName,
    hostname: hostname || name || rawName,
    alias,
    platform,
    os: platform,
    status: firstTrimmed([raw.status]) || (online ? 'online_idle' : 'offline'),
    state: firstTrimmed([raw.state]),
    online,
    cloudShareEnabled,
    lastSeenAtMs: typeof raw.lastSeenAtMs === 'number' && Number.isFinite(raw.lastSeenAtMs) ? raw.lastSeenAtMs : null,
    displayName: formatDisambiguatedDeviceName(rawName, disambigId, allDevices),
    platformLabel: formatDevicePlatformLabel(platform),
  };
}

/**
 * Filter and normalize same-account **online shared PCs** (`cloudShareEnabled && online`).
 * @param {unknown} rawDevices
 * @returns {CloudSharedDevice[]}
 */
export function extractOnlineSharedDevices(rawDevices) {
  const list = Array.isArray(rawDevices) ? rawDevices : [];
  const seen = new Set();
  /** @type {CloudSharedDevice[]} */
  const out = [];
  for (const item of list) {
    const dev = normalizeAccountDevice(item, list);
    if (!dev || !dev.online || !dev.cloudShareEnabled) continue;
    const key = dev.machineId || dev.deviceId;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(dev);
  }
  return out;
}

/**
 * Extract normalized provenance fields from a workspace, session, bot, group, or item record.
 * @param {any} entity
 * @param {string} [fallbackEntityId]
 * @returns {EntityProvenance}
 */
export function extractEntityProvenance(entity, fallbackEntityId = '') {
  const rec = entity && typeof entity === 'object' ? entity : {};
  const entityId = firstTrimmed([fallbackEntityId, rec.sessionId, rec.workspaceId, rec.botId, rec.id, rec.uid]);
  const parsed = parsePeerId(entityId);
  const originMachineId = firstTrimmed([rec.originMachineId, parsed?.machineId]);
  const originDeviceId = firstTrimmed([rec.originDeviceId, rec.targetDeviceId, rec.executionTarget?.deviceId]);
  const originHostName = firstTrimmed([rec.originHostName, rec.originDeviceName, rec.hostName]);
  const originPlatform = firstTrimmed([rec.originPlatform, rec.platform]);
  const rawShare = firstTrimmed([rec.shareSource]).toLowerCase();
  const rawHostKind = firstTrimmed([rec.hostKind]).toLowerCase();
  /** @type {'' | 'live-peer' | 'cloud-sandbox'} */
  let shareSource = '';
  if (rawShare === 'live-peer' || rawHostKind === 'device-shared' || parsed) {
    shareSource = 'live-peer';
  } else if (rawShare === 'cloud-sandbox' || rawHostKind === 'cloud-sandbox' || rawHostKind === 'sandbox') {
    shareSource = 'cloud-sandbox';
  }
  return { shareSource, originMachineId, originDeviceId, originHostName, originPlatform };
}

/**
 * Find the peer `machineId` owning an entity (empty string for local or cloud-sandbox entities).
 * @param {any} entity
 * @param {string} [fallbackId]
 * @returns {string}
 */
export function resolveEntityPeerMachineId(entity, fallbackId = '') {
  const prov = extractEntityProvenance(entity, fallbackId);
  return prov.shareSource === 'live-peer' ? prov.originMachineId : '';
}

/**
 * Find matching account device record by `originMachineId` or `originDeviceId`.
 * @param {any[]} devices
 * @param {string} originMachineId
 * @param {string} originDeviceId
 */
function findDeviceMatch(devices, originMachineId, originDeviceId) {
  if (!Array.isArray(devices) || (!originMachineId && !originDeviceId)) return null;
  return devices.find((dev) => {
    if (!dev || typeof dev !== 'object') return false;
    const m = firstTrimmed([dev.machineId]);
    const d = firstTrimmed([dev.deviceId, dev.id]);
    return (originMachineId && m === originMachineId) || (originDeviceId && d === originDeviceId);
  }) || null;
}

/**
 * Split a disambiguated device name (`办公主机-Win11 · 2222`) into base name and 4-char suffix
 * so narrow badges can ellipsize the middle without ever clipping the distinguishing suffix.
 * @param {string} deviceName
 * @returns {{ baseName: string, suffix: string }}
 */
function splitDisambiguatedDeviceName(deviceName) {
  const clean = String(deviceName || '').trim();
  const match = clean.match(/^(.*\S)\s+·\s+([0-9a-z]{4})$/i);
  if (!match) return { baseName: clean, suffix: '' };
  return { baseName: match[1], suffix: match[2] };
}

/**
 * Resolve the restrained Cloud / Device source badge for a session, workspace, bot, or header.
 * Returns `null` outside cloud mode so paired-PC mode shows no redundant labels.
 * @param {any} entity
 * @param {{ isCloud?: boolean, devices?: any[], fallbackId?: string }} [options]
 * @returns {CloudSourceBadge | null}
 */
export function resolveCloudSourceBadge(entity, { isCloud = false, devices = [], fallbackId = '' } = {}) {
  const prov = extractEntityProvenance(entity, fallbackId);
  if (!isCloud && prov.shareSource !== 'live-peer') return null;
  if (prov.shareSource === 'live-peer') {
    const matched = findDeviceMatch(devices, prov.originMachineId, prov.originDeviceId);
    const rawName = firstTrimmed([
      matched?.alias, matched?.name, matched?.hostname,
      prov.originHostName, prov.originDeviceId, prov.originMachineId,
    ]);
    const disambigId = firstTrimmed([prov.originMachineId, matched?.machineId, prov.originDeviceId, matched?.deviceId]);
    const deviceName = formatDisambiguatedDeviceName(rawName, disambigId, devices);
    const { baseName, suffix } = splitDisambiguatedDeviceName(deviceName);
    const platform = formatDevicePlatformLabel(firstTrimmed([prov.originPlatform, matched?.platform, matched?.os]));
    const tooltip = [deviceName || '共享设备', platform, '在线共享'].filter(Boolean).join(' · ');
    return {
      kind: 'live-peer',
      label: deviceName ? `云端 · ${deviceName}` : '云端',
      prefixLabel: baseName ? `云端 · ${baseName}` : (deviceName ? `云端 · ${deviceName}` : '云端'),
      suffixLabel: suffix,
      deviceName,
      platform,
      originMachineId: prov.originMachineId,
      tooltip,
    };
  }
  return {
    kind: 'cloud-sandbox',
    label: '云端',
    prefixLabel: '云端',
    suffixLabel: '',
    deviceName: '',
    platform: '',
    originMachineId: '',
    tooltip: '云端沙箱',
  };
}

/**
 * Resolve the preferred Account Hub Space ID for same-account cloud sharing.
 * Prefers server-verified `accountHubSpaceId`, cleanly falling back to the personal
 * space, `activeSpaceId`, or `spaces[0]` on older servers.
 * @param {any} session
 * @returns {string}
 */
export function resolveAccountHubSpaceId(session) {
  if (!session || typeof session !== 'object') return '';
  const spaces = Array.isArray(session.spaces) ? session.spaces : [];
  const hubId = firstTrimmed([session.accountHubSpaceId]);
  if (hubId) {
    if (!spaces.length) return hubId;
    const matched = spaces.find((/** @type {any} */ s) => s?.id === hubId);
    if (matched && (!matched.kind || matched.kind === 'personal')) return matched.id;
  }
  const personal = spaces.find((/** @type {any} */ s) => s?.kind === 'personal');
  if (personal?.id) return personal.id;
  return firstTrimmed([session.activeSpaceId, spaces[0]?.id]);
}

/**
 * Check whether an entity belongs to a remote shared live peer (not local / cloud-sandbox).
 * @param {any} entity
 * @param {string} [fallbackId]
 * @returns {boolean}
 */
export function isLivePeerEntity(entity, fallbackId = '') {
  return extractEntityProvenance(entity, fallbackId).shareSource === 'live-peer';
}

/**
 * Detect a permanent `LIVE_PEER_DELETE_SOURCE_ONLY` rejection from the Gateway.
 * @param {any} error
 * @returns {boolean}
 */
export function isLivePeerDeleteSourceOnlyError(error) {
  if (!error) return false;
  const code = firstTrimmed([error.code, error.error?.code]).toUpperCase();
  if (code === 'LIVE_PEER_DELETE_SOURCE_ONLY') return true;
  const msg = typeof error === 'string' ? error : firstTrimmed([error.message, error.error?.message]);
  return /LIVE_PEER_DELETE_SOURCE_ONLY/i.test(msg);
}

/**
 * Detect a `peer/offline` error from RPC rejection or mux error frame.
 * @param {any} error
 * @returns {boolean}
 */
export function isPeerOfflineError(error) {
  if (!error) return false;
  const code = firstTrimmed([error.code, error.error?.code]).toLowerCase();
  if (code === 'peer/offline' || code === 'peer_offline' || code === 'device_offline') return true;
  const msg = typeof error === 'string' ? error : firstTrimmed([error.message, error.error?.message]);
  return /peer\/offline|PEER_OFFLINE|DEVICE_OFFLINE|设备.*已离线/i.test(msg);
}

/**
 * Format the non-destructive offline peer banner message.
 * @param {string} hostName
 * @returns {string}
 */
export function formatOfflinePeerBannerMessage(hostName) {
  const clean = String(hostName || '').trim();
  return clean ? `设备 ${clean} 已离线，重新上线后会自动恢复连接。` : '源设备已离线，上线后自动恢复';
}

/**
 * Merge a `devices.updated` WS frame onto an existing cached device array,
 * computing which shared-PC `machineId`s went offline vs came back online.
 * @param {any[]} prevDevices
 * @param {Record<string, any>} frame
 * @returns {{ devices: any[], onlineSharedDevices: CloudSharedDevice[], wentOfflineMachineIds: string[], cameOnlineMachineIds: string[] }}
 */
export function mergeDevicesUpdatedList(prevDevices, frame) {
  const prevList = Array.isArray(prevDevices) ? prevDevices : [];
  const prevOnlineIds = new Set(extractOnlineSharedDevices(prevList).map((d) => d.machineId).filter(Boolean));
  let nextList = prevList.slice();
  if (Array.isArray(frame?.devices)) {
    nextList = frame.devices.slice();
  } else if (frame?.device && typeof frame.device === 'object') {
    nextList = upsertSingleDevice(nextList, frame.device);
  } else if (firstTrimmed([frame?.machineId, frame?.deviceId])) {
    nextList = upsertSingleDevice(nextList, {
      deviceId: firstTrimmed([frame.deviceId]),
      machineId: firstTrimmed([frame.machineId]),
      ...(frame.name ? { name: frame.name } : {}),
      ...(frame.hostname ? { hostname: frame.hostname } : {}),
      ...(frame.platform ? { platform: frame.platform } : {}),
      ...(typeof frame.online === 'boolean' ? { online: frame.online } : {}),
      ...(typeof frame.cloudShareEnabled === 'boolean' ? { cloudShareEnabled: frame.cloudShareEnabled } : {}),
      ...(frame.status ? { status: frame.status } : {}),
      ...(frame.action === 'revoked' || frame.revoked === true ? { status: 'revoked', online: false } : {}),
    });
  }
  const onlineSharedDevices = extractOnlineSharedDevices(nextList);
  const nextOnlineIds = new Set(onlineSharedDevices.map((d) => d.machineId).filter(Boolean));
  const wentOfflineMachineIds = [...prevOnlineIds].filter((id) => !nextOnlineIds.has(id));
  const cameOnlineMachineIds = [...nextOnlineIds].filter((id) => !prevOnlineIds.has(id));
  return { devices: nextList, onlineSharedDevices, wentOfflineMachineIds, cameOnlineMachineIds };
}

/** @param {any[]} list @param {Record<string, any>} patch */
function upsertSingleDevice(list, patch) {
  const patchMachine = firstTrimmed([patch.machineId]);
  const patchDevId = firstTrimmed([patch.deviceId, patch.id]);
  const idx = list.findIndex((item) => {
    if (!item || typeof item !== 'object') return false;
    const m = firstTrimmed([item.machineId]);
    const d = firstTrimmed([item.deviceId, item.id]);
    return (patchMachine && m === patchMachine) || (patchDevId && d === patchDevId);
  });
  if (idx < 0) return [...list, patch];
  const merged = { ...list[idx], ...patch };
  return list.map((item, i) => (i === idx ? merged : item));
}
