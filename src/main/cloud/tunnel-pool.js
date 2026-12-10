'use strict';

/**
 * Partitioned multi-tunnel connection pool keyed by `(serverOrigin, subject, spaceId, deviceId)`.
 *
 * Isolates concurrent outbound tunnels across multiple Spaces/accounts without
 * cross-partition socket replacement, state bleed, or late-response leakage,
 * and enforces a bounded partition cap to prevent unbounded socket growth.
 */

const { createCloudError, normalizeServerOrigin } = require('./crypto-envelope');

const DEFAULT_MAX_PARTITIONS = 32;

/**
 * Compute a deterministic partition key for `(serverOrigin, subject, spaceId, deviceId)`.
 * @param {{ serverOrigin: string, subject?: string, userId?: string, spaceId: string, deviceId: string }} target
 * @returns {string}
 */
function computeTargetPartitionKey(target) {
  const cleanOrigin = normalizeServerOrigin(target?.serverOrigin);
  const cleanSubject = String(target?.subject || target?.userId || 'device-subject').trim() || 'device-subject';
  const cleanSpaceId = String(target?.spaceId || '').trim();
  const cleanDeviceId = String(target?.deviceId || '').trim();
  if (!cleanSpaceId || !cleanDeviceId) {
    throw createCloudError('VALIDATION_ERROR', 'Tunnel partition key requires non-empty spaceId and deviceId');
  }
  return `${cleanOrigin}|${cleanSubject}|${cleanSpaceId}|${cleanDeviceId}`;
}

/**
 * @param {{ serverOrigin: string, subject: string, spaceId: string, deviceId: string }} meta
 * @param {{ serverOrigin?: string, subject?: string, spaceId?: string, deviceId?: string } | undefined} filter
 * @param {string | null} cleanOrigin
 */
function matchesPartitionFilter(meta, filter, cleanOrigin) {
  if (cleanOrigin && meta.serverOrigin !== cleanOrigin) return false;
  if (filter?.subject && meta.subject !== filter.subject) return false;
  if (filter?.spaceId && meta.spaceId !== filter.spaceId) return false;
  if (filter?.deviceId && meta.deviceId !== filter.deviceId) return false;
  return true;
}

/**
 * Build a multi-partition tunnel pool using the supplied `createTunnelClient` factory.
 * @param {{ createTunnelClient: Function }} factoryDeps
 * @param {Record<string, any>} options
 */
