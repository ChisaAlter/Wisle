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
import { authContextOf, sameAuthContext } from './cloud-store-normalize.js';
import muxPkg from '../../../src/shared/cloud-multiplexer/index.js';
import {
  isDeviceBlocked,
  normalizeDeviceState,
  resolveCloudBridge,
} from './cloud-store.js';
import {
  createHarnessRpcBackend,
  trimTrailingSlashes,
} from './harness-rpc-backend.js';

const { createWisleCloudMultiplexer, decodeCloudId } = muxPkg;

/**
 * While the newly selected Space pairs, keep the local WS but no cloud backends.
 * @param {Record<string, any>} state
 * @param {boolean} alreadyMounted
 */
function canMountMux(state, alreadyMounted) {
  return Boolean(
    state.signedIn
    && typeof state.proxyBaseUrl === 'string'
    && state.proxyBaseUrl.trim() !== ''
    && (!isDeviceBlocked(state) || (alreadyMounted && state.deviceState?.state === 'unpaired'))
  );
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
 * Build cloud backend descriptors pointed at `${proxyBaseUrl}/${spaceId}/spaces/${spaceId}`
 * so `cloud-proxy` strips `/cloud-proxy/<spaceId>` and forwards `/spaces/<spaceId>/api/*` + `/api/remote.mux`.
 * @param {Record<string, any>} state
 * @param {() => Record<string, any>} readState
 * @param {((spaceId: string, state: Record<string, any>) => any)} [customFactory]
 * @param {{ fetchImpl?: typeof fetch, wsFactory?: (url: string, protocols?: string[]) => any }} [opts]
 */
function buildCloudBackends(state, readState, customFactory, opts = {}) {
  if (!state.signedIn || !state.proxyBaseUrl || isDeviceBlocked(state)) return [];
  // Membership is not a request to open every workspace on this account.
  const spaceId = state.activeSpaceId;
  if (!spaceId) return [];
  if (typeof customFactory === 'function') return [customFactory(spaceId, state)];
  const baseRoot = trimTrailingSlashes(state.proxyBaseUrl);
  const encodedSpace = encodeURIComponent(spaceId);
  const context = authContextOf(state);
  return [createHarnessRpcBackend({
    spaceId,
    baseUrl: `${baseRoot}/${encodedSpace}/spaces/${encodedSpace}`,
    credentials: 'omit',
    wsProtocols: ['wisle.v1'],
    fetchImpl: opts.fetchImpl,
    wsFactory: opts.wsFactory,
    isAvailable: () => {
      const cur = readState();
      return Boolean(cur.proxyBaseUrl && !isDeviceBlocked(cur) && sameAuthContext(context, authContextOf(cur)));
    },
  })];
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
function settleSessionCreateCall({ context, response, getEffectiveState, store }) {
  if (!response?.ok || !response?.value?.sessionId || !store) return response;
  const parsed = decodeCloudId(response.value.sessionId);
  if (!parsed) return response;
  if (!sameAuthContext(context, authContextOf(getEffectiveState()))) {
    return { ok: false, error: { code: 'gateway/carrier-lost', message: 'Cloud context changed during session creation' } };
  }
  const { mode, deviceId } = reportedTarget(response.value);
  store.recordSessionTarget(response.value.sessionId, mode, {
    spaceId: parsed.spaceId,
    deviceId,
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
  let mux = null;
  let activeLocalBackend = null;
  let activeCloudBackends = [];
  let attachedSignature = '';
  let disposed = false;
  /** @type {(() => void) | null} */
  let offCloud = null;

  const getEffectiveState = () => {
    if (!store) return latestState;
    const snap = store.getSnapshot();
    return snap.loaded ? snap : latestState;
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

  const computeSignature = (state) => JSON.stringify([authContextOf(state), trimTrailingSlashes(state.proxyBaseUrl), isDeviceBlocked(state)]);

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
    const cloudList = buildCloudBackends(state, getEffectiveState, options.createCloudBackend, {
      fetchImpl: options.fetchImpl,
      wsFactory: options.wsFactory,
    });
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
      mux = createWisleCloudMultiplexer({
        local: localBackend,
        cloud: primary,
        clouds: cloudList,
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
            if (endpoint === 'session/list') {
              return settleSessionListCall({ muxRpc, channel, endpoint, payload, callOpts, context, response, getEffectiveState, store });
            }
            if (endpoint === 'session/create') {
              return settleSessionCreateCall({ context, response, getEffectiveState, store });
            }
            return response;
          },
          open: (channel, endpoint, payload, signal, uplink) => {
            const stream = muxRpc.open(channel, endpoint, payload, signal, uplink);
            const cleanEp = String(endpoint || '').replace(/^\/+/, '');
            if (store && (cleanEp === '$events' || cleanEp === 'api/$events')) {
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
      return;
    }
    const prevClouds = activeCloudBackends;
    activeCloudBackends = cloudList;
    mux.setCloud(primary, cloudList);
    disposeBackends(prevClouds);
  };

  const detachMux = () => {
    if (!mux) return false;
    mux.dispose();
    mux = null;
    disposeBackends(activeCloudBackends);
    activeCloudBackends = [];
    try {
      activeLocalBackend?.dispose?.();
    } catch {
      /* Ignore local backend disposer error. */
    }
    activeLocalBackend = null;
    attachedSignature = '';
    restoreWindowGlobals(win, original);
    return true;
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
    const sameAccount = sameAuthContext(previousContext, authContextOf(latestState), { checkSpace: false });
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
      triggerReconnect();
    } else if (prevSignature !== nextSignature) {
      attachMux(latestState);
      attachedSignature = nextSignature;
      mux?.$mux?.reconnectCloud?.();
      void options.refreshSessions?.();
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

  return {
    isActive: () => mux !== null,
    getMux: () => mux,
    applyState,
    sync,
    dispose: () => {
      disposed = true;
      if (offCloud) {
        offCloud();
        offCloud = null;
      }
      detachMux();
    },
  };
}
