'use strict';

const { constantTimeEqual } = require('../../shared/secret');
const { createCloudError, errorCodeOf, errorMessageOf, normalizeServerOrigin } = require('./crypto-envelope');
const {
  PROTOCOL_VERSION, DEFAULT_CAPABILITIES, DEFAULT_GOING_OFFLINE_FLUSH_MS,
  attachSocketListeners, buildCloudShareFrame, buildDevicePongFrame, buildGoingOfflineFrame,
  buildTargetMeta, buildTunnelWebSocketUrl, classifyTerminalDisconnect, computeReconnectDelayMs,
  decodeIncomingFrame, defaultWebSocketFactory, enableSocketKeepAlive, isCredentialRevokedFrame,
  isSessionReplacedDisconnect, isStreamFrame, normalizeCloudShareConfig, normalizeTunnelClientOptions,
  parseCloseEvent, persistTerminalDeviceState, sendJsonFrameWithFlush,
} = require('./tunnel-protocol');
const { buildTunnelPool, computeTargetPartitionKey } = require('./tunnel-pool');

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
 *   maxInFlightRpcs?: number,
 *   randomFn?: () => number,
 *   now?: () => number,
 *   onStateChanged?: (snapshot: Record<string, any>) => void,
 *   onHelloAck?: (frame: Record<string, any>, meta: { isReconnect: boolean, partitionKey: string | null }) => void,
 *   onAccountProfileUpdated?: (frame: Record<string, any>) => void,
 *   onAccountSubscriptionUpdated?: (frame: Record<string, any>) => void,
 *   onAccountRemoteRevoked?: (frame: Record<string, any>) => void,
 *   onStreamFrame?: (frame: Record<string, any>, meta: Record<string, any>) => void,
 *   onCredentialRevoked?: (frame: Record<string, any>, meta: Record<string, any>) => void,
 *   onTunnelFrame?: (frame: Record<string, any>, meta: Record<string, any>) => void,
 *   onDisconnected?: (meta: Record<string, any>) => void,
 *   onTerminalState?: (verdict: Record<string, any>, meta: Record<string, any>) => void,
 *   log?: (line: string) => void,
 * }} options
 */
