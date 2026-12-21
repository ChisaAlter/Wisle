/**
 * Pure helpers for non-destructive offline peer handling on Mobile Web:
 * - Immediate removal of disconnected peer workspaces & sessions from the drawer
 * - Keeping an open session mounted with a restrained offline banner until reconnect
 * - Extracting `machineId` from `peer/offline` frames or active session provenance
 */

import {
  extractEntityProvenance,
  formatDisambiguatedDeviceName,
  formatOfflinePeerBannerMessage,
  isPeerOfflineError,
  MACHINE_ID_RE,
  parsePeerId,
  resolveEntityPeerMachineId,
} from './peer-provenance.js';

/**
 * @typedef {{ machineId: string, hostName: string, message: string }} OfflinePeerBanner
 */

/** @param {unknown} value */
function cleanMachineId(value) {
  const s = typeof value === 'string' ? value.trim() : '';
  return MACHINE_ID_RE.test(s) ? s : '';
}

/**
 * Extract the peer `machineId` from a `peer/offline` mux frame payload.
 * @param {any} payload
 * @returns {string}
 */
export function extractPeerOfflineMachineId(payload) {
  if (!payload || typeof payload !== 'object') return '';
  const direct = cleanMachineId(payload.machineId) || cleanMachineId(payload.originMachineId);
  if (direct) return direct;
  const fromSession = parsePeerId(payload.sessionId);
  if (fromSession) return fromSession.machineId;
  const fromWorkspace = parsePeerId(payload.workspaceId);
  return fromWorkspace ? fromWorkspace.machineId : '';
}

/**
 * Resolve the peer `machineId` owning a session or workspace row (or raw sessionId).
 * @param {any} row
 * @param {string} [fallbackSessionId]
 * @returns {string}
 */
export function rowPeerMachineId(row, fallbackSessionId = '') {
  return resolveEntityPeerMachineId(row, fallbackSessionId);
}

/**
 * Filter out any rows owned by any `machineId` in `offlineIds`.
 * @param {any[]} rows
 * @param {Iterable<string>} offlineIds
 * @returns {any[]}
 */
function pruneOfflinePeerRows(rows, offlineIds) {
  const blocked = offlineIds instanceof Set ? offlineIds : new Set(offlineIds);
  if (!blocked.size || !Array.isArray(rows)) return Array.isArray(rows) ? rows : [];
  return rows.filter((row) => {
    const mid = resolveEntityPeerMachineId(row);
    return !mid || !blocked.has(mid);
  });
}

/**
 * Prune workspaces and archivedSessionIds belonging to offline peers.
 * @param {any} workspaces
 * @param {Iterable<string>} offlineIds
 */
function pruneOfflinePeerWorkspaces(workspaces, offlineIds) {
  const blocked = offlineIds instanceof Set ? offlineIds : new Set(offlineIds);
  const ws = workspaces && typeof workspaces === 'object' ? workspaces : { items: [], archivedSessionIds: [] };
  if (!blocked.size) return ws;
  const items = (Array.isArray(ws.items) ? ws.items : [])
    .filter((/** @type {any} */ item) => {
      const mid = resolveEntityPeerMachineId(item);
      return !mid || !blocked.has(mid);
    })
    .map((/** @type {any} */ item) => {
      if (!Array.isArray(item?.sessionIds)) return item;
      const filtered = item.sessionIds.filter((/** @type {string} */ sid) => {
        const parsed = parsePeerId(sid);
        return !parsed || !blocked.has(parsed.machineId);
      });
      return filtered.length === item.sessionIds.length ? item : { ...item, sessionIds: filtered };
    });
  const archivedSessionIds = (Array.isArray(ws.archivedSessionIds) ? ws.archivedSessionIds : [])
    .filter((/** @type {string} */ sid) => {
      const parsed = parsePeerId(sid);
      return !parsed || !blocked.has(parsed.machineId);
    });
  return { ...ws, items, archivedSessionIds };
}

/**
 * Prune raw `session.list` catalog payloads (`{ items }` or array) for offline peers.
 * @param {any} catalogSessions
 * @param {Iterable<string>} offlineIds
 */
function pruneOfflinePeerCatalog(catalogSessions, offlineIds) {
  const blocked = offlineIds instanceof Set ? offlineIds : new Set(offlineIds);
  if (!blocked.size || !catalogSessions) return catalogSessions;
  if (Array.isArray(catalogSessions)) return pruneOfflinePeerRows(catalogSessions, blocked);
  if (Array.isArray(catalogSessions.items)) {
    return { ...catalogSessions, items: pruneOfflinePeerRows(catalogSessions.items, blocked) };
  }
  return catalogSessions;
}

