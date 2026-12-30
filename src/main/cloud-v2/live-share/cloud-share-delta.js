'use strict';

/**
 * Source-side Live Federation incremental loopback delta controller (`cloud-share-delta.js`):
 * - Handles `workspace/follow` (`baseline`, `replace`, `order`, `archived`, `pinned`, `upsert`, `remove`)
 *   and ALWAYS filters `sessionIds` through `exclusionsStore` before pushing into `share.catalog_delta`
 *   (BUG-12 exclusion leak fix) while preserving `createdAt`/`updatedAt`/`gitRemoteKey` (BUG-07/Scheme A).
 * - Handles `$events` (`waterfall`, `cancel`, `api-session/{added,removed,deleted,status,activity}`).
 * - Handles `session/control` (`baseline`, `projection`) for live AI titles & session renames.
 * - Handles `sessionStatus/follow` (`baseline`, `changed`) for live unread dots & running/approval statuses.
 */

const { isPlainObject } = require('../../crypto-envelope');
const { buildCatalogDeltaFrame } = require('./tunnel-protocol');
const {
  buildCatalogBotSummary,
  buildCatalogWorkspaceSummary,
  collectClaimedWorkspaceSessionIds,
  formatCatalogSession,
} = require('./cloud-share-streams');

const CONTROL_CATALOG_KEYS = new Set(['title', 'sessionListMetadata', 'running', 'status', 'pendingApproval']);

/** @param {unknown} v @returns {string} */
function cleanStr(v) { return typeof v === 'string' ? v.trim() : ''; }

/** @param {Record<string, any>} value @returns {Array<Record<string, any>> | null} */
function extractStatusItems(value) {
  if (Array.isArray(value.items)) return value.items.filter(isPlainObject);
  if (isPlainObject(value.value) && isPlainObject(value.value.statuses)) {
    return Object.entries(value.value.statuses).map(([sid, st]) => (
      isPlainObject(st) ? { ...st, sessionId: cleanStr(st.sessionId) || sid } : { sessionId: sid }
    ));
  }
  return null;
}

/**
 * Create the debounced incremental catalog delta & loopback stream event controller.
 * @param {{
 *   machineId: string,
 *   hostName: string,
 *   platform: string,
 *   deltaDebounceMs: number,
 *   exclusionsStore: any,
 *   sharedMux: any,
 *   workspacesById: Map<string, Record<string, any>>,
 *   sessionsById: Map<string, Record<string, any>>,
 *   pendingApprovals: Map<string, { eventId: string, sessionId: string, clientId: string }>,
 *   getDeviceId: () => string | null,
 *   getPinnedSessionIds: () => string[],
 *   setPinnedSessionIds: (next: string[]) => void,
 *   getArchivedSessionIds: () => string[],
 *   setArchivedSessionIds: (next: string[]) => void,
 *   getScratchCwd: () => string,
 *   setScratchCwd: (next: string) => void,
 *   isSharingOnline: () => boolean,
 *   sendHubFrame: (frame: Record<string, any>) => boolean,
 *   resolveParentSession: (parentId: string) => Record<string, any> | null,
 *   now: () => number,
 * }} deps
 */
