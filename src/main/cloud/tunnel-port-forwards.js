'use strict';

const crypto = require('node:crypto');
const net = require('node:net');
const { isBlockedControlUrl } = require('../guest-network-policy');
const { assertTargetNotBlockedControlOrigin } = require('./control-origin-guard');
const { createCloudError, errorCodeOf, errorMessageOf, normalizeNonEmptyId } = require('./crypto-envelope');

const PORT_FORWARD_CLOSE_TIMEOUT_MS = 1000;

/** @param {net.Socket} sock */
function safeDestroySocket(sock) {
  try {
    if (!sock.destroyed) sock.destroy();
  } catch {
    // Ignore already-destroyed socket errors during teardown.
  }
}

/**
 * Stop accepting new connections, destroy all tracked sockets, and close the server
 * with a bounded `.unref()` timeout fallback so shutdown can never hang.
 * @param {{ server: net.Server, activeSockets: Set<net.Socket> }} entry
 * @returns {Promise<void>}
 */
async function closePortForwardEntry(entry) {
  await new Promise((resolve) => {
    let settled = false;
    const finish = () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(undefined);
    };
    const timer = setTimeout(finish, PORT_FORWARD_CLOSE_TIMEOUT_MS);
    if (typeof timer.unref === 'function') timer.unref();
    try {
      entry.server.close(() => finish());
    } catch {
      finish();
    }
    for (const sock of Array.from(entry.activeSockets)) {
      safeDestroySocket(sock);
    }
    entry.activeSockets.clear();
  });
}

/** @param {Record<string, any> | undefined} request */
function defaultNormalizeSpaceId(request) {
  return request && typeof request.spaceId === 'string' && request.spaceId.trim() ? request.spaceId.trim() : null;
}

/** @param {Record<string, any> | undefined} request */
function defaultNormalizePartitionKey(request) {
  return request && typeof request.partitionKey === 'string' && request.partitionKey.trim()
    ? request.partitionKey.trim()
    : null;
}

/** @param {{ spaceId: string | null, partitionKey?: string | null }} record @param {Record<string, any> | undefined} request */
function defaultMatchesPartition(record, request) {
  if (record.spaceId !== defaultNormalizeSpaceId(request)) return false;
  const reqPart = defaultNormalizePartitionKey(request);
  if (record.partitionKey || reqPart) {
    return record.partitionKey === reqPart;
  }
  return true;
}

/**
 * Manage loopback TCP port forwards with tracked socket teardown and post-listen error handling.
 * @param {{
 *   createServerImpl?: typeof net.createServer,
 *   writeRedactedAudit: (entry: Record<string, any>) => void,
 *   normalizeSpaceId?: (request: Record<string, any> | undefined) => string | null,
 *   normalizePartitionKey?: (request: Record<string, any> | undefined) => string | null,
 *   matchesPartition?: (record: { spaceId: string | null, partitionKey?: string | null }, request: Record<string, any> | undefined) => boolean,
 *   blockedControlOrigins?: string[] | (() => string[]),
 *   isBlockedTargetPort?: (targetPort: number) => boolean,
 *   lookupHost?: (host: string, opts?: any) => Promise<any>,
 *   leaseReaper?: ReturnType<typeof import('./remote-lease-reaper').createRemoteLeaseReaper>,
 * }} options
 */
