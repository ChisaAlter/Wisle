import { CloudGatewayError, createCloudId } from './cloud-api.js';
import { mergeDevicesUpdatedList } from '../host/peer-provenance.js';

const SUBPROTOCOL_TOKEN_RE = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/;

/**
 * @param {string} accessToken
 * @returns {{ canCarrySubprotocol: boolean, protocols: string[] }}
 */
export function buildWsProtocols(accessToken) {
  const canCarrySubprotocol = SUBPROTOCOL_TOKEN_RE.test(accessToken);
  return {
    canCarrySubprotocol,
    protocols: canCarrySubprotocol ? ['wisle.v1', `bearer.${accessToken}`] : ['wisle.v1'],
  };
}

/**
 * @param {WebSocket | null} ws
 * @param {Record<string, unknown>} frame
 */
export function sendGatewayJson(ws, frame) {
  if (!ws || ws.readyState !== 1) {
    throw new CloudGatewayError('云端连接已断开，请重连后重试', {
      code: 'CONNECTION_CLOSED',
      retryable: true,
    });
  }
  ws.send(JSON.stringify(frame));
}

/**
 * @param {unknown} rawData
 * @returns {Record<string, any> | null}
 */
export function parseGatewayJson(rawData) {
  try {
    const parsed = JSON.parse(typeof rawData === 'string' ? rawData : String(rawData));
    return parsed && typeof parsed === 'object' ? parsed : null;
  } catch {
    return null;
  }
}

/**
 * @param {Map<any, { resolve: (...args: any[]) => void, reject: (err: Error) => void, timer: ReturnType<typeof setTimeout> }>} map
 * @param {Error} error
 */
export function rejectPendingMap(map, error) {
  for (const [key, entry] of map.entries()) {
    clearTimeout(entry.timer);
    map.delete(key);
    entry.reject(error);
  }
}

/**
 * @param {WebSocket | null} ws
 * @param {Map<any, { resolve: (val: any) => void, reject: (err: Error) => void, timer: ReturnType<typeof setTimeout> }>} pendingMap
 * @param {any} key
 * @param {number} timeoutMs
 * @param {string} timeoutMsg
 * @param {string} timeoutCode
 * @param {Record<string, unknown>} frame
 * @param {Record<string, any>} [extra]
 * @returns {Promise<any>}
 */
export function dispatchTrackedFrame(ws, pendingMap, key, timeoutMs, timeoutMsg, timeoutCode, frame, extra = {}) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      pendingMap.delete(key);
      reject(new CloudGatewayError(timeoutMsg, { code: timeoutCode, retryable: true }));
    }, timeoutMs);
    pendingMap.set(key, { ...extra, resolve, reject, timer });
    try {
      sendGatewayJson(ws, frame);
    } catch (err) {
      clearTimeout(timer);
      pendingMap.delete(key);
      reject(err);
    }
  });
}

/**
 * @param {WebSocket | null} ws
 * @param {Map<string, any>} pending
 * @param {number} timeout
 * @param {string} target
 */
export function dispatchSpaceSelect(ws, pending, timeout, target) {
  if (pending.size) throw new CloudGatewayError('正在切换云端空间', { code: 'SPACE_SELECT_BUSY' });
  const requestId = createCloudId('spc');
  return dispatchTrackedFrame(
    ws, pending, requestId, timeout, '切换云端空间超时，请重试。', 'SPACE_SELECT_TIMEOUT',
    { type: 'mobile.space.select', requestId, spaceId: target }, { spaceId: target },
  );
}

/**
 * @param {WebSocket | null} ws
 * @param {string} spaceId
 */
export function sendMuxSubscribeFrame(ws, spaceId) {
  sendGatewayJson(ws, {
    type: 'dshd.host.mux.subscribe',
    requestId: createCloudId('mux'),
    ...(spaceId ? { spaceId } : {}),
  });
}

/**
 * @param {WebSocket | null} ws
 * @param {string} spaceId
 */
