import { decodeDevicePresence } from '../../../src/shared/cloud-multiplexer/device-status.js';
import { getRoutableRemoteDevices, isDeviceBlocked } from './cloud-store-normalize.js';

/** Only a receipt or persisted session metadata can identify the execution location.
 * @param {any} record
 */
export function reportedTarget(record) {
  const kind = record?.executionTarget?.kind;
  const raw = record?.targetMode || kind;
  const deviceId = String(record?.targetDeviceId || record?.executionTarget?.deviceId || '').trim();
  if (['local-target', 'cloud-local-target', 'local-daemon'].includes(raw)) {
    return { mode: 'cloud-local-target', deviceId };
  }
  if (raw === 'sandbox' || raw === 'cloud-sandbox') return { mode: 'cloud-sandbox', deviceId: '' };
  return { mode: 'cloud-unconfirmed', deviceId: '' };
}

/** @param {Record<string, any>} state @param {string} deviceId */
function deviceUnavailable(state, deviceId) {
  if (!deviceId) return state.tunnelConnected ? '' : 'machine.offline';
  const device = getRoutableRemoteDevices(state).find((/** @type {any} */ item) => (item.deviceId || item.id) === deviceId);
  if (!device) return 'machine.removed';
  const presence = decodeDevicePresence(device);
  if (presence.revoked) return 'machine.removed';
  return presence.online ? '' : 'machine.offline';
}

/** The selector and transport must agree even when presence changes after selection.
 * @param {Record<string, any>} state @param {string} target @param {string} deviceId
 */
export function targetUnavailable(state, target, deviceId) {
  if (target === 'local') return '';
  if (!state.signedIn || !state.proxyBaseUrl || isDeviceBlocked(state)) return 'machine.connectionLost';
  const space = state.spaces?.find((/** @type {any} */ item) => (item?.spaceId || item?.id) === state.activeSpaceId);
  if (!state.activeSpaceId) return 'machine.unavailable';
  if (space?.role === 'viewer') return 'machine.readonly';
  if (target === 'cloud-local-target') return deviceUnavailable(state, deviceId);
  return sandboxUnavailable(state);
}

/** @param {Record<string, any>} state */
function sandboxUnavailable(state) {
  const summary = state.billingSummary;
  const plan = summary?.subscription;
  if (state.serverInfo?.capabilities?.cloudSandbox === false) return 'machine.nodeNoSandbox';
  if (!plan?.enforcementEnabled) return '';
  if (!plan.allowCloudSandbox) return 'machine.noSandbox';
  if (plan.paidBillingEnabled === false || state.serverInfo?.capabilities?.paidBilling === false) {
    return plan.remainingComputeMinutes <= 0 ? 'machine.noQuota' : '';
  }
  if (summary.balanceCents < 0 || (summary.quotaLimitCents != null && summary.usedThisPeriodCents > summary.quotaLimitCents)) return 'machine.noQuota';
  if (summary.status === 'frozen') return 'account.walletStatusFrozen';
  if (summary.status === 'suspended') return 'account.walletStatusSuspended';
  if (plan.remainingComputeMinutes === 0 && summary.status === 'exhausted') return 'machine.noQuota';
  return '';
}

/** @param {unknown} raw @returns {number | null} */
function parseTimestampMs(raw) {
  if (typeof raw === 'number' && Number.isFinite(raw) && raw > 0) return Math.trunc(raw);
  if (typeof raw === 'string' && raw.trim()) {
    const parsed = Date.parse(raw.trim());
    if (Number.isFinite(parsed) && parsed > 0) return Math.trunc(parsed);
  }
  return null;
}

/**
 * Extract the best available last-seen / last-disconnected epoch timestamp (ms) from a device record.
 * @param {Record<string, any> | null | undefined} dev
 * @returns {number | null}
 */
export function readDeviceLastSeenMs(dev) {
  if (!dev || typeof dev !== 'object') return null;
  for (const candidate of [dev.lastDisconnectedAtMs, dev.lastSeenAtMs, dev.updatedAtMs, dev.lastSeenAt]) {
    const ms = parseTimestampMs(candidate);
    if (ms !== null) return ms;
  }
  return null;
}

/**
 * Format an offline timestamp into compact relative time copy without fabricating missing timestamps.
 * @param {number | null | undefined} timestampMs
 * @param {Function} t
 * @param {number} [nowMs]
 * @returns {string}
 */
export function formatRelativeOfflineTime(timestampMs, t, nowMs = Date.now()) {
  if (typeof timestampMs !== 'number' || !Number.isFinite(timestampMs) || timestampMs <= 0) return '';
  const diffMs = Math.max(0, nowMs - timestampMs);
  if (diffMs < 60_000) return t('machine.justNow');
  if (diffMs < 3_600_000) return t('machine.minutesAgo', { n: Math.floor(diffMs / 60_000) });
  if (diffMs < 86_400_000) return t('machine.hoursAgo', { n: Math.floor(diffMs / 3_600_000) });
  return t('machine.daysAgo', { n: Math.floor(diffMs / 86_400_000) });
}

/**
 * Partition routable cloud devices into online (`online_idle` before `busy`) and offline (most recent first).
 * @param {readonly Record<string, any>[]} devices
 * @returns {{ onlineDevices: Array<Record<string, any>>, offlineDevices: Array<Record<string, any>> }}
 */
export function partitionCloudDevices(devices) {
  const idle = [];
  const busy = [];
  const offline = [];
  for (const dev of Array.isArray(devices) ? devices : []) {
    if (!dev || typeof dev !== 'object') continue;
    const presence = decodeDevicePresence(dev);
    if (presence.revoked) continue;
    if (presence.online) {
      if (presence.busy) busy.push(dev);
      else idle.push(dev);
    } else {
      offline.push(dev);
    }
  }
  offline.sort((a, b) => (readDeviceLastSeenMs(b) ?? -1) - (readDeviceLastSeenMs(a) ?? -1));
  return { onlineDevices: [...idle, ...busy], offlineDevices: offline };
}
