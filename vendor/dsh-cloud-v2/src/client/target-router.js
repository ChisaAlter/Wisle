import { EnvClientError, requestAddress } from '../../../../src/shared/env-client/environment-registry.js';
import { createTargetSidebar } from './target-sidebar.js';
import { offlineSessions, sessionReadMode } from './offline-sessions.js';
import { clientKey, createTargetAddresses, isLivePeerRow, isPeerSessionId, primarySpaceTargetKey } from './target-addresses.js';
import {
  asStagingHidden,
  buildWorkspaceBindingIndex,
  decorateRemoteWorkspace,
  extractAbortedDestinations,
  extractPendingDestinations,
  synthesizeLinkedWorkspaces,
} from './transfer-visibility.js';
import { wireId } from '../../../../src/shared/env-client/stream-mux.js';

const CREATION = new Set(['session/create', 'session/ensureBlank']);
const INTERACTIVE_WAKE = new Set([
  ...CREATION,
  'session/prompt',
  'session/send',
  'session/steer',
  'session/followUp',
  'session/resume',
  'session/fork',
  'fileUploads/upload',
]);
const PASSIVE_STREAMS = new Set(['workspace/follow', 'session/control', '$events']);
const READ_STREAMS = new Set(['session/follow', 'session/readOpen']);
const SLEEPING_REASONS = new Set(['RUNTIME_NOT_RUNNING', 'RUNTIME_STOPPED', 'RUNTIME_SLEEPING']);
const WARMING_REASONS = new Set(['RUNTIME_STARTING', 'MODEL_CATALOG_NOT_READY', 'SESSION_NOT_READY']);
const LIFECYCLE_PREFIX_RE = /^(RUNTIME_NOT_RUNNING|RUNTIME_STOPPED|RUNTIME_SLEEPING|RUNTIME_STARTING|MODEL_CATALOG_NOT_READY|SESSION_NOT_READY)\b/;
const baselineEndpoints = ['session/control', 'workspace/follow', '$events'];
export const CATALOG_TIMEOUT_MS = 12_000;
export const PEER_CATALOG_INTERVAL_MS = 15_000;
export const PEER_STREAM_RETRY_MS = 2_000;

function reasonCodeOf(result) {
  return result?.probe?.reasonCode || result?.error?.code || result?.code || result?.reasonCode || null;
}

function extractLifecycleCode(value) {
  if (!value) return null;
  if (typeof value === 'string') {
    const trimmed = value.trim();
    if (SLEEPING_REASONS.has(trimmed) || WARMING_REASONS.has(trimmed)) return trimmed;
    const match = trimmed.match(LIFECYCLE_PREFIX_RE);
    return match ? match[1] : null;
  }
  if (typeof value !== 'object') return null;
  for (const candidate of [
    value.probe?.reasonCode,
    value.error?.code,
    value.code,
    value.reasonCode,
    value.closeReason,
    value.message,
  ]) {
    const code = extractLifecycleCode(candidate);
    if (code) return code;
  }
  return null;
}

function classifyLifecycleError(value) {
  const code = extractLifecycleCode(value);
  if (!code) return null;
  if (SLEEPING_REASONS.has(code)) return { kind: 'sleeping', code };
  if (WARMING_REASONS.has(code)) return { kind: 'warming', code };
  return null;
}

function isTargetDormant(client, watch) {
  return Boolean(watch?.offline || watch?.dormant)
    || client.state === 'Sleeping'
    || client.state === 'Warming'
    || client.runtimeState === 'sleeping'
    || client.runtimeState === 'warming';
}

function hasInteractiveFlag(payload) {
  const root = payload ?? {};
  const args = root.args ?? root;
  const request = args.request ?? args._request ?? args;
  return [root, args, request].some((obj) => (
    obj && typeof obj === 'object' && (obj.interactive === true || obj.wake === true || obj.intent === 'interactive')
  ));
}

function isInteractiveCatalogCall(endpoint, payload) {
  return endpoint === 'models/catalog' && hasInteractiveFlag(payload);
}

function isInteractiveOpen(payload) {
  const root = payload ?? {};
  const args = root.args ?? root;
  const request = args.request ?? args._request ?? args;
  return hasInteractiveFlag(payload) || [root, args, request].some((obj) => (
    obj && typeof obj === 'object' && obj.activate === true
  ));
}

function awaitWithSignal(promise, signal) {
  if (!signal) return promise;
  if (signal.aborted) return Promise.reject(signal.reason ?? new DOMException('The operation was aborted.', 'AbortError'));
  return new Promise((resolve, reject) => {
    const onAbort = () => reject(signal.reason ?? new DOMException('The operation was aborted.', 'AbortError'));
    signal.addEventListener('abort', onAbort, { once: true });
    promise.then(
      (value) => { signal.removeEventListener('abort', onAbort); resolve(value); },
      (error) => { signal.removeEventListener('abort', onAbort); reject(error); },
    );
  });
}

function requireResult(result) {
  if (result?.ok === true) return result.value;
  throw new EnvClientError(result?.error?.code || result?.code || 'target/offline', result?.error?.message || result?.message || '目标环境不可用');
}

// workspace/follow is the Host's authoritative directory API. A short-lived
// subscription reads the baseline after activation. Returning the iterator
// releases only this stream, leaving the long-lived sidebar observer intact.
async function workspaceSnapshot(client, signal) {
  for await (const frame of client.rpc.open('/api', 'workspace/follow', { args: {} }, signal)) {
    if ((frame.type === 'baseline' || frame.type === 'replace') && Array.isArray(frame.value?.items)) {
      return frame.value.items;
    }
    break;
  }
  throw new EnvClientError('WORKSPACE_SESSION_MISSING', '无法读取云端项目目录');
}

