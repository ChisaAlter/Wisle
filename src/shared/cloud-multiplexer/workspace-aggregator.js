'use strict';

/**
 * Aggregated `workspace/follow` dual-stream handler.
 * Emits the single opening `baseline` immediately when local responds (never blocked by cloud),
 * merges delayed/reconnected cloud baselines via `replace`, and marks cloud items with
 * `backend: 'cloud'` and `cloudState` during reconnects.
 */

const { createSelfEchoTracker, isPlainRecord } = require('./id-routing.js');
const { rewriteValueToVirtual } = require('./wire-rewriter.js');
const {
  createVisibilityTracker,
  requestIncludesManagedOwners,
  shouldHideSessionRecord,
} = require('./visibility.js');
const {
  AsyncQueue,
  combineSignals,
} = require('./stream-utils.js');

/**
 * Deduplicate string arrays while preserving insertion order.
 * @param {readonly unknown[]} arrays
 * @returns {string[]}
 */
function mergeUniqueStrings(arrays) {
  /** @type {string[]} */
  const out = [];
  const seen = new Set();
  for (const list of arrays) {
    if (!Array.isArray(list)) continue;
    for (const item of list) {
      if (typeof item === 'string' && !seen.has(item)) {
        seen.add(item);
        out.push(item);
      }
    }
  }
  return out;
}

/**
 * @param {Record<string, unknown>} state
 * @param {Record<string, unknown>} workspace
 */
function upsertWorkspaceInState(state, workspace) {
  const items = Array.isArray(state.items) ? [...state.items] : [];
  const idx = items.findIndex((item) => isPlainRecord(item) && item.workspaceId === workspace.workspaceId);
  if (idx === -1) items.unshift(workspace);
  else items[idx] = workspace;
  state.items = items;
}

/**
 * @param {Record<string, unknown>} state
 * @param {readonly unknown[]} workspaceIds
 */
function reorderWorkspacesInState(state, workspaceIds) {
  if (!Array.isArray(state.items)) return;
  const rank = new Map(workspaceIds.map((id, index) => [id, index]));
  state.items = [...state.items].sort((left, right) => {
    const lId = isPlainRecord(left) ? left.workspaceId : '';
    const rId = isPlainRecord(right) ? right.workspaceId : '';
    return (rank.get(lId) ?? Number.MAX_SAFE_INTEGER) - (rank.get(rId) ?? Number.MAX_SAFE_INTEGER);
  });
}

/**
 * Apply a single workspace follow increment to a mutable space baseline snapshot.
 * @param {Record<string, unknown>} state
 * @param {Record<string, unknown>} frame
 * @returns {void}
 */
function applyWorkspaceIncrementToState(state, frame) {
  switch (frame.type) {
    case 'baseline':
    case 'replace': {
      if (!isPlainRecord(frame.value)) return;
      state.items = Array.isArray(frame.value.items) ? [...frame.value.items] : [];
      state.archivedSessionIds = Array.isArray(frame.value.archivedSessionIds) ? [...frame.value.archivedSessionIds] : [];
      state.pinnedSessionIds = Array.isArray(frame.value.pinnedSessionIds) ? [...frame.value.pinnedSessionIds] : [];
      if (typeof frame.value.scratchCwd === 'string') state.scratchCwd = frame.value.scratchCwd;
      if (Array.isArray(frame.value.remoteScratchCwds)) state.remoteScratchCwds = [...frame.value.remoteScratchCwds];
      else delete state.remoteScratchCwds;
      return;
    }
    case 'upsert':
      if (isPlainRecord(frame.workspace)) upsertWorkspaceInState(state, frame.workspace);
      return;
    case 'remove':
      if (typeof frame.workspaceId === 'string' && Array.isArray(state.items)) {
        state.items = state.items.filter((item) => !isPlainRecord(item) || item.workspaceId !== frame.workspaceId);
      }
      return;
    case 'order':
      if (Array.isArray(frame.workspaceIds)) reorderWorkspacesInState(state, frame.workspaceIds);
      return;
    case 'archived':
      if (Array.isArray(frame.archivedSessionIds)) state.archivedSessionIds = [...frame.archivedSessionIds];
      return;
    case 'pinned':
      if (Array.isArray(frame.pinnedSessionIds)) state.pinnedSessionIds = [...frame.pinnedSessionIds];
      return;
    default:
      return;
  }
}

