'use strict';

/**
 * Single-flight `RuntimeWakeCoordinator` keyed by `(targetKey, generationId)` with
 * monotonic `operationSeq` per target.
 *
 * Invariants:
 * - `probe(ctx)` is strictly `intent: 'passive'` (zero wake; never occupies or upgrades
 *   into the interactive wake slot).
 * - `ensureAwake(ctx)` is strictly `intent: 'interactive'` and shares ONE in-flight
 *   space-level wake Promise across concurrent callers for the same
 *   `(targetKey, generationId)`.
 * - Per-session readiness verification stays strictly per-caller / per-session
 *   (never cached or shared across sessions).
 * - Cancelling a single waiter's `AbortSignal` rejects ONLY that waiter; the shared
 *   wake continues uninterrupted for other active waiters. ONLY
 *   `invalidate(targetKey, generationId?)` (logout / removal / generation bump)
 *   or `dispose()` aborts the shared wake.
 * - Monotonic `operationSeq` prevents a late `passive` probe with a lower seq from
 *   overwriting newer `Active` state or negotiated `capabilities`.
 * - Default deadline budget is `65_000ms` (>= `60_000ms` `ensureRuntimeAwake` HTTP window).
 */

const { createCloudError } = require('../../crypto-envelope');
const { waitForCloudReadiness } = require('./runtime-readiness');

const DEFAULT_WAKE_DEADLINE_MS = 65_000;

/** @param {string} targetKey @param {number} generationId */
function slotKeyOf(targetKey, generationId) {
  return `${targetKey}\0${generationId}`;
}

/** @param {AbortSignal} signal @returns {Error} */
function abortReasonOf(signal) {
  if (signal.reason instanceof Error && 'code' in signal.reason && typeof signal.reason.code === 'string') {
    return signal.reason;
  }
  if (signal.reason instanceof Error) {
    return createCloudError('WAIT_ABORTED', signal.reason.message || 'Readiness wait cancelled by caller');
  }
  if (signal.reason !== undefined) return createCloudError('WAIT_ABORTED', String(signal.reason));
  return createCloudError('WAIT_ABORTED', 'Readiness wait cancelled by caller');
}

/**
 * Race a shared Promise against an individual caller's `AbortSignal` without
 * cancelling the underlying shared operation.
 * @template T
 * @param {Promise<T>} promise
 * @param {AbortSignal | undefined} signal
 * @returns {Promise<T>}
 */
function raceWithCallerSignal(promise, signal) {
  if (!signal) return promise;
  if (signal.aborted) return Promise.reject(abortReasonOf(signal));
  return new Promise((resolve, reject) => {
    const onAbort = () => reject(abortReasonOf(signal));
    signal.addEventListener('abort', onAbort, { once: true });
    promise.then(
      (value) => {
        signal.removeEventListener('abort', onAbort);
        resolve(value);
      },
      (err) => {
        signal.removeEventListener('abort', onAbort);
        reject(err);
      },
    );
  });
}

/**
 * @template T
 * @typedef {object} WakeSlot
 * @property {string} targetKey
 * @property {number} generationId
 * @property {number} seq
 * @property {AbortController} controller
 * @property {Promise<T>} promise
 * @property {boolean} invalidated
 * @property {Set<(info: { attempt: number, state: string, reasonCode: string, elapsedMs: number }) => void>} progressListeners
 */

/**
 * @typedef {object} RuntimeWakeCoordinatorOptions
 * @property {number} [deadlineMs]
 * @property {() => number} [now]
 */

/**
 * Create a main-process single-flight `RuntimeWakeCoordinator`.
 * @param {RuntimeWakeCoordinatorOptions} [options]
 */
