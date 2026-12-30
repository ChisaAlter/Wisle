'use strict';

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

const { EnvClientError, requestAddress } = require('./gateway-request');
const { buildEnvironmentClient } = require('./environment-client');
/**
 * @typedef {'Idle' | 'Probing' | 'Warming' | 'Sleeping' | 'Connected' | 'Degraded' | 'Reconnecting' | 'Disconnected'} ClientConnectionState
 *
 * @typedef {object} TargetCapabilitiesLike
 * @property {number} protocolVersion
 * @property {'readOpen' | 'legacyFollow'} sessionReadMode
 * @property {boolean} [ensureBlank]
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
 * @property {string | null} [authState]
 * @property {string | null} [runtimeState]
 * @property {string | null} [linkState]
 * @property {Record<string, boolean> | null} [accessGates]
 * @property {Partial<TargetCapabilitiesLike>} [capabilities]
 * @property {number} [generationId]
 * @property {(channel: string, endpoint: string, payload: unknown, signal: AbortSignal, uplink?: AsyncIterable<unknown>) => AsyncIterable<unknown>} [openStreamImpl]
 * @property {Pick<EnvironmentClient, 'rpc'|'botsRpc'|'fileUpload'|'botsEvents'|'streamBotsEvents'>} [relay]
 * @property {() => void} [onResetStreams]
 *
 * @typedef {object} TargetRefPatch
 * @property {Partial<TargetRefLike>} [targetRef]
 * @property {ClientConnectionState} [state]
 * @property {string | null} [authState]
 * @property {string | null} [runtimeState]
 * @property {string | null} [linkState]
 * @property {Record<string, boolean> | null} [accessGates]
 * @property {Partial<TargetCapabilitiesLike>} [capabilities]
 *
 * @typedef {object} KnownTargetRecord
 * @property {string} targetKey
 * @property {Readonly<TargetRefLike>} targetRef
 * @property {number} generationId
 * @property {ClientConnectionState} state
 * @property {string | null} authState
 * @property {string | null} runtimeState
 * @property {string | null} linkState
 * @property {Readonly<Record<string, boolean>> | null} accessGates
 *
 * @typedef {object} ModelCatalogOptions
 * @property {boolean} [passive]
 * @property {boolean} [interactive]
 * @property {boolean} [wake]
 * @property {'passive' | 'interactive'} [intent]
 *
 * @typedef {object} EnvironmentClient
 * @property {string} targetKey
 * @property {Readonly<TargetRefLike>} targetRef
 * @property {ClientConnectionState} state
 * @property {string | null} authState
 * @property {string | null} runtimeState
 * @property {string | null} linkState
 * @property {Readonly<Record<string, boolean>> | null} accessGates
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
 * @property {(options?: { lastEventId?: string | null, signal?: AbortSignal, headers?: Record<string, string>, onEvent?: (ev: import('./fetch-sse').SseEventMessage) => void, onOpen?: (info: { status: number, headers: Headers }) => void, onError?: (err: Error) => void }) => ReturnType<typeof import('./fetch-sse').openFetchSse>} botsEvents
 * @property {(options?: { lastEventId?: string | null, signal?: AbortSignal, headers?: Record<string, string> }) => AsyncGenerator<import('./fetch-sse').SseEventMessage, void, void>} streamBotsEvents
 * @property {(signal?: AbortSignal, opts?: ModelCatalogOptions) => Promise<unknown>} fetchModelCatalog
 * @property {(handler: ((signal?: AbortSignal, opts?: ModelCatalogOptions) => Promise<unknown>) | null) => void} setModelCatalogHandler
 * @property {(path?: string) => unknown} openWebSocket
 * @property {() => void} dispose
 * @property {() => 'readOpen' | 'legacyFollow'} getSessionReadMode
 * @property {(nextState: ClientConnectionState) => void} setState
 * @property {(caps: Partial<TargetCapabilitiesLike>) => void} updateCapabilities
 * @property {(patch: TargetRefPatch & Partial<TargetRefLike>) => boolean} updateTargetRef
 *
 * @typedef {object} EnvironmentRegistryOptions
 * @property {(key: string, native: string) => string} [sessionKey]
 * @property {typeof fetch} [fetchImpl]
 * @property {(url: string, protocols: string[]) => unknown} [createWebSocket]
 */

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

  /** @param {EnvironmentClient} client @returns {Readonly<KnownTargetRecord>} */
  function knownTarget(client) {
    return Object.freeze({
      targetKey: client.targetKey,
      targetRef: client.targetRef,
      generationId: client.generationId,
      state: client.state,
      authState: client.authState,
      runtimeState: client.runtimeState,
      linkState: client.linkState,
      accessGates: client.accessGates,
    });
  }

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
   * Register or replace an `EnvironmentClient` for `reg.targetKey`.
   * Rejects stale registrations with a lower `generationId` than the live client.
   * Preserves `sessionToTarget`, `nativeIds`, and `botSessions` on same-target refresh.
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
    const client = buildEnvironmentClient(reg, {
      generationId: incomingGen,
      fetchFn,
      createWs,
      options,
      resolveSessionTarget,
      nativeIds,
      bindSession,
      botSessions,
      notify,
    });
    existing?.dispose();
    clients.set(reg.targetKey, client);
    notify();
    return client;
  }

  /**
   * Update metadata, connection state, 3-axis state, or access gates for a registered
   * target without disposing transport or wiping session bindings.
   * @param {string} targetKey
   * @param {TargetRefPatch & Partial<TargetRefLike>} patch
   * @returns {boolean}
   */
  function updateTargetRef(targetKey, patch) {
    const existing = clients.get(targetKey);
    if (!existing) return false;
    existing.updateTargetRef(patch);
    return true;
  }

  /**
   * Suspend in-flight streams for a target while preserving logical identity
   * and all session/bot bindings (`sessionToTarget`, `nativeIds`, `botSessions`).
   * @param {string} targetKey
   * @param {number | { generationId?: number, state?: ClientConnectionState, authState?: string | null, runtimeState?: string | null, linkState?: string | null, accessGates?: Record<string, boolean> | null }} [optionsOrGen]
   * @returns {boolean}
   */
  function suspend(targetKey, optionsOrGen = {}) {
    const opts = typeof optionsOrGen === 'number' ? { generationId: optionsOrGen } : optionsOrGen;
    const existing = clients.get(targetKey);
    if (!existing) return false;
    if (opts.generationId !== undefined && existing.generationId !== opts.generationId) {
      return false;
    }
    existing.rpc.resetStreams();
    existing.updateTargetRef({
      state: opts.state ?? 'Sleeping',
      authState: opts.authState,
      runtimeState: opts.runtimeState,
      linkState: opts.linkState,
      accessGates: opts.accessGates,
    });
    return true;
  }

  /**
   * Mark a target as transiently reconnecting, resetting in-flight streams without
   * removing its logical identity or wiping session/bot bindings.
   * @param {string} targetKey
   * @param {number | { generationId?: number, authState?: string | null, runtimeState?: string | null, linkState?: string | null, accessGates?: Record<string, boolean> | null }} [optionsOrGen]
   * @returns {boolean}
   */
  function markReconnecting(targetKey, optionsOrGen = {}) {
    const opts = typeof optionsOrGen === 'number' ? { generationId: optionsOrGen } : optionsOrGen;
    return suspend(targetKey, {
      ...opts,
      state: 'Reconnecting',
      linkState: opts.linkState !== undefined ? opts.linkState : 'reconnecting',
    });
  }

  /**
   * Remove a target client ONLY when `generationId` (if given) matches the live entry.
   * Reserved for explicit logout, account removal, or confirmed auth revocation.
   * @param {string} targetKey
   * @param {number} [generationId]
   * @returns {boolean}
   */
  function unregister(targetKey, generationId) {
    const existing = clients.get(targetKey);
    if (!existing || (generationId !== undefined && existing.generationId !== generationId)) return false;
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
    updateTargetRef,
    suspend,
    markReconnecting,
    get,
    getKnown: (/** @type {string} */ targetKey) => {
      const client = clients.get(targetKey);
      return client ? knownTarget(client) : null;
    },
    listKnown: () => Array.from(clients.values(), knownTarget),
    hasKnown: (/** @type {string} */ targetKey) => clients.has(targetKey),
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