/**
 * Build a restrained offline banner descriptor for a disconnected peer.
 * @param {string} machineId
 * @param {{ row?: any, devices?: any[], fallbackName?: string }} [opts]
 * @returns {OfflinePeerBanner}
 */
function buildOfflinePeerBanner(machineId, { row = null, devices = [], fallbackName = '' } = {}) {
  const list = Array.isArray(devices) ? devices : [];
  const matched = list.find((dev) => dev && String(dev.machineId || '').trim() === machineId) || null;
  const prov = extractEntityProvenance(row);
  const rawName = [
    matched?.alias, matched?.name, matched?.hostname,
    prov.originHostName, fallbackName,
  ].find((v) => typeof v === 'string' && v.trim()) || '';
  const hostName = rawName ? formatDisambiguatedDeviceName(rawName, machineId, list) : '';
  return {
    machineId,
    hostName,
    message: formatOfflinePeerBannerMessage(hostName),
  };
}

/**
 * Mutate a Mobile Web app state snapshot when one or more shared peers disconnect:
 * - Immediately removes offline peer workspaces & sessions from the drawer
 * - Preserves the active open chat non-destructively in `heldSession` + `offlinePeerBanner`
 * @param {Record<string, any>} state
 * @param {Iterable<string>} offlineIds
 * @returns {{ pruned: boolean, activeAffected: boolean }}
 */
export function applyOfflinePeersToState(state, offlineIds) {
  const blocked = new Set([...offlineIds].filter((id) => typeof id === 'string' && id));
  if (!blocked.size || !state) return { pruned: false, activeAffected: false };
  const activeRow = (Array.isArray(state.sessions) ? state.sessions : [])
    .find((/** @type {any} */ row) => row?.sessionId === state.sessionId)
    || (state.heldSession?.sessionId === state.sessionId ? state.heldSession : null);
  const activeMid = rowPeerMachineId(activeRow, state.sessionId || '');
  state.workspaces = pruneOfflinePeerWorkspaces(state.workspaces, blocked);
  state.catalogSessions = pruneOfflinePeerCatalog(state.catalogSessions, blocked);
  state.sessions = pruneOfflinePeerRows(state.sessions, blocked);
  state.archivedRows = pruneOfflinePeerRows(state.archivedRows, blocked);
  let activeAffected = false;
  if (activeMid && blocked.has(activeMid)) {
    activeAffected = true;
    if (activeRow) state.heldSession = { ...activeRow, running: false };
    state.running = false;
    state.offlinePeerBanner = buildOfflinePeerBanner(activeMid, {
      row: activeRow || state.heldSession,
      devices: state.cloud?.devices,
    });
  }
  return { pruned: true, activeAffected };
}

/**
 * Resolve the peer machineId owning the currently open Bots group room or item detail.
 * @param {any} view
 * @returns {{ entity: any, fallbackId: string, machineId: string }}
 */
function resolveBotsActivePeer(view) {
  if (!view || typeof view !== 'object') return { entity: null, fallbackId: '', machineId: '' };
  if (view.selectedGroupId) {
    const group = (Array.isArray(view.groups) ? view.groups : []).find((/** @type {any} */ g) => g?.id === view.selectedGroupId)
      || (view.heldGroup?.id === view.selectedGroupId ? view.heldGroup : null);
    return { entity: group, fallbackId: view.selectedGroupId, machineId: resolveEntityPeerMachineId(group, view.selectedGroupId) };
  }
  if (view.selectedItemUid) {
    const item = (Array.isArray(view.items) ? view.items : []).find((/** @type {any} */ r) => r?.uid === view.selectedItemUid)
      || (view.heldItem?.uid === view.selectedItemUid ? view.heldItem : null);
    return { entity: item, fallbackId: view.selectedItemUid, machineId: resolveEntityPeerMachineId(item, view.selectedItemUid) };
  }
  return { entity: null, fallbackId: '', machineId: '' };
}

/** @param {any} view @param {{ entity: any }} active */
function preserveHeldBotsSelection(view, active) {
  if (!active.entity) return;
  if (view.selectedGroupId) view.heldGroup = active.entity;
  if (view.selectedItemUid) view.heldItem = active.entity;
}

