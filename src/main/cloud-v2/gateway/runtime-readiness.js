'use strict';

const timers = require('node:timers/promises');
const { awaitPreparation } = require('../preparation');

const STOPPED = new Set(['RUNTIME_NOT_RUNNING', 'RUNTIME_STOPPED', 'RUNTIME_SLEEPING']);
const WARMING = new Set(['RUNTIME_STARTING', 'MODEL_CATALOG_NOT_READY', 'SESSION_NOT_READY']);
const TRANSIENT = new Set([
  'HTTP_502',
  'HTTP_503',
  'HTTP_504',
  'PROBE_HTTP_502',
  'PROBE_HTTP_503',
  'PROBE_HTTP_504',
  'SSRF_TIMEOUT',
  'SSRF_CONNECT_TIMEOUT',
  'ETIMEDOUT',
  'ECONNRESET',
]);
const DEFAULT_DEADLINE_MS = 45_000;
const DEFAULT_INITIAL_DELAY_MS = 500;
const DEFAULT_MAX_DELAY_MS = 3_000;
const DEFAULT_BACKOFF_FACTOR = 1.6;
const DEFAULT_MAX_RECHECKS = 40;
const EMPTY_CATALOG_MIN_MISSES = 2;
const EMPTY_CATALOG_CONFIRMATIONS_REQUIRED = 2;

/** @param {unknown} groups @returns {number} */
function countGroupedModels(groups) {
  if (!Array.isArray(groups)) return 0;
  let total = 0;
  for (const g of groups) {
    if (Array.isArray(g?.models)) total += g.models.length;
  }
  return total;
}

/**
 * Classify a decoded `models/catalog` RPC value into `{ empty, reasonCode? }` or `null`.
 * @param {unknown} val
 * @returns {{ empty: boolean, reasonCode?: string } | null}
 */
function classifyCatalogPayload(val) {
  if (!val || typeof val !== 'object' || Array.isArray(val)) return null;
  const obj = /** @type {Record<string, unknown>} */ (val);
  if (Array.isArray(obj.failures) && obj.failures.length > 0) return null;
  const hasGroups = Array.isArray(obj.groups);
  const models = Array.isArray(obj.models) ? obj.models : null;
  if (!hasGroups && !models) return null;
  const totalModels = countGroupedModels(obj.groups) + (models ? models.length : 0);
  const routable = Array.isArray(obj.routableProviders) ? obj.routableProviders.length : 0;
  return totalModels === 0 && routable === 0
    ? { empty: true, reasonCode: 'MODEL_CATALOG_EMPTY' }
    : { empty: false };
}

/**
 * Inspect the target sandbox's data-plane `models/catalog` (zero-wake via
 * `EnvironmentGateway`'s `x-wisle-runtime-wake: never`) to distinguish a
 * genuinely empty/unconfigured model catalog from a still-booting runtime.
 * Returns `{ empty: true, reasonCode: 'MODEL_CATALOG_EMPTY' }` ONLY when the
 * sandbox responds cleanly (`ok: true`, zero provider `failures`, zero models,
 * zero `routableProviders`). Returns `null` on transport/503/boot errors so
 * callers continue waiting.
 * @param {{ get?: (targetKey: string) => any } | null | undefined} envRegistry
 * @param {string | null | undefined} targetKey
 * @param {AbortSignal | undefined} [signal]
 * @returns {Promise<{ empty: boolean, reasonCode?: string } | null>}
 */
async function inspectTargetCatalogEmpty(envRegistry, targetKey, signal) {
  if (!envRegistry || !targetKey || typeof envRegistry.get !== 'function') return null;
  const client = envRegistry.get(targetKey);
  if (!client?.rpc?.call) return null;
  try {
    const res = await client.rpc.call('/api', 'models/catalog', { args: {} }, signal);
    if (!res || typeof res !== 'object' || res.ok !== true) return null;
    return classifyCatalogPayload(res.value);
  } catch (err) {
    if (signal?.aborted) throw err;
    return null;
  }
}

/**
 * Confirm whether repeated `MODEL_CATALOG_NOT_READY` responses reflect a live
 * runtime with zero configured models rather than transient startup warming.
 * @param {{
 *   inspectEmptyCatalog?: () => Promise<{ empty: boolean, reasonCode?: string } | null>,
 *   syncEmptyCatalog?: () => Promise<boolean>,
 *   syncedEmptyCatalog: boolean,
 *   signal?: AbortSignal,
 *   consecutiveCatalogMisses: number,
 *   emptyCatalogConfirmations: number,
 * }} ctx
 * @returns {Promise<{ confirmed: boolean, reasonCode: string, emptyCatalogConfirmations: number, syncedNow: boolean }>}
 */
