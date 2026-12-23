'use strict';

/**
 * Dual-backend ClientTransportHooks factory (`createDualBackendTransport`):
 * - Compatible with Harness `window.__DSH_TRANSPORT__` (`ClientTransportHooks`).
 * - Routes 20+ session/workspace-scoped namespaces transparently by authoritative routing table.
 * - Aggregates `workspace/follow`, `session/control`, `session/list`, `session/search`, `session/projections`.
 * - Routes `session/create` & `workspace/create` via explicit `targetResolver` (local / cloud sandbox / cloud + local target).
 * - Explicitly routes Host global settings namespaces (`settings`/`credentials`/`llm`/`mcpServers`/`account`/...) to local.
 */

const {
  LIVE_PEER_DELETE_SOURCE_ONLY,
  createIdRouter,
  createSelfEchoTracker,
  extractTargetFromCall,
  isHostGlobalEndpoint,
  isPlainRecord,
  normalizeEndpoint,
} = require('./id-routing.js');
const {
  rewritePayloadToRaw,
  rewriteValueToVirtual,
} = require('./wire-rewriter.js');
const {
  errorToRpcFailure,
  normalizeBackend,
  rpcError,
} = require('./stream-utils.js');
const { createEventsMultiplexer } = require('./events-mux.js');
const { createAggregators } = require('./aggregators.js');
const { createVisibilityTracker } = require('./visibility.js');

const AGGREGATED_ENDPOINTS = Object.freeze([
  'workspace/follow',
  'session/control',
  'session/list',
  'session/search',
  'session/projections',
]);

/**
 * @typedef {Object} TargetResolverChoice
 * @property {'local' | 'cloud'} backend
 * @property {string} [spaceId]
 * @property {'local' | 'sandbox' | 'local-target' | 'cloud-sandbox' | 'cloud-local-target' | 'live-peer'} [mode]
 * @property {Record<string, unknown>} [executionTarget]
 * @property {string} [targetDeviceId]
 * @property {string} [unavailableReason]
 * @property {(args: Record<string, unknown>) => Record<string, unknown>} [patchArgs]
 */

/**
 * @typedef {Object} TargetResolverContext
 * @property {'session/create' | 'session/ensureBlank' | 'workspace/create'} endpoint
 * @property {unknown} payload
 * @property {Record<string, unknown>} args
 * @property {import('./id-routing.js').IdRouter} router
 * @property {import('./id-routing.js').TargetResolution} inferredTarget
 */

/**
 * @typedef {Object} DualTransportOptions
 * @property {import('./stream-utils.js').BackendDescriptor} local
 * @property {import('./stream-utils.js').BackendDescriptor | null} [cloud]
 * @property {readonly import('./stream-utils.js').BackendDescriptor[] | Map<string, import('./stream-utils.js').BackendDescriptor>} [clouds]
 * @property {(ctx: TargetResolverContext) => TargetResolverChoice | 'local' | 'cloud' | null | undefined | Promise<TargetResolverChoice | 'local' | 'cloud' | null | undefined>} [targetResolver]
 * @property {import('./id-routing.js').IdRouter} [router]
 * @property {ReturnType<import('./visibility.js').createVisibilityTracker>} [visibility]
 * @property {ReturnType<typeof createSelfEchoTracker>} [selfEcho]
 * @property {string | null} [selfMachineId]
 * @property {() => string | null | undefined} [getSelfMachineId]
 * @property {string | null} [activeSpaceId]
 * @property {() => string | null | undefined} [getActiveSpaceId]
 * @property {(paths: string[]) => Promise<Record<string, string | null> | { remotes?: Record<string, string | null> }> | Record<string, string | null> | { remotes?: Record<string, string | null> }} [resolveWorkspaceGitRemotes]
 * @property {ReturnType<typeof createEventsMultiplexer>} [eventsMux]
 * @property {number} [cloudListTimeoutMs]
 * @property {number} [backoffBaseMs]
 * @property {number} [backoffFactor]
 * @property {number} [backoffMaxMs]
 * @property {boolean} [jitter]
 * @property {(info: { spaceId: string, state: string, attempt: number, error?: unknown }) => void} [onCloudStateChange]
 * @property {(info: { spaceId: string, clientId: string, host: unknown, attempt: number, isReconnect: boolean }) => void} [onCloudRecovered]
 * @property {(info: { spaceId: string, error: unknown }) => void} [onCloudError]
 */

