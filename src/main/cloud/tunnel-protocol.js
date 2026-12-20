'use strict';

/**
 * Pure protocol framing, close classification, socket keepalive, and option
 * normalization helpers for `tunnel-client.js`.
 */

const wsPkg = require('ws');
const { DEVICE_STATES } = require('./device-store');
const { isPlainObject, normalizeServerOrigin } = require('./crypto-envelope');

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
const DEFAULT_MAX_IN_FLIGHT_RPCS = 32;
const DEFAULT_CAPABILITIES = Object.freeze([
  'worktree',
  'handoff',
  'dev-loop',
  'ports',
  'fs',
  'subprocess',
]);

const noop = () => {};

/** @param {unknown} value @param {number} fallback */
function positiveFiniteOr(value, fallback) {
  return Number.isFinite(value) && Number(value) > 0 ? Number(value) : fallback;
}

/** @param {unknown} value @param {number} fallback */
function nonNegativeOrDisable(value, fallback) {
  return value === 0 ? 0 : positiveFiniteOr(value, fallback);
}

/**
 * @template {Function} T
 * @param {unknown} fn
 * @param {T} fallback
 * @returns {T}
 */
function fnOrDefault(fn, fallback) {
  return typeof fn === 'function' ? /** @type {T} */ (fn) : fallback;
}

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
  const handshakeTimeout = positiveFiniteOr(wsOptions?.handshakeTimeout, DEFAULT_HANDSHAKE_TIMEOUT_MS);
  const keepAliveMs = positiveFiniteOr(wsOptions?.keepAliveMs, DEFAULT_TCP_KEEPALIVE_MS);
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
 * Normalize `createTunnelClient` options into concrete timings and callbacks.
 * @param {Record<string, any>} options
 * @returns {{
 *   wsFactory: (url: string, opts: { headers: Record<string, string>, handshakeTimeout?: number }) => any,
 *   baseReconnectMs: number,
 *   maxReconnectMs: number,
 *   sessionReplacedBaseReconnectMs: number,
 *   handshakeTimeoutMs: number,
 *   helloAckTimeoutMs: number,
 *   livenessIdleMs: number,
 *   pongTimeoutMs: number,
 *   maxInFlightRpcs: number,
 *   randomFn: () => number,
 *   now: () => number,
 *   onStateChanged: (snapshot: {
 *     connected: boolean,
 *     connecting: boolean,
 *     terminalState: string | null,
 *     lastError: string | null,
 *     tunnelConnected: boolean,
 *     tunnelState: 'connected' | 'connecting' | 'reconnecting' | 'disconnected',
 *     tunnelError: string,
 *     tunnelReconnectAttempt: number,
 *   }) => void,
 *   onHelloAck: (frame: Record<string, any>, meta: { isReconnect: boolean, partitionKey?: string | null }) => void,
 *   onAccountProfileUpdated: (frame: Record<string, any>) => void,
 *   onAccountSubscriptionUpdated: (frame: Record<string, any>) => void,
 *   onAccountRemoteRevoked: (frame: Record<string, any>) => void,
 *   log: (line: string) => void,
 * }}
 */
