'use strict';

/**
 * Partitioned multi-tunnel connection pool keyed by `(serverOrigin, subject, spaceId, deviceId)`.
 *
 * Isolates concurrent outbound tunnels across multiple Spaces/accounts without
 * cross-partition socket replacement, state bleed, or late-response leakage,
 * and enforces a bounded partition cap to prevent unbounded socket growth.
 */

const { constantTimeEqual } = require('../../shared/secret');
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
  return [cleanOrigin, cleanSubject, cleanSpaceId, cleanDeviceId].map(encodeURIComponent).join('|');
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
  const nowFn = typeof options.now === 'function' ? options.now : () => Date.now();
  /** @type {Map<string, { partitionKey: string, meta: { serverOrigin: string, subject: string, spaceId: string, deviceId: string }, deviceSecret: string, clientVersion: string, client: any, opSeq: number, lastActivityAtMs: number }>} */
  const partitions = new Map();
  /** @type {Map<string, Promise<any>>} */
  const partitionQueues = new Map();
  let poolEpoch = 0;
  let nextOpSeq = 0;
  /** @type {string | null} */
  let accountRemoteDeviceId = null;
  /** @type {{ spaceId: string, config: { enabled: boolean, machineId?: string | null, shareCapabilities?: string[] } } | null} */
  let cloudShareBinding = null;
  /** @type {Set<(frame: Record<string, any>, meta: Record<string, any>) => void>} */
  const frameListeners = new Set();
  /** @type {Set<(meta: Record<string, any>) => void>} */
  const disconnectListeners = new Set();
  const onPoolStateChanged = typeof options.onStateChanged === 'function' ? options.onStateChanged : () => {};

  /** @template T @param {string} partitionKey @param {() => Promise<T>} fn @returns {Promise<T>} */
  function enqueuePartitionOp(partitionKey, fn) {
    const prev = partitionQueues.get(partitionKey) || Promise.resolve();
    const run = prev.catch(() => undefined).then(fn);
    const tail = run.catch(() => undefined).finally(() => {
      if (partitionQueues.get(partitionKey) === tail) {
        partitionQueues.delete(partitionKey);
      }
    });
    partitionQueues.set(partitionKey, tail);
    return run;
  }

  /** @param {Record<string, any>} state */
  function isDeadPartitionState(state) {
    if (!state) return true;
    if (state.terminalState !== null && state.terminalState !== undefined) return true;
    return !state.connected && !state.connecting && state.stoppedManually === true;
  }

  /** Evict dead (terminal or manually stopped) slots oldest-activity-first before rejecting capacity. */
  async function evictDeadPartitions() {
    const deadEntries = Array.from(partitions.values())
      .filter((entry) => isDeadPartitionState(entry.client.getState()))
      .sort((a, b) => a.lastActivityAtMs - b.lastActivityAtMs);
    for (const dead of deadEntries) {
      if (partitions.get(dead.partitionKey) !== dead) continue;
      dead.opSeq = ++nextOpSeq;
      partitions.delete(dead.partitionKey);
      await dead.client.stop({ keepDispatcher: true }).catch(() => undefined);
    }
  }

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
    const inFlightRpcs = entries.reduce((sum, e) => sum + (Number(e.inFlightRpcs) || 0), 0);
    return {
      connected: connectedEntries.length > 0,
      connecting: connectingEntries.length > 0,
      connectedSpaces: connectedEntries.map((e) => e.spaceId),
      partitionCount: entries.length,
      partitions: entries,
      inFlightRpcs,
      lastDisconnectedAtMs: disconnectTimes.length > 0 ? Math.max(...disconnectTimes) : null,
      activeTasks: typeof options.dispatcher.activeShellWork === 'function' ? options.dispatcher.activeShellWork() : 0,
    };
  }

  function emitPoolState() {
    onPoolStateChanged(getState());
  }

  /** @param {string} cleanOrigin @param {string} subject @param {string} spaceId @param {string} deviceId */
  async function disconnectReplacedSpaceDevices(cleanOrigin, subject, spaceId, deviceId) {
    const staleEntries = Array.from(partitions.values()).filter((e) => (
      e.meta.serverOrigin === cleanOrigin
      && e.meta.subject === subject
      && e.meta.spaceId === spaceId
      && e.meta.deviceId !== deviceId
    ));
    for (const stale of staleEntries) {
      await disconnectPartition(stale.partitionKey, { keepDispatcher: true });
    }
  }

  /** @param {{ deviceSecret: string, clientVersion: string, client: any }} entry @param {string} deviceSecret @param {string} clientVersion */
  function isExistingPartitionHealthy(entry, deviceSecret, clientVersion) {
    if (!constantTimeEqual(entry.deviceSecret || '', deviceSecret || '') || entry.clientVersion !== clientVersion) return false;
    if (typeof entry.client.isHealthy === 'function') return Boolean(entry.client.isHealthy());
    const st = entry.client.getState();
    return Boolean(!st.stoppedManually && !st.terminalState && st.connected);
  }

  /** @param {Record<string, any>} target */
  async function connectPartition(target) {
    const cleanOrigin = normalizeServerOrigin(target.serverOrigin);
    const subject = String(target.subject || target.userId || 'device-subject').trim() || 'device-subject';
    const clientVersion = target.clientVersion || '0.0.0';
    const partitionKey = computeTargetPartitionKey({
      serverOrigin: cleanOrigin,
      subject,
      spaceId: target.spaceId,
      deviceId: target.deviceId,
    });
    const startEpoch = poolEpoch;

    return await enqueuePartitionOp(partitionKey, async () => {
      if (startEpoch !== poolEpoch) {
        return { partitionKey, state: getDisconnectedSnapshot(target.spaceId) };
      }
      await disconnectReplacedSpaceDevices(cleanOrigin, subject, target.spaceId, target.deviceId);
      if (startEpoch !== poolEpoch) {
        return { partitionKey, state: getDisconnectedSnapshot(target.spaceId) };
      }

      let entry = partitions.get(partitionKey);
      if (entry && isExistingPartitionHealthy(entry, target.deviceSecret, clientVersion)) {
        entry.lastActivityAtMs = nowFn();
        return { partitionKey, state: entry.client.getState() };
      }
      let isNew = false;
      const entrySeq = ++nextOpSeq;
      if (!entry) {
        if (partitions.size >= maxPartitions) {
          await evictDeadPartitions();
        }
        if (startEpoch !== poolEpoch) {
          return { partitionKey, state: getDisconnectedSnapshot(target.spaceId) };
        }
        if (partitions.size >= maxPartitions) {
          throw createCloudError(
            'TUNNEL_POOL_CAPACITY_EXCEEDED',
            `Tunnel pool reached maximum partition limit (${maxPartitions})`,
          );
        }
        /** @type {{ partitionKey: string, meta: { serverOrigin: string, subject: string, spaceId: string, deviceId: string }, deviceSecret: string, clientVersion: string, client: any, opSeq: number, lastActivityAtMs: number }} */
        const created = {
          partitionKey,
          meta: { serverOrigin: cleanOrigin, subject, spaceId: target.spaceId, deviceId: target.deviceId },
          deviceSecret: target.deviceSecret,
          clientVersion,
          client: null,
          opSeq: entrySeq,
          lastActivityAtMs: nowFn(),
        };
        created.client = createTunnelClient({
          ...options,
          onTunnelFrame: (/** @type {Record<string, any>} */ frame, /** @type {Record<string, any>} */ meta) => {
            if (typeof options.onTunnelFrame === 'function') options.onTunnelFrame(frame, meta);
            for (const fn of [...frameListeners]) {
              try { fn(frame, meta); } catch { /* isolate frame listener */ }
            }
          },
          onDisconnected: (/** @type {Record<string, any>} */ meta) => {
            if (typeof options.onDisconnected === 'function') options.onDisconnected(meta);
            for (const fn of [...disconnectListeners]) {
              try { fn(meta); } catch { /* isolate disconnect listener */ }
            }
          },
          onStateChanged: () => {
            created.lastActivityAtMs = nowFn();
            emitPoolState();
          },
        });
        if (accountRemoteDeviceId && created.meta.deviceId === accountRemoteDeviceId) {
          created.client.publishAccountRemote(true);
        }
        if (cloudShareBinding && created.meta.spaceId === cloudShareBinding.spaceId) {
          created.client.publishCloudShare(cloudShareBinding.config);
        }
        entry = created;
        isNew = true;
        partitions.set(partitionKey, entry);
      } else {
        entry.deviceSecret = target.deviceSecret;
        entry.clientVersion = clientVersion;
        entry.opSeq = entrySeq;
        entry.lastActivityAtMs = nowFn();
      }

      try {
        await entry.client.connect({
          serverOrigin: cleanOrigin,
          subject,
          spaceId: target.spaceId,
          deviceId: target.deviceId,
          deviceSecret: target.deviceSecret,
          clientVersion,
        });
      } catch (err) {
        if (isNew) {
          if (partitions.get(partitionKey) === entry) partitions.delete(partitionKey);
          await entry.client.stop({ keepDispatcher: true }).catch(() => undefined);
          emitPoolState();
        }
        throw err;
      }

      if (poolEpoch !== startEpoch || partitions.get(partitionKey) !== entry || entry.opSeq !== entrySeq) {
        await entry.client.stop({ keepDispatcher: true }).catch(() => undefined);
        return { partitionKey, state: entry.client.getState() };
      }
      entry.lastActivityAtMs = nowFn();
      return { partitionKey, state: entry.client.getState() };
    });
  }

  /** @param {string} partitionKey @param {{ keepDispatcher?: boolean }} [stopOpts] */
  async function disconnectPartition(partitionKey, stopOpts = { keepDispatcher: true }) {
    const entry = partitions.get(partitionKey);
    if (!entry) return false;
    entry.opSeq = ++nextOpSeq;
    partitions.delete(partitionKey);
    await entry.client.stop({ keepDispatcher: true });
    if (stopOpts.keepDispatcher === false && partitions.size === 0 && typeof options.dispatcher.dispose === 'function') {
      await options.dispatcher.dispose();
    }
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
      entry.opSeq = ++nextOpSeq;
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
    poolEpoch += 1;
    const current = Array.from(partitions.values());
    partitions.clear();
    for (const entry of current) {
      entry.opSeq = ++nextOpSeq;
    }
    await Promise.all(current.map((entry) => entry.client.stop({ keepDispatcher: true })));
    if (!stopOpts.keepDispatcher && typeof options.dispatcher.dispose === 'function') {
      await options.dispatcher.dispose();
    }
    emitPoolState();
  }

  /** @param {string | null} [spaceId] */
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

  /** @param {{ serverOrigin?: string, subject?: string, spaceId?: string, deviceId?: string } | undefined} filter @param {Record<string, any>} payload */
  function sendFrame(filter, payload) {
    const targets = filter ? findMatchingEntries(filter) : Array.from(partitions.values());
    let sent = false;
    for (const entry of targets) {
      if (typeof entry.client.sendFrame === 'function' && entry.client.sendFrame(payload)) sent = true;
    }
    return sent;
  }

  /** @param {{ serverOrigin?: string, subject?: string, spaceId?: string, deviceId?: string } | undefined} filter @param {Record<string, any>} payload @param {number} [timeoutMs] */
  async function sendFrameWithFlush(filter, payload, timeoutMs) {
    const targets = filter ? findMatchingEntries(filter) : Array.from(partitions.values());
    if (targets.length === 0) return false;
    const results = await Promise.all(targets.map((entry) => (
      typeof entry.client.sendFrameWithFlush === 'function'
        ? entry.client.sendFrameWithFlush(payload, timeoutMs)
        : Promise.resolve(false)
    )));
    return results.some(Boolean);
  }

  /** @param {string | null} spaceId @param {{ enabled: boolean, machineId?: string | null, shareCapabilities?: string[] } | null} config */
  function publishCloudShare(spaceId, config) {
    cloudShareBinding = spaceId && config ? { spaceId, config } : null;
    let sent = false;
    for (const { client, meta } of partitions.values()) {
      if (typeof client.publishCloudShare !== 'function') continue;
      if (cloudShareBinding && meta.spaceId === cloudShareBinding.spaceId) {
        if (client.publishCloudShare(cloudShareBinding.config)) sent = true;
      } else {
        client.publishCloudShare(null);
      }
    }
    return sent;
  }

  /** @param {{ serverOrigin?: string, subject?: string, spaceId?: string, deviceId?: string } | undefined} filter @param {string} [reason] @param {{ machineId?: string | null }} [meta] @param {number} [timeoutMs] */
  async function sendGoingOffline(filter, reason = 'sleep', meta = {}, timeoutMs) {
    const targets = filter ? findMatchingEntries(filter) : Array.from(partitions.values());
    if (targets.length === 0) return false;
    const results = await Promise.all(targets.map((entry) => (
      typeof entry.client.sendGoingOffline === 'function'
        ? entry.client.sendGoingOffline(reason, meta, timeoutMs)
        : Promise.resolve(false)
    )));
    return results.some(Boolean);
  }

  /** @param {{ serverOrigin?: string, subject?: string, spaceId?: string, deviceId?: string } | undefined} filter */
  function getBufferedAmount(filter) {
    const targets = filter ? findMatchingEntries(filter) : Array.from(partitions.values());
    return targets.reduce((max, entry) => Math.max(max, typeof entry.client.getBufferedAmount === 'function' ? entry.client.getBufferedAmount() : 0), 0);
  }

  return {
    connectPartition,
    publishAccountRemote: (/** @type {string | null} */ deviceId) => {
      accountRemoteDeviceId = deviceId || null;
      for (const { client, meta } of partitions.values()) {
        client.publishAccountRemote(Boolean(accountRemoteDeviceId) && meta.deviceId === accountRemoteDeviceId);
      }
    },
    publishCloudShare,
    sendFrame,
    sendFrameWithFlush,
    sendGoingOffline,
    getBufferedAmount,
    subscribeFrames: (/** @type {(frame: Record<string, any>, meta: Record<string, any>) => void} */ fn) => {
      if (typeof fn !== 'function') return () => {};
      frameListeners.add(fn);
      return () => { frameListeners.delete(fn); };
    },
    subscribeDisconnect: (/** @type {(meta: Record<string, any>) => void} */ fn) => {
      if (typeof fn !== 'function') return () => {};
      disconnectListeners.add(fn);
      return () => { disconnectListeners.delete(fn); };
    },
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
