'use strict';

/**
 * Target-scoped `EnvironmentClient` builder and immutable metadata helpers.
 *
 * Pure browser + Node compatible CJS module (zero `zod`, zero Node-only deps).
 */

const { botReply, botRequest } = require('./bot-addresses');
const { openFetchSse, streamFetchSse } = require('./fetch-sse');
const { createStreamMux, wireId } = require('./stream-mux');
const {
  EnvClientError,
  buildRpcSubPath,
  toWsOrigin,
  resolveScopedUploadUrl,
  mergeGatewayHeaders,
} = require('./gateway-request');

const WS_PROTOCOL_V2 = 'wisle.v2';
const WS_AUTH_PREFIX = 'wisle-auth.';

const PATCH_ENVELOPE_KEYS = new Set([
  'targetRef',
  'state',
  'capabilities',
  'authState',
  'runtimeState',
  'linkState',
  'accessGates',
]);

/**
 * @typedef {import('./environment-registry').TargetCapabilitiesLike} TargetCapabilitiesLike
 * @typedef {import('./environment-registry').TargetRefLike} TargetRefLike
 * @typedef {import('./environment-registry').ClientConnectionState} ClientConnectionState
 * @typedef {import('./environment-registry').EnvironmentClientRegistration} EnvironmentClientRegistration
 * @typedef {import('./environment-registry').TargetRefPatch} TargetRefPatch
 * @typedef {import('./environment-registry').EnvironmentClient} EnvironmentClient
 * @typedef {import('./environment-registry').EnvironmentRegistryOptions} EnvironmentRegistryOptions
 */

/**
 * Shallow-compare two plain objects (treating null/undefined consistently).
 * @param {Record<string, unknown> | null | undefined} a
 * @param {Record<string, unknown> | null | undefined} b
 * @returns {boolean}
 */
function shallowEqualRecord(a, b) {
  if (a === b) return true;
  if (!a || !b) return false;
  const keysA = Object.keys(a);
  const keysB = Object.keys(b);
  if (keysA.length !== keysB.length) return false;
  for (const key of keysA) {
    if (!Object.prototype.hasOwnProperty.call(b, key) || !Object.is(a[key], b[key])) return false;
  }
  return true;
}

/**
 * Freeze an access-gates map when present.
 * @param {unknown} raw
 * @returns {Readonly<Record<string, boolean>> | null}
 */
function freezeAccessGates(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  /** @type {Record<string, boolean>} */
  const copy = {};
  for (const [k, v] of Object.entries(raw)) {
    copy[k] = v === true;
  }
  return Object.freeze(copy);
}

/**
 * Extract targetRef updates from a patch without leaking envelope keys or overwriting identity.
 * @param {Readonly<TargetRefLike>} current
 * @param {TargetRefPatch & Partial<TargetRefLike>} patch
 * @returns {Readonly<TargetRefLike>}
 */
function mergeTargetRef(current, patch) {
  /** @type {Record<string, unknown>} */
  const next = { ...current };
  let touched = false;
  for (const [k, v] of Object.entries(patch.targetRef ?? {})) {
    if (k === 'targetKey' || k === 'generationId') continue;
    next[k] = v;
    touched = true;
  }
  for (const [k, v] of Object.entries(patch)) {
    if (PATCH_ENVELOPE_KEYS.has(k) || k === 'targetKey' || k === 'generationId') continue;
    next[k] = v;
    touched = true;
  }
  return touched ? Object.freeze(/** @type {TargetRefLike} */ (/** @type {unknown} */ (next))) : current;
}

/**
 * Normalize capabilities with conservative v1 defaults.
 * @param {Partial<TargetCapabilitiesLike> | undefined} raw
 * @returns {Readonly<TargetCapabilitiesLike>}
 */
