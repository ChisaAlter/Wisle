'use strict';

const { botReply, botRequest } = require('./bot-addresses');

/**
 * Thin `EnvironmentRegistry` replacing the legacy 5.7k LOC `cloud-multiplexer`.
 *
 * Pure browser + Node compatible CJS module (zero `zod`, zero Node-only deps).
 * Core invariants:
 * 1. Maps opaque `targetKey` -> `EnvironmentClient` (zero `cloud:` / `:peer~` string rewriting).
 * 2. Routes `models/catalog` strictly to the active session's owning `targetKey`
 *    (NEVER silently falls back to local Host for a remote/cloud session).
 * 3. NEVER strips projections (`modelSelection`, `inbox`, `title`) for managed/teammate
 *    sessions. The host decides which owners the caller may list.
 * 4. Adapts cleanly to Harness `globalThis.__DSH_TRANSPORT__` (`call`, `open`,
 *    `resetStreams`, `streamBaseUrl`, `createWebSocket`) & `globalThis.__DSH_FILE_UPLOAD__`
 *    (`fetch`) AND exposes unified `botsRpc` / `botsEvents` (`fetch-sse`) for `dsh-whale`.
 * 5. WebSocket authentication uses subprotocols `['wisle.v2', 'wisle-auth.<token>']`
 *    (NEVER query-string tokens).
 */

const { openFetchSse, streamFetchSse } = require('./fetch-sse');

const { createStreamMux, wireId } = require('./stream-mux');

const { EnvClientError, buildRpcSubPath, requestAddress, toWsOrigin, resolveScopedUploadUrl, mergeGatewayHeaders } = require('./gateway-request');

const WS_PROTOCOL_V2 = 'wisle.v2';
const WS_AUTH_PREFIX = 'wisle-auth.';
/**
 * @typedef {'Idle' | 'Probing' | 'Warming' | 'Sleeping' | 'Connected' | 'Degraded' | 'Reconnecting' | 'Disconnected'} ClientConnectionState
 *
 * @typedef {object} TargetCapabilitiesLike
 * @property {number} protocolVersion
 * @property {'readOpen' | 'legacyFollow'} sessionReadMode
 * @property {boolean} stagedRead
 * @property {boolean} bots
 * @property {boolean} worktrees
 * @property {boolean} streamingTransfer
 * @property {boolean} [creditsLedger]
 * @property {boolean} [coldExport]
 * @property {boolean} [handoffCert]
 *
 * @typedef {object} TargetRefLike
 * @property {string} connectionId
 * @property {'local' | 'primary-cloud' | 'peer-device' | 'other-cloud'} kind
 * @property {string} providerId
 * @property {string} endpointId
 * @property {string} nodeId
 * @property {string} spaceId
 * @property {{ origin: string, userId: string, tenantId: string | null }} partition
 * @property {string} trustTier
 * @property {string} computeBilling
 * @property {string} modelBilling
 * @property {string} displayName
 *
 * @typedef {object} EnvironmentClientRegistration
 * @property {string} targetKey
 * @property {TargetRefLike} targetRef
 * @property {string} gatewayOrigin
 * @property {string} gatewayToken
 * @property {ClientConnectionState} [state]
 * @property {Partial<TargetCapabilitiesLike>} [capabilities]
 * @property {number} [generationId]
 * @property {(channel: string, endpoint: string, payload: unknown, signal: AbortSignal, uplink?: AsyncIterable<unknown>) => AsyncIterable<unknown>} [openStreamImpl]
 * @property {Pick<EnvironmentClient, 'rpc'|'botsRpc'|'fileUpload'|'botsEvents'|'streamBotsEvents'>} [relay]
 * @property {() => void} [onResetStreams]
 *
 * @typedef {object} EnvironmentClient
 * @property {string} targetKey
 * @property {Readonly<TargetRefLike>} targetRef
 * @property {ClientConnectionState} state
 * @property {Readonly<TargetCapabilitiesLike>} capabilities
 * @property {number} generationId
 * @property {string} baseUrl
 * @property {string} wsBaseUrl
 * @property {{
 *   call: (channel: string, endpoint: string, payload?: unknown, signal?: AbortSignal) => Promise<unknown>,
 *   open: (channel: string, endpoint: string, payload: unknown, signal: AbortSignal, uplink?: AsyncIterable<unknown>) => AsyncIterable<unknown>,
 *   resetStreams: () => void,
 * }} rpc
 * @property {{ fetch: (input: string, init?: RequestInit) => Promise<Response> }} fileUpload
 * @property {(method: string, params?: Record<string, unknown>, signal?: AbortSignal) => Promise<unknown>} botsRpc
 * @property {(options?: { lastEventId?: string | null, signal?: AbortSignal, headers?: Record<string, string>, onEvent?: (ev: import('./fetch-sse').SseEventMessage) => void, onOpen?: (info: { status: number, headers: Headers }) => void, onError?: (err: Error) => void }) => ReturnType<typeof openFetchSse>} botsEvents
 * @property {(options?: { lastEventId?: string | null, signal?: AbortSignal, headers?: Record<string, string> }) => AsyncGenerator<import('./fetch-sse').SseEventMessage, void, void>} streamBotsEvents
 * @property {(signal?: AbortSignal) => Promise<unknown>} fetchModelCatalog
 * @property {(path?: string) => unknown} openWebSocket
 * @property {() => void} dispose
 * @property {() => 'readOpen' | 'legacyFollow'} getSessionReadMode
 * @property {(nextState: ClientConnectionState) => void} setState
 * @property {(caps: Partial<TargetCapabilitiesLike>) => void} updateCapabilities
 *
 * @typedef {object} EnvironmentRegistryOptions
 * @property {(key: string, native: string) => string} [sessionKey]
 * @property {typeof fetch} [fetchImpl]
 * @property {(url: string, protocols: string[]) => unknown} [createWebSocket]
 */

