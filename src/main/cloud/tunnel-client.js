'use strict';

const wsPkg = require('ws');
const { DEVICE_STATES } = require('./device-store');
const { createCloudError, errorCodeOf, errorMessageOf, isPlainObject, normalizeServerOrigin } = require('./crypto-envelope');

const WebSocketCtor = wsPkg.WebSocket || wsPkg;

const PROTOCOL_VERSION = '1.0';
const DEFAULT_BASE_RECONNECT_MS = 1000;
const DEFAULT_SESSION_REPLACED_BASE_RECONNECT_MS = 2000;
const DEFAULT_MAX_RECONNECT_MS = 30_000;
const DEFAULT_HANDSHAKE_TIMEOUT_MS = 10_000;
const DEFAULT_TCP_KEEPALIVE_MS = 15_000;
const DEFAULT_HELLO_ACK_TIMEOUT_MS = 10_000;
const DEFAULT_LIVENESS_IDLE_MS = 45_000;
const DEFAULT_PONG_TIMEOUT_MS = 10_000;
const DEFAULT_CAPABILITIES = Object.freeze([
  'worktree',
  'handoff',
  'dev-loop',
  'ports',
  'fs',
  'subprocess',
]);

/**
 * Derive outbound WSS endpoint URL from HTTP(S) `serverOrigin`.
 * @param {string} serverOrigin
 * @returns {string}
 */
function buildTunnelWebSocketUrl(serverOrigin) {
  const origin = normalizeServerOrigin(serverOrigin);
  const parsed = new URL(origin);
  const wsProtocol = parsed.protocol === 'https:' ? 'wss:' : 'ws:';
  return `${wsProtocol}//${parsed.host}/api/v1/devices/tunnel`;
}

/**
 * Enable TCP keepalive on an underlying Node `net.Socket`/`tls.TLSSocket` when available.
 * @param {any} ws
 * @param {number} [keepAliveMs]
 */
function enableSocketKeepAlive(ws, keepAliveMs = DEFAULT_TCP_KEEPALIVE_MS) {
  const rawSock = ws && (ws._socket || ws.socket);
  if (rawSock && typeof rawSock.setKeepAlive === 'function') {
    try {
      rawSock.setKeepAlive(true, keepAliveMs);
    } catch {
      // Socket may already be closed during rapid teardown.
    }
  }
}

/**
 * Default WebSocket connection factory backed by `ws`.
 * Configures `handshakeTimeout` and enables TCP keepalive on the underlying socket.
 * @param {string} url
 * @param {{ headers: Record<string, string>, handshakeTimeout?: number, keepAliveMs?: number }} wsOptions
 * @returns {any}
 */
function defaultWebSocketFactory(url, wsOptions) {
  const handshakeTimeout = Number.isFinite(wsOptions?.handshakeTimeout) && Number(wsOptions.handshakeTimeout) > 0
    ? Number(wsOptions.handshakeTimeout)
    : DEFAULT_HANDSHAKE_TIMEOUT_MS;
  const keepAliveMs = Number.isFinite(wsOptions?.keepAliveMs) && Number(wsOptions.keepAliveMs) > 0
    ? Number(wsOptions.keepAliveMs)
    : DEFAULT_TCP_KEEPALIVE_MS;
  const ws = new WebSocketCtor(url, {
    headers: wsOptions.headers,
    handshakeTimeout,
  });
  if (typeof ws.once === 'function') {
    ws.once('open', () => enableSocketKeepAlive(ws, keepAliveMs));
    ws.once('upgrade', () => enableSocketKeepAlive(ws, keepAliveMs));
  }
  enableSocketKeepAlive(ws, keepAliveMs);
  return ws;
}

/**
 * Check whether close code / error code represents a transient session-replacement race (`4008`).
 * @param {number} closeCode
 * @param {string} closeReason
 * @param {string} [errorCode]
 * @returns {boolean}
 */
function isSessionReplacedDisconnect(closeCode, closeReason, errorCode = '') {
  if (closeCode === 4008 || errorCode === 'SESSION_REPLACED') return true;
  const lower = String(closeReason || '').toLowerCase();
  return lower.includes('session_replaced') || lower.includes('session-replaced');
}

