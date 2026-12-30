'use strict';

const { PAGE_HELPERS, PAGE_HELPERS_OBJECT, primaryShortcut } = require('./page-helpers');
/** @import { DshPageHelpers, QaWebContents, QaStep, QaRecorder, QaRecorderOptions, RemoteQaSnapshot } from './page-globals' */

/**
 * Pause execution for `ms` milliseconds.
 * @param {number} ms
 * @returns {Promise<void>}
 */
function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * Poll `probe` until it returns a truthy value (or `isReady(last)` is truthy)
 * or `timeoutMs` elapses.
 * @template T
 * @param {() => T | Promise<T>} probe
 * @param {number} timeoutMs
 * @param {number} [intervalMs]
 * @param {(value: Awaited<T> | null) => unknown} [isReady]
 * @returns {Promise<Awaited<T> | null>}
 */
async function waitUntil(probe, timeoutMs, intervalMs = 200, isReady) {
  const deadline = Date.now() + timeoutMs;
  /** @type {Awaited<T> | null} */
  let last = null;
  while (Date.now() < deadline) {
    last = await probe();
    if (isReady ? isReady(last) : last) return last;
    await sleep(intervalMs);
  }
  // A partial object must not become a truthy success when its ready
  // predicate never passed. Boolean-only callers retain their old result.
  return isReady ? null : last;
}

/**
 * Evaluate a variadic function inside the renderer with `PAGE_HELPERS` in scope.
 * @template {unknown[]} A
 * @template R
 * @param {QaWebContents} wc
 * @param {(...args: A) => R} fn
 * @param {A} args
 * @returns {Promise<Awaited<R>>}
 */
function pageEval(wc, fn, ...args) {
  const serialized = args.map((value) => JSON.stringify(value)).join(', ');
  return /** @type {Promise<Awaited<R>>} */ (
    wc.executeJavaScript(`(() => { ${PAGE_HELPERS}; return (${fn.toString()})(${serialized}); })()`)
  );
}

/**
 * Evaluate a typed function inside the renderer with `DshPageHelpers` passed as the first argument.
 * @template {unknown[]} A
 * @template R
 * @param {QaWebContents} wc
 * @param {(helpers: DshPageHelpers, ...args: A) => R} fn
 * @param {A} args
 * @returns {Promise<Awaited<R>>}
 */
function pageEvalHelpers(wc, fn, ...args) {
  const serialized = args.map((value) => JSON.stringify(value)).join(', ');
  const callArgs = serialized ? `${PAGE_HELPERS_OBJECT}, ${serialized}` : PAGE_HELPERS_OBJECT;
  return /** @type {Promise<Awaited<R>>} */ (
    wc.executeJavaScript(`(() => { ${PAGE_HELPERS}; return (${fn.toString()})(${callArgs}); })()`)
  );
}

/**
 * Evaluate a raw JS body string inside the renderer with `PAGE_HELPERS` and `args` in scope.
 * @param {QaWebContents} wc
 * @param {string} body
 * @param {Record<string, unknown>} [args]
 * @returns {Promise<unknown>}
 */
function pageScript(wc, body, args) {
  return wc.executeJavaScript(`(() => {
    ${PAGE_HELPERS}
    const args = ${JSON.stringify(args || {})};
    ${body}
  })()`);
}

/**
 * Create a step recorder that appends normalized `QaStep` rows and logs `PASS` / `SKIP` / `FAIL`.
 * @param {QaStep[]} steps
 * @param {string | QaRecorderOptions} [options]
 * @returns {QaRecorder}
 */
function makeRecorder(steps, options = {}) {
  const opts = typeof options === 'string' ? { tag: options } : (options || {});
  const tag = opts.tag || '[DSH_QA]';
  const maxDetail = typeof opts.maxDetail === 'number' && opts.maxDetail > 0 ? opts.maxDetail : 400;
  const allowOptional = opts.allowOptional !== false;
  const logger = typeof opts.logger === 'function' ? opts.logger : console.log;
  return (name, ok, detail, optional = false) => {
    const isOptional = allowOptional && Boolean(optional);
    /** @type {QaStep} */
    const row = {
      name,
      ok: Boolean(ok),
      detail: detail == null ? '' : String(detail).slice(0, maxDetail),
    };
    if (isOptional) row.optional = true;
    steps.push(row);
    const status = row.ok ? 'PASS' : (isOptional ? 'SKIP' : 'FAIL');
    logger(`${tag} ${status} ${name}${row.detail ? ` — ${row.detail}` : ''}`);
  };
}

/**
 * Return whether a remote QA snapshot carries a non-empty error field.
 * @param {RemoteQaSnapshot | null | undefined} snap
 * @returns {boolean}
 */
function remoteHasError(snap) {
  const err = snap?.error;
  return typeof err === 'string' ? err.trim().length > 0 : err != null;
}

/**
 * QA log line for a Remote snapshot. Never includes token or pairing URLs.
 * @param {RemoteQaSnapshot | null | undefined} snap
 * @returns {string}
 */
function summarizeRemoteQaDetail(snap) {
  if (snap == null) return 'no snapshot';
  const parts = [
    `available=${snap.available === true}`,
    `enabled=${snap.enabled === true}`,
    `listening=${snap.listening === true}`,
  ];
  if (snap.port != null) parts.push(`port=${snap.port}`);
  if (snap.mode) parts.push(`mode=${snap.mode}`);
  parts.push(`tokenPresent=${Boolean(snap.token)}`);
  if (Array.isArray(snap.urls)) parts.push(`urls=${snap.urls.length}`);
  const err = typeof snap.error === 'string' ? snap.error.trim() : '';
  if (err) parts.push(`error=${err}`);
  return parts.join(' ');
}

module.exports = {
  primaryShortcut,
  PAGE_HELPERS,
  PAGE_HELPERS_OBJECT,
  sleep,
  waitUntil,
  pageEval,
  pageEvalHelpers,
  pageScript,
  makeRecorder,
  remoteHasError,
  summarizeRemoteQaDetail,
};
