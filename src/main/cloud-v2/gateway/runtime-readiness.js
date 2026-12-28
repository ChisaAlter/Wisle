'use strict';

const timers = require('node:timers/promises');
const { awaitPreparation } = require('../preparation');

const STOPPED = new Set(['RUNTIME_NOT_RUNNING', 'RUNTIME_STOPPED']);
const WARMING = new Set(['RUNTIME_STARTING', 'MODEL_CATALOG_NOT_READY', 'SESSION_NOT_READY']);
const DEFAULT_DEADLINE_MS = 45_000;
const DEFAULT_INITIAL_DELAY_MS = 500;
const DEFAULT_MAX_DELAY_MS = 3_000;
const DEFAULT_BACKOFF_FACTOR = 1.6;
const DEFAULT_MAX_RECHECKS = 40;

/**
 * Classify a readiness probe result into `'stopped' | 'warming' | 'done'`.
 * @param {{ state?: unknown, reasonCode?: unknown, compatible?: unknown, modelCatalogReady?: unknown }} result
 * @returns {{ kind: 'stopped' | 'warming' | 'done', reason: string }}
 */
function classifyProbe(result) {
  const reason = String(result.reasonCode ?? '');
  if (result.compatible === false) return { kind: 'done', reason };
  if (result.state === 'waiting' && STOPPED.has(reason)) return { kind: 'stopped', reason };
  if (result.state === 'waiting' && WARMING.has(reason)) return { kind: 'warming', reason };
  const loading = result.state === 'ready' && result.modelCatalogReady === false &&
    (!reason || reason === 'OK' || reason === 'MODEL_CATALOG_NOT_READY');
  return { kind: loading ? 'warming' : 'done', reason };
}

/**
 * An explicit activation may wake a stopped space once. A running space can
 * still be publishing its model catalog. Only transient readiness states are
 * retried with bounded exponential backoff up to a commercial deadline (45s by
 * default), and the original failure is returned if the budget is exhausted.
 * Passive status reads, cold exports and commit reconciliation do not wake here.
 *
 * @template {{state?: unknown, reasonCode?: unknown, compatible?: unknown, modelCatalogReady?: unknown}} T
 * @param {{
 *   probe: () => Promise<T>,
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
  let sleepStep = 0;
  for (let attempt = 0; ; attempt += 1) {
    const result = await awaitPreparation(signal, probe);
    const { kind, reason } = classifyProbe(result);
    if (kind === 'done') return result;
    const elapsedMs = Math.max(now() - startMs, virtualElapsedMs);
    onProgress?.({ attempt, state: String(result.state ?? ''), reasonCode: reason, elapsedMs });
    const remainingMs = deadlineMs - elapsedMs;
    if (attempt >= maxRechecks || remainingMs <= 0) return result;
    if (kind === 'stopped' && !woke) {
      woke = true;
      await awaitPreparation(signal, wake);
    } else {
      const delayMs = Math.max(1, Math.min(maxDelayMs, Math.round(initialDelayMs * (backoffFactor ** sleepStep)), remainingMs));
      sleepStep += 1;
      await awaitPreparation(signal, () => timers.setTimeout(delayMs, undefined, { signal }));
      virtualElapsedMs += delayMs;
    }
  }
}

module.exports = {
  DEFAULT_DEADLINE_MS,
  DEFAULT_INITIAL_DELAY_MS,
  DEFAULT_MAX_DELAY_MS,
  waitForCloudReadiness,
};