/**
 * Register all local workspace and session IDs from a local workspace baseline.
 * @param {Record<string, unknown>} value
 * @param {import('./id-routing.js').IdRouter} router
 */
function registerLocalWorkspaceBaseline(value, router) {
  if (Array.isArray(value.items)) {
    for (const item of value.items) {
      if (!isPlainRecord(item)) continue;
      if (typeof item.workspaceId === 'string') router.registerLocal('workspace', item.workspaceId);
      if (Array.isArray(item.sessionIds)) {
        for (const sid of item.sessionIds) {
          if (typeof sid === 'string') router.registerLocal('session', sid);
        }
      }
    }
  }
  for (const field of ['archivedSessionIds', 'pinnedSessionIds']) {
    const list = value[field];
    if (!Array.isArray(list)) continue;
    for (const sid of list) {
      if (typeof sid === 'string') router.registerLocal('session', sid);
    }
  }
}

/**
 * Mark cached cloud workspace items in a baseline with updated connection state.
 * @param {Record<string, unknown>} state
 * @param {string} spaceId
 * @param {string} cloudState
 * @returns {Record<string, unknown>}
 */
function markWorkspaceStateCloudStatus(state, spaceId, cloudState) {
  const items = Array.isArray(state.items)
    ? state.items.map((item) => (isPlainRecord(item)
      ? { ...item, backend: 'cloud', spaceId, cloudState }
      : item))
    : [];
  return { ...state, items };
}

/**
 * Filter hidden (`staging`, managed bot, or live-peer self-echo) workspaces and session references.
 * @param {Record<string, unknown>} workspace
 * @param {ReturnType<typeof createVisibilityTracker>} visibility
 * @param {boolean} includeManagedOwners
 * @param {ReturnType<typeof createSelfEchoTracker>} [selfEcho]
 * @returns {Record<string, unknown> | null}
 */
function filterWorkspaceView(workspace, visibility, includeManagedOwners, selfEcho) {
  if (shouldHideSessionRecord(workspace, { includeManagedOwners })) return null;
  const wid = typeof workspace.workspaceId === 'string' ? workspace.workspaceId : undefined;
  if (selfEcho) {
    selfEcho.observe('workspace', wid, workspace);
    if (selfEcho.shouldSuppress('workspace', wid, workspace)) return null;
  }
  if (!Array.isArray(workspace.sessionIds)) return workspace;
  const filteredIds = workspace.sessionIds.filter(
    (sid) => typeof sid !== 'string'
      || (!visibility.shouldHide(sid, undefined, { includeManagedOwners }) && !selfEcho?.shouldSuppress('session', sid)),
  );
  if (filteredIds.length === workspace.sessionIds.length) return workspace;
  return { ...workspace, sessionIds: filteredIds };
}

/**
 * Filter hidden session IDs out of an array.
 * @param {unknown} list
 * @param {ReturnType<typeof createVisibilityTracker>} visibility
 * @param {boolean} includeManagedOwners
 * @param {ReturnType<typeof createSelfEchoTracker>} [selfEcho]
 * @returns {string[]}
 */
function filterSessionIdList(list, visibility, includeManagedOwners, selfEcho) {
  if (!Array.isArray(list)) return [];
  /** @type {string[]} */
  const out = [];
  for (const sid of list) {
    if (
      typeof sid === 'string'
      && !visibility.shouldHide(sid, undefined, { includeManagedOwners })
      && !selfEcho?.shouldSuppress('session', sid)
    ) {
      out.push(sid);
    }
  }
  return out;
}

