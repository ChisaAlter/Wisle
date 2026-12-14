// Incremental event folder + turn grouper with closed-turn checkpointing.
// Extracted from fold.js to keep fold.js focused and under the max-lines limit.

/**
 * @param {any} rows
 * @param {Map<string, any>} toolRows
 * @param {any} event
 * @param {any} data
 * @param {any} entry
 * @param {any} currentTurn
 */
export function applyToolCallEvent(rows, toolRows, event, data, entry, currentTurn) {
  const callId = String(data.callId || event.seq);
  const nextArgsRaw = typeof data.arguments === 'string'
    ? data.arguments
    : (data.arguments == null ? '' : JSON.stringify(data.arguments));
  const existing = toolRows.get(callId);
  if (existing) {
    if (typeof data.argumentsDelta === 'string') existing.call.argsRaw += data.argumentsDelta;
    else if (nextArgsRaw) existing.call.argsRaw = nextArgsRaw;
    if (data.name) {
      existing.call.name = String(data.name);
      existing.text = existing.call.name;
    }
    return { type: event.type, callId };
  }
  const call = {
    callId,
    name: String(data.name || ''),
    argsRaw: typeof data.argumentsDelta === 'string' ? data.argumentsDelta : nextArgsRaw,
    result: null,
    interrupted: false,
    time: event.time,
  };
  const row = {
    id: callId,
    role: 'tool',
    text: call.name,
    card: entry.view?.view?.card || call.name || 'tool',
    detail: null,
    call,
    turn: currentTurn,
  };
  toolRows.set(callId, row);
  rows.push(row);
  return { type: event.type, callId };
}

/** @param {any} data @param {any} block */
function confirmedCardResult(data, block) {
  const source = data.message?.source;
  return block?.type === 'tool-result' && (!source?.name || source.name === 'render_ui')
    && (!source?.callId || !data.callId || source.callId === data.callId)
    && !data.isError && !data.result?.isError && !data.result?.error && !data.error;
}

/** @param {any} data */
function toolResultOf(data) {
  const block = Array.isArray(data.message?.content) ? data.message.content[0] : null;
  const content = Array.isArray(block?.content) ? block.content : [];
  const meta = [data.meta, block?.meta, data.result?.meta].find(value => value && typeof value === 'object');
  return {
    content, isError: block?.isError === true,
    ...(data.error && typeof data.error === 'object' ? { error: data.error } : {}),
    ...(meta ? { meta } : {}),
    ...(meta?.whaleUi ? { confirmed: confirmedCardResult(data, block) } : {}),
  };
}

/**
 * @param {any} rows
 * @param {Map<string, any>} toolRows
 * @param {any} event
 * @param {any} data
 * @param {any} currentTurn
 */
export function applyToolResultEvent(rows, toolRows, event, data, currentTurn) {
  const callId = String(data.message?.source?.callId || data.callId || '');
  const row = toolRows.get(callId);
  const result = toolResultOf(data);
  if (row) {
    // A late result cannot reverse an interrupted or already settled card call.
    if (row.call.name === 'render_ui' && (row.call.interrupted || row.call.result !== null)) {
      return { type: event.type, callId, matched: true };
    }
    row.call.result = result;
    row.call.resultTime = event.time;
    if (!row.call.name && data.message?.source?.name) {
      row.call.name = String(data.message.source.name);
      row.text = row.call.name;
    }
    return { type: event.type, callId, matched: true };
  }
  if (callId) {
    // Result whose call scrolled out of the loaded window: still a row.
    const name = String(data.message?.source?.name || (result.meta?.whaleUi ? 'render_ui' : ''));
    const call = { callId, name, argsRaw: '', result, interrupted: false };
    const orphan = { id: callId, role: 'tool', text: call.name, card: call.name || 'tool', detail: null, call, turn: currentTurn };
    toolRows.set(callId, orphan);
    rows.push(orphan);
  }
  return { type: event.type, callId, matched: false };
}

/**
 * @param {any} rows
 * @param {any} event
 * @param {any} currentTurn
 */
export function applyCompactionEvent(rows, event, currentTurn) {
  if (event.type === 'compaction/start') {
    rows.push({ id: `compaction-${event.seq}`, role: 'meta', text: '正在压缩上下文…', turn: currentTurn });
    return { type: event.type };
  }
  const last = rows[rows.length - 1];
  if (last?.role === 'meta' && last.text === '正在压缩上下文…') last.text = '上下文已压缩';
  else if (event.type === 'compaction/end') rows.push({ id: `compaction-${event.seq}`, role: 'meta', text: '上下文已压缩', turn: currentTurn });
  return { type: event.type };
}

/**
 * @param {any} entry
 * @param {(source: any) => boolean} isVisibleUserMessageSource
 */
function isCheckpointBoundaryEntry(entry, isVisibleUserMessageSource) {
  const event = entry?.event || entry;
  if (!event || typeof event.type !== 'string') return false;
  if (event.type === 'turn/start' || event.type === 'turn/started') return true;
  if (event.type === 'user/message') return isVisibleUserMessageSource(event.data?.source);
  return false;
}

/**
 * @param {any} entry
 * @param {any} tailAcc
 * @param {(source: any) => boolean} isVisibleUserMessageSource
 */
function canPromoteCheckpoint(entry, tailAcc, isVisibleUserMessageSource) {
  return isCheckpointBoundaryEntry(entry, isVisibleUserMessageSource)
    && tailAcc.rows.length > 0
    && !tailAcc.turnOpen
    && !tailAcc.hasPartial
    && tailAcc.unsettledToolCount === 0
    && tailAcc.rows[tailAcc.rows.length - 1]?.text !== '正在压缩上下文…';
}

