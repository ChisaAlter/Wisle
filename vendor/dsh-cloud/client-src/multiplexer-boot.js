/**
 * Browser-side cloud-multiplexer bootstrap bridge (`multiplexer-boot.js`).
 *
 * When Wisle Cloud is signed in and `proxyBaseUrl` is ready, initializes and
 * dynamically updates `createWisleCloudMultiplexer` on `window.__DSH_TRANSPORT__`
 * and `window.__DSH_FILE_UPLOAD__`.
 * Enforces `deviceState` tombstone/foreign/broken/canConnect isolation, and
 * performs zero mutations in signed-out desktop or pure local `dsh web`.
 */

import { reportedTarget, targetUnavailable } from './execution-location.js';
import { getActiveCloudLocale, translateCloud } from './locales.js';
import {
  authContextOf,
  canConsumeCloudShare,
  resolveVerifiedAccountHubSpaceId,
  sameAuthContext,
} from './cloud-store-normalize.js';
import muxPkg from '../../../src/shared/cloud-multiplexer/index.js';
import { createPeerRefreshTracker } from './multiplexer-peer-refresh.js';
import {
  isDeviceBlocked,
  normalizeDeviceState,
  resolveCloudBridge,
} from './cloud-store.js';
import {
  createHarnessRpcBackend,
  trimTrailingSlashes,
} from './harness-rpc-backend.js';

const { createWisleCloudMultiplexer, decodeCloudId, isPeerVirtualId } = muxPkg;

/**
 * Strip leading `/` and `api/` prefix identically to `id-routing.js` `normalizeEndpoint`.
 * @param {unknown} endpoint
 * @returns {string}
 */
function normalizeEndpoint(endpoint) {
  let clean = typeof endpoint === 'string' ? endpoint.trim() : '';
  if (clean.startsWith('/api/')) clean = clean.slice(5);
  else if (clean.startsWith('api/')) clean = clean.slice(4);
  else if (clean.startsWith('/')) clean = clean.slice(1);
  return clean;
}

/**
 * While the newly selected Space pairs, keep the local WS but no non-hub cloud backends.
 * Allows read-only Account Hub consumption on `broken` / `unpaired` / `orphaned` via
 * `canConsumeCloudShare`, while keeping `tombstone`, `foreign`, and `stopped` strictly fail-closed.
 * @param {Record<string, any>} state
 * @param {boolean} alreadyMounted
 */
function canMountMux(state, alreadyMounted) {
  if (!state?.signedIn || typeof state.proxyBaseUrl !== 'string' || state.proxyBaseUrl.trim() === '') {
    return false;
  }
  if (!canConsumeCloudShare(state)) {
    return false;
  }
  if (!isDeviceBlocked(state)) return true;
  if (resolveVerifiedAccountHubSpaceId(state)) return true;
  return Boolean(alreadyMounted && state.deviceState?.state === 'unpaired');
}

/**
 * Resolve the dual-Space mount plan: verified personal `accountHubSpaceId` (when Cloud Share
 * consumption is allowed) plus optional `activeSpaceId` (when device pairing is healthy).
 * @param {Record<string, any>} state
 * @returns {Array<{ spaceId: string, isHub: boolean }>}
 */
function resolveMountedSpaces(state) {
  if (!state?.signedIn || !state.proxyBaseUrl || !canConsumeCloudShare(state)) return [];
  /** @type {Array<{ spaceId: string, isHub: boolean }>} */
  const mounted = [];
  const seen = new Set();
  const hubSpaceId = resolveVerifiedAccountHubSpaceId(state);
  if (hubSpaceId) {
    mounted.push({ spaceId: hubSpaceId, isHub: true });
    seen.add(hubSpaceId);
  }
  const activeSpaceId = typeof state.activeSpaceId === 'string' ? state.activeSpaceId.trim() : '';
  if (activeSpaceId && !seen.has(activeSpaceId) && !isDeviceBlocked(state)) {
    mounted.push({ spaceId: activeSpaceId, isHub: false });
    seen.add(activeSpaceId);
  }
  return mounted;
}

