// Next-prompt suggestion controller for Mobile Web composer.
// Pure state machine with injectable timers and RPC fetcher so unit tests run
// deterministically without a browser DOM.

export const NEXT_PROMPT_DEBOUNCE_MS = 180;

const TURN_EVENT_TYPES = new Set([
  'turn/start',
  'turn/end',
  'user/message',
  'assistant/message',
]);

const IGNORABLE_AUDIT_TYPES = new Set([
  'conversation/next-prompt-request',
]);

/**
 * Check whether the session's composer is plugin-managed (`presentation.composer === 'managed'`).
 * @param {any} row
 * @param {any} [sessionValues]
 * @returns {boolean}
 */
export function isManagedComposer(row, sessionValues) {
  const values = sessionValues && typeof sessionValues === 'object' ? sessionValues : null;
  const rowValues = row?.projections?.values && typeof row.projections.values === 'object'
    ? row.projections.values : null;
  const candidates = [
    values?.presentation?.composer,
    values?.sessionListMetadata?.presentation?.composer,
    rowValues?.presentation?.composer,
    rowValues?.sessionListMetadata?.presentation?.composer,
    row?.presentation?.composer,
  ];
  return candidates.some((value) => value === 'managed');
}

/**
 * Derive a stable turn sequence marker from loaded session events, ignoring
 * audit-only events like `conversation/next-prompt-request` so logging a
 * next-prompt request never invalidates its own cache entry.
 * @param {readonly any[]} events
 * @returns {number}
 */
export function turnSeqFromEvents(events) {
  if (!Array.isArray(events) || events.length === 0) return 0;
  let fallbackSeq = 0;
  for (let i = events.length - 1; i >= 0; i -= 1) {
    const entry = events[i];
    const ev = entry?.event && typeof entry.event === 'object' ? entry.event : entry;
    const type = typeof ev?.type === 'string' ? ev.type : '';
    const seq = Number.isInteger(ev?.seq) ? ev.seq : null;
    if (IGNORABLE_AUDIT_TYPES.has(type)) continue;
    if (seq !== null && TURN_EVENT_TYPES.has(type)) return seq;
    if (seq !== null && fallbackSeq === 0) fallbackSeq = seq;
  }
  return fallbackSeq || events.length;
}

/**
 * @param {string} sessionId
 * @param {number} seq
 */
function settledKey(sessionId, seq) {
  return `${sessionId}:${seq}`;
}

/**
 * @typedef {{
 *   sessionId: string,
 *   epoch: number,
 *   client: any,
 *   enabled: boolean,
 *   running: boolean,
 *   eligible: boolean,
 *   draftBlank: boolean,
 *   sourceSeq: number,
 * }} NextPromptSnapshot
 */

/**
 * @typedef {{
 *   sessionId: string,
 *   seq: number,
 *   text: string,
 * }} VisibleNextPrompt
 */

/**
 * @param {{
 *   fetchNextPrompt: (client: any, sessionId: string) => Promise<any>,
 *   onUpdate: () => void,
 *   debounceMs?: number,
 *   setTimer?: (fn: () => void, ms: number) => any,
 *   clearTimer?: (id: any) => void,
 * }} options
 */