function createTunnelClient(options) {
  if (!options || !options.dispatcher || !options.deviceStore || !options.deviceTrust) {
    throw createCloudError('VALIDATION_ERROR', 'createTunnelClient requires dispatcher, deviceStore, and deviceTrust');
  }

  const {
    wsFactory, baseReconnectMs, maxReconnectMs, sessionReplacedBaseReconnectMs,
    handshakeTimeoutMs, helloAckTimeoutMs, livenessIdleMs, pongTimeoutMs,
    maxInFlightRpcs, randomFn, now, onStateChanged, onHelloAck,
    onAccountProfileUpdated, onAccountSubscriptionUpdated, onAccountRemoteRevoked,
    onStreamFrame, onCredentialRevoked, onTunnelFrame, onDisconnected, onTerminalState, log,
  } = normalizeTunnelClientOptions(options);

  /** @type {{ serverOrigin: string, subject: string, spaceId: string, deviceId: string, deviceSecret: string, clientVersion: string, partitionKey: string } | null} */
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
  let inFlightRpcs = 0;
  /** @type {number | null} */
  let lastDisconnectedAtMs = null;
  /** @type {string | null} */
  let terminalState = null;
  /** @type {string | null} */
  let lastError = null;
  /** @type {{ minClientVersion?: string, errorCode?: string, reason?: string } | null} */
  let pendingHelloError = null;
  /** @type {{ key: string | null, count: number }} */
  let consecutiveAuthReject = { key: null, count: 0 };
  let accountRemoteEnabled = false;
  /** @type {{ enabled: boolean, machineId: string | null, shareCapabilities?: string[] } | null} */
  let cloudShareConfig = null;
  /** @type {Set<(frame: Record<string, any>, meta: Record<string, any>) => void>} */
  const frameListeners = new Set();
  /** @type {Set<(meta: Record<string, any>) => void>} */
  const disconnectListeners = new Set();

  /** @param {string} reason */
  function emitDisconnected(reason) {
    const meta = { ...buildTargetMeta(currentTarget), reason };
    invokeSafeCallback('disconnected', () => onDisconnected(meta));
    for (const fn of [...disconnectListeners]) invokeSafeCallback('disconnect-listener', () => fn(meta));
  }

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
      stoppedManually,
      terminalState,
      lastError,
      tunnelConnected: Boolean(connected),
      tunnelState: computeTunnelState(),
      tunnelError: lastError ? String(lastError) : '',
      tunnelReconnectAttempt: reconnectAttempt,
      lastDisconnectedAtMs,
      inFlightRpcs,
      partitionKey: currentTarget?.partitionKey || null,
      spaceId: currentTarget?.spaceId || null,
      deviceId: currentTarget?.deviceId || null,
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
    const wasConnected = connected;
    clearHelloAckTimer();
    clearLivenessTimers();
    socket = null;
    connected = false;
    connecting = false;
    lastDisconnectedAtMs = now();
    lastError = reason;
    forceDisposeSocket(ws, reason);
    if (wasConnected) emitDisconnected(reason);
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

  /**
   * Send a frame ONLY on the exact bound socket & generation so late async completions
   * never bleed into a newer reconnected or switched WebSocket.
   * @param {any} targetWs
   * @param {number} expectedGen
   * @param {Record<string, any>} payload
   * @returns {boolean}
   */
  function sendFrameOnSocket(targetWs, expectedGen, payload) {
    if (!targetWs || targetWs !== socket || expectedGen !== generation || targetWs.readyState !== 1) {
      return false;
    }
    try {
      targetWs.send(JSON.stringify(payload));
      return true;
    } catch (error) {
      log(`tunnel send failed: ${errorMessageOf(error)}`);
      return false;
    }
  }

  /** @param {Record<string, any>} payload */
  function sendFrame(payload) { return sendFrameOnSocket(socket, generation, payload); }

  /** @param {Record<string, any>} payload @param {number} [timeoutMs] */
  function sendFrameWithFlush(payload, timeoutMs = DEFAULT_GOING_OFFLINE_FLUSH_MS) {
    return sendJsonFrameWithFlush(socket, payload, timeoutMs, log);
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
    lastDisconnectedAtMs = now();
    terminalState = verdict.terminalState;
    lastError = verdict.reason;
    persistTerminalDeviceState(options.deviceStore, currentTarget, verdict, pendingHelloError);
    invokeSafeCallback('terminal-state', () => onTerminalState(verdict, buildTargetMeta(currentTarget)));
    emitState();
  }

  /** @param {{ sessionReplaced?: boolean }} [opts] */
  function scheduleReconnect(opts = {}) {
    clearReconnectTimer();
    if (stoppedManually || !currentTarget) return;
    const delayMs = computeReconnectDelayMs({
      sessionReplaced: Boolean(opts.sessionReplaced),
      sessionReplacedBaseReconnectMs,
      baseReconnectMs,
      maxReconnectMs,
      reconnectAttempt,
      randomFn,
    });
    reconnectAttempt += 1;
    const expectedGen = generation;
    reconnectTimer = setTimeout(() => {
      reconnectTimer = null;
      if (stoppedManually || expectedGen !== generation || !currentTarget) return;
      openSocket();
    }, delayMs);
    if (typeof reconnectTimer.unref === 'function') reconnectTimer.unref();
  }

  /** @param {string} label @param {() => void} fn */
  function invokeSafeCallback(label, fn) {
    try {
      fn();
    } catch (error) {
      log(`tunnel ${label} handler failed: ${errorMessageOf(error)}`);
    }
  }

  /** @param {Record<string, any>} frame @param {any} ws @param {number} expectedGen */
  function handleHelloAckFrame(frame, ws, expectedGen) {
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
    if (accountRemoteEnabled) {
      sendFrameOnSocket(ws, expectedGen, { type: 'device.account_remote', enabled: true });
    }
    if (cloudShareConfig) {
      sendFrameOnSocket(ws, expectedGen, buildCloudShareFrame(cloudShareConfig));
    }
    emitState();
    invokeSafeCallback('hello_ack', () => onHelloAck(frame, {
      isReconnect,
      ...buildTargetMeta(currentTarget),
    }));
  }

  /** @param {Record<string, any>} frame */
  function handleHelloErrorFrame(frame) {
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
  }

  /** @param {any[]} allTasks @param {{ spaceId: string, partitionKey: string } | null} target */
  function filterPartitionActiveWork(allTasks, target) {
    if (!Array.isArray(allTasks) || !target) return allTasks;
    return allTasks.filter((t) => {
      if (t?.partitionKey) return t.partitionKey === target.partitionKey;
      if (t?.spaceId) return t.spaceId === target.spaceId;
      return true;
    });
  }

  /** @param {any} boundWs @param {number} boundGen @param {string} rpcId @param {string} code @param {string} message @param {Record<string, unknown>} [extra] */
  function sendRpcError(boundWs, boundGen, rpcId, code, message, extra) {
    if (!rpcId) return;
    const error = extra && typeof extra === 'object' ? { code, message, ...extra } : { code, message };
    sendFrameOnSocket(boundWs, boundGen, {
      type: 'rpc.response',
      rpcId,
      ok: false,
      error,
    });
  }

  /**
   * Dispatch an inbound `rpc.request` frame bound strictly to `(boundWs, boundGen)` with
   * handshake-readiness guard, cross-space/device rejection, and per-partition backpressure.
   * @param {Record<string, any>} frame
   * @param {any} boundWs
   * @param {number} boundGen
   */
  async function handleRpcRequestFrame(frame, boundWs, boundGen) {
    const rpcId = typeof frame.rpcId === 'string' ? frame.rpcId : '';
    const boundTarget = currentTarget;
    if (!connected || !boundTarget) {
      log('tunnel rejected rpc.request before device.hello_ack completed');
      sendRpcError(boundWs, boundGen, rpcId, 'TUNNEL_NOT_READY', 'Tunnel handshake is not ready');
      return;
    }
    const incomingSpaceId = typeof frame.spaceId === 'string' ? frame.spaceId.trim() : '';
    if (incomingSpaceId && incomingSpaceId !== boundTarget.spaceId) {
      log(`tunnel rejected cross-space rpc.request (${incomingSpaceId} !== ${boundTarget.spaceId})`);
      sendRpcError(boundWs, boundGen, rpcId, 'SPACE_MISMATCH', 'Inbound RPC spaceId does not match bound tunnel space');
      return;
    }
    const incomingDeviceId = typeof frame.deviceId === 'string' ? frame.deviceId.trim() : '';
    if (incomingDeviceId && incomingDeviceId !== boundTarget.deviceId) {
      log(`tunnel rejected cross-device rpc.request (${incomingDeviceId} !== ${boundTarget.deviceId})`);
      sendRpcError(boundWs, boundGen, rpcId, 'DEVICE_MISMATCH', 'Inbound RPC deviceId does not match bound tunnel device');
      return;
    }
    if (inFlightRpcs >= maxInFlightRpcs) {
      sendRpcError(boundWs, boundGen, rpcId, 'TUNNEL_BACKPRESSURE', `Partition in-flight RPC limit (${maxInFlightRpcs}) exceeded`);
      return;
    }
    const enrichedFrame = {
      ...frame,
      spaceId: boundTarget.spaceId,
      deviceId: boundTarget.deviceId,
      partitionKey: boundTarget.partitionKey,
      serverOrigin: boundTarget.serverOrigin,
      subject: boundTarget.subject,
    };
    inFlightRpcs += 1;
    try {
      const result = await options.dispatcher.dispatch(enrichedFrame);
      if (rpcId) {
        sendFrameOnSocket(boundWs, boundGen, { type: 'rpc.response', rpcId, ok: true, result });
      }
    } catch (error) {
      const retryable = Boolean(error && typeof error === 'object' && 'retryable' in error && /** @type {any} */ (error).retryable === true);
      sendRpcError(boundWs, boundGen, rpcId, errorCodeOf(error), errorMessageOf(error), retryable ? { retryable: true } : undefined);
    } finally {
      inFlightRpcs = Math.max(0, inFlightRpcs - 1);
    }
  }

  /** @param {Record<string, any>} frame */
  function dispatchCustomIncomingFrame(frame) {
    const meta = buildTargetMeta(currentTarget);
    if (isStreamFrame(frame)) invokeSafeCallback('stream', () => onStreamFrame(frame, meta));
    else if (isCredentialRevokedFrame(frame)) invokeSafeCallback('credential.revoked', () => onCredentialRevoked(frame, meta));
    invokeSafeCallback('tunnel-frame', () => onTunnelFrame(frame, meta));
    for (const fn of [...frameListeners]) invokeSafeCallback('frame-listener', () => fn(frame, meta));
  }

  /** @param {any} rawData @param {any} boundWs @param {number} boundGen */
  function handleIncomingData(rawData, boundWs, boundGen) {
    if (boundGen !== generation || boundWs !== socket) return;
    const frame = decodeIncomingFrame(rawData);
    if (!frame) return;

    if (frame.type === 'device.hello_ack') {
      handleHelloAckFrame(frame, boundWs, boundGen);
    } else if (frame.type === 'account.profile_updated') {
      invokeSafeCallback('account.profile_updated', () => onAccountProfileUpdated(frame));
    } else if (frame.type === 'account.subscription_updated') {
      invokeSafeCallback('account.subscription_updated', () => onAccountSubscriptionUpdated(frame));
    } else if (frame.type === 'device.account_remote_revoked') {
      invokeSafeCallback('device.account_remote_revoked', () => onAccountRemoteRevoked(frame));
    } else if (frame.type === 'device.hello_error') {
      handleHelloErrorFrame(frame);
    } else if (frame.type === 'device.ping') {
      const allTasks = options.dispatcher.activeShellWork();
      const partitionTasks = filterPartitionActiveWork(allTasks, currentTarget);
      sendFrameOnSocket(boundWs, boundGen, buildDevicePongFrame(frame, partitionTasks));
    } else if (frame.type === 'rpc.request') {
      void handleRpcRequestFrame(frame, boundWs, boundGen);
    } else {
      dispatchCustomIncomingFrame(frame);
    }
  }

  /** @param {{ terminalState: string, reason: string, minClientVersion?: string, immediate: boolean, rejectKey?: string }} verdict */
  function handleTerminalCloseVerdict(verdict) {
    if (pendingHelloError?.minClientVersion) verdict.minClientVersion = pendingHelloError.minClientVersion;
    if (verdict.immediate) {
      applyTerminalVerdict(verdict);
      return;
    }
    const key = verdict.rejectKey || verdict.reason;
    consecutiveAuthReject = consecutiveAuthReject.key === key
      ? { key, count: consecutiveAuthReject.count + 1 }
      : { key, count: 1 };
    if (consecutiveAuthReject.count >= 2) {
      applyTerminalVerdict(verdict);
      return;
    }
    // Single raw 4001/4004 close without authoritative `device.hello_error`: allow 1 backoff retry.
    lastError = verdict.reason;
    if (!stoppedManually) scheduleReconnect();
    emitState();
  }

  /** @param {number} code @param {string} reason */
  function handleSocketCloseOutcome(code, reason) {
    if (stoppedManually && terminalState) {
      emitState();
      return;
    }
    const helloCode = pendingHelloError?.errorCode || '';
    if (isSessionReplacedDisconnect(code, reason, helloCode)) {
      consecutiveAuthReject = { key: null, count: 0 };
      terminalState = null;
      lastError = 'session-replaced';
      if (!stoppedManually) scheduleReconnect({ sessionReplaced: true });
      emitState();
      return;
    }
    const verdict = classifyTerminalDisconnect(code, reason, helloCode);
    if (verdict) {
      handleTerminalCloseVerdict(verdict);
      return;
    }
    consecutiveAuthReject = { key: null, count: 0 };
    if (!lastError && code !== 1000) {
      lastError = reason || `close-${code}`;
    }
    if (!stoppedManually) scheduleReconnect();
    emitState();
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
      'X-Wisle-Space-Id': currentTarget.spaceId,
    };
    connecting = true;
    connected = false;
    pendingHelloError = null;
    emitState();

    const ws = wsFactory(wsUrl, { headers, handshakeTimeout: handshakeTimeoutMs });
    socket = ws;

    const isActiveSocket = () => expectedGen === generation && socket === ws;

    attachSocketListeners(ws, {
      onOpen: () => {
        if (!isActiveSocket()) return;
        enableSocketKeepAlive(ws);
        const trust = options.deviceTrust.load();
        sendFrameOnSocket(ws, expectedGen, {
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
      },
      onMessage: (arg) => {
        if (!isActiveSocket()) return;
        markInboundActivity(ws, expectedGen);
        const data = arg && typeof arg === 'object' && 'data' in arg && !Buffer.isBuffer(arg) ? arg.data : arg;
        handleIncomingData(data, ws, expectedGen);
      },
      onPong: () => {
        if (!isActiveSocket()) return;
        markInboundActivity(ws, expectedGen);
      },
      onPing: () => {
        if (!isActiveSocket()) return;
        markInboundActivity(ws, expectedGen);
      },
      onError: (err) => {
        if (!isActiveSocket()) return;
        lastError = errorMessageOf(err);
      },
      onClose: (codeOrEvent, reasonArg) => {
        if (!isActiveSocket()) return;
        const wasConnected = connected;
        clearHelloAckTimer();
        clearLivenessTimers();
        socket = null;
        connected = false;
        connecting = false;
        lastDisconnectedAtMs = now();
        const { code, reason } = parseCloseEvent(codeOrEvent, reasonArg);
        if (wasConnected) emitDisconnected(reason || `close-${code}`);
        handleSocketCloseOutcome(code, reason);
      },
    });
  }

  /** Synchronously tear down active socket and timers without yielding to the event loop. */
  function teardownSocketSync() {
    clearAllTimers();
    const wasConnected = connected;
    connected = false;
    connecting = false;
    reconnectAttempt = 0;
    hasCompletedHandshake = false;
    consecutiveAuthReject = { key: null, count: 0 };
    terminalState = null;
    lastError = null;
    if (wasConnected) {
      lastDisconnectedAtMs = now();
      emitDisconnected('client-disconnect');
    }
    const ws = socket;
    socket = null;
    if (ws) {
      try {
        if (typeof ws.close === 'function') ws.close(1000, 'client-disconnect');
      } catch {
        // Closing already-terminated socket is harmless during shutdown.
      }
    }
  }

  /** @returns {boolean} */
  function isSocketHealthy() {
    if (stoppedManually || terminalState || !currentTarget || !socket) return false;
    const ready = socket.readyState;
    if (connected) return typeof ready !== 'number' || ready === 1;
    return connecting && (typeof ready !== 'number' || ready === 0 || ready === 1);
  }

  /** @param {string} partitionKey @param {string} deviceSecret @param {string} clientVersion */
  function isIdenticalTargetHealthy(partitionKey, deviceSecret, clientVersion) {
    return Boolean(
      isSocketHealthy()
      && currentTarget?.partitionKey === partitionKey
      && constantTimeEqual(currentTarget?.deviceSecret || '', deviceSecret || '')
      && currentTarget?.clientVersion === clientVersion,
    );
  }

  /**
   * Start connecting outbound tunnel for a paired active device slot.
   * Idempotent no-op when called with an identical active target whose socket is already healthy.
   * @param {{ serverOrigin: string, subject?: string, userId?: string, spaceId: string, deviceId: string, deviceSecret: string, clientVersion?: string }} target
   */
  async function connect(target) {
    const cleanOrigin = normalizeServerOrigin(target.serverOrigin);
    const subject = String(target.subject || target.userId || 'device-subject').trim() || 'device-subject';
    const clientVersion = target.clientVersion || '0.0.0';
    const partitionKey = computeTargetPartitionKey({ serverOrigin: cleanOrigin, subject, spaceId: target.spaceId, deviceId: target.deviceId });
    if (isIdenticalTargetHealthy(partitionKey, target.deviceSecret, clientVersion)) return;
    const myGen = ++generation;
    teardownSocketSync();
    currentTarget = { serverOrigin: cleanOrigin, subject, spaceId: target.spaceId, deviceId: target.deviceId, deviceSecret: target.deviceSecret, clientVersion, partitionKey };
    stoppedManually = false;
    if (myGen !== generation) return;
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
    teardownSocketSync();
    if (!stopOpts.keepDispatcher && typeof options.dispatcher.dispose === 'function') {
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
    sendFrame,
    sendFrameWithFlush,
    publishAccountRemote: (/** @type {boolean} */ enabled) => {
      accountRemoteEnabled = Boolean(enabled);
      if (connected) sendFrame({ type: 'device.account_remote', enabled: accountRemoteEnabled });
    },
    publishCloudShare: (/** @type {{ enabled: boolean, machineId?: string | null, shareCapabilities?: string[] } | null} */ cfg) => {
      cloudShareConfig = normalizeCloudShareConfig(cfg);
      return connected && cloudShareConfig ? sendFrame(buildCloudShareFrame(cloudShareConfig)) : false;
    },
    sendGoingOffline: (/** @type {string} */ reason = 'sleep', /** @type {{ machineId?: string | null }} */ meta = {}, /** @type {number} */ timeoutMs = DEFAULT_GOING_OFFLINE_FLUSH_MS) => (
      sendFrameWithFlush(buildGoingOfflineFrame(reason, { ...meta, tsMs: now() }), timeoutMs)
    ),
    getBufferedAmount: () => (socket && typeof socket.bufferedAmount === 'number' ? socket.bufferedAmount : 0),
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
    notifyTrustStateChanged,
    isHealthy: isSocketHealthy,
    getPartitionKey: () => currentTarget?.partitionKey || null,
    getState: () => ({
      ...buildStateSnapshot(),
      lastInboundAtMs,
      activeTasks: typeof options.dispatcher.activeShellWork === 'function' ? options.dispatcher.activeShellWork() : 0,
    }),
  };
}

/**
 * Partitioned multi-tunnel connection pool keyed by `(serverOrigin, subject, spaceId, deviceId)`.
 * @param {Parameters<typeof createTunnelClient>[0] & { maxPartitions?: number }} options
 */
function createTunnelPool(options) {
  return buildTunnelPool({ createTunnelClient }, options);
}

module.exports = {
  createTunnelClient,
  createTunnelPool,
  defaultWebSocketFactory,
};