function buildTunnelPool(factoryDeps, options) {
  if (!options || !options.dispatcher || !options.deviceStore || !options.deviceTrust) {
    throw createCloudError('VALIDATION_ERROR', 'createTunnelPool requires dispatcher, deviceStore, and deviceTrust');
  }
  const { createTunnelClient } = factoryDeps;
  const maxPartitions = Number.isInteger(options.maxPartitions) && Number(options.maxPartitions) > 0
    ? Number(options.maxPartitions)
    : DEFAULT_MAX_PARTITIONS;
  /** @type {Map<string, { partitionKey: string, meta: { serverOrigin: string, subject: string, spaceId: string, deviceId: string }, client: any }>} */
  const partitions = new Map();
  const onPoolStateChanged = typeof options.onStateChanged === 'function' ? options.onStateChanged : () => {};

  function getState() {
    const entries = Array.from(partitions.values()).map((entry) => ({
      partitionKey: entry.partitionKey,
      ...entry.meta,
      ...entry.client.getState(),
    }));
    const connectedEntries = entries.filter((e) => e.connected);
    const connectingEntries = entries.filter((e) => e.connecting);
    const disconnectTimes = entries
      .map((e) => e.lastDisconnectedAtMs)
      .filter((t) => typeof t === 'number' && Number.isFinite(t));
    return {
      connected: connectedEntries.length > 0,
      connecting: connectingEntries.length > 0,
      connectedSpaces: connectedEntries.map((e) => e.spaceId),
      partitionCount: entries.length,
      partitions: entries,
      lastDisconnectedAtMs: disconnectTimes.length > 0 ? Math.max(...disconnectTimes) : null,
      activeTasks: typeof options.dispatcher.activeShellWork === 'function' ? options.dispatcher.activeShellWork() : 0,
    };
  }

  function emitPoolState() {
    onPoolStateChanged(getState());
  }

  /** @param {Record<string, any>} target */
  async function connectPartition(target) {
    const cleanOrigin = normalizeServerOrigin(target.serverOrigin);
    const subject = String(target.subject || target.userId || 'device-subject').trim() || 'device-subject';
    const partitionKey = computeTargetPartitionKey({
      serverOrigin: cleanOrigin,
      subject,
      spaceId: target.spaceId,
      deviceId: target.deviceId,
    });

    let entry = partitions.get(partitionKey);
    if (!entry) {
      if (partitions.size >= maxPartitions) {
        throw createCloudError(
          'TUNNEL_POOL_CAPACITY_EXCEEDED',
          `Tunnel pool reached maximum partition limit (${maxPartitions})`,
        );
      }
      const client = createTunnelClient({
        ...options,
        onStateChanged: () => emitPoolState(),
      });
      entry = {
        partitionKey,
        meta: { serverOrigin: cleanOrigin, subject, spaceId: target.spaceId, deviceId: target.deviceId },
        client,
      };
      partitions.set(partitionKey, entry);
    }

    await entry.client.connect({
      serverOrigin: cleanOrigin,
      subject,
      spaceId: target.spaceId,
      deviceId: target.deviceId,
      deviceSecret: target.deviceSecret,
      clientVersion: target.clientVersion,
    });
    return { partitionKey, state: entry.client.getState() };
  }

  /** @param {string} partitionKey @param {{ keepDispatcher?: boolean }} [stopOpts] */
  async function disconnectPartition(partitionKey, stopOpts = { keepDispatcher: true }) {
    const entry = partitions.get(partitionKey);
    if (!entry) return false;
    partitions.delete(partitionKey);
    await entry.client.stop({ keepDispatcher: stopOpts.keepDispatcher !== false });
    emitPoolState();
    return true;
  }

  /** @param {{ serverOrigin?: string, subject?: string, spaceId?: string, deviceId?: string }} filter @param {{ keepDispatcher?: boolean }} [stopOpts] */
  async function disconnectMatching(filter, stopOpts = { keepDispatcher: true }) {
    const cleanOrigin = typeof filter?.serverOrigin === 'string' && filter.serverOrigin.trim()
      ? normalizeServerOrigin(filter.serverOrigin)
      : null;
    const toRemove = Array.from(partitions.values()).filter((entry) => matchesPartitionFilter(entry.meta, filter, cleanOrigin));
    for (const entry of toRemove) {
      partitions.delete(entry.partitionKey);
      await entry.client.stop({ keepDispatcher: true });
    }
    if (stopOpts.keepDispatcher === false && partitions.size === 0 && typeof options.dispatcher.dispose === 'function') {
      await options.dispatcher.dispose();
    }
    emitPoolState();
    return toRemove.length;
  }

  /** @param {{ keepDispatcher?: boolean }} [stopOpts] */
  async function stop(stopOpts = {}) {
    const current = Array.from(partitions.values());
    partitions.clear();
    await Promise.all(current.map((entry) => entry.client.stop({ keepDispatcher: true })));
    if (!stopOpts.keepDispatcher && typeof options.dispatcher.dispose === 'function') {
      await options.dispatcher.dispose();
    }
    emitPoolState();
  }

  function getDisconnectedSnapshot(spaceId = null) {
    return {
      connected: false,
      connecting: false,
      terminalState: null,
      lastError: null,
      tunnelConnected: false,
      tunnelState: /** @type {const} */ ('disconnected'),
      tunnelError: '',
      tunnelReconnectAttempt: 0,
      lastInboundAtMs: 0,
      lastDisconnectedAtMs: null,
      inFlightRpcs: 0,
      partitionKey: null,
      spaceId,
      deviceId: null,
      activeTasks: typeof options.dispatcher.activeShellWork === 'function' ? options.dispatcher.activeShellWork() : 0,
    };
  }

  /** @param {{ serverOrigin?: string, subject?: string, spaceId?: string, deviceId?: string }} [filter] */
  function findMatchingEntries(filter) {
    const cleanOrigin = typeof filter?.serverOrigin === 'string' && filter.serverOrigin.trim()
      ? normalizeServerOrigin(filter.serverOrigin)
      : null;
    return Array.from(partitions.values()).filter((entry) => matchesPartitionFilter(entry.meta, filter, cleanOrigin));
  }

  /** @param {{ serverOrigin?: string, subject?: string, spaceId?: string, deviceId?: string }} [filter] */
  function getActivePartitionState(filter) {
    if (!filter?.spaceId) {
      return getDisconnectedSnapshot(null);
    }
    const matched = findMatchingEntries(filter);
    if (matched.length === 0) {
      return getDisconnectedSnapshot(filter.spaceId);
    }
    const snapshots = matched.map((entry) => entry.client.getState());
    const preferred = snapshots.find((s) => s.connected)
      || snapshots.find((s) => s.tunnelState === 'reconnecting' || s.connecting)
      || snapshots[snapshots.length - 1];
    return preferred;
  }

  /** @param {{ serverOrigin?: string, subject?: string, spaceId?: string, deviceId?: string }} [filter] */
  function forceReconnect(filter) {
    const targets = filter ? findMatchingEntries(filter) : Array.from(partitions.values());
    let reconnectedAny = false;
    for (const entry of targets) {
      if (typeof entry.client.forceReconnect === 'function' && entry.client.forceReconnect()) {
        reconnectedAny = true;
      }
    }
    return reconnectedAny;
  }

  function notifyTrustStateChanged() {
    for (const entry of partitions.values()) {
      entry.client.notifyTrustStateChanged();
    }
  }

  return {
    connectPartition,
    disconnectPartition,
    disconnectMatching,
    forceReconnect,
    stop,
    notifyTrustStateChanged,
    getActivePartitionState,
    getPartitionState: (/** @type {string} */ key) => partitions.get(key)?.client.getState() || null,
    listPartitions: () => Array.from(partitions.keys()),
    getState,
  };
}

module.exports = {
  buildTunnelPool,
  computeTargetPartitionKey,
};
