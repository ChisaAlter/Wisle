'use strict';

/**
 * Dual-stream / dual-RPC aggregators for the 5 merged Harness endpoints:
 * - `workspace/follow`
 * - `session/control`
 * - `session/list`
 * - `session/search`
 * - `session/projections`
 * Plus `sessionStatus/follow` and post-reconnect cloud incremental catch-up.
 */

const {
  createSelfEchoTracker,
  decodeCloudId,
  extractTargetFromCall,
  isPlainRecord,
} = require('./id-routing.js');
const {
  rewriteCloudSessionSummary,
  rewriteProjectionValuesToVirtual,
  rewritePayloadToRaw,
  rewriteValueToVirtual,
} = require('./wire-rewriter.js');
const {
  AsyncQueue,
  combineSignals,
  computeBackoffMs,
  errorToRpcFailure,
  rpcError,
  withOptionalTimeout,
} = require('./stream-utils.js');
const {
  createWorkspaceFollowOpener,
} = require('./workspace-aggregator.js');
const {
  createVisibilityTracker,
  requestIncludesManagedOwners,
} = require('./visibility.js');

/**
 * Create the 5+ aggregation handlers sharing routing tables and cloud projection/list caches.
 * @param {object} deps
 * @param {import('./stream-utils.js').NormalizedBackend} deps.local
 * @param {Map<string, import('./stream-utils.js').NormalizedBackend>} deps.cloudBackends
 * @param {import('./id-routing.js').IdRouter} deps.router
 * @param {ReturnType<import('./events-mux.js').createEventsMultiplexer>} deps.eventsMux
 * @param {ReturnType<import('./visibility.js').createVisibilityTracker>} [deps.visibility]
 * @param {ReturnType<typeof createSelfEchoTracker>} [deps.selfEcho]
 * @param {string | null} [deps.selfMachineId]
 * @param {() => string | null | undefined} [deps.getSelfMachineId]
 * @param {number} [deps.cloudListTimeoutMs]
 * @param {number} [deps.backoffBaseMs]
 * @param {number} [deps.backoffFactor]
 * @param {number} [deps.backoffMaxMs]
 * @param {boolean} [deps.jitter]
 */