/**
 * Collect cross-OS remote scratch working directories from cloud baselines without echoing self live-peer entries.
 * @param {Record<string, unknown>} localState
 * @param {Map<string, Record<string, unknown>>} cloudStates
 * @param {ReturnType<typeof createSelfEchoTracker>} [selfEcho]
 * @returns {string[]}
 */
function collectRemoteScratchCwds(localState, cloudStates, selfEcho) {
  /** @type {string[]} */
  const collected = [];
  const push = (/** @type {unknown} */ value) => {
    if (typeof value === 'string' && value.trim().length > 0) {
      collected.push(value);
    }
  };
  if (Array.isArray(localState.remoteScratchCwds)) {
    for (const entry of localState.remoteScratchCwds) push(entry);
  }
  for (const cs of cloudStates.values()) {
    if (!selfEcho?.shouldSuppress('workspace', undefined, cs)) {
      push(cs.scratchCwd);
    }
    if (Array.isArray(cs.remoteScratchCwds)) {
      for (const entry of cs.remoteScratchCwds) {
        if (typeof entry === 'string') {
          push(entry);
        } else if (isPlainRecord(entry) && !selfEcho?.shouldSuppress('workspace', undefined, entry)) {
          push(entry.scratchCwd ?? entry.cwd);
        }
      }
    }
    if (Array.isArray(cs.items)) {
      for (const item of cs.items) {
        if (!isPlainRecord(item)) continue;
        const wid = typeof item.workspaceId === 'string' ? item.workspaceId : undefined;
        if (selfEcho?.shouldSuppress('workspace', wid, item)) continue;
        push(item.scratchCwd);
      }
    }
  }
  return mergeUniqueStrings([collected]);
}

/**
 * Attach cached `gitRemoteKey` onto a local WorkspaceView when available and not already set.
 * @param {Record<string, unknown>} workspace
 * @param {Map<string, string | null>} localGitRemoteKeys
 * @returns {Record<string, unknown>}
 */
function enrichLocalWorkspaceGitRemote(workspace, localGitRemoteKeys) {
  if (typeof workspace.gitRemoteKey === 'string' && workspace.gitRemoteKey.trim()) {
    return workspace;
  }
  const wsPath = typeof workspace.path === 'string' ? workspace.path.trim() : '';
  if (!wsPath) return workspace;
  const cached = localGitRemoteKeys.get(wsPath);
  if (typeof cached === 'string' && cached.length > 0) {
    return { ...workspace, gitRemoteKey: cached };
  }
  return workspace;
}

/**
 * Unwrap `{ remotes: Record<string, string | null> }` or plain `Record<string, string | null>`.
 * @param {unknown} raw
 * @returns {Record<string, unknown> | null}
 */
function unwrapGitRemoteMap(raw) {
  if (!isPlainRecord(raw)) return null;
  if (isPlainRecord(raw.remotes)) return raw.remotes;
  return raw;
}

/**
 * Collect visible non-self-echo session IDs referenced by workspaces in a rewritten cloud frame.
 * @param {Record<string, unknown>} rewritten
 * @param {ReturnType<typeof createVisibilityTracker>} visibility
 * @param {boolean} includeManagedOwners
 * @param {ReturnType<typeof createSelfEchoTracker>} selfEcho
 * @returns {string[]}
 */
function collectVisibleCloudWorkspaceSessionIds(rewritten, visibility, includeManagedOwners, selfEcho) {
  /** @type {unknown[]} */
  const rawWorkspaces = [];
  if ((rewritten.type === 'baseline' || rewritten.type === 'replace') && isPlainRecord(rewritten.value) && Array.isArray(rewritten.value.items)) {
    rawWorkspaces.push(...rewritten.value.items);
  } else if (rewritten.type === 'upsert' && isPlainRecord(rewritten.workspace)) {
    rawWorkspaces.push(rewritten.workspace);
  }
  /** @type {string[]} */
  const out = [];
  const seen = new Set();
  for (const ws of rawWorkspaces) {
    if (!isPlainRecord(ws)) continue;
    const filtered = filterWorkspaceView(ws, visibility, includeManagedOwners, selfEcho);
    if (!filtered || !Array.isArray(filtered.sessionIds)) continue;
    for (const sid of filtered.sessionIds) {
      if (typeof sid === 'string' && sid && !seen.has(sid)) {
        seen.add(sid);
        out.push(sid);
      }
    }
  }
  return out;
}

