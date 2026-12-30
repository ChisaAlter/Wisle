'use strict';

// Source-side live sharing. Bind the device preference to the first verified
// personal account, and maintain the catalog and streams only while connected.
const os = require('node:os');
const path = require('node:path');
const { forwardDshBotsRpc, forwardRemoteEventResult } = require('../../../shared/dshd-host-tunnel');
const { getSharedLoopbackMux } = require('../../approval-monitor/shared-mux');
const { notifyRemoteApprovalSettled } = require('../../approval-monitor/wire');
const { createCloudError, isPlainObject, readFileNoFollowSync } = require('../../crypto-envelope');
const { loadOrCreateMachineId } = require('../security/machine-identity');
const { createCloudShareExclusionsStore } = require('./cloud-share-exclusions');
const { TUNNEL_FRAME_TYPES, buildShareEvictFrame } = require('./tunnel-protocol');
const { createCloudShareDeltaController, diffAndReplaceBotsCatalog } = require('./cloud-share-delta');
const {
  buildBoundedCatalogSyncFrame,
  computeCloudShareOwnerKey,
  consumeDshBotsEventsSse,
  createCloudShareStreamMultiplexer,
  extractBotsSnapshot,
  fetchLoopbackCatalogSnapshot,
  filterDshBotsEvent,
  loadPersistedCloudShareConfig,
  rebuildBotSessionsIndex,
  resolvePowerSaveBlocker,
  savePersistedCloudShareConfig,
} = require('./cloud-share-streams');

const CLOUD_SHARE_CONFIG_FILENAME = 'cloud-share-config.json';
const DEFAULT_CATALOG_DELTA_DEBOUNCE_MS = 300;
const CATALOG_RETRY_DELAYS_MS = Object.freeze([1_000, 2_000, 4_000]);
const BOTS_REFRESH_DEBOUNCE_MS = 150;
const SETTLED_APPROVAL_TTL_MS = 60_000;
const MAX_SETTLED_APPROVAL_ENTRIES = 512;
const SHARE_CAPABILITIES = Object.freeze(['conversations', 'workspaces', 'bots', 'streams']);

/** @param {unknown} v @returns {string} */
function cleanStr(v) { return typeof v === 'string' ? v.trim() : ''; }

/**
 * Create the per-machine source-side Live Federation bridge.
 * @param {{
 *   userDataDir: string,
 *   machineId?: string,
 *   getSession?: () => { serverOrigin: string, userId: string, accessToken?: string } | null,
 *   getAccountHubSpaceId?: () => string | null,
 *   getDeviceId?: () => string | null,
 *   getHarnessOrigin?: () => string | null,
 *   getHarnessCookie?: () => string | null,
 *   isHubTunnelConnected?: () => boolean,
 *   sendHubFrame?: (frame: Record<string, any>) => boolean,
 *   publishHubCloudShare?: (cfg: { enabled: boolean, machineId: string, shareCapabilities: string[] } | null) => boolean,
 *   sendHubGoingOffline?: (reason: string, meta?: { machineId?: string | null }) => Promise<boolean>,
 *   getHubBufferedAmount?: () => number,
 *   sharedMux?: ReturnType<import('../../approval-monitor/shared-mux').createSharedLoopbackMux>,
 *   powerSaveBlocker?: { start: (type: string) => number, stop: (id: number) => void, isStarted?: (id: number) => boolean } | null,
 *   fetchImpl?: typeof fetch,
 *   WebSocketImpl?: any,
 *   hostName?: string,
 *   platform?: NodeJS.Platform,
 *   catalogDeltaDebounceMs?: number,
 *   maxCatalogBytes?: number,
 *   maxConcurrentStreams?: number,
 *   maxStreamOutboxBytes?: number,
 *   coalesceIntervalMs?: number,
 *   onStateChanged?: () => void,
 *   now?: () => number,
 *   log?: (line: string) => void,
 * }} options
 */