function createRuntimeWakeCoordinator(options = {}) {
  const defaultDeadlineMs = options.deadlineMs ?? DEFAULT_WAKE_DEADLINE_MS;
  const defaultNow = options.now ?? Date.now;

  /** @type {Map<string, number>} */
  const issuedSeq = new Map();
  /** @type {Map<string, number>} */
  const committedSeq = new Map();
  /** @type {Set<string>} */
  const invalidatedSlots = new Set();
  /** @type {Map<string, WakeSlot<any>>} */
  const activeWakes = new Map();
  /** @type {Map<string, Set<AbortController>>} */
  const activeVerifyControllers = new Map();
  let disposed = false;

  /**
   * Allocate the next monotonic `operationSeq` for `targetKey`.
   * @param {string} targetKey
   * @returns {number}
   */
  function nextSeq(targetKey) {
    const next = (issuedSeq.get(targetKey) ?? 0) + 1;
    issuedSeq.set(targetKey, next);
    return next;
  }

  /**
   * Return the highest issued sequence number for `targetKey`.
   * @param {string} targetKey
   * @returns {number}
   */
  function getSeq(targetKey) {
    return issuedSeq.get(targetKey) ?? 0;
  }

  /**
   * True when `(targetKey, generationId, seq)` is still fresh enough to commit
   * state and negotiated capabilities without regressing a newer wake or
   * invalidated generation.
   * @param {string} targetKey
   * @param {number} generationId
   * @param {number} seq
   * @returns {boolean}
   */
  function canCommit(targetKey, generationId, seq) {
    if (disposed) return false;
    if (!Number.isSafeInteger(seq) || seq <= 0) return false;
    const key = slotKeyOf(targetKey, generationId);
    if (invalidatedSlots.has(key)) return false;
    const floor = committedSeq.get(targetKey) ?? 0;
    if (seq < floor) return false;
    const active = activeWakes.get(key);
    if (active && seq < active.seq) return false;
    return true;
  }

  /**
   * Atomically test and advance `committedSeq` for `targetKey`.
   * @param {string} targetKey
   * @param {number} generationId
   * @param {number} seq
   * @returns {boolean}
   */
  function commit(targetKey, generationId, seq) {
    if (!canCommit(targetKey, generationId, seq)) return false;
    const prev = committedSeq.get(targetKey) ?? 0;
    if (seq > prev) committedSeq.set(targetKey, seq);
    return true;
  }

  /** @param {string} key @param {Error} reason */
  function abortVerifyControllers(key, reason) {
    const set = activeVerifyControllers.get(key);
    if (!set) return;
    activeVerifyControllers.delete(key);
    for (const ac of [...set]) ac.abort(reason);
  }

  /** @param {WakeSlot<any>} slot @param {Error} reason */
  function abortSlot(slot, reason) {
    const key = slotKeyOf(slot.targetKey, slot.generationId);
    slot.invalidated = true;
    invalidatedSlots.add(key);
    if (activeWakes.get(key) === slot) activeWakes.delete(key);
    slot.controller.abort(reason);
    abortVerifyControllers(key, reason);
  }

  /**
   * Invalidate a target (or a specific `(targetKey, generationId)` generation).
   * Aborts the shared wake for the invalidated generation(s) and advances the
   * commit floor so late in-flight passive probes cannot overwrite state.
   * @param {string} targetKey
   * @param {number} [generationId]
   * @param {Error} [reason]
   */
  function invalidate(targetKey, generationId, reason) {
    const err = reason ?? createCloudError('CONNECTION_CHANGED', 'Target generation invalidated');
    if (generationId !== undefined) {
      const key = slotKeyOf(targetKey, generationId);
      invalidatedSlots.add(key);
      const slot = activeWakes.get(key);
      if (slot) abortSlot(slot, err);
      abortVerifyControllers(key, err);
      return;
    }
    const floor = nextSeq(targetKey);
    committedSeq.set(targetKey, floor);
    for (const [key, slot] of [...activeWakes.entries()]) {
      if (slot.targetKey === targetKey) abortSlot(slot, err);
      else if (key.startsWith(`${targetKey}\0`)) activeWakes.delete(key);
    }
    for (const key of [...activeVerifyControllers.keys()]) {
      if (key.startsWith(`${targetKey}\0`)) abortVerifyControllers(key, err);
    }
  }

  /**
   * Passive zero-wake readiness probe. Never shares or occupies the interactive
   * wake slot, and never invokes any wake side effect.
   * @template T
   * @param {{
   *   targetKey: string,
   *   generationId: number,
   *   sessionId?: string,
   *   probe: (signal?: AbortSignal) => Promise<T>,
   *   signal?: AbortSignal,
   * }} ctx
   * @returns {Promise<{ result: T, seq: number, intent: 'passive', coalesced: false, committed: boolean }>}
   */
  async function probe(ctx) {
    if (ctx.signal?.aborted) throw abortReasonOf(ctx.signal);
    const { targetKey, generationId } = ctx;
    const key = slotKeyOf(targetKey, generationId);
    const startedDuringWake = activeWakes.has(key);
    const seq = nextSeq(targetKey);
    const result = await ctx.probe(ctx.signal);
    // Never let a passive probe started before/during an interactive wake
    // advance `committedSeq` or overwrite the wake's `Active` result.
    const committed = !startedDuringWake && !activeWakes.has(key) && commit(targetKey, generationId, seq);
    return { result, seq, intent: 'passive', coalesced: false, committed };
  }

  /** @param {WakeSlot<any>} slot @param {string} key */
  function assertSlotLive(slot, key) {
    if (slot.invalidated || invalidatedSlots.has(key) || disposed) {
      throw createCloudError('CONNECTION_CHANGED', 'Target generation invalidated');
    }
  }

  /**
   * Run per-caller session verification with the combined invalidation + caller signal.
   * @template S
   * @param {WakeSlot<any>} slot @param {string} key
   * @param {((signal?: AbortSignal) => Promise<S>) | undefined} verifySession
   * @param {string | undefined} sessionId @param {AbortSignal | undefined} callerSignal
   * @returns {Promise<S | null>}
   */
  async function verifyPerCaller(slot, key, verifySession, sessionId, callerSignal) {
    if (!sessionId || typeof verifySession !== 'function') return null;
    assertSlotLive(slot, key);
    const verifyAc = new AbortController();
    let set = activeVerifyControllers.get(key);
    if (!set) { set = new Set(); activeVerifyControllers.set(key, set); }
    set.add(verifyAc);
    const signals = [slot.controller.signal, verifyAc.signal, ...(callerSignal ? [callerSignal] : [])];
    try {
      const sessionResult = await verifySession(AbortSignal.any(signals));
      assertSlotLive(slot, key);
      if (callerSignal?.aborted) throw abortReasonOf(callerSignal);
      return sessionResult;
    } finally {
      const cur = activeVerifyControllers.get(key);
      if (cur) { cur.delete(verifyAc); if (cur.size === 0) activeVerifyControllers.delete(key); }
    }
  }

  /**
   * Interactive single-flight wake for `(targetKey, generationId)`.
   * Concurrent callers coalesce onto ONE shared space-level wake Promise; each
   * caller races its own `signal` independently and runs `verifySession`
   * strictly per-caller / per-session (never cached across sessions).
   * @template {{ state?: unknown, reasonCode?: unknown, compatible?: unknown, modelCatalogReady?: unknown }} T
   * @template [S=T]
   * @param {{
   *   targetKey: string,
   *   generationId: number,
   *   sessionId?: string,
   *   probe: (signal?: AbortSignal) => Promise<T>,
   *   probeStatus?: (signal?: AbortSignal) => Promise<{ state?: unknown }>,
   *   inspectEmptyCatalog?: (signal?: AbortSignal) => Promise<{ empty: boolean, reasonCode?: string } | null>,
   *   syncEmptyCatalog?: (signal?: AbortSignal) => Promise<boolean>,
   *   wake: (signal?: AbortSignal) => Promise<unknown>,
   *   verifySession?: (signal?: AbortSignal) => Promise<S>,
   *   signal?: AbortSignal,
   *   deadlineMs?: number,
   *   initialDelayMs?: number,
   *   maxDelayMs?: number,
   *   backoffFactor?: number,
   *   maxRechecks?: number,
   *   now?: () => number,
   *   onProgress?: (info: { attempt: number, state: string, reasonCode: string, elapsedMs: number }) => void,
   * }} ctx
   * @returns {Promise<{ result: T | S, spaceResult: T, sessionResult: S | null, seq: number, intent: 'interactive', coalesced: boolean, committed: boolean }>}
   */
  async function ensureAwake(ctx) {
    if (ctx.signal?.aborted) throw abortReasonOf(ctx.signal);
    const { targetKey, generationId } = ctx;
    const key = slotKeyOf(targetKey, generationId);
    if (disposed || invalidatedSlots.has(key)) throw createCloudError('CONNECTION_CHANGED', 'Target generation invalidated');

    let slot = /** @type {WakeSlot<T> | undefined} */ (activeWakes.get(key));
    const coalesced = Boolean(slot);
    if (!slot) {
      const controller = new AbortController();
      /** @type {WakeSlot<T>} */
      const created = {
        targetKey, generationId, seq: nextSeq(targetKey), controller, invalidated: false,
        progressListeners: new Set(),
        promise: /** @type {Promise<T>} */ (/** @type {unknown} */ (null)),
      };
      if (typeof ctx.onProgress === 'function') created.progressListeners.add(ctx.onProgress);
      created.promise = waitForCloudReadiness({
        signal: controller.signal,
        probe: () => ctx.probe(controller.signal),
        probeStatus: ctx.probeStatus ? () => ctx.probeStatus?.(controller.signal) ?? Promise.resolve({}) : undefined,
        inspectEmptyCatalog: ctx.inspectEmptyCatalog
          ? () => ctx.inspectEmptyCatalog?.(controller.signal) ?? Promise.resolve(null)
          : undefined,
        syncEmptyCatalog: ctx.syncEmptyCatalog
          ? () => ctx.syncEmptyCatalog?.(controller.signal) ?? Promise.resolve(false)
          : undefined,
        wake: () => ctx.wake(controller.signal),
        deadlineMs: ctx.deadlineMs ?? defaultDeadlineMs,
        initialDelayMs: ctx.initialDelayMs, maxDelayMs: ctx.maxDelayMs,
        backoffFactor: ctx.backoffFactor, maxRechecks: ctx.maxRechecks,
        now: ctx.now ?? defaultNow,
        onProgress: (info) => {
          for (const listener of [...created.progressListeners]) {
            try { listener(info); } catch { /* isolate progress listener errors */ }
          }
        },
      }).finally(() => { if (activeWakes.get(key) === created) activeWakes.delete(key); });
      activeWakes.set(key, created);
      slot = created;
    } else if (typeof ctx.onProgress === 'function') {
      slot.progressListeners.add(ctx.onProgress);
    }

    let spaceResult;
    try {
      spaceResult = await raceWithCallerSignal(slot.promise, ctx.signal);
    } finally {
      if (typeof ctx.onProgress === 'function') slot.progressListeners.delete(ctx.onProgress);
    }
    assertSlotLive(slot, key);
    const sessionResult = spaceResult?.state === 'ready'
      ? await verifyPerCaller(slot, key, ctx.verifySession, ctx.sessionId, ctx.signal)
      : null;
    // Commit with a fresh seq if this wake is still valid so a concurrent
    // passive probe cannot block the wake from committing Active/capabilities.
    const commitSeq = Math.max(slot.seq, nextSeq(targetKey));
    const committed = commit(targetKey, generationId, commitSeq);
    return { result: sessionResult ?? spaceResult, spaceResult, sessionResult, seq: commitSeq, intent: 'interactive', coalesced, committed };
  }

  function dispose() {
    disposed = true;
    const err = createCloudError('CONNECTION_CHANGED', 'RuntimeWakeCoordinator disposed');
    for (const slot of [...activeWakes.values()]) abortSlot(slot, err);
    activeWakes.clear();
    for (const key of [...activeVerifyControllers.keys()]) abortVerifyControllers(key, err);
  }

  return {
    DEFAULT_WAKE_DEADLINE_MS,
    probe,
    ensureAwake,
    invalidate,
    nextSeq,
    getSeq,
    canCommit,
    commit,
    isWaking: (/** @type {string} */ targetKey, /** @type {number} */ generationId) => activeWakes.has(slotKeyOf(targetKey, generationId)),
    getActiveWakeCount: () => activeWakes.size,
    dispose,
  };
}

module.exports = {
  DEFAULT_WAKE_DEADLINE_MS,
  createRuntimeWakeCoordinator,
};
