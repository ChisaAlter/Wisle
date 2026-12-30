'use strict';

// Shared IPC resilience helper for renderer overlays and control panels.
// Loaded as a classic script under `script-src 'self'` and exported for Node
// unit tests via CommonJS.

/**
 * @template T
 * @typedef {{
 *   load: () => Promise<T>,
 *   onSuccess: (value: T) => void,
 *   onError: (message: string, rawError: unknown) => void,
 *   onLoadingChange?: (loading: boolean) => void,
 *   shouldApply?: () => boolean,
 *   fallbackMessage?: string,
 * }} InitialLoaderOptions
 */

/**
 * @typedef {{
 *   load: () => Promise<boolean>,
 *   retry: () => Promise<boolean>,
 *   isLoading: () => boolean,
 *   isSettled: () => boolean,
 * }} InitialLoader
 */

/**
 * @typedef {{
 *   normalizeIpcError: (error: unknown, fallback?: string) => string,
 *   createInitialLoader: <T>(options: InitialLoaderOptions<T>) => InitialLoader,
 *   safeClose: (closeFn?: (() => unknown) | null, fallbackClose?: (() => void) | null) => Promise<void>,
 * }} DshIpcResilience
 */

const dshIpcResilience = (() => {
  /**
   * Convert an unknown rejection or error payload into plain-language text and
   * strip Electron's `Error invoking remote method '...': Error:` prefix.
   * @param {unknown} error
   * @param {string} [fallback]
   * @returns {string}
   */
  function normalizeIpcError(error, fallback = '操作失败，请重试。') {
    let raw = '';
    if (error instanceof Error) {
      raw = error.message || '';
    } else if (typeof error === 'string') {
      raw = error;
    } else if (error && typeof error === 'object' && 'message' in error && typeof /** @type {{ message?: unknown }} */ (error).message === 'string') {
      raw = /** @type {{ message: string }} */ (error).message;
    } else if (error !== null && error !== undefined) {
      raw = String(error);
    }
    const cleaned = raw
      .replace(/^Error invoking remote method '[^']*':\s*/i, '')
      .replace(/^Error:\s*/i, '')
      .trim();
    if (cleaned && !/[\u3400-\u9fff]/u.test(fallback) && /[\u3400-\u9fff]/u.test(cleaned)) return fallback;
    return cleaned || fallback;
  }

  /**
   * Wrap an initial IPC state/status loader with `.catch()` recovery and
   * guarded retry execution so concurrent retries cannot race.
   * @template T
   * @param {InitialLoaderOptions<T>} options
   * @returns {InitialLoader}
   */
  function createInitialLoader(options) {
    let inFlight = false;
    let settled = false;

    function runLoad() {
      if (inFlight) return Promise.resolve(false);
      inFlight = true;
      if (typeof options.onLoadingChange === 'function') options.onLoadingChange(true);
      /** @type {Promise<T>} */
      let pending;
      try {
        pending = Promise.resolve(options.load());
      } catch (error) {
        pending = Promise.reject(error);
      }
      return pending.then(
        (value) => {
          inFlight = false;
          settled = true;
          if (typeof options.onLoadingChange === 'function') options.onLoadingChange(false);
          if (typeof options.shouldApply === 'function' && !options.shouldApply()) return true;
          options.onSuccess(value);
          return true;
        },
        (error) => {
          inFlight = false;
          if (typeof options.onLoadingChange === 'function') options.onLoadingChange(false);
          if (typeof options.shouldApply === 'function' && !options.shouldApply()) return false;
          const message = normalizeIpcError(error, options.fallbackMessage || '加载失败，请重试');
          options.onError(message, error);
          return false;
        },
      );
    }

    return {
      load: runLoad,
      retry: runLoad,
      isLoading: () => inFlight,
      isSettled: () => settled,
    };
  }

  /**
   * Invoke a window/IPC close function safely, falling back to `window.close()`
   * if the close IPC rejects or throws synchronously.
   * @param {(() => unknown) | null | undefined} [closeFn]
   * @param {(() => void) | null | undefined} [fallbackClose]
   * @returns {Promise<void>}
   */
  function safeClose(closeFn, fallbackClose) {
    const fallback = typeof fallbackClose === 'function'
      ? fallbackClose
      : () => {
        if (typeof window !== 'undefined' && typeof window.close === 'function') {
          window.close();
        }
      };
    if (typeof closeFn !== 'function') {
      fallback();
      return Promise.resolve();
    }
    try {
      return Promise.resolve(closeFn()).then(
        () => undefined,
        () => {
          fallback();
        },
      );
    } catch {
      fallback();
      return Promise.resolve();
    }
  }

  return { normalizeIpcError, createInitialLoader, safeClose };
})();

if (typeof module !== 'undefined' && module.exports) {
  module.exports = dshIpcResilience;
}
if (typeof window !== 'undefined') {
  (/** @type {Window & { dshIpcResilience?: DshIpcResilience }} */ (window)).dshIpcResilience = dshIpcResilience;
}
if (typeof globalThis !== 'undefined') {
  (/** @type {typeof globalThis & { dshIpcResilience?: DshIpcResilience }} */ (globalThis)).dshIpcResilience = dshIpcResilience;
}