/** @param {any[]} list @param {Set<string>} blocked */
function filterPeerList(list, blocked) {
  return list.filter((row) => {
    const mid = resolveEntityPeerMachineId(row);
    return !mid || !blocked.has(mid);
  });
}

/** @param {any} view @param {Set<string>} blocked */
function pruneBotsOfflineLists(view, blocked) {
  let changed = false;
  for (const key of ['bots', 'groups', 'items']) {
    if (!Array.isArray(view[key])) continue;
    const next = filterPeerList(view[key], blocked);
    if (next.length !== view[key].length) {
      view[key] = next;
      changed = true;
    }
  }
  return changed;
}

/**
 * Synchronize non-destructive offline peer state on an open Mobile Bots view when:
 * - `devices.updated` / `peer/offline` reports disconnected or reconnected peers, OR
 * - a `dshBots.rpc` call fails with `peer/offline` while inside a remote Bot room/item.
 * @param {Record<string, any>} state
 * @param {{ wentOfflineMachineIds?: Iterable<string>, cameOnlineMachineIds?: Iterable<string>, error?: unknown }} [opts]
 * @returns {{ changed: boolean, activeOffline: boolean, recovered: boolean }}
 */
export function syncBotsOfflinePeerState(state, { wentOfflineMachineIds = [], cameOnlineMachineIds = [], error = null } = {}) {
  const view = state?.botsView;
  if (!view || typeof view !== 'object') return { changed: false, activeOffline: false, recovered: false };
  const blocked = new Set([...wentOfflineMachineIds].filter((id) => typeof id === 'string' && id));
  const onlineAgain = new Set([...cameOnlineMachineIds].filter((id) => typeof id === 'string' && id));
  const active = resolveBotsActivePeer(view);
  let changed = false;

  if (blocked.size) {
    if (active.machineId && blocked.has(active.machineId)) preserveHeldBotsSelection(view, active);
    changed = pruneBotsOfflineLists(view, blocked);
  }

  if (!active.machineId) {
    const hadBanner = Boolean(view.offlinePeerBanner);
    view.offlinePeerBanner = null;
    return { changed: changed || hadBanner, activeOffline: false, recovered: false };
  }

  if (blocked.has(active.machineId) || (error && isPeerOfflineError(error))) {
    preserveHeldBotsSelection(view, active);
    view.offlinePeerBanner = buildOfflinePeerBanner(active.machineId, { row: active.entity, devices: state.cloud?.devices });
    view.error = '';
    return { changed: true, activeOffline: true, recovered: false };
  }

  if (onlineAgain.has(active.machineId) && view.offlinePeerBanner?.machineId === active.machineId) {
    view.offlinePeerBanner = null;
    view.error = '';
    return { changed: true, activeOffline: false, recovered: true };
  }

  return { changed, activeOffline: Boolean(view.offlinePeerBanner), recovered: false };
}

/**
 * Merge any ungrouped cloud session items not yet in `liveRows` while preserving provenance.
 * @param {any[]} liveRows
 * @param {any} sessions
 * @param {string[]} archivedSessionIds
 * @returns {any[]}
 */
export function mergeCloudLiveRows(liveRows, sessions, archivedSessionIds) {
  const seen = new Set(liveRows.map((/** @type {any} */ row) => row.sessionId));
  const archived = new Set(archivedSessionIds || []);
  const rawItems = Array.isArray(sessions?.items) ? sessions.items : (Array.isArray(sessions) ? sessions : []);
  for (const item of rawItems) {
    if (!item?.sessionId || seen.has(item.sessionId) || archived.has(item.sessionId) || item.origin === 'dshbot') continue;
    liveRows.push({
      sessionId: item.sessionId,
      cwd: typeof item.cwd === 'string' ? item.cwd : '',
      running: item.running === true,
      parentSessionId: typeof item.parentSessionId === 'string' ? item.parentSessionId : '',
      origin: typeof item.origin === 'string' ? item.origin : '',
      presentationOwner: '',
      workspaceId: typeof item.workspaceId === 'string' ? item.workspaceId : '',
      workspaceTitle: '',
      workspacePath: '',
      isScratch: item.isScratch === true,
      ...extractEntityProvenance(item, item.sessionId),
      projections: item.projections && typeof item.projections === 'object'
        ? item.projections
        : { values: { ...(item.title ? { title: item.title } : {}) } },
      archived: false,
      blank: false,
    });
  }
  return liveRows;
}