export function sendBotsEventsSubscribeFrame(ws, spaceId) {
  sendGatewayJson(ws, {
    type: 'dshBots.events.subscribe',
    requestId: createCloudId('bot'),
    ...(spaceId ? { spaceId } : {}),
  });
}

/** @param {WebSocket | null} ws */
export function sendBotsEventsUnsubscribeFrame(ws) {
  sendGatewayJson(ws, {
    type: 'dshBots.events.unsubscribe',
    requestId: createCloudId('bot'),
  });
}

/**
 * @param {Map<number, { resolve: () => void, reject: (err: Error) => void, timer: ReturnType<typeof setTimeout> }>} pendingPings
 * @param {Record<string, any>} frame
 */
export function resolveGatewayPong(pendingPings, frame) {
  const seq = typeof frame.seq === 'number' ? frame.seq : null;
  const direct = seq !== null ? pendingPings.get(seq) : undefined;
  if (seq !== null && direct) {
    clearTimeout(direct.timer);
    pendingPings.delete(seq);
    direct.resolve();
    return;
  }
  for (const [k, entry] of pendingPings.entries()) {
    clearTimeout(entry.timer);
    pendingPings.delete(k);
    entry.resolve();
  }
}

/**
 * @param {Map<string, { spaceId: string, resolve: (ack: any) => void, reject: (err: Error) => void, timer: ReturnType<typeof setTimeout> }>} pendingSpaceSelects
 * @param {Map<string, { resolve: (val: any) => void, reject: (err: Error) => void, timer: ReturnType<typeof setTimeout> }>} pendingRequests
 * @param {Record<string, any>} frame
 * @param {Record<string, any> | null} fallbackAck
 */
export function resolveGatewayRpcResponse(pendingSpaceSelects, pendingRequests, frame, fallbackAck) {
  const payload = frame?.payload && typeof frame.payload === 'object' ? frame.payload : frame;
  const requestId = typeof payload?.requestId === 'string'
    ? payload.requestId
    : (typeof frame?.requestId === 'string' ? frame.requestId : '');
  if (!requestId) return;

  const pendingSelect = pendingSpaceSelects.get(requestId);
  if (pendingSelect) {
    clearTimeout(pendingSelect.timer);
    pendingSpaceSelects.delete(requestId);
    if (payload?.ok === true) {
      pendingSelect.resolve(payload.value ?? fallbackAck);
    } else {
      pendingSelect.reject(new CloudGatewayError(
        String(payload?.error || '切换云端空间失败，请重试。'),
        { code: 'SPACE_SELECT_FAILED' },
      ));
    }
    return;
  }

  const entry = pendingRequests.get(requestId);
  if (entry) {
    clearTimeout(entry.timer);
    pendingRequests.delete(requestId);
    entry.resolve(payload);
  }
}

/**
 * @param {Set<(frame: { rpcId?: string, envelope: any }) => void>} listeners
 * @param {Record<string, any>} frame
 */
export function emitGatewayMuxFrame(listeners, frame) {
  const muxFrame = {
    rpcId: frame.payload?.rpcId,
    envelope: frame.payload?.envelope ?? null,
  };
  for (const listener of [...listeners]) {
    try {
      listener(muxFrame);
    } catch { /* isolate consumer errors */ }
  }
}

/**
 * @param {Set<(event: Record<string, any>) => void>} listeners
 * @param {Record<string, any>} frame
 */
export function emitGatewayBotsEvent(listeners, frame) {
  const payload = frame?.payload && typeof frame.payload === 'object' ? frame.payload : frame;
  for (const listener of [...listeners]) {
    try {
      listener(payload);
    } catch { /* isolate consumer errors */ }
  }
}

/** @param {Record<string, any>} options */
function resolveGatewayTimingOptions(options) {
  return {
    connectTimeoutMs: options.connectTimeoutMs ?? 15_000,
    rpcTimeoutMs: options.rpcTimeoutMs ?? 30_000,
    gitTimeoutMs: options.gitTimeoutMs ?? 120_000,
    heartbeatIntervalMs: options.heartbeatIntervalMs ?? 25_000,
    heartbeatTimeoutMs: options.heartbeatTimeoutMs ?? 75_000,
    reconnectBaseDelayMs: options.reconnectBaseDelayMs ?? 1_000,
    reconnectMaxDelayMs: options.reconnectMaxDelayMs ?? 15_000,
    firstFrameAuthDelayMs: options.firstFrameAuthDelayMs ?? 80,
  };
}

