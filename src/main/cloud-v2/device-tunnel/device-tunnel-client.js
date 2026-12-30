'use strict';

/**
 * Outbound Persistent Ed25519 Device Tunnel Client (`WSS /api/v1/devices/tunnel`).
 *
 * Wire-compatible with `Wisle-Cloud/src/modules/devices/service.ts` & `registry.ts`:
 * - Registers this desktop's vault Ed25519 identity via `POST /api/v1/devices/register`
 *   ONLY when absent from `listDevices()`, or when `machineId`, required `capabilities`,
 *   or registered `keyFingerprint` differ (never blindly re-registers on refresh).
 * - Authenticates via single-use Ed25519 challenge-response (`POST /api/v1/devices/:id/challenge`
 *   -> `vault.signWithDeviceKey(partition, Buffer.from(messageToSign, 'utf8'))` base64url).
 * - Connects via `resolvePinnedUpstream` (SSRF guard, IP pinning, TLS SNI, proxy support).
 * - Sends `device.hello`, awaits `device.hello_ack`, replies to `device.ping` with `device.pong`,
 *   and sends periodic `device.ping` keepalives.
 * - Handles `rpc.request` STRICTLY for `ALLOWED_DEVICE_RPC_METHODS`; fails closed with
 *   `DEVICE_TRUST_DENIED` for any unknown method.
 * - Stops permanently on `DEVICE_REVOKED`, `DEVICE_VERSION_TOO_OLD`, `SESSION_REPLACED`, or `dispose()`.
 */

const crypto = require('node:crypto');
const os = require('node:os');
const { isValidMachineId } = require('../security/machine-identity');
const { WebSocket } = require('ws');
const { createCloudError, errorCodeOf } = require('../../crypto-envelope');
const { resolvePinnedUpstream } = require('../gateway/gateway-http-helpers');

const TUNNEL_PROTOCOL_VERSION = '1.0';
const DEFAULT_HEARTBEAT_INTERVAL_MS = 24_000;
const DEFAULT_RECONNECT_BASE_MS = 1_000;
const DEFAULT_RECONNECT_MAX_MS = 30_000;
const DEFAULT_HELLO_TIMEOUT_MS = 10_000;

const REQUIRED_DEVICE_CAPABILITIES = Object.freeze([
  'session:create',
  'cloud-v2:portable-transfer',
  'models:sync',
]);

const ALLOWED_DEVICE_RPC_METHODS = Object.freeze([
  'host.session.create',
  'host.models.sync',
  'transfer.stagePortable',
  'transfer.commitPortable',
  'transfer.abortPortable',
  'transfer.freezeAndExport',
]);

const ALLOWED_DEVICE_RPC_METHOD_SET = new Set(ALLOWED_DEVICE_RPC_METHODS);

const TERMINAL_ERROR_CODES = new Set([
  'DEVICE_REVOKED',
  'DEVICE_VERSION_TOO_OLD',
  'SESSION_REPLACED',
]);

const TERMINAL_CLOSE_CODES = new Set([4003, 4009]);

/**
 * @typedef {'idle' | 'connecting' | 'connected' | 'reconnecting' | 'stopped' | 'revoked'} TunnelState
 * @typedef {object} DeviceRpcInvocation
 * @property {string} method
 * @property {unknown} params
 * @property {string} rpcId
 * @property {string | null} sessionId
 * @property {string} actorUserId
 * @property {string} [spaceId]
 * @property {string} [deviceId]
 * @property {string} [executionOwnerId]
 * @property {AbortSignal} signal
 *
 * @typedef {(invocation: DeviceRpcInvocation) => Promise<unknown> | unknown} DeviceRpcHandler
 *
 * @typedef {object} DeviceTunnelTarget
 * @property {string} origin
 * @property {string} spaceId
 * @property {string} userId
 * @property {string | null} tenantId
 * @property {import('../security/ssrf-guard').SsrfPolicy} [ssrfPolicy]
 * @property {import('../security/ssrf-guard').DnsLookupFn} [dnsLookup]
 * @property {ReturnType<typeof import('../provider/wisle-cloud-provider').createWisleCloudProvider>} provider
 * @property {() => Promise<import('../provider/cloud-provider').CloudRequestContext>} getRequestContext
 *
 * @typedef {object} DeviceTunnelClientOptions
 * @property {import('../security/keychain-vault').createKeychainVault extends (...a: any[]) => infer V ? V : any} vault
 * @property {string} machineId
 * @property {ReturnType<typeof import('../live-share/runtime').createLiveShare>} [liveShare]
 * @property {ReturnType<typeof import('../../model-relay').createModelRelay>} [modelRelay]
 * @property {DeviceRpcHandler} [onRpcRequest]
 * @property {string} [clientVersion]
 * @property {string} [hostname]
 * @property {string} [deviceName]
 * @property {number} [heartbeatIntervalMs]
 * @property {number} [helloTimeoutMs]
 * @property {number} [reconnectBaseMs]
 * @property {number} [reconnectMaxMs]
 * @property {() => number} [now]
 * @property {(line: string, category?: string) => void} [log]
 * @property {(status: { state: string, deviceId?: string | null, reason?: string | null }) => void} [onStatusChange]
 */