function normalizeTunnelClientOptions(options) {
  const hasExplicitBaseReconnect = Number.isFinite(options.baseReconnectMs) && Number(options.baseReconnectMs) > 0;
  const baseReconnectMs = hasExplicitBaseReconnect
    ? Number(options.baseReconnectMs)
    : DEFAULT_BASE_RECONNECT_MS;
  const maxReconnectMs = Number.isFinite(options.maxReconnectMs) && Number(options.maxReconnectMs) >= baseReconnectMs
    ? Number(options.maxReconnectMs)
    : DEFAULT_MAX_RECONNECT_MS;
  const defaultSessionReplaced = hasExplicitBaseReconnect
    ? Math.min(maxReconnectMs, baseReconnectMs * 2)
    : Math.min(maxReconnectMs, DEFAULT_SESSION_REPLACED_BASE_RECONNECT_MS);

  return {
    wsFactory: fnOrDefault(options.webSocketFactory, defaultWebSocketFactory),
    baseReconnectMs,
    maxReconnectMs,
    sessionReplacedBaseReconnectMs: positiveFiniteOr(options.sessionReplacedBaseReconnectMs, defaultSessionReplaced),
    handshakeTimeoutMs: positiveFiniteOr(options.handshakeTimeoutMs, DEFAULT_HANDSHAKE_TIMEOUT_MS),
    helloAckTimeoutMs: nonNegativeOrDisable(options.helloAckTimeoutMs, DEFAULT_HELLO_ACK_TIMEOUT_MS),
    livenessIdleMs: nonNegativeOrDisable(options.livenessIdleMs, DEFAULT_LIVENESS_IDLE_MS),
    pongTimeoutMs: positiveFiniteOr(options.pongTimeoutMs, DEFAULT_PONG_TIMEOUT_MS),
    maxInFlightRpcs: Number.isInteger(options.maxInFlightRpcs) && Number(options.maxInFlightRpcs) > 0
      ? Number(options.maxInFlightRpcs)
      : DEFAULT_MAX_IN_FLIGHT_RPCS,
    randomFn: fnOrDefault(options.randomFn, () => Math.random()),
    now: fnOrDefault(options.now, () => Date.now()),
    onStateChanged: fnOrDefault(options.onStateChanged, noop),
    onHelloAck: fnOrDefault(options.onHelloAck, noop),
    onAccountProfileUpdated: fnOrDefault(options.onAccountProfileUpdated, noop),
    onAccountSubscriptionUpdated: fnOrDefault(options.onAccountSubscriptionUpdated, noop),
    onAccountRemoteRevoked: fnOrDefault(options.onAccountRemoteRevoked, noop),
    log: fnOrDefault(options.log, noop),
  };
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
 * Normalize Node `ws` `(code, reasonBuffer)` or DOM `CloseEvent` arguments into `{ code, reason }`.
 * @param {any} codeOrEvent
 * @param {any} reasonArg
 * @returns {{ code: number, reason: string }}
 */
function parseCloseEvent(codeOrEvent, reasonArg) {
  let code = 1006;
  if (typeof codeOrEvent === 'number') code = codeOrEvent;
  else if (codeOrEvent && typeof codeOrEvent.code === 'number') code = codeOrEvent.code;

  let reason = '';
  if (Buffer.isBuffer(reasonArg)) reason = reasonArg.toString('utf8');
  else if (typeof reasonArg === 'string') reason = reasonArg;
  else if (codeOrEvent && typeof codeOrEvent.reason === 'string') reason = codeOrEvent.reason;

  return { code, reason };
}

/**
 * Compute exponential backoff + jitter reconnect delay in milliseconds.
 * @param {{
 *   sessionReplaced: boolean,
 *   sessionReplacedBaseReconnectMs: number,
 *   baseReconnectMs: number,
 *   maxReconnectMs: number,
 *   reconnectAttempt: number,
 *   randomFn: () => number,
 * }} params
 */
function computeReconnectDelayMs({
  sessionReplaced,
  sessionReplacedBaseReconnectMs,
  baseReconnectMs,
  maxReconnectMs,
  reconnectAttempt,
  randomFn,
}) {
  const baseMs = sessionReplaced ? sessionReplacedBaseReconnectMs : baseReconnectMs;
  const jitterRatio = sessionReplaced ? 0.35 : 0.15;
  const exp = Math.min(maxReconnectMs, baseMs * (2 ** Math.min(10, reconnectAttempt)));
  const jitter = Math.floor(exp * jitterRatio * Math.max(0, Math.min(1, randomFn())));
  return Math.min(maxReconnectMs + Math.floor(maxReconnectMs * jitterRatio), exp + jitter);
}

/**
 * Persist terminal server close/error verdict into `deviceStore`.
 * @param {{ markTombstone: (opts: any) => any, markStopped: (opts: any) => any, markOrphaned: (opts: any) => any, markBroken: (opts: any) => any }} deviceStore
 * @param {{ serverOrigin: string, spaceId: string, deviceId: string }} target
 * @param {{ terminalState: string, reason: string, minClientVersion?: string }} verdict
 * @param {{ minClientVersion?: string } | null} pendingHelloError
 */
function persistTerminalDeviceState(deviceStore, target, verdict, pendingHelloError) {
  if (verdict.terminalState === DEVICE_STATES.TOMBSTONE) {
    deviceStore.markTombstone({
      serverOrigin: target.serverOrigin,
      spaceId: target.spaceId,
      deviceId: target.deviceId,
      reason: verdict.reason === 'second-factor' ? 'second-factor' : 'revoked',
    });
  } else if (verdict.terminalState === DEVICE_STATES.STOPPED) {
    deviceStore.markStopped({
      serverOrigin: target.serverOrigin,
      spaceId: target.spaceId,
      minClientVersion: verdict.minClientVersion || pendingHelloError?.minClientVersion || '0.0.0',
    });
  } else if (verdict.terminalState === DEVICE_STATES.ORPHANED) {
    deviceStore.markOrphaned({
      serverOrigin: target.serverOrigin,
      spaceId: target.spaceId,
      reason: verdict.reason,
    });
  } else if (verdict.terminalState === DEVICE_STATES.BROKEN) {
    deviceStore.markBroken({
      serverOrigin: target.serverOrigin,
      spaceId: target.spaceId,
      reason: verdict.reason,
    });
  }
}

/**
 * Attach event listeners to either a Node `ws` emitter or a DOM-like WebSocket.
 * @param {any} ws
 * @param {{ onOpen: () => void, onMessage: (arg: any) => void, onPong: () => void, onPing: () => void, onError: (err: any) => void, onClose: (codeOrEvent: any, reasonArg?: any) => void }} handlers
 */
function attachSocketListeners(ws, handlers) {
  if (typeof ws.on === 'function') {
    ws.on('open', handlers.onOpen);
    ws.on('message', handlers.onMessage);
    ws.on('pong', handlers.onPong);
    ws.on('ping', handlers.onPing);
    ws.on('error', handlers.onError);
    ws.on('close', handlers.onClose);
  } else if (typeof ws.addEventListener === 'function') {
    ws.addEventListener('open', handlers.onOpen);
    ws.addEventListener('message', handlers.onMessage);
    ws.addEventListener('error', handlers.onError);
    ws.addEventListener('close', handlers.onClose);
  }
}

module.exports = {
  PROTOCOL_VERSION,
  DEFAULT_CAPABILITIES,
  buildTunnelWebSocketUrl,
  enableSocketKeepAlive,
  defaultWebSocketFactory,
  normalizeTunnelClientOptions,
  isSessionReplacedDisconnect,
  classifyTerminalDisconnect,
  buildDevicePongFrame,
  decodeIncomingFrame,
  parseCloseEvent,
  computeReconnectDelayMs,
  persistTerminalDeviceState,
  attachSocketListeners,
};
