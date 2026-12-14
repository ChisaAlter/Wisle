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
  if (summary.balanceCents < 0 || (summary.quotaLimitCents != null && summary.usedThisPeriodCents > summary.quotaLimitCents)) return 'machine.noQuota';
  if (summary.status === 'frozen') return 'account.walletStatusFrozen';
  if (summary.status === 'suspended') return 'account.walletStatusSuspended';
  if (plan.remainingComputeMinutes === 0 && summary.status === 'exhausted') return 'machine.noQuota';
  return '';
}
