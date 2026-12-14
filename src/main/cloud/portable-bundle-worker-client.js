'use strict';

/**
 * Main-thread host handle for `portable-bundle-worker.js`.
 * Follows the `pet-growth.js` worker lifecycle pattern: lazy spawn, V8
 * `resourceLimits`, `unref()` when idle, idle auto-recycle, crash recovery,
 * and structured CloudError (`code`, `message`, `details`) preservation.
 */

const path = require('node:path');
const { Worker } = require('node:worker_threads');
const { createCloudError } = require('./crypto-envelope');

const DEFAULT_BUNDLE_WORKER_RESOURCE_LIMITS = Object.freeze({
  maxOldGenerationSizeMb: 512,
  maxYoungGenerationSizeMb: 64,
  stackSizeMb: 4,
});
const DEFAULT_BUNDLE_WORKER_IDLE_MS = 30_000;

/**
 * Plain-node worker threads cannot read inside `app.asar`; resolve to the
 * `asarUnpack` path when running from a packaged Electron app.
 * @param {string} file
 */
function unpackedPath(file) {
  return file.replace(`${path.sep}app.asar${path.sep}`, `${path.sep}app.asar.unpacked${path.sep}`);
}

/**
 * Strip non-cloneable fields (such as `now` callback) and snapshot `nowMs`.
 * @param {Record<string, any> | undefined} opts
 */
function sanitizeWorkerOpts(opts) {
  if (!opts || typeof opts !== 'object') return {};
  /** @type {Record<string, any>} */
  const out = {};
  for (const [k, v] of Object.entries(opts)) {
    if (k === 'now') continue;
    if (typeof v === 'function') continue;
    if (v !== undefined) out[k] = v;
  }
  if (typeof opts.now === 'function') {
    const val = opts.now();
    if (Number.isFinite(val)) out.nowMs = Number(val);
  }
  return out;
}

/** @param {{ message?: string, code?: string, details?: unknown } | undefined} payload */
function deserializeWorkerError(payload) {
  const message = typeof payload?.message === 'string' && payload.message
    ? payload.message
    : 'portable bundle worker failed';
  if (typeof payload?.code === 'string' && payload.code) {
    const extra = payload.details !== undefined ? { details: payload.details } : undefined;
    return createCloudError(payload.code, message, extra);
  }
  const err = new Error(message);
  if (payload?.details !== undefined) {
    /** @type {any} */ (err).details = payload.details;
  }
  return err;
}

/**
 * Create a lazily-spawned worker handle for off-thread portable bundle pack/restore.
 * @param {{
 *   workerFile?: string,
 *   resourceLimits?: Record<string, number>,
 *   idleTimeoutMs?: number,
 * }} [options]
 */