/** @param {string} publicKeyPem @returns {string} */
function computeSpkiFingerprintHex(publicKeyPem) {
  const spkiDer = crypto.createPublicKey(publicKeyPem).export({ format: 'der', type: 'spki' });
  return crypto.createHash('sha256').update(spkiDer).digest('hex');
}

/** @param {unknown} err @returns {boolean} */
function isTerminalError(err) {
  const code = errorCodeOf(err);
  if (TERMINAL_ERROR_CODES.has(code)) return true;
  if (err && typeof err === 'object' && 'serverCode' in err) {
    const serverCode = String(/** @type {{ serverCode?: unknown }} */ (err).serverCode || '');
    if (TERMINAL_ERROR_CODES.has(serverCode)) return true;
  }
  return false;
}

/** @param {unknown} err @returns {boolean} */
function isMissingEd25519KeyError(err) {
  const msg = err instanceof Error ? err.message : String(err);
  const code = errorCodeOf(err);
  return code === 'VALIDATION_ERROR' && /ed25519 public key/i.test(msg);
}

/**
 * Determine whether `existing` already matches this desktop's identity, machineId,
 * required capabilities, and Ed25519 fingerprint (when reported by the server).
 * @param {Record<string, unknown> | undefined} existing
 * @param {{ machineId: string, keyFingerprint: string }} expected
 * @returns {boolean}
 */
function deviceRegistrationMatches(existing, expected) {
  if (!existing) return false;
  if (existing.state === 'tombstone' || existing.revoked === true) return false;
  if (existing.machineId !== expected.machineId) return false;
  const caps = Array.isArray(existing.capabilities) ? existing.capabilities : [];
  if (!REQUIRED_DEVICE_CAPABILITIES.every((cap) => caps.includes(cap))) return false;
  if (typeof existing.keyFingerprint === 'string' && existing.keyFingerprint !== expected.keyFingerprint) {
    return false;
  }
  return true;
}

/** @param {Record<string, unknown>} frame @param {string} method @returns {Omit<DeviceRpcInvocation, 'signal'>} */
function buildRpcInvocation(frame, method) {
  return {
    method,
    params: frame.params ?? {},
    rpcId: typeof frame.rpcId === 'string' ? frame.rpcId : '',
    sessionId: typeof frame.sessionId === 'string' ? frame.sessionId : null,
    actorUserId: typeof frame.actorUserId === 'string' ? frame.actorUserId : '',
    spaceId: typeof frame.spaceId === 'string' ? frame.spaceId : undefined,
    deviceId: typeof frame.deviceId === 'string' ? frame.deviceId : undefined,
    executionOwnerId: typeof frame.executionOwnerId === 'string' ? frame.executionOwnerId : undefined,
  };
}

/** @param {number} code @param {string} reasonText @returns {{ isRevoked: boolean, isTerminal: boolean, preAckCode: string }} */
function classifyTunnelClose(code, reasonText) {
  const isRevoked = code === 4003 || /DEVICE_REVOKED/i.test(reasonText);
  const isReplaced = code === 4008 && reasonText === 'SESSION_REPLACED';
  const isTerminal = isRevoked || TERMINAL_CLOSE_CODES.has(code) || isReplaced;
  let preAckCode = 'TUNNEL_CLOSED';
  if (isRevoked) preAckCode = 'DEVICE_REVOKED';
  else if (code === 4009) preAckCode = 'DEVICE_VERSION_TOO_OLD';
  else if (isReplaced) preAckCode = 'SESSION_REPLACED';
  return { isRevoked, isTerminal, preAckCode };
}