/**
 * Resolve active Space ID fallback from state.
 * @param {Record<string, any>} state
 */
function pickSpaceId(state) {
  if (state.activeSpaceId) return state.activeSpaceId;
  const first = Array.isArray(state.spaces) ? state.spaces[0] : null;
  return first?.spaceId || first?.id || '';
}

/**
 * Resolve target device ID for `cloud-local-target` routing.
 * Prefers an explicitly selected remote device when present.
 * @param {Record<string, any>} state
 */
function pickLocalDeviceId(state) {
  if (typeof state.targetDeviceId === 'string' && state.targetDeviceId.trim()) {
    return state.targetDeviceId.trim();
  }
  if (state.deviceState?.deviceId) return state.deviceState.deviceId;
  const localDev = Array.isArray(state.devices)
    ? state.devices.find((d) => Boolean(d?.isCurrent || d?.current))
    : null;
  return localDev?.deviceId || localDev?.id || 'local-desktop';
}

/**
 * Build a cloud `session/create` / `workspace/create` routing choice for `spaceId`.
 * Preserves `cloud-local-target` only when `spaceId` matches the active Space so
 * cross-space device IDs never leak, while enforcing availability checks on the active Space.
 * @param {Record<string, any>} state
 * @param {string | undefined} target
 * @param {string} spaceId
 * @param {string} locale
 */
function resolveCloudCreateChoice(state, target, spaceId, locale) {
  const sameActiveSpace = !state.activeSpaceId || !spaceId || spaceId === state.activeSpaceId;
  const effectiveTarget = sameActiveSpace && target === 'cloud-local-target' ? 'cloud-local-target' : 'cloud-sandbox';
  if (sameActiveSpace) {
    const reason = targetUnavailable(state, effectiveTarget, effectiveTarget === 'cloud-local-target' ? state.targetDeviceId : '');
    if (reason) {
      return { backend: 'cloud', spaceId, unavailableReason: translateCloud(locale, reason) };
    }
  }
  if (effectiveTarget === 'cloud-local-target') {
    return {
      backend: 'cloud',
      spaceId,
      mode: 'local-target',
      executionTarget: {
        kind: 'local-daemon',
        deviceId: pickLocalDeviceId(state),
      },
    };
  }
  return { backend: 'cloud', spaceId, mode: 'sandbox' };
}

/**
 * Resolve multiplexer `session/create` & `workspace/create` execution target
 * from the active cloud UI state.
 * @param {() => Record<string, any>} getState
 */
function createTargetResolver(getState, getCreateOverride) {
  return (ctx) => {
    const override = typeof getCreateOverride === 'function' ? getCreateOverride(ctx) : null;
    if (override) {
      return override;
    }
    if (ctx?.inferredTarget?.backend === 'local') {
      return { backend: 'local', mode: 'local' };
    }
    const state = getState();
    const target = state.executionTarget;
    const locale = getActiveCloudLocale() || globalThis.navigator?.language || 'en';
    if (ctx?.inferredTarget?.backend === 'cloud') {
      const spaceId = ctx.inferredTarget.spaceId || pickSpaceId(state);
      if (ctx.inferredTarget.shareSource === 'live-peer' || isPeerVirtualId(ctx.inferredTarget.virtualId)) {
        return {
          backend: 'cloud',
          spaceId,
          mode: 'live-peer',
          ...(typeof ctx.inferredTarget.originDeviceId === 'string' && ctx.inferredTarget.originDeviceId
            ? { targetDeviceId: ctx.inferredTarget.originDeviceId }
            : {}),
        };
      }
      return resolveCloudCreateChoice(state, target, spaceId, locale);
    }
    if (!target || target === 'local') return { backend: 'local', mode: 'local' };
    return resolveCloudCreateChoice(state, target, pickSpaceId(state), locale);
  };
}

