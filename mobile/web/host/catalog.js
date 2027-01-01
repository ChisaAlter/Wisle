import { isBlankSession } from '../conversation/title.js';
import { isBuiltInPreset, presetDisplayText } from './preset-display.js';
import { extractEntityProvenance } from './peer-provenance.js';

function sessionItems(sessions) {
  if (Array.isArray(sessions?.items)) return sessions.items;
  if (Array.isArray(sessions)) return sessions;
  return [];
}

/** @param {{items?: unknown, archivedSessionIds?: unknown, scratchCwd?: unknown, remoteScratchCwds?: unknown} | null} workspaces */
function normalizeCatalogWorkspaces(workspaces) {
  return {
    items: Array.isArray(workspaces?.items) ? workspaces.items : [],
    archivedSessionIds: Array.isArray(workspaces?.archivedSessionIds) ? workspaces.archivedSessionIds : [],
    ...(typeof workspaces?.scratchCwd === 'string' ? { scratchCwd: workspaces.scratchCwd } : {}),
    ...(Array.isArray(workspaces?.remoteScratchCwds) ? { remoteScratchCwds: workspaces.remoteScratchCwds } : {}),
  };
}

function archivedSet(workspaces) {
  const ids = workspaces?.archivedSessionIds;
  return new Set(Array.isArray(ids) ? ids : []);
}

function archivedIdList(workspaces) {
  return Array.isArray(workspaces?.archivedSessionIds) ? workspaces.archivedSessionIds : [];
}

function workspaceIndex(workspaces) {
  const items = Array.isArray(workspaces?.items) ? workspaces.items : [];
  const bySession = new Map();
  for (const workspace of items) {
    for (const sessionId of workspace.sessionIds || []) {
      bySession.set(sessionId, workspace);
    }
  }
  return { items, bySession };
}

function scratchCwdOf(workspaces) {
  return typeof workspaces?.scratchCwd === 'string' ? workspaces.scratchCwd : '';
}

function scratchCwdsOf(/** @type {any} */ workspaces) {
  const set = new Set();
  const primary = scratchCwdOf(workspaces).trim();
  if (primary) set.add(primary);
  const remote = workspaces?.remoteScratchCwds;
  if (Array.isArray(remote)) {
    for (const entry of remote) {
      if (typeof entry === 'string' && entry.trim()) set.add(entry.trim());
    }
  }
  return set;
}

function matchesScratchCwd(/** @type {any} */ session, /** @type {Set<string>} */ scratchCwds) {
  if (session?.isScratch === true) return true;
  const cwd = typeof session?.cwd === 'string' ? session.cwd.trim() : '';
  if (!cwd) return false;
  if (scratchCwds.has(cwd)) return true;
  const sessionScratch = typeof session?.scratchCwd === 'string' ? session.scratchCwd.trim() : '';
  return Boolean(sessionScratch && cwd === sessionScratch);
}

/** @param {unknown} value */
function hasNonEmptyObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value) && Object.keys(value).length > 0;
}

function presentationOwner(session) {
  const values = session?.projections?.values;
  const raw = values?.presentation?.owner
    ?? values?.sessionListMetadata?.presentation?.owner
    ?? session?.presentation?.owner
    ?? session?.presentationOwner
    ?? session?.owner
    ?? '';
  return typeof raw === 'string' ? raw.trim() : '';
}

/** @param {any} session */
function hasPluginPresentation(session) {
  if (presentationOwner(session)) return true;
  const values = session?.projections?.values;
  return hasNonEmptyObject(values?.presentation)
    || hasNonEmptyObject(values?.sessionListMetadata?.presentation)
    || hasNonEmptyObject(session?.presentation);
}

/**
 * Same listing rule as the desktop sidebar (`ui-workspace/tree.ts`): a
 * Session shows when a registered Workspace accounts it, or when it is a
 * no-directory task living in the Host / peer scratch cwd (`isScratch: true`
 * or `remoteScratchCwds`), or in Cloud mode (`allowCloudUngrouped: true`) so
 * cross-OS ungrouped/cloud chats never vanish. Plugin-owned presentation
 * sessions and legacy `origin:'dshbot'` rows never appear in the Workspace
 * session tree. Members of a deleted Workspace registration stay hidden until
 * that directory is added again.
 */