/**
 * Classify server hello error / close code into terminal device state updates.
 * `4003` (tombstone) and `4009` (stopped) are immediate terminal verdicts;
 * `4001` (broken/unauthorized) and `4004` (orphaned/device-not-found) require either
 * an authoritative `device.hello_error` frame or 2 consecutive identical rejections;
 * `4008` / `SESSION_REPLACED` is intentionally non-terminal so backoff reconnect recovers.
 * @param {number} closeCode
 * @param {string} closeReason
 * @param {string} [errorCode]
 * @returns {{ terminalState: string, reason: string, minClientVersion?: string, immediate: boolean, rejectKey?: string } | null}
 */
function classifyTerminalDisconnect(closeCode, closeReason, errorCode = '') {
  const combined = `${errorCode} ${closeReason}`.toLowerCase();
  if (closeCode === 4003 || errorCode === 'DEVICE_REVOKED') {
    const reason = combined.includes('second-factor') || combined.includes('second_factor')
      ? 'second-factor'
      : 'revoked';
    return { terminalState: DEVICE_STATES.TOMBSTONE, reason, immediate: true };
  }
  if (closeCode === 4009 || errorCode === 'DEVICE_VERSION_TOO_OLD') {
    const versionMatch = String(closeReason || '').match(/(\d+\.\d+\.\d+)/);
    return {
      terminalState: DEVICE_STATES.STOPPED,
      reason: 'update-required',
      minClientVersion: versionMatch ? versionMatch[1] : '0.0.0',
      immediate: true,
    };
  }
  if (closeCode === 4004 || errorCode === 'DEVICE_NOT_FOUND') {
    return {
      terminalState: DEVICE_STATES.ORPHANED,
      reason: 'device-not-found',
      immediate: false,
      rejectKey: 'device-not-found',
    };
  }
  if (closeCode === 4001 || errorCode === 'UNAUTHORIZED') {
    return {
      terminalState: DEVICE_STATES.BROKEN,
      reason: 'unauthorized',
      immediate: false,
      rejectKey: 'unauthorized',
    };
  }
  return null;
}

/**
 * Format a `device.pong` frame matching `Wisle-Cloud` `TunnelFrameSchema`:
 * `{ type: 'device.pong', seq?: int, tsMs: number, activeJobs: int }`.
 * @param {Record<string, any>} frame
 * @param {unknown} activeList
 * @returns {Record<string, any>}
 */
function buildDevicePongFrame(frame, activeList) {
  const tsMs = typeof frame.tsMs === 'number'
    ? frame.tsMs
    : (typeof frame.ts === 'number' ? frame.ts : Date.now());
  /** @type {Record<string, any>} */
  const pong = {
    type: 'device.pong',
    tsMs,
    activeJobs: Array.isArray(activeList) ? activeList.length : 0,
  };
  if (Number.isInteger(frame.seq)) {
    pong.seq = frame.seq;
  }
  return pong;
}

/**
 * Decode raw WebSocket payload into a parsed JSON frame object with a string `type`.
 * @param {any} rawData
 * @returns {Record<string, any> | null}
 */
function decodeIncomingFrame(rawData) {
  let text = '';
  if (typeof rawData === 'string') text = rawData;
  else if (Buffer.isBuffer(rawData)) text = rawData.toString('utf8');
  else if (rawData instanceof ArrayBuffer) text = Buffer.from(rawData).toString('utf8');
  else if (ArrayBuffer.isView(rawData)) text = Buffer.from(rawData.buffer, rawData.byteOffset, rawData.byteLength).toString('utf8');
  if (!text) return null;
  try {
    const parsed = JSON.parse(text);
    return isPlainObject(parsed) && typeof parsed.type === 'string' ? parsed : null;
  } catch {
    return null;
  }
}

