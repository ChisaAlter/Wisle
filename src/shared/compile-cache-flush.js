'use strict';

const nodeModule = require('node:module');

const COMPILE_CACHE_FLUSH_DELAY_MS = 1500;

/**
 * Best-effort V8 compile cache flush; never throws.
 * @param {{ flushCompileCache?: () => void }} [mod]
 */
function flushCompileCacheSafe(mod = nodeModule) {
  try {
    mod.flushCompileCache?.();
  } catch {
    /* best-effort V8 compile cache flush */
  }
}

/**
 * Schedule an unref'd best-effort V8 compile cache flush after startup settles.
 * @param {number} [delayMs]
 * @param {{ flushCompileCache?: () => void }} [mod]
 * @returns {ReturnType<typeof setTimeout> | null}
 */
function scheduleCompileCacheFlush(delayMs = COMPILE_CACHE_FLUSH_DELAY_MS, mod = nodeModule) {
  if (typeof mod.flushCompileCache !== 'function') return null;
  const timer = setTimeout(() => {
    flushCompileCacheSafe(mod);
  }, delayMs);
  timer.unref?.();
  return timer;
}

module.exports = {
  COMPILE_CACHE_FLUSH_DELAY_MS,
  flushCompileCacheSafe,
  scheduleCompileCacheFlush,
};
