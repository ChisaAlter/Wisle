/**
 * Active-device deduplication, `.local` cleanup, duplicate-name disambiguation,
 * and live-peer provenance display resolution.
 */

import muxPkg from '../../../src/shared/cloud-multiplexer/index.js';
import { decodeDevicePresence, isDeviceOnline } from '../../../src/shared/cloud-multiplexer/device-status.js';

const { parsePeerVirtualId } = muxPkg;

/** @param {unknown[]} values */
function firstTruthyString(values) {
  for (const val of values) {
    if (typeof val === 'string' && val.trim()) return val.trim();
  }
  return '';
}

/** @param {unknown} raw */
function cleanDeviceDisplayName(raw) {
  const trimmed = typeof raw === 'string' ? raw.trim() : String(raw || '').trim();
  if (!trimmed) return '';
  const stripped = trimmed.replace(/\.local$/i, '').trim();
  return stripped || trimmed;
}

/** @param {any} dev */
function isRevokedDevice(dev) {
  if (!dev || typeof dev !== 'object') return false;
  if (dev.revoked === true || Boolean(dev.revokedAtMs) || Boolean(dev.revokedAt)) return true;
  return decodeDevicePresence(dev).revoked;
}

/** @param {any} dev */
function collectDeviceIdentifiers(dev) {
  const raw = [dev?.machineId, dev?.deviceId, dev?.id];
  /** @type {string[]} */
  const out = [];
  for (const item of raw) {
    const clean = typeof item === 'string' ? item.trim() : String(item || '').trim();
    if (clean && !out.includes(clean)) out.push(clean);
  }
  return out;
}

/** @param {Record<string, any>} base @param {Record<string, any>} next */
function mergeUniqueDeviceRecord(base, next) {
  const out = { ...base };
  for (const [key, value] of Object.entries(next)) {
    if (value === undefined || value === null || value === '') continue;
    if (out[key] === undefined || out[key] === null || out[key] === '') {
      out[key] = value;
    } else if (key === 'isCurrent' || key === 'current' || key === 'online') {
      out[key] = Boolean(out[key] || value);
    }
  }
  return out;
}

/**
 * Filter out revoked/tombstone records and deduplicate devices across
 * `serverDevices`, `devices`, and `localDevices` matching by `machineId`, `deviceId`, or `id`.
 * @param {any[]} rawList
 * @returns {any[]}
 */
function dedupeActiveDevices(rawList) {
  if (!Array.isArray(rawList) || rawList.length === 0) return [];
  /** @type {Array<Record<string, any> | null>} */
  const merged = [];
  /** @type {Map<string, number>} */
  const idToIndex = new Map();

  for (const dev of rawList) {
    if (!dev || typeof dev !== 'object' || isRevokedDevice(dev)) continue;
    const ids = collectDeviceIdentifiers(dev);
    /** @type {number[]} */
    const matchedIndices = [];
    for (const id of ids) {
      const idx = idToIndex.get(id);
      if (idx !== undefined && !matchedIndices.includes(idx)) matchedIndices.push(idx);
    }
    if (matchedIndices.length === 0) {
      const idx = merged.length;
      merged.push({ ...dev });
      for (const id of ids) idToIndex.set(id, idx);
      continue;
    }
    const primaryIdx = matchedIndices[0];
    let combined = mergeUniqueDeviceRecord(/** @type {Record<string, any>} */ (merged[primaryIdx]), dev);
    for (let i = 1; i < matchedIndices.length; i += 1) {
      const dupIdx = matchedIndices[i];
      const dupRec = merged[dupIdx];
      if (!dupRec) continue;
      combined = mergeUniqueDeviceRecord(combined, dupRec);
      merged[dupIdx] = null;
      for (const id of collectDeviceIdentifiers(dupRec)) idToIndex.set(id, primaryIdx);
    }
    merged[primaryIdx] = combined;
    for (const id of ids) idToIndex.set(id, primaryIdx);
  }

  return merged.filter(Boolean);
}

/** @param {Record<string, any> | null | undefined} state */
export function collectStateDevices(state) {
  return dedupeActiveDevices([
    ...(Array.isArray(state?.serverDevices) ? state.serverDevices : []),
    ...(Array.isArray(state?.devices) ? state.devices : []),
    ...(Array.isArray(state?.localDevices) ? state.localDevices : []),
  ]);
}

/** @param {string | undefined | null} id */
function formatDeviceShortSuffix(id) {
  const clean = String(id || '').replace(/[^a-z0-9]/gi, '').toLowerCase();
  return clean.length >= 4 ? clean.slice(-4) : clean;
}