function isListed(session, workspace, /** @type {Set<string>} */ scratchCwds, allowCloudUngrouped = false) {
  if (session?.origin === 'dshbot' || hasPluginPresentation(session)) return false;
  if (workspace) return true;
  if (matchesScratchCwd(session, scratchCwds)) return true;
  return allowCloudUngrouped === true;
}

/** @type {readonly (keyof import('./peer-provenance.js').EntityProvenance)[]} */
const PROVENANCE_KEYS = ['shareSource', 'originMachineId', 'originDeviceId', 'originHostName', 'originPlatform'];

function resolveRowProvenance(/** @type {any} */ session, /** @type {any} */ workspace) {
  const sProv = extractEntityProvenance(session, session?.sessionId || '');
  const wProv = workspace ? extractEntityProvenance(workspace, workspace?.workspaceId || '') : null;
  /** @type {Record<string, string>} */
  const out = {};
  for (const key of PROVENANCE_KEYS) {
    out[key] = sProv[key] || (wProv ? wProv[key] : '') || '';
  }
  return out;
}

function toRow(session, workspace, archived) {
  const sessionId = session.sessionId;
  const path = typeof workspace?.path === 'string' ? workspace.path : '';
  const provenance = resolveRowProvenance(session, workspace);
  return {
    sessionId,
    cwd: typeof session.cwd === 'string' && session.cwd ? session.cwd : path,
    running: session.running === true,
    parentSessionId: typeof session.parentSessionId === 'string' ? session.parentSessionId : '',
    origin: typeof session.origin === 'string' ? session.origin : '',
    presentationOwner: presentationOwner(session),
    workspaceId: workspace?.workspaceId || (typeof session.workspaceId === 'string' ? session.workspaceId : ''),
    workspaceTitle: workspace?.title || '',
    workspacePath: path,
    isScratch: session.isScratch === true,
    ...provenance,
    projections: session.projections && typeof session.projections === 'object'
      ? session.projections
      : { values: {} },
    lastActivityAt: typeof session.lastActivityAt === 'string' ? session.lastActivityAt
      : typeof session.updatedAt === 'string' ? session.updatedAt
      : typeof session.updatedAt === 'number' && Number.isFinite(session.updatedAt)
        ? new Date(session.updatedAt).toISOString()
        : '',
    archived: archived === true,
    blank: isBlankSession(session),
  };
}

function missingArchivedRow(sessionId) {
  return {
    sessionId,
    cwd: '',
    running: false,
    parentSessionId: '',
    origin: '',
    workspaceId: '',
    workspaceTitle: '',
    workspacePath: '',
    projections: { values: { title: '会话不存在' } },
    archived: true,
    blank: false,
  };
}

function liveSessionRows({ sessions, workspaces, allowCloudUngrouped = false }) {
  const archived = archivedSet(workspaces);
  const { bySession } = workspaceIndex(workspaces);
  const scratchCwds = scratchCwdsOf(workspaces);
  return sessionItems(sessions).flatMap((session) => {
    const sessionId = session?.sessionId;
    if (!sessionId) return [];
    if (isBlankSession(session)) return [];
    if (archived.has(sessionId)) return [];
    const workspace = bySession.get(sessionId);
    if (!isListed(session, workspace, scratchCwds, allowCloudUngrouped)) return [];
    return [toRow(session, workspace, false)];
  });
}

/**
 * The paired Desktop resolves the journal chain. Accept only the final,
 * visible local session in the same registered workspace.
 * @typedef {{sessionId: string, returnedSessionId?: string, readOnly?: boolean}} ReturnRow
 * @param {ReturnRow[] | {items?: ReturnRow[]}} sessions
 * @param {{sessionId: string, workspaceId: string, archived?: boolean, blank?: boolean,
 *   originMachineId?: string, shareSource?: string}[]} liveRows
 * @returns {Map<string, string>}
 */
