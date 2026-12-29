// app/selectors.js — Layer 0 pure state selectors extracted from header.js, new-session.js, and drawer.js.
import { withHeldLiveRow } from '../host/catalog.js';
import { DEFAULT_PRESETS, permissionLabel } from '../host/permission.js';
import { modelChipLabel } from '../host/models.js';
import { historyQuery } from '../host/history.js?v=20261028-mobile';
import { isReadOnlyRow, isSubagentRow, parentSessionIdOf } from '../chisacode/directory.js?v=20261115-subagents';
import { state } from './context.js?v=20261117-app-split';

export function currentPair() {
  if (state.transport === 'cloud') return state.cloud;
  return state.transport === 'chisacode' ? state.chisacode : null;
}

// A socket can change spaces, and a catalog refresh can replace the active chat.
export function reconnectTarget() {
  const paired = currentPair();
  const serverId = paired?.serverId;
  const { sessionId, sessionEpoch: epoch } = state;
  const stillCurrent = () => currentPair() === paired && paired?.serverId === serverId;
  const sameChat = () => state.sessionId === sessionId && state.sessionEpoch === epoch;
  return { paired, sessionId, epoch, stillCurrent, sameChat };
}

export function currentRow() {
  const live = state.sessions.find((/** @type {any} */ row) => row.sessionId === state.sessionId);
  if (live) return live;
  if (state.heldSession?.sessionId === state.sessionId) return state.heldSession;
  if (state.subagentRow?.sessionId === state.sessionId) return state.subagentRow;
  return undefined;
}

export function promoteHeldLive() {
  state.sessions = withHeldLiveRow(state.sessions, state.heldSession);
}

export function currentModeState() {
  const current = state.permission.current;
  return {
    modes: DEFAULT_PRESETS,
    currentModeId: current || null,
    currentLabel: permissionLabel(current) || '权限',
  };
}

export function currentModelState() {
  const { current, rows } = state.modelCatalog;
  // `current` may be replaced by selectModel echoes that omit capability
  // fields; resolve supportsImages from the matching catalog row each time.
  const row = current
    ? (Array.isArray(rows) ? rows : []).find((item) => item.provider === current.provider && item.id === current.model)
    : null;
  return {
    modelId: current?.model || null,
    label: modelChipLabel(current, rows),
    current: current ? { ...current, supportsImages: row ? row.supportsImages : current.supportsImages } : null,
  };
}

export function isCloudViewer() {
  return state.transport === 'cloud' && state.cloud?.role === 'viewer';
}

/** Read-only sessions show why the composer is hidden. */
export function currentReadOnlyReason() {
  if (isCloudViewer()) {
    return '你在这个空间只有查看权限，不能发送消息或审批。';
  }
  const row = currentRow();
  if (!row || !isReadOnlyRow(row)) return '';
  if (row.archived === true) {
    return '已归档会话（只读）。可在「已归档会话」里取消归档。';
  }
  return '子智能体会话（只读）。不能直接发消息，请在上级会话中操作。';
}

/** @param {any} sessionId */
export function sessionRowById(sessionId) {
  return state.sessions.find((/** @type {any} */ row) => row.sessionId === sessionId);
}

/**
 * @param {any} held
 * @param {any} row
 * @param {any} parentSessionId
 * @param {any} sessionId
 */
function resolveSubagentMode(held, row, parentSessionId, sessionId) {
  if (held?.subagentMode) return held.subagentMode;
  if (row.subagentMode) return row.subagentMode;
  const catalog = state.subagentCatalog?.sessionId === parentSessionId ? state.subagentCatalog : null;
  const entries = Array.isArray(catalog?.entries) ? catalog.entries : [];
  return entries.find((/** @type {any} */ entry) => entry?.id === sessionId)?.mode || 'unknown';
}

/**
 * `session.history` needs the parent address to read a subagent timeline.
 * @param {any} sessionId
 */
export function subagentHistoryAddress(sessionId) {
  const held = state.subagentRow?.sessionId === sessionId ? state.subagentRow : null;
  const row = sessionRowById(sessionId) || held;
  if (!row || !isSubagentRow(row)) return null;
  const parentSessionId = parentSessionIdOf(row) || held?.parentSessionId || '';
  if (!parentSessionId || parentSessionId === sessionId) return null;
  return {
    kind: 'subagent',
    parentSessionId,
    childSessionId: sessionId,
    mode: resolveSubagentMode(held, row, parentSessionId, sessionId),
  };
}

/**
 * @param {any} sessionId
 * @param {Record<string, any>} [extra]
 */
export function historyRequest(sessionId, extra = {}) {
  const address = subagentHistoryAddress(sessionId);
  return historyQuery(sessionId, address ? { address, ...extra } : extra);
}

export function clearExclusiveDialogs() {
  state.workspaceRename = null;
  state.folderCreate = null;
  state.sessionRename = null;
  state.sessionConfirm = null;
  state.queueEdit = null;
  state.confirmAction = null;
}
