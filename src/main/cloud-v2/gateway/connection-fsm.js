'use strict';

/**
 * Zed-style 6-state ConnectionState FSM with monotonic `generationId` gating
 * (Vibe Kanban invariant: stale timers, late callbacks, and old teardowns NEVER
 * evict or mutate a newer active connection generation) and bounded jittered
 * exponential backoff.
 */

const { createCloudError } = require('../../crypto-envelope');

/**
 * @type {Readonly<{
 *   IDLE: 'Idle',
 *   PROBING: 'Probing',
 *   WARMING: 'Warming',
 *   SLEEPING: 'Sleeping',
 *   CONNECTED: 'Connected',
 *   DEGRADED: 'Degraded',
 *   RECONNECTING: 'Reconnecting',
 *   DISCONNECTED: 'Disconnected',
 * }>}
 */
const CONNECTION_STATES = Object.freeze({
  IDLE: 'Idle',
  PROBING: 'Probing',
  WARMING: 'Warming',
  SLEEPING: 'Sleeping',
  CONNECTED: 'Connected',
  DEGRADED: 'Degraded',
  RECONNECTING: 'Reconnecting',
  DISCONNECTED: 'Disconnected',
});

/** @typedef {'Idle' | 'Probing' | 'Warming' | 'Sleeping' | 'Connected' | 'Degraded' | 'Reconnecting' | 'Disconnected'} ConnectionState */

/** @type {Readonly<Record<ConnectionState, ReadonlySet<ConnectionState>>>} */
const ALLOWED_TRANSITIONS = Object.freeze({
  Idle: new Set(/** @type {ConnectionState[]} */ (['Probing', 'Disconnected'])),
  Probing: new Set(/** @type {ConnectionState[]} */ (['Probing', 'Warming', 'Sleeping', 'Connected', 'Degraded', 'Reconnecting', 'Disconnected'])),
  Warming: new Set(/** @type {ConnectionState[]} */ (['Probing', 'Warming', 'Sleeping', 'Connected', 'Degraded', 'Reconnecting', 'Disconnected'])),
  Sleeping: new Set(/** @type {ConnectionState[]} */ (['Probing', 'Warming', 'Sleeping', 'Connected', 'Degraded', 'Reconnecting', 'Disconnected'])),
  Connected: new Set(/** @type {ConnectionState[]} */ (['Warming', 'Sleeping', 'Degraded', 'Reconnecting', 'Disconnected', 'Probing'])),
  Degraded: new Set(/** @type {ConnectionState[]} */ (['Connected', 'Warming', 'Sleeping', 'Probing', 'Reconnecting', 'Disconnected'])),
  Reconnecting: new Set(/** @type {ConnectionState[]} */ (['Probing', 'Warming', 'Sleeping', 'Connected', 'Degraded', 'Disconnected'])),
  Disconnected: new Set(/** @type {ConnectionState[]} */ (['Probing', 'Reconnecting', 'Idle'])),
});

const DEFAULT_BASE_BACKOFF_MS = 500;
const DEFAULT_MAX_BACKOFF_MS = 30000;
const DEFAULT_BACKOFF_FACTOR = 2;
const DEFAULT_JITTER_RATIO = 0.25;

/**
 * @typedef {object} BackoffOptions
 * @property {number} [baseMs]
 * @property {number} [maxMs]
 * @property {number} [factor]
 * @property {number} [jitterRatio]
 * @property {() => number} [random]
 *
 * @typedef {object} ConnectionTransitionEvent
 * @property {number} seq
 * @property {number} timestampMs
 * @property {string} targetKey
 * @property {number} generationId
 * @property {ConnectionState} fromState
 * @property {ConnectionState} toState
 * @property {string} reason
 * @property {number} attempt
 * @property {number | null} backoffMs
 * @property {string | null} errorCode
 *
 * @typedef {object} ConnectionFsmOptions
 * @property {string} targetKey
 * @property {BackoffOptions} [backoff]
 * @property {() => number} [now]
 * @property {(fn: () => void, delayMs: number) => ReturnType<typeof setTimeout>} [setTimer]
 * @property {(handle: ReturnType<typeof setTimeout>) => void} [clearTimer]
 */