function returnedLocalSessions(sessions, liveRows) {
  const raw = new Map(sessionItems(sessions).map((/** @type {ReturnRow} */ row) => [row?.sessionId, row]));
  const local = new Map(liveRows.filter(row => row.workspaceId && !row.archived && !row.blank &&
    !row.originMachineId && !row.shareSource && !raw.get(row.sessionId)?.readOnly)
    .map(row => [row.sessionId, row]));
  const returned = new Map();
  for (const [id, row] of local) {
    const next = raw.get(id)?.returnedSessionId;
    if (next && next !== id && local.get(next)?.workspaceId === row.workspaceId &&
        !raw.get(next)?.returnedSessionId) returned.set(id, next);
  }
  return returned;
}

/** @param {typeof import('../app/context.js').state} state @param {string} text */
function canResumeReturnedSession(state, text) {
  return state.connected && !text && !state.attachments.length && !state.outbox.length &&
    !state.sendBusy && !state.timelineLoading && !state.queueEdit && !state.subagentRow &&
    !state.pendingApprovals.length && !state.pendingQuestions.length;
}

function archivedSessionRows({ sessions, workspaces, allowCloudUngrouped = false }) {
  const { bySession } = workspaceIndex(workspaces);
  const scratchCwds = scratchCwdsOf(workspaces);
  const byId = new Map();
  for (const session of sessionItems(sessions)) {
    if (session?.sessionId) byId.set(session.sessionId, session);
  }
  return archivedIdList(workspaces).flatMap((sessionId) => {
    if (!sessionId) return [];
    const session = byId.get(sessionId);
    if (session?.origin === 'dshbot' || hasPluginPresentation(session)) return [];
    // A summary-less id stays as a placeholder so Delete remains reachable.
    if (!session) return [missingArchivedRow(sessionId)];
    const workspace = bySession.get(sessionId);
    if (!isListed(session, workspace, scratchCwds, allowCloudUngrouped)) return [];
    return [toRow(session, workspace, true)];
  });
}

function parentDir(path) {
  const raw = String(path || '').replace(/[\\/]+$/, '');
  if (!raw) return '';
  const slash = raw.lastIndexOf('/');
  const back = raw.lastIndexOf('\\');
  const idx = Math.max(slash, back);
  if (idx <= 0) return '';
  const sep = slash > back ? '/' : '\\';
  if (idx === 2 && raw[1] === ':') return raw.slice(0, 3);
  return raw.slice(0, idx) || sep;
}

function browseStartPath(workspaces) {
  const items = Array.isArray(workspaces?.items) ? workspaces.items : [];
  const first = items.find((item) => typeof item?.path === 'string' && item.path);
  return first ? parentDir(first.path) : '';
}

function insertSessionMove(row, direction, workspaces, liveRows) {
  const workspaceId = row?.workspaceId;
  const sessionId = row?.sessionId;
  if (!workspaceId || !sessionId) return null;
  const workspace = (Array.isArray(workspaces?.items) ? workspaces.items : [])
    .find((item) => item?.workspaceId === workspaceId);
  if (!workspace) return null;
  const visible = new Set(
    (Array.isArray(liveRows) ? liveRows : [])
      .filter((item) => item?.workspaceId === workspaceId && item?.sessionId)
      .map((item) => item.sessionId),
  );
  const ids = (workspace.sessionIds || []).filter((id) => visible.has(id));
  const index = ids.indexOf(sessionId);
  if (index < 0) return null;
  if (direction === 'up') {
    if (index === 0) return null;
    return { workspaceId, sessionId, beforeSessionId: ids[index - 1] };
  }
  if (direction === 'down') {
    if (index >= ids.length - 1) return null;
    return { workspaceId, sessionId: ids[index + 1], beforeSessionId: sessionId };
  }
  return null;
}