function normalizeCapabilities(raw) {
  const src = raw ?? {};
  return Object.freeze({
    protocolVersion: typeof src.protocolVersion === 'number' ? src.protocolVersion : 1,
    sessionReadMode: src.sessionReadMode === 'readOpen' ? 'readOpen' : 'legacyFollow',
    ...(typeof src.ensureBlank === 'boolean' ? { ensureBlank: src.ensureBlank } : {}),
    stagedRead: src.stagedRead === true,
    bots: src.bots !== false,
    worktrees: src.worktrees === true,
    streamingTransfer: src.streamingTransfer === true,
    creditsLedger: src.creditsLedger === true,
    coldExport: src.coldExport === true,
    handoffCert: src.handoffCert === true,
  });
}

/**
 * Build an `EnvironmentClient` bound strictly to `reg.targetKey`.
 * @param {EnvironmentClientRegistration} reg
 * @param {{
 *   generationId: number,
 *   fetchFn: typeof fetch,
 *   createWs: (url: string, protocols: string[]) => unknown,
 *   options: EnvironmentRegistryOptions,
 *   resolveSessionTarget: (clientSessionKey: string) => string | null,
 *   nativeIds: Map<string, string>,
 *   bindSession: (clientSessionKey: string, targetKey: string, nativeSessionId?: string) => void,
 *   botSessions: Set<string>,
 *   notify: () => void,
 * }} deps
 * @returns {EnvironmentClient}
 */