/**
 * Build a Harness HTTP + `/api/remote.mux` WS backend descriptor.
 * Defaults to `credentials: 'omit'` + `wisle.v1` when `spaceId` is set, and `credentials: 'include'` for local fallback.
 * @param {{
 *   spaceId: string | null,
 *   baseUrl: string,
 *   credentials?: 'include' | 'omit' | 'same-origin',
 *   wsProtocols?: string[],
 *   isAvailable: () => boolean,
 *   fetchImpl?: typeof fetch,
 *   wsFactory?: (url: string, protocols?: string[]) => any,
 *   locationObj?: any,
 * }} params
 */
export function createHttpBackendDescriptor(params) {
  return createHarnessRpcBackend(params);
}

/**
 * Wrap pre-existing window transport hooks as a multiplexer local backend descriptor.
 * When `originalTransport` is omitted (standard Electron / web boot before transport hook),
 * preserves `credentials: 'include'` and speaks Harness JSON RPC + `/api/remote.mux` WS.
 * @param {any} originalTransport
 * @param {any} originalFileUpload
 * @param {typeof fetch} [fetchImpl]
 * @param {(url: string, protocols?: string[]) => any} [wsFactory]
 * @param {any} [locationObj]
 */
function buildLocalBackend(originalTransport, originalFileUpload, fetchImpl, wsFactory, locationObj) {
  const fallback = createHarnessRpcBackend({
    spaceId: null,
    baseUrl: '',
    credentials: 'include',
    isAvailable: () => true,
    fetchImpl,
    wsFactory,
    locationObj,
  });
  const hasOriginalRpc = Boolean(originalTransport && originalTransport.rpc);
  return {
    isAvailable: () => true,
    fetch: originalFileUpload && typeof originalFileUpload.fetch === 'function'
      ? originalFileUpload.fetch.bind(originalFileUpload)
      : fallback.fetch,
    rpc: hasOriginalRpc
      ? originalTransport.rpc
      : fallback.rpc,
    ...(hasOriginalRpc ? {} : { resetStreams: fallback.resetStreams }),
    dispose: () => {
      if (!originalTransport?.rpc) fallback.dispose();
    },
  };
}

/**
 * Build dual-Space cloud backend descriptors (`accountHubSpaceId` + optional `activeTeamSpaceId`)
 * pointed at `${proxyBaseUrl}/${spaceId}/spaces/${spaceId}`.
 * Reuses existing unchanged backend instances so switching Team Spaces NEVER tears down
 * the Account Hub stream or WebSocket, and checks Hub liveness with `{ checkSpace: false }`.
 * @param {Record<string, any>} state
 * @param {() => Record<string, any>} readState
 * @param {((spaceId: string, state: Record<string, any>) => any)} [customFactory]
 * @param {{ fetchImpl?: typeof fetch, wsFactory?: (url: string, protocols?: string[]) => any }} [opts]
 * @param {Map<string, { key: string, backend: any }>} [existingBySpace]
 * @returns {{ list: any[], nextBySpace: Map<string, { key: string, backend: any }>, changedSpaceIds: string[], disposed: any[] }}
 */