function workspaceDrawerSections(liveRows, workspaces) {
  const items = Array.isArray(workspaces?.items) ? workspaces.items : [];
  const rows = Array.isArray(liveRows) ? liveRows : [];
  const byId = new Map(rows.filter((row) => row?.sessionId).map((row) => [row.sessionId, row]));
  const used = new Set();
  const sections = items.map((workspace) => {
    const grouped = [];
    for (const sessionId of workspace.sessionIds || []) {
      const row = byId.get(sessionId);
      if (!row) continue;
      grouped.push(row);
      used.add(sessionId);
    }
    return { workspace, rows: grouped };
  });
  return {
    sections,
    ungrouped: rows.filter((row) => !used.has(row.sessionId)),
  };
}

function workspaceChoices(workspaces, hostDescribe = {}) {
  const items = Array.isArray(workspaces?.items) ? workspaces.items : [];
  const choices = items.map((workspace) => ({
    id: workspace.workspaceId,
    name: workspace.title || workspace.path || workspace.workspaceId,
    cwd: workspace.path || '',
    ...extractEntityProvenance(workspace, workspace.workspaceId || ''),
  }));
  // The scratch cwd rides the Workspace baseline (workspace.list); an explicit
  // host describe value stays accepted for older tunnels.
  const scratchCwd = scratchCwdOf(workspaces)
    || (typeof hostDescribe.scratchCwd === 'string' ? hostDescribe.scratchCwd : '');
  return {
    choices,
    home: typeof hostDescribe.home === 'string' ? hostDescribe.home : '',
    scratchCwd,
    // Creating here must land in the scratch cwd, or the desktop would not
    // list the Session (it is neither a member nor a no-directory task).
    noFolder: { id: '', name: '通用对话', cwd: scratchCwd },
  };
}

function heldSessionRow({ sessions, workspaces, sessionId }) {
  if (!sessionId) return null;
  const archived = archivedSet(workspaces);
  if (archived.has(sessionId)) return null;
  const session = sessionItems(sessions).find((item) => item?.sessionId === sessionId);
  if (!session || session.origin === 'dshbot' || hasPluginPresentation(session)) return null;
  const { bySession } = workspaceIndex(workspaces);
  return toRow(session, bySession.get(sessionId), false);
}

function withHeldLiveRow(liveRows, held) {
  const rows = Array.isArray(liveRows) ? liveRows : [];
  if (!held || held.blank === true) return rows;
  if (rows.some((row) => row.sessionId === held.sessionId)) return rows;
  return [held, ...rows];
}

function presetChoices(value) {
  const items = Array.isArray(value?.presets) ? value.presets : [];
  return items.flatMap((item) => {
    if (item?.broken !== undefined && item?.broken !== null && item?.broken !== false) return [];
    const id = typeof item?.id === 'string' ? item.id : (typeof item?.agentPreset === 'string' ? item.agentPreset : '');
    if (!id) return [];
    const name = isBuiltInPreset(item)
      ? presetDisplayText(item).name
      : (typeof item?.name === 'string' && item.name.trim()
        ? item.name.trim()
        : (typeof item?.title === 'string' && item.title.trim() ? item.title.trim() : id));
    return [{ id, name }];
  });
}

function workspaceIdFromCreate(value) {
  const nested = value && typeof value === 'object' && value.workspace && typeof value.workspace === 'object'
    ? value.workspace
    : value;
  if (!nested || typeof nested !== 'object') return '';
  if (typeof nested.workspaceId === 'string' && nested.workspaceId) return nested.workspaceId;
  return typeof nested.id === 'string' && nested.id ? nested.id : '';
}

export {
  archivedSessionRows,
  browseStartPath,
  canResumeReturnedSession,
  heldSessionRow,
  insertSessionMove,
  liveSessionRows,
  normalizeCatalogWorkspaces,
  presetChoices,
  returnedLocalSessions,
  withHeldLiveRow,
  workspaceChoices,
  workspaceDrawerSections,
  workspaceIdFromCreate,
};