/**
 * Build merged workspace baseline across local and all cloud spaces, applying visibility,
 * self-echo projection, local `gitRemoteKey` enrichment, and cloud readiness metadata (BUG-06).
 * @param {Record<string, unknown>} localState
 * @param {Map<string, Record<string, unknown>>} cloudStates
 * @param {ReturnType<typeof createVisibilityTracker>} visibility
 * @param {boolean} includeManagedOwners
 * @param {ReturnType<typeof createSelfEchoTracker>} [selfEcho]
 * @param {Map<string, string | null>} [localGitRemoteKeys]
 * @param {{ pending: boolean, pendingSpaceIds: string[], readySpaceIds: string[] }} [readiness]
 * @returns {Record<string, unknown>}
 */
function buildMergedWorkspaceBaseline(
  localState,
  cloudStates,
  visibility,
  includeManagedOwners,
  selfEcho,
  localGitRemoteKeys,
  readiness,
) {
  const cloudItems = [];
  const archivedLists = [filterSessionIdList(localState.archivedSessionIds, visibility, includeManagedOwners)];
  const pinnedLists = [filterSessionIdList(localState.pinnedSessionIds, visibility, includeManagedOwners)];
  for (const cs of cloudStates.values()) {
    if (Array.isArray(cs.items)) {
      for (const item of cs.items) {
        if (!isPlainRecord(item)) {
          cloudItems.push(item);
          continue;
        }
        const filtered = filterWorkspaceView(item, visibility, includeManagedOwners, selfEcho);
        if (filtered) cloudItems.push(filtered);
      }
    }
    archivedLists.push(filterSessionIdList(cs.archivedSessionIds, visibility, includeManagedOwners, selfEcho));
    pinnedLists.push(filterSessionIdList(cs.pinnedSessionIds, visibility, includeManagedOwners, selfEcho));
  }
  const rawLocalItems = Array.isArray(localState.items) ? localState.items : [];
  const localItems = [];
  for (const item of rawLocalItems) {
    if (!isPlainRecord(item)) {
      localItems.push(item);
      continue;
    }
    const filtered = filterWorkspaceView(item, visibility, includeManagedOwners);
    if (filtered) {
      localItems.push(localGitRemoteKeys ? enrichLocalWorkspaceGitRemote(filtered, localGitRemoteKeys) : filtered);
    }
  }
  const remoteScratchCwds = collectRemoteScratchCwds(localState, cloudStates, selfEcho);
  const pendingCloudSpaceIds = readiness ? readiness.pendingSpaceIds : [];
  const cloudSyncPending = Boolean(readiness && readiness.pending);
  return {
    items: [...localItems, ...cloudItems],
    archivedSessionIds: mergeUniqueStrings(archivedLists),
    pinnedSessionIds: mergeUniqueStrings(pinnedLists),
    scratchCwd: typeof localState.scratchCwd === 'string' ? localState.scratchCwd : '',
    ...(remoteScratchCwds.length > 0 ? { remoteScratchCwds } : {}),
    ...(cloudSyncPending ? { cloudSyncPending: true, pendingCloudSpaceIds } : { cloudSyncPending: false }),
  };
}

