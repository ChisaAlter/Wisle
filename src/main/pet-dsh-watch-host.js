'use strict';

const path = require('node:path');
const { Worker } = require('node:worker_threads');
const { normalizeDshState } = require('./pet-settings');

const DEFAULT_WATCH_WORKER_RESOURCE_LIMITS = Object.freeze({
  maxOldGenerationSizeMb: 96,
  maxYoungGenerationSizeMb: 24,
  stackSizeMb: 4,
});

/** @param {any} next @param {any} outboxBefore @param {string} outboxFile */
function restoreOutboxOffset(next, outboxBefore, outboxFile) {
  if (!outboxBefore || !outboxFile) return;
  if (outboxBefore.offset === undefined) delete next.files[outboxFile];
  else next.files[outboxFile] = outboxBefore.offset;
  next.lastSeenAt = outboxBefore.lastSeenAt;
}

// One manager owns one watcher generation. Filesystem work and the existing
// parser run off-thread; only effects and durable ledger commits cross back.
/** @param {Record<string, any>} options */
function createDshWatchWorker(options) {
  const workerFile = path.join(__dirname, 'pet-dsh-watch-worker.js')
    .replace(/([\\/])app\.asar([\\/])/, '$1app.asar.unpacked$2');
  const limits = { ...DEFAULT_WATCH_WORKER_RESOURCE_LIMITS, ...(options.resourceLimits || {}) };
  /** @type {any} */
  let worker = null;
  let closed = false;
  let timer = /** @type {any} */ (null);
  let nextId = 0;
  /** @type {any} */
  let active = null;
  /** @type {any} */
  let runtime = null;
  /** @type {Promise<void> | null} */
  let closing = null;

  const read = () => normalizeDshState(options.getDsh?.());
  /** @param {any} w @param {number} id */
  const isCurrentPoll = (w, id) => !closed && worker === w && active?.id === id;

  /** @param {Array<{ kind: string, value?: any }> | undefined} effects @param {boolean} [allowOutbox] */
  function applyEffects(effects, allowOutbox = true) {
    let outboxDeferred = false;
    for (const effect of effects || []) {
      if (effect.kind === 'event') {
        const outbox = effect.value?.type === 'dshWhale';
        if (outbox && !allowOutbox) { outboxDeferred = true; continue; }
        if (options.onEvent?.(effect.value) === false && outbox) outboxDeferred = true;
      } else if (effect.kind === 'state') {
        options.onState?.(effect.value);
      }
    }
    return outboxDeferred;
  }

  /** @param {any} w @param {unknown} error */
  function drop(w, error) {
    if (worker !== w) return;
    worker = null;
    const pending = active;
    active = null;
    pending?.reject(error);
  }

  // Strictly commit checkpoint BEFORE publishing events to renderer/mirror:
  // if saveDsh throws or rejects, zero effects fire and runtime rolls back.
  /** @param {any} w @param {any} msg */
  async function handleCheckpoint(w, msg) {
    const next = normalizeDshState(msg.dsh);
    let outboxDeferred = Boolean(msg.outboxBefore && options.isPetVisible?.() === false);
    if (outboxDeferred) restoreOutboxOffset(next, msg.outboxBefore, options.outboxFile);
    const previousRuntime = runtime;
    runtime = next;
    let error;
    try {
      const commitRes = options.saveDsh?.(next);
      if (commitRes && typeof commitRes.then === 'function') await commitRes;
      if (!isCurrentPoll(w, msg.id)) return;
      const deferredByEffect = applyEffects(msg.effects, !outboxDeferred);
      if (deferredByEffect && !outboxDeferred) {
        outboxDeferred = true;
        restoreOutboxOffset(next, msg.outboxBefore, options.outboxFile);
        runtime = next;
        const retryRes = options.saveDsh?.(next);
        if (retryRes && typeof retryRes.then === 'function') await retryRes;
      }
    } catch (cause) {
      if (runtime === next) runtime = previousRuntime;
      error = String(cause instanceof Error && cause.message ? cause.message : cause);
    }
    if (isCurrentPoll(w, msg.id)) {
      w.postMessage({ type: 'checkpoint-result', id: msg.id, ok: !error, error, persisted: read(), outboxDeferred });
    }
  }

  /** @param {any} msg */
  function handleResult(msg) {
    const pending = active;
    active = null;
    runtime = msg.runtime;
    try {
      if (msg.ok) {
        applyEffects(msg.effects);
        pending.resolve(runtime);
      } else {
        pending.reject(new Error(msg.error || 'pet watcher poll failed'));
      }
    } catch (error) {
      pending.reject(error);
    }
  }

  function ensure() {
    if (worker) return worker;
    const w = new Worker(workerFile, {
      workerData: {
        sessionsDir: options.sessionsDir || '',
        outboxFile: options.outboxFile || '',
        usageFile: options.usageFile || '',
      },
      resourceLimits: limits,
    });
    worker = w;
    w.unref?.();
    w.on('message', (msg) => {
      if (!isCurrentPoll(w, msg?.id)) return;
      if (msg.type === 'checkpoint') { void handleCheckpoint(w, msg); return; }
      if (msg.type === 'result') handleResult(msg);
    });
    w.on('error', (error) => drop(w, error));
    w.on('exit', (code) => drop(w, new Error(`pet watcher worker exited (${code})`)));
    return w;
  }

  function poll() {
    if (closed) return Promise.reject(new Error('pet watcher closed'));
    if (active) return active.promise;
    // The executor runs synchronously, so the placeholders are always
    // overwritten before the pending record below can be observed.
    /** @type {(value?: any) => void} */
    let resolvePoll = () => {};
    /** @type {(error?: any) => void} */
    let rejectPoll = () => {};
    const promise = new Promise((resolve, reject) => {
      resolvePoll = resolve;
      rejectPoll = reject;
    });
    const pending = { id: ++nextId, promise, resolve: resolvePoll, reject: rejectPoll };
    active = pending;
    try {
      ensure().postMessage({ type: 'poll', id: pending.id, dsh: read(),
        now: options.now ? options.now() : Date.now(), visible: options.isPetVisible?.() !== false });
    } catch (error) {
      active = null;
      pending.reject(error);
    }
    return pending.promise;
  }

  function stop(reason = 'pet watcher stopped') {
    clearInterval(timer);
    timer = null;
    let saveDone = Promise.resolve();
    if (runtime && JSON.stringify(runtime) !== JSON.stringify(read())) {
      try {
        const saved = options.saveDsh?.(runtime);
        if (saved && typeof saved.then === 'function') {
          saveDone = saved.then(() => {}, () => {});
        }
      } catch { /* best-effort pause checkpoint */ }
    }
    runtime = null;
    const w = worker;
    worker = null;
    active?.reject(new Error(reason));
    active = null;
    const terminated = w ? w.terminate().then(() => {}, () => {}) : Promise.resolve();
    return Promise.all([saveDone, terminated]).then(() => {});
  }

  function close() {
    if (closed) return closing || Promise.resolve();
    closed = true;
    closing = stop('pet watcher closed');
    return closing;
  }

  function start(intervalMs = 2000) {
    if (closed || timer) return;
    timer = setInterval(() => poll().catch((/** @type {unknown} */ error) => { console.warn('[src/main/pet-dsh-watch-host.js] background operation failed', error); }), intervalMs);
    timer.unref?.();
    return close;
  }

  return { poll, start, stop, close, isActive: () => worker !== null, resourceLimits: limits };
}

module.exports = { DEFAULT_WATCH_WORKER_RESOURCE_LIMITS, createDshWatchWorker };
