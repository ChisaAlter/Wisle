'use strict';

/**
 * Shared Electron Main loopback `/api/remote.mux` WebSocket owner & stream multiplexer.
 *
 * Harness (`packages/host/authentication-token/src/index.ts:142-152`) rejects a second
 * `/api/remote.mux` WebSocket from the same API peer with `409 Conflict`. Both
 * `approval-monitor` and `cloud-share-bridge` mount onto this single loopback connection:
 * - Shared durable streams (`$events`, `session/control`, `workspace/follow`, `sessionStatus/follow`)
 *   fan out from ONE logical stream per endpoint and auto-resubscribe on reconnect.
 * - On-demand streams (`session/follow`, etc.) open/cancel dedicated streamIds on the same socket.
 */

const WebSocket = require('ws');
const { constantTimeEqual } = require('../../shared/secret');

const DEFAULT_RECONNECT_DELAYS_MS = Object.freeze([500, 1000, 2000, 5000, 10000]);

/** @param {unknown} value @returns {value is Record<string, any>} */
function isRecord(value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

/** @param {unknown} value @returns {string} */
function nonEmptyString(value) {
  return typeof value === 'string' ? value.trim() : '';
}

/** @param {string} origin @returns {string} */
function muxUrlForOrigin(origin) {
  const url = new URL(origin);
  url.protocol = url.protocol === 'https:' ? 'wss:' : 'ws:';
  url.pathname = '/api/remote.mux';
  url.search = '';
  url.hash = '';
  return url.toString();
}

/**
 * @param {object} [options]
 * @param {typeof WebSocket | any} [options.WebSocketImpl]
 * @param {(message: string) => void} [options.log]
 * @param {readonly number[]} [options.reconnectDelaysMs]
 */
function createSharedLoopbackMux(options = {}) {
  const WebSocketCtor = options.WebSocketImpl || WebSocket;
  const log = typeof options.log === 'function' ? options.log : () => {};
  const reconnectDelaysMs = Array.isArray(options.reconnectDelaysMs) && options.reconnectDelaysMs.length > 0
    ? options.reconnectDelaysMs
    : DEFAULT_RECONNECT_DELAYS_MS;

  /**
   * Durable shared streams keyed by `endpoint` (e.g. `$events`, `workspace/follow`).
   * @type {Map<string, {
   *   endpoint: string,
   *   payload: Record<string, unknown>,
   *   streamId: string | null,
   *   readyFrame: Record<string, any> | null,
   *   baselineFrame: Record<string, any> | null,
   *   listeners: Set<{ onItem?: (value: Record<string, any>) => void, onError?: (err: any) => void, onEnd?: () => void, onDisconnect?: () => void }>,
   * }>}
   */
  const sharedStreams = new Map();

  /**
   * Dedicated on-demand streams keyed by `streamId` (e.g. `session/follow`).
   * @type {Map<string, {
   *   streamId: string,
   *   endpoint: string,
   *   payload: Record<string, unknown>,
   *   opened: boolean,
   *   onItem?: (value: any) => void,
   *   onError?: (err: any) => void,
   *   onEnd?: () => void,
   *   onClose?: (reason: string) => void,
   * }>}
   */
  const directStreams = new Map();

  /** @type {Map<string, string>} Maps active `streamId -> sharedEndpoint`. */
  const sharedStreamIdToEndpoint = new Map();

  let generation = 0;
  let reconnectAttempt = 0;
  let streamSeq = 0;
  let disposed = false;
  let activeOrigin = '';
  let activeCookie = '';
  let eventClientId = '';
  let socketOpen = false;
  /** @type {any} */
  let socket = null;
  /** @type {ReturnType<typeof setTimeout> | null} */
  let reconnectTimer = null;

  function clearReconnectTimer() {
    if (reconnectTimer !== null) {
      clearTimeout(reconnectTimer);
      reconnectTimer = null;
    }
  }

  /** @param {Record<string, unknown>} frame @returns {boolean} */
  function sendFrame(frame) {
    if (!socket || !socketOpen) return false;
    try {
      socket.send(JSON.stringify(frame));
      return true;
    } catch (error) {
      log(`[shared-mux] send failed: ${error instanceof Error ? error.message : String(error)}`);
      return false;
    }
  }

  /** @param {{ endpoint: string, payload: Record<string, unknown>, streamId: string | null }} entry */
  function openSharedStreamOnSocket(entry) {
    if (!socket || !socketOpen || entry.streamId) return;
    const prefix = entry.endpoint === '$events' ? 'approval-events' : `shared-${entry.endpoint.replace(/[^a-zA-Z0-9_-]/g, '_')}`;
    const streamId = `${prefix}-${++streamSeq}`;
    entry.streamId = streamId;
    sharedStreamIdToEndpoint.set(streamId, entry.endpoint);
    if (!sendFrame({ type: 'open', streamId, endpoint: entry.endpoint, payload: entry.payload })) {
      sharedStreamIdToEndpoint.delete(streamId);
      entry.streamId = null;
    }
  }

  /** @param {{ streamId: string, endpoint: string, payload: Record<string, unknown>, opened: boolean }} entry */
  function openDirectStreamOnSocket(entry) {
    if (!socket || !socketOpen || entry.opened) return;
    entry.opened = sendFrame({ type: 'open', streamId: entry.streamId, endpoint: entry.endpoint, payload: entry.payload });
  }

  /** @param {string} reason */
  function notifyStreamsDisconnected(reason) {
    sharedStreamIdToEndpoint.clear();
    for (const entry of sharedStreams.values()) {
      entry.streamId = null;
      entry.readyFrame = null;
      entry.baselineFrame = null;
      for (const listener of [...entry.listeners]) {
        try { listener.onDisconnect?.(); } catch { /* isolate subscriber */ }
      }
    }
    const activeDirect = [...directStreams.values()];
    directStreams.clear();
    for (const entry of activeDirect) {
      try { entry.onClose?.(reason); } catch { /* isolate subscriber */ }
    }
  }

  function closeSocketOnly() {
    const current = socket;
    socket = null;
    socketOpen = false;
    eventClientId = '';
    if (!current) return;
    try {
      if (typeof current.terminate === 'function') current.terminate();
      else if (typeof current.close === 'function') current.close();
    } catch {
      // Closing already closed socket is harmless.
    }
  }

  /** @param {number} gen */
  function scheduleReconnect(gen) {
    if (disposed || gen !== generation || !activeOrigin || reconnectTimer !== null) return;
    if (sharedStreams.size === 0 && directStreams.size === 0) return;
    const delay = reconnectDelaysMs[Math.min(reconnectAttempt, reconnectDelaysMs.length - 1)];
    reconnectAttempt += 1;
    reconnectTimer = setTimeout(() => {
      reconnectTimer = null;
      if (!disposed && gen === generation && activeOrigin) openSocket(gen);
    }, delay);
    reconnectTimer.unref?.();
  }

  /** @param {Set<Record<string, any>>} listeners @param {'onItem' | 'onError' | 'onEnd'} hook @param {any} [arg] */
  function notifyEntryListeners(listeners, hook, arg) {
    for (const listener of [...listeners]) {
      try { listener[hook]?.(arg); } catch { /* isolate subscriber */ }
    }
  }

  /** @param {string} endpoint @param {Record<string, any>} entry @param {Record<string, any>} value */
  function handleSharedItemFrame(endpoint, entry, value) {
    if (endpoint === '$events' && value.type === 'ready' && typeof value.clientId === 'string') {
      eventClientId = value.clientId;
      entry.readyFrame = value;
    } else if (value.type === 'baseline') {
      entry.baselineFrame = value;
    }
    notifyEntryListeners(entry.listeners, 'onItem', value);
  }

  /** @param {Record<string, any>} parsed */
  function dispatchSharedFrame(parsed) {
    const endpoint = sharedStreamIdToEndpoint.get(String(parsed.streamId || ''));
    if (!endpoint) return false;
    const entry = sharedStreams.get(endpoint);
    if (!entry) return true;
    if (parsed.type === 'item' && isRecord(parsed.value)) {
      handleSharedItemFrame(endpoint, entry, parsed.value);
    } else if (parsed.type === 'error') {
      notifyEntryListeners(entry.listeners, 'onError', parsed.error || { code: 'mux/error', message: 'stream error' });
    } else if (parsed.type === 'end') {
      sharedStreamIdToEndpoint.delete(String(parsed.streamId));
      entry.streamId = null;
      notifyEntryListeners(entry.listeners, 'onEnd');
    }
    return true;
  }

  /** @param {Record<string, any>} parsed */
  function dispatchDirectFrame(parsed) {
    const streamId = typeof parsed.streamId === 'string' ? parsed.streamId : '';
    const entry = directStreams.get(streamId);
    if (!entry) return false;
    if (parsed.type === 'item') {
      try { entry.onItem?.(parsed.value); } catch { /* isolate */ }
      return true;
    }
    if (parsed.type === 'error') {
      directStreams.delete(streamId);
      try { entry.onError?.(parsed.error || { code: 'mux/error', message: 'stream error' }); } catch { /* isolate */ }
      return true;
    }
    if (parsed.type === 'end') {
      directStreams.delete(streamId);
      try { entry.onEnd?.(); } catch { /* isolate */ }
      return true;
    }
    return false;
  }

  /** @param {number} gen */
  function openSocket(gen) {
    closeSocketOnly();
    if (disposed || gen !== generation || !activeOrigin) return;
    /** @type {Record<string, string>} */
    const headers = { origin: activeOrigin };
    if (activeCookie) headers.cookie = activeCookie;
    let ws;
    try {
      ws = new WebSocketCtor(muxUrlForOrigin(activeOrigin), { headers });
    } catch (error) {
      log(`[shared-mux] mux connect failed: ${error instanceof Error ? error.message : String(error)}`);
      scheduleReconnect(gen);
      return;
    }
    socket = ws;
    ws.on('open', () => {
      if (gen !== generation || socket !== ws) return;
      socketOpen = true;
      reconnectAttempt = 0;
      for (const entry of sharedStreams.values()) openSharedStreamOnSocket(entry);
      for (const entry of directStreams.values()) openDirectStreamOnSocket(entry);
    });
    ws.on('message', (/** @type {any} */ raw) => {
      if (gen !== generation || socket !== ws) return;
      let parsed;
      try { parsed = JSON.parse(typeof raw === 'string' ? raw : raw.toString('utf8')); } catch { return; }
      if (!isRecord(parsed)) return;
      if (!dispatchSharedFrame(parsed)) dispatchDirectFrame(parsed);
    });
    ws.on('error', (/** @type {any} */ error) => {
      if (gen !== generation || socket !== ws) return;
      log(`[shared-mux] mux error: ${error instanceof Error ? error.message : String(error)}`);
    });
    ws.on('close', () => {
      if (gen !== generation || socket !== ws) return;
      socket = null;
      socketOpen = false;
      eventClientId = '';
      notifyStreamsDisconnected('socket-closed');
      scheduleReconnect(gen);
    });
  }

  /** @param {string} origin @param {string} [cookie] */
  function connect(origin, cookie = '') {
    if (disposed) return;
    const nextOrigin = nonEmptyString(origin);
    const nextCookie = typeof cookie === 'string' ? cookie : '';
    if (!nextOrigin) { disconnect(); return; }
    if (nextOrigin === activeOrigin && constantTimeEqual(nextCookie, activeCookie) && socket) return;
    generation += 1;
    clearReconnectTimer();
    closeSocketOnly();
    notifyStreamsDisconnected('reconfigured');
    activeOrigin = nextOrigin;
    activeCookie = nextCookie;
    reconnectAttempt = 0;
    if (sharedStreams.size > 0 || directStreams.size > 0) {
      openSocket(generation);
    }
  }

  function disconnect() {
    generation += 1;
    clearReconnectTimer();
    closeSocketOnly();
    notifyStreamsDisconnected('disconnected');
    activeOrigin = '';
    activeCookie = '';
    reconnectAttempt = 0;
  }

  /** @param {Record<string, any>} entry @param {Record<string, any>} listener @param {boolean} replay */
  function replayCachedSharedFrames(entry, listener, replay) {
    if (!replay) return;
    if (entry.readyFrame) {
      try { listener.onItem?.(entry.readyFrame); } catch { /* isolate */ }
    }
    if (entry.baselineFrame) {
      try { listener.onItem?.(entry.baselineFrame); } catch { /* isolate */ }
    }
  }

  /** @param {any} entry */
  function ensureSharedStreamConnected(entry) {
    if (!activeOrigin || disposed) return;
    if (!socket && reconnectTimer === null) {
      openSocket(generation);
    } else if (socketOpen && !entry.streamId) {
      openSharedStreamOnSocket(entry);
    }
  }

  /** @param {string} cleanEndpoint @param {Record<string, any>} listener */
  function removeSharedListener(cleanEndpoint, listener) {
    const cur = sharedStreams.get(cleanEndpoint);
    if (!cur) return;
    cur.listeners.delete(listener);
    if (cur.listeners.size > 0) return;
    if (cur.streamId) {
      sendFrame({ type: 'cancel', streamId: cur.streamId });
      sharedStreamIdToEndpoint.delete(cur.streamId);
      cur.streamId = null;
    }
    sharedStreams.delete(cleanEndpoint);
  }

  /**
   * Subscribe to a shared durable logical stream (e.g. `$events`, `workspace/follow`,
   * `session/control`, `sessionStatus/follow`) multiplexed on the single WS.
   * @param {string} endpoint
   * @param {{
   *   payload?: Record<string, unknown>,
   *   replayCached?: boolean,
   *   onItem?: (value: Record<string, any>) => void,
   *   onError?: (err: any) => void,
   *   onEnd?: () => void,
   *   onDisconnect?: () => void,
   * }} subscriber
   * @returns {() => void} Unsubscribe callback
   */
  function subscribeSharedStream(endpoint, subscriber) {
    const cleanEndpoint = nonEmptyString(endpoint);
    if (!cleanEndpoint) throw new Error('Shared mux endpoint is required');
    let entry = sharedStreams.get(cleanEndpoint);
    if (!entry) {
      entry = {
        endpoint: cleanEndpoint,
        payload: isRecord(subscriber?.payload) ? subscriber.payload : { args: {} },
        streamId: null, readyFrame: null, baselineFrame: null, listeners: new Set(),
      };
      sharedStreams.set(cleanEndpoint, entry);
    }
    const listener = {
      onItem: subscriber?.onItem, onError: subscriber?.onError,
      onEnd: subscriber?.onEnd, onDisconnect: subscriber?.onDisconnect,
    };
    entry.listeners.add(listener);
    replayCachedSharedFrames(entry, listener, subscriber?.replayCached !== false);
    ensureSharedStreamConnected(entry);

    let unsubscribed = false;
    return () => {
      if (unsubscribed) return;
      unsubscribed = true;
      removeSharedListener(cleanEndpoint, listener);
    };
  }

  /**
   * Open an on-demand logical stream (such as `session/follow`) on the SAME loopback WS.
   * @param {{
   *   endpoint: string,
   *   payload?: Record<string, unknown>,
   *   onItem?: (value: any) => void,
   *   onError?: (err: any) => void,
   *   onEnd?: () => void,
   *   onClose?: (reason: string) => void,
   * }} opts
   * @returns {{ streamId: string, cancel: () => void }}
   */
  function openStream(opts) {
    const endpoint = nonEmptyString(opts?.endpoint);
    if (!endpoint) throw new Error('openStream requires endpoint');
    if (disposed || !activeOrigin) {
      throw new Error('Shared loopback mux is not connected');
    }
    const streamId = `mux-${endpoint.replace(/[^a-zA-Z0-9_-]/g, '_')}-${++streamSeq}`;
    const entry = {
      streamId,
      endpoint,
      payload: isRecord(opts.payload) ? opts.payload : { args: {} },
      opened: false,
      onItem: opts.onItem,
      onError: opts.onError,
      onEnd: opts.onEnd,
      onClose: opts.onClose,
    };
    directStreams.set(streamId, entry);
    if (!socket && reconnectTimer === null) {
      openSocket(generation);
    } else if (socketOpen) {
      openDirectStreamOnSocket(entry);
    }
    let cancelled = false;
    return {
      streamId,
      cancel: () => {
        if (cancelled) return;
        cancelled = true;
        if (!directStreams.delete(streamId)) return;
        if (entry.opened) sendFrame({ type: 'cancel', streamId });
      },
    };
  }

  function dispose() {
    disposed = true;
    sharedStreams.clear();
    sharedStreamIdToEndpoint.clear();
    disconnect();
  }

  return {
    connect,
    disconnect,
    dispose,
    subscribeSharedStream,
    openStream,
    getOrigin: () => activeOrigin,
    getCookie: () => activeCookie,
    getClientId: () => eventClientId,
    isConnected: () => Boolean(socket && socketOpen),
    getActiveDirectStreamCount: () => directStreams.size,
  };
}

/** @type {ReturnType<typeof createSharedLoopbackMux> | null} */
let defaultSharedMux = null;

/** Process-wide shared loopback `/api/remote.mux` singleton used inside Electron Main. */
function getSharedLoopbackMux() {
  if (!defaultSharedMux) defaultSharedMux = createSharedLoopbackMux();
  return defaultSharedMux;
}

module.exports = {
  createSharedLoopbackMux,
  getSharedLoopbackMux,
};
