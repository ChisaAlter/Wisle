/**
 * Pure formatting and payload helpers for Wisle mobile Automation pane
 * (Schedules and Autonomous Loops backed by DaemonClient.automationCommands).
 */

/** Reject failed reads before they can replace a task or log list with an empty state.
 * @param {any} response
 * @param {'schedules'|'loops'|'runs'|'entries'} field
 */
export function automationRows(response, field) {
  if (response?.error) throw new Error(response.error);
  if (!Array.isArray(response?.[field])) throw new Error(field === 'runs' || field === 'entries'
    ? '电脑端返回的运行日志不完整' : '电脑端返回的任务列表不完整');
  const rows = response[field];
  if (field === 'schedules' || field === 'loops') {
    const ids = new Set();
    for (const row of rows) {
      if (!row?.id || ids.has(row.id)) throw new Error('电脑端返回的任务列表不完整，请刷新');
      ids.add(row.id);
    }
  }
  return rows;
}

/** Check the affected task before clearing a form or reporting success.
 * @param {any} response
 * @param {'schedule'|'loop'|'deleted'} kind
 * @param {string} [expectedId]
 */
export function automationReceipt(response, kind, expectedId) {
  if (response?.error) throw new Error(response.error);
  const id = kind === 'deleted' ? response?.scheduleId : response?.[kind]?.id;
  if (!id || (expectedId && id !== expectedId)) throw new Error('未收到对应的任务记录，请刷新核对');
  return response[kind];
}

/**
 * Format a schedule cadence object into a compact Chinese label.
 * @param {{ type?: string, everyMs?: number, expression?: string } | null | undefined} cadence
 * @returns {string}
 */
export function formatCadence(cadence) {
  if (!cadence || typeof cadence !== 'object') return '未设置频率';
  if (cadence.type === 'cron' && cadence.expression) {
    return `Cron · ${cadence.expression}`;
  }
  if (cadence.type === 'every' && Number.isFinite(cadence.everyMs)) {
    const ms = Number(cadence.everyMs);
    if (ms >= 86_400_000 && ms % 86_400_000 === 0) return `每 ${ms / 86_400_000} 天`;
    if (ms >= 3_600_000 && ms % 3_600_000 === 0) return `每 ${ms / 3_600_000} 小时`;
    if (ms >= 60_000 && ms % 60_000 === 0) return `每 ${ms / 60_000} 分钟`;
    if (ms >= 1_000) return `每 ${Math.round(ms / 1_000)} 秒`;
    return `每 ${ms} ms`;
  }
  return '自定义计划';
}

/**
 * Map schedule or loop status to Chinese label and tone class.
 * @param {string | null | undefined} status
 * @returns {{ label: string, tone: 'ok' | 'warn' | 'err' | 'muted' }}
 */
export function automationStatusBadge(status) {
  switch (status) {
    case 'active':
      return { label: '已启用', tone: 'ok' };
    case 'running':
      return { label: '执行中', tone: 'ok' };
    case 'paused':
      return { label: '已暂停', tone: 'warn' };
    case 'succeeded':
    case 'completed':
      return { label: '已完成', tone: 'muted' };
    case 'failed':
      return { label: '失败', tone: 'err' };
    case 'stopped':
      return { label: '已停止', tone: 'muted' };
    default:
      return { label: status || '未知', tone: 'muted' };
  }
}

/**
 * Format an ISO timestamp into a compact mobile-friendly string.
 * @param {string | null | undefined} iso
 * @returns {string}
 */
export function formatAutomationTime(iso) {
  if (!iso) return '—';
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return String(iso);
  const mm = String(date.getMonth() + 1).padStart(2, '0');
  const dd = String(date.getDate()).padStart(2, '0');
  const hh = String(date.getHours()).padStart(2, '0');
  const min = String(date.getMinutes()).padStart(2, '0');
  return `${mm}-${dd} ${hh}:${min}`;
}

/**
 * Parse a user-entered schedule interval ("5m", "1h", "30s", or a cron expression)
 * into a protocol ScheduleCadence object.
 * @param {string} raw
 * @returns {{ type: 'every', everyMs: number } | { type: 'cron', expression: string } | null}
 */
export function parseCadenceInput(raw) {
  const trimmed = String(raw || '').trim();
  if (!trimmed) return null;
  const intervalMatch = trimmed.match(/^(\d+)\s*(s|m|h|d)$/i);
  if (intervalMatch) {
    const amount = Number(intervalMatch[1]);
    if (!Number.isFinite(amount) || amount <= 0) return null;
    const unit = intervalMatch[2].toLowerCase();
    const mult = unit === 's' ? 1_000 : unit === 'm' ? 60_000 : unit === 'h' ? 3_600_000 : 86_400_000;
    const everyMs = amount * mult;
    return Number.isSafeInteger(everyMs) ? { type: 'every', everyMs } : null;
  }
  if (trimmed.split(/\s+/).length === 5) {
    return { type: 'cron', expression: trimmed };
  }
  return null;
}

/**
 * Format a schedule run log entry into a concise display object.
 * @param {Record<string, any>} run
 */
export function formatScheduleRun(run) {
  return {
    id: String(run?.id || ''),
    status: automationStatusBadge(run?.status),
    startedAt: formatAutomationTime(run?.startedAt || run?.scheduledFor),
    endedAt: run?.endedAt ? formatAutomationTime(run.endedAt) : '',
    output: typeof run?.output === 'string' ? run.output : '',
    error: typeof run?.error === 'string' ? run.error : '',
  };
}

/**
 * Format a loop log entry into a concise display line.
 * @param {Record<string, any>} entry
 */
export function formatLoopLogEntry(entry) {
  const time = formatAutomationTime(entry?.timestamp);
  const iter = entry?.iteration != null ? `#${entry.iteration}` : '';
  const source = entry?.source || 'loop';
  return {
    seq: Number(entry?.seq || 0),
    meta: [time, iter, source].filter(Boolean).join(' · '),
    level: entry?.level === 'error' ? 'error' : 'info',
    text: String(entry?.text || ''),
  };
}