function buildCloudBackends(state, readState, customFactory, opts = {}, existingBySpace = new Map()) {
  const specs = resolveMountedSpaces(state);
  const baseRoot = trimTrailingSlashes(state.proxyBaseUrl);
  const context = authContextOf(state);
  /** @type {any[]} */
  const list = [];
  /** @type {Map<string, { key: string, backend: any }>} */
  const nextBySpace = new Map();
  /** @type {string[]} */
  const changedSpaceIds = [];

  for (const { spaceId, isHub } of specs) {
    const reuseKey = JSON.stringify([
      spaceId,
      isHub,
      baseRoot,
      context.serverOrigin,
      context.userId,
      isHub ? '' : context.activeSpaceId,
    ]);
    const existing = existingBySpace.get(spaceId);
    if (existing && existing.key === reuseKey) {
      list.push(existing.backend);
      nextBySpace.set(spaceId, existing);
      continue;
    }
    let backend;
    if (typeof customFactory === 'function') {
      backend = customFactory(spaceId, state);
    } else {
      const encodedSpace = encodeURIComponent(spaceId);
      backend = createHarnessRpcBackend({
        spaceId,
        baseUrl: `${baseRoot}/${encodedSpace}/spaces/${encodedSpace}`,
        credentials: 'omit',
        wsProtocols: ['wisle.v1'],
        fetchImpl: opts.fetchImpl,
        wsFactory: opts.wsFactory,
        isAvailable: isHub
          ? () => {
            const cur = readState();
            return Boolean(
              cur.proxyBaseUrl
              && canConsumeCloudShare(cur)
              && sameAuthContext(context, authContextOf(cur), { checkSpace: false }),
            );
          }
          : () => {
            const cur = readState();
            return Boolean(
              cur.proxyBaseUrl
              && !isDeviceBlocked(cur)
              && sameAuthContext(context, authContextOf(cur)),
            );
          },
      });
    }
    list.push(backend);
    nextBySpace.set(spaceId, { key: reuseKey, backend });
    changedSpaceIds.push(spaceId);
  }

  /** @type {any[]} */
  const disposed = [];
  for (const [spaceId, entry] of existingBySpace.entries()) {
    const kept = nextBySpace.get(spaceId);
    if (!kept || kept.backend !== entry.backend) {
      disposed.push(entry.backend);
    }
  }
  return { list, nextBySpace, changedSpaceIds, disposed };
}

/**
 * Sync confirmed cloud execution targets from `session/list` or `api-session/added` summaries into `cloudStore`.
 * @param {readonly any[]} summaries
 * @param {any} store
 */
function syncCloudSummaryTargets(summaries, store) {
  if (!store || !Array.isArray(summaries) || summaries.length === 0) return;
  /** @type {Array<{ sessionId: string, mode: 'cloud-local-target' | 'cloud-sandbox', spaceId: string, deviceId: string }>} */
  const entries = [];
  for (const summary of summaries) {
    if (!summary || typeof summary !== 'object' || typeof summary.sessionId !== 'string') continue;
    const parsed = decodeCloudId(summary.sessionId);
    if (!parsed) continue;
    const reported = reportedTarget(summary);
    if (reported.mode === 'cloud-unconfirmed') continue;
    entries.push({
      sessionId: summary.sessionId,
      mode: /** @type {'cloud-local-target' | 'cloud-sandbox'} */ (reported.mode),
      spaceId: parsed.spaceId,
      deviceId: reported.deviceId,
    });
  }
  if (entries.length === 0) return;
  if (typeof store.syncSessionTargets === 'function') {
    store.syncSessionTargets(entries);
    return;
  }
  for (const entry of entries) {
    store.recordSessionTarget?.(entry.sessionId, entry.mode, { spaceId: entry.spaceId, deviceId: entry.deviceId });
  }
}

/**
 * Observe `$events` frames to mirror newly added cloud session execution targets into `cloudStore`.
 * @param {AsyncIterable<any>} source
 * @param {any} store
 */
async function* tapCloudEventTargets(source, store) {
  for await (const frame of source) {
    if (frame?.type === 'emit' && frame.event === 'api-session/added' && Array.isArray(frame.args) && frame.args[0]) {
      syncCloudSummaryTargets([frame.args[0]], store);
    }
    yield frame;
  }
}

