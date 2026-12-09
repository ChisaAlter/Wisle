'use strict';

const crypto = require('node:crypto');
const net = require('node:net');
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

/**
 * Manage loopback TCP port forwards with tracked socket teardown and post-listen error handling.
 * @param {{
 *   createServerImpl?: typeof net.createServer,
 *   writeRedactedAudit: (entry: Record<string, any>) => void,
 * }} options
 */
function createPortForwardManager(options) {
  const createServerImpl = typeof options.createServerImpl === 'function' ? options.createServerImpl : net.createServer;
  const writeRedactedAudit = options.writeRedactedAudit;

  /** @type {Map<string, { forwardId: string, listenHost: '127.0.0.1', listenPort: number, targetPort: number, server: net.Server, activeSockets: Set<net.Socket> }>} */
  const portForwards = new Map();

  function list() {
    return {
      forwards: Array.from(portForwards.values()).map(({ forwardId, listenHost, listenPort, targetPort }) => ({
        forwardId,
        listenHost,
        listenPort,
        targetPort,
      })),
    };
  }

  /** @param {Record<string, any>} params */
  async function start(params) {
    const targetPort = Number(params.targetPort);
    if (!Number.isInteger(targetPort) || targetPort < 1 || targetPort > 65535) {
      throw createCloudError('VALIDATION_ERROR', 'targetPort must be an integer between 1 and 65535');
    }
    /** @type {Set<net.Socket>} */
    const activeSockets = new Set();
    const server = createServerImpl((clientSocket) => {
      const upstream = net.connect({ host: '127.0.0.1', port: targetPort });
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
      listenHost: /** @type {'127.0.0.1'} */ ('127.0.0.1'),
      listenPort: addr.port,
      targetPort,
      server,
      activeSockets,
    };
    portForwards.set(forwardId, entry);
    server.on('error', (error) => {
      writeRedactedAudit({
        event: 'tunnel.port_forward.error',
        forwardId,
        listenPort: addr.port,
        targetPort,
        code: errorCodeOf(error),
        message: errorMessageOf(error),
      });
      if (portForwards.get(forwardId) === entry) {
        portForwards.delete(forwardId);
      }
      void closePortForwardEntry(entry);
    });
    return { forwardId, listenHost: '127.0.0.1', listenPort: addr.port, targetPort };
  }

  /** @param {Record<string, any>} params */
  async function close(params) {
    const forwardId = normalizeNonEmptyId(params.forwardId, 'forwardId', 128);
    const entry = portForwards.get(forwardId);
    if (!entry) throw createCloudError('PORT_FORWARD_NOT_FOUND', `Unknown forwardId: ${forwardId}`);
    portForwards.delete(forwardId);
    await closePortForwardEntry(entry);
    return { ok: true, forwardId };
  }

  async function dispose() {
    const forwardsToClose = Array.from(portForwards.values());
    portForwards.clear();
    await Promise.all(forwardsToClose.map((entry) => closePortForwardEntry(entry)));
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