/**
 * Create the `openWorkspaceFollow` handler.
 * @param {object} deps
 * @param {import('./stream-utils.js').NormalizedBackend} deps.local
 * @param {Map<string, import('./stream-utils.js').NormalizedBackend>} [deps.cloudBackends]
 * @param {import('./id-routing.js').IdRouter} deps.router
 * @param {ReturnType<typeof createVisibilityTracker>} [deps.visibility]
 * @param {ReturnType<typeof createSelfEchoTracker>} [deps.selfEcho]
 * @param {string | (() => string | null | undefined) | null} [deps.selfMachineId]
 * @param {() => string | null | undefined} [deps.getSelfMachineId]
 * @param {(paths: string[]) => Promise<Record<string, string | null> | { remotes?: Record<string, string | null> }> | Record<string, string | null> | { remotes?: Record<string, string | null> }} [deps.resolveWorkspaceGitRemotes]
 * @param {(spaceId: string, sessionIds: string[]) => void} [deps.onCloudWorkspacesSeen]
 * @param {(endpoint: string, payload: unknown, signal: AbortSignal, accept: (spaceId: string, frame: Record<string, unknown>) => void,
 *   remove: (spaceId: string) => void, onRetry: (spaceId: string, available: boolean) => void) => void} deps.followCloudSpaces
 */