/**
 * @param {any} res
 * @param {Set<string>} closedToolIds
 */
function needsFullToolFallback(res, closedToolIds) {
  return (res.type === 'tool/result' || res.type === 'tool/call')
    && Boolean(res.callId)
    && !res.matched
    && closedToolIds.has(res.callId);
}

/**
 * @param {{
 *   createFoldAccumulator: (opts?: { turn?: any, rowOffset?: number }) => any,
 *   groupTurns: (rows: any[], opts?: { running?: boolean | null }) => any[],
 *   isVisibleUserMessageSource: (source: any) => boolean,
 * }} deps
 */
export function createEventFolderWith({ createFoldAccumulator, groupTurns, isVisibleUserMessageSource }) {
  /** @type {any[] | null} */
  let prevEntriesRef = null;
  /** @type {any[]} */
  let prevSnapshot = [];
  let checkpointIndex = 0;
  /** @type {any} */
  let checkpointTurn = null;
  /** @type {any[]} */
  let baseRows = [];
  /** @type {any[]} */
  let baseGroupedRows = [];
  /** @type {Set<string>} */
  let closedToolIds = new Set();
  let tailAcc = createFoldAccumulator();
  let cursor = 0;
  /** @type {any[]} */
  let lastRows = [];
  /** @type {boolean | null | undefined} */
  let lastGroupedRunning = undefined;
  /** @type {any[]} */
  let lastGroupedRows = [];

  const resetAll = () => {
    prevEntriesRef = null;
    prevSnapshot = [];
    checkpointIndex = 0;
    checkpointTurn = null;
    baseRows = [];
    baseGroupedRows = [];
    closedToolIds = new Set();
    tailAcc = createFoldAccumulator();
    cursor = 0;
    lastRows = [];
    lastGroupedRunning = undefined;
    lastGroupedRows = [];
  };

  /**
   * @param {any[]} list
   * @param {number} count
   */
  const prefixMatches = (list, count) => {
    if (list.length < count) return false;
    for (let i = 0; i < count; i += 1) {
      if (list[i] !== prevSnapshot[i]) return false;
    }
    return true;
  };

  /** @param {number} atIndex */
  const promoteCheckpoint = (atIndex) => {
    const finalized = tailAcc.materialize({ cloneRows: true });
    for (const row of finalized) baseRows.push(row);
    const grouped = groupTurns(finalized, { running: false });
    for (const row of grouped) baseGroupedRows.push(row);
    for (const callId of tailAcc.toolRows.keys()) closedToolIds.add(callId);
    checkpointIndex = atIndex;
    checkpointTurn = tailAcc.turn;
    tailAcc = createFoldAccumulator({ turn: checkpointTurn, rowOffset: baseRows.length });
  };

  /** @param {any[]} list */
  const resolveSyncStart = (list) => {
    if (list === prevEntriesRef && list.length >= cursor) return cursor;
    if (cursor > 0 && prefixMatches(list, cursor)) return cursor;
    if (checkpointIndex > 0 && prefixMatches(list, checkpointIndex)) {
      tailAcc = createFoldAccumulator({ turn: checkpointTurn, rowOffset: baseRows.length });
      return checkpointIndex;
    }
    resetAll();
    return 0;
  };

  /** @param {any} entries */
  const sync = (entries) => {
    const list = Array.isArray(entries) ? entries : [];
    if (list === prevEntriesRef && list.length === cursor) return lastRows;

    const startIndex = resolveSyncStart(list);
    let fallback = false;
    for (let i = startIndex; i < list.length; i += 1) {
      const entry = list[i];
      if (canPromoteCheckpoint(entry, tailAcc, isVisibleUserMessageSource)) {
        promoteCheckpoint(i);
      }
      const res = tailAcc.step(entry);
      if (needsFullToolFallback(res, closedToolIds)) {
        fallback = true;
        break;
      }
    }

    if (fallback) {
      resetAll();
      for (let i = 0; i < list.length; i += 1) tailAcc.step(list[i]);
    }

    cursor = list.length;
    prevEntriesRef = list;
    prevSnapshot = list.slice();
    const tailFinal = tailAcc.materialize({ cloneRows: true });
    lastRows = baseRows.length ? [...baseRows, ...tailFinal] : tailFinal;
    lastGroupedRunning = undefined;
    return lastRows;
  };

  return {
    /** @param {any} entries */
    fold(entries) {
      return sync(entries);
    },
    /**
     * @param {any} entries
     * @param {{ running?: boolean | null }} [options]
     */
    foldAndGroup(entries, { running = null } = {}) {
      const list = Array.isArray(entries) ? entries : [];
      if (list === prevEntriesRef && list.length === cursor && lastGroupedRunning === running) {
        return lastGroupedRows;
      }
      sync(list);
      const tailFinal = baseRows.length ? lastRows.slice(baseRows.length) : lastRows;
      lastGroupedRunning = running;
      if (running === true && baseRows.length && !tailFinal.some((/** @type {any} */ row) => row.turn != null)) {
        lastGroupedRows = groupTurns(lastRows, { running });
        return lastGroupedRows;
      }
      const tailGrouped = groupTurns(tailFinal, { running });
      lastGroupedRows = baseGroupedRows.length ? [...baseGroupedRows, ...tailGrouped] : tailGrouped;
      return lastGroupedRows;
    },
    reset: resetAll,
  };
}