function createCloudShareDeltaController(deps) {
  const {
    machineId, hostName, platform, deltaDebounceMs, exclusionsStore, sharedMux,
    workspacesById, sessionsById, pendingApprovals, resolveParentSession, now,
  } = deps;

  /** @type {string[]} */
  let workspaceOrder = [];
  /** @type {Map<string, Record<string, any>>} */
  const sessionStatusesById = new Map();
  /** @type {ReturnType<typeof setTimeout> | null} */
  let deltaTimer = null;
  let pendingDelta = createEmptyDelta();

  function createEmptyDelta() {
    return {
      /** @type {Map<string, Record<string, any>>} */
      workspacesUpsert: new Map(),
      /** @type {Set<string>} */
      workspacesRemove: new Set(),
      /** @type {Map<string, Record<string, any>>} */
      sessionsUpsert: new Map(),
      /** @type {Set<string>} */
      sessionsRemove: new Set(),
      /** @type {Map<string, Record<string, any>>} */
      botsUpsert: new Map(),
      /** @type {Set<string>} */
      botsRemove: new Set(),
      /** @type {Map<string, Record<string, any>>} */
      sessionStatuses: new Map(),
      pinnedDirty: false,
      archivedDirty: false,
      orderDirty: false,
      botsChanged: false,
    };
  }

  function buildProvenance() {
    const devId = cleanStr(deps.getDeviceId());
    return {
      shareSource: 'live-peer',
      originMachineId: machineId,
      ...(devId ? { originDeviceId: devId } : {}),
      originHostName: hostName,
      originPlatform: platform,
    };
  }

  /** @param {string} sid @param {{ workspaceId?: string, cwd?: string }} [fallbackCtx] */
  function isSessionIdAllowed(sid, fallbackCtx) {
    if (!sid || exclusionsStore.isCorrupt()) return false;
    const known = sessionsById.get(sid);
    return !exclusionsStore.isSessionExcluded({
      ...(known || {}),
      sessionId: sid,
      ...(known?.workspaceId ? {} : (fallbackCtx?.workspaceId ? { workspaceId: fallbackCtx.workspaceId } : {})),
      ...(known?.cwd ? {} : (fallbackCtx?.cwd ? { cwd: fallbackCtx.cwd } : {})),
      resolveParentSession,
    });
  }

  /** @param {Record<string, any>} rawWs @returns {Record<string, any> | null} */
  function sanitizeWorkspaceForDelta(rawWs) {
    if (!isPlainObject(rawWs) || exclusionsStore.isCorrupt()) return null;
    const wid = cleanStr(rawWs.workspaceId || rawWs.id);
    if (!wid || exclusionsStore.isWorkspaceExcluded(rawWs)) return null;
    const wsPath = typeof rawWs.path === 'string' ? rawWs.path : '';
    const allowedSessionIds = new Set();
    if (Array.isArray(rawWs.sessionIds)) {
      for (const sid of rawWs.sessionIds) {
        const cleanSid = cleanStr(sid);
        if (cleanSid && isSessionIdAllowed(cleanSid, { workspaceId: wid, cwd: wsPath })) {
          allowedSessionIds.add(cleanSid);
        }
      }
    }
    return buildCatalogWorkspaceSummary(rawWs, allowedSessionIds, buildProvenance(), now);
  }

  /** @param {Record<string, any>} rawSess @returns {Record<string, any> | null} */
  function sanitizeSessionForDelta(rawSess) {
    if (!isPlainObject(rawSess) || exclusionsStore.isCorrupt()) return null;
    const sid = cleanStr(rawSess.sessionId || rawSess.id);
    if (!sid) return null;
    if (exclusionsStore.isSessionExcluded({ ...rawSess, sessionId: sid, resolveParentSession })) return null;
    const visibleWorkspaceIds = new Set(
      [...workspacesById.values()]
        .filter((w) => !exclusionsStore.isWorkspaceExcluded(w))
        .map((w) => cleanStr(w.workspaceId || w.id))
        .filter(Boolean),
    );
    const claimedSessionIds = collectClaimedWorkspaceSessionIds([...workspacesById.values()]);
    return formatCatalogSession(rawSess, visibleWorkspaceIds, claimedSessionIds, deps.getScratchCwd(), buildProvenance());
  }

  function scheduleCatalogDelta() {
    if (!deps.isSharingOnline()) return;
    if (deltaTimer !== null) return;
    deltaTimer = setTimeout(flushPendingDelta, deltaDebounceMs);
    deltaTimer.unref?.();
  }

  function clear() {
    if (deltaTimer !== null) {
      clearTimeout(deltaTimer);
      deltaTimer = null;
    }
    pendingDelta = createEmptyDelta();
  }

  function markBotsChanged() {
    pendingDelta.botsChanged = true;
    scheduleCatalogDelta();
  }

  /** @param {{ botsUpsert?: Array<Record<string, any>>, botsRemove?: string[] }} diff */
  function queueBotsDiff(diff = {}) {
    if (exclusionsStore.isCorrupt()) return;
    let touched = false;
    const provenance = buildProvenance();
    for (const rawBot of Array.isArray(diff.botsUpsert) ? diff.botsUpsert : []) {
      if (!isPlainObject(rawBot)) continue;
      const bid = cleanStr(rawBot.id || rawBot.botId);
      if (!bid || exclusionsStore.isBotExcluded(bid)) continue;
      pendingDelta.botsRemove.delete(bid);
      pendingDelta.botsUpsert.set(bid, buildCatalogBotSummary(rawBot, provenance));
      touched = true;
    }
    for (const rawId of Array.isArray(diff.botsRemove) ? diff.botsRemove : []) {
      const bid = cleanStr(rawId);
      if (!bid || exclusionsStore.isBotExcluded(bid)) continue;
      pendingDelta.botsUpsert.delete(bid);
      pendingDelta.botsRemove.add(bid);
      touched = true;
    }
    if (touched) {
      pendingDelta.botsChanged = true;
      scheduleCatalogDelta();
    }
  }

  /** @param {Record<string, any>} session */
  function queueSessionUpsert(session) {
    const sid = cleanStr(session.sessionId || session.id);
    if (!sid) return;
    const sanitized = sanitizeSessionForDelta(session);
    if (!sanitized) {
      pendingDelta.sessionsUpsert.delete(sid);
      return;
    }
    pendingDelta.sessionsRemove.delete(sid);
    pendingDelta.sessionsUpsert.set(sid, sanitized);
    scheduleCatalogDelta();
  }

  /** @param {string} sid */
  function queueSessionRemove(sid) {
    sessionsById.delete(sid);
    sessionStatusesById.delete(sid);
    pendingDelta.sessionsUpsert.delete(sid);
    pendingDelta.sessionStatuses.delete(sid);
    pendingDelta.sessionsRemove.add(sid);
    scheduleCatalogDelta();
  }

  function collectAllowedBotsUpsert(/** @type {Map<string, Record<string, any>>} */ map) {
    return [...map.values()].filter((b) => {
      const bid = cleanStr(b.id || b.botId);
      return Boolean(bid && !exclusionsStore.isBotExcluded(bid));
    });
  }

  function buildDeltaFrameFromBatch(/** @type {ReturnType<typeof createEmptyDelta>} */ batch) {
    const workspacesUpsert = [...batch.workspacesUpsert.values()]
      .map((w) => sanitizeWorkspaceForDelta(w))
      .filter(/** @returns {w is Record<string, any>} */ (w) => Boolean(w));
    const workspacesRemove = [...batch.workspacesRemove];
    const sessionsUpsert = [...batch.sessionsUpsert.values()]
      .map((s) => sanitizeSessionForDelta(s))
      .filter(/** @returns {s is Record<string, any>} */ (s) => Boolean(s));
    const sessionsRemove = [...batch.sessionsRemove];
    const sessionStatuses = [...batch.sessionStatuses.values()]
      .filter((st) => isSessionIdAllowed(cleanStr(st.sessionId)));
    const botsUpsert = collectAllowedBotsUpsert(batch.botsUpsert);
    const botsRemove = [...batch.botsRemove].filter((bid) => bid && !exclusionsStore.isBotExcluded(bid));
    const botsChanged = batch.botsChanged || botsUpsert.length > 0 || botsRemove.length > 0;
    const hasChanges = Boolean(
      workspacesUpsert.length || workspacesRemove.length || sessionsUpsert.length || sessionsRemove.length
      || sessionStatuses.length || batch.pinnedDirty || batch.archivedDirty || batch.orderDirty || botsChanged,
    );
    if (!hasChanges) return null;
    const devId = cleanStr(deps.getDeviceId());
    return buildCatalogDeltaFrame({
      machineId,
      ...(devId ? { deviceId: devId } : {}),
      hostName,
      platform,
      tsMs: now(),
      workspacesUpsert,
      workspacesRemove,
      sessionsUpsert,
      sessionsRemove,
      botsChanged,
      ...(botsUpsert.length > 0 ? { botsUpsert } : {}),
      ...(botsRemove.length > 0 ? { botsRemove } : {}),
      ...(batch.pinnedDirty ? { pinnedSessionIds: deps.getPinnedSessionIds().filter((id) => isSessionIdAllowed(id)) } : {}),
      ...(batch.archivedDirty ? { archivedSessionIds: deps.getArchivedSessionIds().filter((id) => isSessionIdAllowed(id)) } : {}),
      ...(batch.orderDirty ? {
        workspaceOrder: workspaceOrder.filter((wid) => !exclusionsStore.isWorkspaceExcluded(workspacesById.get(wid) || { workspaceId: wid })),
      } : {}),
      ...(sessionStatuses.length > 0 ? { sessionStatuses } : {}),
    });
  }

  function flushPendingDelta() {
    deltaTimer = null;
    if (!deps.isSharingOnline() || exclusionsStore.isCorrupt()) {
      pendingDelta = createEmptyDelta();
      return;
    }
    const batch = pendingDelta;
    pendingDelta = createEmptyDelta();
    const frame = buildDeltaFrameFromBatch(batch);
    if (frame) deps.sendHubFrame(frame);
  }

  /** @param {Record<string, any>} snapshot @param {boolean} emitDelta */
  function applyWorkspaceSnapshot(snapshot, emitDelta) {
    const prevIds = new Set(workspacesById.keys());
    workspacesById.clear();
    /** @type {string[]} */
    const nextOrder = [];
    for (const w of Array.isArray(snapshot.items) ? snapshot.items : []) {
      const wid = cleanStr(w?.workspaceId || w?.id);
      if (!wid) continue;
      workspacesById.set(wid, w);
      nextOrder.push(wid);
      if (emitDelta) {
        const sanitized = sanitizeWorkspaceForDelta(w);
        if (sanitized) {
          pendingDelta.workspacesRemove.delete(wid);
          pendingDelta.workspacesUpsert.set(wid, sanitized);
        }
      }
    }
    workspaceOrder = nextOrder;
    if (emitDelta) {
      for (const oldId of prevIds) {
        if (!workspacesById.has(oldId)) {
          pendingDelta.workspacesUpsert.delete(oldId);
          pendingDelta.workspacesRemove.add(oldId);
        }
      }
    }
    if (Array.isArray(snapshot.pinnedSessionIds)) {
      deps.setPinnedSessionIds(snapshot.pinnedSessionIds.filter((s) => typeof s === 'string'));
      if (emitDelta) pendingDelta.pinnedDirty = true;
    }
    if (Array.isArray(snapshot.archivedSessionIds)) {
      deps.setArchivedSessionIds(snapshot.archivedSessionIds.filter((s) => typeof s === 'string'));
      if (emitDelta) pendingDelta.archivedDirty = true;
    }
    if (typeof snapshot.scratchCwd === 'string') deps.setScratchCwd(snapshot.scratchCwd);
    if (emitDelta) {
      pendingDelta.orderDirty = true;
      scheduleCatalogDelta();
    }
  }

  /** @param {Record<string, any>} rawWs */
  function applyWorkspaceUpsert(rawWs) {
    const wid = cleanStr(rawWs.workspaceId || rawWs.id);
    if (!wid) return;
    workspacesById.set(wid, rawWs);
    if (!workspaceOrder.includes(wid)) workspaceOrder.unshift(wid);
    const sanitized = sanitizeWorkspaceForDelta(rawWs);
    if (sanitized) {
      pendingDelta.workspacesRemove.delete(wid);
      pendingDelta.workspacesUpsert.set(wid, sanitized);
      scheduleCatalogDelta();
    } else {
      pendingDelta.workspacesUpsert.delete(wid);
    }
  }

  /** @param {string} wid */
  function applyWorkspaceRemove(wid) {
    workspacesById.delete(wid);
    workspaceOrder = workspaceOrder.filter((id) => id !== wid);
    pendingDelta.workspacesUpsert.delete(wid);
    pendingDelta.workspacesRemove.add(wid);
    scheduleCatalogDelta();
  }

  /** @param {unknown[]} rawIds */
  function applyWorkspaceOrder(rawIds) {
    const ids = rawIds.filter(/** @returns {id is string} */ (id) => typeof id === 'string' && id.trim().length > 0);
    workspaceOrder = ids;
    const reordered = new Map();
    for (const id of ids) {
      const ws = workspacesById.get(id);
      if (ws) reordered.set(id, ws);
    }
    for (const [id, ws] of workspacesById.entries()) {
      if (!reordered.has(id)) reordered.set(id, ws);
    }
    workspacesById.clear();
    for (const [id, ws] of reordered.entries()) workspacesById.set(id, ws);
    pendingDelta.orderDirty = true;
    scheduleCatalogDelta();
  }

  /** @param {Record<string, any>} value */
  function handleLoopbackWorkspaceItem(value) {
    if (!isPlainObject(value)) return;
    if ((value.type === 'baseline' || value.type === 'replace') && isPlainObject(value.value)) {
      const emitDelta = value.type === 'replace' || (deps.isSharingOnline() && workspacesById.size > 0);
      applyWorkspaceSnapshot(value.value, emitDelta);
      return;
    }
    if (value.type === 'upsert' && isPlainObject(value.workspace)) {
      applyWorkspaceUpsert(value.workspace);
      return;
    }
    if (value.type === 'remove' && cleanStr(value.workspaceId)) {
      applyWorkspaceRemove(cleanStr(value.workspaceId));
      return;
    }
    if (value.type === 'order' && Array.isArray(value.workspaceIds)) {
      applyWorkspaceOrder(value.workspaceIds);
      return;
    }
    if (value.type === 'archived' && Array.isArray(value.archivedSessionIds)) {
      deps.setArchivedSessionIds(value.archivedSessionIds.filter((s) => typeof s === 'string'));
      pendingDelta.archivedDirty = true;
      scheduleCatalogDelta();
      return;
    }
    if (value.type === 'pinned' && Array.isArray(value.pinnedSessionIds)) {
      deps.setPinnedSessionIds(value.pinnedSessionIds.filter((s) => typeof s === 'string'));
      pendingDelta.pinnedDirty = true;
      scheduleCatalogDelta();
    }
  }

  /** @param {string} event @param {unknown[]} args */
  function applySessionStatusOrActivityEvent(event, args) {
    const first = args[0];
    const sid = cleanStr(isPlainObject(first) ? first.sessionId : first);
    if (!sid || !isSessionIdAllowed(sid)) return;
    const prev = sessionsById.get(sid) || { sessionId: sid };
    const detail = isPlainObject(args[1]) ? args[1] : (isPlainObject(first) ? first : null);
    /** @type {Record<string, any>} */
    const next = { ...prev, sessionId: sid };
    if (event === 'api-session/status') {
      if (typeof args[1] === 'boolean') next.running = args[1];
      else if (detail) Object.assign(next, detail);
    } else if (event === 'api-session/activity') {
      if (typeof args[1] === 'boolean') next.running = args[1];
      else if (detail) Object.assign(next, detail);
      next.lastActivityAtMs = now();
      next.updatedAtMs = now();
    }
    sessionsById.set(sid, next);
    queueSessionUpsert(next);
  }

  /** @param {Record<string, any>} value */
  function handleLoopbackEventsItem(value) {
    if (!isPlainObject(value)) return;
    if (value.type === 'waterfall' && cleanStr(value.eventId) && cleanStr(value.agentId)) {
      const clientId = sharedMux.getClientId();
      if (clientId) {
        pendingApprovals.set(cleanStr(value.eventId), {
          eventId: cleanStr(value.eventId),
          sessionId: cleanStr(value.agentId),
          clientId,
        });
      }
      return;
    }
    if (value.type === 'cancel' && cleanStr(value.eventId)) {
      pendingApprovals.delete(cleanStr(value.eventId));
      return;
    }
    if (value.type !== 'emit' || typeof value.event !== 'string') return;
    const args = Array.isArray(value.args) ? value.args : [];
    if (value.event === 'api-session/added' && isPlainObject(args[0])) {
      const sid = cleanStr(args[0].sessionId || args[0].id);
      if (!sid) return;
      sessionsById.set(sid, args[0]);
      queueSessionUpsert(args[0]);
      return;
    }
    if ((value.event === 'api-session/removed' || value.event === 'api-session/deleted') && cleanStr(args[0])) {
      queueSessionRemove(cleanStr(args[0]));
      return;
    }
    if (value.event === 'api-session/status' || value.event === 'api-session/activity') {
      applySessionStatusOrActivityEvent(value.event, args);
    }
  }

  /** @param {string} sid @param {Record<string, any>} deltaValues @param {number | undefined} asOfSeq */
  function mergeControlProjection(sid, deltaValues, asOfSeq) {
    if (!sid || !isSessionIdAllowed(sid)) return;
    /** @type {Record<string, any>} */
    const relevant = {};
    let hasRelevant = false;
    for (const [k, v] of Object.entries(deltaValues)) {
      if (CONTROL_CATALOG_KEYS.has(k)) {
        relevant[k] = v;
        hasRelevant = true;
      }
    }
    if (!hasRelevant) return;
    const prev = sessionsById.get(sid) || { sessionId: sid };
    const prevProj = isPlainObject(prev.projections) ? prev.projections : {};
    const prevValues = isPlainObject(prevProj.values) ? prevProj.values : {};
    const nextValues = { ...prevValues, ...relevant };
    const next = {
      ...prev,
      sessionId: sid,
      ...(typeof relevant.title === 'string' ? { title: relevant.title } : {}),
      ...(typeof relevant.running === 'boolean' ? { running: relevant.running } : {}),
      ...(typeof relevant.status === 'string' ? { status: relevant.status } : {}),
      projections: {
        ...prevProj,
        ...(typeof asOfSeq === 'number' ? { asOfSeq } : {}),
        values: nextValues,
      },
    };
    sessionsById.set(sid, next);
    queueSessionUpsert(next);
  }

  /** @param {Record<string, any>} value */
  function handleLoopbackSessionControlItem(value) {
    if (!isPlainObject(value)) return;
    if (value.type === 'baseline' && isPlainObject(value.value) && isPlainObject(value.value.projections)) {
      for (const [sid, block] of Object.entries(value.value.projections)) {
        if (!isPlainObject(block) || !isPlainObject(block.values)) continue;
        const asOfSeq = typeof block.asOfSeq === 'number' ? block.asOfSeq : undefined;
        mergeControlProjection(cleanStr(sid), block.values, asOfSeq);
      }
      return;
    }
    if (value.type === 'projection' && cleanStr(value.sessionId) && Array.isArray(value.changes)) {
      /** @type {Record<string, any>} */
      const deltaValues = {};
      for (const c of value.changes) {
        if (isPlainObject(c) && typeof c.key === 'string') deltaValues[c.key] = c.val;
      }
      const seq = typeof value.seq === 'number' ? value.seq : undefined;
      mergeControlProjection(cleanStr(value.sessionId), deltaValues, seq);
    }
  }

  /** @param {Record<string, any>} rawState @param {boolean} forceQueue */
  function applySessionStatusRecord(rawState, forceQueue) {
    const sid = cleanStr(rawState.sessionId);
    if (!sid || !isSessionIdAllowed(sid)) return;
    const prevJson = sessionStatusesById.has(sid) ? JSON.stringify(sessionStatusesById.get(sid)) : '';
    const nextJson = JSON.stringify(rawState);
    sessionStatusesById.set(sid, rawState);
    if (!forceQueue && prevJson === nextJson) return;
    pendingDelta.sessionStatuses.set(sid, { ...rawState, sessionId: sid, ...buildProvenance() });
    const existingSess = sessionsById.get(sid);
    if (existingSess) {
      const merged = {
        ...existingSess,
        ...(typeof rawState.running === 'boolean' ? { running: rawState.running } : {}),
        ...(typeof rawState.unread === 'boolean' ? { unread: rawState.unread } : {}),
        ...(typeof rawState.manualUnread === 'boolean' ? { manualUnread: rawState.manualUnread } : {}),
        ...(typeof rawState.failed === 'boolean' ? { failed: rawState.failed } : {}),
        ...(typeof rawState.completedTurn === 'number' ? { completedTurn: rawState.completedTurn } : {}),
        ...(typeof rawState.readTurn === 'number' ? { readTurn: rawState.readTurn } : {}),
      };
      sessionsById.set(sid, merged);
      queueSessionUpsert(merged);
      return;
    }
    scheduleCatalogDelta();
  }

  /** @param {Record<string, any>} value */
  function handleLoopbackSessionStatusItem(value) {
    if (!isPlainObject(value)) return;
    if (value.type === 'baseline') {
      const items = extractStatusItems(value);
      if (!items) return;
      for (const item of items) applySessionStatusRecord(item, false);
      return;
    }
    if (value.type === 'changed' && isPlainObject(value.state)) {
      applySessionStatusRecord(value.state, true);
    }
  }

  return {
    clear,
    markBotsChanged,
    queueBotsDiff,
    handleLoopbackWorkspaceItem,
    handleLoopbackEventsItem,
    handleLoopbackSessionControlItem,
    handleLoopbackSessionStatusItem,
  };
}