/** @param {{ muxRpc: any, channel: string, endpoint: string, payload: any, callOpts: any, context: ReturnType<typeof authContextOf>, response: any, getEffectiveState: () => Record<string, any>, store: any }} opts */
async function settleSessionListCall({ muxRpc, channel, endpoint, payload, callOpts, context, response, getEffectiveState, store }) {
  const currentCtx = authContextOf(getEffectiveState());
  if (!sameAuthContext(context, currentCtx)) {
    if (sameAuthContext(context, currentCtx, { checkSpace: false })) {
      const retried = await muxRpc.call(channel, endpoint, payload, callOpts);
      if (retried?.ok && Array.isArray(retried.value?.items)) syncCloudSummaryTargets(retried.value.items, store);
      return retried;
    }
    return { ok: false, error: { code: 'gateway/carrier-lost', message: 'Cloud account changed' } };
  }
  if (response?.ok && Array.isArray(response.value?.items)) {
    syncCloudSummaryTargets(response.value.items, store);
  }
  return response;
}

/** @param {{ context: ReturnType<typeof authContextOf>, response: any, getEffectiveState: () => Record<string, any>, store: any }} opts */
export function settleSessionCreateCall({ context, response, getEffectiveState, store }) {
  if (!response?.ok || !response?.value?.sessionId || !store) return response;
  const parsed = decodeCloudId(response.value.sessionId);
  if (!parsed) return response;
  const currentState = getEffectiveState();
  const isHubSession = parsed.spaceId === resolveVerifiedAccountHubSpaceId(currentState);
  if (!sameAuthContext(context, authContextOf(currentState), { checkSpace: !isHubSession })) {
    return { ok: false, error: { code: 'gateway/carrier-lost', message: 'Cloud context changed during session creation' } };
  }
  let reported = reportedTarget(response.value);
  if (
    reported.mode === 'cloud-unconfirmed'
    && response.value.session
    && typeof response.value.session === 'object'
    && !Array.isArray(response.value.session)
  ) {
    reported = reportedTarget(response.value.session);
  }
  store.recordSessionTarget(response.value.sessionId, reported.mode, {
    spaceId: parsed.spaceId,
    deviceId: reported.deviceId,
  });
  return response;
}

/**
 * Restore or clear window transport globals to their exact pre-bootstrap values.
 * @param {any} win
 * @param {{ hadTransport: boolean, transport: any, hadFileUpload: boolean, fileUpload: any }} snapshot
 */
function restoreWindowGlobals(win, snapshot) {
  if (!win) return;
  if (snapshot.hadTransport) win.__DSH_TRANSPORT__ = snapshot.transport;
  else delete win.__DSH_TRANSPORT__;
  if (snapshot.hadFileUpload) win.__DSH_FILE_UPLOAD__ = snapshot.fileUpload;
  else delete win.__DSH_FILE_UPLOAD__;
}

/**
 * Bootstrap and maintain `createWisleCloudMultiplexer` on `window.__DSH_TRANSPORT__`
 * and `window.__DSH_FILE_UPLOAD__`.
 * @param {{
 *   cloudApi?: any,
 *   cloudStore?: any,
 *   refreshSessions?: () => void | Promise<void>,
 *   onAccountContextCleared?: (info: { reason: 'sign-out' | 'account-switch' | 'signed-out-boot', previousContext: any, nextContext: any }) => void,
 *   connection?: { reconnect?: () => void } | null,
 *   getConnection?: () => ({ reconnect?: () => void } | null | undefined),
 *   windowObj?: any,
 *   createLocalBackend?: (origTransport: any, origUpload: any) => any,
 *   createCloudBackend?: (spaceId: string, state: Record<string, any>) => any,
 *   fetchImpl?: typeof fetch,
 *   wsFactory?: (url: string, protocols?: string[]) => any,
 * }} [options]
 */