/**
 * Unwrap the innermost args record for `targetResolver`.
 * @param {unknown} payload
 * @returns {Record<string, unknown>}
 */
function unwrapCreateArgs(payload) {
  if (!isPlainRecord(payload)) return {};
  const level1 = isPlainRecord(payload.args) ? payload.args : payload;
  if (isPlainRecord(level1.request)) return level1.request;
  return level1;
}

/**
 * Apply optional execution target metadata onto a create payload when `targetResolver` asks for it.
 * @param {unknown} payload
 * @param {TargetResolverChoice} choice
 * @returns {unknown}
 */
function applyCreateChoiceToPayload(payload, choice) {
  const hasPatch = typeof choice.patchArgs === 'function';
  const hasExec = choice.executionTarget !== undefined;
  const hasDevice = typeof choice.targetDeviceId === 'string' && choice.targetDeviceId.length > 0;
  if (!hasPatch && !hasExec && !hasDevice) return payload;

  /** @param {Record<string, unknown>} args */
  const transform = (args) => {
    let next = { ...args };
    if (hasExec) next.executionTarget = choice.executionTarget;
    if (hasDevice) next.targetDeviceId = choice.targetDeviceId;
    if (hasPatch && choice.patchArgs) next = choice.patchArgs(next);
    return next;
  };

  if (isPlainRecord(payload) && isPlainRecord(payload.args)) {
    if (isPlainRecord(payload.args.request)) {
      return { ...payload, args: { ...payload.args, request: transform(payload.args.request) } };
    }
    return { ...payload, args: transform(payload.args) };
  }
  if (isPlainRecord(payload)) {
    if (isPlainRecord(payload.request)) {
      return { ...payload, request: transform(payload.request) };
    }
    return transform(payload);
  }
  return payload;
}

/**
 * Normalize the return value from `targetResolver`.
 * @param {TargetResolverChoice | 'local' | 'cloud' | null | undefined} rawChoice
 * @param {import('./id-routing.js').TargetResolution} inferred
 * @param {string | undefined} defaultSpaceId
 * @returns {TargetResolverChoice}
 */
function normalizeTargetChoice(rawChoice, inferred, defaultSpaceId) {
  if (rawChoice === 'local') return { backend: 'local', mode: 'local' };
  if (rawChoice === 'cloud') {
    return {
      backend: 'cloud',
      mode: 'sandbox',
      ...(defaultSpaceId ? { spaceId: defaultSpaceId } : {}),
    };
  }
  if (rawChoice && typeof rawChoice === 'object') {
    if (rawChoice.backend === 'cloud') {
      const spaceId = rawChoice.spaceId || (inferred.backend === 'cloud' ? inferred.spaceId || undefined : undefined) || defaultSpaceId;
      return { ...rawChoice, ...(spaceId ? { spaceId } : {}) };
    }
    return rawChoice;
  }
  if (inferred.backend === 'cloud') {
    const isLivePeer = Boolean(/** @type {any} */ (inferred).shareSource === 'live-peer');
    return {
      backend: 'cloud',
      mode: isLivePeer ? 'live-peer' : 'sandbox',
      ...(inferred.spaceId ? { spaceId: inferred.spaceId } : {}),
    };
  }
  return { backend: 'local', mode: 'local' };
}

/**
 * Create an Error tagged with a Harness Gateway error code for stream rejections.
 * @param {string} code
 * @param {string} message
 * @returns {Error & { code: string, details: Record<string, unknown> }}
 */
function taggedStreamError(code, message) {
  const err = /** @type {Error & { code: string, details: Record<string, unknown> }} */ (new Error(message));
  err.code = code;
  err.details = {};
  return err;
}

/**
 * Create a Harness-compatible `ClientTransportHooks` dual-backend multiplexer.
 * @param {DualTransportOptions} options
 */