function createPortableBundleWorker({ workerFile, resourceLimits, idleTimeoutMs = DEFAULT_BUNDLE_WORKER_IDLE_MS } = {}) {
  const file = workerFile || unpackedPath(path.join(__dirname, 'portable-bundle-worker.js'));
  const limits = { ...DEFAULT_BUNDLE_WORKER_RESOURCE_LIMITS, ...(resourceLimits || {}) };
  const idleMs = Number.isFinite(idleTimeoutMs) && idleTimeoutMs > 0 ? Math.floor(idleTimeoutMs) : 0;
  let worker = /** @type {import('node:worker_threads').Worker | null} */ (null);
  let closed = false;
  let seq = 0;
  let idleTimer = /** @type {ReturnType<typeof setTimeout> | null} */ (null);
  /** @type {Map<number, { resolve: (value: any) => void, reject: (err: unknown) => void, publish?: Int32Array, done?: Promise<void> }>} */
  const pending = new Map();

  function clearIdleTimer() {
    if (!idleTimer) return;
    clearTimeout(idleTimer);
    idleTimer = null;
  }

  function scheduleIdleRecycle() {
    clearIdleTimer();
    if (!idleMs || closed || !worker || pending.size > 0) return;
    idleTimer = setTimeout(() => {
      idleTimer = null;
      if (!closed && worker && pending.size === 0) void pause('portable bundle worker idle');
    }, idleMs);
    idleTimer.unref?.();
  }

  /** @param {import('node:worker_threads').Worker | null} target @param {unknown} err */
  function drop(target, err) {
    if (target && worker !== target) return;
    clearIdleTimer();
    worker = null;
    for (const p of pending.values()) p.reject(err);
    pending.clear();
  }

  /** @param {import('node:worker_threads').Worker} w @param {any} msg */
  function handleMessage(w, msg) {
    if (worker !== w) return;
    const p = pending.get(msg && msg.id);
    if (!p) return;
    pending.delete(msg.id);
    if (pending.size === 0) {
      w.unref?.();
    }
    if (msg.ok) {
      p.resolve(msg.result);
    } else {
      p.reject(deserializeWorkerError(msg.error));
    }
    scheduleIdleRecycle();
  }

  function ensure() {
    if (worker) return worker;
    const w = new Worker(file, { resourceLimits: limits });
    w.on('message', (msg) => handleMessage(w, msg));
    w.on('error', (err) => drop(w, err));
    w.on('exit', (code) => {
      if (worker !== w) return;
      if (code === 0 && pending.size === 0) {
        clearIdleTimer();
        worker = null;
      } else {
        drop(w, new Error(`portable bundle worker exited with code ${code}`));
      }
    });
    w.unref?.();
    worker = w;
    return w;
  }

  let pausing = /** @type {Promise<void> | null} */ (null);

  function pause(reason = 'portable bundle worker paused') {
    pausing ??= drain(reason).finally(() => { pausing = null; });
    return pausing;
  }

  /** @param {string} reason */
  async function drain(reason) {
    clearIdleTimer();
    const w = worker;
    const writing = [];
    for (const [id, op] of pending) {
      if (op.publish && Atomics.compareExchange(op.publish, 0, 0, -1) === 1) {
        writing.push(op.done);
      } else {
        pending.delete(id);
        op.reject(new Error(reason));
      }
    }
    if (writing.length) await Promise.all(writing);
    if (w !== worker) return;
    drop(w, new Error(reason));
    if (w) {
      try { await w.terminate(); } catch { /* already exited */ }
    }
  }

  /** @param {Record<string, any>} payload @returns {Promise<any>} */
  function request(payload) {
    if (closed) return Promise.reject(new Error('portable bundle worker closed'));
    if (pausing) return pausing.then(() => request(payload));
    clearIdleTimer();
    return new Promise((resolve, reject) => {
      let w;
      try {
        w = ensure();
      } catch (err) {
        reject(err);
        return;
      }
      const id = ++seq;
      const publish = payload.type === 'restore' ? new Int32Array(new SharedArrayBuffer(4)) : undefined;
      let finish = () => {};
      const done = /** @type {Promise<void>} */ (new Promise((r) => { finish = () => r(undefined); }));
      pending.set(id, {
        publish, done,
        resolve: (v) => { resolve(v); finish(); },
        reject: (e) => { reject(e); finish(); },
      });
      w.ref?.();
      try {
        w.postMessage({ ...payload, id, publish });
      } catch (err) {
        pending.delete(id);
        if (pending.size === 0) {
          w.unref?.();
        }
        scheduleIdleRecycle();
        reject(err);
      }
    });
  }

  return {
    /** @param {Record<string, any>} opts */
    pack(opts) {
      return request({ type: 'pack', opts: sanitizeWorkerOpts(opts) });
    },
    /** @param {Record<string, any>} bundle @param {Record<string, any>} [opts] */
    restore(bundle, opts = {}) {
      return request({ type: 'restore', bundle, opts: sanitizeWorkerOpts(opts) });
    },
    pause,
    isActive: () => worker !== null,
    resourceLimits: limits,
    async close() {
      closed = true;
      await pause('portable bundle worker closed');
    },
  };
}

let defaultWorker = /** @type {ReturnType<typeof createPortableBundleWorker> | null} */ (null);

function getDefaultBundleWorker() {
  if (!defaultWorker) {
    defaultWorker = createPortableBundleWorker();
  }
  return defaultWorker;
}

/**
 * Off-thread async version of `packLocalSessionToBundle`.
 * When `opts.serializeUploadPayload` is true, serializes the upload request body
 * inside the worker and transfers it as a zero-copy `Uint8Array` (`uploadBodyBytes`).
 * @param {Record<string, any>} opts
 */
function packLocalSessionToBundleAsync(opts) {
  return getDefaultBundleWorker().pack(opts);
}

/**
 * Off-thread async version of `restoreBundleToLocalSession`.
 * @param {Record<string, any>} bundle
 * @param {Record<string, any>} [opts]
 */
function restoreBundleToLocalSessionAsync(bundle, opts = {}) {
  return getDefaultBundleWorker().restore(bundle, opts);
}

module.exports = {
  DEFAULT_BUNDLE_WORKER_RESOURCE_LIMITS,
  createPortableBundleWorker,
  packLocalSessionToBundleAsync,
  restoreBundleToLocalSessionAsync,
};