// Each remote has its own subscribed catalog. Merging the already observed
// rows never waits for an offline Host during local startup or navigation.
export function createTargetRouter({ registry, bridge, getState, host = {}, onOffline = () => {}, onCatalog = () => {}, onTargetStateChange = () => {} }) {
  const ids = createTargetAddresses(registry, getState);
  const watches = new Map();
  const offline = offlineSessions({
    bridge,
    ids,
    changed: onOffline,
    isDormant: (watch) => isTargetDormant(watch.client, watch),
  });
  // The Workspace controller delegates follow frames to its list model.
  // Keep remote snapshots and live increments on that same observable.
  const workspaceSink = host.workspaces?.list;
  const pendingCreates = new Map();
  const inflightWakes = new Map();
  const localReads = new Map();
  const localTarget = () => getState().targets.find((t) => t.kind === 'local');
  function proof(sessionId) {
    return localReads.get(sessionId) ?? ids.proof(sessionId);
  }
  let installed = false;
  let previous;
  let previousUpload;
  let transport;
  let upload;
  let previousRegistry;
  let removeProjection;

  // A list or follow response dispatched before commit can complete after
  // the source was retired. Apply the same watermark on every input path.
  // In-flight staging destinations stay quarantined until COMPLETED so the
  // sidebar swaps atomically with zero duplicate rows or "Untitled" flashes.
  let retired = new Set();
  let retiredLocal = new Set();
  let pendingDestinations = new Set();
  let abortedDestinations = new Set();
  let bindingIndex = { bySession: new Map(), byCwdKey: new Map(), signature: '' };
  const localStagingHydrated = new Set();
  const localStagingRows = new Map();
  const isHiddenFromSidebar = (id) => retired.has(id) || retiredLocal.has(id) || pendingDestinations.has(id);
  const sidebar = createTargetSidebar({
    registry, watches, list: workspaceSink, hidden: isHiddenFromSidebar,
  });

  function visibleWorkspace(watch, row) {
    const sessionIds = (row.sessionIds || []).filter((id) => !retired.has(id) && !pendingDestinations.has(id));
    if (!sessionIds.length && (row.sessionIds || []).length > 0) return null;
    const filtered = sessionIds.length === (row.sessionIds || []).length ? row : { ...row, sessionIds };
    return decorateRemoteWorkspace(watch, filtered, bindingIndex, clientKey);
  }

  function syncVirtualWorkspaces(watch) {
    const realWorkspaces = new Map();
    for (const [id, row] of watch.workspaces.entries()) {
      if (!watch.virtualWorkspaceIds.has(id)) realWorkspaces.set(id, row);
    }
    const nextVirtual = synthesizeLinkedWorkspaces(watch, realWorkspaces, bindingIndex, clientKey);
    const nextIds = new Set(nextVirtual.map((row) => row.workspaceId));
    for (const oldId of watch.virtualWorkspaceIds) {
      if (nextIds.has(oldId)) continue;
      if (watch.workspaces.delete(oldId)) workspaceSink?.removeView?.(oldId);
    }
    watch.virtualWorkspaceIds = nextIds;
    for (const row of nextVirtual) {
      watch.workspaces.set(row.workspaceId, row);
      workspaceSink?.upsertView?.(row);
    }
  }

  function publishWorkspace(watch, row) {
    watch.rawWorkspaces.set(row.workspaceId, row);
    const visible = visibleWorkspace(watch, row);
    if (!visible) {
      if (watch.workspaces.delete(row.workspaceId)) workspaceSink?.removeView?.(row.workspaceId);
    } else {
      watch.workspaces.set(row.workspaceId, visible);
      workspaceSink?.upsertView?.(visible);
    }
    syncVirtualWorkspaces(watch);
  }

  function republishWatchWorkspaces(watch) {
    for (const row of watch.rawWorkspaces.values()) {
      const visible = visibleWorkspace(watch, row);
      if (!visible) {
        if (watch.workspaces.delete(row.workspaceId)) workspaceSink?.removeView?.(row.workspaceId);
      } else {
        watch.workspaces.set(row.workspaceId, visible);
        workspaceSink?.upsertView?.(visible);
      }
    }
    syncVirtualWorkspaces(watch);
  }

  function retirementSet(previous, ids) {
    if (!Array.isArray(ids) || (previous.size === ids.length && ids.every((id) => previous.has(id)))) return previous;
    return new Set(ids);
  }

  function quarantineNewlyPending(newlyPending) {
    for (const id of newlyPending) {
      for (const watch of watches.values()) {
        if (!watch.sessions.has(id)) continue;
        const row = watch.sessions.get(id);
        watch.sessions.delete(id);
        watch.stagedSessions.set(id, row);
        if (watch.stagingHydrated.has(id)) host.sessions?.handleSessionAdded?.(asStagingHidden(row));
        else host.sessions?.handleSessionRemoved?.(id);
      }
    }
  }

  function releaseQuarantined(releasedIds) {
    for (const id of releasedIds) {
      const dropped = abortedDestinations.has(id) || retired.has(id) || retiredLocal.has(id);
      for (const watch of watches.values()) {
        const stagedRow = watch.stagedSessions.get(id);
        const wasHydrated = watch.stagingHydrated.delete(id);
        watch.stagedSessions.delete(id);
        if (dropped) {
          if (wasHydrated || watch.sessions.delete(id)) host.sessions?.handleSessionRemoved?.(id);
        } else if (stagedRow) {
          watch.sessions.set(id, stagedRow);
          // SessionManager.applyMutation preserves existing.presentation when
          // the next summary omits presentation; remove+add clears the staging
          // quarantine atomically within the same microtask batch.
          if (wasHydrated) host.sessions?.handleSessionRemoved?.(id);
          host.sessions?.handleSessionAdded?.(stagedRow);
        }
      }
      const localHydrated = localStagingHydrated.delete(id);
      const localRow = localStagingRows.get(id);
      localStagingRows.delete(id);
      if (dropped) {
        if (localHydrated) host.sessions?.handleSessionRemoved?.(id);
      } else if (localRow) {
        if (localHydrated) host.sessions?.handleSessionRemoved?.(id);
        host.sessions?.handleSessionAdded?.(localRow);
      }
    }
  }

  function evictNewlyRetired(prevCloud, prevLocal) {
    for (const id of retired) {
      if (prevCloud.has(id)) continue;
      for (const watch of watches.values()) {
        watch.sessions.delete(id);
        watch.stagedSessions.delete(id);
        watch.stagingHydrated.delete(id);
      }
      host.sessions?.handleSessionRemoved?.(id);
    }
    for (const id of retiredLocal) {
      if (prevLocal.has(id)) continue;
      localStagingHydrated.delete(id);
      localStagingRows.delete(id);
      host.sessions?.handleSessionRemoved?.(id);
    }
  }

  // The two directories change independently. Publish their filters together
  // so even a local-only move immediately updates the visible pins and archive,
  // and COMPLETED swaps retired source + revealed destination in the same tick.
  function reconcileRetired(snapshot = {}) {
    const prevCloud = retired;
    const prevLocal = retiredLocal;
    const prevPending = pendingDestinations;
    const prevBindings = bindingIndex;
    const cloud = retirementSet(retired, snapshot.movedCloudIds);
    const local = retirementSet(retiredLocal, snapshot.movedLocalIds);
    const nextPending = extractPendingDestinations(snapshot, pendingDestinations);
    const nextAborted = extractAbortedDestinations(snapshot, abortedDestinations);
    const nextBindings = buildWorkspaceBindingIndex(snapshot.workspaceBindings, bindingIndex);
    if (cloud === prevCloud && local === prevLocal && nextPending === prevPending
      && nextAborted === abortedDestinations && nextBindings === prevBindings) return;
    retired = cloud;
    retiredLocal = local;
    pendingDestinations = nextPending;
    abortedDestinations = nextAborted;
    bindingIndex = nextBindings;

    const newlyPending = [...nextPending].filter((id) => !prevPending.has(id));
    const releasedPending = [...prevPending].filter((id) => !nextPending.has(id));
    if (newlyPending.length) quarantineNewlyPending(newlyPending);
    if (releasedPending.length) releaseQuarantined(releasedPending);
    evictNewlyRetired(prevCloud, prevLocal);
    for (const watch of watches.values()) {
      for (const id of watch.sessions.keys()) {
        if (retired.has(id)) watch.sessions.delete(id);
      }
      republishWatchWorkspaces(watch);
    }
    sidebar.publish();
  }

  function mergeList(result) {
    if (!result?.ok || !Array.isArray(result.value?.items)) return result;
    const items = [];
    for (const row of result.value.items) {
      if (retiredLocal.has(row.sessionId)) continue;
      if (pendingDestinations.has(row.sessionId)) {
        localStagingRows.set(row.sessionId, row);
        if (localStagingHydrated.has(row.sessionId)) items.push(asStagingHidden(row));
        continue;
      }
      items.push(row);
    }
    for (const watch of watches.values()) {
      items.push(...watch.sessions.values());
      for (const id of watch.stagingHydrated) {
        const stagedRow = watch.stagedSessions.get(id);
        if (stagedRow && !retired.has(id)) items.push(asStagingHidden(stagedRow));
      }
    }
    return { ...result, value: { ...result.value, items } };
  }

  // A ready local list can precede the first live or sleeping directory.
  // Only startup selection waits, never local list reads or user navigation.
  function awaitingSession(id) {
    if (retired.has(id)) return false;
    let pending = false;
    for (const watch of watches.values()) {
      if (watch.sessions.has(id) || watch.stagedSessions.has(id)) return false;
      if (watch.initial) pending = true;
    }
    return pending;
  }

  function settleCatalog(watch) {
    if (!watch.initial) return;
    watch.initial = false;
    onCatalog();
  }

  function sessionLocation(watch, row) {
    return watch.scratchCwd && watch.scratchCwd === row.cwd && !row.scratchCwd ? { ...row, scratchCwd: row.cwd } : row;
  }

  function syncSessions(watch, rows, { preservePeers = false, peersOnly = false } = {}) {
    ids.assertLive(watch.client);
    if (peersOnly || preservePeers) {
      const scopedRows = (peersOnly ? rows.filter(isLivePeerRow) : rows.filter((row) => !isLivePeerRow(row)));
      syncScopedSessions(watch, scopedRows, peersOnly);
      return;
    }
    const received = new Map();
    const receivedStaged = new Map();
    for (const raw of rows) {
      if (retired.has(raw.sessionId)) continue;
      const located = sessionLocation(watch, raw);
      if (pendingDestinations.has(located.sessionId)) receivedStaged.set(located.sessionId, located);
      else received.set(located.sessionId, located);
    }
    for (const id of watch.sessions.keys()) {
      if (!received.has(id) && !(receivedStaged.has(id) && watch.stagingHydrated.has(id))) {
        host.sessions?.handleSessionRemoved?.(id);
      }
    }
    for (const id of watch.stagedSessions.keys()) {
      if (!receivedStaged.has(id) && !received.has(id)) {
        if (watch.stagingHydrated.delete(id)) host.sessions?.handleSessionRemoved?.(id);
      }
    }
    watch.sessions = received;
    watch.stagedSessions = receivedStaged;
    for (const row of received.values()) {
      if (watch.stagingHydrated.delete(row.sessionId)) host.sessions?.handleSessionRemoved?.(row.sessionId);
      host.sessions?.handleSessionAdded?.(row);
    }
    for (const [id, row] of receivedStaged.entries()) {
      if (watch.stagingHydrated.has(id)) host.sessions?.handleSessionAdded?.(asStagingHidden(row));
    }
    if (bindingIndex.bySession.size > 0 || watch.virtualWorkspaceIds.size > 0) syncVirtualWorkspaces(watch);
    settleCatalog(watch);
  }

  function syncScopedSessions(watch, rows, peerScope) {
    const received = new Map();
    const receivedStaged = new Map();
    for (const raw of rows) {
      if (retired.has(raw.sessionId)) continue;
      const located = sessionLocation(watch, raw);
      if (pendingDestinations.has(located.sessionId)) receivedStaged.set(located.sessionId, located);
      else received.set(located.sessionId, located);
    }
    const nextSessions = new Map();
    for (const [id, row] of watch.sessions) {
      if (isLivePeerRow(row) !== peerScope) {
        nextSessions.set(id, row);
        continue;
      }
      if (!received.has(id) && !(receivedStaged.has(id) && watch.stagingHydrated.has(id))) {
        host.sessions?.handleSessionRemoved?.(id);
      }
    }
    for (const [id, row] of watch.stagedSessions.entries()) {
      if (isLivePeerRow(row) !== peerScope) continue;
      if (!receivedStaged.has(id) && !received.has(id)) {
        watch.stagedSessions.delete(id);
        if (watch.stagingHydrated.delete(id)) host.sessions?.handleSessionRemoved?.(id);
      }
    }
    for (const row of received.values()) {
      watch.stagedSessions.delete(row.sessionId);
      if (watch.stagingHydrated.delete(row.sessionId)) host.sessions?.handleSessionRemoved?.(row.sessionId);
      nextSessions.set(row.sessionId, row);
      host.sessions?.handleSessionAdded?.(row);
    }
    for (const [id, row] of receivedStaged.entries()) {
      watch.stagedSessions.set(id, row);
      if (watch.stagingHydrated.has(id)) host.sessions?.handleSessionAdded?.(asStagingHidden(row));
    }
    watch.sessions = nextSessions;
    if (bindingIndex.bySession.size > 0 || watch.virtualWorkspaceIds.size > 0) syncVirtualWorkspaces(watch);
    settleCatalog(watch);
  }

  async function refreshTarget(client, requireFresh = false) {
    const watch = watches.get(client.targetKey);
    if (watch?.client !== client) throw new EnvClientError('target/offline', '目标环境不可用');
    const previous = watch.refresh;
    if (!requireFresh && previous && !previous.signal.aborted) return previous.promise;

    // A foreground verification belongs to the connection, not to a passive
    // subscription attempt. Replacing the latter must not cancel a create or
    // transfer. A newer verification can satisfy earlier reads, never the reverse.
    const owner = !requireFresh && watch.observation ? watch.observation.signal : watch.controller.signal;
    const controller = new AbortController();
    const signal = AbortSignal.any([controller.signal, owner]);
    const read = { changes: new Map(), controller, signal };
    watch.refresh = read;
    read.promise = loadRows(client, watch, read).finally(() => {
      if (watch.refresh === read) watch.refresh = null;
    });
    if (previous) {
      previous.successor = read;
      previous.controller.abort();
    }
    return read.promise;
  }

  function isSameLiveBinding(client, accountSubject, generationId) {
    if (!client || registry.get(client.targetKey) !== client) return false;
    if (generationId !== undefined && client.generationId !== generationId) return false;
    if (accountSubject !== undefined && client.targetRef?.connectionId !== accountSubject) return false;
    return true;
  }

  function applyClientAxes(client, patch) {
    if (typeof client.updateTargetRef === 'function') client.updateTargetRef(patch);
    else if (patch.state) client.setState(patch.state);
  }

  async function loadRows(client, watch, read) {
    const accountSubject = client.targetRef?.connectionId;
    const generationId = client.generationId;
    let result;
    try {
      result = await client.rpc.call('/api', 'session/list', { args: { _request: {} } }, read.signal);
    } catch (error) {
      if (read.successor) return read.successor.promise;
      throw error;
    }
    ids.assertLive(client);
    if (!isSameLiveBinding(client, accountSubject, generationId)) {
      throw new EnvClientError('target/offline', '目标连接已变化，请重试');
    }
    if (read.successor) return read.successor.promise;
    read.signal.throwIfAborted();
    const projected = ids.project(client, 'session/list', requireResult(result));
    const rows = new Map(projected.items.map(row => [row.sessionId, row]));
    for (const [id, row] of read.changes) {
      if (row) rows.set(id, row);
      else rows.delete(id);
    }
    syncSessions(watch, [...rows.values()]);
    const all = new Map(watch.sessions);
    for (const [id, row] of watch.stagedSessions) all.set(id, row);
    return all;
  }

  function updateWorkspace(watch, frame, { preservePeers = false, peersOnly = false } = {}) {
    const { client, workspaces, rawWorkspaces } = watch;
    if (frame.type === 'baseline' || frame.type === 'replace') {
      if (!peersOnly && frame.value.scratchCwd !== undefined) watch.scratchCwd = frame.value.scratchCwd;
      const sourceItems = (frame.value.items || []).filter((item) => (
        peersOnly ? isLivePeerRow(item) : !(preservePeers && isLivePeerRow(item))
      ));
      if (!peersOnly) {
        for (const row of [...watch.sessions.values(), ...watch.stagedSessions.values()]) {
          const classified = sessionLocation(watch, row);
          if (classified !== row) updateSession(watch, row.sessionId, classified);
        }
      }
      const rows = ids.project(client, 'workspace/list', { ...frame.value, items: sourceItems }).items;
      const keys = new Set(rows.map((row) => row.workspaceId));
      for (const key of rawWorkspaces.keys()) {
        if (keys.has(key)) continue;
        const existing = rawWorkspaces.get(key);
        if (peersOnly && !isLivePeerRow(existing)) continue;
        if (preservePeers && isLivePeerRow(existing)) continue;
        rawWorkspaces.delete(key);
        if (workspaces.delete(key)) workspaceSink?.removeView?.(key);
      }
      for (const row of rows) publishWorkspace(watch, row);
      syncVirtualWorkspaces(watch);
      watch.archived = scopedSidebarIds(watch, 'archived', frame.value.archivedSessionIds, { preservePeers, peersOnly });
      watch.pinned = scopedSidebarIds(watch, 'pinned', frame.value.pinnedSessionIds, { preservePeers, peersOnly });
    } else if (frame.type === 'upsert') {
      if (ids.isSelfPeer(frame.workspace.workspaceId, frame.workspace)) return;
      publishWorkspace(watch, ids.workspace(client, frame.workspace));
    } else if (frame.type === 'remove') {
      const key = ids.bindWorkspace(client, frame.workspaceId);
      rawWorkspaces.delete(key);
      if (workspaces.delete(key)) workspaceSink?.removeView?.(key);
      syncVirtualWorkspaces(watch);
    } else if (frame.type === 'archived' || frame.type === 'pinned') {
      watch[frame.type] = scopedSidebarIds(watch, frame.type, frame[frame.type + 'SessionIds'], { preservePeers, peersOnly });
    } else return;
    sidebar.publish();
  }

  function sidebarIds(client, values) {
    return (values ?? []).filter(id => !ids.isSelfPeer(id)).map(id => ids.bind(client, id));
  }

  function scopedSidebarIds(watch, field, values, { preservePeers = false, peersOnly = false } = {}) {
    const incoming = sidebarIds(watch.client, values);
    if (!peersOnly && !preservePeers) return incoming;
    const isPeerId = (id) => {
      const row = watch.sessions.get(id);
      if (row) return isLivePeerRow(row);
      return isPeerSessionId(registry.nativeSessionId?.(id));
    };
    const keep = (watch[field] || []).filter((id) => (peersOnly ? !isPeerId(id) : isPeerId(id)));
    return [...new Set([...keep, ...incoming])];
  }

  function onControl(client, frame) {
    if (frame.type === 'baseline') {
      const projections = {};
      for (const [id, block] of Object.entries(frame.value.projections)) {
        if (!ids.isSelfPeer(id)) projections[ids.bind(client, id)] = block;
      }
      host.sessions?.handleControlFrame?.({ type: 'baseline', value: { projections } });
    } else if (frame.sessionId && !ids.isSelfPeer(frame.sessionId)) {
      host.sessions?.handleControlFrame?.({ ...frame, sessionId: ids.bind(client, frame.sessionId) });
    }
  }

  function updateSession(watch, id, row) {
    if (row && retired.has(id)) return;
    if (row) row = sessionLocation(watch, row);
    watch.refresh?.changes.set(id, row);
    watch.peerRefresh?.changes.set(id, row);
    if (row) {
      if (pendingDestinations.has(id)) {
        watch.stagedSessions.set(id, row);
        if (watch.sessions.delete(id) && !watch.stagingHydrated.has(id)) {
          host.sessions?.handleSessionRemoved?.(id);
        }
        if (watch.stagingHydrated.has(id)) host.sessions?.handleSessionAdded?.(asStagingHidden(row));
        return;
      }
      watch.stagedSessions.delete(id);
      const wasHydrated = watch.stagingHydrated.delete(id);
      watch.sessions.set(id, row);
      if (wasHydrated) host.sessions?.handleSessionRemoved?.(id);
      host.sessions?.handleSessionAdded?.(row);
      if (bindingIndex.bySession.has(id)) syncVirtualWorkspaces(watch);
    } else {
      watch.sessions.delete(id);
      watch.stagedSessions.delete(id);
      watch.stagingHydrated.delete(id);
      sidebar.remove(watch, id);
      host.sessions?.handleSessionRemoved?.(id);
      if (watch.virtualWorkspaceIds.size > 0) syncVirtualWorkspaces(watch);
    }
  }

  function onEvent(watch, frame) {
    if (frame.type !== 'emit') return;
    const [first, value] = frame.args || [];
    if (ids.isSelfPeer(typeof first === 'string' ? first : first?.sessionId, first)) return;
    const client = watch.client;
    if (frame.event === 'api-session/added') {
      const row = ids.session(client, first);
      updateSession(watch, row.sessionId, row);
    } else if (typeof first === 'string') {
      const id = ids.bind(client, first);
      if (frame.event === 'api-session/status') host.sessions?.handleSessionStatus?.(id, value);
      if (frame.event === 'api-session/activity') host.sessions?.handleSessionActivity?.(id, value);
      if (frame.event === 'api-session/removed' || frame.event === 'api-session/deleted') {
        updateSession(watch, id, null);
      }
    }
  }

  async function listen(watch, endpoint, signal) {
    const { client } = watch;
    const stream = client.rpc.open('/api', endpoint, { args: {} }, signal);
    for await (const frame of stream) {
      if (signal.aborted) return;
      ids.assertLive(client);
      watch.retries = 0;
      if (endpoint === 'workspace/follow') updateWorkspace(watch, frame);
      else if (endpoint === 'session/control') onControl(client, frame);
      else onEvent(watch, frame);
    }
    if (!signal.aborted) throw new EnvClientError('target/offline', '云端连接已断开');
  }

  function isMainSleeping(watch) {
    const key = watch.client.targetKey;
    const t = getState().targets?.find((item) => item?.targetKey === key);
    if (t) {
      if (t.runtimeState === 'sleeping' || t.state === 'Sleeping' || t.connectionState === 'Sleeping') return true;
      if (t.runtimeState || t.state || t.connectionState) return false;
    }
    return watch.client.runtimeState === 'sleeping' || watch.client.state === 'Sleeping';
  }

  function refreshRemoteCatalog(client) {
    const refresh = host.modelDirectories?.refreshTargetCatalog;
    if (typeof refresh !== 'function') return;
    void Promise.resolve(refresh.call(host.modelDirectories, client.targetKey)).catch(() => {});
  }

  function loadOfflineDirectory(watch) {
    const { client, controller } = watch;
    if (controller.signal.aborted || !bridge?.readOffline) {
      settleCatalog(watch);
      return Promise.resolve();
    }
    if (watch.offlineAttempt && !watch.offlineAttempt.signal.aborted && watch.offlinePromise) {
      return watch.offlinePromise;
    }
    const offlineAttempt = new AbortController();
    const signal = AbortSignal.any([offlineAttempt.signal, controller.signal]);
    watch.offlineAttempt = offlineAttempt;
    const promise = Promise.resolve().then(async () => {
      try {
        await offline.directory(
          watch,
          (w, rows) => syncSessions(w, rows, { preservePeers: true }),
          (w, frame) => updateWorkspace(w, frame, { preservePeers: true }),
          signal,
        );
      } catch {
        // Keep Sleeping when the offline cache cannot be read; never bounce to Reconnecting.
      } finally {
        if (watch.offlineAttempt === offlineAttempt) {
          watch.offlineAttempt = null;
          watch.offlinePromise = null;
          settleCatalog(watch);
        }
      }
    });
    watch.offlinePromise = promise;
    return promise;
  }

  function enterSleeping(watch, { emitState = true } = {}) {
    clearTimeout(watch.timer);
    watch.timer = null;
    watch.dormant = true;
    watch.warmingRetries = 0;
    if (!watch.readyWaiter || watch.readyWaiter.signal.aborted) {
      watch.readyWaiter = new AbortController();
    }
    if (watch.observation) {
      const obs = watch.observation;
      watch.observation = null;
      obs.attempt.abort();
    }
    watch.client.rpc?.resetStreams?.();
    applyClientAxes(watch.client, { state: 'Sleeping', runtimeState: 'sleeping', linkState: 'online' });
    if (emitState) onTargetStateChange(watch.client, 'Sleeping');
    startPeerObservation(watch);
    return loadOfflineDirectory(watch);
  }

  function stopPeerObservation(watch) {
    if (!watch.peerController) return;
    watch.peerController.abort();
    watch.peerController = null;
  }

  function delayOrAbort(ms, signal) {
    if (signal.aborted) return Promise.resolve();
    return new Promise((resolve) => {
      const timer = setTimeout(done, ms);
      function done() {
        clearTimeout(timer);
        signal.removeEventListener('abort', done);
        resolve();
      }
      signal.addEventListener('abort', done, { once: true });
    });
  }

  // Peer sessions run on their origin machines, not inside the sandbox. While the
  // sandbox sleeps, pull and subscribe only live-peer rows through the space hub
  // without waking the sandbox or overwriting its offline directory cache.
  function startPeerObservation(watch) {
    stopPeerObservation(watch);
    const controller = new AbortController();
    watch.peerController = controller;
    const signal = controller.signal;
    const onParentAbort = () => controller.abort();
    if (watch.controller.signal.aborted) {
      controller.abort();
      return;
    }
    watch.controller.signal.addEventListener('abort', onParentAbort, { once: true });
    const { client } = watch;
    const accountSubject = client.targetRef?.connectionId;
    const generationId = client.generationId;

    const refreshPeers = async () => {
      const read = { changes: new Map() };
      watch.peerRefresh = read;
      try {
        const result = await client.rpc.call('/api', 'session/list', { args: { _request: {} } }, signal);
        if (signal.aborted || !isSameLiveBinding(client, accountSubject, generationId)) return;
        if (!result?.ok || !Array.isArray(result.value?.items)) return;
        const items = result.value.items.filter(isLivePeerRow);
        const projected = ids.project(client, 'session/list', { items }).items;
        const rowsById = new Map(projected.map((row) => [row.sessionId, row]));
        for (const [id, row] of read.changes) {
          if (row && isLivePeerRow(row)) rowsById.set(id, row);
          else rowsById.delete(id);
        }
        syncSessions(watch, [...rowsById.values()], { peersOnly: true });
        settleCatalog(watch);
      } catch {
        // Keep last live rows on transient space catalog read failures.
      } finally {
        if (watch.peerRefresh === read) watch.peerRefresh = null;
      }
    };

    const pollLoop = async () => {
      while (!signal.aborted && isTargetDormant(client, watch)) {
        await refreshPeers();
        if (signal.aborted || !isTargetDormant(client, watch)) return;
        await delayOrAbort(PEER_CATALOG_INTERVAL_MS, signal);
      }
    };

    const streamLoop = async (endpoint) => {
      while (!signal.aborted && isTargetDormant(client, watch)) {
        try {
          for await (const frame of client.rpc.open('/api', endpoint, { args: {} }, signal)) {
            if (signal.aborted) return;
            ids.assertLive(client);
            if (endpoint === 'workspace/follow') updateWorkspace(watch, frame, { peersOnly: true });
            else onEvent(watch, frame);
          }
        } catch {
          // Space streams can close when sandbox sleeps; reconnect independently.
        }
        if (signal.aborted || !isTargetDormant(client, watch)) return;
        await delayOrAbort(PEER_STREAM_RETRY_MS, signal);
      }
    };

    void Promise.all([pollLoop(), streamLoop('workspace/follow'), streamLoop('$events')]).finally(() => {
      watch.controller.signal.removeEventListener('abort', onParentAbort);
      if (watch.peerController === controller) watch.peerController = null;
    });
  }

  function enterWarming(watch, { emitState = true } = {}) {
    clearTimeout(watch.timer);
    watch.timer = null;
    watch.dormant = true;
    if (!watch.readyWaiter || watch.readyWaiter.signal.aborted) {
      watch.readyWaiter = new AbortController();
    }
    if (watch.observation) {
      const obs = watch.observation;
      watch.observation = null;
      obs.attempt.abort();
    }
    applyClientAxes(watch.client, { state: 'Warming', runtimeState: 'warming', linkState: 'online' });
    if (emitState) onTargetStateChange(watch.client, 'Warming');
    settleCatalog(watch);
    watch.warmingRetries = (watch.warmingRetries ?? 0) + 1;
    watch.timer = setTimeout(() => {
      watch.timer = null;
      void observe(watch);
    }, Math.min(10000, 1500 + (watch.warmingRetries - 1) * 1000));
  }

  function enterCatalogUnavailable(watch, { emitState = true } = {}) {
    clearTimeout(watch.timer);
    watch.timer = null;
    watch.dormant = true;
    watch.warmingRetries = 0;
    if (!watch.readyWaiter || watch.readyWaiter.signal.aborted) {
      watch.readyWaiter = new AbortController();
    }
    if (watch.observation) {
      const obs = watch.observation;
      watch.observation = null;
      obs.attempt.abort();
    }
    applyClientAxes(watch.client, { state: 'Probing', runtimeState: 'unknown', linkState: 'online' });
    if (emitState) onTargetStateChange(watch.client, 'Probing');
    settleCatalog(watch);
    watch.timer = setTimeout(() => {
      watch.timer = null;
      void observe(watch);
    }, 30_000);
  }

  function suspend(key, { emitState = true } = {}) {
    const watch = watches.get(key);
    if (!watch) return;
    void enterSleeping(watch, { emitState });
  }

  // A successful explicit wake takes ownership from a passive probe or
  // offline read immediately. Only one set of live streams owns a target.
  async function observe(watch, confirmed) {
    const { client, controller } = watch;
    const accountSubject = client.targetRef?.connectionId;
    const generationId = client.generationId;
    if (controller.signal.aborted) return;
    let wasDormant = isTargetDormant(client, watch);
    if (confirmed) {
      watch.offlineAttempt?.abort();
      offline.ready(watch, confirmed);
      if (watch.observation?.live) {
        if (wasDormant) refreshRemoteCatalog(client);
        return;
      }
      watch.observation?.attempt.abort();
    } else if (watch.observation) return;
    if (!host.sessions || !bridge?.ensureReady) return;
    clearTimeout(watch.timer);
    watch.timer = null;
    const attempt = new AbortController();
    const signal = AbortSignal.any([attempt.signal, controller.signal]);
    const observation = { attempt, signal, live: false };
    watch.observation = observation;
    try {
      if (!confirmed) {
        const result = await bridge.ensureReady({
          connectionId: client.targetRef.connectionId, spaceId: client.targetRef.spaceId,
          generationId: client.generationId, wake: false,
        });
        if (signal.aborted || !isSameLiveBinding(client, accountSubject, generationId)) return;
        ids.assertLive(client);
        const lifecycle = !result?.ok ? classifyLifecycleError(result) : null;
        if (lifecycle?.kind === 'sleeping') {
          await enterSleeping(watch, { emitState: true });
          return;
        }
        if (lifecycle?.kind === 'warming') {
          enterWarming(watch, { emitState: true });
          return;
        }
        if (!result?.ok && reasonCodeOf(result) === 'MODEL_CATALOG_EMPTY') {
          enterCatalogUnavailable(watch, { emitState: true });
          return;
        }
        if (!result?.ok) throw new EnvClientError(reasonCodeOf(result) || 'target/offline', '目标环境暂时不可用');
        wasDormant = wasDormant || isTargetDormant(client, watch);
        watch.offlineAttempt?.abort();
        offline.ready(watch, result.probe?.capabilities || {});
      }
      if (!isSameLiveBinding(client, accountSubject, generationId)) return;
      observation.live = true;
      watch.dormant = false;
      stopPeerObservation(watch);
      watch.warmingRetries = 0;
      watch.retries = 0;
      applyClientAxes(client, { state: 'Connected', runtimeState: 'active', linkState: 'online' });
      onTargetStateChange(client, 'Connected');
      if (wasDormant) refreshRemoteCatalog(client);
      // Foreground refreshTarget(client, true) can supersede the initial passive
      // list read. Isolate its rejection so it never aborts the 3 baseline streams.
      const initialList = refreshTarget(client).catch(() => {
        settleCatalog(watch);
      });
      await Promise.all([initialList, ...baselineEndpoints.map((ep) => listen(watch, ep, signal))]);
    } catch (error) {
      if (signal.aborted || !isSameLiveBinding(client, accountSubject, generationId)) return;
      const lifecycle = classifyLifecycleError(error);
      if (lifecycle?.kind === 'sleeping') {
        await enterSleeping(watch, { emitState: true });
        return;
      }
      if (lifecycle?.kind === 'warming') {
        enterWarming(watch, { emitState: true });
        return;
      }
      applyClientAxes(client, { state: 'Reconnecting', linkState: 'reconnecting' });
      onTargetStateChange(client, 'Reconnecting');
      watch.timer = setTimeout(() => {
        watch.timer = null;
        void observe(watch);
      }, Math.min(30000, 1000 * 2 ** watch.retries++));
    } finally {
      attempt.abort();
      if (watch.observation === observation) {
        watch.observation = null;
        settleCatalog(watch);
      }
    }
  }

  async function fetchModelCatalogForClient(client, signal, opts) {
    ids.assertLive(client);
    const watch = watches.get(client.targetKey);
    const interactive = opts?.interactive === true || opts?.intent === 'interactive' || opts?.wake === true;
    const passive = !interactive;
    const dormant = isTargetDormant(client, watch);
    if (passive && (dormant || Boolean(watch?.observation && !watch.observation.live))) {
      throw new EnvClientError('RUNTIME_NOT_RUNNING', '云端已暂停，请先启动云端或切回本机');
    }
    let woke = false;
    if (!passive && dormant) {
      await awaitWithSignal(ensure(client, true), signal);
      ids.assertLive(client);
      woke = true;
    }
    let result;
    try {
      result = await client.rpc.call('/api', 'models/catalog', { args: {} }, signal);
    } catch (error) {
      const life = classifyLifecycleError(error);
      if (!signal?.aborted && !passive && !woke && life && (life.kind === 'sleeping' || life.code === 'RUNTIME_STARTING')) {
        if (watch) watch.dormant = true;
        await awaitWithSignal(ensure(client, true), signal);
        ids.assertLive(client);
        result = await client.rpc.call('/api', 'models/catalog', { args: {} }, signal);
        woke = true;
      } else {
        throw error;
      }
    }
    ids.assertLive(client);
    const life = !result?.ok ? classifyLifecycleError(result) : null;
    if (!signal?.aborted && !passive && !woke && life && (life.kind === 'sleeping' || life.code === 'RUNTIME_STARTING')) {
      if (watch) watch.dormant = true;
      await awaitWithSignal(ensure(client, true), signal);
      ids.assertLive(client);
      result = await client.rpc.call('/api', 'models/catalog', { args: {} }, signal);
      ids.assertLive(client);
    }
    if (!result?.ok) {
      throw new EnvClientError(result?.error?.code || 'MODEL_CATALOG_FAILED', result?.error?.message || 'Could not load target models');
    }
    return result.value;
  }

  function attach(client) {
    const existing = watches.get(client.targetKey);
    if (existing && existing.client === client) {
      if (!existing.observation) void observe(existing);
      return;
    }
    const preservedSessions = existing ? existing.sessions : new Map();
    const preservedStagedSessions = existing ? existing.stagedSessions : new Map();
    const preservedStagingHydrated = existing ? existing.stagingHydrated : new Set();
    const preservedWorkspaces = existing ? existing.workspaces : new Map();
    const preservedRawWorkspaces = existing ? existing.rawWorkspaces : new Map();
    const preservedVirtualWorkspaceIds = existing ? existing.virtualWorkspaceIds : new Set();
    const preservedArchived = existing ? existing.archived : [];
    const preservedPinned = existing ? existing.pinned : [];
    cleanupWatch(client.targetKey, { closeTabs: false, clearViews: false });
    const watch = {
      client, sessions: preservedSessions, stagedSessions: preservedStagedSessions,
      stagingHydrated: preservedStagingHydrated, workspaces: preservedWorkspaces,
      rawWorkspaces: preservedRawWorkspaces, virtualWorkspaceIds: preservedVirtualWorkspaceIds,
      controller: new AbortController(),
      archived: preservedArchived, pinned: preservedPinned, retries: 0, warmingRetries: 0, dormant: false,
      observation: null, offlineAttempt: null, offlinePromise: null, readyWaiter: null,
      initial: existing ? existing.initial : Boolean(host.sessions && bridge?.ensureReady),
    };
    watches.set(client.targetKey, watch);
    client.setModelCatalogHandler?.((signal, opts) => fetchModelCatalogForClient(client, signal, opts));
    void observe(watch);
  }

  function cleanupWatch(key, { closeTabs, clearViews }) {
    const watch = watches.get(key);
    if (!watch) return;
    watches.delete(key);
    stopPeerObservation(watch);
    inflightWakes.delete(key);
    watch.offlineAttempt?.abort();
    watch.offlineAttempt = null;
    watch.offlinePromise = null;
    watch.readyWaiter?.abort();
    watch.readyWaiter = null;
    watch.client.setModelCatalogHandler?.(null);
    watch.controller.abort();
    offline.disconnect(watch);
    clearTimeout(watch.timer);
    watch.timer = null;
    if (!closeTabs && !clearViews) {
      // Transient reconnect, sleep, or same-target transport replacement:
      // preserve open tabs, session bindings, workspaces, and proof evidence.
      return;
    }
    host.modelDirectories?.disconnectTarget?.(key);
    onTargetStateChange(watch.client, null);
    if (closeTabs) host.uiWorkspace?.clearMatchingSessions?.((id) => registry.resolveSessionTarget(id) === key || watch.sessions.has(id) || watch.stagedSessions.has(id));
    for (const id of watch.sessions.keys()) host.sessions?.handleSessionRemoved?.(id);
    for (const id of watch.stagingHydrated) host.sessions?.handleSessionRemoved?.(id);
    for (const id of watch.workspaces.keys()) workspaceSink?.removeView?.(id);
    ids.forget(key);
    sidebar.publish();
  }

  function detach(key, closeTabs = true) {
    cleanupWatch(key, { closeTabs, clearViews: closeTabs });
  }

  async function ensure(client, wake = true) {
    const accountSubject = client.targetRef?.connectionId;
    const generationId = client.generationId;
    ids.assertLive(client);
    if (!bridge?.ensureReady) return client;
    if (wake) {
      const existing = inflightWakes.get(client.targetKey);
      if (existing && existing.client === client && existing.generationId === generationId) {
        return existing.promise;
      }
    }
    const run = (async () => {
      const watch = watches.get(client.targetKey);
      const prevState = client.state;
      const prevRuntimeState = client.runtimeState;
      const didSetWarming = Boolean(wake && watch && isTargetDormant(client, watch));
      if (didSetWarming) {
        applyClientAxes(client, { state: 'Warming', runtimeState: 'warming', linkState: 'online' });
        onTargetStateChange(client, 'Warming');
      }
      const restoreOptimisticWarming = () => {
        if (!didSetWarming || !isSameLiveBinding(client, accountSubject, generationId)) return;
        const fallbackState = prevState && prevState !== 'Warming' ? prevState : 'Sleeping';
        const fallbackRuntime = prevRuntimeState && prevRuntimeState !== 'warming' ? prevRuntimeState : 'sleeping';
        if (watches.get(client.targetKey)) watches.get(client.targetKey).dormant = true;
        applyClientAxes(client, { state: fallbackState, runtimeState: fallbackRuntime, linkState: 'online' });
        onTargetStateChange(client, fallbackState);
      };
      let res;
      try {
        res = await bridge.ensureReady({
          connectionId: client.targetRef.connectionId, spaceId: client.targetRef.spaceId, generationId: client.generationId, wake,
        });
      } catch (err) {
        restoreOptimisticWarming();
        throw err;
      }
      ids.assertLive(client);
      if (!isSameLiveBinding(client, accountSubject, generationId)) {
        throw new EnvClientError('target/offline', '目标连接已变化，请重试');
      }
      if (!res?.ok) {
        const code = reasonCodeOf(res);
        if (SLEEPING_REASONS.has(code)) {
          if (watches.get(client.targetKey)) watches.get(client.targetKey).dormant = true;
          applyClientAxes(client, { state: 'Sleeping', runtimeState: 'sleeping', linkState: 'online' });
          onTargetStateChange(client, 'Sleeping');
        } else if (WARMING_REASONS.has(code)) {
          if (watches.get(client.targetKey)) watches.get(client.targetKey).dormant = true;
          applyClientAxes(client, { state: 'Warming', runtimeState: 'warming', linkState: 'online' });
          onTargetStateChange(client, 'Warming');
        } else if (code === 'MODEL_CATALOG_EMPTY') {
          if (watches.get(client.targetKey)) watches.get(client.targetKey).dormant = true;
          applyClientAxes(client, { state: 'Probing', runtimeState: 'unknown', linkState: 'online' });
          onTargetStateChange(client, 'Probing');
        } else {
          restoreOptimisticWarming();
        }
        throw new EnvClientError(code || 'target/offline', res?.message || '目标环境未就绪');
      }
      const liveWatch = watches.get(client.targetKey);
      if (liveWatch) void observe(liveWatch, res.probe?.capabilities || {});
      else if (res.probe?.capabilities) client.updateCapabilities(res.probe.capabilities);
      return client;
    })();
    if (wake) {
      const entry = { client, generationId, promise: run };
      inflightWakes.set(client.targetKey, entry);
      run.finally(() => {
        if (inflightWakes.get(client.targetKey) === entry) inflightWakes.delete(client.targetKey);
      }).catch(() => {});
    }
    return run;
  }

  async function prepareBotDestination(prompt) {
    const { entityId, clientSessionKey: id, nativeSessionId, targetKey } = prompt;
    const local = localTarget();
    const client = local?.targetKey === targetKey ? null : registry.requireClient(targetKey);
    if (client) await ensure(client, false);
    const owner = host.get?.('whalePlacementUi');
    const published = await owner?.publishDestination?.(entityId, id, client?.targetRef ?? local);
    if (client) ids.assertLive(client);
    const matched = client
      ? registry.resolveSessionTarget(id) === targetKey && registry.nativeSessionId(id) === nativeSessionId && registry.isBotSession(id)
      : !registry.resolveSessionTarget(id) && id === nativeSessionId;
    if (!published || !matched) throw new EnvClientError('SESSION_TARGET_MISMATCH', '未能确认队友与目标会话的归属');
  }

  // A sandbox can publish its imported log before its Workspace registry
  // adopts the session. Use the verified destination directory only on that
  // same cloud connection, never the source directory or a local RPC.
  async function adoptCloudWorkspace(client, row, verifiedKey) {
    const watch = watches.get(client.targetKey);
    const path = row.cwd;
    if (!watch || watch.client !== client || row.target.kind === 'peer-device' ||
        !path || clientKey(client.targetKey, 'cwd:' + path) !== verifiedKey) {
      throw new EnvClientError('SESSION_TARGET_MISMATCH', '目标会话与云端项目目录不一致');
    }
    const member = w => w.sessionIds.includes(row.sessionId) &&
      (!row.workspaceId || w.workspaceId === row.workspaceId);
    if ([...watch.rawWorkspaces.values()].some(member)) return;

    // Activation can precede the workspace/follow increment. Resolve the
    // native membership before opening the tab, even on a cold connection.
    const signal = AbortSignal.any([watch.controller.signal, AbortSignal.timeout(CATALOG_TIMEOUT_MS)]);
    const items = await workspaceSnapshot(client, signal);
    ids.assertLive(client);
    signal.throwIfAborted();
    if ([...watch.rawWorkspaces.values()].some(member)) return;
    const contains = w => Array.isArray(w.sessionIds) && w.sessionIds.includes(row.target.nativeSessionId);
    let workspace = items.find(contains);
    if (!workspace && !row.workspaceId) {
      // Older sandboxes leave a verified import unassigned. The Host
      // canonicalizes its path and adopts existing sessions on registration.
      const result = await client.rpc.call('/api', 'workspace/create', { args: { request: { path } } }, signal);
      ids.assertLive(client);
      signal.throwIfAborted();
      ({ workspace } = requireResult(result));
    }
    if (!workspace?.workspaceId || !workspace.path || !contains(workspace) ||
        (row.workspaceId && row.workspaceId !== ids.bindWorkspace(client, workspace.workspaceId))) {
      throw new EnvClientError('WORKSPACE_SESSION_MISSING', '云端项目尚未收录目标会话');
    }
    updateWorkspace(watch, { type: 'upsert', workspace });
  }

  async function prepareDestination(prompt) {
    if (prompt.entityKind === 'bot') return prepareBotDestination(prompt);
    if (localTarget()?.targetKey === prompt.targetKey) {
      const id = prompt.clientSessionKey;
      if (prompt.nativeSessionId !== id || registry.resolveSessionTarget(id)) {
        throw new EnvClientError('SESSION_TARGET_MISMATCH', '目标会话与本机标识不一致');
      }
      if (pendingDestinations.has(id)) localStagingHydrated.add(id);
      await host.sessions.refresh();
      const row = host.sessions.list.getSnapshot().byId[id];
      if (row?.id !== id || row?.backend === 'cloud') {
        throw new EnvClientError('SESSION_TARGET_MISMATCH', '本机尚未发布目标会话');
      }
      return row;
    }
    const client = registry.get(prompt.targetKey);
    if (!client) throw new EnvClientError('target/offline', '无法连接到目标环境');
    await ensure(client, false);
    const rows = await refreshTarget(client, true);
    const watch = watches.get(client.targetKey);
    const row = rows.get(prompt.clientSessionKey) ?? watch?.stagedSessions?.get(prompt.clientSessionKey);
    if (!row || row.target.nativeSessionId !== prompt.nativeSessionId) {
      throw new EnvClientError('SESSION_TARGET_MISMATCH', '目标环境中没有对应会话');
    }
    if (prompt.verifiedCloudCwdKey) await adoptCloudWorkspace(client, row, prompt.verifiedCloudCwdKey);
    // Register quarantined staging sessions under the hidden `dsh-cloud-v2:staging`
    // presentation so `sessions.retain()` and `modelDirectories` hydrate cleanly
    // while keeping the sidebar 100% free of duplicate rows until COMPLETED.
    if (watch && pendingDestinations.has(row.sessionId)) {
      watch.stagedSessions.set(row.sessionId, row);
      watch.stagingHydrated.add(row.sessionId);
      host.sessions?.handleSessionAdded?.(asStagingHidden(row));
    }
    return row;
  }

  function observeCreation(client, result) {
    const row = result.value?.session ?? result.value?.summary;
    if (!row) return;
    const watch = watches.get(client.targetKey);
    if (watch) updateSession(watch, row.sessionId, row);
  }

  // The desktop's ensureBlank also hydrates its local read baseline. Remote
  // runtimes expose session/create with a caller-supplied native id. Reserve
  // its opaque address before dispatch so every request uses ordinary routing,
  // including parallel local creates and follow-up reads.
  async function createBlank(target) {
    if (target.kind === 'local') {
      const { sessionId } = await host.sessions.ensureBlank({ operationId: wireId(), noDirectory: true });
      if (registry.resolveSessionTarget(sessionId)) {
        throw new EnvClientError('SESSION_TARGET_MISMATCH', '新会话没有绑定到本机');
      }
      return sessionId;
    }
    const client = registry.requireClient(target.targetKey);
    await ensure(client, true);
    const sessionId = ids.bind(client, wireId());
    pendingCreates.set(sessionId, { client, ensured: true });
    try {
      const created = await host.sessions.create({ sessionId });
      ids.assertLive(client);
      if (created !== sessionId || registry.resolveSessionTarget(created) !== client.targetKey) {
        throw new EnvClientError('SESSION_TARGET_MISMATCH', '新会话没有绑定到所选环境');
      }
      // Some hosts return only {sessionId}. The generic placeholder has no
      // target or cwd, so opening it can leave the composer locked. Require a
      // current catalog row when neither the reply nor a live event supplied it.
      const watch = watches.get(client.targetKey);
      if (watch && !watch.sessions.has(created)) {
        const row = (await refreshTarget(client, true)).get(created);
        ids.assertLive(client);
        if (row?.target?.nativeSessionId !== registry.nativeSessionId(sessionId)) {
          throw new EnvClientError('SESSION_TARGET_MISMATCH', '云端尚未发布新会话');
        }
      }
      return created;
    } catch (error) {
      // A catalog event can precede a lost response. Keep a confirmed binding.
      if (registry.get(client.targetKey) === client && !watches.get(client.targetKey)?.sessions.has(sessionId)) {
        registry.unbindSession(sessionId);
      }
      throw error;
    } finally {
      pendingCreates.delete(sessionId);
    }
  }

  function isPeerRequest(payload) {
    const addr = requestAddress(payload);
    const candidates = [addr.sessionId, addr.clientSessionKey, addr.parentSessionId, addr.workspaceId, ...(addr.extraSessionIds || [])];
    for (const id of candidates) {
      if (typeof id !== 'string' || !id) continue;
      if (isPeerSessionId(id)) return true;
      if (isPeerSessionId(registry.nativeSessionId(id)) || isPeerSessionId(ids.nativeWorkspaceId(id))) return true;
      const ownerKey = registry.resolveSessionTarget(id);
      const row = ownerKey ? watches.get(ownerKey)?.sessions.get(id) : null;
      if (row && isLivePeerRow(row)) return true;
    }
    return false;
  }

  async function ensurePeerSessionRegistered(id) {
    if (typeof id !== 'string' || !id) return null;
    const hubKey = primarySpaceTargetKey(registry, getState());
    const client = hubKey ? registry.get(hubKey) : null;
    if (!client) return null;
    const watch = watches.get(client.targetKey);
    if (!watch || watch.client !== client) return null;
    const native = isPeerSessionId(id) ? id : (registry.nativeSessionId(id) || '');
    const isNativePeer = isPeerSessionId(native);
    if (!isNativePeer && !/^[a-f0-9]{64}$/.test(id)) return null;
    for (const row of watch.sessions.values()) {
      if (isLivePeerRow(row) && (isNativePeer ? row.target?.nativeSessionId === native : row.sessionId === id)) {
        host.sessions?.handleSessionAdded?.(row);
        return row.sessionId;
      }
    }
    const requestAbort = new AbortController();
    const timer = setTimeout(() => requestAbort.abort(), CATALOG_TIMEOUT_MS);
    const onWatchAbort = () => requestAbort.abort();
    if (watch.controller.signal.aborted) requestAbort.abort();
    else watch.controller.signal.addEventListener('abort', onWatchAbort, { once: true });
    let result;
    try {
      result = await client.rpc.call('/api', 'session/list', { args: { _request: {} } }, requestAbort.signal);
    } catch {
      return null;
    } finally {
      clearTimeout(timer);
      watch.controller.signal.removeEventListener('abort', onWatchAbort);
    }
    ids.assertLive(client);
    if (!result?.ok || !Array.isArray(result.value?.items)) return null;
    const projected = ids.project(client, 'session/list', { items: result.value.items }).items;
    const match = projected.find((row) => isLivePeerRow(row) && (isNativePeer ? row.target?.nativeSessionId === native : row.sessionId === id));
    if (!match) return null;
    updateSession(watch, match.sessionId, match);
    return match.sessionId;
  }

  function requestFor(client, payload, creating = false, endpoint = '') {
    const wire = ids.toNative(client, payload, creating);
    // Only a session learned from this account's teammate API may request
    // owner-scoped access. Ordinary session lists and strict upload payloads remain unchanged.
    const id = requestAddress(payload).sessionId;
    if (id && !creating && endpoint !== 'fileUploads/upload' && registry.isBotSession?.(id)) {
      const request = wire.args?.request ?? wire.args?._request ?? wire.args ?? wire;
      request.includeManagedOwners = true;
    }
    return wire;
  }

  // A single connection can aggregate workspaces from different hosts.
  // Re-probe on reconnect, never downgrade other workspaces or local calls.
  const legacyWorkspaces = new WeakMap();
  function rememberLegacy(client, workspaceId) {
    const known = legacyWorkspaces.get(client) ?? new Set();
    known.add(workspaceId);
    legacyWorkspaces.set(client, known);
    return unavailableBlank();
  }

  function unavailableBlank() {
    return { ok: false, error: {
      code: 'gateway/method-unavailable', message: 'session/ensureBlank is unavailable',
      details: { endpoint: 'session/ensureBlank' },
    } };
  }

  async function call(next, channel, endpoint, payload, signal) {
    const reserved = endpoint === 'session/create' && requestAddress(payload).sessionId;
    const creation = reserved && pendingCreates.get(reserved);
    if (creation) ids.assertLive(creation.client);
    const key = ids.resolveTargetKey(endpoint, payload);
    const watch = watches.get(key);
    const receipt = endpoint.startsWith('workspace/') || endpoint === 'session/delete' ? sidebar.capture(watch) : null;
    if (key === 'local') {
      const response = await next.call(channel, endpoint, payload, signal);
      if (endpoint === 'session/list') return mergeList(response);
      return receipt ? receipt(response) : response;
    }
    const client = registry.requireClient(key);
    const peerCall = isPeerRequest(payload);
    const blankWorkspace = endpoint === 'session/ensureBlank' && requestAddress(payload).workspaceId;
    if (blankWorkspace && legacyWorkspaces.get(client)?.has(blankWorkspace)) {
      signal?.throwIfAborted();
      return unavailableBlank();
    }
    const shouldWake = INTERACTIVE_WAKE.has(endpoint) || isInteractiveCatalogCall(endpoint, payload);
    let woke = false;
    if (!peerCall && ((CREATION.has(endpoint) && !creation?.ensured) || (shouldWake && isTargetDormant(client, watch)))) {
      await awaitWithSignal(ensure(client, true), signal);
      woke = true;
    }
    if (!peerCall && !shouldWake && watch?.offline) return offline.call(watch, endpoint, requestAddress(payload).sessionId);
    if (!shouldWake && endpoint === 'models/catalog' && (isTargetDormant(client, watch) || Boolean(watch?.observation && !watch.observation.live))) {
      return { ok: false, error: { code: 'RUNTIME_NOT_RUNNING', message: '云端已暂停，请先启动云端或切回本机', details: {} } };
    }
    const request = requestFor(client, payload, CREATION.has(endpoint), endpoint);
    // The runtime probe describes the sandbox, not a delegated peer.
    if (blankWorkspace && client.capabilities?.ensureBlank === false &&
        client.targetRef.kind !== 'peer-device' && !requestAddress(request).workspaceId?.startsWith('peer~')) {
      signal?.throwIfAborted();
      return unavailableBlank();
    }
    let result;
    try {
      result = await client.rpc.call(channel, endpoint, request, signal);
    } catch (error) {
      if (blankWorkspace && error?.code === 'ENV_RPC_METHOD_NOT_FOUND') {
        ids.assertLive(client);
        return rememberLegacy(client, blankWorkspace);
      }
      const life = classifyLifecycleError(error);
      if (!peerCall && !signal?.aborted && shouldWake && !woke && life && (life.kind === 'sleeping' || life.code === 'RUNTIME_STARTING')) {
        if (watch) watch.dormant = true;
        await awaitWithSignal(ensure(client, true), signal);
        ids.assertLive(client);
        result = await client.rpc.call(channel, endpoint, request, signal);
        woke = true;
      } else {
        throw error;
      }
    }
    ids.assertLive(client);
    const life = !result?.ok ? classifyLifecycleError(result) : null;
    if (!peerCall && !signal?.aborted && shouldWake && !woke && life && (life.kind === 'sleeping' || life.code === 'RUNTIME_STARTING')) {
      if (watch) watch.dormant = true;
      await awaitWithSignal(ensure(client, true), signal);
      ids.assertLive(client);
      result = await client.rpc.call(channel, endpoint, request, signal);
      ids.assertLive(client);
    }
    // The subprocess runner reports unknown methods in a successful HTTP envelope.
    if (blankWorkspace && result?.ok === false && result.error?.code === 'gateway/not-found' &&
        result.error.message === 'Unsupported RPC method: session/ensureBlank') {
      return rememberLegacy(client, blankWorkspace);
    }
    if (!result?.ok) return result;
    if (creation && result.value?.sessionId !== registry.nativeSessionId(reserved)) {
      throw new EnvClientError('SESSION_TARGET_MISMATCH', '云端返回的新会话与请求不一致');
    }
    const mapped = { ...result, value: ids.project(client, endpoint, result.value) };
    if (CREATION.has(endpoint)) observeCreation(client, mapped);
    if (watch && endpoint === 'session/delete') {
      for (const id of mapped.value?.deletedSessionIds ?? []) updateSession(watch, id, null);
    }
    return receipt ? receipt(mapped) : mapped;
  }

  async function* projectStream(client, endpoint, stream, sessionId) {
    for await (const value of stream) {
      ids.assertLive(client);
      yield ids.project(client, endpoint, value, sessionId);
    }
  }

  async function* observeLocalRead(stream, id) {
    let receipt;
    try {
      for await (const frame of stream) {
        const targetKey = localTarget()?.targetKey;
        if (frame.header && targetKey && id) {
          if (frame.header.id !== id || registry.resolveSessionTarget(id)) {
            throw new EnvClientError('SESSION_TARGET_MISMATCH', '本机会话身份校验失败');
          }
          receipt = { targetKey, clientSessionKey: id, nativeSessionId: frame.header.id };
          localReads.set(id, receipt);
        }
        yield frame;
      }
    } finally {
      if (receipt && localReads.get(id) === receipt) localReads.delete(id);
    }
  }

  async function* wakeAndOpen(client, endpoint, request, signal, uplink) {
    await awaitWithSignal(ensure(client, true), signal);
    ids.assertLive(client);
    yield* client.rpc.open('/api', endpoint, request, signal, uplink);
  }

  function open(next, endpoint, payload, signal, uplink) {
    const key = ids.resolveTargetKey(endpoint, payload);
    if (key === 'local') {
      const stream = next(endpoint, payload, signal, uplink);
      if (endpoint === 'session/readOpen' || endpoint === 'session/follow') {
        return observeLocalRead(stream, requestAddress(payload).sessionId);
      }
      return stream;
    }
    const client = registry.requireClient(key);
    const request = requestFor(client, payload, false, endpoint);
    const watch = watches.get(key);
    const interactive = isInteractiveOpen(payload);
    let stream;
    if (isPeerRequest(payload)) {
      stream = client.rpc.open('/api', endpoint, request, signal, uplink);
    } else if (READ_STREAMS.has(endpoint) && !interactive && (watch?.offline || (watch && isTargetDormant(client, watch)))) {
      stream = offline.follow(watch, endpoint, request, signal, uplink);
    } else if (READ_STREAMS.has(endpoint) && !interactive && isTargetDormant(client, watch)) {
      throw new EnvClientError('RUNTIME_NOT_RUNNING', '云端已暂停');
    } else if (!PASSIVE_STREAMS.has(endpoint) && !READ_STREAMS.has(endpoint) && isTargetDormant(client, watch)) {
      stream = wakeAndOpen(client, endpoint, request, signal, uplink);
    } else if (READ_STREAMS.has(endpoint) && interactive && isTargetDormant(client, watch)) {
      stream = wakeAndOpen(client, endpoint, request, signal, uplink);
    } else if (watch?.offline) {
      stream = offline.follow(watch, endpoint, request, signal, uplink);
    } else {
      stream = client.rpc.open('/api', endpoint, request, signal, uplink);
    }
    return projectStream(client, endpoint, stream, requestAddress(payload).sessionId);
  }

  async function uploadFetch(input, init) {
    const rawUrl = typeof input === 'string'
      ? input
      : (input instanceof URL ? input.href : (typeof input?.url === 'string' ? input.url : String(input ?? '')));
    const query = new URL(rawUrl, 'https://upload.invalid');
    const sid = query.searchParams.get('sessionId');
    const key = ids.resolveTargetKey('upload', { sessionId: sid });
    if (key === 'local') {
      if (typeof previousUpload?.fetch === 'function') return previousUpload.fetch(input, init);
      return globalThis.fetch(input, init);
    }
    const client = registry.requireClient(key);
    const accountSubject = client.targetRef?.connectionId;
    const generationId = client.generationId;
    const native = ids.nativeId(client, sid);
    const watch = watches.get(key);
    if (isTargetDormant(client, watch)) {
      await awaitWithSignal(ensure(client, true), init?.signal);
    }
    ids.assertLive(client);
    if (!isSameLiveBinding(client, accountSubject, generationId)) {
      throw new EnvClientError('target/offline', '目标连接已变化，请重试');
    }
    query.searchParams.set('sessionId', native);
    return client.fileUpload.fetch(`${query.pathname}${query.search}`, init);
  }

  function install() {
    if (installed) return;
    installed = true;
    // The local follow can open before this plugin. Merge when each frame
    // reaches the model so it cannot overwrite a newer remote directory.
    removeProjection = host.workspaces?.addFollowProjection?.(sidebar.merge);
    previous = globalThis.__DSH_TRANSPORT__;
    previousUpload = globalThis.__DSH_CLOUD_V2_FILE_UPLOAD__;
    previousRegistry = globalThis.__DSH_ENV_REGISTRY__;
    globalThis.__DSH_ENV_REGISTRY__ = registry;
    // Preserve the native RPC, socket, base URL, worker upload and ownsHost.
    // The dynamic Harness transport offers its physical carrier as next.
    transport = {
      ...previous,
      routes: { call, open },
      getSessionReadMode(sessionId) {
        if (isPeerSessionId(sessionId)) return 'legacyFollow';
        const key = registry.resolveSessionTarget(sessionId);
        if (key && watches.get(key)?.offline) return 'legacyFollow';
        if (key) return sessionReadMode(registry.requireClient(key), registry.nativeSessionId(sessionId) ?? sessionId);
        return previous?.getSessionReadMode?.(sessionId) ?? 'readOpen';
      },
    };
    globalThis.__DSH_TRANSPORT__ = transport;
    upload = { fetch: uploadFetch };
    globalThis.__DSH_CLOUD_V2_FILE_UPLOAD__ = upload;
  }

  function uninstall() {
    for (const key of [...watches.keys()]) {
      cleanupWatch(key, { closeTabs: false, clearViews: true });
      registry.unregister(key);
    }
    if (!installed) return;
    installed = false;
    removeProjection?.();
    removeProjection = undefined;
    localReads.clear();
    const restore = (key, own, prior) => {
      if (globalThis[key] !== own) return;
      if (prior === undefined) delete globalThis[key];
      else globalThis[key] = prior;
    };
    restore('__DSH_TRANSPORT__', transport, previous);
    restore('__DSH_CLOUD_V2_FILE_UPLOAD__', upload, previousUpload);
    restore('__DSH_ENV_REGISTRY__', registry, previousRegistry);
  }

  return {
    refreshOffline({ force = false } = {}) {
      for (const watch of watches.values()) {
        if (!watch.offline) continue;
        if (!force && isMainSleeping(watch)) continue;
        void observe(watch);
      }
    },
    wakeReconnecting() {
      for (const watch of watches.values()) {
        if (!watch.timer) continue;
        clearTimeout(watch.timer);
        watch.timer = null;
        watch.retries = 0;
        void observe(watch);
      }
    },
    install, uninstall, attach, detach, suspend, call, open, uploadFetch, reconcileRetired,
    proof, prepareDestination, ensure, refreshTarget, createBlank, awaitingSession, ensurePeerSessionRegistered,
  };
}
