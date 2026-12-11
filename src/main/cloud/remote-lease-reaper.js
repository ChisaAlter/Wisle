'use strict';

const crypto = require('node:crypto');
const { killProcessTree } = require('../../shared/process-tree');
const { createCloudError, errorMessageOf } = require('./crypto-envelope');

const DEFAULT_LEASE_TTL_MS = 60_000;
const MIN_LEASE_TTL_MS = 10;
const MAX_LEASE_TTL_MS = 24 * 60 * 60 * 1000;

/**
 * Clamp requested lease TTL into `[minTtlMs, maxTtlMs]`.
 * @param {unknown} rawTtlMs
 * @param {number} defaultTtlMs
 * @param {number} minTtlMs
 * @param {number} maxTtlMs
 * @returns {number}
 */
function normalizeLeaseTtlMs(rawTtlMs, defaultTtlMs, minTtlMs, maxTtlMs) {
  if (rawTtlMs === undefined || rawTtlMs === null) return defaultTtlMs;
  const num = Number(rawTtlMs);
  if (!Number.isFinite(num) || num <= 0) {
    throw createCloudError('VALIDATION_ERROR', 'leaseTtlMs must be a positive finite number');
  }
  return Math.max(minTtlMs, Math.min(maxTtlMs, Math.trunc(num)));
}

/**
 * Create a local node-side lease reaper that binds expiry timers (with heartbeat renewal)
 * and process-group/resource teardown callbacks to port forwards, dev loops, and managed workers.
 *
 * When the control plane disconnects or crashes, expiry timers fire locally and
 * idempotently kill process trees and release resources without requiring controller connectivity.
 * @param {{
 *   defaultTtlMs?: number,
 *   minTtlMs?: number,
 *   maxTtlMs?: number,
 *   killTreeImpl?: typeof killProcessTree,
 *   now?: () => number,
 *   onReaped?: (event: { leaseId: string, kind: string, resourceId: string, pid: number | null, reason: string, reapedAtMs: number }) => void,
 *   log?: (line: string) => void,
 * }} [options]
 */