/**
 * Outbound WSS device tunnel client connecting to `/api/v1/devices/tunnel`.
 * Handles backoff reconnect (including `4008 SESSION_REPLACED`), `hello_ack` handshake timeout,
 * inbound liveness ping/pong watchdog, `tombstone` & `stopped(update-required)` persistence,
 * `device.ping` -> `device.pong` active task reporting, and gated `rpc.request` dispatch.
 * @param {{
 *   dispatcher: { dispatch: (req: any) => Promise<any>, activeShellWork: () => any[], dispose: () => Promise<void> },
 *   deviceStore: {
 *     markTombstone: (opts: any) => any,
 *     markStopped: (opts: any) => any,
 *     markOrphaned: (opts: any) => any,
 *     markBroken: (opts: any) => any,
 *   },
 *   deviceTrust: { load: () => { effectiveMode: string, tamperDetected: boolean } },
 *   webSocketFactory?: (url: string, opts: { headers: Record<string, string>, handshakeTimeout?: number }) => any,
 *   baseReconnectMs?: number,
 *   sessionReplacedBaseReconnectMs?: number,
 *   maxReconnectMs?: number,
 *   handshakeTimeoutMs?: number,
 *   helloAckTimeoutMs?: number,
 *   livenessIdleMs?: number,
 *   pongTimeoutMs?: number,
 *   randomFn?: () => number,
 *   now?: () => number,
 *   onStateChanged?: (snapshot: {
 *     connected: boolean,
 *     connecting: boolean,
 *     terminalState: string | null,
 *     lastError: string | null,
 *     tunnelConnected: boolean,
 *     tunnelState: 'connected' | 'connecting' | 'reconnecting' | 'disconnected',
 *     tunnelError: string,
 *     tunnelReconnectAttempt: number,
 *   }) => void,
 *   onHelloAck?: (frame: Record<string, any>, meta: { isReconnect: boolean }) => void,
 *   onAccountProfileUpdated?: (frame: Record<string, any>) => void,
 *   onAccountSubscriptionUpdated?: (frame: Record<string, any>) => void,
 *   log?: (line: string) => void,
 * }} options
 */
