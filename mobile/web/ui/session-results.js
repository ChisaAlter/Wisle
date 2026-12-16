/** Per-host reading state. Keep the previous snapshot across a reconnect, never across space changes. */
export function createSessionResults() {
  let initialized = false;
  /** @type {Map<string, {turn: number, manual: boolean, hasReply: boolean}>} */
  let records = new Map();
  /** @type {Set<string>} */
  const unread = new Set();

  /**
   * @param {any} payload
   * @param {(id: string, label: string) => void} onChange
   */
  function apply(payload, onChange) {
    const baseline = payload.type === 'host/session-status-baseline';
    const rows = baseline ? payload.items : [payload.state];
    if (!Array.isArray(rows)) return;
    const previous = records;
    if (baseline) {
      records = new Map();
      unread.clear();
    }
    for (const row of rows) {
      if (!validRecord(row)) continue;
      const id = row.sessionId;
      const turn = row.completedTurn;
      const prior = previous.get(id) ?? { turn: 0, hasReply: false };
      const before = prior.turn;
      if (!baseline && turn < before) continue;
      const manual = row.manualUnread === true;
      const hasReply = turn > (row.readTurn ?? 0);
      records.set(id, { turn, manual, hasReply });
      if (manual || hasReply) unread.add(id);
      else unread.delete(id);
      if (hasReply && (!baseline || initialized) && turn > before) onChange(id, resultLabel(row));
      else if (!hasReply && prior.hasReply) onChange(id, '');
    }
    if (baseline) dismissRemoved(previous, onChange);
    initialized = true;
  }

  /** @param {Map<string, {hasReply: boolean}>} previous @param {(id: string, label: string) => void} onChange */
  function dismissRemoved(previous, onChange) {
    for (const [id, record] of previous) if (record.hasReply && !records.has(id)) onChange(id, '');
  }

  /** @param {string} id */
  function acknowledgeableTurn(id) {
    const record = records.get(id);
    return record && unread.has(id) && !record.manual ? record.turn : 0;
  }

  return { apply, unread, acknowledgeableTurn };
}

/** @param {any} row */
function validRecord(row) {
  return typeof row?.sessionId === 'string' && row.sessionId.length > 0
    && Number.isSafeInteger(row.completedTurn) && row.completedTurn >= 0;
}

/** @param {any} row */
function resultLabel(row) {
  if (row.failed) return '执行失败';
  switch (row.endKind) {
    case 'aborted': return '已停止';
    case 'interrupted': return '执行中断';
    case 'blocked': return '执行受阻';
    case 'max-tokens': return '已达输出上限';
    case 'completed': case undefined: case '': return '本轮已完成';
    default: return '本轮未完成';
  }
}