/**
 * Compute bounded jittered exponential backoff delay in milliseconds.
 * Delay is clamped to `[0, maxMs]` with full-floor jitter in
 * `[raw * (1 - jitterRatio), raw]`.
 * @param {number} attempt - Zero-based retry attempt count
 * @param {BackoffOptions} [options]
 * @returns {number}
 */
function computeBackoffMs(attempt, options = {}) {
  const safeAttempt = Number.isFinite(attempt) && attempt > 0 ? Math.floor(attempt) : 0;
  const baseMs = Number.isFinite(options.baseMs) && /** @type {number} */ (options.baseMs) >= 0
    ? /** @type {number} */ (options.baseMs)
    : DEFAULT_BASE_BACKOFF_MS;
  const maxMs = Number.isFinite(options.maxMs) && /** @type {number} */ (options.maxMs) >= 0
    ? /** @type {number} */ (options.maxMs)
    : DEFAULT_MAX_BACKOFF_MS;
  const factor = Number.isFinite(options.factor) && /** @type {number} */ (options.factor) >= 1
    ? /** @type {number} */ (options.factor)
    : DEFAULT_BACKOFF_FACTOR;
  const jitterRatio = Number.isFinite(options.jitterRatio)
    ? Math.min(1, Math.max(0, /** @type {number} */ (options.jitterRatio)))
    : DEFAULT_JITTER_RATIO;
  const randomFn = typeof options.random === 'function' ? options.random : Math.random;

  if (maxMs === 0 || baseMs === 0) return 0;
  const uncapped = baseMs * (factor ** safeAttempt);
  const capped = Math.min(maxMs, Number.isFinite(uncapped) ? uncapped : maxMs);
  const rand = Math.min(1, Math.max(0, Number(randomFn()) || 0));
  const multiplier = (1 - jitterRatio) + (rand * jitterRatio);
  return Math.min(maxMs, Math.max(0, Math.round(capped * multiplier)));
}

/**
 * Create a 6-state `ConnectionState` FSM for a single `targetKey`.
 * @param {ConnectionFsmOptions} options
 */