function createPortForwardManager(options) {
  const createServerImpl = typeof options.createServerImpl === 'function' ? options.createServerImpl : net.createServer;
  const writeRedactedAudit = options.writeRedactedAudit;
  const normalizeSpaceId = typeof options.normalizeSpaceId === 'function' ? options.normalizeSpaceId : defaultNormalizeSpaceId;
  const normalizePartitionKey = typeof options.normalizePartitionKey === 'function' ? options.normalizePartitionKey : defaultNormalizePartitionKey;
  const matchesPartition = typeof options.matchesPartition === 'function' ? options.matchesPartition : defaultMatchesPartition;
  const leaseReaper = options.leaseReaper || null;

  /** @type {Map<string, { forwardId: string, spaceId: string | null, partitionKey: string | null, listenHost: '127.0.0.1', listenPort: number, targetHost: string, targetPort: number, leaseId: string | null, server: net.Server, activeSockets: Set<net.Socket> }>} */
  const portForwards = new Map();

  /** @param {Record<string, any>} [request] */
  function list(request) {
    return {
      forwards: Array.from(portForwards.values())
        .filter((entry) => matchesPartition(entry, request))
        .map(({ forwardId, listenHost, listenPort, targetHost, targetPort, leaseId }) => ({
          forwardId,
          listenHost,
          listenPort,
          targetHost,
          targetPort,
          ...(leaseId ? { leaseId } : {}),
        })),
    };
  }

  /** @param {string} targetHost @param {number} targetPort */
  async function verifyForwardTargetAllowed(targetHost, targetPort) {
    const extraBlocked = typeof options.blockedControlOrigins === 'function' ? options.blockedControlOrigins() : options.blockedControlOrigins;
    const blockedOrigins = Array.isArray(extraBlocked) ? extraBlocked : [];
    let safety;
    try {
      safety = await assertTargetNotBlockedControlOrigin({
        targetHost,
        targetPort,
        blockedOrigins,
        lookupImpl: options.lookupHost,
      });
    } catch (error) {
      throw createCloudError('VALIDATION_ERROR', errorMessageOf(error), { reasonCode: 'SSRF_CONTROL_ORIGIN_BLOCKED' });
    }
    const checkHost = safety.resolvedAddresses[0] || targetHost;
    const bracketHost = checkHost.includes(':') ? `[${checkHost}]` : checkHost;
    let blockedByControl = false;
    try {
      blockedByControl = isBlockedControlUrl(new URL(`http://${bracketHost}:${targetPort}`), { blockedOrigins });
    } catch {
      blockedByControl = true;
    }
    if (blockedByControl || (typeof options.isBlockedTargetPort === 'function' && options.isBlockedTargetPort(targetPort))) {
      throw createCloudError('VALIDATION_ERROR', `Port forwarding to desktop control-plane port is forbidden: ${targetHost}:${targetPort}`, { reasonCode: 'SSRF_CONTROL_ORIGIN_BLOCKED' });
    }
    return safety.resolvedAddresses[0] || targetHost;
  }

  /** @param {Record<string, any>} params @param {Record<string, any>} [request] */
  async function start(params, request) {
    const targetHost = typeof params.targetHost === 'string' && params.targetHost.trim()
      ? params.targetHost.trim()
      : '127.0.0.1';
    const targetPort = Number(params.targetPort);
    if (!Number.isInteger(targetPort) || targetPort < 1 || targetPort > 65535) {
      throw createCloudError('VALIDATION_ERROR', 'targetPort must be an integer between 1 and 65535');
    }
    const connectHost = await verifyForwardTargetAllowed(targetHost, targetPort);
    /** @type {Set<net.Socket>} */
    const activeSockets = new Set();
    const server = createServerImpl((clientSocket) => {
      const upstream = net.connect({ host: connectHost, port: targetPort });
      activeSockets.add(clientSocket);
      activeSockets.add(upstream);
      clientSocket.pipe(upstream);
      upstream.pipe(clientSocket);
      let tornDown = false;
      const tearDown = () => {
        if (tornDown) return;
        tornDown = true;
        activeSockets.delete(clientSocket);
        activeSockets.delete(upstream);
        safeDestroySocket(clientSocket);
        safeDestroySocket(upstream);
      };
      clientSocket.on('error', tearDown);
      upstream.on('error', tearDown);
      clientSocket.once('close', tearDown);
      upstream.once('close', tearDown);
    });
    await new Promise((resolve, reject) => {
      const onStartupError = (/** @type {Error} */ err) => {
        server.off('listening', onListening);
        reject(err);
      };
      const onListening = () => {
        server.off('error', onStartupError);
        resolve(undefined);
      };
      server.once('error', onStartupError);
      server.once('listening', onListening);
      server.listen(0, '127.0.0.1');
    });
    const addr = server.address();
    if (!addr || typeof addr === 'string') {
      await closePortForwardEntry({ server, activeSockets });
      throw createCloudError('PORT_FORWARD_FAILED', 'Failed to bind loopback forward socket');
    }
    const forwardId = `fwd_${crypto.randomUUID().slice(0, 12)}`;
    const entry = {
      forwardId,
      spaceId: normalizeSpaceId(request),
      partitionKey: normalizePartitionKey(request),
      listenHost: /** @type {'127.0.0.1'} */ ('127.0.0.1'),
      listenPort: addr.port,
      targetHost,
      targetPort,
      leaseId: /** @type {string | null} */ (null),
      server,
      activeSockets,
    };
    portForwards.set(forwardId, entry);
    let leaseSnapshot = null;
    if (leaseReaper && Number.isFinite(params.leaseTtlMs) && Number(params.leaseTtlMs) > 0) {
      leaseSnapshot = leaseReaper.registerLease({
        kind: 'port-forward',
        resourceId: forwardId,
        ttlMs: Number(params.leaseTtlMs),
        onExpire: async () => {
          if (portForwards.get(forwardId) === entry) {
            portForwards.delete(forwardId);
          }
          await closePortForwardEntry(entry);
        },
      });
      entry.leaseId = leaseSnapshot.leaseId;
    }
    server.on('error', (error) => {
      writeRedactedAudit({
        event: 'tunnel.port_forward.error',
        forwardId,
        spaceId: entry.spaceId,
        partitionKey: entry.partitionKey,
        listenPort: addr.port,
        targetPort,
        code: errorCodeOf(error),
        message: errorMessageOf(error),
      });
      if (portForwards.get(forwardId) === entry) {
        portForwards.delete(forwardId);
      }
      if (leaseReaper && entry.leaseId) {
        void leaseReaper.release(entry.leaseId).catch(() => undefined);
      }
      void closePortForwardEntry(entry);
    });
    return {
      forwardId,
      listenHost: '127.0.0.1',
      listenPort: addr.port,
      targetHost,
      targetPort,
      ...(leaseSnapshot ? { leaseId: leaseSnapshot.leaseId, leaseExpiresAtMs: leaseSnapshot.expiresAtMs } : {}),
    };
  }

  /** @param {Record<string, any>} params @param {Record<string, any>} [request] */
  async function close(params, request) {
    const forwardId = normalizeNonEmptyId(params.forwardId, 'forwardId', 128);
    const entry = portForwards.get(forwardId);
    if (!entry) throw createCloudError('PORT_FORWARD_NOT_FOUND', `Unknown forwardId: ${forwardId}`);
    if (!matchesPartition(entry, request)) {
      throw createCloudError('PORT_FORWARD_FORBIDDEN', `Port forward ${forwardId} is not accessible from this space`);
    }
    portForwards.delete(forwardId);
    if (leaseReaper && entry.leaseId) {
      await leaseReaper.release(entry.leaseId);
    }
    await closePortForwardEntry(entry);
    return { ok: true, forwardId };
  }

  async function dispose() {
    const forwardsToClose = Array.from(portForwards.values());
    portForwards.clear();
    await Promise.all(forwardsToClose.map(async (entry) => {
      if (leaseReaper && entry.leaseId) {
        await leaseReaper.release(entry.leaseId).catch(() => undefined);
      }
      await closePortForwardEntry(entry);
    }));
  }

  return {
    list,
    start,
    close,
    dispose,
  };
}

module.exports = {
  createPortForwardManager,
};