/** @param {Record<string, any>} options */
function resolveGatewayCallbackOptions(options) {
  return {
    onTokenRefreshed: options.onTokenRefreshed || null,
    onAuthError: options.onAuthError || null,
    onSpaceChanged: options.onSpaceChanged || null,
    onProfileUpdated: options.onProfileUpdated || null,
    onSubscriptionUpdated: options.onSubscriptionUpdated || null,
    onDevicesUpdated: options.onDevicesUpdated || null,
    onBotsEvent: options.onBotsEvent || null,
    onCloudEvent: options.onCloudEvent || null,
  };
}

/**
 * Normalize constructor options for `CloudGatewayClient`.
 * @param {Record<string, any>} options
 */
export function resolveGatewayClientOptions(options) {
  return {
    serverUrl: options.serverUrl,
    accessToken: String(options.accessToken || '').trim(),
    refreshToken: String(options.refreshToken || '').trim(),
    userId: String(options.userId || options.user?.id || '').trim(),
    sessionEpoch: typeof options.sessionEpoch === 'number' && Number.isFinite(options.sessionEpoch)
      ? Math.floor(options.sessionEpoch)
      : 0,
    spaceId: String(options.spaceId || '').trim(),
    spaceName: String(options.spaceName || '').trim(),
    serverDisplayName: String(options.serverDisplayName || 'Wisle Cloud').trim(),
    webSocketFactory: options.webSocketFactory
      || ((/** @type {string} */ url, /** @type {string[] | undefined} */ protocols) => new globalThis.WebSocket(url, protocols)),
    fetchImpl: options.fetchImpl || globalThis.fetch,
    storage: options.storage ?? null,
    ...resolveGatewayCallbackOptions(options),
    ...resolveGatewayTimingOptions(options),
  };
}

/**
 * Resolve updated `boundDeviceId` from a validated `devices.updated` frame.
 * @param {string} prevBound
 * @param {Record<string, any>} frame
 * @returns {string}
 */
function resolveNextBoundDeviceId(prevBound, frame) {
  const hasExplicitBound = Boolean(frame && Object.prototype.hasOwnProperty.call(frame, 'boundDeviceId'));
  if (hasExplicitBound && frame.boundDeviceId === null) return '';
  if (typeof frame?.boundDeviceId === 'string') return frame.boundDeviceId.trim();
  const revokedTarget =
    typeof frame?.deviceId === 'string' &&
    prevBound === frame.deviceId &&
    (frame.action === 'revoked' || frame.revoked === true || frame.status === 'revoked');
  return prevBound && revokedTarget ? '' : prevBound;
}

/**
 * Resolve monotonic `devices.updated` transition for `boundDeviceId` and `updatedAtMs`,
 * honoring explicit `boundDeviceId: null` clears and rejecting out-of-order frames.
 * @param {string} currentBoundDeviceId
 * @param {number | null | undefined} currentUpdatedAtMs
 * @param {Record<string, any>} frame
 * @returns {{ stale: boolean, boundDeviceId: string, updatedAtMs: number | null }}
 */
export function resolveDevicesUpdatedState(currentBoundDeviceId, currentUpdatedAtMs, frame) {
  const prevBound = typeof currentBoundDeviceId === 'string' ? currentBoundDeviceId : '';
  const prevUpdatedAtMs = typeof currentUpdatedAtMs === 'number' && Number.isFinite(currentUpdatedAtMs)
    ? currentUpdatedAtMs
    : null;
  const incomingUpdatedAtMs = typeof frame?.updatedAtMs === 'number' && Number.isFinite(frame.updatedAtMs)
    ? frame.updatedAtMs
    : null;
  if (incomingUpdatedAtMs !== null && prevUpdatedAtMs !== null && incomingUpdatedAtMs < prevUpdatedAtMs) {
    return { stale: true, boundDeviceId: prevBound, updatedAtMs: prevUpdatedAtMs };
  }
  return {
    stale: false,
    boundDeviceId: resolveNextBoundDeviceId(prevBound, frame),
    updatedAtMs: incomingUpdatedAtMs ?? prevUpdatedAtMs,
  };
}