export function createNextPromptController({
  fetchNextPrompt,
  onUpdate,
  debounceMs = NEXT_PROMPT_DEBOUNCE_MS,
  setTimer = setTimeout,
  clearTimer = clearTimeout,
}) {
  /** @type {Map<string, { sessionId: string, seq: number, text: string, sourceSeq: number }>} */
  const cache = new Map();
  /** @type {Set<string>} */
  const settled = new Set();
  /** @type {{ timerId: any, sessionId: string, epoch: number, sourceSeq: number } | null} */
  let pendingTimer = null;
  /** @type {{ sessionId: string, epoch: number, sourceSeq: number } | null} */
  let inflight = null;
  /** @type {NextPromptSnapshot | null} */
  let latestSnapshot = null;

  function cancelTimer() {
    if (pendingTimer !== null) {
      clearTimer(pendingTimer.timerId);
      pendingTimer = null;
    }
  }

  /** @param {string} sessionId @param {number} seq */
  function markSettled(sessionId, seq) {
    if (!sessionId) return;
    settled.add(settledKey(sessionId, seq));
    cancelTimer();
  }

  /**
   * @param {{ sessionId: string, epoch: number, sourceSeq: number } | null} ref
   * @param {string} sessionId
   * @param {number} epoch
   * @param {number} sourceSeq
   */
  function matchesRef(ref, sessionId, epoch, sourceSeq) {
    return Boolean(ref && ref.sessionId === sessionId && ref.epoch === epoch && ref.sourceSeq === sourceSeq);
  }

  /**
   * @param {NextPromptSnapshot | null} snap
   * @param {string} sessionId
   * @param {number} epoch
   * @param {number} sourceSeq
   */
  function snapshotStillValid(snap, sessionId, epoch, sourceSeq) {
    return Boolean(
      snap
      && snap.sessionId === sessionId
      && snap.epoch === epoch
      && snap.sourceSeq === sourceSeq
      && !snap.running,
    );
  }

  /**
   * @param {string} sessionId
   * @param {number} epoch
   * @param {number} sourceSeq
   */
  function scheduleFetch(sessionId, epoch, sourceSeq) {
    if (matchesRef(pendingTimer, sessionId, epoch, sourceSeq) || matchesRef(inflight, sessionId, epoch, sourceSeq)) {
      return;
    }
    cancelTimer();
    const scheduled = { sessionId, epoch, sourceSeq, timerId: null };
    scheduled.timerId = setTimer(() => {
      if (pendingTimer !== scheduled) return;
      pendingTimer = null;
      const snap = latestSnapshot;
      if (!snapshotStillValid(snap, sessionId, epoch, sourceSeq) || !snap?.enabled || !snap.eligible || !snap.draftBlank || !snap.client) {
        return;
      }
      const requestRef = { sessionId, epoch, sourceSeq };
      inflight = requestRef;
      new Promise((resolve) => { resolve(fetchNextPrompt(snap.client, sessionId)); })
        .then((result) => {
          if (inflight === requestRef) inflight = null;
          const after = latestSnapshot;
          if (!snapshotStillValid(after, sessionId, epoch, sourceSeq)) return;
          const rawText = typeof result?.text === 'string' ? result.text.trim() : '';
          const seq = Number.isInteger(result?.seq) ? result.seq : sourceSeq;
          cache.set(sessionId, { sessionId, seq, text: rawText, sourceSeq });
          if (rawText && after?.enabled && after.eligible && after.draftBlank && !settled.has(settledKey(sessionId, seq))) {
            onUpdate();
          }
        })
        .catch(() => {
          if (inflight === requestRef) inflight = null;
          if (snapshotStillValid(latestSnapshot, sessionId, epoch, sourceSeq)) {
            cache.set(sessionId, { sessionId, seq: sourceSeq, text: '', sourceSeq });
          }
        });
    }, debounceMs);
    pendingTimer = scheduled;
  }

  /**
   * Synchronize controller state with the current composer snapshot and return
   * the suggestion that should currently be rendered (or `null`).
   * @param {NextPromptSnapshot} snapshot
   * @returns {VisibleNextPrompt | null}
   */
  function sync(snapshot) {
    latestSnapshot = snapshot;
    const { sessionId, epoch, client, enabled, running, eligible, draftBlank, sourceSeq } = snapshot;

    if (!sessionId || !client) {
      cancelTimer();
      inflight = null;
      return null;
    }
    if (running) {
      cancelTimer();
      cache.delete(sessionId);
      if (inflight?.sessionId === sessionId) inflight = null;
      return null;
    }
    if (!enabled) {
      cancelTimer();
      return null;
    }

    const cached = cache.get(sessionId);
    if (cached && cached.sourceSeq !== sourceSeq) cache.delete(sessionId);
    if (!eligible || !draftBlank) {
      cancelTimer();
      return null;
    }

    const current = cache.get(sessionId);
    if (current && current.sourceSeq === sourceSeq) {
      cancelTimer();
      if (!current.text || settled.has(settledKey(sessionId, current.seq))) return null;
      return { sessionId: current.sessionId, seq: current.seq, text: current.text };
    }

    scheduleFetch(sessionId, epoch, sourceSeq);
    return null;
  }

  /** @param {string} sessionId @param {number} seq */
  function accept(sessionId, seq) {
    markSettled(sessionId, seq);
  }

  /** @param {string} sessionId @param {number} seq */
  function dismiss(sessionId, seq) {
    markSettled(sessionId, seq);
  }

  /** @param {boolean} enabled */
  function setEnabled(enabled) {
    if (!enabled) {
      cancelTimer();
      return;
    }
    for (const [sid, entry] of cache.entries()) {
      if (!entry.text) cache.delete(sid);
    }
  }

  function reset() {
    cancelTimer();
    inflight = null;
    latestSnapshot = null;
    cache.clear();
    settled.clear();
  }

  return { sync, accept, dismiss, setEnabled, reset };
}
