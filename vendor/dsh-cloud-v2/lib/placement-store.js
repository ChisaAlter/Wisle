import { DatabaseSync } from 'node:sqlite';
import { chmodSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { check } from './placement-files.js';

/** @typedef {import("./placement-types.js").Operation} Operation */
/** @typedef {import("./placement-types.js").Migration} Migration */

// Only the Host owns this journal. Electron's WAL records remote effects.
// No Harness database, workspace or bot table is mutated by the journal.
/** @param {string} home */
export function openPlacementStore(home) {
  const dir = join(home, 'cloud-v2-placement');
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const path = join(dir, 'leases.sqlite');
  const db = new DatabaseSync(path);
  chmodSync(path, 0o600);
  db.exec(`
    PRAGMA synchronous=FULL;
    PRAGMA busy_timeout=3000;
    PRAGMA secure_delete=ON;
    CREATE TABLE IF NOT EXISTS operations(
      id TEXT PRIMARY KEY, phase TEXT NOT NULL, kind TEXT NOT NULL, entity TEXT NOT NULL,
      data TEXT NOT NULL, payload TEXT
    );
    CREATE TABLE IF NOT EXISTS owners(
      kind TEXT NOT NULL, entity TEXT NOT NULL, id TEXT NOT NULL, state TEXT NOT NULL,
      generation INTEGER NOT NULL, PRIMARY KEY(kind, entity)
    );
    CREATE TABLE IF NOT EXISTS migrations(id TEXT PRIMARY KEY, digest TEXT NOT NULL);
  `);

  /** @template T @param {() => T} fn */
  function transaction(fn) {
    db.exec('BEGIN IMMEDIATE');
    try {
      const value = fn();
      db.exec('COMMIT');
      return value;
    } catch (error) {
      db.exec('ROLLBACK');
      throw error;
    }
  }
  /** @param {string} kind @param {string} entity */
  function owner(kind, entity) {
    const row = db.prepare('SELECT * FROM owners WHERE kind=? AND entity=?').get(kind, entity);
    if (!row) return;
    check(typeof row.generation === 'number', 'PLACEMENT_STALE');
    return { kind, entity, id: row.id, state: row.state, generation: row.generation };
  }
  /**
   * @param {string} kind
   * @param {string} entity
   * @param {string} id
   * @param {string} state
   * @param {number} gen
   */
  const assign = (kind, entity, id, state, gen) => db.prepare(
    'INSERT OR REPLACE INTO owners(kind,entity,id,state,generation) VALUES(?,?,?,?,?)',
  ).run(kind, entity, id, state, gen);

  /** @param {Operation} req */
  function operation(req) {
    const row = db.prepare('SELECT kind,entity,phase,data FROM operations WHERE id=?').get(req.opId);
    if (!row) return null;
    check(row.kind === req.entityKind && row.entity === req.entityId, 'PLACEMENT_CONFLICT');
    check(typeof row.data === 'string', 'PLACEMENT_STALE');
    return { ...JSON.parse(row.data), phase: row.phase };
  }
  /** @param {Operation} req @param {string} phase @param {object} info @param {unknown} [payload] */
  function save(req, phase, info, payload = null) {
    db.prepare('INSERT OR REPLACE INTO operations VALUES(?,?,?,?,?,?)')
      .run(req.opId, phase, req.entityKind, req.entityId, JSON.stringify(info),
        payload === null ? null : JSON.stringify(payload));
  }
  /** @param {Operation} req */
  function payload(req) {
    const row = db.prepare('SELECT payload FROM operations WHERE id=?').get(req.opId);
    check(typeof row?.payload === 'string', 'PLACEMENT_STALE');
    return JSON.parse(row.payload);
  }

  /**
   * @param {Operation} req
   * @param {string} sessionId
   * @param {string} state
   * @param {object} meta
   * @param {unknown} [payload]
   */
  function reserve(req, sessionId, state, meta, payload = null) {
    return transaction(() => {
      check(!operation(req), 'PLACEMENT_CONFLICT');
      const previous = owner(req.entityKind, req.entityId);
      if (state === 'FREEZING' || req.entityKind === 'bot') {
        const allowed = state === 'FREEZING' ? 'ACTIVE' : 'REMOTE_OWNED';
        check(!previous || previous.state === allowed, 'PLACEMENT_LOCKED');
      }
      const native = owner('session', sessionId);
      check(!native || (state === 'FREEZING' && native.state === 'ACTIVE'), 'PLACEMENT_LOCKED');
      const gen = previous?.generation ?? 0;
      const data = { ...meta, sessionId, previous, native, localGen: gen };
      save(req, state, data, payload);
      if (req.entityKind === 'bot') assign('bot', req.entityId, req.opId, state, gen);
      assign('session', sessionId, req.opId, state, gen);
      return data;
    });
  }

  /** @param {Operation} req @param {object} info */
  function publishing(req, info) {
    const result = db.prepare("UPDATE operations SET phase='COMMITTING', data=? WHERE id=? AND phase IN ('FROZEN','SHADOW')")
      .run(JSON.stringify(info), req.opId);
    check(result.changes === 1, 'PLACEMENT_STALE');
  }

  /** @param {Operation} req */
  function abort(req) {
    transaction(() => {
      const op = operation(req);
      if (op?.phase === 'ABORTED') return;
      check(!op || ['FREEZING', 'FROZEN', 'SHADOW'].includes(op.phase), 'PLACEMENT_COMMITTED');
      db.prepare('DELETE FROM owners WHERE id=?').run(req.opId);
      for (const row of [op?.native, op?.previous]) {
        if (row) assign(row.kind, row.entity, row.id, row.state, row.generation);
      }
      save(req, 'ABORTED', {});
    });
  }

  /**
   * @param {Operation & { state: string, localGen: number }} req
   * @param {{sessionId: string, identity?: string, snapshotDigest?: string, project?: import('./placement-types.js').ProjectOrigin}} op
   * @param {object} result
   */
  function finish(req, op, result) {
    transaction(() => {
      const current = owner('session', op.sessionId);
      check(current?.id === req.opId && req.localGen > current.generation, 'PLACEMENT_STALE');
      assign('session', op.sessionId, req.opId, req.state, req.localGen);
      if (req.entityKind === 'bot') assign('bot', req.entityId, req.opId, req.state, req.localGen);
      save(req, 'COMMITTED', {
        result, identity: op.identity, sessionId: op.sessionId, snapshotDigest: op.snapshotDigest, project: op.project,
      });
    });
  }

  /** @param {Migration} req */
  function imported(req) {
    const prior = db.prepare('SELECT digest FROM migrations WHERE id=?').get(req.idempotencyKey);
    if (prior) check(prior.digest === req.manifestSha256, 'MIGRATION_CONFLICT');
    return Boolean(prior);
  }

  /** @param {Migration} req */
  function migrate(req) {
    return transaction(() => {
      const prior = imported(req);
      if (!prior) {
        for (const row of req.dispositions) {
          if (owner(row.entityKind, row.entityId)) continue;
          const state = row.disposition === 'LOCAL_OWNED' ? 'ACTIVE' : row.disposition;
          assign(row.entityKind, row.entityId, row.operationId || req.idempotencyKey, state, row.leaseEpoch ?? 0);
        }
        db.prepare('INSERT INTO migrations VALUES(?,?)').run(req.idempotencyKey, req.manifestSha256);
      }
      return {
        ok: true, idempotent: prior, idempotencyKey: req.idempotencyKey,
        manifestSha256: req.manifestSha256, importedDispositions: req.dispositions.length,
      };
    });
  }

  return { owner, operation, save, reserve, publishing, payload, abort, finish, imported, migrate, close: () => db.close() };
}
