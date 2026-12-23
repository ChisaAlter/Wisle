/**
 * Self-healing session catalog refresh helpers for `multiplexer-boot.js`:
 * tracks online remote peers and schedules non-blocking coalesced session refreshes
 * on late cloud attach or newly online peers.
 */

import { isDeviceOnline } from '../../../src/shared/cloud-multiplexer/device-status.js';

/** @param {any} dev @param {string} selfDeviceId @param {string} selfMachineId */
function extractOnlinePeerKey(dev, selfDeviceId, selfMachineId) {
  if (!dev || typeof dev !== 'object' || dev.isCurrent || dev.current) return '';
  const devId = String(dev.deviceId || dev.id || '').trim();
  const machineId = String(dev.machineId || '').trim();
  if ((selfDeviceId && devId === selfDeviceId) || (selfMachineId && machineId === selfMachineId)) {
    return '';
  }
  return isDeviceOnline(dev) ? (machineId || devId) : '';
}

/**
 * Collect canonical identifiers of currently online non-self peer devices from cloud state.
 * @param {Record<string, any> | null | undefined} state
 * @returns {Set<string>}
 */
export function collectOnlinePeerKeys(state) {
  const keys = new Set();
  if (!state || typeof state !== 'object') return keys;
  const selfDeviceId = String(state.deviceState?.deviceId || '').trim();
  const selfMachineId = String(state.machineId || state.cloudShare?.machineId || state.deviceState?.machineId || '').trim();
  const list = [
    ...(Array.isArray(state.serverDevices) ? state.serverDevices : []),
    ...(Array.isArray(state.devices) ? state.devices : []),
  ];
  for (const dev of list) {
    const key = extractOnlinePeerKey(dev, selfDeviceId, selfMachineId);
    if (key) keys.add(key);
  }
  return keys;
}

/** @param {Set<string>} prevKeys @param {Set<string>} nextKeys */
export function hasNewlyOnlinePeer(prevKeys, nextKeys) {
  for (const key of nextKeys) {
    if (!prevKeys.has(key)) return true;
  }
  return false;
}

/**
 * Create a coalesced, non-blocking session refresh scheduler bound to multiplexer lifecycle.
 * @param {{
 *   refreshSessions?: () => void | Promise<void>,
 *   isDisposed: () => boolean,
 *   hasActiveCloud: () => boolean,
 * }} deps
 */
export function createPeerRefreshTracker({ refreshSessions, isDisposed, hasActiveCloud }) {
  let knownOnlinePeerKeys = new Set();
  let deferredScheduled = false;
  let refreshEpoch = 0;

  const cancel = () => {
    refreshEpoch += 1;
    deferredScheduled = false;
  };

  const reset = () => {
    knownOnlinePeerKeys = new Set();
    cancel();
  };

  const runNow = () => {
    cancel();
    if (isDisposed() || typeof refreshSessions !== 'function') return;
    try {
      void Promise.resolve(refreshSessions()).catch(() => {
        /* Keep boot loop resilient if session refresh fails transiently. */
      });
    } catch {
      /* Keep boot loop resilient if session refresh throws synchronously. */
    }
  };

  const schedule = () => {
    if (isDisposed() || deferredScheduled || typeof refreshSessions !== 'function') return;
    deferredScheduled = true;
    const scheduledEpoch = ++refreshEpoch;
    void Promise.resolve().then(() => {
      if (isDisposed() || scheduledEpoch !== refreshEpoch) return;
      deferredScheduled = false;
      if (!hasActiveCloud()) return;
      runNow();
    });
  };

  /** @param {Record<string, any> | null | undefined} state */
  const snapshotPeers = (state) => {
    knownOnlinePeerKeys = collectOnlinePeerKeys(state);
  };

  /** @param {Record<string, any> | null | undefined} state */
  const observePeers = (state) => {
    const nextPeers = collectOnlinePeerKeys(state);
    const appeared = hasNewlyOnlinePeer(knownOnlinePeerKeys, nextPeers);
    knownOnlinePeerKeys = nextPeers;
    if (appeared && hasActiveCloud()) {
      schedule();
    }
  };

  return { cancel, reset, runNow, schedule, snapshotPeers, observePeers };
}