function createRemoteLeaseReaper(options = {}) {
  const minTtlMs = Number.isFinite(options.minTtlMs) && Number(options.minTtlMs) > 0
    ? Math.trunc(Number(options.minTtlMs))
    : MIN_LEASE_TTL_MS;
  const maxTtlMs = Number.isFinite(options.maxTtlMs) && Number(options.maxTtlMs) >= minTtlMs
    ? Math.trunc(Number(options.maxTtlMs))
    : MAX_LEASE_TTL_MS;
  const defaultTtlMs = normalizeLeaseTtlMs(options.defaultTtlMs, DEFAULT_LEASE_TTL_MS, minTtlMs, maxTtlMs);
  const killTreeImpl = typeof options.killTreeImpl === 'function' ? options.killTreeImpl : killProcessTree;
  const now = typeof options.now === 'function' ? options.now : () => Date.now();
  const onReaped = typeof options.onReaped === 'function' ? options.onReaped : () => {};
  const log = typeof options.log === 'function' ? options.log : () => {};

  /**
   * @type {Map<string, {
   *   leaseId: string,
   *   kind: string,
   *   resourceId: string,
   *   pid: number | null,
   *   ttlMs: number,
   *   createdAtMs: number,
   *   expiresAtMs: number,
   *   renewedCount: number,
   *   released: boolean,
   *   reaping: Promise<any> | null,
   *   timer: ReturnType<typeof setTimeout> | null,
   *   onExpire: ((ctx: { leaseId: string, kind: string, resourceId: string, pid: number | null, reason: string }) => Promise<void> | void) | null,
   *   metadata: Record<string, any>,
   * }>}
   */
  const leases = new Map();

  /** @param {{ timer: ReturnType<typeof setTimeout> | null }} record */
  function clearLeaseTimer(record) {
    if (!record.timer) return;
    clearTimeout(record.timer);
    record.timer = null;
  }

  /** @param {any} record @param {number} delayMs */
  function armLeaseTimer(record, delayMs) {
    clearLeaseTimer(record);
    record.timer = setTimeout(() => {
      record.timer = null;
      void reapLease(record.leaseId, 'lease_expired').catch((err) => {
        log(`[remote-lease-reaper] failed to reap ${record.leaseId}: ${errorMessageOf(err)}`);
      });
    }, delayMs);
    if (typeof record.timer.unref === 'function') record.timer.unref();
  }

  /** @param {any} record */
  function toPublicSnapshot(record) {
    return {
      leaseId: record.leaseId,
      kind: record.kind,
      resourceId: record.resourceId,
      pid: record.pid,
      ttlMs: record.ttlMs,
      createdAtMs: record.createdAtMs,
      expiresAtMs: record.expiresAtMs,
      renewedCount: record.renewedCount,
      metadata: { ...record.metadata },
    };
  }

  /**
   * Idempotently reap a lease: kill its process group (if `pid` bound) and invoke `onExpire`.
   * @param {string} leaseId
   * @param {string} [reason]
   */
  async function reapLease(leaseId, reason = 'lease_expired') {
    const record = leases.get(leaseId);
    if (!record) {
      return { ok: true, leaseId, alreadyReleased: true };
    }
    if (record.reaping) return await record.reaping;
    if (record.released) {
      leases.delete(leaseId);
      return { ok: true, leaseId, alreadyReleased: true };
    }

    record.released = true;
    clearLeaseTimer(record);
    leases.delete(leaseId);

    const run = (async () => {
      if (Number.isInteger(record.pid) && Number(record.pid) > 0) {
        try {
          await killTreeImpl(Number(record.pid), { graceMs: 1000 });
        } catch (err) {
          log(`[remote-lease-reaper] killProcessTree(${record.pid}) error: ${errorMessageOf(err)}`);
        }
      }
      if (typeof record.onExpire === 'function') {
        try {
          await record.onExpire({
            leaseId: record.leaseId,
            kind: record.kind,
            resourceId: record.resourceId,
            pid: record.pid,
            reason,
          });
        } catch (err) {
          log(`[remote-lease-reaper] onExpire(${record.leaseId}) error: ${errorMessageOf(err)}`);
        }
      }
      const event = {
        leaseId: record.leaseId,
        kind: record.kind,
        resourceId: record.resourceId,
        pid: record.pid,
        reason,
        reapedAtMs: now(),
      };
      try {
        onReaped(event);
      } catch (err) {
        log(`[remote-lease-reaper] onReaped listener error: ${errorMessageOf(err)}`);
      }
      return { ok: true, leaseId: record.leaseId, alreadyReleased: false, reason };
    })();

    record.reaping = run;
    return await run;
  }

  /**
   * Register a resource/process under a local expiry lease.
   * @param {{
   *   leaseId?: string,
   *   kind: string,
   *   resourceId: string,
   *   ttlMs?: number,
   *   pid?: number | null,
   *   onExpire?: (ctx: { leaseId: string, kind: string, resourceId: string, pid: number | null, reason: string }) => Promise<void> | void,
   *   metadata?: Record<string, any>,
   * }} params
   */
  function registerLease(params) {
    if (!params || typeof params !== 'object') {
      throw createCloudError('VALIDATION_ERROR', 'registerLease requires an options object');
    }
    const kind = typeof params.kind === 'string' && params.kind.trim() ? params.kind.trim() : 'worker';
    const resourceId = typeof params.resourceId === 'string' && params.resourceId.trim()
      ? params.resourceId.trim()
      : '';
    if (!resourceId) {
      throw createCloudError('VALIDATION_ERROR', 'registerLease requires non-empty resourceId');
    }
    const leaseId = typeof params.leaseId === 'string' && params.leaseId.trim()
      ? params.leaseId.trim()
      : `lease_${crypto.randomUUID().replaceAll('-', '').slice(0, 12)}`;
    if (leases.has(leaseId)) {
      throw createCloudError('LEASE_CONFLICT', `Lease already registered: ${leaseId}`);
    }
    const ttlMs = normalizeLeaseTtlMs(params.ttlMs, defaultTtlMs, minTtlMs, maxTtlMs);
    const createdAtMs = now();
    const pid = Number.isInteger(params.pid) && Number(params.pid) > 0 ? Number(params.pid) : null;
    const record = {
      leaseId,
      kind,
      resourceId,
      pid,
      ttlMs,
      createdAtMs,
      expiresAtMs: createdAtMs + ttlMs,
      renewedCount: 0,
      released: false,
      reaping: null,
      timer: null,
      onExpire: typeof params.onExpire === 'function' ? params.onExpire : null,
      metadata: params.metadata && typeof params.metadata === 'object' ? { ...params.metadata } : {},
    };
    leases.set(leaseId, record);
    armLeaseTimer(record, ttlMs);
    return toPublicSnapshot(record);
  }

  /**
   * Heartbeat / renew an active lease before expiry. Expired or released leases cannot resurrect.
   * @param {string} leaseId
   * @param {{ ttlMs?: number }} [opts]
   */
  function heartbeat(leaseId, opts = {}) {
    const id = typeof leaseId === 'string' ? leaseId.trim() : '';
    const record = leases.get(id);
    if (!record || record.released) {
      return { ok: false, code: 'LEASE_NOT_FOUND', error: `Lease not found or already expired: ${id}` };
    }
    const currentNow = now();
    if (currentNow >= record.expiresAtMs) {
      void reapLease(id, 'lease_expired').catch(() => undefined);
      return { ok: false, code: 'LEASE_EXPIRED', error: `Lease already expired: ${id}` };
    }
    const nextTtlMs = opts?.ttlMs !== undefined
      ? normalizeLeaseTtlMs(opts.ttlMs, record.ttlMs, minTtlMs, maxTtlMs)
      : record.ttlMs;
    record.ttlMs = nextTtlMs;
    record.expiresAtMs = currentNow + nextTtlMs;
    record.renewedCount += 1;
    armLeaseTimer(record, nextTtlMs);
    return { ok: true, lease: toPublicSnapshot(record) };
  }

  /**
   * Release a lease idempotently (optionally running its cleanup callback).
   * @param {string} leaseId
   * @param {{ invokeCleanup?: boolean, reason?: string }} [opts]
   */
  async function release(leaseId, opts = {}) {
    const id = typeof leaseId === 'string' ? leaseId.trim() : '';
    const record = leases.get(id);
    if (!record) {
      return { ok: true, leaseId: id, alreadyReleased: true };
    }
    if (opts.invokeCleanup === true) {
      return await reapLease(id, opts.reason || 'manual_release');
    }
    record.released = true;
    clearLeaseTimer(record);
    leases.delete(id);
    return { ok: true, leaseId: id, alreadyReleased: false };
  }

  /** Sweep and reap any leases whose `expiresAtMs <= now()`. */
  async function reapExpiredNow() {
    const currentNow = now();
    const expiredIds = [];
    for (const [id, record] of leases.entries()) {
      if (!record.released && currentNow >= record.expiresAtMs) {
        expiredIds.push(id);
      }
    }
    const results = await Promise.all(expiredIds.map((id) => reapLease(id, 'lease_expired')));
    return { reapedCount: results.filter((r) => !r.alreadyReleased).length, results };
  }

  /** @param {string} leaseId */
  function getLease(leaseId) {
    const record = leases.get(String(leaseId || '').trim());
    return record && !record.released ? toPublicSnapshot(record) : null;
  }

  function listLeases() {
    return Array.from(leases.values())
      .filter((r) => !r.released)
      .map(toPublicSnapshot);
  }

  async function dispose() {
    const ids = Array.from(leases.keys());
    await Promise.all(ids.map((id) => reapLease(id, 'reaper_disposed')));
  }

  return {
    registerLease,
    heartbeat,
    renewLease: heartbeat,
    release,
    reapLease,
    reapExpiredNow,
    getLease,
    listLeases,
    dispose,
  };
}

module.exports = {
  createRemoteLeaseReaper,
};