function createDualBackendTransport(options) {
  if (!options || !options.local) {
    throw new TypeError('transport-mux: options.local is required');
  }
  const router = options.router || createIdRouter();
  const visibility = options.visibility || createVisibilityTracker();
  const selfEcho = options.selfEcho || createSelfEchoTracker(options.getSelfMachineId ?? options.selfMachineId);
  const local = normalizeBackend('local', options.local);
  /**
   * Track actively followed cloud virtual session IDs (ref-counted while subscribed, and
   * retained across non-aborted stream errors such as `peer/offline` until the caller aborts,
   * deletes the session, or disconnects the space) so open managed Bot views can receive
   * `api-session/added` recovery without leaking unopened Bot sessions into sidebar lists.
   * @type {Set<string>}
   */
  const activeFollowedSessions = new Set();
  /** @type {Set<string>} */
  const peerOfflineFollowedSessions = new Set();
  /** @type {Map<string, number>} */
  const activeFollowCounts = new Map();
  const eventsMux = options.eventsMux || createEventsMultiplexer({
    local: options.local,
    cloud: options.cloud,
    clouds: options.clouds,
    router,
    visibility,
    selfEcho,
    isSessionActivelyFollowed: (sessionId) => (
      activeFollowedSessions.has(sessionId) || peerOfflineFollowedSessions.has(sessionId)
    ),
    backoffBaseMs: options.backoffBaseMs,
    backoffFactor: options.backoffFactor,
    backoffMaxMs: options.backoffMaxMs,
    jitter: options.jitter,
    onCloudStateChange: options.onCloudStateChange,
    onCloudRecovered: options.onCloudRecovered,
    onCloudError: options.onCloudError,
  });
  const cloudBackends = eventsMux.cloudBackends;
  const aggregators = createAggregators({
    local,
    cloudBackends,
    router,
    eventsMux,
    visibility,
    selfEcho,
    resolveWorkspaceGitRemotes: options.resolveWorkspaceGitRemotes,
    cloudListTimeoutMs: options.cloudListTimeoutMs,
    backoffBaseMs: options.backoffBaseMs,
    backoffFactor: options.backoffFactor,
    backoffMaxMs: options.backoffMaxMs,
    jitter: options.jitter,
  });

  let activeSpaceId = typeof options.activeSpaceId === 'string' && options.activeSpaceId.trim()
    ? options.activeSpaceId.trim()
    : null;

  const defaultCloudSpaceId = () => {
    const explicit = typeof options.getActiveSpaceId === 'function'
      ? options.getActiveSpaceId()
      : activeSpaceId;
    if (typeof explicit === 'string' && explicit.trim() && cloudBackends.has(explicit.trim())) {
      return explicit.trim();
    }
    return cloudBackends.keys().next().value;
  };

  /**
   * Check whether a resolved cloud target represents a `shareSource === 'live-peer'` entity.
   * @param {import('./id-routing.js').TargetResolution} target
   */
  const resolveLivePeerMeta = (target) => {
    if (target.backend !== 'cloud' || !target.virtualId) return null;
    const entityKind = target.kind === 'workspace' ? 'workspace' : 'session';
    const tracked = selfEcho.getLivePeerInfo(entityKind, target.virtualId);
    if (tracked) return tracked;
    if (entityKind === 'session' && target.spaceId) {
      const cached = aggregators.cloudSessionCache.get(target.spaceId)?.get(target.virtualId);
      if (cached && cached.shareSource === 'live-peer') {
        return {
          shareSource: /** @type {const} */ ('live-peer'),
          ...(typeof cached.originMachineId === 'string' ? { originMachineId: cached.originMachineId } : {}),
          ...(typeof cached.originDeviceId === 'string' ? { originDeviceId: cached.originDeviceId } : {}),
          ...(typeof cached.originHostName === 'string' ? { originHostName: cached.originHostName } : {}),
          spaceId: target.spaceId,
        };
      }
    }
    return null;
  };

  /**
   * @param {'session/create' | 'session/ensureBlank' | 'workspace/create'} normalized
   * @param {unknown} payload
   * @param {AbortSignal | undefined} signal
   * @returns {Promise<import('./stream-utils.js').RpcResult>}
   */
  async function dispatchLocalCreate(normalized, payload, signal) {
    const res = await local.rpc.call('/api', normalized, payload, signal);
    if (!res.ok || !isPlainRecord(res.value)) return res;
    if (normalized !== 'workspace/create' && typeof res.value.sessionId === 'string') {
      router.registerLocal('session', res.value.sessionId);
      return res;
    }
    if (normalized === 'workspace/create' && isPlainRecord(res.value.workspace) && typeof res.value.workspace.workspaceId === 'string') {
      router.registerLocal('workspace', res.value.workspace.workspaceId);
    }
    return res;
  }

  /**
   * @param {'session/create' | 'session/ensureBlank' | 'workspace/create'} normalized
   * @param {unknown} payload
   * @param {TargetResolverChoice} choice
   * @param {AbortSignal | undefined} signal
   * @returns {Promise<import('./stream-utils.js').RpcResult>}
   */
  async function dispatchCloudCreate(normalized, payload, choice, signal) {
    if (choice.unavailableReason) return rpcError('gateway/carrier-lost', choice.unavailableReason);
    const spaceId = choice.spaceId;
    if (!spaceId) {
      return rpcError('gateway/carrier-lost', `No cloud space configured for ${normalized}`);
    }
    const cloudBackend = cloudBackends.get(spaceId);
    if (!cloudBackend || !cloudBackend.isAvailable()) {
      return rpcError('gateway/carrier-lost', `Cloud space "${spaceId}" is unavailable for ${normalized}`, { spaceId });
    }
    const rawPayload = rewritePayloadToRaw(normalized, applyCreateChoiceToPayload(payload, choice), 'cloud', spaceId, router);
    try {
      const res = await cloudBackend.rpc.call('/api', normalized, rawPayload, signal);
      if (!res.ok) return res;
      const rewritten = rewriteValueToVirtual(normalized, res.value, spaceId, router, 'connected');
      // A target requested by the client is not an execution receipt from the server.
      return { ok: true, value: rewritten };
    } catch (error) {
      return errorToRpcFailure(error, 'gateway/carrier-lost');
    }
  }

  /**
   * Handle `session/create` and `workspace/create` via explicit `targetResolver`.
   * @param {'session/create' | 'session/ensureBlank' | 'workspace/create'} normalized
   * @param {unknown} payload
   * @param {AbortSignal} [signal]
   * @returns {Promise<import('./stream-utils.js').RpcResult>}
   */
  async function handleCreateCall(normalized, payload, signal) {
    const rawInferred = extractTargetFromCall(normalized, payload, router);
    if (rawInferred.kind === 'conflict') {
      return rpcError('gateway/bad-request', rawInferred.error || 'Conflicting targets in create call');
    }
    const peerMeta = rawInferred.backend === 'cloud' && rawInferred.virtualId
      ? (selfEcho.getLivePeerInfo('workspace', rawInferred.virtualId)
        || selfEcho.getLivePeerInfo('session', rawInferred.virtualId))
      : null;
    const inferred = peerMeta
      ? {
        ...rawInferred,
        shareSource: 'live-peer',
        ...(peerMeta.originMachineId ? { originMachineId: peerMeta.originMachineId } : {}),
        ...(peerMeta.originDeviceId ? { originDeviceId: peerMeta.originDeviceId } : {}),
        ...(peerMeta.originHostName ? { originHostName: peerMeta.originHostName } : {}),
      }
      : rawInferred;
    const rawChoice = options.targetResolver
      ? await options.targetResolver({
        endpoint: normalized,
        payload,
        args: unwrapCreateArgs(payload),
        router,
        inferredTarget: inferred,
      })
      : undefined;
    const choice = normalizeTargetChoice(rawChoice, inferred, defaultCloudSpaceId());
    if (inferred.backend === 'local' && choice.backend === 'cloud') {
      return rpcError('gateway/bad-request', `Cannot create cloud session inside local workspace/session "${inferred.virtualId}"`);
    }
    if (inferred.backend === 'cloud' && (choice.backend !== 'cloud' || (choice.spaceId && choice.spaceId !== inferred.spaceId))) {
      return rpcError('gateway/bad-request', `Target mismatch against cloud parent "${inferred.virtualId}"`);
    }
    return choice.backend === 'local'
      ? dispatchLocalCreate(normalized, payload, signal)
      : dispatchCloudCreate(normalized, payload, choice, signal);
  }

  /**
   * Perform post-success routing table maintenance for delete calls.
   * @param {string} normalized
   * @param {import('./id-routing.js').TargetResolution} target
   * @param {unknown} value
   */
  function pruneDeletedRoutes(normalized, target, value) {
    if (normalized === 'session/delete' && isPlainRecord(value) && Array.isArray(value.deletedSessionIds)) {
      for (const sid of value.deletedSessionIds) {
        if (typeof sid !== 'string') continue;
        router.remove('session', sid);
        visibility.remove(sid);
        activeFollowedSessions.delete(sid);
        peerOfflineFollowedSessions.delete(sid);
        activeFollowCounts.delete(sid);
        aggregators.cloudProjectionsCache.delete(sid);
        if (target.spaceId) aggregators.cloudSessionCache.get(target.spaceId)?.delete(sid);
      }
      return;
    }
    if (normalized === 'workspace/delete' && target.virtualId) {
      router.remove('workspace', target.virtualId);
    }
  }

  /** @param {string} normalized @param {any} target */
  function guardLivePeerDelete(normalized, target) {
    if (normalized !== 'session/delete' && normalized !== 'workspace/delete') return null;
    const livePeer = resolveLivePeerMeta(target);
    if (!livePeer) return null;
    return rpcError(
      LIVE_PEER_DELETE_SOURCE_ONLY,
      'Shared peer sessions and workspaces can only be deleted on their source device',
      {
        spaceId: target.spaceId,
        ...(target.virtualId ? { targetId: target.virtualId } : {}),
        shareSource: 'live-peer',
        ...(livePeer.originMachineId ? { originMachineId: livePeer.originMachineId } : {}),
      },
    );
  }

  /** @param {string} normalized @param {any} target @param {import('./stream-utils.js').RpcResult} res */
  function syncPagePeerOfflineState(normalized, target, res) {
    if (normalized !== 'session/page' || !target.virtualId) return;
    if (!res.ok && res.error?.code === 'peer/offline') {
      peerOfflineFollowedSessions.add(target.virtualId);
    } else if (res.ok) {
      peerOfflineFollowedSessions.delete(target.virtualId);
    }
  }

  /** @param {string} trackedId @param {AbortSignal | undefined} signal */
  function registerFollowedSession(trackedId, signal) {
    activeFollowedSessions.add(trackedId);
    peerOfflineFollowedSessions.delete(trackedId);
    activeFollowCounts.set(trackedId, (activeFollowCounts.get(trackedId) || 0) + 1);
    if (!signal) return;
    const releaseOnAbort = () => {
      const nextCount = (activeFollowCounts.get(trackedId) || 1) - 1;
      if (nextCount <= 0) {
        activeFollowCounts.delete(trackedId);
        activeFollowedSessions.delete(trackedId);
      } else {
        activeFollowCounts.set(trackedId, nextCount);
      }
    };
    if (signal.aborted) releaseOnAbort();
    else signal.addEventListener('abort', releaseOnAbort, { once: true });
  }

  /**
   * Handle unary RPC calls compatible with `ClientConnectionRpc.call`.
   * @param {string} channel
   * @param {string} endpoint
   * @param {unknown} payload
   * @param {AbortSignal} [signal]
   * @returns {Promise<import('./stream-utils.js').RpcResult>}
   */
  async function call(channel, endpoint, payload, signal) {
    if (channel !== '/api') return local.rpc.call(channel, endpoint, payload, signal);
    const normalized = normalizeEndpoint(endpoint);
    if (normalized === '$events/result') return eventsMux.routeEventResult(endpoint, payload, signal);
    if (normalized === 'session/list') return aggregators.callSessionList(payload, signal);
    if (normalized === 'session/search') return aggregators.callSessionSearch(payload, signal);
    if (normalized === 'session/projections') return aggregators.callSessionProjections(payload, signal);
    if (normalized === 'session/create' || normalized === 'session/ensureBlank' || normalized === 'workspace/create') return handleCreateCall(normalized, payload, signal);
    if (isHostGlobalEndpoint(normalized)) return local.rpc.call(channel, endpoint, payload, signal);

    const target = extractTargetFromCall(normalized, payload, router);
    if (target.kind === 'conflict' || target.kind === 'missing-target') {
      return rpcError('gateway/bad-request', target.error || `Invalid target for ${normalized}`);
    }
    if (target.backend !== 'cloud' || !target.spaceId) return local.rpc.call(channel, endpoint, payload, signal);
    const deleteBlocked = guardLivePeerDelete(normalized, target);
    if (deleteBlocked) return deleteBlocked;

    const cloudBackend = cloudBackends.get(target.spaceId);
    if (!cloudBackend || !cloudBackend.isAvailable()) {
      return rpcError('gateway/carrier-lost', `Cloud space "${target.spaceId}" is unavailable for ${normalized}`, {
        spaceId: target.spaceId,
      });
    }
    const rawPayload = rewritePayloadToRaw(normalized, payload, 'cloud', target.spaceId, router);
    try {
      const res = await cloudBackend.rpc.call(channel, normalized, rawPayload, signal);
      syncPagePeerOfflineState(normalized, target, res);
      if (!res.ok) return res;
      const rewritten = rewriteValueToVirtual(normalized, res.value, target.spaceId, router, 'connected');
      pruneDeletedRoutes(normalized, target, rewritten);
      return { ok: true, value: rewritten };
    } catch (error) {
      return errorToRpcFailure(error, 'gateway/carrier-lost');
    }
  }

  /**
   * Handle logical stream opens compatible with `ClientConnectionRpc.open`.
   * @param {string} channel
   * @param {string} endpoint
   * @param {unknown} payload
   * @param {AbortSignal} signal
   * @param {AsyncIterable<unknown>} [uplink]
   * @returns {AsyncIterable<unknown>}
   */
  function open(channel, endpoint, payload, signal, uplink) {
    if (channel !== '/api') {
      if (typeof local.rpc.open !== 'function') {
        throw new Error(`transport-mux: local backend has no open() for ${channel}/${endpoint}`);
      }
      return local.rpc.open(channel, endpoint, payload, signal, uplink);
    }
    const normalized = normalizeEndpoint(endpoint);
    if (normalized === '$events') return eventsMux.openVirtualEventsStream(payload, signal);
    if (normalized === 'workspace/follow') return aggregators.openWorkspaceFollow(payload, signal);
    if (normalized === 'session/control') return aggregators.openSessionControl(payload, signal);
    if (normalized === 'sessionStatus/follow') return aggregators.openSessionStatusFollow(payload, signal);

    if (isHostGlobalEndpoint(normalized)) {
      if (typeof local.rpc.open !== 'function') {
        throw new Error(`transport-mux: local backend has no open() for ${normalized}`);
      }
      return local.rpc.open(channel, endpoint, payload, signal, uplink);
    }

    const target = extractTargetFromCall(normalized, payload, router);
    if (target.kind === 'conflict' || target.kind === 'missing-target') {
      throw taggedStreamError('gateway/bad-request', target.error || `Invalid stream target for ${normalized}`);
    }
    if (target.backend !== 'cloud' || !target.spaceId) {
      if (typeof local.rpc.open !== 'function') {
        throw new Error(`transport-mux: local backend has no open() for ${normalized}`);
      }
      return local.rpc.open(channel, endpoint, payload, signal, uplink);
    }
    const spaceId = target.spaceId;
    const cloudBackend = cloudBackends.get(spaceId);
    if (!cloudBackend || !cloudBackend.isAvailable() || typeof cloudBackend.rpc.open !== 'function') {
      throw taggedStreamError('gateway/carrier-lost', `Cloud space "${spaceId}" stream unavailable for ${normalized}`);
    }
    const rawPayload = rewritePayloadToRaw(normalized, payload, 'cloud', spaceId, router);
    const source = cloudBackend.rpc.open(channel, normalized, rawPayload, signal, uplink);
    const mapItem = (/** @type {unknown} */ item) => rewriteValueToVirtual(normalized, item, spaceId, router, 'connected');
    if (normalized === 'session/follow' && target.virtualId) {
      registerFollowedSession(target.virtualId, signal);
      return mapFollowedAsyncIterable(source, mapItem, target.virtualId);
    }
    return mapAsyncIterable(source, mapItem);
  }

  /**
   * Wrap a `session/follow` cloud stream so a `peer/offline` failure keeps `trackedId`
   * eligible for `api-session/added` recovery even after `Session.failEventStream()` aborts its signal.
   * @template T, U
   * @param {AsyncIterable<T>} source
   * @param {(item: T) => U} mapper
   * @param {string} trackedId
   * @returns {AsyncGenerator<U>}
   */
  async function* mapFollowedAsyncIterable(source, mapper, trackedId) {
    try {
      for await (const item of source) {
        peerOfflineFollowedSessions.delete(trackedId);
        yield mapper(item);
      }
    } catch (error) {
      const code = error && typeof error === 'object'
        ? (/** @type {any} */ (error).code ?? /** @type {any} */ (error).rpcError?.code)
        : undefined;
      if (code === 'peer/offline') {
        peerOfflineFollowedSessions.add(trackedId);
      }
      throw error;
    }
  }

  /**
   * @template T, U
   * @param {AsyncIterable<T>} source
   * @param {(item: T) => U} mapper
   * @returns {AsyncGenerator<U>}
   */
  async function* mapAsyncIterable(source, mapper) {
    for await (const item of source) {
      yield mapper(item);
    }
  }

  const rawLocal = local.raw;
  return {
    rpc: { call, open },
    ...(rawLocal.loadBundle ? { loadBundle: rawLocal.loadBundle } : {}),
    ...(rawLocal.resolveAsset ? { resolveAsset: rawLocal.resolveAsset } : {}),
    ...(rawLocal.ownsHost !== undefined ? { ownsHost: rawLocal.ownsHost } : {}),
    ...(rawLocal.createWebSocket ? { createWebSocket: rawLocal.createWebSocket } : {}),
    ...(rawLocal.streamBaseUrl !== undefined ? { streamBaseUrl: rawLocal.streamBaseUrl } : {}),
    $mux: {
      aggregators,
      cloudBackends,
      dispose: () => {
        activeFollowedSessions.clear();
        peerOfflineFollowedSessions.clear();
        activeFollowCounts.clear();
        eventsMux.setCloud(null);
        eventsMux.dispose();
      },
      eventsMux,
      getCloudClientId: (/** @type {string | undefined} */ spaceId) => eventsMux.getCloudClientId(spaceId),
      getCloudState: (/** @type {string | undefined} */ spaceId) => eventsMux.getCloudState(spaceId),
      getCloudWorkspaceReadiness: () => aggregators.getCloudWorkspaceReadiness(),
      notifyCloudAvailable: (/** @type {string | undefined} */ spaceId) => eventsMux.notifyCloudAvailable(spaceId),
      reconnectCloud: (/** @type {string | undefined} */ spaceId) => eventsMux.reconnectCloud(spaceId),
      router,
      selfEcho,
      visibility,
      setActiveSpaceId: (/** @type {string | null | undefined} */ nextSpaceId) => {
        activeSpaceId = typeof nextSpaceId === 'string' && nextSpaceId.trim() ? nextSpaceId.trim() : null;
      },
      getActiveSpaceId: () => defaultCloudSpaceId(),
      setCloud: (
        /** @type {import('./stream-utils.js').BackendDescriptor | null | undefined} */ cloud,
        /** @type {readonly import('./stream-utils.js').BackendDescriptor[] | Map<string, import('./stream-utils.js').BackendDescriptor> | undefined} */ clouds,
      ) => {
        eventsMux.setCloud(cloud, clouds);
        for (const sid of [...activeFollowedSessions, ...peerOfflineFollowedSessions]) {
          const prefix = 'cloud:';
          if (!sid.startsWith(prefix)) continue;
          const rest = sid.slice(prefix.length);
          const sepIdx = rest.indexOf(':');
          const space = sepIdx >= 0 ? rest.slice(0, sepIdx) : '';
          if (space && !cloudBackends.has(space)) {
            activeFollowedSessions.delete(sid);
            peerOfflineFollowedSessions.delete(sid);
            activeFollowCounts.delete(sid);
          }
        }
        aggregators.syncSubscriptions();
      },
    },
  };
}

module.exports = {
  createDualBackendTransport,
};