function createTunnelClient(options) {
  if (!options || !options.dispatcher || !options.deviceStore || !options.deviceTrust) {
    throw createCloudError('VALIDATION_ERROR', 'createTunnelClient requires dispatcher, deviceStore, and deviceTrust');
  }

  const wsFactory = typeof options.webSocketFactory === 'function' ? options.webSocketFactory : defaultWebSocketFactory;
  const hasExplicitBaseReconnect = Number.isFinite(options.baseReconnectMs) && Number(options.baseReconnectMs) > 0;
  const baseReconnectMs = hasExplicitBaseReconnect
    ? Number(options.baseReconnectMs)
    : DEFAULT_BASE_RECONNECT_MS;
  const maxReconnectMs = Number.isFinite(options.maxReconnectMs) && Number(options.maxReconnectMs) >= baseReconnectMs
    ? Number(options.maxReconnectMs)
    : DEFAULT_MAX_RECONNECT_MS;
  const sessionReplacedBaseReconnectMs = Number.isFinite(options.sessionReplacedBaseReconnectMs)
    && Number(options.sessionReplacedBaseReconnectMs) > 0
    ? Number(options.sessionReplacedBaseReconnectMs)
    : (hasExplicitBaseReconnect
      ? Math.min(maxReconnectMs, baseReconnectMs * 2)
      : Math.min(maxReconnectMs, DEFAULT_SESSION_REPLACED_BASE_RECONNECT_MS));
  const handshakeTimeoutMs = Number.isFinite(options.handshakeTimeoutMs) && Number(options.handshakeTimeoutMs) > 0
    ? Number(options.handshakeTimeoutMs)
    : DEFAULT_HANDSHAKE_TIMEOUT_MS;
  const helloAckTimeoutMs = options.helloAckTimeoutMs === 0
    ? 0
    : (Number.isFinite(options.helloAckTimeoutMs) && Number(options.helloAckTimeoutMs) > 0
      ? Number(options.helloAckTimeoutMs)
      : DEFAULT_HELLO_ACK_TIMEOUT_MS);
  const livenessIdleMs = options.livenessIdleMs === 0
    ? 0
    : (Number.isFinite(options.livenessIdleMs) && Number(options.livenessIdleMs) > 0
      ? Number(options.livenessIdleMs)
      : DEFAULT_LIVENESS_IDLE_MS);
  const pongTimeoutMs = Number.isFinite(options.pongTimeoutMs) && Number(options.pongTimeoutMs) > 0
    ? Number(options.pongTimeoutMs)
    : DEFAULT_PONG_TIMEOUT_MS;
  const randomFn = typeof options.randomFn === 'function' ? options.randomFn : () => Math.random();
  const now = typeof options.now === 'function' ? options.now : () => Date.now();
  const onStateChanged = typeof options.onStateChanged === 'function' ? options.onStateChanged : () => {};
  const onHelloAck = typeof options.onHelloAck === 'function' ? options.onHelloAck : () => {};
  const onAccountProfileUpdated = typeof options.onAccountProfileUpdated === 'function' ? options.onAccountProfileUpdated : () => {};
  const onAccountSubscriptionUpdated = typeof options.onAccountSubscriptionUpdated === 'function' ? options.onAccountSubscriptionUpdated : () => {};
  const log = typeof options.log === 'function' ? options.log : () => {};

  /** @type {{ serverOrigin: string, spaceId: string, deviceId: string, deviceSecret: string, clientVersion: string } | null} */
  let currentTarget = null;
  /** @type {any} */
  let socket = null;
  /** @type {ReturnType<typeof setTimeout> | null} */
  let reconnectTimer = null;
  /** @type {ReturnType<typeof setTimeout> | null} */
  let helloAckTimer = null;
  /** @type {ReturnType<typeof setTimeout> | null} */
  let livenessTimer = null;
  /** @type {ReturnType<typeof setTimeout> | null} */
  let pongTimer = null;
  let stoppedManually = true;
  let connected = false;
  let connecting = false;
  let reconnectAttempt = 0;
  let hasCompletedHandshake = false;
  let generation = 0;
  let lastInboundAtMs = 0;
  /** @type {string | null} */
  let terminalState = null;
  /** @type {string | null} */
  let lastError = null;
  /** @type {{ minClientVersion?: string, errorCode?: string, reason?: string } | null} */
  let pendingHelloError = null;
  /** @type {{ key: string | null, count: number }} */
  let consecutiveAuthReject = { key: null, count: 0 };

  /** @returns {'connected' | 'connecting' | 'reconnecting' | 'disconnected'} */
  function computeTunnelState() {
    if (connected) return 'connected';
    if (!stoppedManually && currentTarget && (reconnectTimer !== null || (connecting && (reconnectAttempt > 0 || hasCompletedHandshake)))) {
      return 'reconnecting';
    }
    if (connecting) return 'connecting';
    return 'disconnected';
  }

  function buildStateSnapshot() {
    return {
      connected,
      connecting,
      terminalState,
      lastError,
      tunnelConnected: Boolean(connected),
      tunnelState: computeTunnelState(),
      tunnelError: lastError ? String(lastError) : '',
      tunnelReconnectAttempt: reconnectAttempt,
    };
  }

  function emitState() {
    onStateChanged(buildStateSnapshot());
  }

  function clearReconnectTimer() {
    if (!reconnectTimer) return;
    clearTimeout(reconnectTimer);
    reconnectTimer = null;
  }

  function clearHelloAckTimer() {
    if (!helloAckTimer) return;
    clearTimeout(helloAckTimer);
    helloAckTimer = null;
  }

  function clearLivenessTimers() {
    if (livenessTimer) {
      clearTimeout(livenessTimer);
      livenessTimer = null;
    }
    if (pongTimer) {
      clearTimeout(pongTimer);
      pongTimer = null;
    }
  }

  function clearAllTimers() {
    clearReconnectTimer();
    clearHelloAckTimer();
    clearLivenessTimers();
  }

  /** @param {any} ws @param {string} reason */
  function forceDisposeSocket(ws, reason) {
    if (!ws) return;
    try {
      if (typeof ws.terminate === 'function') {
        ws.terminate();
      } else if (typeof ws.close === 'function') {
        ws.close(1000, reason);
      }
    } catch {
      // Closing already-terminated socket is harmless.
    }
  }

  /** @param {any} ws @param {number} expectedGen @param {string} reason */
  function terminateAndReconnect(ws, expectedGen, reason) {
    if (expectedGen !== generation || socket !== ws || stoppedManually) return;
    clearHelloAckTimer();
    clearLivenessTimers();
    socket = null;
    connected = false;
    connecting = false;
    lastError = reason;
    forceDisposeSocket(ws, reason);
    scheduleReconnect();
    emitState();
  }

  /** @param {any} ws @param {number} expectedGen */
  function armHelloAckTimer(ws, expectedGen) {
    clearHelloAckTimer();
    if (helloAckTimeoutMs <= 0) return;
    helloAckTimer = setTimeout(() => {
      helloAckTimer = null;
      if (expectedGen !== generation || socket !== ws || connected || stoppedManually) return;
      log(`tunnel device.hello_ack timed out after ${helloAckTimeoutMs}ms; terminating socket`);
      terminateAndReconnect(ws, expectedGen, 'hello-ack-timeout');
    }, helloAckTimeoutMs);
    if (typeof helloAckTimer.unref === 'function') helloAckTimer.unref();
  }

  /** @param {any} ws @param {number} expectedGen */
  function armLivenessWatchdog(ws, expectedGen) {
    clearLivenessTimers();
    if (livenessIdleMs <= 0 || !connected || stoppedManually) return;
    livenessTimer = setTimeout(() => {
      livenessTimer = null;
      if (expectedGen !== generation || socket !== ws || !connected || stoppedManually) return;
      if (typeof ws.ping === 'function') {
        try {
          ws.ping();
        } catch (error) {
          log(`tunnel liveness ping failed: ${errorMessageOf(error)}`);
          terminateAndReconnect(ws, expectedGen, 'liveness-ping-failed');
          return;
        }
      }
      pongTimer = setTimeout(() => {
        pongTimer = null;
        if (expectedGen !== generation || socket !== ws || !connected || stoppedManually) return;
        log(`tunnel liveness pong timed out after ${pongTimeoutMs}ms; terminating socket`);
        terminateAndReconnect(ws, expectedGen, 'liveness-pong-timeout');
      }, pongTimeoutMs);
      if (typeof pongTimer.unref === 'function') pongTimer.unref();
    }, livenessIdleMs);
    if (typeof livenessTimer.unref === 'function') livenessTimer.unref();
  }

  /** @param {any} ws @param {number} expectedGen */
  function markInboundActivity(ws, expectedGen) {
    lastInboundAtMs = now();
    if (pongTimer) {
      clearTimeout(pongTimer);
      pongTimer = null;
    }
    if (connected && expectedGen === generation && socket === ws) {
      armLivenessWatchdog(ws, expectedGen);
    }
  }

  /** @param {Record<string, any>} payload */
  function sendFrame(payload) {
    if (!socket || socket.readyState !== 1) return false;
    try {
      socket.send(JSON.stringify(payload));
      return true;
    } catch (error) {
      log(`tunnel send failed: ${errorMessageOf(error)}`);
      return false;
    }
  }

  /**
   * Persist terminal server close/error into `deviceStore` and prevent further reconnects.
   * @param {{ terminalState: string, reason: string, minClientVersion?: string }} verdict
   */
  function applyTerminalVerdict(verdict) {
    if (!currentTarget) return;
    stoppedManually = true;
    connected = false;
    connecting = false;
    clearAllTimers();
    consecutiveAuthReject = { key: null, count: 0 };
    terminalState = verdict.terminalState;
    lastError = verdict.reason;

    if (verdict.terminalState === DEVICE_STATES.TOMBSTONE) {
      options.deviceStore.markTombstone({
        serverOrigin: currentTarget.serverOrigin,
        spaceId: currentTarget.spaceId,
        deviceId: currentTarget.deviceId,
        reason: verdict.reason === 'second-factor' ? 'second-factor' : 'revoked',
      });
    } else if (verdict.terminalState === DEVICE_STATES.STOPPED) {
      options.deviceStore.markStopped({
        serverOrigin: currentTarget.serverOrigin,
        spaceId: currentTarget.spaceId,
        minClientVersion: verdict.minClientVersion || pendingHelloError?.minClientVersion || '0.0.0',
      });
    } else if (verdict.terminalState === DEVICE_STATES.ORPHANED) {
      options.deviceStore.markOrphaned({
        serverOrigin: currentTarget.serverOrigin,
        spaceId: currentTarget.spaceId,
        reason: verdict.reason,
      });
    } else if (verdict.terminalState === DEVICE_STATES.BROKEN) {
      options.deviceStore.markBroken({
        serverOrigin: currentTarget.serverOrigin,
        spaceId: currentTarget.spaceId,
        reason: verdict.reason,
      });
    }
    emitState();
  }

  /** @param {{ sessionReplaced?: boolean }} [opts] */
  function scheduleReconnect(opts = {}) {
    clearReconnectTimer();
    if (stoppedManually || !currentTarget) return;
    const baseMs = opts.sessionReplaced ? sessionReplacedBaseReconnectMs : baseReconnectMs;
    const jitterRatio = opts.sessionReplaced ? 0.35 : 0.15;
    const exp = Math.min(maxReconnectMs, baseMs * (2 ** Math.min(10, reconnectAttempt)));
    const jitter = Math.floor(exp * jitterRatio * Math.max(0, Math.min(1, randomFn())));
    const delayMs = Math.min(maxReconnectMs + Math.floor(maxReconnectMs * jitterRatio), exp + jitter);
    reconnectAttempt += 1;
    const expectedGen = generation;
    reconnectTimer = setTimeout(() => {
      reconnectTimer = null;
      if (stoppedManually || expectedGen !== generation || !currentTarget) return;
      openSocket();
    }, delayMs);
    if (typeof reconnectTimer.unref === 'function') reconnectTimer.unref();
  }

  /** @param {Record<string, any>} frame */
  async function handleRpcRequestFrame(frame) {
    const rpcId = typeof frame.rpcId === 'string' ? frame.rpcId : '';
    try {
      const result = await options.dispatcher.dispatch(frame);
      if (rpcId) {
        sendFrame({ type: 'rpc.response', rpcId, ok: true, result });
      }
    } catch (error) {
      if (rpcId) {
        sendFrame({
          type: 'rpc.response',
          rpcId,
          ok: false,
          error: { code: errorCodeOf(error), message: errorMessageOf(error) },
        });
      }
    }
  }

  /** @param {any} rawData @param {any} ws @param {number} expectedGen */
  function handleIncomingData(rawData, ws, expectedGen) {
    const frame = decodeIncomingFrame(rawData);
    if (!frame) return;

    if (frame.type === 'device.hello_ack') {
      clearHelloAckTimer();
      consecutiveAuthReject = { key: null, count: 0 };
      const isReconnect = hasCompletedHandshake || reconnectAttempt > 0;
      hasCompletedHandshake = true;
      connected = true;
      connecting = false;
      reconnectAttempt = 0;
      terminalState = null;
      lastError = null;
      lastInboundAtMs = now();
      armLivenessWatchdog(ws, expectedGen);
      emitState();
      try {
        onHelloAck(frame, { isReconnect });
      } catch (error) {
        log(`tunnel hello_ack handler failed: ${errorMessageOf(error)}`);
      }
      return;
    }

    if (frame.type === 'account.profile_updated') {
      try {
        onAccountProfileUpdated(frame);
      } catch (error) {
        log(`tunnel account.profile_updated handler failed: ${errorMessageOf(error)}`);
      }
      return;
    }

    if (frame.type === 'account.subscription_updated') {
      try {
        onAccountSubscriptionUpdated(frame);
      } catch (error) {
        log(`tunnel account.subscription_updated handler failed: ${errorMessageOf(error)}`);
      }
      return;
    }

    if (frame.type === 'device.hello_error') {
      clearHelloAckTimer();
      pendingHelloError = {
        errorCode: typeof frame.code === 'string' ? frame.code : '',
        minClientVersion: typeof frame.minClientVersion === 'string' ? frame.minClientVersion : undefined,
        reason: typeof frame.message === 'string' ? frame.message : undefined,
      };
      if (isSessionReplacedDisconnect(0, pendingHelloError.reason || '', pendingHelloError.errorCode)) {
        lastError = 'session-replaced';
        return;
      }
      // Authoritative protocol frame `device.hello_error` is trusted immediately (including UNAUTHORIZED / DEVICE_NOT_FOUND).
      const verdict = classifyTerminalDisconnect(
        0,
        pendingHelloError.minClientVersion || pendingHelloError.reason || '',
        pendingHelloError.errorCode,
      );
      if (verdict) {
        if (pendingHelloError.minClientVersion) verdict.minClientVersion = pendingHelloError.minClientVersion;
        applyTerminalVerdict(verdict);
      }
      return;
    }

    if (frame.type === 'device.ping') {
      sendFrame(buildDevicePongFrame(frame, options.dispatcher.activeShellWork()));
      return;
    }

    if (frame.type === 'rpc.request') {
      void handleRpcRequestFrame(frame);
    }
  }

  function openSocket() {
    if (!currentTarget || stoppedManually) return;
    clearHelloAckTimer();
    clearLivenessTimers();
    const expectedGen = generation;
    const wsUrl = buildTunnelWebSocketUrl(currentTarget.serverOrigin);
    const headers = {
      'X-Wisle-Device-Id': currentTarget.deviceId,
      Authorization: `Device ${currentTarget.deviceSecret}`,
      'X-Wisle-Client-Version': currentTarget.clientVersion,
      'X-Wisle-Protocol-Version': PROTOCOL_VERSION,
    };
    connecting = true;
    connected = false;
    pendingHelloError = null;
    emitState();

    const ws = wsFactory(wsUrl, { headers, handshakeTimeout: handshakeTimeoutMs });
    socket = ws;

    const onOpen = () => {
      if (expectedGen !== generation || socket !== ws) return;
      enableSocketKeepAlive(ws);
      const trust = options.deviceTrust.load();
      sendFrame({
        type: 'device.hello',
        deviceId: currentTarget?.deviceId,
        deviceSecret: currentTarget?.deviceSecret,
        clientVersion: currentTarget?.clientVersion,
        protocolVersion: PROTOCOL_VERSION,
        trustMode: trust.effectiveMode,
        sealIntact: !trust.tamperDetected,
        capabilities: DEFAULT_CAPABILITIES,
      });
      armHelloAckTimer(ws, expectedGen);
    };

    const onMessage = (/** @type {any} */ arg) => {
      if (expectedGen !== generation || socket !== ws) return;
      markInboundActivity(ws, expectedGen);
      const data = arg && typeof arg === 'object' && 'data' in arg && !Buffer.isBuffer(arg) ? arg.data : arg;
      handleIncomingData(data, ws, expectedGen);
    };

    const onPong = () => {
      if (expectedGen !== generation || socket !== ws) return;
      markInboundActivity(ws, expectedGen);
    };

    const onPing = () => {
      if (expectedGen !== generation || socket !== ws) return;
      markInboundActivity(ws, expectedGen);
    };

    const onError = (/** @type {any} */ err) => {
      if (expectedGen !== generation || socket !== ws) return;
      lastError = errorMessageOf(err);
    };

    const onClose = (/** @type {any} */ codeOrEvent, /** @type {any} */ reasonArg) => {
      if (expectedGen !== generation || socket !== ws) return;
      clearHelloAckTimer();
      clearLivenessTimers();
      socket = null;
      connected = false;
      connecting = false;
      const code = typeof codeOrEvent === 'number'
        ? codeOrEvent
        : (codeOrEvent && typeof codeOrEvent.code === 'number' ? codeOrEvent.code : 1006);
      const reason = Buffer.isBuffer(reasonArg)
        ? reasonArg.toString('utf8')
        : (typeof reasonArg === 'string'
          ? reasonArg
          : (codeOrEvent && typeof codeOrEvent.reason === 'string' ? codeOrEvent.reason : ''));

      if (stoppedManually && terminalState) {
        emitState();
        return;
      }

      if (isSessionReplacedDisconnect(code, reason, pendingHelloError?.errorCode || '')) {
        consecutiveAuthReject = { key: null, count: 0 };
        terminalState = null;
        lastError = 'session-replaced';
        if (!stoppedManually) {
          scheduleReconnect({ sessionReplaced: true });
        }
        emitState();
        return;
      }

      const verdict = classifyTerminalDisconnect(code, reason, pendingHelloError?.errorCode || '');
      if (verdict) {
        if (pendingHelloError?.minClientVersion) verdict.minClientVersion = pendingHelloError.minClientVersion;
        if (verdict.immediate) {
          applyTerminalVerdict(verdict);
          return;
        }
        const key = verdict.rejectKey || verdict.reason;
        if (consecutiveAuthReject.key === key) {
          consecutiveAuthReject.count += 1;
        } else {
          consecutiveAuthReject = { key, count: 1 };
        }
        if (consecutiveAuthReject.count >= 2) {
          applyTerminalVerdict(verdict);
          return;
        }
        // Single raw 4001/4004 close without authoritative `device.hello_error`: allow 1 backoff retry.
        lastError = verdict.reason;
        if (!stoppedManually) {
          scheduleReconnect();
        }
        emitState();
        return;
      }

      consecutiveAuthReject = { key: null, count: 0 };
      if (!lastError && code !== 1000) {
        lastError = reason || `close-${code}`;
      }
      if (stoppedManually) {
        emitState();
        return;
      }
      scheduleReconnect();
      emitState();
    };

    if (typeof ws.on === 'function') {
      ws.on('open', onOpen);
      ws.on('message', onMessage);
      ws.on('pong', onPong);
      ws.on('ping', onPing);
      ws.on('error', onError);
      ws.on('close', onClose);
    } else if (typeof ws.addEventListener === 'function') {
      ws.addEventListener('open', onOpen);
      ws.addEventListener('message', onMessage);
      ws.addEventListener('error', onError);
      ws.addEventListener('close', onClose);
    }
  }

  /**
   * Start connecting outbound tunnel for a paired active device slot.
   * @param {{
   *   serverOrigin: string,
   *   spaceId: string,
   *   deviceId: string,
   *   deviceSecret: string,
   *   clientVersion?: string,
   * }} target
   */
  async function connect(target) {
    await stop({ keepDispatcher: true });
    currentTarget = {
      serverOrigin: normalizeServerOrigin(target.serverOrigin),
      spaceId: target.spaceId,
      deviceId: target.deviceId,
      deviceSecret: target.deviceSecret,
      clientVersion: target.clientVersion || '0.0.0',
    };
    stoppedManually = false;
    reconnectAttempt = 0;
    hasCompletedHandshake = false;
    consecutiveAuthReject = { key: null, count: 0 };
    terminalState = null;
    lastError = null;
    generation += 1;
    openSocket();
  }

  /**
   * Reset backoff, terminate any half-open or in-flight socket, and immediately reconnect.
   * Refuses to bypass terminal device states or manually stopped/unconfigured targets.
   * @returns {boolean} True if a reconnect attempt was initiated.
   */
  function forceReconnect() {
    if (!currentTarget || stoppedManually || terminalState) {
      return false;
    }
    generation += 1;
    clearAllTimers();
    const oldWs = socket;
    socket = null;
    connected = false;
    connecting = false;
    reconnectAttempt = 0;
    consecutiveAuthReject = { key: null, count: 0 };
    lastError = null;
    forceDisposeSocket(oldWs, 'force-reconnect');
    openSocket();
    return true;
  }

  /**
   * Disconnect cleanly and optionally stop local dev loops / port forwards.
   * @param {{ keepDispatcher?: boolean }} [stopOpts]
   */
  async function stop(stopOpts = {}) {
    generation += 1;
    stoppedManually = true;
    currentTarget = null;
    clearAllTimers();
    connected = false;
    connecting = false;
    reconnectAttempt = 0;
    consecutiveAuthReject = { key: null, count: 0 };
    terminalState = null;
    lastError = null;
    const ws = socket;
    socket = null;
    if (ws) {
      try {
        if (typeof ws.close === 'function') ws.close(1000, 'client-disconnect');
      } catch {
        // Closing already-terminated socket is harmless during shutdown.
      }
    }
    if (!stopOpts.keepDispatcher) {
      await options.dispatcher.dispose();
    }
    emitState();
  }

  /**
   * Broadcast an updated `.seal` trust state frame if tunnel is connected.
   */
  function notifyTrustStateChanged() {
    const trust = options.deviceTrust.load();
    sendFrame({
      type: 'device.trust_state',
      trustMode: trust.effectiveMode,
      sealIntact: !trust.tamperDetected,
    });
  }

  return {
    connect,
    forceReconnect,
    stop,
    notifyTrustStateChanged,
    getState: () => ({
      ...buildStateSnapshot(),
      lastInboundAtMs,
      activeTasks: options.dispatcher.activeShellWork(),
    }),
  };
}

module.exports = {
  createTunnelClient,
  defaultWebSocketFactory,
};
