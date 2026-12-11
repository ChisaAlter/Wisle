'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');

/**
 * @typedef {'tool-approval' | 'permission-approval' | 'plan-review' | 'needs_you'} DecisionKind
 * @typedef {'open' | 'resolved' | 'cancelled'} DecisionStatus
 * @typedef {'seen' | 'handled'} HumanObservationState
 *
 * @typedef {object} DecisionActor
 * @property {string} userId
 * @property {string} [channel]
 * @property {string} [source]
 * @property {string} [role]
 *
 * @typedef {object} DecisionRecord
 * @property {string} decisionId
 * @property {DecisionKind} kind
 * @property {string} objectId
 * @property {string} sessionId
 * @property {string | null} runId
 * @property {string} summary
 * @property {unknown} payload
 * @property {number} revision
 * @property {DecisionStatus} status
 * @property {string | null} resolvedAction
 * @property {string | null} resolvedActionId
 * @property {DecisionActor | null} resolvedBy
 * @property {number | null} resolvedAt
 * @property {number} createdAt
 * @property {number} updatedAt
 *
 * @typedef {object} HumanObservationRecord
 * @property {string} userId
 * @property {string | null} decisionId
 * @property {string} objectId
 * @property {number} exactRevision
 * @property {HumanObservationState} state
 * @property {number} observedAt
 *
 * @typedef {object} RegisterDecisionInput
 * @property {string} decisionId
 * @property {DecisionKind} kind
 * @property {string} objectId
 * @property {string} sessionId
 * @property {string | null} [runId]
 * @property {string} summary
 * @property {unknown} [payload]
 * @property {number} [createdAt]
 *
 * @typedef {object} ObserveInput
 * @property {string} userId
 * @property {string | null} [decisionId]
 * @property {string} [objectId]
 * @property {number} exactRevision
 * @property {HumanObservationState} state
 * @property {number} [observedAt]
 *
 * @typedef {object} ActSuccessResult
 * @property {true} ok
 * @property {boolean} replayed
 * @property {string} decisionId
 * @property {DecisionKind} kind
 * @property {string} objectId
 * @property {number} revision
 * @property {string} action
 * @property {string} actionId
 * @property {DecisionActor} actor
 * @property {number} resolvedAt
 * @property {DecisionRecord} decision
 *
 * @typedef {object} ActFailureResult
 * @property {false} ok
 * @property {'not_found' | 'revision_conflict' | 'already_resolved'} code
 * @property {number} [currentRevision]
 * @property {DecisionStatus} [status]
 * @property {string | null} [resolvedAction]
 * @property {string | null} [resolvedActionId]
 *
 * @typedef {ActSuccessResult | ActFailureResult} ActResult
 */

/** @type {readonly DecisionKind[]} */
const DECISION_KINDS = Object.freeze([
  'tool-approval',
  'permission-approval',
  'plan-review',
  'needs_you',
]);

/** @type {ReadonlySet<string>} */
const DECISION_KIND_SET = new Set(DECISION_KINDS);

/** @type {ReadonlySet<string>} */
const OBSERVATION_STATE_SET = new Set(['seen', 'handled']);

const SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS decisions (
  decision_id TEXT PRIMARY KEY,
  kind TEXT NOT NULL CHECK (kind IN ('tool-approval', 'permission-approval', 'plan-review', 'needs_you')),
  object_id TEXT NOT NULL,
  session_id TEXT NOT NULL,
  run_id TEXT,
  summary TEXT NOT NULL,
  payload_json TEXT,
  revision INTEGER NOT NULL CHECK (revision >= 1),
  status TEXT NOT NULL CHECK (status IN ('open', 'resolved', 'cancelled')),
  resolved_action TEXT,
  resolved_action_id TEXT,
  resolved_by_json TEXT,
  resolved_at INTEGER,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_decisions_status_kind
  ON decisions (status, kind, updated_at);

CREATE INDEX IF NOT EXISTS idx_decisions_object
  ON decisions (object_id);

CREATE TABLE IF NOT EXISTS decision_actions (
  decision_id TEXT NOT NULL,
  action_id TEXT NOT NULL,
  expected_revision INTEGER NOT NULL,
  action TEXT NOT NULL,
  actor_json TEXT NOT NULL,
  result_json TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  PRIMARY KEY (decision_id, action_id)
);

CREATE TABLE IF NOT EXISTS human_observations (
  user_id TEXT NOT NULL,
  object_id TEXT NOT NULL,
  exact_revision INTEGER NOT NULL CHECK (exact_revision >= 1),
  state TEXT NOT NULL CHECK (state IN ('seen', 'handled')),
  decision_id TEXT,
  observed_at INTEGER NOT NULL,
  PRIMARY KEY (user_id, object_id, exact_revision, state)
);

CREATE INDEX IF NOT EXISTS idx_human_observations_lookup
  ON human_observations (object_id, exact_revision, user_id);
`;

/** @param {unknown} value @param {string} field @returns {string} */
function requireNonEmpty(value, field) {
  if (typeof value !== 'string' || value.trim() === '') {
    throw new TypeError(`${field} must be a non-empty string`);
  }
  return value.trim();
}

/** @param {unknown} value @returns {string | null} */
function optionalString(value) {
  return typeof value === 'string' && value.trim() !== '' ? value.trim() : null;
}

/** @param {unknown} value @param {string} field @returns {number} */
function requirePositiveInt(value, field) {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 1) {
    throw new TypeError(`${field} must be a positive integer`);
  }
  return value;
}

/** @param {unknown} raw @returns {DecisionActor} */
function normalizeActor(raw) {
  if (typeof raw === 'string') {
    return { userId: requireNonEmpty(raw, 'actor.userId') };
  }
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new TypeError('actor must be an object with userId');
  }
  const obj = /** @type {Record<string, unknown>} */ (raw);
  /** @type {DecisionActor} */
  const actor = { userId: requireNonEmpty(obj.userId, 'actor.userId') };
  const channel = optionalString(obj.channel);
  const source = optionalString(obj.source);
  const role = optionalString(obj.role);
  if (channel) actor.channel = channel;
  if (source) actor.source = source;
  if (role) actor.role = role;
  return actor;
}

/** @param {unknown} raw @returns {string | null} */
function serializeJson(raw) {
  return raw === undefined ? null : JSON.stringify(raw);
}

/** @param {unknown} raw @returns {unknown} */
function parseJson(raw) {
  if (typeof raw !== 'string' || raw === '') return null;
  try {
    return JSON.parse(raw);
  } catch {
    return null;
  }
}

/** @param {Record<string, any> | undefined} row @returns {DecisionRecord | null} */
function mapDecisionRow(row) {
  if (!row) return null;
  return {
    decisionId: String(row.decision_id),
    kind: /** @type {DecisionKind} */ (row.kind),
    objectId: String(row.object_id),
    sessionId: String(row.session_id),
    runId: row.run_id === null || row.run_id === undefined ? null : String(row.run_id),
    summary: String(row.summary),
    payload: parseJson(row.payload_json),
    revision: Number(row.revision),
    status: /** @type {DecisionStatus} */ (row.status),
    resolvedAction: row.resolved_action === null ? null : String(row.resolved_action),
    resolvedActionId: row.resolved_action_id === null ? null : String(row.resolved_action_id),
    resolvedBy: /** @type {DecisionActor | null} */ (parseJson(row.resolved_by_json)),
    resolvedAt: row.resolved_at === null ? null : Number(row.resolved_at),
    createdAt: Number(row.created_at),
    updatedAt: Number(row.updated_at),
  };
}

/** @param {Record<string, any>} row @returns {HumanObservationRecord} */
function mapObservationRow(row) {
  return {
    userId: String(row.user_id),
    decisionId: row.decision_id === null || row.decision_id === undefined ? null : String(row.decision_id),
    objectId: String(row.object_id),
    exactRevision: Number(row.exact_revision),
    state: /** @type {HumanObservationState} */ (row.state),
    observedAt: Number(row.observed_at),
  };
}

/**
 * @param {string} dbPath
 * @returns {DatabaseSync}
 */
function openCoordinatorDb(dbPath) {
  if (dbPath !== ':memory:') {
    fs.mkdirSync(path.dirname(dbPath), { recursive: true });
  }
  const db = new DatabaseSync(dbPath);
  if (dbPath !== ':memory:') {
    db.exec('PRAGMA journal_mode = WAL; PRAGMA synchronous = FULL; PRAGMA busy_timeout = 5000;');
  }
  db.exec('PRAGMA foreign_keys = ON;');
  return db;
}

/**
 * Single-writer source of truth for the four true-blocking decision kinds:
 * `tool-approval`, `permission-approval`, `plan-review`, and `needs_you`.
 */
class DecisionCoordinator {
  /**
   * @param {object} [options]
   * @param {string} [options.dbPath]
   * @param {DatabaseSync} [options.db]
   * @param {() => number} [options.nowImpl]
   */
  constructor(options = {}) {
    this._ownsDb = !options.db;
    this.db = options.db || openCoordinatorDb(options.dbPath || ':memory:');
    this._now = typeof options.nowImpl === 'function' ? options.nowImpl : Date.now;
    this._txDepth = 0;
    this._savepointSeq = 0;

    this.db.exec(SCHEMA_SQL);

    this._stmts = {
      getDecision: this.db.prepare('SELECT * FROM decisions WHERE decision_id = ?'),
      insertDecision: this.db.prepare(`
        INSERT INTO decisions (
          decision_id, kind, object_id, session_id, run_id, summary, payload_json,
          revision, status, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, 1, 'open', ?, ?)
      `),
      bumpRevision: this.db.prepare(`
        UPDATE decisions
        SET revision = revision + 1,
            payload_json = ?,
            summary = ?,
            updated_at = ?
        WHERE decision_id = ? AND status = 'open'
      `),
      resolveCas: this.db.prepare(`
        UPDATE decisions
        SET status = 'resolved',
            resolved_action = ?,
            resolved_action_id = ?,
            resolved_by_json = ?,
            resolved_at = ?,
            updated_at = ?
        WHERE decision_id = ? AND revision = ? AND status = 'open'
      `),
      cancelOpen: this.db.prepare(`
        UPDATE decisions
        SET status = 'cancelled',
            updated_at = ?
        WHERE decision_id = ? AND status = 'open'
      `),
      getAction: this.db.prepare(
        'SELECT result_json FROM decision_actions WHERE decision_id = ? AND action_id = ?',
      ),
      insertAction: this.db.prepare(`
        INSERT INTO decision_actions (
          decision_id, action_id, expected_revision, action, actor_json, result_json, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?)
      `),
      upsertObservation: this.db.prepare(`
        INSERT INTO human_observations (
          user_id, object_id, exact_revision, state, decision_id, observed_at
        ) VALUES (?, ?, ?, ?, ?, ?)
        ON CONFLICT(user_id, object_id, exact_revision, state)
        DO UPDATE SET
          decision_id = COALESCE(excluded.decision_id, human_observations.decision_id),
          observed_at = excluded.observed_at
      `),
      getObservation: this.db.prepare(`
        SELECT * FROM human_observations
        WHERE user_id = ? AND object_id = ? AND exact_revision = ? AND state = ?
      `),
      listObservationsByObject: this.db.prepare(`
        SELECT * FROM human_observations
        WHERE user_id = ? AND object_id = ? AND exact_revision = ?
      `),
      listOpenAll: this.db.prepare(
        "SELECT * FROM decisions WHERE status = 'open' ORDER BY created_at ASC, decision_id ASC",
      ),
      listOpenByKind: this.db.prepare(
        "SELECT * FROM decisions WHERE status = 'open' AND kind = ? ORDER BY created_at ASC, decision_id ASC",
      ),
    };
  }

  /**
   * Execute `fn` inside an atomic SQLite transaction (supports nesting via SAVEPOINT).
   * Shared with `DeliveryLedger` so decisions, observations, and claims linearize atomically.
   * @template T
   * @param {() => T} fn
   * @returns {T}
   */
  runInTransaction(fn) {
    if (this._txDepth === 0) {
      this.db.exec('BEGIN IMMEDIATE');
      this._txDepth = 1;
      try {
        const result = fn();
        this.db.exec('COMMIT');
        return result;
      } catch (error) {
        try {
          this.db.exec('ROLLBACK');
        } catch {
          // Ignore rollback failure when transaction is already aborted.
        }
        throw error;
      } finally {
        this._txDepth = 0;
      }
    }
    const sp = `sp_${++this._savepointSeq}`;
    this.db.exec(`SAVEPOINT ${sp}`);
    this._txDepth += 1;
    try {
      const result = fn();
      this.db.exec(`RELEASE SAVEPOINT ${sp}`);
      return result;
    } catch (error) {
      try {
        this.db.exec(`ROLLBACK TO SAVEPOINT ${sp}`);
        this.db.exec(`RELEASE SAVEPOINT ${sp}`);
      } catch {
        // Ignore savepoint rollback failure.
      }
      throw error;
    } finally {
      this._txDepth -= 1;
    }
  }

  /**
   * Idempotently register a blocking decision (`revision = 1`, `status = 'open'`).
   * @param {RegisterDecisionInput} input
   * @returns {{ created: boolean, decision: DecisionRecord }}
   */
  register(input) {
    const decisionId = requireNonEmpty(input?.decisionId, 'decisionId');
    const kind = requireNonEmpty(input?.kind, 'kind');
    if (!DECISION_KIND_SET.has(kind)) {
      throw new TypeError(`Unsupported decision kind: ${kind}`);
    }
    const objectId = requireNonEmpty(input?.objectId, 'objectId');
    const sessionId = requireNonEmpty(input?.sessionId, 'sessionId');
    const runId = optionalString(input?.runId);
    const summary = typeof input?.summary === 'string' ? input.summary : '';
    const createdAt = typeof input?.createdAt === 'number' ? input.createdAt : this._now();

    return this.runInTransaction(() => {
      const existing = mapDecisionRow(this._stmts.getDecision.get(decisionId));
      if (existing) return { created: false, decision: existing };
      this._stmts.insertDecision.run(
        decisionId,
        kind,
        objectId,
        sessionId,
        runId,
        summary,
        serializeJson(input?.payload),
        createdAt,
        createdAt,
      );
      const created = /** @type {DecisionRecord} */ (
        mapDecisionRow(this._stmts.getDecision.get(decisionId))
      );
      return { created: true, decision: created };
    });
  }

  /**
   * Atomically advance an open decision's revision and payload.
   * @param {string} decisionId
   * @param {unknown} nextPayload
   * @param {{ summary?: string, updatedAt?: number }} [options]
   * @returns {{ ok: true, revision: number, decision: DecisionRecord } | { ok: false, code: 'not_found' | 'already_resolved', currentRevision?: number, status?: DecisionStatus, decision?: DecisionRecord }}
   */
  bumpRevision(decisionId, nextPayload, options = {}) {
    const cleanId = requireNonEmpty(decisionId, 'decisionId');
    const now = typeof options.updatedAt === 'number' ? options.updatedAt : this._now();
    return this.runInTransaction(() => {
      const current = mapDecisionRow(this._stmts.getDecision.get(cleanId));
      if (!current) return { ok: false, code: 'not_found' };
      if (current.status !== 'open') {
        return {
          ok: false,
          code: 'already_resolved',
          currentRevision: current.revision,
          status: current.status,
          decision: current,
        };
      }
      const nextSummary = typeof options.summary === 'string' ? options.summary : current.summary;
      this._stmts.bumpRevision.run(serializeJson(nextPayload), nextSummary, now, cleanId);
      const updated = /** @type {DecisionRecord} */ (
        mapDecisionRow(this._stmts.getDecision.get(cleanId))
      );
      return { ok: true, revision: updated.revision, decision: updated };
    });
  }

  /**
   * Cancel an open decision (e.g. upstream gateway cancel).
   * @param {string} decisionId
   * @param {{ updatedAt?: number }} [options]
   * @returns {{ ok: true, decision: DecisionRecord } | { ok: false, code: 'not_found' | 'already_resolved', decision?: DecisionRecord }}
   */
  cancel(decisionId, options = {}) {
    const cleanId = requireNonEmpty(decisionId, 'decisionId');
    const now = typeof options.updatedAt === 'number' ? options.updatedAt : this._now();
    return this.runInTransaction(() => {
      const current = mapDecisionRow(this._stmts.getDecision.get(cleanId));
      if (!current) return { ok: false, code: 'not_found' };
      if (current.status !== 'open') {
        return { ok: false, code: 'already_resolved', decision: current };
      }
      this._stmts.cancelOpen.run(now, cleanId);
      const updated = /** @type {DecisionRecord} */ (
        mapDecisionRow(this._stmts.getDecision.get(cleanId))
      );
      return { ok: true, decision: updated };
    });
  }

  /**
   * Single CAS + `actionId`-idempotent decision settlement entry point for all four kinds.
   * Atomically resolves `(decisionId, expectedRevision)` and writes
   * `humanObservation(actor.userId, objectId, expectedRevision, 'handled')`.
   * @param {string} decisionId
   * @param {number} expectedRevision
   * @param {string} action
   * @param {string} actionId
   * @param {DecisionActor | string} actor
   * @param {{ actedAt?: number }} [options]
   * @returns {ActResult}
   */
  act(decisionId, expectedRevision, action, actionId, actor, options = {}) {
    const cleanId = requireNonEmpty(decisionId, 'decisionId');
    const rev = requirePositiveInt(expectedRevision, 'expectedRevision');
    const cleanAction = requireNonEmpty(action, 'action');
    const cleanActionId = requireNonEmpty(actionId, 'actionId');
    const normActor = normalizeActor(actor);
    const now = typeof options.actedAt === 'number' ? options.actedAt : this._now();

    return this.runInTransaction(() => {
      const priorAction = /** @type {{ result_json?: string } | undefined} */ (
        this._stmts.getAction.get(cleanId, cleanActionId)
      );
      if (priorAction && typeof priorAction.result_json === 'string') {
        const stored = /** @type {ActSuccessResult} */ (JSON.parse(priorAction.result_json));
        return { ...stored, replayed: true };
      }

      const current = mapDecisionRow(this._stmts.getDecision.get(cleanId));
      if (!current) return { ok: false, code: 'not_found' };
      if (current.status !== 'open') {
        return {
          ok: false,
          code: 'already_resolved',
          currentRevision: current.revision,
          status: current.status,
          resolvedAction: current.resolvedAction,
          resolvedActionId: current.resolvedActionId,
        };
      }
      if (current.revision !== rev) {
        return { ok: false, code: 'revision_conflict', currentRevision: current.revision };
      }

      const actorJson = JSON.stringify(normActor);
      const update = this._stmts.resolveCas.run(
        cleanAction,
        cleanActionId,
        actorJson,
        now,
        now,
        cleanId,
        rev,
      );
      if (Number(update.changes) !== 1) {
        const latest = mapDecisionRow(this._stmts.getDecision.get(cleanId));
        return latest && latest.status !== 'open'
          ? { ok: false, code: 'already_resolved', currentRevision: latest.revision, status: latest.status }
          : { ok: false, code: 'revision_conflict', currentRevision: latest?.revision ?? rev };
      }

      this._stmts.upsertObservation.run(
        normActor.userId,
        current.objectId,
        rev,
        'handled',
        cleanId,
        now,
      );

      const resolved = /** @type {DecisionRecord} */ (
        mapDecisionRow(this._stmts.getDecision.get(cleanId))
      );
      /** @type {ActSuccessResult} */
      const result = {
        ok: true,
        replayed: false,
        decisionId: cleanId,
        kind: resolved.kind,
        objectId: resolved.objectId,
        revision: rev,
        action: cleanAction,
        actionId: cleanActionId,
        actor: normActor,
        resolvedAt: now,
        decision: resolved,
      };
      this._stmts.insertAction.run(
        cleanId,
        cleanActionId,
        rev,
        cleanAction,
        actorJson,
        JSON.stringify(result),
        now,
      );
      return result;
    });
  }

  /**
   * Record a `humanObservation` strictly bound to `(userId, objectId, exactRevision, state)`.
   * `'seen'` only suppresses duplicate reminders for that user at `exactRevision` and NEVER closes the decision.
   * @param {ObserveInput} input
   * @returns {{ ok: true, observation: HumanObservationRecord }}
   */
  observe(input) {
    const userId = requireNonEmpty(input?.userId, 'userId');
    const exactRevision = requirePositiveInt(input?.exactRevision, 'exactRevision');
    const state = requireNonEmpty(input?.state, 'state');
    if (!OBSERVATION_STATE_SET.has(state)) {
      throw new TypeError(`Unsupported human observation state: ${state}`);
    }
    const decisionId = optionalString(input?.decisionId);
    const observedAt = typeof input?.observedAt === 'number' ? input.observedAt : this._now();

    return this.runInTransaction(() => {
      let objectId = optionalString(input?.objectId);
      if (!objectId && decisionId) {
        const dec = mapDecisionRow(this._stmts.getDecision.get(decisionId));
        objectId = dec?.objectId ?? null;
      }
      if (!objectId) {
        throw new TypeError('objectId is required for observe');
      }
      this._stmts.upsertObservation.run(
        userId,
        objectId,
        exactRevision,
        state,
        decisionId,
        observedAt,
      );
      const saved = /** @type {Record<string, any>} */ (
        this._stmts.getObservation.get(userId, objectId, exactRevision, state)
      );
      return { ok: true, observation: mapObservationRow(saved) };
    });
  }

  /** @param {string} decisionId @returns {DecisionRecord | null} */
  get(decisionId) {
    const cleanId = optionalString(decisionId);
    if (!cleanId) return null;
    return mapDecisionRow(this._stmts.getDecision.get(cleanId));
  }

  /**
   * @param {{ kind?: DecisionKind }} [filter]
   * @returns {DecisionRecord[]}
   */
  listOpen(filter = {}) {
    const rows = filter.kind
      ? this._stmts.listOpenByKind.all(filter.kind)
      : this._stmts.listOpenAll.all();
    return rows
      .map((row) => mapDecisionRow(/** @type {Record<string, any>} */ (row)))
      .filter((item) => item !== null);
  }

  /**
   * @param {{ userId: string, objectId: string, exactRevision: number, state: HumanObservationState }} query
   * @returns {HumanObservationRecord | null}
   */
  getObservation(query) {
    const row = /** @type {Record<string, any> | undefined} */ (
      this._stmts.getObservation.get(query.userId, query.objectId, query.exactRevision, query.state)
    );
    return row ? mapObservationRow(row) : null;
  }

  /**
   * Return matching human observation states for `(userId, objectId, exactRevision)`.
   * @param {{ userId: string, objectId: string, exactRevision: number }} query
   * @returns {HumanObservationRecord[]}
   */
  getObservationsForRevision(query) {
    const rows = this._stmts.listObservationsByObject.all(
      query.userId,
      query.objectId,
      query.exactRevision,
    );
    return rows.map((row) => mapObservationRow(/** @type {Record<string, any>} */ (row)));
  }

  close() {
    if (this._ownsDb) {
      this.db.close();
    }
  }
}

/**
 * @param {ConstructorParameters<typeof DecisionCoordinator>[0]} [options]
 * @returns {DecisionCoordinator}
 */
function createDecisionCoordinator(options = {}) {
  return new DecisionCoordinator(options);
}

module.exports = {
  DECISION_KINDS,
  DecisionCoordinator,
  createDecisionCoordinator,
};
