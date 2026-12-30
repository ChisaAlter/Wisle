// Quarantine in-flight staging destinations from the sidebar until COMPLETED,
// and project local-only workspace origin bindings onto remote workspaces.

export const STAGING_PRESENTATION = Object.freeze({ owner: 'dsh-cloud-v2:staging', title: '' });

const TERMINAL_STATES = new Set(['COMPLETED', 'ROLLED_BACK', 'ABORTED', 'FORKED', 'RETURNED']);
const PROJECT_SLUG_RE = /^project-[0-9a-f]{16,}$/i;

export function asStagingHidden(row) {
  if (!row || typeof row !== 'object') return row;
  if (row.presentation?.owner === STAGING_PRESENTATION.owner) return row;
  return { ...row, presentation: STAGING_PRESENTATION };
}

function transferDestinationId(tr) {
  if (!tr || typeof tr !== 'object' || tr.entityKind === 'bot') return null;
  if (tr.direction === 'cloud-to-local' || tr.direction === 'peer-to-local') {
    return tr.targetNativeSessionId || tr.targetClientSessionKey || tr.targetSessionId || null;
  }
  return tr.targetClientSessionKey || tr.targetSessionId || null;
}

export function extractPendingDestinations(snapshot, previous) {
  const hasExplicit = Array.isArray(snapshot?.pendingDestinationIds);
  const hasTransfers = Array.isArray(snapshot?.activeTransfers) || Array.isArray(snapshot?.transfers);
  if (!hasExplicit && !hasTransfers && !snapshot?.transferEvent) return previous;
  const next = new Set(hasExplicit ? snapshot.pendingDestinationIds.filter((id) => typeof id === 'string' && id) : []);
  if (!hasExplicit && previous && !hasTransfers) {
    for (const id of previous) next.add(id);
  }
  const transfers = Array.isArray(snapshot?.activeTransfers)
    ? snapshot.activeTransfers
    : (Array.isArray(snapshot?.transfers) ? snapshot.transfers : []);
  for (const tr of transfers) {
    if (!tr?.state || TERMINAL_STATES.has(tr.state)) continue;
    const destId = transferDestinationId(tr);
    if (destId) next.add(destId);
  }
  const top = snapshot?.transferEvent;
  if (top?.state) {
    const destId = transferDestinationId(top);
    if (destId) {
      if (TERMINAL_STATES.has(top.state)) next.delete(destId);
      else next.add(destId);
    }
  }
  if (previous && previous.size === next.size && [...next].every((id) => previous.has(id))) return previous;
  return next;
}

export function extractAbortedDestinations(snapshot, previous) {
  const hasExplicit = Array.isArray(snapshot?.abortedDestinationIds);
  const top = snapshot?.transferEvent;
  if (!hasExplicit && !top) return previous;
  const next = new Set(
    hasExplicit
      ? snapshot.abortedDestinationIds.filter((id) => typeof id === 'string' && id)
      : (previous ?? []),
  );
  if (top?.state) {
    const destId = transferDestinationId(top);
    if (destId) {
      if (top.state === 'ROLLED_BACK' || top.state === 'ABORTED') next.add(destId);
      else if (top.state === 'COMPLETED') next.delete(destId);
    }
  }
  if (previous && previous.size === next.size && [...next].every((id) => previous.has(id))) return previous;
  return next;
}

export function buildWorkspaceBindingIndex(rawBindings, previous) {
  if (!Array.isArray(rawBindings)) return previous;
  const bySession = new Map();
  const byCwdKey = new Map();
  const parts = [];
  for (const item of rawBindings) {
    if (!item || typeof item.sessionId !== 'string' || typeof item.workspaceId !== 'string') continue;
    const entry = {
      sessionId: item.sessionId,
      targetKey: typeof item.targetKey === 'string' ? item.targetKey : '',
      workspaceId: item.workspaceId,
      ...(typeof item.title === 'string' && item.title.trim() ? { title: item.title.trim() } : {}),
      ...(typeof item.verifiedCloudCwdKey === 'string' && item.verifiedCloudCwdKey ? { verifiedCloudCwdKey: item.verifiedCloudCwdKey } : {}),
    };
    bySession.set(entry.sessionId, entry);
    if (entry.verifiedCloudCwdKey) byCwdKey.set(entry.verifiedCloudCwdKey, entry);
    parts.push(`${entry.sessionId}:${entry.workspaceId}:${entry.title || ''}:${entry.verifiedCloudCwdKey || ''}`);
  }
  const signature = parts.sort().join('|');
  if (previous && previous.signature === signature) return previous;
  return { bySession, byCwdKey, signature };
}

