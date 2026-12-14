'use strict';

const { DatabaseSync } = require('node:sqlite');
const { createCloudError, isPlainObject, normalizeNonEmptyId } = require('./crypto-envelope');

/** Store integer microdollars so a series of small reservations cannot round
 * its way over the limit. This is the desktop guard, not a provider invoice.
 * @param {unknown} amount @param {string} field */
function micros(amount, field) {
  const value = Math.round(Number(amount) * 1_000_000);
  if (!Number.isSafeInteger(value) || Number(amount) < 0) {
    throw createCloudError('VALIDATION_ERROR', field + ' must be a non-negative finite number');
  }
  return value;
}

/**
 * A dispatch can outlive both Electron and a sign-in. Use the same account,
 * node and Space partition for reservations, usage IDs and totals.
 * @param {{ file?: string, scope: () => string, getBudgetLimitUsd?: () => number | null | undefined, now: () => number }} opts
 */
function createDispatchBillingLedger(opts) {
  /** @type {DatabaseSync | undefined} */
  let connection;
  function database() {
    if (connection) return connection;
    const db = new DatabaseSync(opts.file ?? ':memory:');
    db.exec(`
      PRAGMA busy_timeout=3000;
      CREATE TABLE IF NOT EXISTS dispatch_budget (
        scope TEXT NOT NULL, dispatch TEXT NOT NULL, status TEXT NOT NULL,
        estimate INTEGER NOT NULL, actual INTEGER, usage TEXT, record TEXT NOT NULL,
        PRIMARY KEY(scope, dispatch), UNIQUE(scope, usage)
      );
      CREATE TABLE IF NOT EXISTS dispatch_meter (
        scope TEXT NOT NULL, dispatch TEXT NOT NULL, event TEXT NOT NULL,
        total INTEGER NOT NULL, trigger_event TEXT,
        PRIMARY KEY(scope, event)
      );
      CREATE INDEX IF NOT EXISTS dispatch_meter_totals ON dispatch_meter(scope, dispatch);
    `);
    connection = db;
    return db;
  }

  /** @param {string} id */
  function getReservation(id) {
    const row = database().prepare('SELECT record FROM dispatch_budget WHERE scope=? AND dispatch=?').get(opts.scope(), id.trim());
    return row ? JSON.parse(String(row.record)) : null;
  }

  function summary() {
    const row = database().prepare(`
      SELECT sum(CASE WHEN status='reserved' THEN estimate ELSE 0 END) reserved,
        sum(actual) settled, count(*) FILTER (WHERE status='settled' AND actual IS NULL) unpriced
      FROM dispatch_budget WHERE scope=?
    `).get(opts.scope());
    const limit = opts.getBudgetLimitUsd?.();
    const budgetLimitUsd = typeof limit === 'number' && Number.isFinite(limit) && limit >= 0 ? limit : null;
    const reserved = Number(row?.reserved ?? 0);
    const settled = Number(row?.settled ?? 0);
    return {
      budgetLimitUsd, reservedUsd: reserved / 1e6, settledUsd: settled / 1e6,
      unpriced: Number(row?.unpriced ?? 0),
      remainingUsd: budgetLimitUsd === null ? null : Math.max(0, micros(budgetLimitUsd, 'budgetLimitUsd') - reserved - settled) / 1e6,
    };
  }

  /** @param {Record<string, any>} payload @param {string} id @param {any} previous */
  function reserve(payload, id, previous) {
    const estimate = micros(payload.estimatedUsd, 'estimatedUsd');
    if (previous) {
      if (previous.status === 'reserved' && previous.estimatedUsd === estimate / 1e6) return previous;
      throw createCloudError(previous.status === 'settled' ? 'BILLING_ALREADY_SETTLED' : 'BILLING_RESERVATION_CONFLICT',
        'Dispatch already has a different or closed reservation');
    }
    const { remainingUsd } = summary();
    if (remainingUsd !== null && estimate / 1e6 > remainingUsd) {
      throw createCloudError('BILLING_INSUFFICIENT_BUDGET', 'Estimated cost exceeds remaining budget $' + remainingUsd);
    }
    const reservationId = typeof payload.reservationId === 'string' && payload.reservationId.trim()
      ? normalizeNonEmptyId(payload.reservationId, 'reservationId', 128) : 'res_' + id;
    const now = opts.now();
    return {
      dispatchId: id, reservationId, estimatedUsd: estimate / 1e6, actualUsd: null, usageEventId: null,
      status: 'reserved', reason: '', createdAtMs: now, updatedAtMs: now,
    };
  }

  /** @param {Record<string, any>} payload @param {string} id @param {any} previous */
  function settle(payload, id, previous) {
    const usageEventId = normalizeNonEmptyId(payload.usageEventId, 'usageEventId', 128);
    const row = database().prepare('SELECT dispatch FROM dispatch_budget WHERE scope=? AND usage=?').get(opts.scope(), usageEventId);
    if (row && row.dispatch !== id) throw createCloudError('BILLING_SETTLE_CONFLICT', 'Usage event belongs to another dispatch');
    if (!previous) throw createCloudError('BILLING_RESERVATION_NOT_FOUND', 'No reservation found for dispatch ' + id);
    if (previous.status === 'released') throw createCloudError('BILLING_RESERVATION_RELEASED', 'Reservation already released');
    const actualUsd = payload.costKnown === false ? null : micros(payload.actualUsd, 'actualUsd') / 1e6;
    if (previous.status === 'settled') {
      if (previous.usageEventId === usageEventId && previous.actualUsd === actualUsd) return previous;
      throw createCloudError('BILLING_SETTLE_CONFLICT', 'Dispatch already settled with a different usage event or amount');
    }
    return { ...previous, actualUsd, usageEventId, status: 'settled', updatedAtMs: opts.now() };
  }

  /**
   * Persist the accepted delta and the first cap crossing together. A retry
   * after closing Electron must neither lose earlier spend nor add it twice.
   * @param {Record<string, any>} input
   */
  function meter(input) {
    const id = normalizeNonEmptyId(input.dispatchId, 'dispatchId', 128);
    const event = normalizeNonEmptyId(input.usageEventId, 'usageEventId', 128);
    const scope = opts.scope();
    const db = database();
    db.exec('BEGIN IMMEDIATE');
    try {
      const bound = getReservation(id);
      if (bound?.status !== 'reserved') throw createCloudError('METERING_RESERVATION_INACTIVE', 'No active reservation');
      const previous = db.prepare('SELECT dispatch FROM dispatch_meter WHERE scope=? AND event=?').get(scope, event);
      if (previous && previous.dispatch !== id) throw createCloudError('METERING_EVENT_CONFLICT', 'This event belongs to another dispatch');
      const last = db.prepare('SELECT total,trigger_event FROM dispatch_meter WHERE scope=? AND dispatch=? ORDER BY rowid DESC LIMIT 1').get(scope, id);
      let total = Number(last?.total ?? 0);
      let trigger = last?.trigger_event ? String(last.trigger_event) : null;
      if (!previous && !trigger) {
        total = input.cumulativeUsd === undefined
          ? total + micros(input.deltaUsd, 'deltaUsd')
          : Math.max(total, micros(input.cumulativeUsd, 'cumulativeUsd'));
        if (!Number.isSafeInteger(total)) throw createCloudError('VALIDATION_ERROR', 'Invalid cumulative cost');
        const cap = Math.min(bound.estimatedUsd, input.hardCapUsd ?? bound.estimatedUsd);
        if (total >= micros(cap, 'hardCapUsd')) trigger = event;
        db.prepare('INSERT INTO dispatch_meter VALUES (?,?,?,?,?)').run(scope, id, event, total, trigger);
      }
      db.exec('COMMIT');
      return { cumulativeUsd: total / 1e6, duplicate: Boolean(previous), trigger };
    } catch (error) {
      db.exec('ROLLBACK');
      throw error;
    }
  }

  /** @param {Record<string, any>} payload */
  function handle(payload) {
    if (!isPlainObject(payload)) throw createCloudError('VALIDATION_ERROR', 'cloud-billing requires an object');
    const action = String(payload.action ?? '').trim();
    const id = normalizeNonEmptyId(payload.dispatchId, 'dispatchId', 128);
    const db = database();
    db.exec('BEGIN IMMEDIATE');
    try {
      const previous = getReservation(id);
      let reservation;
      if (action === 'reserve') reservation = reserve(payload, id, previous);
      else if (action === 'settle') reservation = settle(payload, id, previous);
      else if (action === 'release') {
        if (previous?.status === 'settled') throw createCloudError('BILLING_ALREADY_SETTLED', 'Cannot release settled dispatch ' + id);
        reservation = previous?.status === 'reserved' ? { ...previous, status: 'released', updatedAtMs: opts.now() } : previous;
      } else throw createCloudError('VALIDATION_ERROR', 'Unsupported cloud-billing action: ' + action);
      const idempotent = reservation === previous;
      if (!idempotent) {
        if (typeof payload.reason === 'string') reservation.reason = payload.reason.slice(0, 200);
        db.prepare(`
          INSERT INTO dispatch_budget VALUES (?,?,?,?,?,?,?)
          ON CONFLICT(scope, dispatch) DO UPDATE SET status=excluded.status,
            actual=excluded.actual, usage=excluded.usage, record=excluded.record
        `).run(opts.scope(), id, reservation.status, micros(reservation.estimatedUsd, 'estimatedUsd'),
          reservation.actualUsd === null ? null : micros(reservation.actualUsd, 'actualUsd'), reservation.usageEventId, JSON.stringify(reservation));
      }
      const result = { ok: true, idempotent, reservation, ...summary(), ...(action === 'release' ? { released: Boolean(reservation) } : {}) };
      db.exec('COMMIT');
      return result;
    } catch (error) {
      db.exec('ROLLBACK');
      throw error;
    }
  }

  return {
    handle, getReservation, meter,
    reserve: (/** @type {any} */ request) => handle({ ...request, action: 'reserve' }),
    settle: (/** @type {any} */ request) => handle({ ...request, action: 'settle' }),
    release: (/** @type {any} */ request) => handle({ ...request, action: 'release' }),
    close() { connection?.close(); connection = undefined; },
  };
}

module.exports = { createDispatchBillingLedger };