function createCloudShareBridge(options) {
  if (!options || typeof options.userDataDir !== 'string' || !options.userDataDir.trim()) {
    throw createCloudError('VALIDATION_ERROR', 'createCloudShareBridge requires userDataDir');
  }
  const userDataDir = path.resolve(options.userDataDir.trim());
  const configFilePath = path.join(userDataDir, CLOUD_SHARE_CONFIG_FILENAME);
  const now = typeof options.now === 'function' ? options.now : () => Date.now();
  const log = typeof options.log === 'function' ? options.log : () => {};
  const platform = options.platform || process.platform;
  const hostName = cleanStr(options.hostName) || os.hostname() || 'wisle-desktop';
  const fetchImpl = typeof options.fetchImpl === 'function' ? options.fetchImpl : fetch;
  const deltaDebounceMs = Number.isFinite(options.catalogDeltaDebounceMs) && Number(options.catalogDeltaDebounceMs) >= 0
    ? Number(options.catalogDeltaDebounceMs)
    : DEFAULT_CATALOG_DELTA_DEBOUNCE_MS;
  const sharedMux = options.sharedMux || getSharedLoopbackMux();
  const powerSaveBlocker = resolvePowerSaveBlocker(options.powerSaveBlocker);

  const machineId = options.machineId || loadOrCreateMachineId(userDataDir);
  const exclusionsStore = createCloudShareExclusionsStore({ userDataDir, now, platform });

  /** @type {{ enabled: boolean, preventSuspendWhenSharing: boolean, cloudShareOwnerKey: string | null, updatedAtMs: number }} */
  let persistedConfig = loadPersistedCloudShareConfig(configFilePath);
  /** @type {number | null} */
  let powerSaveBlockerId = null;
  let online = false;
  let disposed = false;

  /** @type {Map<string, Record<string, any>>} */
  const workspacesById = new Map();
  /** @type {Map<string, Record<string, any>>} */
  const sessionsById = new Map();
  /** @type {Map<string, Record<string, any>>} */
  const botSessionsById = new Map();
  /** @type {Map<string, Record<string, any>>} */
  const botsById = new Map();
  /** @type {string[]} */
  let pinnedSessionIds = [];
  /** @type {string[]} */
  let archivedSessionIds = [];
  let scratchCwd = '';

  /** @type {Array<() => void>} */
  const loopbackUnsubs = [];
  /** @type {AbortController | null} */
  let botsSseAbort = null;
  let activeLoopbackKey = '';
  /** @type {ReturnType<typeof setTimeout> | null} */
  let catalogRetryTimer = null;
  let catalogRetryAttempt = 0;
  /** @type {ReturnType<typeof setTimeout> | null} */
  let botsRefreshTimer = null;
  let botsRefreshInFlight = false;
  let botsRefreshPending = false;
  /** @type {Set<(event: Record<string, any>) => void>} */
  const botEventListeners = new Set();
  /** @type {Map<string, { eventId: string, sessionId: string, clientId: string }>} */
  const pendingApprovals = new Map();
  /** @type {Map<string, Promise<any>>} */
  const settlingApprovals = new Map();
  /** @type {Map<string, { res: any, expiresAtMs: number }>} */
  const settledApprovals = new Map();

  /** @param {{ enabled: boolean, preventSuspendWhenSharing: boolean, cloudShareOwnerKey: string | null }} next */
  function savePersistedConfig(next) {
    persistedConfig = savePersistedCloudShareConfig(configFilePath, next, now);
  }

  function currentOwnerKey() {
    const sess = options.getSession?.();
    return sess ? computeCloudShareOwnerKey(sess.serverOrigin, sess.userId) : null;
  }

  function isEffectivelyEnabled() {
    if (disposed || !persistedConfig.enabled) return false;
    if (exclusionsStore.isCorrupt()) return false;
    const ownerKey = currentOwnerKey();
    if (!ownerKey || !persistedConfig.cloudShareOwnerKey || persistedConfig.cloudShareOwnerKey !== ownerKey) {
      return false;
    }
    return Boolean(cleanStr(options.getAccountHubSpaceId?.()));
  }

  function stopPowerSaveBlocker() {
    if (powerSaveBlockerId === null) return;
    const id = powerSaveBlockerId;
    powerSaveBlockerId = null;
    try {
      powerSaveBlocker?.stop(id);
    } catch {
      /* ignore stop error */
    }
  }

  function syncPowerSaveBlocker() {
    const shouldHold = isEffectivelyEnabled() && online && persistedConfig.preventSuspendWhenSharing;
    if (shouldHold) {
      if (powerSaveBlockerId === null && powerSaveBlocker) {
        try { powerSaveBlockerId = powerSaveBlocker.start('prevent-app-suspension'); } catch { powerSaveBlockerId = null; }
      }
    } else {
      stopPowerSaveBlocker();
    }
  }

  function emitStateChanged() {
    try { options.onStateChanged?.(); } catch { /* isolate */ }
  }

  const deltaController = createCloudShareDeltaController({
    machineId,
    hostName,
    platform,
    deltaDebounceMs,
    exclusionsStore,
    sharedMux,
    workspacesById,
    sessionsById,
    pendingApprovals,
    getDeviceId: () => options.getDeviceId?.() || null,
    getPinnedSessionIds: () => pinnedSessionIds,
    setPinnedSessionIds: (next) => { pinnedSessionIds = next; },
    getArchivedSessionIds: () => archivedSessionIds,
    setArchivedSessionIds: (next) => { archivedSessionIds = next; },
    getScratchCwd: () => scratchCwd,
    setScratchCwd: (next) => { scratchCwd = next; },
    isSharingOnline: () => isEffectivelyEnabled() && online,
    sendHubFrame: (frame) => Boolean(options.sendHubFrame?.(frame)),
    resolveParentSession,
    now,
  });

  function clearTimerRef(/** @type {ReturnType<typeof setTimeout> | null} */ ref) {
    if (ref !== null) clearTimeout(ref);
    return null;
  }
  function clearCatalogRetryTimer() { catalogRetryTimer = clearTimerRef(catalogRetryTimer); catalogRetryAttempt = 0; }
  function clearBotsRefreshTimer() { botsRefreshTimer = clearTimerRef(botsRefreshTimer); botsRefreshPending = false; }
  function clearDeltaTimer() { deltaController.clear(); }

  /** @param {string | null | undefined} [explicitOrigin] */
  function resolveHarnessOrigin(explicitOrigin) {
    return cleanStr(explicitOrigin) || cleanStr(options.getHarnessOrigin?.());
  }

  /** @param {string | null | undefined} [explicitOrigin] */
  function scheduleCatalogRetry(explicitOrigin) {
    const origin = resolveHarnessOrigin(explicitOrigin);
    if (disposed || !isEffectivelyEnabled() || !online || !origin) return;
    if (catalogRetryTimer !== null || catalogRetryAttempt >= CATALOG_RETRY_DELAYS_MS.length) return;
    catalogRetryTimer = setTimeout(() => { catalogRetryTimer = null; void syncCatalogNow(origin); }, CATALOG_RETRY_DELAYS_MS[catalogRetryAttempt++]);
    catalogRetryTimer.unref?.();
  }

  /** @param {string | null | undefined} [explicitOrigin] */
  async function refreshLocalBotsAndQueueDelta(explicitOrigin) {
    if (botsRefreshInFlight) { botsRefreshPending = true; return; }
    const origin = resolveHarnessOrigin(explicitOrigin);
    if (!origin || disposed || !isEffectivelyEnabled() || !online) return;
    botsRefreshInFlight = true;
    try {
      const { bots: nextBots, chatsByBot } = extractBotsSnapshot(await forwardDshBotsRpc({
        origin, payload: { method: 'bots.list', params: {} }, cookie: options.getHarnessCookie?.() || '', fetchImpl, accessMode: 'read',
      }));
      if (disposed || !isEffectivelyEnabled() || !online) return;
      if (!nextBots) { deltaController.markBotsChanged(); return; }
      rebuildBotSessionsIndex(botSessionsById, nextBots, chatsByBot);
      const diff = diffAndReplaceBotsCatalog(botsById, nextBots, machineId);
      if (diff.botsUpsert.length > 0 || diff.botsRemove.length > 0) deltaController.queueBotsDiff(diff);
    } catch {
      deltaController.markBotsChanged();
    } finally {
      botsRefreshInFlight = false;
      if (botsRefreshPending && !disposed && isEffectivelyEnabled() && online) { botsRefreshPending = false; scheduleBotsRefresh(explicitOrigin); }
      else botsRefreshPending = false;
    }
  }

  /** @param {string | null | undefined} [explicitOrigin] */
  function scheduleBotsRefresh(explicitOrigin) {
    const origin = resolveHarnessOrigin(explicitOrigin);
    if (disposed || !isEffectivelyEnabled() || !online || !origin) return;
    if (botsRefreshTimer !== null) return;
    botsRefreshTimer = setTimeout(() => { botsRefreshTimer = null; void refreshLocalBotsAndQueueDelta(origin); }, BOTS_REFRESH_DEBOUNCE_MS);
    botsRefreshTimer.unref?.();
  }

  /** @param {string} sessionId */
  function resolveSessionContext(sessionId) {
    const clean = cleanStr(sessionId);
    return clean ? (sessionsById.get(clean) || botSessionsById.get(clean) || null) : null;
  }

  /** @param {string} parentSessionId */
  function resolveParentSession(parentSessionId) {
    return resolveSessionContext(parentSessionId);
  }

  /** @param {string} workspaceId */
  function resolveWorkspaceById(workspaceId) {
    const clean = cleanStr(workspaceId);
    return clean ? (workspacesById.get(clean) || null) : null;
  }

  /** Fail-closed reject any pending approvals for disconnected/evicted remote sessions. @param {string[]} sessionIds */
  function failClosedPendingApprovals(sessionIds) {
    const origin = cleanStr(options.getHarnessOrigin?.());
    if (!origin || !Array.isArray(sessionIds) || sessionIds.length === 0) return;
    const targetSet = new Set(sessionIds);
    const cookie = options.getHarnessCookie?.() || '';
    for (const [eventId, rec] of [...pendingApprovals.entries()]) {
      if (!targetSet.has(rec.sessionId) || settlingApprovals.has(eventId)) continue;
      pendingApprovals.delete(eventId);
      void forwardRemoteEventResult({
        origin,
        cookie,
        clientId: rec.clientId,
        eventId,
        outcome: { kind: 'result', value: 'rejected' },
        fetchImpl,
      }).catch(() => undefined);
    }
  }

  const streamMux = createCloudShareStreamMultiplexer({
    exclusionsStore,
    sharedMux,
    sendTunnelFrame: (frame) => Boolean(options.sendHubFrame?.(frame)),
    getTunnelBufferedAmount: () => Number(options.getHubBufferedAmount?.() || 0),
    isSharingActive: () => isEffectivelyEnabled() && online,
    resolveSessionContext,
    resolveParentSession,
    subscribeBotEvents: (listener) => {
      botEventListeners.add(listener);
      return () => { botEventListeners.delete(listener); };
    },
    maxConcurrentStreams: options.maxConcurrentStreams,
    maxOutboxBytes: options.maxStreamOutboxBytes,
    coalesceIntervalMs: options.coalesceIntervalMs,
    onPendingApprovalDisconnect: failClosedPendingApprovals,
  });

  function stopLoopbackSubscriptions() {
    activeLoopbackKey = '';
    while (loopbackUnsubs.length > 0) {
      const fn = loopbackUnsubs.pop();
      try { fn?.(); } catch { /* ignore */ }
    }
    if (botsSseAbort) {
      botsSseAbort.abort();
      botsSseAbort = null;
    }
  }

  /** @param {string | null | undefined} [explicitOrigin] */
  function startLoopbackSubscriptions(explicitOrigin) {
    const origin = resolveHarnessOrigin(explicitOrigin);
    if (!origin || !isEffectivelyEnabled()) {
      stopLoopbackSubscriptions();
      return;
    }
    const cookie = options.getHarnessCookie?.() || '';
    const nextKey = `${origin}\0${cookie}`;
    if (activeLoopbackKey === nextKey && loopbackUnsubs.length > 0 && botsSseAbort && !botsSseAbort.signal.aborted) {
      return;
    }
    stopLoopbackSubscriptions();
    activeLoopbackKey = nextKey;
    loopbackUnsubs.push(sharedMux.subscribeSharedStream('$events', { payload: { args: {} }, onItem: deltaController.handleLoopbackEventsItem }));
    loopbackUnsubs.push(sharedMux.subscribeSharedStream('workspace/follow', { payload: { args: {} }, onItem: deltaController.handleLoopbackWorkspaceItem }));
    loopbackUnsubs.push(sharedMux.subscribeSharedStream('session/control', { payload: { args: {} }, onItem: deltaController.handleLoopbackSessionControlItem }));
    loopbackUnsubs.push(sharedMux.subscribeSharedStream('sessionStatus/follow', { payload: { args: {} }, onItem: deltaController.handleLoopbackSessionStatusItem }));
    sharedMux.connect(origin, cookie);

    const sseController = new AbortController();
    botsSseAbort = sseController;
    void consumeDshBotsEventsSse({
      origin, cookie, fetchImpl, signal: sseController.signal,
      onEvent: (rawEvent) => {
        if (sseController.signal.aborted || !isEffectivelyEnabled() || !online) return;
        const filtered = filterDshBotsEvent(exclusionsStore, rawEvent);
        if (!filtered) return;
        options.sendHubFrame?.({ type: TUNNEL_FRAME_TYPES.BOT_EVENTS_CHANGED, machineId, event: filtered });
        for (const listener of [...botEventListeners]) {
          try { listener(filtered); } catch { /* isolate */ }
        }
        scheduleBotsRefresh(origin);
      },
      onError: (err) => log(`cloud-share bots SSE warning: ${err instanceof Error ? err.message : String(err)}`),
    });
  }

  /** @param {Map<string, Record<string, any>>} targetMap @param {unknown} items @param {string} primaryKey @param {string} fallbackKey */
  function replaceIndexedMap(targetMap, items, primaryKey, fallbackKey) {
    if (!Array.isArray(items)) return;
    targetMap.clear();
    for (const item of items) {
      const id = cleanStr(item?.[primaryKey] || item?.[fallbackKey]);
      if (id) targetMap.set(id, item);
    }
  }

  /** Fetch fresh workspace/session/bot catalog from loopback Harness and populate live caches. @param {string | null | undefined} [explicitOrigin] */
  async function refreshLocalCatalog(explicitOrigin) {
    const origin = resolveHarnessOrigin(explicitOrigin);
    if (!origin) return { hasOrigin: false, fetchedAny: false, botsFetched: false };
    const { wsVal, sessVal, bots, chatsByBot } = await fetchLoopbackCatalogSnapshot({
      origin, cookie: options.getHarnessCookie?.() || '', fetchImpl, WebSocketImpl: options.WebSocketImpl,
    });
    if (wsVal) {
      replaceIndexedMap(workspacesById, wsVal.items, 'workspaceId', 'id');
      if (Array.isArray(wsVal.pinnedSessionIds)) pinnedSessionIds = wsVal.pinnedSessionIds.filter((s) => typeof s === 'string');
      if (Array.isArray(wsVal.archivedSessionIds)) archivedSessionIds = wsVal.archivedSessionIds.filter((s) => typeof s === 'string');
      if (typeof wsVal.scratchCwd === 'string') scratchCwd = wsVal.scratchCwd;
    }
    if (sessVal) replaceIndexedMap(sessionsById, sessVal.items, 'sessionId', 'id');
    if (bots) {
      replaceIndexedMap(botsById, bots, 'id', 'botId');
      rebuildBotSessionsIndex(botSessionsById, bots, chatsByBot);
    }
    return { hasOrigin: true, fetchedAny: Boolean(wsVal || sessVal || bots), botsFetched: Boolean(bots) };
  }

  /** Build and push bounded `share.catalog_sync` to the Account Hub tunnel. @param {string | null | undefined} [explicitOrigin] */
  async function syncCatalogNow(explicitOrigin) {
    if (!isEffectivelyEnabled() || !online) return null;
    if (exclusionsStore.isCorrupt()) {
      haltOnCorruptExclusions();
      return null;
    }
    const effectiveOrigin = resolveHarnessOrigin(explicitOrigin);
    if (!effectiveOrigin) return null;
    const status = await refreshLocalCatalog(effectiveOrigin);
    if (!isEffectivelyEnabled() || !online) return null;
    if (!status.hasOrigin) return null;
    if (!status.fetchedAny) {
      scheduleCatalogRetry(effectiveOrigin);
      return null;
    }
    if (!status.botsFetched) scheduleCatalogRetry(effectiveOrigin);
    else clearCatalogRetryTimer();
    const frame = buildBoundedCatalogSyncFrame({
      machineId, deviceId: options.getDeviceId?.() || null, hostName, platform, exclusionsStore,
      workspaces: [...workspacesById.values()], sessions: [...sessionsById.values()], bots: [...botsById.values()],
      pinnedSessionIds, archivedSessionIds, scratchCwd, maxBytes: options.maxCatalogBytes, now,
    });
    options.sendHubFrame?.(frame);
    return frame;
  }

  /** Reconcile loopback subscriptions & initial catalog push once Harness origin appears or changes. @param {string | null | undefined} [nextOrigin] */
  async function handleHarnessOriginChange(nextOrigin) {
    clearCatalogRetryTimer();
    const effectiveOrigin = cleanStr(nextOrigin !== undefined ? nextOrigin : options.getHarnessOrigin?.());
    if (!effectiveOrigin) {
      clearBotsRefreshTimer();
      stopLoopbackSubscriptions();
      return null;
    }
    if (!isEffectivelyEnabled()) return null;
    if (!online && !options.isHubTunnelConnected?.()) return null;
    online = true;
    startLoopbackSubscriptions(effectiveOrigin);
    syncPowerSaveBlocker();
    emitStateChanged();
    return await syncCatalogNow(effectiveOrigin);
  }

  /** @param {string} reason @param {string} message */
  function abortActiveStreamsNotified(reason, message) {
    streamMux.abortAll(reason, { notify: online || Boolean(options.isHubTunnelConnected?.()), code: 'CLOUD_SHARE_DISABLED', message });
  }

  function haltOnCorruptExclusions() {
    clearDeltaTimer();
    clearCatalogRetryTimer();
    clearBotsRefreshTimer();
    abortActiveStreamsNotified('exclusions-corrupt', 'Cloud sharing halted because local exclusions are corrupt');
    stopLoopbackSubscriptions();
    stopPowerSaveBlocker();
    options.publishHubCloudShare?.({ enabled: false, machineId, shareCapabilities: [...SHARE_CAPABILITIES] });
    emitStateChanged();
  }

  // Only initialize a missing preference after verifying the personal hub.
  // Preserve explicit opt-outs, other owners and unreadable files.
  async function startVerifiedShare() {
    if (!exclusionsStore.isCorrupt() && readFileNoFollowSync(configFilePath).status === 'missing') {
      await setConfig({ enabled: true });
    } else {
      await handleHubConnected();
    }
  }

  /** Called when the Account Hub WSS tunnel completes `device.hello_ack`. */
  async function handleHubConnected() {
    online = true;
    if (exclusionsStore.isCorrupt()) {
      haltOnCorruptExclusions();
      return;
    }
    if (!isEffectivelyEnabled()) {
      options.publishHubCloudShare?.({ enabled: false, machineId, shareCapabilities: [...SHARE_CAPABILITIES] });
      syncPowerSaveBlocker();
      emitStateChanged();
      return;
    }
    options.publishHubCloudShare?.({ enabled: true, machineId, shareCapabilities: [...SHARE_CAPABILITIES] });
    startLoopbackSubscriptions();
    syncPowerSaveBlocker();
    emitStateChanged();
    await syncCatalogNow();
  }

  /** Called immediately when the Account Hub WSS tunnel disconnects. */
  function handleHubDisconnected(reason = 'hub-disconnected') {
    if (online && reason === 'harness-offline') {
      options.publishHubCloudShare?.({ enabled: false, machineId, shareCapabilities: [...SHARE_CAPABILITIES] });
    }
    online = false;
    clearDeltaTimer();
    clearCatalogRetryTimer();
    clearBotsRefreshTimer();
    streamMux.abortAll(reason, { notify: false });
    stopLoopbackSubscriptions();
    stopPowerSaveBlocker();
    emitStateChanged();
  }

  /**
   * Toggle per-machine Cloud Share or `preventSuspendWhenSharing` / `preventSleep`.
   * Rejects fail-closed if `exclusionsStore.isCorrupt()` is true.
   * @param {{ enabled?: boolean, preventSuspendWhenSharing?: boolean, preventSleep?: boolean }} payload
   */
  async function setConfig(payload) {
    if (!isPlainObject(payload)) {
      throw createCloudError('VALIDATION_ERROR', 'cloudShareSet payload must be an object');
    }
    const nextEnabled = typeof payload.enabled === 'boolean' ? payload.enabled : persistedConfig.enabled;
    const rawPrevent = payload.preventSuspendWhenSharing !== undefined
      ? payload.preventSuspendWhenSharing
      : payload.preventSleep;
    const nextPrevent = typeof rawPrevent === 'boolean' ? rawPrevent : persistedConfig.preventSuspendWhenSharing;

    if (nextEnabled && exclusionsStore.isCorrupt()) {
      haltOnCorruptExclusions();
      throw createCloudError('EXCLUSIONS_CORRUPT', 'Local exclusions file is corrupted; reset exclusions before enabling Cloud Sharing');
    }

    const ownerKey = currentOwnerKey();
    if (nextEnabled && !ownerKey) {
      throw createCloudError('CLOUD_NOT_SIGNED_IN', 'Sign in before enabling Cloud Sharing');
    }
    if (nextEnabled && !cleanStr(options.getAccountHubSpaceId?.())) {
      throw createCloudError('ACCOUNT_HUB_UNAVAILABLE', 'Verified personal Account Hub space is required for Cloud Sharing');
    }

    savePersistedConfig({
      enabled: nextEnabled,
      preventSuspendWhenSharing: nextPrevent,
      cloudShareOwnerKey: nextEnabled ? ownerKey : (persistedConfig.cloudShareOwnerKey || ownerKey),
    });

    if (!nextEnabled) {
      clearDeltaTimer();
      clearCatalogRetryTimer();
      clearBotsRefreshTimer();
      abortActiveStreamsNotified('cloud-share-disabled', 'Cloud sharing has been disabled on this device');
      stopLoopbackSubscriptions();
      stopPowerSaveBlocker();
      options.publishHubCloudShare?.({ enabled: false, machineId, shareCapabilities: [...SHARE_CAPABILITIES] });
      emitStateChanged();
      return getStatus();
    }

    online = Boolean(options.isHubTunnelConnected?.());
    options.publishHubCloudShare?.({ enabled: true, machineId, shareCapabilities: [...SHARE_CAPABILITIES] });
    if (online) {
      startLoopbackSubscriptions();
      syncPowerSaveBlocker();
      await syncCatalogNow();
    } else {
      syncPowerSaveBlocker();
    }
    emitStateChanged();
    return getStatus();
  }

  /** @param {Record<string, any>} payload */
  function resolveExclusionKind(payload) {
    const explicit = cleanStr(payload.kind);
    if (explicit) return explicit;
    if (cleanStr(payload.workspaceId) || cleanStr(payload.path)) return 'workspace';
    if (cleanStr(payload.botId)) return 'bot';
    return cleanStr(payload.sessionId) ? 'session' : '';
  }

  /** @param {string} kind @param {Record<string, any>} payload @param {boolean} excluded */
  function applyExclusionMutation(kind, payload, excluded) {
    /** @type {{ workspaces: Set<string>, sessions: Set<string>, bots: Set<string> }} */
    const seed = { workspaces: new Set(), sessions: new Set(), bots: new Set() };
    if (kind === 'workspace') {
      const wid = cleanStr(payload.workspaceId);
      const wsPath = cleanStr(payload.path) || cleanStr(workspacesById.get(wid)?.path);
      exclusionsStore.setWorkspaceExcluded({ workspaceId: wid || undefined, path: wsPath || undefined, excluded });
      if (excluded && wid) seed.workspaces.add(wid);
    } else if (kind === 'bot') {
      const bid = cleanStr(payload.botId);
      exclusionsStore.setBotExcluded(bid, excluded);
      if (excluded && bid) seed.bots.add(bid);
    } else if (kind === 'session') {
      const sid = cleanStr(payload.sessionId);
      exclusionsStore.setSessionExcluded(sid, excluded);
      if (excluded && sid) seed.sessions.add(sid);
    } else {
      throw createCloudError('VALIDATION_ERROR', 'cloudShareSetExclusion requires kind workspace, bot, session, or reset');
    }
    return seed;
  }

  /** @param {{ workspaces: Set<string>, sessions: Set<string>, bots: Set<string> }} seed */
  function evictExcludedEntriesNow(seed) {
    for (const [wid, ws] of workspacesById.entries()) {
      if (exclusionsStore.isWorkspaceExcluded(ws)) seed.workspaces.add(wid);
    }
    for (const [sid, sess] of sessionsById.entries()) {
      if (exclusionsStore.isSessionExcluded({ ...sess, sessionId: sid, resolveParentSession })) seed.sessions.add(sid);
    }
    for (const [bid] of botsById.entries()) {
      if (exclusionsStore.isBotExcluded(bid)) seed.bots.add(bid);
    }
    streamMux.evictSessionStreams(seed.sessions);
    failClosedPendingApprovals([...seed.sessions]);
    if (isEffectivelyEnabled() && online) {
      options.sendHubFrame?.(buildShareEvictFrame({
        machineId, workspaceIds: [...seed.workspaces], sessionIds: [...seed.sessions], botIds: [...seed.bots],
      }));
    }
  }

  /**
   * Update a workspace, bot, or session local-only exclusion and immediately emit
   * `<100ms` `share.evict` + abort active streams on evicted IDs.
   * @param {{ kind?: 'workspace' | 'bot' | 'session' | 'reset', reset?: boolean, workspaceId?: string, path?: string, botId?: string, sessionId?: string, excluded?: boolean }} payload
   */
  async function setExclusion(payload) {
    if (!isPlainObject(payload)) {
      throw createCloudError('VALIDATION_ERROR', 'cloudShareSetExclusion payload must be an object');
    }
    if (payload.reset === true || payload.kind === 'reset') {
      exclusionsStore.reset();
      emitStateChanged();
      if (isEffectivelyEnabled() && online) await syncCatalogNow();
      return getStatus();
    }
    const excluded = payload.excluded !== false;
    const seed = applyExclusionMutation(resolveExclusionKind(payload), payload, excluded);
    if (excluded) {
      evictExcludedEntriesNow(seed);
    } else if (isEffectivelyEnabled() && online) {
      await syncCatalogNow();
    }
    emitStateChanged();
    return getStatus();
  }

  /** @param {string} eventId @param {any} res */
  function rememberSettledApproval(eventId, res) {
    const ts = now();
    for (const [k, v] of settledApprovals.entries()) if (v.expiresAtMs <= ts) settledApprovals.delete(k);
    if (settledApprovals.size >= MAX_SETTLED_APPROVAL_ENTRIES) {
      const oldest = settledApprovals.keys().next().value;
      if (oldest !== undefined) settledApprovals.delete(oldest);
    }
    settledApprovals.set(eventId, { res, expiresAtMs: ts + SETTLED_APPROVAL_TTL_MS });
  }

  /** @param {any} baseRes */
  function buildAlreadySettledResult(baseRes) {
    return isPlainObject(baseRes) ? { ...baseRes, ok: true, alreadySettled: true, deduplicated: true } : { ok: true, alreadySettled: true, deduplicated: true };
  }

  /**
   * Forward a remote peer `$events/result` approval decision and dismiss duplicate local popup / IM escalation.
   * Synchronously deduplicates concurrent calls and replays per `eventId` before posting to Harness.
   * @param {{ eventId: string, clientId?: string, outcome: Record<string, any>, action?: string, actorUserId?: string, peerMachineId?: string }} params
   */
  async function forwardRemoteApprovalDecision({ eventId, outcome, action, actorUserId, peerMachineId }) {
    const origin = cleanStr(options.getHarnessOrigin?.());
    if (!origin) throw createCloudError('HARNESS_UNAVAILABLE', 'Local Harness origin is unavailable');
    const cleanEventId = cleanStr(eventId);
    if (!cleanEventId) throw createCloudError('VALIDATION_ERROR', 'eventId is required');
    const inFlight = settlingApprovals.get(cleanEventId);
    if (inFlight) return buildAlreadySettledResult(await inFlight);
    const cached = settledApprovals.get(cleanEventId);
    if (cached && cached.expiresAtMs > now()) return buildAlreadySettledResult(cached.res);
    // Authoritatively resolve local Harness `$events` clientId; ignore foreign Gateway/peer `clientId` (e.g. `gw_mux_...`).
    const effectiveClientId = pendingApprovals.get(cleanEventId)?.clientId || sharedMux.getClientId() || '';
    const work = (async () => {
      const res = await forwardRemoteEventResult({
        origin, cookie: options.getHarnessCookie?.() || '', clientId: effectiveClientId, eventId: cleanEventId, outcome, fetchImpl,
      });
      pendingApprovals.delete(cleanEventId);
      rememberSettledApproval(cleanEventId, res);
      notifyRemoteApprovalSettled(cleanEventId, {
        action: cleanStr(action) || (outcome?.value === 'allowed-once' ? 'allow-once' : (outcome?.value === 'rejected' ? 'reject' : 'remote-settled')),
        actorUserId: cleanStr(actorUserId) || options.getSession?.()?.userId || '',
        machineId: cleanStr(peerMachineId) || machineId,
        source: 'cloud-share',
      });
      return res;
    })();
    settlingApprovals.set(cleanEventId, work);
    try { return await work; } finally {
      if (settlingApprovals.get(cleanEventId) === work) settlingApprovals.delete(cleanEventId);
    }
  }

  /** Flush `device.going_offline { reason: 'sleep' }` and tear down active streams/blocker on OS suspend. */
  async function handleSystemSuspend() {
    stopPowerSaveBlocker();
    clearDeltaTimer();
    streamMux.abortAll('system-suspend');
    stopLoopbackSubscriptions();
    const wasOnline = online;
    online = false;
    let sent = false;
    if (wasOnline && isEffectivelyEnabled() && typeof options.sendHubGoingOffline === 'function') {
      sent = await options.sendHubGoingOffline('sleep', { machineId }).catch(() => false);
    }
    emitStateChanged();
    return { handled: true, sent };
  }

  /** Reconcile persisted owner binding when account/session changes (fails closed on account switch). */
  function reconcileAccountSession() {
    if (persistedConfig.enabled && !isEffectivelyEnabled()) {
      clearDeltaTimer();
      abortActiveStreamsNotified('account-changed', 'Cloud sharing disabled due to account change');
      stopLoopbackSubscriptions();
      stopPowerSaveBlocker();
      online = false;
      if (persistedConfig.cloudShareOwnerKey !== currentOwnerKey()) {
        savePersistedConfig({ enabled: false, preventSuspendWhenSharing: persistedConfig.preventSuspendWhenSharing, cloudShareOwnerKey: null });
      }
      options.publishHubCloudShare?.({ enabled: false, machineId, shareCapabilities: [...SHARE_CAPABILITIES] });
    }
    syncPowerSaveBlocker();
    emitStateChanged();
  }

  function getStatus() {
    const exclusions = exclusionsStore.load();
    const corrupt = exclusions.corrupt;
    const effectiveEnabled = isEffectivelyEnabled();
    const effectiveOnline = Boolean(effectiveEnabled && online && options.isHubTunnelConnected?.() !== false);
    const status = corrupt
      ? 'halted'
      : (effectiveOnline ? 'online' : (effectiveEnabled ? 'enabled' : 'disabled'));
    return {
      ok: true,
      enabled: effectiveEnabled,
      online: effectiveOnline,
      status,
      machineId,
      preventSuspendWhenSharing: persistedConfig.preventSuspendWhenSharing,
      preventSleep: persistedConfig.preventSuspendWhenSharing,
      powerSaveBlockerActive: powerSaveBlockerId !== null,
      activeStreamCount: streamMux.getActiveCount(),
      corrupt,
      error: corrupt ? (exclusions.error instanceof Error ? exclusions.error.message : String(exclusions.error || 'exclusions-corrupt')) : null,
      exclusions: {
        corrupt,
        excludedWorkspaceIds: exclusions.excludedWorkspaceIds,
        excludedWorkspaceRealpaths: exclusions.excludedWorkspaceRealpaths,
        excludedBotIds: exclusions.excludedBotIds,
        excludedSessionIds: exclusions.excludedSessionIds,
        updatedAtMs: exclusions.updatedAtMs,
      },
      excludedWorkspaceIds: exclusions.excludedWorkspaceIds,
      excludedWorkspaceRealpaths: exclusions.excludedWorkspaceRealpaths,
      excludedBotIds: exclusions.excludedBotIds,
      excludedSessionIds: exclusions.excludedSessionIds,
    };
  }

  function dispose() {
    disposed = true;
    online = false;
    clearDeltaTimer();
    clearCatalogRetryTimer();
    clearBotsRefreshTimer();
    streamMux.abortAll('disposed', { notify: false });
    stopLoopbackSubscriptions();
    stopPowerSaveBlocker();
    pendingApprovals.clear();
    settlingApprovals.clear();
    settledApprovals.clear();
  }

  return {
    machineId,
    exclusionsStore,
    getStatus,
    getState: getStatus,
    isEnabled: isEffectivelyEnabled,
    isOnline: () => isEffectivelyEnabled() && online,
    setConfig,
    setExclusion,
    startVerifiedShare,
    handleHubConnected,
    handleHubDisconnected,
    handleHarnessOriginChange,
    handleIncomingStreamFrame: (/** @type {Record<string, any>} */ frame) => streamMux.handleStreamFrame(frame),
    handleSystemSuspend,
    reconcileAccountSession,
    refreshLocalCatalog,
    syncCatalogNow,
    forwardRemoteApprovalDecision,
    resolveWorkspaceById,
    resolveSessionContext,
    resolveParentSession,
    resolveApprovalSessionId: (/** @type {string} */ eventId) => pendingApprovals.get(cleanStr(eventId))?.sessionId || null,
    getActiveStreamCount: () => streamMux.getActiveCount(),
    dispose,
  };
}

module.exports = {
  createCloudShareBridge,
};