export function bootstrapCloudMultiplexer(options = {}) {
  const win = options.windowObj ?? (typeof globalThis !== 'undefined' ? /** @type {any} */ (globalThis).window : null);
  const cloudApi = resolveCloudBridge(options.cloudApi);
  const store = options.cloudStore || null;

  if (!cloudApi) {
    return {
      isActive: () => false,
      getMux: () => null,
      applyState: () => false,
      sync: async () => false,
      dispose: () => undefined,
    };
  }

  const original = {
    hadTransport: Boolean(win && Object.prototype.hasOwnProperty.call(win, '__DSH_TRANSPORT__')),
    transport: win ? win.__DSH_TRANSPORT__ : undefined,
    hadFileUpload: Boolean(win && Object.prototype.hasOwnProperty.call(win, '__DSH_FILE_UPLOAD__')),
    fileUpload: win ? win.__DSH_FILE_UPLOAD__ : undefined,
  };

  let latestState = store ? store.getSnapshot() : { signedIn: false, proxyBaseUrl: null, deviceState: normalizeDeviceState('unpaired') };
  /** @type {any} */
  let mux = null;
  let activeLocalBackend = null;
  let activeCloudBackends = [];
  /** @type {Map<string, { key: string, backend: any }>} */
  let activeCloudBySpace = new Map();
  let attachedSignature = '';
  let disposed = false;
  /** @type {(() => void) | null} */
  let offCloud = null;
  /** @type {(() => void) | null} */
  let offStore = null;

  const peerRefresh = createPeerRefreshTracker({
    refreshSessions: options.refreshSessions,
    isDisposed: () => disposed,
    hasActiveCloud: () => mux !== null && activeCloudBackends.length > 0,
  });

  const getEffectiveState = () => {
    if (!store) return latestState;
    const snap = store.getSnapshot();
    return snap.loaded ? snap : latestState;
  };

  const getPeerState = () => {
    const snap = store ? store.getSnapshot() : null;
    const hasStoreDevices = Boolean(
      (Array.isArray(snap?.serverDevices) && snap.serverDevices.length > 0)
      || (Array.isArray(snap?.devices) && snap.devices.length > 0),
    );
    return hasStoreDevices ? snap : latestState;
  };

  const triggerReconnect = () => {
    const conn = (typeof options.getConnection === 'function' ? options.getConnection() : null) || options.connection || null;
    if (conn && typeof conn.reconnect === 'function') {
      try {
        conn.reconnect();
      } catch {
        /* Keep transport switch resilient if connection loop has not started yet. */
      }
    }
  };

  const computeSignature = (state) => JSON.stringify([
    authContextOf(state),
    resolveVerifiedAccountHubSpaceId(state),
    trimTrailingSlashes(state.proxyBaseUrl),
    isDeviceBlocked(state),
    canConsumeCloudShare(state),
  ]);

  const disposeBackends = (list) => {
    for (const item of list) {
      try {
        item?.dispose?.();
      } catch {
        /* Ignore backend disposer error. */
      }
    }
  };

  const attachMux = (state) => {
    const built = buildCloudBackends(state, getEffectiveState, options.createCloudBackend, {
      fetchImpl: options.fetchImpl,
      wsFactory: options.wsFactory,
    }, activeCloudBySpace);
    const cloudList = built.list;
    const primary = cloudList[0] || null;
    if (!mux) {
      const localBackend = typeof options.createLocalBackend === 'function'
        ? options.createLocalBackend(original.transport, original.fileUpload)
        : buildLocalBackend(
          original.transport,
          original.fileUpload,
          options.fetchImpl,
          options.wsFactory,
          win?.location,
        );
      activeLocalBackend = localBackend;
      activeCloudBackends = cloudList;
      activeCloudBySpace = built.nextBySpace;
      mux = createWisleCloudMultiplexer({
        local: localBackend,
        cloud: primary,
        clouds: cloudList,
        getActiveSpaceId: () => pickSpaceId(getEffectiveState()),
        getSelfMachineId: () => {
          const cur = getEffectiveState();
          return cur.machineId || cur.cloudShare?.machineId || cur.deviceState?.machineId || '';
        },
        ...(typeof cloudApi?.resolveWorkspaceGitRemotes === 'function'
          ? {
            resolveWorkspaceGitRemotes: (/** @type {string[]} */ paths) => cloudApi.resolveWorkspaceGitRemotes({ paths }),
          }
          : {}),
        targetResolver: createTargetResolver(
          getEffectiveState,
          (ctx) => (typeof store?.matchCreateTargetOverride === 'function' ? store.matchCreateTargetOverride(ctx) : null),
        ),
      });
      if (win) {
        const muxRpc = mux.transport.rpc;
        const wrappedRpc = {
          call: async (channel, endpoint, payload, callOpts) => {
            const context = authContextOf(getEffectiveState());
            const response = await muxRpc.call(channel, endpoint, payload, callOpts);
            if (response && response.ok === false && response.error?.code === 'LIVE_PEER_DELETE_SOURCE_ONLY') {
              const locale = getActiveCloudLocale() || globalThis.navigator?.language || 'en';
              return {
                ...response,
                error: {
                  ...response.error,
                  message: translateCloud(locale, 'cloudShare.livePeerDeleteSourceOnly'),
                },
              };
            }
            const normalizedEndpoint = normalizeEndpoint(endpoint);
            if (normalizedEndpoint === 'session/list') {
              return settleSessionListCall({ muxRpc, channel, endpoint, payload, callOpts, context, response, getEffectiveState, store });
            }
            if (normalizedEndpoint === 'session/create' || normalizedEndpoint === 'session/ensureBlank') {
              return settleSessionCreateCall({ context, response, getEffectiveState, store });
            }
            return response;
          },
          open: (channel, endpoint, payload, signal, uplink) => {
            const stream = muxRpc.open(channel, endpoint, payload, signal, uplink);
            if (store && normalizeEndpoint(endpoint) === '$events') {
              return tapCloudEventTargets(stream, store);
            }
            return stream;
          },
          resetStreams: (reason) => {
            const backendReset = typeof activeLocalBackend?.resetStreams === 'function'
              ? activeLocalBackend.resetStreams
              : null;
            const rpcReset = typeof activeLocalBackend?.rpc?.resetStreams === 'function'
              ? activeLocalBackend.rpc.resetStreams
              : null;
            backendReset?.(reason);
            if (rpcReset && rpcReset !== backendReset) {
              rpcReset.call(activeLocalBackend.rpc, reason);
            }
          },
        };
        win.__DSH_TRANSPORT__ = { ...(original.transport || {}), rpc: wrappedRpc };
        win.__DSH_FILE_UPLOAD__ = mux.fileUpload;
      }
      return built.changedSpaceIds;
    }
    activeCloudBackends = cloudList;
    activeCloudBySpace = built.nextBySpace;
    mux.setActiveSpaceId?.(pickSpaceId(state));
    mux.setCloud(primary, cloudList);
    disposeBackends(built.disposed);
    return built.changedSpaceIds;
  };

  const detachMux = () => {
    if (!mux) return false;
    mux.dispose();
    mux = null;
    disposeBackends(activeCloudBackends);
    activeCloudBackends = [];
    activeCloudBySpace = new Map();
    try {
      activeLocalBackend?.dispose?.();
    } catch {
      /* Ignore local backend disposer error. */
    }
    activeLocalBackend = null;
    attachedSignature = '';
    peerRefresh.reset();
    restoreWindowGlobals(win, original);
    return true;
  };

  const reconnectChangedSpaces = (/** @type {string[] | undefined} */ changedSpaceIds) => {
    if (Array.isArray(changedSpaceIds) && changedSpaceIds.length > 0) {
      for (const changedSpaceId of changedSpaceIds) {
        mux?.$mux?.reconnectCloud?.(changedSpaceId);
      }
      return;
    }
    if (activeCloudBackends.length === 0) {
      mux?.$mux?.reconnectCloud?.();
    }
  };

  /** @param {any} previousContext @param {any} nextContext @param {Record<string, any>} rawState @param {boolean} sameAccount */
  const notifyAccountClearedIfNeeded = (previousContext, nextContext, rawState, sameAccount) => {
    const accountCleared = Boolean(previousContext.signedIn) && (!nextContext.signedIn || !sameAccount);
    const signedOutBoot = !previousContext.signedIn && !nextContext.signedIn && Boolean(rawState.loaded);
    if (!accountCleared && !signedOutBoot) return;
    try {
      options.onAccountContextCleared?.({
        reason: accountCleared ? (nextContext.signedIn ? 'account-switch' : 'sign-out') : 'signed-out-boot',
        previousContext,
        nextContext,
      });
    } catch {
      /* Keep multiplexer transition resilient if UI cleanup throws. */
    }
  };

  const applyState = (rawState) => {
    if (disposed || !rawState || typeof rawState !== 'object') return false;
    const previousContext = authContextOf(latestState);
    latestState = {
      ...latestState,
      ...rawState,
      deviceState: rawState.deviceState !== undefined
        ? normalizeDeviceState(rawState.deviceState, latestState.deviceState)
        : latestState.deviceState,
    };
    const nextContext = authContextOf(latestState);
    const sameAccount = sameAuthContext(previousContext, nextContext, { checkSpace: false });
    notifyAccountClearedIfNeeded(previousContext, nextContext, rawState, sameAccount);
    if (!canMountMux(latestState, sameAccount && Boolean(attachedSignature))) {
      if (detachMux()) triggerReconnect();
      return false;
    }
    if (!sameAccount) detachMux();
    const wasActive = mux !== null;
    const prevSignature = attachedSignature;
    const nextSignature = computeSignature(latestState);
    if (!wasActive) {
      attachMux(latestState);
      attachedSignature = nextSignature;
      peerRefresh.snapshotPeers(getPeerState());
      triggerReconnect();
      if (activeCloudBackends.length > 0) {
        peerRefresh.schedule();
      }
    } else if (prevSignature !== nextSignature) {
      const changedSpaceIds = attachMux(latestState);
      attachedSignature = nextSignature;
      peerRefresh.snapshotPeers(getPeerState());
      reconnectChangedSpaces(changedSpaceIds);
      peerRefresh.runNow();
    } else {
      peerRefresh.observePeers(getPeerState());
    }
    return true;
  };

  /** @type {Promise<boolean> | null} */
  let syncInFlight = null;

  const sync = () => {
    if (syncInFlight) return syncInFlight;
    /** @type {Promise<boolean> | null} */
    let req = null;
    req = (async () => {
      try {
        const raw = await cloudApi.getState();
        return applyState(raw);
      } catch {
        /* Preserve local transport on failed state probe. */
        return false;
      } finally {
        if (syncInFlight === req) syncInFlight = null;
      }
    })();
    syncInFlight = req;
    return req;
  };

  if (typeof cloudApi.onStateChanged === 'function') {
    const unsub = cloudApi.onStateChanged((nextState) => {
      applyState(nextState);
    });
    offCloud = typeof unsub === 'function' ? unsub : null;
  }

  if (store && typeof store.subscribe === 'function') {
    const unsub = store.subscribe(() => {
      if (disposed || !mux) return;
      peerRefresh.observePeers(getPeerState());
    });
    offStore = typeof unsub === 'function' ? unsub : null;
  }

  return {
    isActive: () => mux !== null,
    getMux: () => mux,
    applyState,
    sync,
    dispose: () => {
      disposed = true;
      peerRefresh.cancel();
      if (offCloud) {
        offCloud();
        offCloud = null;
      }
      if (offStore) {
        offStore();
        offStore = null;
      }
      detachMux();
    },
  };
}
