/**
 * Archive confirmation helpers shared by mobile web dialogs and session actions.
 * Keeps active-session refusal parsing, legacy-desktop safety guards, and activity
 * line formatting in sync with the Desktop confirmation flow.
 */

export const ARCHIVE_ACTIVE_CONFIRM_DESC =
  '进行中的工作会停止，定时任务会暂停。取消归档后，定时任务会恢复，其他工作不会自动继续。';

export const ARCHIVED_SESSIONS_PANEL_NOTE =
  '取消归档后，定时任务会恢复，其他工作不会自动继续。';

export const LEGACY_DESKTOP_SCHEDULE_ARCHIVE_ERROR =
  '桌面端版本过旧，无法停止工作并归档。请更新桌面端，或等工作结束后再试。';

export const LEGACY_DESKTOP_ACTIVE_ARCHIVE_ERROR =
  '桌面端版本过旧，无法停止工作并归档。请更新桌面端，或等工作结束后再试。';

/**
 * Extract structured active-session refusal metadata from a `workspace.archiveSession` error.
 * @param {unknown} error
 * @returns {{ activity: Array<{ kind: string, items?: Array<{ id: string, label?: string }> }>, pausesSchedules: boolean } | null}
 */
export function parseArchiveActiveRefusal(error) {
  if (!error || typeof error !== 'object') return null;
  const err = /** @type {any} */ (error);
  const code = typeof err.code === 'string'
    ? err.code
    : (typeof err.rpcError?.code === 'string' ? err.rpcError.code : '');
  if (code !== 'workspace/session-active') return null;
  const details = err.details && typeof err.details === 'object'
    ? err.details
    : (err.rpcError?.details && typeof err.rpcError.details === 'object' ? err.rpcError.details : null);
  const rawActivity = Array.isArray(details?.activity) ? details.activity : [];
  const activity = rawActivity
    .filter((/** @type {any} */ entry) => entry && typeof entry === 'object' && typeof entry.kind === 'string')
    .map((/** @type {any} */ entry) => {
      if (!Array.isArray(entry.items)) return { kind: entry.kind };
      const items = entry.items
        .filter((/** @type {any} */ item) => item && typeof item === 'object' && typeof item.id === 'string')
        .map((/** @type {any} */ item) => (typeof item.label === 'string' ? { id: item.id, label: item.label } : { id: item.id }));
      return { kind: entry.kind, items };
    });
  return {
    activity,
    pausesSchedules: details?.pausesSchedules === true,
  };
}

/**
 * Whether an activity list includes at least one active scheduled task.
 * @param {readonly { kind: string }[]} activity
 * @returns {boolean}
 */
export function hasScheduleActivity(activity) {
  return Array.isArray(activity) && activity.some((entry) => entry?.kind === 'schedule');
}

/**
 * Format one `SessionActivity` family into a concise Chinese confirmation line.
 * @param {{ kind: string, items?: Array<{ id: string, label?: string }> }} entry
 * @returns {string}
 */
export function formatArchiveActivityLine(entry) {
  const items = Array.isArray(entry?.items) ? entry.items : [];
  const n = items.length;
  const names = items.map((item) => item.label || item.id).join('、');
  switch (entry?.kind) {
    case 'turn':
      return '进行中的回合';
    case 'subagent':
      return `${n} 个运行中的子智能体：${names}`;
    case 'job':
      return `${n} 个后台任务：${names}`;
    case 'schedule':
      return `${n} 个定时任务（将暂停）：${names}`;
    default:
      return `${n} 项其他工作（${entry?.kind || 'unknown'}）`;
  }
}

/**
 * Build the `workspace.archiveSession` RPC payload from confirmation state.
 * @param {string} sessionId
 * @param {readonly { kind: string, items?: Array<{ id: string, label?: string }> }[] | null | undefined} acknowledgedActivity
 */
export function archiveSessionPayload(sessionId, acknowledgedActivity) {
  if (!Array.isArray(acknowledgedActivity) || acknowledgedActivity.length === 0) {
    return { sessionId };
  }
  return {
    sessionId,
    stopActivity: true,
    acknowledgedActivity,
  };
}