/**
 * Normalize capabilities with conservative v1 defaults.
 * @param {Partial<TargetCapabilitiesLike> | undefined} raw
 * @returns {Readonly<TargetCapabilitiesLike>}
 */
function normalizeCapabilities(raw = {}) {
  return Object.freeze({
    protocolVersion: typeof raw.protocolVersion === 'number' ? raw.protocolVersion : 1,
    sessionReadMode: raw.sessionReadMode === 'readOpen' ? 'readOpen' : 'legacyFollow',
    stagedRead: raw.stagedRead === true,
    bots: raw.bots !== false,
    worktrees: raw.worktrees === true,
    streamingTransfer: raw.streamingTransfer === true,
    creditsLedger: raw.creditsLedger === true,
    coldExport: raw.coldExport === true,
    handoffCert: raw.handoffCert === true,
  });
}

/**
 * Create a thin `EnvironmentRegistry` managing target-keyed `EnvironmentClient`
 * instances, session-to-target bindings, and Harness `__DSH_TRANSPORT__` /
 * `__DSH_FILE_UPLOAD__` adapters.
 * @param {EnvironmentRegistryOptions} [options]
 */
function createEnvironmentRegistry(options = {}) {
  const fetchFn = options.fetchImpl || ((...args) => globalThis.fetch(...args));
  const createWs = options.createWebSocket || ((url, protocols) => {
    const WsCtor = /** @type {typeof WebSocket | undefined} */ (globalThis.WebSocket);
    if (typeof WsCtor !== 'function') {
      throw new EnvClientError('ENV_CLIENT_WS_UNAVAILABLE', 'WebSocket constructor is unavailable in this runtime');
    }
    return new WsCtor(url, protocols);
  });

  /** @type {Map<string, EnvironmentClient>} */
  const clients = new Map();
  /** @type {Map<string, string>} */
  const sessionToTarget = new Map();
  /** @type {Map<string, string>} */
  const nativeIds = new Map();
  const botSessions = new Set();
  /** @type {Set<() => void>} */
  const listeners = new Set();

  function notify() {
    for (const listener of [...listeners]) {
      try {
        listener();
      } catch {
        // Isolate subscriber errors.
      }
    }
  }

  /**
   * Build an `EnvironmentClient` bound strictly to `reg.targetKey`.
   * @param {EnvironmentClientRegistration} reg
   * @returns {EnvironmentClient}
   */
  function buildClient(reg) {
    const cleanOrigin = reg.gatewayOrigin.replace(/\/+$/, '');
    const baseUrl = `${cleanOrigin}/env/${encodeURIComponent(reg.targetKey)}`;
    const wsBaseUrl = `${toWsOrigin(cleanOrigin)}/env/${encodeURIComponent(reg.targetKey)}`;
    const targetRef = Object.freeze({ ...reg.targetRef });
    const generationId = typeof reg.generationId === 'number' ? reg.generationId : 1;

    /** @type {ClientConnectionState} */
    let state = reg.state || 'Idle';
    /** @type {Readonly<TargetCapabilitiesLike>} */
    let capabilities = normalizeCapabilities(reg.capabilities);
    /** @type {Set<AbortController>} */
    const activeStreamControllers = new Set();
    const lifetime = new AbortController();
    const mux = createStreamMux(() => /** @type {WebSocket} */ (openWebSocket()));
    /** @param {AbortSignal|null} [signal] */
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
     */
    async function fetchModelCatalog(signal) {
      const result = /** @type {any} */ (await rpc.call('/api', 'models/catalog', { args: {} }, signal));
      if (!result?.ok) throw new EnvClientError(result?.error?.code || 'MODEL_CATALOG_FAILED', 'Could not load target models');
      return result.value;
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
      targetRef,
      get state() { return state; },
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
      openWebSocket,
      getSessionReadMode: () => capabilities.sessionReadMode,
      dispose() {
        lifetime.abort();
        rpc.resetStreams();
        state = 'Disconnected';
      },
      setState(nextState) {
        state = nextState;
        notify();
      },
      updateCapabilities(caps) {
        capabilities = normalizeCapabilities({ ...capabilities, ...caps });
        notify();
      },
    };
    return client;
  }

  /**
   * Register or replace an `EnvironmentClient` for `reg.targetKey`.
   * Rejects stale registrations with a lower `generationId` than the live client.
   * @param {EnvironmentClientRegistration} reg
   * @returns {EnvironmentClient}
   */
  function register(reg) {
    if (!reg || typeof reg.targetKey !== 'string' || !reg.targetKey.trim()) {
      throw new EnvClientError('VALIDATION_ERROR', 'register requires a non-empty targetKey');
    }
    const existing = clients.get(reg.targetKey);
    const incomingGen = typeof reg.generationId === 'number' ? reg.generationId : 1;
    if (existing && incomingGen < existing.generationId) {
      return existing;
    }
    const client = buildClient(reg);
    existing?.dispose();
    clients.set(reg.targetKey, client);
    notify();
    return client;
  }

  /**
   * Remove a target client ONLY when `generationId` (if given) matches the live entry.
   * @param {string} targetKey
   * @param {number} [generationId]
   * @returns {boolean}
   */
  function unregister(targetKey, generationId) {
    const existing = clients.get(targetKey);
    if (!existing) return false;
    if (generationId !== undefined && existing.generationId !== generationId) {
      return false;
    }
    existing.dispose();
    clients.delete(targetKey);
    for (const [sessKey, boundTarget] of [...sessionToTarget.entries()]) {
      if (boundTarget === targetKey) unbindSession(sessKey);
    }
    notify();
    return true;
  }

  /**
   * @param {string} targetKey
   * @returns {EnvironmentClient | null}
   */
  function get(targetKey) {
    return clients.get(targetKey) ?? null;
  }

  /**
   * @param {string} targetKey
   * @returns {EnvironmentClient}
   */
  function requireClient(targetKey) {
    const client = clients.get(targetKey);
    if (!client) {
      throw new EnvClientError('ENV_CLIENT_UNKNOWN_TARGET', `No EnvironmentClient registered for targetKey "${targetKey}"`, { targetKey });
    }
    return client;
  }

  /**
   * Bind a `clientSessionKey` (or session identifier) to its owning `targetKey`.
   * @param {string} clientSessionKey
   * @param {string} targetKey
   * @param {string} [nativeSessionId]
   */
  function bindSession(clientSessionKey, targetKey, nativeSessionId) {
    if (!clientSessionKey || !targetKey) {
      throw new EnvClientError('VALIDATION_ERROR', 'bindSession requires clientSessionKey and targetKey');
    }
    requireClient(targetKey);
    const existing = sessionToTarget.get(clientSessionKey);
    if (existing && existing !== targetKey) throw new EnvClientError('SESSION_TARGET_CONFLICT', 'Session belongs to another target');
    const previousId = nativeIds.get(clientSessionKey);
    if (nativeSessionId && previousId && previousId !== nativeSessionId) {
      throw new EnvClientError('SESSION_TARGET_CONFLICT', 'Session key already bound to another session');
    }
    sessionToTarget.set(clientSessionKey, targetKey);
    if (nativeSessionId) nativeIds.set(clientSessionKey, nativeSessionId);
  }

  /**
   * @param {string} clientSessionKey
   */
  function unbindSession(clientSessionKey) {
    sessionToTarget.delete(clientSessionKey);
    nativeIds.delete(clientSessionKey);
    botSessions.delete(clientSessionKey);
  }

  /**
   * Resolve owning `targetKey` for a bound `clientSessionKey`.
   * @param {string} clientSessionKey
   * @returns {string | null}
   */
  function resolveSessionTarget(clientSessionKey) {
    return sessionToTarget.get(clientSessionKey) ?? null;
  }

  /**
   * Get the owning `EnvironmentClient` for a bound `clientSessionKey`.
   * Never silently falls back to local Host.
   * @param {string} clientSessionKey
   * @returns {EnvironmentClient}
   */
  function getClientForSession(clientSessionKey) {
    const targetKey = sessionToTarget.get(clientSessionKey);
    if (!targetKey) {
      throw new EnvClientError(
        'ENV_CLIENT_UNBOUND_SESSION',
        `Session "${clientSessionKey}" is not bound to any targetKey`,
        { clientSessionKey },
      );
    }
    return requireClient(targetKey);
  }

  /**
   * Route `models/catalog` strictly to `clientSessionKey`'s owning `targetKey`.
   * @param {string} clientSessionKey
   * @param {AbortSignal} [signal]
   */
  async function fetchModelCatalogForSession(clientSessionKey, signal) {
    return await getClientForSession(clientSessionKey).fetchModelCatalog(signal);
  }

  /**
   * Build Harness-compatible `globalThis.__DSH_TRANSPORT__` and
   * `globalThis.__DSH_FILE_UPLOAD__` adapters routed strictly by `targetKey`.
   * @param {{ getActiveTargetKey: () => string | null, getTargetKeyForSession?: (sessionId: string) => string | null }} routing
   */
  function createHarnessTransportAdapter(routing) {
    /**
     * Resolve target client for an incoming Harness RPC payload.
     * Strictly uses explicit `payload.targetKey` -> bound `clientSessionKey` ->
     * `getTargetKeyForSession(sessionId)` -> `getActiveTargetKey()` (NEVER defaults
     * a cloud session to `'local'`).
     * @param {unknown} payload
     * @returns {EnvironmentClient}
     */
    function resolveClientFromPayload(payload) {
      const address = requestAddress(payload);
      if (address.targetKey) return requireClient(address.targetKey);
      if (address.clientSessionKey) return getClientForSession(address.clientSessionKey);
      for (const sid of [address.sessionId, address.parentSessionId]) {
        if (!sid) continue;
        const key = sessionToTarget.get(sid) || routing.getTargetKeyForSession?.(sid);
        if (key) return requireClient(key);
      }
      if (address.sessionId || address.parentSessionId) {
        throw new EnvClientError('ENV_CLIENT_UNBOUND_SESSION', 'Session address has no target');
      }
      const activeKey = routing.getActiveTargetKey();
      if (!activeKey) {
        throw new EnvClientError('ENV_CLIENT_NO_ACTIVE_TARGET', 'No active targetKey available for Harness transport');
      }
      return requireClient(activeKey);
    }

    const transport = {
      rpc: {
        /**
         * @param {string} channel
         * @param {string} endpoint
         * @param {unknown} [payload]
         * @param {AbortSignal} [signal]
         */
        call(channel, endpoint, payload, signal) {
          const client = resolveClientFromPayload(payload);
          return client.rpc.call(channel, endpoint, payload, signal);
        },
        /**
         * @param {string} channel
         * @param {string} endpoint
         * @param {unknown} payload
         * @param {AbortSignal} signal
         * @param {AsyncIterable<unknown>} [uplink]
         */
        open(channel, endpoint, payload, signal, uplink) {
          const client = resolveClientFromPayload(payload);
          return client.rpc.open(channel, endpoint, payload, signal, uplink);
        },
        resetStreams() {
          const activeKey = routing.getActiveTargetKey();
          if (activeKey) {
            clients.get(activeKey)?.rpc.resetStreams();
          }
        },
      },
      /** @param {string} sessionId */
      getSessionReadMode(sessionId) {
        const key = sessionToTarget.get(sessionId) || routing.getTargetKeyForSession?.(sessionId);
        return key ? requireClient(key).getSessionReadMode() : undefined;
      },
      get streamBaseUrl() {
        const activeKey = routing.getActiveTargetKey();
        return activeKey ? (clients.get(activeKey)?.baseUrl ?? undefined) : undefined;
      },
      /**
       * @param {string} urlOrPath
       */
      createWebSocket(urlOrPath) {
        const activeKey = routing.getActiveTargetKey();
        if (!activeKey) {
          throw new EnvClientError('ENV_CLIENT_NO_ACTIVE_TARGET', 'No active targetKey available for WebSocket');
        }
        const client = requireClient(activeKey);
        if (/^[A-Za-z][A-Za-z0-9+.-]*:/.test(urlOrPath) || urlOrPath.startsWith('//')) {
          const parsed = new URL(urlOrPath);
          const expectedWsOrigin = new URL(client.wsBaseUrl).origin;
          const prefix = `/env/${encodeURIComponent(client.targetKey)}/`;
          if (parsed.origin !== expectedWsOrigin || !parsed.pathname.startsWith(prefix)) {
            throw new EnvClientError('ENV_CLIENT_FORBIDDEN_URL', `Cross-origin or cross-target WebSocket URL blocked: ${urlOrPath}`);
          }
          const subPath = parsed.pathname.slice(prefix.length - 1);
          return client.openWebSocket(`${subPath}${parsed.search}`);
        }
        return client.openWebSocket(urlOrPath);
      },
    };

    const fileUpload = {
      /**
       * @param {string} input
       * @param {RequestInit & { targetKey?: string, clientSessionKey?: string }} [init]
       */
      fetch(input, init) {
        const client = resolveClientFromPayload(init);
        return client.fileUpload.fetch(input, init);
      },
    };

    return { transport, fileUpload };
  }

  /**
   * @param {() => void} listener
   * @returns {() => void}
   */
  function subscribe(listener) {
    listeners.add(listener);
    return () => { listeners.delete(listener); };
  }

  return {
    register,
    unregister,
    get,
    requireClient,
    list: () => [...clients.values()],
    bindSession,
    unbindSession,
    resolveSessionTarget,
    /** @param {string} key */
    nativeSessionId: (key) => nativeIds.get(key) ?? null,
    /** @param {string} key */
    isBotSession: (key) => botSessions.has(key),
    getClientForSession,
    fetchModelCatalogForSession,
    createHarnessTransportAdapter,
    subscribe,
  };
}

module.exports = {
  requestAddress,
  EnvClientError,
  createEnvironmentRegistry,
};