function createAggregators(deps) {
  const { local, cloudBackends, router, eventsMux } = deps;
  const visibility = deps.visibility || createVisibilityTracker();
  const selfEcho = deps.selfEcho || createSelfEchoTracker(deps.getSelfMachineId ?? deps.selfMachineId);
  const cloudListTimeoutMs = deps.cloudListTimeoutMs ?? 5_000;
  const cloudListFastTimeoutMs = deps.cloudListTimeoutMs !== undefined
    ? deps.cloudListTimeoutMs
    : Math.min(cloudListTimeoutMs, 350);

  /** @type {Map<string, Map<string, Record<string, unknown>>>} */
  const cloudSessionCache = new Map();
  /** @type {Map<string, { values: Record<string, unknown>, asOfSeq?: number, spaceId: string }>} */
  const cloudProjectionsCache = new Map();
  /** @type {Set<() => void>} */
  const streamWakeListeners = new Set();

  /**
   * @param {string} virtualSessionId
   * @param {string} spaceId
   * @param {Record<string, unknown>} values
   * @param {number} [asOfSeq]
   */
  const recordCloudProjections = (virtualSessionId, spaceId, values, asOfSeq) => {
    const existing = cloudProjectionsCache.get(virtualSessionId);
    const merged = existing ? { ...existing.values, ...values } : { ...values };
    cloudProjectionsCache.set(virtualSessionId, {
      values: merged,
      ...(asOfSeq === undefined ? (existing?.asOfSeq === undefined ? {} : { asOfSeq: existing.asOfSeq }) : { asOfSeq }),
      spaceId,
    });
  };

  /**
   * @param {string} spaceId
   * @param {readonly Record<string, unknown>[]} summaries
   */
  const updateCloudSessionCache = (spaceId, summaries) => {
    /** @type {Map<string, Record<string, unknown>>} */
    const next = new Map();
    for (const summary of summaries) {
      if (typeof summary.sessionId !== 'string') continue;
      visibility.observeSession(summary.sessionId, summary);
      next.set(summary.sessionId, summary);
      if (isPlainRecord(summary.projections) && isPlainRecord(summary.projections.values)) {
        const seq = typeof summary.projections.asOfSeq === 'number' ? summary.projections.asOfSeq : undefined;
        recordCloudProjections(summary.sessionId, spaceId, summary.projections.values, seq);
      }
    }
    cloudSessionCache.set(spaceId, next);
  };

  /**
   * Diff a cloud `session/list` result against `cloudSessionCache` and emit synthetic
   * `api-session/added` / `api-session/removed` frames without resetting local sessions.
   * @param {string} spaceId
   * @param {import('./stream-utils.js').NormalizedBackend} backend
   * @param {import('./stream-utils.js').RpcResult} res
   */
  function applyCloudSessionListDiff(spaceId, backend, res) {
    if (!res?.ok || !isPlainRecord(res.value) || !Array.isArray(res.value.items)) return;
    if (cloudBackends.get(spaceId) !== backend) return;
    const rewritten = res.value.items
      .filter(isPlainRecord)
      .map((item) => rewriteCloudSessionSummary(item, spaceId, router, 'connected'))
      .filter((summary) => {
        const sid = typeof summary.sessionId === 'string' ? summary.sessionId : undefined;
        selfEcho.observe('session', sid, summary);
        return !selfEcho.shouldSuppress('session', sid, summary);
      });
    const prevMap = cloudSessionCache.get(spaceId) ?? new Map();
    const nextIds = new Set(rewritten.map((s) => /** @type {string} */ (s.sessionId)));
    for (const summary of rewritten) {
      const sid = typeof summary.sessionId === 'string' ? summary.sessionId : undefined;
      if (sid) visibility.observeSession(sid, summary);
      if (visibility.shouldHide(sid, summary, { includeManagedOwners: false })) continue;
      eventsMux.pushSyntheticFrame({ type: 'emit', event: 'api-session/added', args: [summary] });
    }
    for (const oldId of prevMap.keys()) {
      if (nextIds.has(oldId)) continue;
      router.remove('session', oldId);
      cloudProjectionsCache.delete(oldId);
      visibility.remove(oldId);
      selfEcho.remove('session', oldId);
      eventsMux.pushSyntheticFrame({ type: 'emit', event: 'api-session/removed', args: [oldId] });
    }
    updateCloudSessionCache(spaceId, rewritten);
  }

  /**
   * Synchronize cloud sessions after `$events` reconnects and push incremental
   * `api-session/added` / `api-session/removed` events without local reset.
   * @param {string} spaceId
   */
  async function syncCloudSessionsOnReconnect(spaceId) {
    const backend = cloudBackends.get(spaceId);
    if (!backend || !backend.isAvailable()) return;
    try {
      const res = await withOptionalTimeout(
        backend.rpc.call('/api', 'session/list', { args: {} }),
        cloudListTimeoutMs,
        `cloud session/list reconnect sync (${spaceId})`,
      );
      applyCloudSessionListDiff(spaceId, backend, res);
    } catch {
      /* Cloud reconnect incremental sync failure is isolated; next list pull or reconnect will retry */
    }
  }

  /**
   * Wait until `signal` aborts, `ms` elapses, or `eventsMux` recovers for `spaceId`.
   * @param {number} ms
   * @param {AbortSignal} signal
   * @returns {Promise<void>}
   */
  function waitBackoffOrRecovery(ms, signal) {
    if (signal.aborted) return Promise.resolve();
    return new Promise((resolve) => {
      /** @type {ReturnType<typeof setTimeout> & { unref?: () => void }} */
      const timer = setTimeout(done, Math.max(0, ms));
      if (typeof timer.unref === 'function') timer.unref();
      function done() {
        clearTimeout(timer);
        streamWakeListeners.delete(done);
        signal.removeEventListener('abort', done);
        resolve(undefined);
      }
      streamWakeListeners.add(done);
      signal.addEventListener('abort', done, { once: true });
    });
  }

  eventsMux.onRecovered((info) => {
    for (const wake of [...streamWakeListeners]) wake();
    if (info.isReconnect) {
      void syncCloudSessionsOnReconnect(info.spaceId);
    }
  });
  function syncSubscriptions() {
    for (const wake of [...streamWakeListeners]) wake();
  }
  eventsMux.onStateChange(({ spaceId, state }) => {
    if (state === 'unconfigured') {
      cloudSessionCache.delete(spaceId);
      visibility.clearCloudSpace(spaceId);
      selfEcho.clearCloudSpace(spaceId);
      for (const [sid, projection] of cloudProjectionsCache) {
        if (projection.spaceId === spaceId) cloudProjectionsCache.delete(sid);
      }
    }
    syncSubscriptions();
  });

  /**
   * Keep view subscriptions aligned with the configured Spaces. Stop only the old
   * read stream; never dispatch a task cancel, or close the local stream.
   * @param {string} endpoint
   * @param {unknown} payload
   * @param {AbortSignal} signal
   * @param {(spaceId: string, frame: Record<string, unknown>) => void} accept
   * @param {(spaceId: string) => void} remove
   * @param {(spaceId: string, available: boolean) => void} [onRetry]
   */
  function followCloudSpaces(endpoint, payload, signal, accept, remove, onRetry) {
    /** @type {Map<string, { backend: import('./stream-utils.js').NormalizedBackend, controller: AbortController }>} */
    const running = new Map();
    /** @param {import('./stream-utils.js').NormalizedBackend} backend @param {AbortSignal} until */
    const follow = async (backend, until) => {
      const { spaceId, rpc } = backend;
      let attempt = 0;
      while (!until.aborted && rpc.open) {
        if (!backend.isAvailable()) {
          await waitBackoffOrRecovery(computeBackoffMs(1, deps), until);
          continue;
        }
        const generation = combineSignals([until]);
        const off = eventsMux.onRecovered(info => {
          if (info.spaceId === spaceId && info.isReconnect) generation.abort();
        });
        try {
          for await (const frame of rpc.open('/api', endpoint, payload, generation.signal)) {
            if (generation.signal.aborted) break;
            if (!isPlainRecord(frame)) continue;
            attempt = 0;
            accept(spaceId, frame);
          }
        } catch {
          /* This cloud view retries independently of local work. */
        } finally {
          off();
          generation.dispose();
        }
        if (until.aborted) return;
        onRetry?.(spaceId, backend.isAvailable());
        await waitBackoffOrRecovery(computeBackoffMs(++attempt, deps), until);
      }
    };
    const reconcile = () => {
      if (signal.aborted) return;
      for (const [id, current] of running) {
        if (cloudBackends.get(id)?.raw === current.backend.raw) continue;
        running.delete(id);
        current.controller.abort();
        if (!cloudBackends.has(id)) remove(id);
      }
      for (const [id, backend] of cloudBackends) {
        if (running.has(id) || !backend.rpc.open) continue;
        const controller = new AbortController();
        running.set(id, { backend, controller });
        void follow(backend, controller.signal);
      }
    };
    if (signal.aborted) return;
    signal.addEventListener('abort', () => {
      streamWakeListeners.delete(reconcile);
      for (const { controller } of running.values()) controller.abort();
      running.clear();
    }, { once: true });
    streamWakeListeners.add(reconcile);
    reconcile();
  }

  const openWorkspaceFollow = createWorkspaceFollowOpener({
    local,
    router,
    visibility,
    selfEcho,
    followCloudSpaces,
  });

  /**
   * 2) Aggregated `session/control` stream.
   * Emits one opening `baseline` from local; delayed/reconnected cloud baselines emit `projection` updates.
   * @param {unknown} payload
   * @param {AbortSignal} signal
   * @returns {AsyncIterable<unknown>}
   */
  function openSessionControl(payload, signal) {
    if (typeof local.rpc.open !== 'function') {
      throw new Error('aggregators: local backend has no open() for session/control');
    }
    const includeManagedOwners = requestIncludesManagedOwners(payload);
    const localOpen = local.rpc.open;
    const queue = new AsyncQueue();
    const cleanup = combineSignals([signal]);
    const streamSignal = cleanup.signal;

    /** @type {Record<string, unknown>} */
    const bufferedCloudProjections = {};
    let baselineEmitted = false;

    /**
     * @param {string} spaceId
     * @param {Record<string, unknown>} projectionsMap
     */
    const applyCloudControlBaseline = (spaceId, projectionsMap) => {
      for (const [rawSid, rawBlock] of Object.entries(projectionsMap)) {
        if (!isPlainRecord(rawBlock)) continue;
        const virtualSid = router.toVirtualId('session', 'cloud', spaceId, rawSid);
        const asOfSeq = typeof rawBlock.asOfSeq === 'number' ? rawBlock.asOfSeq : -1;
        const rawValues = isPlainRecord(rawBlock.values) ? rawBlock.values : {};
        const values = rewriteProjectionValuesToVirtual(rawValues, spaceId, router);
        const combined = { ...rawBlock, values };
        selfEcho.observe('session', virtualSid, combined);
        if (selfEcho.shouldSuppress('session', virtualSid, combined)) {
          continue;
        }
        visibility.observeSession(virtualSid, combined);
        recordCloudProjections(virtualSid, spaceId, values, asOfSeq);
        if (visibility.shouldHide(virtualSid, combined, { includeManagedOwners })) {
          continue;
        }
        if (!baselineEmitted) {
          bufferedCloudProjections[virtualSid] = { ...rawBlock, asOfSeq, values };
          continue;
        }
        const changes = Object.entries(values).map(([key, val]) => ({ key, val }));
        if (changes.length > 0) {
          queue.push({
            type: 'projection',
            sessionId: virtualSid,
            seq: asOfSeq,
            changes,
            backend: 'cloud',
            spaceId,
            cloudState: 'connected',
          });
        }
      }
    };

    /**
     * @param {string} spaceId
     * @param {Record<string, unknown>} frame
     */
    const applyCloudControlProjection = (spaceId, frame) => {
      if (typeof frame.sessionId !== 'string') return;
      const virtualSid = router.toVirtualId('session', 'cloud', spaceId, frame.sessionId);
      const seq = typeof frame.seq === 'number' ? frame.seq : 0;
      const changes = Array.isArray(frame.changes)
        ? frame.changes.map((c) => {
          if (isPlainRecord(c) && c.key === 'subagentCatalog' && Array.isArray(c.val)) {
            const wrapped = rewriteProjectionValuesToVirtual({ subagentCatalog: c.val }, spaceId, router);
            return { ...c, val: wrapped.subagentCatalog };
          }
          return c;
        })
        : [];
      /** @type {Record<string, unknown>} */
      const deltaValues = {};
      for (const c of changes) {
        if (isPlainRecord(c) && typeof c.key === 'string') deltaValues[c.key] = c.val;
      }
      const combined = { ...frame, values: deltaValues };
      selfEcho.observe('session', virtualSid, combined);
      if (selfEcho.shouldSuppress('session', virtualSid, combined)) {
        return;
      }
      visibility.observeControlChanges(virtualSid, changes);
      visibility.observeSession(virtualSid, combined);
      recordCloudProjections(virtualSid, spaceId, deltaValues, seq);
      if (visibility.shouldHide(virtualSid, combined, { includeManagedOwners })) {
        return;
      }
      if (baselineEmitted) {
        queue.push({
          ...frame,
          sessionId: virtualSid,
          changes,
          backend: 'cloud',
          spaceId,
          cloudState: 'connected',
        });
      }
    };

    /**
     * @param {string} spaceId
     * @param {Record<string, unknown>} frame
     */
    const handleCloudControlFrame = (spaceId, frame) => {
      if (frame.type === 'baseline' && isPlainRecord(frame.value) && isPlainRecord(frame.value.projections)) {
        applyCloudControlBaseline(spaceId, frame.value.projections);
        return;
      }
      if (frame.type === 'projection') {
        applyCloudControlProjection(spaceId, frame);
      }
    };

    followCloudSpaces('session/control', payload, streamSignal, handleCloudControlFrame, spaceId => {
      for (const sid of Object.keys(bufferedCloudProjections)) {
        if (decodeCloudId(sid)?.spaceId === spaceId) delete bufferedCloudProjections[sid];
      }
    });

    void (async () => {
      try {
        for await (const rawFrame of localOpen('/api', 'session/control', payload, streamSignal)) {
          if (!isPlainRecord(rawFrame)) continue;
          if (rawFrame.type === 'baseline' && isPlainRecord(rawFrame.value)) {
            const rawLocalProjections = isPlainRecord(rawFrame.value.projections) ? rawFrame.value.projections : {};
            /** @type {Record<string, unknown>} */
            const localProjections = {};
            for (const [sid, block] of Object.entries(rawLocalProjections)) {
              router.registerLocal('session', sid);
              visibility.observeSession(sid, block);
              if (!visibility.shouldHide(sid, block, { includeManagedOwners })) {
                localProjections[sid] = block;
              }
            }
            baselineEmitted = true;
            queue.push({
              type: 'baseline',
              value: {
                ...rawFrame.value,
                projections: { ...localProjections, ...bufferedCloudProjections },
              },
            });
            continue;
          }
          if (rawFrame.type === 'projection' && typeof rawFrame.sessionId === 'string') {
            router.registerLocal('session', rawFrame.sessionId);
            if (Array.isArray(rawFrame.changes)) {
              visibility.observeControlChanges(rawFrame.sessionId, rawFrame.changes);
            }
            if (visibility.shouldHide(rawFrame.sessionId, rawFrame, { includeManagedOwners })) {
              continue;
            }
          }
          if (baselineEmitted) queue.push(rawFrame);
        }
        queue.end();
      } catch (error) {
        if (streamSignal.aborted) queue.end();
        else queue.fail(error);
      } finally {
        cleanup.abort();
        cleanup.dispose();
      }
    })();

    return queue.iterate(streamSignal, () => {
      cleanup.abort();
      cleanup.dispose();
    });
  }

  /**
   * 3) Aggregated `session/list` unary RPC.
   * Local returns promptly without blocking on slow/unreachable cloud; when cloud exceeds
   * `cloudListFastTimeoutMs`, cached cloud rows are served immediately while the slow cloud
   * response finishes in the background and pushes incremental `api-session/added|removed` frames.
   * @param {unknown} payload
   * @param {AbortSignal} [signal]
   * @returns {Promise<import('./stream-utils.js').RpcResult>}
   */
  async function callSessionList(payload, signal) {
    const localPromise = local.rpc.call('/api', 'session/list', payload, signal);
    const includeManagedOwners = requestIncludesManagedOwners(payload);
    const cloudEntries = [...cloudBackends.entries()].map(([spaceId, backend]) => (async () => {
      if (!backend.isAvailable()) {
        return cachedSummariesWithState(spaceId, eventsMux.getCloudState(spaceId) || 'disconnected');
      }
      const rawCall = Promise.resolve().then(() => backend.rpc.call('/api', 'session/list', payload, signal));
      let settledWithinBudget = false;
      try {
        const res = await withOptionalTimeout(
          rawCall,
          cloudListFastTimeoutMs,
          `cloud session/list (${spaceId})`,
        );
        settledWithinBudget = true;
        if (!res.ok || !isPlainRecord(res.value) || !Array.isArray(res.value.items)) {
          return cachedSummariesWithState(spaceId, 'reconnecting');
        }
        if (cloudBackends.get(spaceId) !== backend) return [];
        const rewritten = res.value.items
          .filter(isPlainRecord)
          .map((item) => rewriteCloudSessionSummary(item, spaceId, router, 'connected'))
          .filter((summary) => {
            const sid = typeof summary.sessionId === 'string' ? summary.sessionId : undefined;
            selfEcho.observe('session', sid, summary);
            return !selfEcho.shouldSuppress('session', sid, summary);
          });
        updateCloudSessionCache(spaceId, rewritten);
        return rewritten;
      } catch {
        if (!settledWithinBudget) {
          void withOptionalTimeout(
            rawCall,
            Math.max(cloudListTimeoutMs - cloudListFastTimeoutMs, 0) || cloudListTimeoutMs,
            `cloud session/list background catch-up (${spaceId})`,
          )
            .then((lateRes) => { applyCloudSessionListDiff(spaceId, backend, lateRes); })
            .catch(() => { /* Background catch-up failure is isolated. */ });
        }
        return cachedSummariesWithState(spaceId, 'reconnecting');
      }
    })());

    const localResult = await localPromise;
    if (!localResult.ok) return localResult;
    const localValue = isPlainRecord(localResult.value) ? localResult.value : {};
    const localItems = Array.isArray(localValue.items) ? localValue.items.filter(isPlainRecord) : [];
    for (const item of localItems) {
      if (typeof item.sessionId === 'string') {
        router.registerLocal('session', item.sessionId);
        visibility.observeSession(item.sessionId, item);
      }
    }

    const cloudGroups = await Promise.all(cloudEntries);
    const filteredCloudItems = cloudGroups.flat().filter((item) => {
      const sid = typeof item.sessionId === 'string' ? item.sessionId : undefined;
      return !selfEcho.shouldSuppress('session', sid, item);
    });
    const merged = [...localItems, ...filteredCloudItems]
      .filter((item) => !visibility.shouldHide(
        typeof item.sessionId === 'string' ? item.sessionId : undefined,
        item,
        { includeManagedOwners },
      ))
      .sort((a, b) => {
        const aTime = typeof a.updatedAt === 'number' ? a.updatedAt : 0;
        const bTime = typeof b.updatedAt === 'number' ? b.updatedAt : 0;
        return bTime - aTime;
      });
    return { ok: true, value: { ...localValue, items: merged } };
  }

  /**
   * @param {string} spaceId
   * @param {string} state
   * @returns {Record<string, unknown>[]}
   */
  function cachedSummariesWithState(spaceId, state) {
    const cached = cloudSessionCache.get(spaceId);
    if (!cached) return [];
    return [...cached.values()].map((item) => ({ ...item, backend: 'cloud', spaceId, cloudState: state }));
  }

  /**
   * 4) Aggregated `session/search` unary RPC.
   * @param {unknown} payload
   * @param {AbortSignal} [signal]
   * @returns {Promise<import('./stream-utils.js').RpcResult>}
   */
  async function callSessionSearch(payload, signal) {
    const localPromise = local.rpc.call('/api', 'session/search', payload, signal);
    const cloudSearches = [...cloudBackends.entries()].map(async ([spaceId, backend]) => {
      if (!backend.isAvailable()) return { items: [], hasMore: false };
      try {
        const res = await withOptionalTimeout(
          backend.rpc.call('/api', 'session/search', payload, signal),
          cloudListTimeoutMs,
          `cloud session/search (${spaceId})`,
        );
        if (cloudBackends.get(spaceId) !== backend || !res.ok || !isPlainRecord(res.value)) return { items: [], hasMore: false };
        const rewritten = /** @type {Record<string, unknown>} */ (
          rewriteValueToVirtual('session/search', res.value, spaceId, router, 'connected')
        );
        return {
          items: Array.isArray(rewritten.items) ? rewritten.items : [],
          hasMore: Boolean(rewritten.hasMore),
        };
      } catch {
        return { items: [], hasMore: false };
      }
    });

    const includeManagedOwners = requestIncludesManagedOwners(payload);
    const localResult = await localPromise;
    if (!localResult.ok) return localResult;
    const localValue = isPlainRecord(localResult.value) ? localResult.value : {};
    const localItems = Array.isArray(localValue.items) ? localValue.items : [];
    for (const item of localItems) {
      if (isPlainRecord(item) && typeof item.sessionId === 'string') {
        router.registerLocal('session', item.sessionId);
        visibility.observeSession(item.sessionId, item);
      }
    }

    const cloudResults = await Promise.all(cloudSearches);
    const filteredCloudSearchItems = cloudResults.flatMap((r) => r.items).filter((item) => {
      if (!isPlainRecord(item)) return true;
      const sid = typeof item.sessionId === 'string' ? item.sessionId : undefined;
      selfEcho.observe('session', sid, item);
      return !selfEcho.shouldSuppress('session', sid, item);
    });
    const mergedItems = [...localItems, ...filteredCloudSearchItems].filter((item) => {
      if (!isPlainRecord(item)) return true;
      const sid = typeof item.sessionId === 'string' ? item.sessionId : undefined;
      return !visibility.shouldHide(sid, item, { includeManagedOwners });
    });
    const hasMore = Boolean(localValue.hasMore) || cloudResults.some((r) => r.hasMore);
    return { ok: true, value: { items: mergedItems, hasMore } };
  }

  /**
   * Fetch and cache `session/projections` from a cloud backend with visibility enforcement.
   * @param {{ spaceId: string, virtualId: string, payload: unknown, includeManagedOwners: boolean, signal?: AbortSignal }} opts
   * @returns {Promise<import('./stream-utils.js').RpcResult>}
   */
  async function fetchCloudProjections({ spaceId, virtualId, payload, includeManagedOwners, signal }) {
    const backend = cloudBackends.get(spaceId);
    /** @returns {import('./stream-utils.js').RpcResult | null} */
    const cachedFallback = () => {
      const cached = cloudProjectionsCache.get(virtualId);
      if (!cached) return null;
      if (visibility.shouldHide(virtualId, { values: cached.values }, { includeManagedOwners })) {
        return { ok: true, value: null };
      }
      return {
        ok: true,
        value: {
          kind: 'migration-required',
          values: cached.values,
          backend: 'cloud',
          spaceId,
          cloudState: eventsMux.getCloudState(spaceId),
          cached: true,
        },
      };
    };

    if (!backend || !backend.isAvailable()) {
      return cachedFallback() ?? rpcError('gateway/carrier-lost', `cloud space "${spaceId}" is unavailable`, { spaceId });
    }
    const rawPayload = rewritePayloadToRaw('session/projections', payload, 'cloud', spaceId, router);
    try {
      const res = await backend.rpc.call('/api', 'session/projections', rawPayload, signal);
      if (!res.ok) return cachedFallback() ?? res;
      if (cloudBackends.get(spaceId) !== backend) return rpcError('gateway/carrier-lost', 'Cloud space changed');
      if (res.value === null) return res;
      const rewritten = rewriteValueToVirtual('session/projections', res.value, spaceId, router, 'connected');
      if (isPlainRecord(rewritten)) {
        visibility.observeSession(virtualId, rewritten);
        if (isPlainRecord(rewritten.values)) {
          const seq = typeof rewritten.asOfSeq === 'number' ? rewritten.asOfSeq : undefined;
          recordCloudProjections(virtualId, spaceId, rewritten.values, seq);
        }
        if (visibility.shouldHide(virtualId, rewritten, { includeManagedOwners })) {
          return { ok: true, value: null };
        }
      }
      return { ok: true, value: rewritten };
    } catch (error) {
      return cachedFallback() ?? errorToRpcFailure(error, 'gateway/carrier-lost');
    }
  }

  /**
   * 5) `session/projections` RPC with cloud routing, subagent catalog virtual ID rewriting,
   * and cached degraded fallback when cloud is temporarily offline.
   * @param {unknown} payload
   * @param {AbortSignal} [signal]
   * @returns {Promise<import('./stream-utils.js').RpcResult>}
   */
  async function callSessionProjections(payload, signal) {
    const includeManagedOwners = requestIncludesManagedOwners(payload);
    const target = extractTargetFromCall('session/projections', payload, router);
    if (target.kind === 'conflict' || target.kind === 'missing-target') {
      return rpcError('gateway/bad-request', target.error || 'session/projections requires a sessionId');
    }
    const targetSessionId = typeof target.virtualId === 'string' ? target.virtualId : undefined;
    if (targetSessionId && visibility.shouldHide(targetSessionId, undefined, { includeManagedOwners })) {
      return { ok: true, value: null };
    }
    if (target.backend !== 'cloud' || !target.spaceId || !targetSessionId) {
      const localRes = await local.rpc.call('/api', 'session/projections', payload, signal);
      if (localRes.ok && isPlainRecord(localRes.value)
        && visibility.shouldHide(targetSessionId, localRes.value, { includeManagedOwners })) {
        return { ok: true, value: null };
      }
      return localRes;
    }
    return fetchCloudProjections({
      spaceId: target.spaceId,
      virtualId: targetSessionId,
      payload,
      includeManagedOwners,
      signal,
    });
  }

  /**
   * 6) Aggregated `sessionStatus/follow` stream (keeps unread badges working across local & cloud).
   * @param {unknown} payload
   * @param {AbortSignal} signal
   * @returns {AsyncIterable<unknown>}
   */
  function openSessionStatusFollow(payload, signal) {
    if (typeof local.rpc.open !== 'function') {
      throw new Error('aggregators: local backend has no open() for sessionStatus/follow');
    }
    const includeManagedOwners = requestIncludesManagedOwners(payload);
    const localOpen = local.rpc.open;
    const queue = new AsyncQueue();
    const cleanup = combineSignals([signal]);
    const streamSignal = cleanup.signal;
    let baselineEmitted = false;
    /** @type {Record<string, unknown>[]} */
    const preBaselineCloudItems = [];

    /** @param {string} spaceId @param {Record<string, unknown>} rawFrame */
    const handleCloudStatus = (spaceId, rawFrame) => {
      if (rawFrame.type === 'baseline' && Array.isArray(rawFrame.items)) {
        const items = rawFrame.items
          .map((item) => (isPlainRecord(item) && typeof item.sessionId === 'string'
            ? { ...item, sessionId: router.toVirtualId('session', 'cloud', spaceId, item.sessionId), backend: 'cloud', spaceId }
            : item))
          .filter((item) => {
            if (!isPlainRecord(item)) return true;
            const sid = typeof item.sessionId === 'string' ? item.sessionId : undefined;
            selfEcho.observe('session', sid, item);
            if (selfEcho.shouldSuppress('session', sid, item)) return false;
            return !visibility.shouldHide(sid, item, { includeManagedOwners });
          });
        if (!baselineEmitted) {
          preBaselineCloudItems.push(...items);
        } else {
          for (const state of items) queue.push({ type: 'changed', state });
        }
        return;
      }
      if (rawFrame.type === 'changed' && isPlainRecord(rawFrame.state) && typeof rawFrame.state.sessionId === 'string') {
        const state = { ...rawFrame.state, sessionId: router.toVirtualId('session', 'cloud', spaceId, rawFrame.state.sessionId), backend: 'cloud', spaceId };
        selfEcho.observe('session', state.sessionId, state);
        if (selfEcho.shouldSuppress('session', state.sessionId, state) || visibility.shouldHide(state.sessionId, state, { includeManagedOwners })) return;
        if (baselineEmitted) queue.push({ type: 'changed', state });
      }
    };

    followCloudSpaces('sessionStatus/follow', payload, streamSignal, handleCloudStatus, (spaceId) => {
      for (let i = preBaselineCloudItems.length - 1; i >= 0; i -= 1) {
        if (preBaselineCloudItems[i].spaceId === spaceId) preBaselineCloudItems.splice(i, 1);
      }
    });

    void (async () => {
      try {
        for await (const frame of localOpen('/api', 'sessionStatus/follow', payload, streamSignal)) {
          if (!isPlainRecord(frame)) continue;
          if (frame.type === 'baseline' && Array.isArray(frame.items)) {
            const localItems = frame.items.filter((item) => !isPlainRecord(item) || !visibility.shouldHide(typeof item.sessionId === 'string' ? item.sessionId : undefined, item, { includeManagedOwners }));
            baselineEmitted = true;
            queue.push({ type: 'baseline', items: [...localItems, ...preBaselineCloudItems] });
          } else if (frame.type === 'changed' && isPlainRecord(frame.state)) {
            const sid = typeof frame.state.sessionId === 'string' ? frame.state.sessionId : undefined;
            if (!visibility.shouldHide(sid, frame.state, { includeManagedOwners })) queue.push(frame);
          } else {
            queue.push(frame);
          }
        }
        queue.end();
      } catch (error) {
        if (streamSignal.aborted) queue.end();
        else queue.fail(error);
      } finally {
        cleanup.abort();
        cleanup.dispose();
      }
    })();

    return queue.iterate(streamSignal, () => { cleanup.abort(); cleanup.dispose(); });
  }

  return {
    syncSubscriptions, callSessionList, callSessionProjections, callSessionSearch,
    cloudProjectionsCache, cloudSessionCache, openSessionControl, openSessionStatusFollow,
    openWorkspaceFollow, selfEcho, syncCloudSessionsOnReconnect, visibility,
  };
}

module.exports = { createAggregators };