async function checkEmptyCatalogConfirmations({
  inspectEmptyCatalog,
  syncEmptyCatalog,
  syncedEmptyCatalog,
  signal,
  consecutiveCatalogMisses,
  emptyCatalogConfirmations,
}) {
  if (typeof inspectEmptyCatalog !== 'function' || consecutiveCatalogMisses < EMPTY_CATALOG_MIN_MISSES) {
    return { confirmed: false, reasonCode: 'MODEL_CATALOG_EMPTY', emptyCatalogConfirmations, syncedNow: false };
  }
  const inspected = await awaitPreparation(signal, inspectEmptyCatalog);
  if (inspected?.empty === true) {
    if (!syncedEmptyCatalog && typeof syncEmptyCatalog === 'function') {
      const synced = await awaitPreparation(signal, syncEmptyCatalog);
      if (synced === true) {
        return { confirmed: false, reasonCode: 'SYNCING_MODELS', emptyCatalogConfirmations: 0, syncedNow: true };
      }
    }
    const next = emptyCatalogConfirmations + 1;
    return {
      confirmed: next >= EMPTY_CATALOG_CONFIRMATIONS_REQUIRED,
      reasonCode: inspected.reasonCode || 'MODEL_CATALOG_EMPTY',
      emptyCatalogConfirmations: next,
      syncedNow: false,
    };
  }
  return { confirmed: false, reasonCode: 'MODEL_CATALOG_EMPTY', emptyCatalogConfirmations: 0, syncedNow: false };
}

/**
 * Classify a readiness probe result into `'stopped' | 'warming' | 'transient' | 'done'`.
 * Distinguishes resource-level warming (`MODEL_CATALOG_NOT_READY`, `SESSION_NOT_READY`)
 * from space-level sleeping (`RUNTIME_NOT_RUNNING`, `RUNTIME_STOPPED`, `RUNTIME_SLEEPING`)
 * and transient transport failures (`HTTP_502`/`503`/`504`, `SSRF_TIMEOUT`).
 * @param {{ state?: unknown, reasonCode?: unknown, compatible?: unknown, modelCatalogReady?: unknown, catalogPending?: unknown }} result
 * @returns {{ kind: 'stopped' | 'warming' | 'transient' | 'done', reason: string }}
 */
function classifyProbe(result) {
  const reason = String(result.reasonCode ?? '');
  if (result.compatible === false) return { kind: 'done', reason };
  if (result.state === 'waiting' && STOPPED.has(reason)) return { kind: 'stopped', reason };
  if (result.state === 'waiting' && WARMING.has(reason)) return { kind: 'warming', reason };
  if (result.state === 'waiting' && TRANSIENT.has(reason)) return { kind: 'transient', reason };
  const loading = result.state === 'ready' && result.modelCatalogReady === false &&
    result.catalogPending !== true &&
    (!reason || reason === 'OK' || reason === 'MODEL_CATALOG_NOT_READY');
  return { kind: loading ? 'warming' : 'done', reason };
}

/**
 * Re-check `/runtime/status` after a transient transport error instead of
 * guessing `Sleeping` or hard-failing immediately.
 * @param {(() => Promise<{ state?: unknown }>) | undefined} probeStatus
 * @param {AbortSignal | undefined} signal
 * @param {string} fallbackReason
 * @returns {Promise<{ kind: 'stopped' | 'warming' | 'transient' | 'failed', reason: string }>}
 */
async function recheckTransientStatus(probeStatus, signal, fallbackReason) {
  if (typeof probeStatus !== 'function') return { kind: 'transient', reason: fallbackReason };
  try {
    const observed = await awaitPreparation(signal, probeStatus);
    const rtState = String(observed?.state ?? '');
    if (rtState === 'stopped' || rtState === 'sleeping') {
      return { kind: 'stopped', reason: rtState === 'sleeping' ? 'RUNTIME_SLEEPING' : 'RUNTIME_STOPPED' };
    }
    if (rtState === 'starting') return { kind: 'warming', reason: 'RUNTIME_STARTING' };
    if (rtState === 'frozen' || rtState === 'error') {
      return { kind: 'failed', reason: rtState === 'frozen' ? 'RUNTIME_FROZEN' : 'RUNTIME_ERROR' };
    }
  } catch (err) {
    if (signal?.aborted) throw err;
  }
  return { kind: 'transient', reason: fallbackReason };
}

/**
 * @param {{
 *   kind: string,
 *   reason: string,
 *   inspectEmptyCatalog?: () => Promise<{ empty: boolean, reasonCode?: string } | null>,
 *   syncEmptyCatalog?: () => Promise<boolean>,
 *   signal?: AbortSignal,
 *   consecutiveCatalogMisses: number,
 *   emptyCatalogConfirmations: number,
 *   syncedEmptyCatalog: boolean,
 * }} state
 */
async function stepCatalogWait({ kind, reason, inspectEmptyCatalog, syncEmptyCatalog, signal, consecutiveCatalogMisses, emptyCatalogConfirmations, syncedEmptyCatalog }) {
  if (kind !== 'warming' || reason !== 'MODEL_CATALOG_NOT_READY') {
    return { consecutiveCatalogMisses: 0, emptyCatalogConfirmations: 0, syncedEmptyCatalog, reason, failedReason: null };
  }
  const nextMisses = consecutiveCatalogMisses + 1;
  const check = await checkEmptyCatalogConfirmations({
    inspectEmptyCatalog, syncEmptyCatalog, syncedEmptyCatalog, signal,
    consecutiveCatalogMisses: nextMisses, emptyCatalogConfirmations,
  });
  if (check.syncedNow) {
    return { consecutiveCatalogMisses: 0, emptyCatalogConfirmations: 0, syncedEmptyCatalog: true, reason: 'SYNCING_MODELS', failedReason: null };
  }
  return {
    consecutiveCatalogMisses: nextMisses,
    emptyCatalogConfirmations: check.emptyCatalogConfirmations,
    syncedEmptyCatalog,
    reason,
    failedReason: check.confirmed ? check.reasonCode : null,
  };
}