/**
 * Diff a fresh local `bots.list` snapshot against `botsById`, mutating `botsById` in place
 * and returning `{ botsUpsert, botsRemove }`.
 * @param {Map<string, Record<string, any>>} botsById
 * @param {Array<Record<string, any>>} nextBots
 * @param {string} machineId
 */
function diffAndReplaceBotsCatalog(botsById, nextBots, machineId) {
  const keyOf = (/** @type {Record<string, any>} */ bot) => JSON.stringify(
    buildCatalogBotSummary(bot, { shareSource: 'live-peer', originMachineId: machineId }),
  );
  /** @type {Map<string, Record<string, any>>} */
  const nextMap = new Map();
  /** @type {Array<Record<string, any>>} */
  const botsUpsert = [];
  for (const bot of nextBots) {
    if (!isPlainObject(bot)) continue;
    const id = cleanStr(bot.id || bot.botId);
    if (!id) continue;
    nextMap.set(id, bot);
    const prev = botsById.get(id);
    if (!prev || keyOf(prev) !== keyOf(bot)) botsUpsert.push(bot);
  }
  const botsRemove = [...botsById.keys()].filter((oldId) => !nextMap.has(oldId));
  botsById.clear();
  for (const [id, bot] of nextMap.entries()) botsById.set(id, bot);
  return { botsUpsert, botsRemove };
}

module.exports = {
  createCloudShareDeltaController,
  diffAndReplaceBotsCatalog,
};