function createConnectionFsm(options) {
  if (!options || typeof options.targetKey !== 'string' || !options.targetKey.trim()) {
    throw createCloudError('VALIDATION_ERROR', 'ConnectionFsm requires a non-empty targetKey');
  }
  const targetKey = options.targetKey.trim();
  const now = typeof options.now === 'function' ? options.now : () => Date.now();
  const setTimer = typeof options.setTimer === 'function' ? options.setTimer : setTimeout;
  const clearTimer = typeof options.clearTimer === 'function' ? options.clearTimer : clearTimeout;
  const backoffOpts = options.backoff || {};

  /** @type {ConnectionState} */
  let state = CONNECTION_STATES.IDLE;
  let currentGenId = 0;
  let attempt = 0;
  let seq = 0;
  /** @type {ReturnType<typeof setTimeout> | null} */
  let reconnectTimer = null;
  /** @type {number | null} */
  let reconnectTimerGenId = null;
  /** @type {Set<(event: ConnectionTransitionEvent) => void>} */
  const listeners = new Set();

  function cancelPendingTimer() {
    if (reconnectTimer !== null) {
      clearTimer(reconnectTimer);
      reconnectTimer = null;
      reconnectTimerGenId = null;
    }
  }

  /**
   * @param {ConnectionTransitionEvent} event
   */
  function emitTransition(event) {
    for (const listener of [...listeners]) {
      try {
        listener(event);
      } catch {
        // Isolate telemetry/UI listener errors so FSM state stays consistent.
      }
    }
  }

  /**
   * Assert that `state -> nextState` is permitted before mutating any FSM state.
   * @param {ConnectionState} nextState
   */
  function assertTransitionAllowed(nextState) {
    const allowed = ALLOWED_TRANSITIONS[state];
    if (!allowed || !allowed.has(nextState)) {
      throw createCloudError(
        'FSM_INVALID_TRANSITION',
        `Invalid ConnectionState transition for ${targetKey}: ${state} -> ${nextState}`,
        { fromState: state, toState: nextState, targetKey },
      );
    }
  }

  /**
   * Assert and perform a state transition on the active generation.
   * @param {ConnectionState} nextState
   * @param {{ genId?: number, reason?: string, errorCode?: string | null, backoffMs?: number | null }} [meta]
   * @returns {{ applied: true, event: ConnectionTransitionEvent } | { applied: false, stale: true, currentGenId: number }}
   */
  function transition(nextState, meta = {}) {
    if (meta.genId !== undefined && meta.genId !== currentGenId) {
      return { applied: false, stale: true, currentGenId };
    }
    assertTransitionAllowed(nextState);
    const fromState = state;
    if (nextState !== CONNECTION_STATES.RECONNECTING) {
      cancelPendingTimer();
    }
    if (nextState === CONNECTION_STATES.CONNECTED) {
      attempt = 0;
    }
    state = nextState;
    seq += 1;
    /** @type {ConnectionTransitionEvent} */
    const event = Object.freeze({
      seq,
      timestampMs: now(),
      targetKey,
      generationId: currentGenId,
      fromState,
      toState: nextState,
      reason: meta.reason || 'transition',
      attempt,
      backoffMs: meta.backoffMs ?? null,
      errorCode: meta.errorCode ?? null,
    });
    emitTransition(event);
    return { applied: true, event };
  }

  /**
   * Start a new monotonically-numbered connection session and enter `Probing`.
   * Validates transition before mutating generation/timer/attempt state.
   * Permits superseding an in-flight `Probing` generation cleanly.
   * @param {{ reason?: string, resetAttempts?: boolean }} [opts]
   * @returns {{ generationId: number, event: ConnectionTransitionEvent }}
   */
  function beginSession(opts = {}) {
    assertTransitionAllowed(CONNECTION_STATES.PROBING);
    cancelPendingTimer();
    currentGenId += 1;
    if (opts.resetAttempts !== false && (state === CONNECTION_STATES.IDLE || state === CONNECTION_STATES.DISCONNECTED)) {
      attempt = 0;
    }
    const res = transition(CONNECTION_STATES.PROBING, {
      genId: currentGenId,
      reason: opts.reason || 'begin_session',
    });
    if (!res.applied) {
      throw createCloudError('FSM_INTERNAL_ERROR', 'beginSession failed to transition on fresh generation');
    }
    return { generationId: currentGenId, event: res.event };
  }

  /**
   * Mark the specified generation as `Connected`. Stale generations are ignored.
   * @param {number} genId
   * @param {string} [reason]
   */
  function markConnected(genId, reason = 'probe_ready') {
    return transition(CONNECTION_STATES.CONNECTED, { genId, reason });
  }

  /**
   * Mark the specified generation as `Warming`. Stale generations are ignored.
   * @param {number} genId
   * @param {string} [reason]
   */
  function markWarming(genId, reason = 'runtime_warming') {
    return transition(CONNECTION_STATES.WARMING, { genId, reason });
  }

  /**
   * Mark the specified generation as `Sleeping`. Stale generations are ignored.
   * @param {number} genId
   * @param {string} [reason]
   */
  function markSleeping(genId, reason = 'runtime_sleeping') {
    return transition(CONNECTION_STATES.SLEEPING, { genId, reason });
  }

  /**
   * Mark the specified generation as `Degraded`. Stale generations are ignored.
   * @param {number} genId
   * @param {string} [reason]
   * @param {string | null} [errorCode]
   */
  function markDegraded(genId, reason = 'degraded', errorCode = null) {
    return transition(CONNECTION_STATES.DEGRADED, { genId, reason, errorCode });
  }

  /**
   * Transition to `Reconnecting` and schedule a generation-guarded retry timer
   * with bounded jittered exponential backoff.
   * When the timer fires, it performs the valid FSM cycle `Reconnecting -> Probing`
   * (advancing to a fresh `generationId` while preserving retry `attempt`) before
   * invoking `onRetry(nextGenId)`, which then resolves to `Connected` or calls
   * `scheduleReconnect(nextGenId, ...)` again — never `Reconnecting -> Reconnecting`.
   * @param {number} genId
   * @param {(nextGenId: number) => void} onRetry
   * @param {{ reason?: string, retryReason?: string, errorCode?: string | null }} [opts]
   * @returns {{ applied: true, backoffMs: number, attempt: number, event: ConnectionTransitionEvent } | { applied: false, stale: true, currentGenId: number }}
   */
  function scheduleReconnect(genId, onRetry, opts = {}) {
    if (genId !== currentGenId) {
      return { applied: false, stale: true, currentGenId };
    }
    assertTransitionAllowed(CONNECTION_STATES.RECONNECTING);
    const delayMs = computeBackoffMs(attempt, backoffOpts);
    const currentAttempt = attempt;
    attempt += 1;

    cancelPendingTimer();
    const res = transition(CONNECTION_STATES.RECONNECTING, {
      genId,
      reason: opts.reason || 'reconnect_scheduled',
      errorCode: opts.errorCode ?? null,
      backoffMs: delayMs,
    });
    if (!res.applied) return res;

    reconnectTimerGenId = genId;
    reconnectTimer = setTimer(() => {
      if (reconnectTimerGenId !== currentGenId || genId !== currentGenId) {
        return;
      }
      reconnectTimer = null;
      reconnectTimerGenId = null;
      const probe = beginSession({
        reason: opts.retryReason || 'reconnect_probe',
        resetAttempts: false,
      });
      onRetry(probe.generationId);
    }, delayMs);

    return { applied: true, backoffMs: delayMs, attempt: currentAttempt, event: res.event };
  }

  /**
   * Tear down the connection ONLY when `genId === currentGenId`.
   * Vibe Kanban invariant: a stale teardown NEVER evicts a newer live generation.
   * @param {number} genId
   * @param {string} [reason]
   * @param {string | null} [errorCode]
   */
  function teardown(genId, reason = 'teardown', errorCode = null) {
    if (genId !== currentGenId) {
      return { applied: false, stale: true, currentGenId };
    }
    cancelPendingTimer();
    if (state === CONNECTION_STATES.DISCONNECTED) {
      return { applied: false, stale: false, currentGenId };
    }
    return transition(CONNECTION_STATES.DISCONNECTED, { genId, reason, errorCode });
  }

  /**
   * Execute a callback only if `genId` is still the current generation.
   * @template T
   * @param {number} genId
   * @param {() => T} fn
   * @returns {{ applied: true, value: T } | { applied: false, stale: true, currentGenId: number }}
   */
  function guardCallback(genId, fn) {
    if (genId !== currentGenId) {
      return { applied: false, stale: true, currentGenId };
    }
    return { applied: true, value: fn() };
  }

  /**
   * Reset from `Disconnected` back to `Idle`.
   * @param {string} [reason]
   */
  function resetToIdle(reason = 'reset') {
    cancelPendingTimer();
    attempt = 0;
    if (state === CONNECTION_STATES.IDLE) {
      return { applied: false, stale: false, currentGenId };
    }
    return transition(CONNECTION_STATES.IDLE, { genId: currentGenId, reason });
  }

  /**
   * Subscribe to structured FSM transition events.
   * @param {(event: ConnectionTransitionEvent) => void} listener
   * @returns {() => void}
   */
  function onTransition(listener) {
    listeners.add(listener);
    return () => { listeners.delete(listener); };
  }

  function getSnapshot() {
    return Object.freeze({
      targetKey,
      state,
      generationId: currentGenId,
      attempt,
      seq,
      hasPendingReconnect: reconnectTimer !== null,
    });
  }

  function dispose() {
    cancelPendingTimer();
    listeners.clear();
  }

  return {
    targetKey,
    getState: () => state,
    getGenerationId: () => currentGenId,
    isCurrentGeneration: (/** @type {number} */ genId) => genId === currentGenId,
    getSnapshot,
    beginSession,
    transition,
    markConnected,
    markWarming,
    markSleeping,
    markDegraded,
    scheduleReconnect,
    teardown,
    guardCallback,
    resetToIdle,
    onTransition,
    dispose,
  };
}

module.exports = {
  CONNECTION_STATES,
  computeBackoffMs,
  createConnectionFsm,
};