export function findWorkspaceBinding(watch, row, bindingIndex, clientKeyFn) {
  if (!bindingIndex || (!bindingIndex.bySession.size && !bindingIndex.byCwdKey.size)) return null;
  for (const sid of row.sessionIds || []) {
    const hit = bindingIndex.bySession.get(sid);
    if (hit && (!hit.targetKey || hit.targetKey === watch.client.targetKey)) return hit;
  }
  if (row.path && watch?.client?.targetKey) {
    try {
      const cwdKey = clientKeyFn(watch.client.targetKey, 'cwd:' + row.path);
      const hit = bindingIndex.byCwdKey.get(cwdKey);
      if (hit && (!hit.targetKey || hit.targetKey === watch.client.targetKey)) return hit;
    } catch {
      // Ignore invalid path keys.
    }
  }
  return null;
}

export function decorateRemoteWorkspace(watch, row, bindingIndex, clientKeyFn) {
  if (row.target?.kind === 'peer-device') return row;
  const binding = findWorkspaceBinding(watch, row, bindingIndex, clientKeyFn);
  if (!binding) return row;
  const needsTitle = !row.title || PROJECT_SLUG_RE.test(String(row.title).trim());
  const nextTitle = needsTitle && binding.title ? binding.title : row.title;
  if (row.linkedWorkspaceId === binding.workspaceId && nextTitle === row.title) return row;
  return {
    ...row,
    ...(nextTitle !== undefined ? { title: nextTitle } : {}),
    linkedWorkspaceId: binding.workspaceId,
  };
}

/**
 * Fallback for migrated sessions whose local workspace had no separate cloud
 * workspace directory (e.g. an empty local folder materialized into cloud
 * scratchCwd): attach them to a lightweight linked remote workspace view so
 * `tree.ts` merges them back into their original local workspace bucket instead
 * of dropping them into "General" ("通用对话").
 */
export function synthesizeLinkedWorkspaces(watch, visibleRealWorkspaces, bindingIndex, clientKeyFn) {
  if (!bindingIndex || !bindingIndex.bySession.size || !watch?.sessions?.size) return [];
  const accounted = new Set();
  for (const ws of visibleRealWorkspaces.values()) {
    for (const sid of ws.sessionIds || []) accounted.add(sid);
  }
  const grouped = new Map();
  for (const [sid, sessionRow] of watch.sessions.entries()) {
    if (accounted.has(sid)) continue;
    const binding = bindingIndex.bySession.get(sid);
    if (!binding || (binding.targetKey && binding.targetKey !== watch.client.targetKey)) continue;
    let bucket = grouped.get(binding.workspaceId);
    if (!bucket) {
      bucket = { binding, sessionIds: [], sampleRow: sessionRow };
      grouped.set(binding.workspaceId, bucket);
    }
    bucket.sessionIds.push(sid);
  }
  const synthetic = [];
  for (const [originWorkspaceId, { binding, sessionIds, sampleRow }] of grouped.entries()) {
    synthetic.push({
      workspaceId: clientKeyFn(watch.client.targetKey, 'linked-workspace:' + originWorkspaceId),
      path: sampleRow.cwd || '',
      title: binding.title || 'Workspace',
      sessionIds,
      linkedWorkspaceId: originWorkspaceId,
      target: sampleRow.target,
      spaceId: watch.client.targetRef.spaceId,
      backend: 'cloud',
    });
  }
  return synthetic;
}