function buildEnvironmentClient(reg, deps) {
  const {
    generationId,
    fetchFn,
    createWs,
    options,
    resolveSessionTarget,
    nativeIds,
    bindSession,
    botSessions,
    notify,
  } = deps;

  const cleanOrigin = reg.gatewayOrigin.replace(/\/+$/, '');
  const baseUrl = `${cleanOrigin}/env/${encodeURIComponent(reg.targetKey)}`;
  const wsBaseUrl = `${toWsOrigin(cleanOrigin)}/env/${encodeURIComponent(reg.targetKey)}`;
  const rawRef = /** @type {Record<string, unknown>} */ (/** @type {unknown} */ (reg.targetRef || {}));
  /** @type {Readonly<TargetRefLike>} */
  let targetRef = Object.freeze({ ...reg.targetRef });

  /** @type {ClientConnectionState} */
  let state = reg.state || 'Idle';
  /** @type {string | null} */
  let authState = reg.authState !== undefined ? reg.authState : (typeof rawRef.authState === 'string' ? rawRef.authState : null);
  /** @type {string | null} */
  let runtimeState = reg.runtimeState !== undefined ? reg.runtimeState : (typeof rawRef.runtimeState === 'string' ? rawRef.runtimeState : null);
  /** @type {string | null} */
  let linkState = reg.linkState !== undefined ? reg.linkState : (typeof rawRef.linkState === 'string' ? rawRef.linkState : null);
  /** @type {Readonly<Record<string, boolean>> | null} */
  let accessGates = freezeAccessGates(reg.accessGates !== undefined ? reg.accessGates : rawRef.accessGates);
  /** @type {Readonly<TargetCapabilitiesLike>} */
  let capabilities = normalizeCapabilities(reg.capabilities);
  /** @type {Set<AbortController>} */
  const activeStreamControllers = new Set();
  /** @type {((signal?: AbortSignal, opts?: import('./environment-registry').ModelCatalogOptions) => Promise<unknown>) | null} */
  let modelCatalogHandler = null;
  const lifetime = new AbortController();
  const mux = createStreamMux(() => /** @type {WebSocket} */ (openWebSocket()));

  /** @param {AbortSignal | null} [signal] */
  function scopedSignal(signal) {
    return signal ? AbortSignal.any([signal, lifetime.signal]) : lifetime.signal;
  }

  /**
   * Perform an authenticated JSON POST against this target's loopback gateway.
   * @param {string} url
   * @param {unknown} body
   * @param {AbortSignal | undefined} signal
   * @returns {Promise<unknown>}
   */
  async function postJson(url, body, signal) {
    const res = await fetchFn(url, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Accept: 'application/json',
        'X-Wisle-Gateway-Token': reg.gatewayToken,
      },
      body: body === undefined ? '{}' : JSON.stringify(body),
      signal, redirect: 'error',
    });
    const text = await res.text();
    signal?.throwIfAborted();
    let parsed = null;
    if (text) {
      try {
        parsed = JSON.parse(text);
      } catch {
        parsed = { raw: text };
      }
    }
    if (!res.ok) {
      const errObj = parsed && typeof parsed === 'object' && 'error' in parsed
        ? /** @type {{ error?: { code?: string, message?: string } }} */ (parsed).error
        : null;
      // The published Harness fetch interceptor answers an unregistered RPC
      // with plain "not found". Preserve that distinction before IPC drops
      // the body. A missing workspace, target or proxy page is not a method miss.
      if (res.status === 404 && url.endsWith('/api/session/ensureBlank') && text === 'not found') {
        throw new EnvClientError('ENV_RPC_METHOD_NOT_FOUND', 'session/ensureBlank is unavailable');
      }
      throw new EnvClientError(
        errObj?.code || `ENV_RPC_HTTP_${res.status}`,
        errObj?.message || `Gateway RPC HTTP ${res.status}`,
        { status: res.status, targetKey: reg.targetKey, url, payload: parsed },
      );
    }
    return parsed;
  }

  const rpc = {
    /**
     * Call a Harness RPC endpoint routed strictly to this `targetKey`.
     * @param {string} channel
     * @param {string} endpoint
     * @param {unknown} [payload]
     * @param {AbortSignal} [signal]
     */
    async call(channel, endpoint, payload, signal) {
      const subPath = buildRpcSubPath(channel, endpoint);
      const safePayload = payload ?? { args: {} };
      const scoped = scopedSignal(signal);
      scoped.throwIfAborted();
      if (reg.relay) return await reg.relay.rpc.call(channel, endpoint, safePayload, scoped);
      const rpcId = wireId();
      const message = { type: 'client-request', rpcId, method: endpoint, payload: safePayload };
      const reply = /** @type {any} */ (await postJson(`${baseUrl}${subPath}`, message, scoped));
      if (reply?.type !== 'server-response' || reply.rpcId !== rpcId || typeof reply.result?.ok !== 'boolean') {
        throw new EnvClientError('INVALID_RPC_RESPONSE', 'Response did not match this request');
      }
      return reply.result;
    },

    /**
     * Open a logical stream against this `targetKey`.
     * @param {string} channel
     * @param {string} endpoint
     * @param {unknown} payload
     * @param {AbortSignal} signal
     * @param {AsyncIterable<unknown>} [uplink]
     */
    open(channel, endpoint, payload, signal, uplink) {
      const subPath = buildRpcSubPath(channel, endpoint);
      const scoped = scopedSignal(signal);
      scoped.throwIfAborted();
      const impl = reg.relay?.rpc.open ?? reg.openStreamImpl;
      if (impl) return impl(channel, endpoint, payload, scoped, uplink);
      if (options.createWebSocket || !options.fetchImpl) return mux.open(endpoint, payload, scoped, uplink);
      if (uplink) throw new EnvClientError('STREAM_UPLINK_UNAVAILABLE', 'Duplex RPC requires WebSocket');
      const localAc = new AbortController();
      activeStreamControllers.add(localAc);
      const onAbort = () => localAc.abort();
      scoped.addEventListener('abort', onAbort, { once: true });
      return (async function* streamAdapter() {
        try {
          for await (const ev of streamFetchSse({
            url: `${baseUrl}${subPath}`,
            gatewayToken: reg.gatewayToken,
            signal: localAc.signal,
            fetchImpl: (input, init) => fetchFn(input, {
              ...init, method: 'POST',
              headers: { ...Object.fromEntries(new Headers(init?.headers)), 'Content-Type': 'application/json' },
              body: JSON.stringify({ type: 'client-request', rpcId: wireId(), method: endpoint, payload }),
            }),
          })) {
            try {
              yield JSON.parse(ev.data);
            } catch {
              yield ev.data;
            }
          }
        } finally {
          scoped.removeEventListener('abort', onAbort);
          activeStreamControllers.delete(localAc);
        }
      })();
    },

    resetStreams() {
      for (const ac of [...activeStreamControllers]) {
        ac.abort();
      }
      activeStreamControllers.clear();
      mux.reset();
      reg.relay?.rpc.resetStreams();
      reg.onResetStreams?.();
    },
  };

  const fileUpload = {
    /**
     * Upload/fetch file payload strictly scoped to this target's authenticated loopback gateway.
     * @param {string} input
     * @param {RequestInit} [init]
     */
    async fetch(input, init = {}) {
      const scopedUrl = resolveScopedUploadUrl(input, cleanOrigin, reg.targetKey);
      const signal = scopedSignal(init.signal);
      signal.throwIfAborted();
      if (reg.relay) return reg.relay.fileUpload.fetch(input, { ...init, signal });
      const headers = mergeGatewayHeaders(init.headers, reg.gatewayToken);
      return await fetchFn(scopedUrl, { ...init, headers, signal, redirect: 'error' });
    },
  };

  /**
   * Call a Teammate (`dsh-whale`) RPC method on this target via `/dsh-bots/rpc`.
   * @param {string} method
   * @param {Record<string, unknown>} [params]
   * @param {AbortSignal} [signal]
   */
  async function botsRpc(method, params = {}, signal) {
    if (typeof method !== 'string' || !method.trim()) {
      throw new EnvClientError('VALIDATION_ERROR', 'botsRpc requires a non-empty method name');
    }
    const scoped = scopedSignal(signal);
    scoped.throwIfAborted();
    const { sessionKey } = options;
    const input = sessionKey ? botRequest(params, (id, logical) => {
      const owner = resolveSessionTarget(id);
      if (!owner && logical && !/^[a-f0-9]{64}$/.test(id)) return id;
      const native = nativeIds.get(id);
      if (!native || owner !== reg.targetKey) throw new EnvClientError('SESSION_TARGET_CONFLICT', '队友会话与连接不匹配');
      return native;
    }) : params;
    const raw = reg.relay ? await reg.relay.botsRpc(method, input, scoped)
      : await postJson(`${baseUrl}/dsh-bots/rpc`, { method: method.trim(), params: input }, scoped);
    scoped.throwIfAborted();
    if (!sessionKey) return raw;
    return botReply(raw, native => {
      const mapped = sessionKey(reg.targetKey, native);
      bindSession(mapped, reg.targetKey, native);
      botSessions.add(mapped);
      return mapped;
    });
  }

  /**
   * Subscribe to Teammate (`dsh-whale`) events over authenticated `fetch` SSE.
   * @param {{ lastEventId?: string | null, signal?: AbortSignal, headers?: Record<string, string>, onEvent?: (ev: import('./fetch-sse').SseEventMessage) => void, onOpen?: (info: { status: number, headers: Headers }) => void, onError?: (err: Error) => void }} [opts]
   */
  function botsEvents(opts = {}) {
    opts = { ...opts, signal: scopedSignal(opts.signal) };
    if (reg.relay) return reg.relay.botsEvents(opts);
    return openFetchSse({
      url: `${baseUrl}/dsh-bots/events`,
      gatewayToken: reg.gatewayToken,
      lastEventId: opts.lastEventId,
      headers: opts.headers,
      signal: opts.signal,
      fetchImpl: fetchFn,
      onEvent: opts.onEvent,
      onOpen: opts.onOpen,
      onError: opts.onError,
    });
  }

  /**
   * Async-iterable Teammate (`dsh-whale`) events over authenticated `fetch` SSE.
   * @param {{ lastEventId?: string | null, signal?: AbortSignal, headers?: Record<string, string> }} [opts]
   */
  function streamBotsEvents(opts = {}) {
    opts = { ...opts, signal: scopedSignal(opts.signal) };
    if (reg.relay) return reg.relay.streamBotsEvents(opts);
    return streamFetchSse({
      url: `${baseUrl}/dsh-bots/events`,
      gatewayToken: reg.gatewayToken,
      lastEventId: opts.lastEventId,
      headers: opts.headers,
      signal: opts.signal,
      fetchImpl: fetchFn,
    });
  }

  /**
   * Fetch the target-scoped model catalog strictly from THIS `targetKey`.
   * Never falls back to local Host.
   * @param {AbortSignal} [signal]
   * @param {import('./environment-registry').ModelCatalogOptions} [opts]
   */
  async function fetchModelCatalog(signal, opts) {
    if (modelCatalogHandler) return await modelCatalogHandler(signal, opts);
    const result = /** @type {any} */ (await rpc.call('/api', 'models/catalog', { args: {} }, signal));
    if (!result?.ok) throw new EnvClientError(result?.error?.code || 'MODEL_CATALOG_FAILED', 'Could not load target models');
    return result.value;
  }

  /**
   * Install or clear a router-owned handler for `fetchModelCatalog(signal, opts)`.
   * @param {((signal?: AbortSignal, opts?: import('./environment-registry').ModelCatalogOptions) => Promise<unknown>) | null} handler
   */
  function setModelCatalogHandler(handler) {
    modelCatalogHandler = handler;
  }

  /**
   * Open an authenticated WebSocket using `['wisle.v2', 'wisle-auth.<token>']`.
   * @param {string} [wsPath]
   */
  function openWebSocket(wsPath = '/api/remote.mux') {
    lifetime.signal.throwIfAborted();
    if (reg.relay) throw new EnvClientError('STREAM_ONLY', 'Use a scoped stream through the desktop transport');
    const normalized = wsPath.startsWith('/') ? wsPath : `/${wsPath}`;
    return createWs(`${wsBaseUrl}${normalized}`, [WS_PROTOCOL_V2, `${WS_AUTH_PREFIX}${reg.gatewayToken}`]);
  }

  /** @type {EnvironmentClient} */
  const client = {
    targetKey: reg.targetKey,
    get targetRef() { return targetRef; },
    get state() { return state; },
    get authState() { return authState; },
    get runtimeState() { return runtimeState; },
    get linkState() { return linkState; },
    get accessGates() { return accessGates; },
    get capabilities() { return capabilities; },
    generationId,
    baseUrl,
    wsBaseUrl,
    rpc,
    fileUpload,
    botsRpc,
    botsEvents,
    streamBotsEvents,
    fetchModelCatalog,
    setModelCatalogHandler,
    openWebSocket,
    getSessionReadMode: () => capabilities.sessionReadMode,
    dispose() {
      modelCatalogHandler = null;
      lifetime.abort();
      rpc.resetStreams();
      state = 'Disconnected';
    },
    setState(nextState) {
      if (state === nextState) return;
      state = nextState;
      notify();
    },
    updateCapabilities(caps) {
      const nextCaps = normalizeCapabilities({ ...capabilities, ...caps });
      if (shallowEqualRecord(capabilities, nextCaps)) return;
      capabilities = nextCaps;
      notify();
    },
    updateTargetRef(patch) {
      let changed = false;
      const nextRef = mergeTargetRef(targetRef, patch);
      if (!shallowEqualRecord(
        /** @type {Record<string, unknown>} */ (/** @type {unknown} */ (targetRef)),
        /** @type {Record<string, unknown>} */ (/** @type {unknown} */ (nextRef)),
      )) {
        targetRef = nextRef;
        changed = true;
      }
      if (patch.state !== undefined && patch.state !== state) {
        state = patch.state;
        changed = true;
      }
      if (patch.authState !== undefined && patch.authState !== authState) {
        authState = patch.authState;
        changed = true;
      }
      if (patch.runtimeState !== undefined && patch.runtimeState !== runtimeState) {
        runtimeState = patch.runtimeState;
        changed = true;
      }
      if (patch.linkState !== undefined && patch.linkState !== linkState) {
        linkState = patch.linkState;
        changed = true;
      }
      if (patch.accessGates !== undefined) {
        const nextGates = freezeAccessGates(patch.accessGates);
        if (!shallowEqualRecord(accessGates, nextGates)) {
          accessGates = nextGates;
          changed = true;
        }
      }
      if (patch.capabilities !== undefined) {
        const nextCaps = normalizeCapabilities({ ...capabilities, ...patch.capabilities });
        if (!shallowEqualRecord(capabilities, nextCaps)) {
          capabilities = nextCaps;
          changed = true;
        }
      }
      if (changed) notify();
      return changed;
    },
  };
  return client;
}

module.exports = {
  buildEnvironmentClient,
};