/** @param {unknown} rawPlatform */
export function formatDevicePlatformLabel(rawPlatform) {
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

/**
 * Append a 4-char ID suffix (e.g. `MacBook Pro · a3f9`) only when two or more distinct
 * active devices in the same account share an identical display name.
 * @param {string} rawName
 * @param {string} id
 * @param {any[]} [devices]
 * @param {string[]} [extraSelfIds]
 * @returns {string}
 */
export function formatDisambiguatedDeviceName(rawName, id, devices = [], extraSelfIds = []) {
  const base = cleanDeviceDisplayName(rawName);
  const selfId = String(id || '').trim();
  if (!base) return selfId;
  const targetNorm = base.toLowerCase();
  const seenKeys = new Set();
  const activeDevices = dedupeActiveDevices(Array.isArray(devices) ? devices : []);
  const selfIdSet = new Set(
    [selfId, ...(Array.isArray(extraSelfIds) ? extraSelfIds : [])]
      .map((val) => String(val || '').trim())
      .filter(Boolean),
  );
  let matchedSelf = false;
  const sameNameDevices = activeDevices.filter((dev) => {
    const label = cleanDeviceDisplayName(firstTruthyString([dev.alias, dev.name, dev.hostname]));
    return Boolean(label && label.toLowerCase() === targetNorm);
  });
  const hasSameNameWithMachineId = sameNameDevices.some((dev) => Boolean(firstTruthyString([dev.machineId])));
  for (const dev of activeDevices) {
    const devIds = collectDeviceIdentifiers(dev);
    if (devIds.some((devId) => selfIdSet.has(devId))) {
      matchedSelf = true;
    }
    const label = cleanDeviceDisplayName(firstTruthyString([dev.alias, dev.name, dev.hostname]));
    if (!label || label.toLowerCase() !== targetNorm) continue;
    if (hasSameNameWithMachineId && !firstTruthyString([dev.machineId]) && !isDeviceOnline(dev)) continue;
    const key = firstTruthyString([dev.machineId, dev.deviceId, dev.id]) || label;
    seenKeys.add(key);
  }
  if (selfId && !matchedSelf) {
    seenKeys.add(selfId);
  }
  if (seenKeys.size < 2) return base;
  const suffix = formatDeviceShortSuffix(selfId);
  return suffix ? `${base} · ${suffix}` : base;
}

/** @param {any[]} devices @param {string} originMachineId @param {string} originDeviceId */
function findPeerDeviceInList(devices, originMachineId, originDeviceId) {
  for (const dev of devices) {
    if (!dev || typeof dev !== 'object') continue;
    const devMachine = String(dev.machineId || '').trim();
    const devId = String(dev.deviceId || dev.id || '').trim();
    if (originMachineId && (devMachine === originMachineId || devId === originMachineId)) return dev;
    if (originDeviceId && (devId === originDeviceId || devMachine === originDeviceId)) return dev;
  }
  return null;
}

/** @param {any} matched @param {any} meta @param {string} originMachineId @param {string} originDeviceId @param {string} fallback */
function peerDeviceFields(matched, meta, originMachineId, originDeviceId, fallback) {
  const m = matched && typeof matched === 'object' ? matched : {};
  const src = meta && typeof meta === 'object' ? meta : {};
  return {
    rawName: cleanDeviceDisplayName(firstTruthyString([m.alias, m.name, m.hostname, src.originHostName, originDeviceId, originMachineId, fallback])),
    disambigId: firstTruthyString([originMachineId, m.machineId, originDeviceId, m.deviceId, m.id]),
    selfIds: [originMachineId, m.machineId, originDeviceId, m.deviceId, m.id].filter(Boolean),
    platform: formatDevicePlatformLabel(firstTruthyString([src.originPlatform, m.platform, m.os])),
  };
}

/**
 * Resolve live-peer display name (with duplicate-name 4-char suffix disambiguation),
 * platform label, and online presence from provenance metadata + account devices list.
 * @param {{ entityId?: string, meta?: Record<string, any> | null, state?: Record<string, any> | null, fallback?: string }} input
 */
export function resolveLivePeerDisplayInfo({ entityId = '', meta = null, state = null, fallback = '' }) {
  const parsedPeer = entityId ? parsePeerVirtualId(entityId) : null;
  const src = meta && typeof meta === 'object' ? meta : {};
  const originMachineId = firstTruthyString([src.originMachineId, parsedPeer ? parsedPeer.machineId : '']);
  const originDeviceId = firstTruthyString([src.originDeviceId, src.targetDeviceId, src.executionTarget?.deviceId]);
  const devices = collectStateDevices(state || {});
  const matched = findPeerDeviceInList(devices, originMachineId, originDeviceId);
  const { rawName, disambigId, selfIds, platform } = peerDeviceFields(matched, src, originMachineId, originDeviceId, fallback);
  const displayName = formatDisambiguatedDeviceName(rawName, disambigId, devices, selfIds) || fallback;
  const online = matched
    ? isDeviceOnline(matched)
    : Boolean(state?.signedIn && devices.length === 0);
  return { displayName, rawName, platform, online, originMachineId, originDeviceId, matchedDevice: matched };
}