function createWorkspaceFollowOpener(deps) {
  const { local, router, followCloudSpaces } = deps;
  const cloudBackends = deps.cloudBackends;
  const visibility = deps.visibility || createVisibilityTracker();
  const selfEcho = deps.selfEcho || createSelfEchoTracker(deps.getSelfMachineId ?? deps.selfMachineId);
  const resolveWorkspaceGitRemotes = typeof deps.resolveWorkspaceGitRemotes === 'function'
    ? deps.resolveWorkspaceGitRemotes
    : null;
  const onCloudWorkspacesSeen = typeof deps.onCloudWorkspacesSeen === 'function'
    ? deps.onCloudWorkspacesSeen
    : null;

  /** @type {Map<string, string | null>} */
  const localGitRemoteKeys = new Map();
  /** @type {Set<string>} */
  const readyCloudSpaces = new Set();

  /** @returns {{ pending: boolean, pendingSpaceIds: string[], readySpaceIds: string[] }} */
  function getCloudWorkspaceReadiness() {
    /** @type {string[]} */
    const pendingSpaceIds = [];
    /** @type {string[]} */
    const readySpaceIds = [];
    if (cloudBackends) {
      for (const spaceId of cloudBackends.keys()) {
        if (readyCloudSpaces.has(spaceId)) readySpaceIds.push(spaceId);
        else pendingSpaceIds.push(spaceId);
      }
    }
    return {
      pending: pendingSpaceIds.length > 0,
      pendingSpaceIds,
      readySpaceIds,
    };
  }

  /** @param {string} spaceId */
  function clearCloudReadiness(spaceId) {
    readyCloudSpaces.delete(spaceId);
  }

  /**
   * @param {unknown} payload
   * @param {AbortSignal} signal
   * @returns {AsyncIterable<unknown>}
   */
  function openWorkspaceFollow(payload, signal) {
    if (typeof local.rpc.open !== 'function') {
      throw new Error('aggregators: local backend has no open() for workspace/follow');
    }
    const includeManagedOwners = requestIncludesManagedOwners(payload);
    const localOpen = local.rpc.open;
    const queue = new AsyncQueue();
    const cleanup = combineSignals([signal]);
    const streamSignal = cleanup.signal;

    /** @type {Record<string, unknown>} */
    const localState = { items: [], archivedSessionIds: [], pinnedSessionIds: [], scratchCwd: '' };
    /** @type {Map<string, Record<string, unknown>>} */
    const cloudStates = new Map();
    /** @type {Set<string>} */
    const inflightGitPaths = new Set();
    let baselineEmitted = false;

    const mergedBaseline = () => buildMergedWorkspaceBaseline(
      localState,
      cloudStates,
      visibility,
      includeManagedOwners,
      selfEcho,
      localGitRemoteKeys,
      getCloudWorkspaceReadiness(),
    );

    const emitMergedOrder = () => {
      const baseline = mergedBaseline();
      const ids = /** @type {unknown[]} */ (baseline.items)
        .filter(isPlainRecord)
        .map((w) => w.workspaceId)
        .filter((id) => typeof id === 'string');
      queue.push({ type: 'order', workspaceIds: ids });
    };

    /** @param {unknown[]} workspaces */
    const scheduleLocalGitRemoteEnrichment = (workspaces) => {
      if (!resolveWorkspaceGitRemotes || streamSignal.aborted) return;
      /** @type {string[]} */
      const missingPaths = [];
      for (const ws of workspaces) {
        if (!isPlainRecord(ws)) continue;
        if (typeof ws.gitRemoteKey === 'string' && ws.gitRemoteKey.trim()) continue;
        const wsPath = typeof ws.path === 'string' ? ws.path.trim() : '';
        if (!wsPath || localGitRemoteKeys.has(wsPath) || inflightGitPaths.has(wsPath)) continue;
        inflightGitPaths.add(wsPath);
        missingPaths.push(wsPath);
      }
      if (missingPaths.length === 0) return;
      void Promise.resolve()
        .then(() => resolveWorkspaceGitRemotes(missingPaths))
        .then((rawResult) => {
          const map = unwrapGitRemoteMap(rawResult);
          let enriched = false;
          for (const wsPath of missingPaths) {
            inflightGitPaths.delete(wsPath);
            const rawKey = map ? map[wsPath] : null;
            const key = typeof rawKey === 'string' && rawKey.trim() ? rawKey.trim() : null;
            const prev = localGitRemoteKeys.get(wsPath);
            localGitRemoteKeys.set(wsPath, key);
            if (key && key !== prev) enriched = true;
          }
          if (enriched && baselineEmitted && !streamSignal.aborted) {
            queue.push({ type: 'replace', value: mergedBaseline() });
          }
        })
        .catch(() => {
          for (const wsPath of missingPaths) inflightGitPaths.delete(wsPath);
        });
    };

    /** @param {Record<string, unknown>} frame */
    const handleLocalFrame = (frame) => {
      applyWorkspaceIncrementToState(localState, frame);
      if (frame.type === 'baseline') {
        if (isPlainRecord(frame.value)) {
          registerLocalWorkspaceBaseline(frame.value, router);
          if (Array.isArray(frame.value.items)) scheduleLocalGitRemoteEnrichment(frame.value.items);
        }
        baselineEmitted = true;
        queue.push({ type: 'baseline', value: mergedBaseline() });
        return;
      }
      if (!baselineEmitted) return;
      if (frame.type === 'replace') {
        if (isPlainRecord(frame.value)) {
          registerLocalWorkspaceBaseline(frame.value, router);
          if (Array.isArray(frame.value.items)) scheduleLocalGitRemoteEnrichment(frame.value.items);
        }
        queue.push({ type: 'replace', value: mergedBaseline() });
        return;
      }
      if (frame.type === 'order') { emitMergedOrder(); return; }
      if (frame.type === 'archived') {
        queue.push({ type: 'archived', archivedSessionIds: mergedBaseline().archivedSessionIds });
        return;
      }
      if (frame.type === 'pinned') {
        queue.push({ type: 'pinned', pinnedSessionIds: mergedBaseline().pinnedSessionIds });
        return;
      }
      if (frame.type === 'upsert' && isPlainRecord(frame.workspace)) {
        if (typeof frame.workspace.workspaceId === 'string') {
          router.registerLocal('workspace', frame.workspace.workspaceId);
        }
        scheduleLocalGitRemoteEnrichment([frame.workspace]);
        const filtered = filterWorkspaceView(frame.workspace, visibility, includeManagedOwners);
        if (!filtered) return;
        queue.push({ ...frame, workspace: enrichLocalWorkspaceGitRemote(filtered, localGitRemoteKeys) });
        return;
      }
      if (frame.type === 'remove' && typeof frame.workspaceId === 'string') {
        router.remove('workspace', frame.workspaceId);
      }
      queue.push(frame);
    };

    /** @param {string} spaceId @param {Record<string, unknown>} rewritten */
    const notifyCloudWorkspacesSeen = (spaceId, rewritten) => {
      if (!onCloudWorkspacesSeen) return;
      if (rewritten.type !== 'baseline' && rewritten.type !== 'replace' && rewritten.type !== 'upsert') return;
      const sids = collectVisibleCloudWorkspaceSessionIds(rewritten, visibility, includeManagedOwners, selfEcho);
      if (sids.length > 0) onCloudWorkspacesSeen(spaceId, sids);
    };

    /** @param {Record<string, unknown>} rewritten */
    const emitCloudWorkspaceFrame = (rewritten) => {
      if (rewritten.type === 'baseline' || rewritten.type === 'replace') {
        queue.push({ type: 'replace', value: mergedBaseline() });
        return;
      }
      if (rewritten.type === 'order') { emitMergedOrder(); return; }
      if (rewritten.type === 'archived') {
        queue.push({ type: 'archived', archivedSessionIds: mergedBaseline().archivedSessionIds });
        return;
      }
      if (rewritten.type === 'pinned') {
        queue.push({ type: 'pinned', pinnedSessionIds: mergedBaseline().pinnedSessionIds });
        return;
      }
      if (rewritten.type === 'upsert' && isPlainRecord(rewritten.workspace)) {
        const filtered = filterWorkspaceView(rewritten.workspace, visibility, includeManagedOwners, selfEcho);
        if (filtered) queue.push({ ...rewritten, workspace: filtered });
        return;
      }
      if (rewritten.type === 'remove' && typeof rewritten.workspaceId === 'string') {
        const suppressed = selfEcho.shouldSuppress('workspace', rewritten.workspaceId);
        router.remove('workspace', rewritten.workspaceId);
        selfEcho.remove('workspace', rewritten.workspaceId);
        if (suppressed) return;
      }
      queue.push(rewritten);
    };

    /** @param {string} spaceId @param {Record<string, unknown>} rewritten */
    const handleCloudFrame = (spaceId, rewritten) => {
      let cs = cloudStates.get(spaceId);
      if (!cs) {
        cs = { items: [], archivedSessionIds: [], pinnedSessionIds: [] };
        cloudStates.set(spaceId, cs);
      }
      if (rewritten.type === 'baseline' || rewritten.type === 'replace') {
        readyCloudSpaces.add(spaceId);
      }
      applyWorkspaceIncrementToState(cs, rewritten);
      notifyCloudWorkspacesSeen(spaceId, rewritten);
      if (!baselineEmitted) return;
      emitCloudWorkspaceFrame(rewritten);
    };

    followCloudSpaces('workspace/follow', payload, streamSignal, (spaceId, frame) => {
      const rewritten = /** @type {Record<string, unknown>} */ (
        rewriteValueToVirtual('workspace/follow', frame, spaceId, router, 'connected')
      );
      handleCloudFrame(spaceId, rewritten);
    }, spaceId => {
      readyCloudSpaces.delete(spaceId);
      if (cloudStates.delete(spaceId) && baselineEmitted) {
        queue.push({ type: 'replace', value: mergedBaseline() });
      }
    }, (spaceId, available) => {
      const current = cloudStates.get(spaceId);
      if (!current || !baselineEmitted) return;
      cloudStates.set(spaceId, markWorkspaceStateCloudStatus(current, spaceId, available ? 'reconnecting' : 'disconnected'));
      queue.push({ type: 'replace', value: mergedBaseline() });
    });

    void (async () => {
      try {
        for await (const rawFrame of localOpen('/api', 'workspace/follow', payload, streamSignal)) {
          if (isPlainRecord(rawFrame)) handleLocalFrame(rawFrame);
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

  openWorkspaceFollow.getCloudWorkspaceReadiness = getCloudWorkspaceReadiness;
  openWorkspaceFollow.clearCloudReadiness = clearCloudReadiness;
  return openWorkspaceFollow;
}

module.exports = {
  createWorkspaceFollowOpener,
};