/** @param {import('ws').RawData} data @returns {string} */
function rawDataToString(data) {
  if (Buffer.isBuffer(data)) return data.toString('utf8');
  if (Array.isArray(data)) return Buffer.concat(data).toString('utf8');
  if (data instanceof ArrayBuffer) return Buffer.from(data).toString('utf8');
  return String(data);
}

/** @param {number} attempt @param {number} baseMs @param {number} maxMs @returns {number} */
function computeReconnectDelayMs(attempt, baseMs, maxMs) {
  const exp = Math.min(maxMs, baseMs * (2 ** Math.min(attempt, 10)));
  const jitter = Math.floor(exp * 0.2 * Math.random());
  return Math.min(maxMs, exp + jitter);
}

/** @param {WebSocket | null} ws @param {Record<string, unknown>} frame */
function sendJsonFrame(ws, frame) {
  if (!ws || ws.readyState !== WebSocket.OPEN) return false;
  try {
    ws.send(JSON.stringify(frame));
    return true;
  } catch {
    return false;
  }
}

/**
 * Create a persistent outbound Ed25519 device tunnel client.
 * Inert on construction: performs zero network I/O until `connect(target)` is called.
 * @param {DeviceTunnelClientOptions} options
 */
function createDeviceTunnelClient(options) {
  if (!options?.vault) {
    throw createCloudError('VALIDATION_ERROR', 'vault is required for device tunnel client');
  }
  if (!isValidMachineId(options.machineId)) {
    throw createCloudError('VALIDATION_ERROR', 'machineId must match ^mch_[0-9a-f]{32}$');
  }

  const clientVersion = options.clientVersion || require('../../../../package.json').version;
  const hostname = (options.hostname || os.hostname() || 'Wisle Desktop').slice(0, 200);
  const deviceName = (options.deviceName || hostname || 'Wisle Desktop').slice(0, 120);
  const customHeartbeatMs = options.heartbeatIntervalMs;
  const helloTimeoutMs = options.helloTimeoutMs ?? DEFAULT_HELLO_TIMEOUT_MS;
  const reconnectBaseMs = options.reconnectBaseMs ?? DEFAULT_RECONNECT_BASE_MS;
  const reconnectMaxMs = options.reconnectMaxMs ?? DEFAULT_RECONNECT_MAX_MS;
  const nowFn = options.now || Date.now;

  /** @type {TunnelState} */
  let state = 'idle';
  /** @type {DeviceTunnelTarget | null} */
  let activeTarget = null;
  /** @type {string | null} */
  let activeDeviceId = null;
  /** @type {string | null} */
  let lastReason = null;
  /** @type {WebSocket | null} */
  let socket = null;
  /** @type {import('node:http').Agent | import('node:https').Agent | null} */
  let pinnedAgent = null;
  /** @type {ReturnType<typeof setInterval> | null} */
  let heartbeatTimer = null;
  /** @type {ReturnType<typeof setTimeout> | null} */
  let reconnectTimer = null;
  /** @type {ReturnType<typeof setTimeout> | null} */
  let helloTimer = null;
  /** @type {Map<string, AbortController>} */
  const activeRpcControllers = new Map();
  let connectionEpoch = 0;
  let reconnectAttempt = 0;
  let pingSeq = 0;
  let disposed = false;

  /** @param {TunnelState} nextState @param {string | null} [reason] */
  function setState(nextState, reason = null) {
    state = nextState;
    lastReason = reason;
    options.onStatusChange?.({ state: nextState, deviceId: activeDeviceId, reason });
  }

  function clearTimers() {
    if (heartbeatTimer) { clearInterval(heartbeatTimer); heartbeatTimer = null; }
    if (reconnectTimer) { clearTimeout(reconnectTimer); reconnectTimer = null; }
    if (helloTimer) { clearTimeout(helloTimer); helloTimer = null; }
  }

  function abortActiveRpcs() {
    for (const ac of [...activeRpcControllers.values()]) {
      ac.abort('TUNNEL_CLOSED');
    }
    activeRpcControllers.clear();
  }

  /** @param {boolean} sendGoingOffline */
  function teardownSocket(sendGoingOffline = false) {
    clearTimers();
    abortActiveRpcs();
    options.liveShare?.disconnect();
    options.modelRelay?.disconnect();
    const ws = socket;
    const agent = pinnedAgent;
    socket = null;
    pinnedAgent = null;
    if (ws) {
      if (sendGoingOffline) {
        sendJsonFrame(ws, {
          type: 'device.going_offline',
          reason: 'dispose',
          tsMs: nowFn(),
          machineId: options.machineId,
        });
      }
      ws.removeAllListeners();
      ws.on('error', () => { /* suppress close race errors */ });
      try {
        if (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CONNECTING) {
          ws.close(1000, sendGoingOffline ? 'CLIENT_SHUTDOWN' : 'RESET');
        }
      } catch {
        try { ws.terminate(); } catch { /* ignore */ }
      }
    }
    agent?.destroy();
  }

  /** @param {DeviceTunnelTarget} target */
  function partitionOf(target) {
    return { origin: target.origin, userId: target.userId, tenantId: target.tenantId ?? null };
  }

  /**
   * Ensure this desktop's vault Ed25519 identity is registered on the server
   * ONLY when missing or drifted. Never re-registers unnecessarily.
   * @param {DeviceTunnelTarget} target
   * @param {{ forceRegister?: boolean }} [opts]
   */
  async function ensureDeviceRegistered(target, opts = {}) {
    const partition = partitionOf(target);
    const identity = options.vault.getOrCreateDeviceIdentity(partition);
    const keyFingerprint = computeSpkiFingerprintHex(identity.publicKeyPem);
    const reqCtx = await target.getRequestContext();

    if (!opts.forceRegister) {
      const devices = await target.provider.listDevices(reqCtx);
      const existing = devices.find((d) => d.deviceId === identity.deviceId || d.id === identity.deviceId);
      const existingRec = /** @type {Record<string, unknown> | undefined} */ (existing);
      if (existingRec && (existingRec.state === 'tombstone' || existingRec.revoked === true)) {
        throw createCloudError('DEVICE_REVOKED', `Device ${identity.deviceId} is revoked`);
      }
      if (deviceRegistrationMatches(existingRec, {
        machineId: options.machineId,
        keyFingerprint,
      })) {
        return { identity, registered: false };
      }
    }

    await target.provider.registerDevice(reqCtx, {
      deviceId: identity.deviceId,
      spaceId: target.spaceId,
      name: deviceName,
      hostname,
      platform: process.platform,
      arch: process.arch,
      clientVersion,
      protocolVersion: TUNNEL_PROTOCOL_VERSION,
      capabilities: [...REQUIRED_DEVICE_CAPABILITIES],
      machineId: options.machineId,
      ed25519PublicKey: identity.publicKeyPem,
    });
    return { identity, registered: true };
  }

  /**
   * Request a single-use Ed25519 challenge and sign it with the partition's vault key.
   * If a legacy device row lacked an Ed25519 key, register once and retry the challenge once.
   * @param {DeviceTunnelTarget} target
   * @param {{ deviceId: string, publicKeyPem: string }} identity
   */
  async function createSignedChallenge(target, identity) {
    const partition = partitionOf(target);
    const reqCtx = await target.getRequestContext();
    let challenge;
    try {
      challenge = await target.provider.createDeviceChallenge(reqCtx, identity.deviceId);
    } catch (err) {
      if (!isMissingEd25519KeyError(err)) throw err;
      await ensureDeviceRegistered(target, { forceRegister: true });
      const retryCtx = await target.getRequestContext();
      challenge = await target.provider.createDeviceChallenge(retryCtx, identity.deviceId);
    }
    const { signature } = options.vault.signWithDeviceKey(
      partition,
      Buffer.from(challenge.messageToSign, 'utf8'),
    );
    return {
      challengeId: challenge.challengeId,
      signature: signature.toString('base64url'),
    };
  }

  /** @param {WebSocket} ws @param {Record<string, unknown>} frame */
  async function handleIncomingRpcRequest(ws, frame) {
    const rpcId = typeof frame.rpcId === 'string' ? frame.rpcId : '';
    const method = typeof frame.method === 'string' ? frame.method : '';
    if (!rpcId) return;

    const shareHandler = options.liveShare?.handlerFor(method, frame.params);
    const handler = shareHandler ?? options.onRpcRequest;
    if (!ALLOWED_DEVICE_RPC_METHOD_SET.has(method) && !shareHandler) {
      sendJsonFrame(ws, {
        type: 'rpc.response',
        rpcId,
        ok: false,
        error: {
          code: 'DEVICE_TRUST_DENIED',
          message: `Method ${method || '(empty)'} is not in the desktop device tunnel allowlist`,
        },
      });
      return;
    }

    if (typeof handler !== 'function') {
      sendJsonFrame(ws, {
        type: 'rpc.response',
        rpcId,
        ok: false,
        error: { code: 'RUNTIME_UNAVAILABLE', message: 'No device RPC handler configured' },
      });
      return;
    }

    const ac = new AbortController();
    activeRpcControllers.set(rpcId, ac);
    try {
      const result = await handler({
        ...buildRpcInvocation(frame, method),
        signal: ac.signal,
      });
      if (!ac.signal.aborted && socket === ws) {
        sendJsonFrame(ws, { type: 'rpc.response', rpcId, ok: true, result });
      }
    } catch (err) {
      if (!ac.signal.aborted && socket === ws) {
        sendJsonFrame(ws, {
          type: 'rpc.response',
          rpcId,
          ok: false,
          error: {
            code: errorCodeOf(err) || 'INTERNAL_ERROR',
            message: err instanceof Error ? err.message : String(err),
          },
        });
      }
    } finally {
      if (activeRpcControllers.get(rpcId) === ac) activeRpcControllers.delete(rpcId);
    }
  }

  /** @param {WebSocket} ws @param {number} intervalMs */
  function startHeartbeat(ws, intervalMs) {
    if (heartbeatTimer) clearInterval(heartbeatTimer);
    if (!Number.isFinite(intervalMs) || intervalMs <= 0) return;
    heartbeatTimer = setInterval(() => {
      if (socket !== ws || ws.readyState !== WebSocket.OPEN) return;
      pingSeq += 1;
      sendJsonFrame(ws, {
        type: 'device.ping',
        seq: pingSeq,
        tsMs: nowFn(),
        activeJobs: activeRpcControllers.size,
      });
    }, intervalMs);
    heartbeatTimer.unref?.();
  }

  /** @param {number} epoch @param {string} reason */
  function scheduleReconnect(epoch, reason) {
    if (disposed || epoch !== connectionEpoch || !activeTarget) return;
    if (state === 'revoked' || state === 'stopped') return;
    const delayMs = computeReconnectDelayMs(reconnectAttempt, reconnectBaseMs, reconnectMaxMs);
    reconnectAttempt += 1;
    setState('reconnecting', reason);
    reconnectTimer = setTimeout(() => {
      reconnectTimer = null;
      if (!disposed && epoch === connectionEpoch && activeTarget) {
        void openAttempt(activeTarget, epoch);
      }
    }, delayMs);
    reconnectTimer.unref?.();
  }

  /**
   * Handle a decoded tunnel message from `Wisle-Cloud`.
   * @param {WebSocket} ws
   * @param {Record<string, unknown>} frame
   * @param {{ resolveHello: (ack: Record<string, unknown>) => void, rejectHello: (err: Error) => void, isHelloSettled: () => boolean }} helloCtl
   */
  function handleTunnelFrame(ws, frame, helloCtl) {
    const type = frame.type;
    if (type === 'device.hello_ack') {
      const serverInterval = typeof frame.heartbeatIntervalMs === 'number' && frame.heartbeatIntervalMs > 0
        ? Math.max(1_000, Math.floor(frame.heartbeatIntervalMs * 0.8))
        : DEFAULT_HEARTBEAT_INTERVAL_MS;
      startHeartbeat(ws, customHeartbeatMs ?? serverInterval);
      if (!helloCtl.isHelloSettled()) helloCtl.resolveHello(frame);
      return;
    }
    if (type === 'device.hello_error') {
      const code = typeof frame.code === 'string' ? frame.code : 'UNAUTHORIZED';
      const msg = typeof frame.message === 'string' ? frame.message : 'Device hello rejected';
      if (!helloCtl.isHelloSettled()) helloCtl.rejectHello(createCloudError(code, msg));
      return;
    }
    if (type === 'device.ping') {
      sendJsonFrame(ws, {
        type: 'device.pong',
        seq: typeof frame.seq === 'number' ? frame.seq : 0,
        tsMs: nowFn(),
        activeJobs: activeRpcControllers.size,
      });
      return;
    }
    if (type === 'stream.open' || type === 'stream.cancel') {
      options.liveShare?.stream(frame);
      return;
    }
    if (type === 'rpc.request') {
      void handleIncomingRpcRequest(ws, frame);
      return;
    }
    if (type === 'rpc.cancel' && typeof frame.rpcId === 'string') {
      const ac = activeRpcControllers.get(frame.rpcId);
      if (ac) {
        activeRpcControllers.delete(frame.rpcId);
        ac.abort(typeof frame.reason === 'string' ? frame.reason : 'CANCELLED');
      }
    }
  }

  /** @param {WebSocket} ws */
  function waitForImminentClose(ws) {
    return new Promise((resolve) => {
      if (socket !== ws || ws.readyState === WebSocket.CLOSED) { resolve(undefined); return; }
      const done = () => { clearTimeout(timer); ws.off('close', done); resolve(undefined); };
      const timer = setTimeout(done, 250);
      timer.unref?.();
      ws.once('close', done);
    });
  }

  /**
   * Commit `'connected'` only if `ws` is still live and `OPEN` when the `await` resumes
   * (guards against coalesced `device.hello_ack` + close frame or close event in the same tick).
   * @param {WebSocket} ws
   * @param {number} epoch
   * @param {string} deviceId
   * @param {Record<string, unknown>} ack
   */
  async function finalizeHello(ws, epoch, deviceId, ack) {
    if (!disposed && epoch === connectionEpoch && socket === ws && ws.readyState !== WebSocket.OPEN) {
      clearTimers();
      await waitForImminentClose(ws);
    }
    if (disposed || epoch !== connectionEpoch || socket !== ws || ws.readyState !== WebSocket.OPEN) {
      return {
        connected: false,
        stopped: state === 'revoked' || state === 'stopped',
        reason: lastReason || 'TUNNEL_CLOSED',
      };
    }
    reconnectAttempt = 0;
    setState('connected', null);
    if (activeTarget && epoch === connectionEpoch && socket === ws) {
      options.modelRelay?.connect(activeTarget, deviceId, (/** @type {Record<string, unknown>} */ frame) => socket === ws && sendJsonFrame(ws, frame));
      void options.liveShare?.connect(activeTarget, deviceId,
        frame => socket === ws && sendJsonFrame(ws, frame), () => ws.bufferedAmount);
    }
    return { connected: true, deviceId, ack };
  }

  /** @param {DeviceTunnelTarget} target @param {number} epoch @returns {Promise<{ connected: boolean, deviceId?: string, ack?: Record<string, unknown>, stopped?: boolean, reason?: string }>} */
  async function openAttempt(target, epoch) {
    teardownSocket(false);
    if (disposed || epoch !== connectionEpoch) return { connected: false, stopped: true };
    setState('connecting');

    try {
      const { identity } = await ensureDeviceRegistered(target);
      if (disposed || epoch !== connectionEpoch) return { connected: false, stopped: true };
      activeDeviceId = identity.deviceId;
      const { challengeId, signature } = await createSignedChallenge(target, identity);
      if (disposed || epoch !== connectionEpoch) return { connected: false, stopped: true };

      const tunnelHttpUrl = new URL('/api/v1/devices/tunnel', target.origin).toString();
      const pinned = await resolvePinnedUpstream(tunnelHttpUrl, /** @type {any} */ ({
        ssrfPolicy: target.ssrfPolicy || {},
        dnsLookup: target.dnsLookup,
      }), { pooled: false });
      if (disposed || epoch !== connectionEpoch) {
        pinned.agent.destroy();
        return { connected: false, stopped: true };
      }
      pinnedAgent = pinned.agent;
      const wsUrl = `${pinned.isHttps ? 'wss:' : 'ws:'}//${pinned.parsedUrl.host}${pinned.parsedUrl.pathname}${pinned.parsedUrl.search}`;
      const ws = new WebSocket(wsUrl, {
        agent: pinned.agent,
        headers: { 'x-wisle-device-id': identity.deviceId },
        followRedirects: false,
      });
      socket = ws;

      const ack = await new Promise((resolve, reject) => {
        let settled = false;
        const settleResolve = (/** @type {Record<string, unknown>} */ val) => {
          if (settled) return;
          settled = true;
          if (helloTimer) { clearTimeout(helloTimer); helloTimer = null; }
          resolve(val);
        };
        const settleReject = (/** @type {Error} */ err) => {
          if (settled) return;
          settled = true;
          if (helloTimer) { clearTimeout(helloTimer); helloTimer = null; }
          reject(err);
        };

        helloTimer = setTimeout(() => {
          settleReject(createCloudError('TUNNEL_HELLO_TIMEOUT', 'Timed out waiting for device.hello_ack'));
          try { ws.close(4001, 'HELLO_TIMEOUT'); } catch { /* ignore */ }
        }, helloTimeoutMs);
        helloTimer.unref?.();

        ws.on('open', () => {
          sendJsonFrame(ws, {
            type: 'device.hello',
            deviceId: identity.deviceId,
            challengeId,
            signature,
            clientVersion,
            protocolVersion: TUNNEL_PROTOCOL_VERSION,
            capabilities: [...REQUIRED_DEVICE_CAPABILITIES],
            machineId: options.machineId,
            hostname,
          });
        });

        ws.on('message', (rawData) => {
          /** @type {unknown} */
          let parsed;
          if (socket !== ws) return;
          try {
            parsed = JSON.parse(rawDataToString(rawData));
          } catch {
            return;
          }
          if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return;
          const frame = /** @type {Record<string, unknown>} */ (parsed);
          if (frame.type === 'modelRelayRequest' || frame.type === 'modelRelayResponse' || frame.type === 'modelRelayList') {
            options.modelRelay?.receive(frame);
            return;
          }
          handleTunnelFrame(ws, frame, {
            resolveHello: settleResolve,
            rejectHello: settleReject,
            isHelloSettled: () => settled,
          });
        });

        ws.on('error', (err) => {
          settleReject(/** @type {Error} */ (err));
        });

        ws.on('close', (code, reasonBuf) => {
          const reasonText = reasonBuf ? reasonBuf.toString('utf8') : '';
          if (socket === ws) {
            clearTimers();
            options.liveShare?.disconnect();
            options.modelRelay?.disconnect();
            abortActiveRpcs();
            socket = null;
            if (pinnedAgent) {
              pinnedAgent.destroy();
              pinnedAgent = null;
            }
          }
          const { isRevoked, isTerminal, preAckCode } = classifyTunnelClose(code, reasonText);
          if (!settled) {
            settleReject(createCloudError(preAckCode, reasonText || `Tunnel closed (${code})`));
            return;
          }
          if (disposed || epoch !== connectionEpoch) return;
          if (isRevoked) {
            setState('revoked', reasonText || 'DEVICE_REVOKED');
          } else if (isTerminal) {
            setState('stopped', reasonText || `CLOSE_${code}`);
          } else {
            scheduleReconnect(epoch, reasonText || `CLOSE_${code}`);
          }
        });
      });

      return finalizeHello(ws, epoch, identity.deviceId, ack);
    } catch (err) {
      teardownSocket(false);
      if (disposed || epoch !== connectionEpoch) return { connected: false, stopped: true };
      const code = errorCodeOf(err) || 'TUNNEL_CONNECT_FAILED';
      if (isTerminalError(err)) {
        setState(code === 'DEVICE_REVOKED' ? 'revoked' : 'stopped', code);
        options.log?.(`cloud-v2 device tunnel stopped (${code})`, 'app');
        return { connected: false, stopped: true, reason: code };
      }
      scheduleReconnect(epoch, code);
      return { connected: false, stopped: false, reason: code };
    }
  }

  /**
   * Connect (or switch target and reconnect) the persistent outbound tunnel.
   * @param {DeviceTunnelTarget} target
   */
  async function connect(target) {
    if (disposed) return { connected: false, stopped: true, reason: 'DISPOSED' };
    connectionEpoch += 1;
    const epoch = connectionEpoch;
    activeTarget = target;
    reconnectAttempt = 0;
    return openAttempt(target, epoch);
  }

  function disconnect() {
    connectionEpoch += 1;
    activeTarget = null;
    reconnectAttempt = 0;
    teardownSocket(true);
    if (!disposed) setState('idle', 'disconnected');
  }

  function dispose() {
    if (disposed) return;
    disposed = true;
    connectionEpoch += 1;
    activeTarget = null;
    teardownSocket(true);
    setState('stopped', 'disposed');
  }

  return {
    connect,
    disconnect,
    dispose,
    ensureDeviceRegistered,
    getStatus: () => ({
      state,
      deviceId: activeDeviceId,
      machineId: options.machineId,
      reason: lastReason,
      activeRpcs: activeRpcControllers.size,
    }),
  };
}

module.exports = {
  REQUIRED_DEVICE_CAPABILITIES,
  ALLOWED_DEVICE_RPC_METHODS,
  createDeviceTunnelClient,
};
