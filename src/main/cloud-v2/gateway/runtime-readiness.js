'use strict';

const timers = require('node:timers/promises');
const { awaitPreparation } = require('../preparation');

const STOPPED = new Set(['RUNTIME_NOT_RUNNING', 'RUNTIME_STOPPED']);
const WARMING = new Set(['RUNTIME_STARTING', 'MODEL_CATALOG_NOT_READY', 'SESSION_NOT_READY']);
const MAX_RECHECKS = 12;

/**
 * An explicit activation may wake a stopped space once. A running space can
 * still be publishing its model catalog. Only transient readiness states are
 * retried, and the original failure is returned if the budget is exhausted.
 * Passive status reads, cold exports and commit reconciliation do not wake here.
 *
 * @template {{state?: unknown, reasonCode?: unknown, compatible?: unknown, modelCatalogReady?: unknown}} T
 * @param {{probe: () => Promise<T>, wake: () => Promise<unknown>, signal?: AbortSignal}} options
 * @returns {Promise<T>}
 */
async function waitForCloudReadiness({ probe, wake, signal }) {
  let woke = false;
  for (let attempt = 0; ; attempt += 1) {
    const result = await awaitPreparation(signal, probe);
    const reason = String(result.reasonCode ?? '');
    if (attempt === MAX_RECHECKS || result.compatible === false) return result;
    const stopped = result.state === 'waiting' && STOPPED.has(reason);
    const warming = result.state === 'waiting' && WARMING.has(reason);
    // Raw providers can mark the process ready before its catalog. The
    // normalized environment probe reports this same condition as waiting.
    const loading = result.state === 'ready' && result.modelCatalogReady === false &&
      (!reason || reason === 'OK' || reason === 'MODEL_CATALOG_NOT_READY');
    if (!stopped && !warming && !loading) return result;
    if (stopped && !woke) {
      woke = true;
      await awaitPreparation(signal, wake);
    } else {
      await awaitPreparation(signal, () => timers.setTimeout(150 + attempt * 40, undefined, { signal }));
    }
  }
}

module.exports = { waitForCloudReadiness };