/**
 * Compute bounded backoff sleep duration for readiness retries.
 * @param {{ sleepStep: number, initialDelayMs: number, maxDelayMs: number, backoffFactor: number, remainingMs: number }} opts
 */
function nextBackoffDelayMs({ sleepStep, initialDelayMs, maxDelayMs, backoffFactor, remainingMs }) {
  return Math.max(1, Math.min(maxDelayMs, Math.round(initialDelayMs * (backoffFactor ** sleepStep)), remainingMs));
}

/**
 * An explicit activation may wake a stopped/sleeping space once. A running space
 * can still be publishing its model catalog or initializing a session. Transient
 * transport failures re-probe `/runtime/status` (when provided) instead of
 * guessing `Sleeping` or hard-failing immediately.
 *
 * @template {{state?: unknown, reasonCode?: unknown, compatible?: unknown, modelCatalogReady?: unknown}} T
 * @param {{
 *   probe: () => Promise<T>,
 *   probeStatus?: () => Promise<{ state?: unknown }>,
 *   inspectEmptyCatalog?: () => Promise<{ empty: boolean, reasonCode?: string } | null>,
 *   syncEmptyCatalog?: () => Promise<boolean>,
 *   wake: () => Promise<unknown>,
 *   signal?: AbortSignal,
 *   deadlineMs?: number,
 *   initialDelayMs?: number,
 *   maxDelayMs?: number,
 *   backoffFactor?: number,
 *   maxRechecks?: number,
 *   now?: () => number,
 *   onProgress?: (info: { attempt: number, state: string, reasonCode: string, elapsedMs: number }) => void,
 * }} options
 * @returns {Promise<T>}
 */
async function waitForCloudReadiness({
  probe,
  probeStatus,
  inspectEmptyCatalog,
  syncEmptyCatalog,
  wake,
  signal,
  deadlineMs = DEFAULT_DEADLINE_MS,
  initialDelayMs = DEFAULT_INITIAL_DELAY_MS,
  maxDelayMs = DEFAULT_MAX_DELAY_MS,
  backoffFactor = DEFAULT_BACKOFF_FACTOR,
  maxRechecks = DEFAULT_MAX_RECHECKS,
  now = Date.now,
  onProgress,
}) {
  const startMs = now();
  let virtualElapsedMs = 0;
  let woke = false;
  let syncedEmptyCatalog = false;
  let sleepStep = 0;
  let consecutiveCatalogMisses = 0;
  let emptyCatalogConfirmations = 0;
  for (let attempt = 0; ; attempt += 1) {
    const result = await awaitPreparation(signal, probe);
    let { kind, reason } = classifyProbe(result);
    if (kind === 'done') return result;
    if (kind === 'transient') {
      const checked = await recheckTransientStatus(probeStatus, signal, reason);
      if (checked.kind === 'failed') return /** @type {T} */ ({ ...result, state: 'failed', reasonCode: checked.reason });
      ({ kind, reason } = checked);
    }
    const cat = await stepCatalogWait({
      kind, reason, inspectEmptyCatalog, syncEmptyCatalog, signal,
      consecutiveCatalogMisses, emptyCatalogConfirmations, syncedEmptyCatalog,
    });
    ({ consecutiveCatalogMisses, emptyCatalogConfirmations, syncedEmptyCatalog, reason } = cat);
    if (cat.failedReason) {
      return /** @type {T} */ ({ ...result, state: 'failed', modelCatalogReady: false, reasonCode: cat.failedReason });
    }
    const elapsedMs = Math.max(now() - startMs, virtualElapsedMs);
    onProgress?.({ attempt, state: String(result.state ?? ''), reasonCode: reason, elapsedMs });
    const remainingMs = deadlineMs - elapsedMs;
    if (attempt >= maxRechecks || remainingMs <= 0) return result;
    if (kind === 'stopped' && !woke) {
      woke = true;
      await awaitPreparation(signal, wake);
    } else {
      const delayMs = nextBackoffDelayMs({ sleepStep, initialDelayMs, maxDelayMs, backoffFactor, remainingMs });
      sleepStep += 1;
      await awaitPreparation(signal, () => timers.setTimeout(delayMs, undefined, { signal }));
      virtualElapsedMs += delayMs;
    }
  }
}

module.exports = {
  DEFAULT_DEADLINE_MS,
  STOPPED_REASON_CODES: STOPPED,
  WARMING_REASON_CODES: WARMING,
  TRANSIENT_REASON_CODES: TRANSIENT,
  classifyProbe,
  inspectTargetCatalogEmpty,
  waitForCloudReadiness,
};