/**
 * Apply a `devices.updated` frame onto the cached `helloAck` snapshot.
 * @param {Record<string, any> | null} helloAck
 * @param {Record<string, any>} frame
 * @returns {Record<string, any> | null}
 */
export function applyDevicesUpdatedAck(helloAck, frame) {
  if (!helloAck) return helloAck;
  const currentBound = typeof helloAck.boundDeviceId === 'string' ? helloAck.boundDeviceId : '';
  const resolved = resolveDevicesUpdatedState(currentBound, helloAck.devicesUpdatedAtMs, frame);
  if (resolved.stale) return helloAck;
  const mergedDevices = mergeDevicesUpdatedList(helloAck.devices, frame).devices;
  return {
    ...helloAck,
    boundDeviceId: resolved.boundDeviceId,
    ...(mergedDevices.length > 0 || Array.isArray(frame?.devices) ? { devices: mergedDevices } : {}),
    ...(resolved.updatedAtMs !== null ? { devicesUpdatedAtMs: resolved.updatedAtMs } : {}),
  };
}

const LONG_HOST_METHODS = new Set([
  'pluginManager.installBundle',
  'pluginManager.removeBundle',
  'pluginManager.waitForInstall',
]);

/**
 * Dispatch an RPC request (`host`, `git`, or `bots`) over the cloud gateway socket.
 * @param {{
 *   isConnected: boolean,
 *   socket: WebSocket | null,
 *   pendingRequests: Map<string, { resolve: (val: any) => void, reject: (err: Error) => void, timer: ReturnType<typeof setTimeout> }>,
 *   kind: 'host' | 'git' | 'bots',
 *   actionOrMethod: string,
 *   cwd?: string,
 *   payload?: unknown,
 *   requestId?: string,
 *   spaceId: string,
 *   timeoutMs: number,
 * }} opts
 * @returns {Promise<any>}
 */
export function dispatchGatewayRpc({
  isConnected,
  socket,
  pendingRequests,
  kind,
  actionOrMethod,
  cwd = '.',
  payload = {},
  requestId = undefined,
  spaceId,
  timeoutMs,
}) {
  if (!isConnected) {
    throw new CloudGatewayError('云端连接已断开，请重连后重试', { code: 'CONNECTION_CLOSED', retryable: true });
  }
  const isGit = kind === 'git';
  const isBots = kind === 'bots';
  const resolvedId = requestId || createCloudId(isGit ? 'git' : isBots ? 'bot' : 'rpc');
  const effectiveTimeout = kind === 'host' && LONG_HOST_METHODS.has(actionOrMethod) ? 720_000 : timeoutMs;
  const frame = isGit
    ? {
      type: 'dshd.git.rpc.request',
      requestId: resolvedId,
      action: actionOrMethod,
      cwd: cwd || '.',
      payload,
      ...(spaceId ? { spaceId } : {}),
    }
    : {
      type: 'dshd.host.rpc.request',
      requestId: resolvedId,
      method: isBots ? 'dshBots.rpc' : actionOrMethod,
      payload: isBots ? { method: actionOrMethod, params: payload && typeof payload === 'object' ? payload : {} } : payload,
      ...(spaceId ? { spaceId } : {}),
    };
  return dispatchTrackedFrame(
    socket,
    pendingRequests,
    resolvedId,
    effectiveTimeout,
    isGit ? '云端 Git 请求超时，请稍后重试。' : '云端请求超时，请稍后重试。',
    isGit ? 'GIT_TIMEOUT' : 'RPC_TIMEOUT',
    frame,
  );
}
