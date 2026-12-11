/**
 * SQLite persistence accessors for the unified Execution Engine:
 * - `bot_executions` (idempotent dispatch reservation, atomic per-bot quota, conditional settlement)
 * - `bot_worktrees` (DB-backed worktree ownership and retryable `cleanup_pending` state)
 * - `bot_wake_outbox` (persistent parent-Bot wake queue on worker settlement)
 */
import crypto from 'node:crypto';
import { BOT_WORKER_MAX_CONCURRENCY } from '../../src/shared/bot-types.js';
import { assertDatabaseWritable, withTransaction } from './db.js';
import { BotWorkError, mapWorkRow, trimStr, validateCloseReason } from './work-store-helpers.js';
import { buildWhere, clampLimit } from './work-store-governance.js';

export const ACTIVE_EXECUTION_STATES = Object.freeze(['queued', 'preparing', 'running', 'verifying']);
export const TERMINAL_EXECUTION_STATES = Object.freeze(['succeeded', 'failed', 'stopped', 'canceled']);
export const EXECUTION_STATES = Object.freeze([...ACTIVE_EXECUTION_STATES, ...TERMINAL_EXECUTION_STATES]);
export const WORKTREE_RECORD_STATUSES = Object.freeze(['active', 'retained', 'cleanup_pending', 'cleaned']);

/** @param {string | null | undefined} raw @param {any} fallback */
function safeParseJson(raw, fallback) {
  if (!raw) return fallback;
  try { return JSON.parse(String(raw)); } catch { return fallback; }
}

/** @param {any} row */
function mapExecutionRow(row) {
  if (!row) return null;
  return {
    executionId: row.execution_id,
    dispatchId: row.dispatch_id,
    botId: row.bot_id,
    parentSessionId: row.parent_session_id,
    workerSessionId: row.worker_session_id ?? null,
    itemUid: row.item_uid ?? null,
    attemptEpoch: Number(row.attempt_epoch ?? 1),
    state: row.state,
    specDigest: row.spec_digest,
    spec: safeParseJson(row.spec_json, null),
    cwd: row.cwd,
    originalCwd: row.original_cwd,
    isolatedWorktree: Boolean(row.isolated_worktree),
    repoRoot: row.repo_root ?? null,
    worktreePath: row.worktree_path ?? null,
    branchName: row.branch_name ?? null,
    baseSha: row.base_sha ?? null,
    treeDigest: row.tree_digest ?? null,
    receipt: safeParseJson(row.receipt_json, null),
    error: row.error ?? null,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    settledAt: row.settled_at ?? null,
  };
}

/** @param {any} row */
function mapWorktreeRow(row) {
  if (!row) return null;
  return {
    dispatchId: row.dispatch_id,
    executionId: row.execution_id ?? null,
    botId: row.bot_id ?? null,
    repoRoot: row.repo_root ?? null,
    worktreePath: row.worktree_path,
    branchName: row.branch_name ?? null,
    baseSha: row.base_sha ?? null,
    status: row.status,
    retained: row.status === 'retained',
    cleanupError: row.cleanup_error ?? null,
    cleanupAttempts: Number(row.cleanup_attempts ?? 0),
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

/** @param {any} row */
function mapWakeRow(row) {
  if (!row) return null;
  return {
    id: row.id,
    executionId: row.execution_id,
    dispatchId: row.dispatch_id,
    botId: row.bot_id,
    parentSessionId: row.parent_session_id,
    itemUid: row.item_uid ?? null,
    payload: safeParseJson(row.payload_json, {}),
    status: row.status,
    attempts: Number(row.attempts ?? 0),
    lastError: row.last_error ?? null,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    deliveredAt: row.delivered_at ?? null,
  };
}

/** @param {string | string[]} expected */
function normalizeExpectedStates(expected) {
  const arr = Array.isArray(expected) ? expected : [expected];
  const valid = arr.map(trimStr).filter((s) => EXECUTION_STATES.includes(s));
  if (valid.length === 0) {
    throw new BotWorkError('invalid_argument', 'expectedState must contain at least one valid execution state');
  }
  return valid;
}

/** @param {import('node:sqlite').DatabaseSync} db */
function createWorktreeTableAccess(db) {
  const byDispatch = db.prepare('SELECT * FROM bot_worktrees WHERE dispatch_id = ?');

  /** @param {any} input @param {number} [now] */
  function upsertWorktreeRecord(input, now = Date.now()) {
    assertDatabaseWritable(db, 'db_read_only');
    const dispatchId = trimStr(input?.dispatchId);
    const worktreePath = trimStr(input?.worktreePath);
    if (!dispatchId || !worktreePath) {
      throw new BotWorkError('invalid_argument', 'dispatchId and worktreePath are required for worktree record');
    }
    const status = trimStr(input?.status || 'active');
    if (!WORKTREE_RECORD_STATUSES.includes(status)) {
      throw new BotWorkError('invalid_argument', `Invalid worktree status: ${status}`);
    }
    db.prepare(`
      INSERT INTO bot_worktrees (
        dispatch_id, execution_id, bot_id, repo_root, worktree_path, branch_name, base_sha,
        status, cleanup_error, cleanup_attempts, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, NULL, 0, ?, ?)
      ON CONFLICT(dispatch_id) DO UPDATE SET
        execution_id = coalesce(excluded.execution_id, bot_worktrees.execution_id),
        bot_id = coalesce(excluded.bot_id, bot_worktrees.bot_id),
        repo_root = coalesce(excluded.repo_root, bot_worktrees.repo_root),
        worktree_path = excluded.worktree_path,
        branch_name = coalesce(excluded.branch_name, bot_worktrees.branch_name),
        base_sha = coalesce(excluded.base_sha, bot_worktrees.base_sha),
        status = excluded.status,
        cleanup_error = CASE WHEN excluded.status = 'cleaned' THEN NULL ELSE bot_worktrees.cleanup_error END,
        updated_at = excluded.updated_at
    `).run(
      dispatchId,
      trimStr(input.executionId) || null,
      trimStr(input.botId) || null,
      trimStr(input.repoRoot) || null,
      worktreePath,
      trimStr(input.branchName) || null,
      trimStr(input.baseSha) || null,
      status,
      now,
      now,
    );
    return mapWorktreeRow(byDispatch.get(dispatchId));
  }

  /** @param {string} dispatchId @param {number} [now] */
  function markWorktreeRetained(dispatchId, now = Date.now()) {
    assertDatabaseWritable(db, 'db_read_only');
    const id = trimStr(dispatchId);
    if (!id) return null;
    db.prepare("UPDATE bot_worktrees SET status = 'retained', updated_at = ? WHERE dispatch_id = ?").run(now, id);
    return mapWorktreeRow(byDispatch.get(id));
  }

  /** @param {string} dispatchId @param {string} errorMsg @param {number} [now] */
  function markWorktreeCleanupPending(dispatchId, errorMsg, now = Date.now()) {
    assertDatabaseWritable(db, 'db_read_only');
    const id = trimStr(dispatchId);
    if (!id) return null;
    db.prepare(`
      UPDATE bot_worktrees
      SET status = 'cleanup_pending', cleanup_error = ?, cleanup_attempts = cleanup_attempts + 1, updated_at = ?
      WHERE dispatch_id = ?
    `).run(String(errorMsg || 'cleanup_failed').slice(0, 1000), now, id);
    return mapWorktreeRow(byDispatch.get(id));
  }

  /** @param {string} dispatchId @param {number} [now] */
  function markWorktreeCleaned(dispatchId, now = Date.now()) {
    assertDatabaseWritable(db, 'db_read_only');
    const id = trimStr(dispatchId);
    if (!id) return null;
    db.prepare("UPDATE bot_worktrees SET status = 'cleaned', cleanup_error = NULL, updated_at = ? WHERE dispatch_id = ?")
      .run(now, id);
    return mapWorktreeRow(byDispatch.get(id));
  }

  /** @param {{ status?: string | string[] | null, botId?: string | null, limit?: number }} [filters] */
  function listWorktreeRecords({ status = null, botId = null, limit = 200 } = {}) {
    const statusList = Array.isArray(status) ? status.map(trimStr).filter(Boolean) : null;
    const { whereSql, params } = buildWhere([
      ['bot_id = ?', botId ? String(botId) : null],
      ['status = ?', typeof status === 'string' && status ? status : null],
      ['status IN (SELECT value FROM json_each(?))', statusList && statusList.length > 0 ? JSON.stringify(statusList) : null],
    ]);
    return db.prepare(`SELECT * FROM bot_worktrees ${whereSql} ORDER BY updated_at DESC LIMIT ?`)
      .all(...params, clampLimit(limit, 200)).map(mapWorktreeRow);
  }

  return {
    upsertWorktreeRecord,
    getWorktreeRecord: (/** @type {string} */ dispatchId) => mapWorktreeRow(byDispatch.get(trimStr(dispatchId))),
    markWorktreeRetained,
    markWorktreeCleanupPending,
    markWorktreeCleaned,
    listWorktreeRecords,
  };
}

/** @param {import('node:sqlite').DatabaseSync} db */
function createWakeOutboxAccess(db) {
  const byId = db.prepare('SELECT * FROM bot_wake_outbox WHERE id = ?');

  /** @param {{ botId?: string | null, status?: string | null, limit?: number }} [filters] */
  function listWakeOutbox({ botId = null, status = 'pending', limit = 100 } = {}) {
    const { whereSql, params } = buildWhere([
      ['bot_id = ?', botId ? String(botId) : null],
      ['status = ?', status ? String(status) : null],
    ]);
    return db.prepare(`SELECT * FROM bot_wake_outbox ${whereSql} ORDER BY created_at ASC LIMIT ?`)
      .all(...params, clampLimit(limit, 100)).map(mapWakeRow);
  }

  /** @param {string} id @param {number} [now] */
  function markWakeDelivered(id, now = Date.now()) {
    assertDatabaseWritable(db, 'db_read_only');
    const info = db.prepare(`
      UPDATE bot_wake_outbox
      SET status = 'delivered', attempts = attempts + 1, last_error = NULL, delivered_at = ?, updated_at = ?
      WHERE id = ? AND status = 'pending'
    `).run(now, now, String(id));
    return Number(info.changes ?? 0) > 0 ? mapWakeRow(byId.get(String(id))) : null;
  }

  /** @param {string} id @param {string} errorMsg @param {{ permanent?: boolean, now?: number }} [opts] */
  function markWakeAttemptFailed(id, errorMsg, { permanent = false, now = Date.now() } = {}) {
    assertDatabaseWritable(db, 'db_read_only');
    const nextStatus = permanent ? 'failed' : 'pending';
    db.prepare(`
      UPDATE bot_wake_outbox
      SET status = ?, attempts = attempts + 1, last_error = ?, updated_at = ?
      WHERE id = ?
    `).run(nextStatus, String(errorMsg || 'wake_failed').slice(0, 1000), now, String(id));
    return mapWakeRow(byId.get(String(id)));
  }

  return {
    listWakeOutbox,
    getWakeOutboxEntry: (/** @type {string} */ id) => mapWakeRow(byId.get(String(id))),
    markWakeDelivered,
    markWakeAttemptFailed,
  };
}

/** @param {import('node:sqlite').DatabaseSync} db */
export function createExecutionStoreAccess(db) {
  const execById = db.prepare('SELECT * FROM bot_executions WHERE execution_id = ?');
  const execByDispatch = db.prepare('SELECT * FROM bot_executions WHERE dispatch_id = ?');
  const workByDispatch = db.prepare('SELECT * FROM bot_work WHERE dispatch_id = ? ORDER BY created_at DESC LIMIT 1');
  const selectMaxGen = db.prepare('SELECT coalesce(max(generation), 0) AS max_gen FROM bot_work WHERE bot_id = ? AND source = ? AND external_id = ?');
  const countActiveExecs = db.prepare(
    "SELECT count(*) AS cnt FROM bot_executions WHERE bot_id = ? AND state IN ('queued','preparing','running','verifying')",
  );
  const countLegacyOpenWork = db.prepare(`
    SELECT count(*) AS cnt FROM bot_work w
    WHERE w.bot_id = ? AND w.closed_at IS NULL
      AND NOT EXISTS (SELECT 1 FROM bot_executions e WHERE e.dispatch_id = w.dispatch_id)
  `);

  /** @param {any} input */
  function parseReserveOptionalFields(input) {
    const opt = (/** @type {unknown} */ v) => trimStr(v) || null;
    return {
      maxConcurrency: Math.max(1, Number(input.maxConcurrency) || BOT_WORKER_MAX_CONCURRENCY),
      executionId: trimStr(input.executionId) || `exec-${crypto.randomUUID().slice(0, 12)}`,
      workId: trimStr(input.workId) || crypto.randomUUID(),
      taskId: trimStr(input.taskId) || `task-${crypto.randomUUID().slice(0, 12)}`,
      source: trimStr(input.source) || 'app',
      workerSessionId: opt(input.workerSessionId),
      itemUid: opt(input.itemUid),
      specJson: JSON.stringify(input.spec ?? {}),
      isolatedWorktree: input.isolatedWorktree ? 1 : 0,
      repoRoot: opt(input.repoRoot),
      worktreePath: opt(input.worktreePath),
      branchName: opt(input.branchName),
      baseSha: opt(input.baseSha),
    };
  }

  /** @param {any} input */
  function parseReserveInput(input) {
    const src = input && typeof input === 'object' ? input : {};
    const dispatchId = trimStr(src.dispatchId);
    const botId = trimStr(src.botId);
    const parentSessionId = trimStr(src.parentSessionId);
    const specDigest = trimStr(src.specDigest);
    const cwd = trimStr(src.cwd);
    if (!dispatchId || !botId || !parentSessionId || !specDigest || !cwd) {
      throw new BotWorkError('invalid_argument', 'dispatchId, botId, parentSessionId, specDigest, and cwd are required');
    }
    return {
      dispatchId, botId, parentSessionId, specDigest, cwd,
      originalCwd: trimStr(src.originalCwd) || cwd,
      ...parseReserveOptionalFields(src),
    };
  }

  /** @param {any} p @param {number} now */
  function insertReservedRows(p, now) {
    db.prepare(`
      INSERT INTO bot_executions (
        execution_id, dispatch_id, bot_id, parent_session_id, worker_session_id, item_uid,
        attempt_epoch, state, spec_digest, spec_json, cwd, original_cwd, isolated_worktree,
        repo_root, worktree_path, branch_name, base_sha, tree_digest, receipt_json, error,
        created_at, updated_at, settled_at
      ) VALUES (?, ?, ?, ?, ?, ?, 1, 'queued', ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, NULL, NULL, ?, ?, NULL)
    `).run(
      p.executionId, p.dispatchId, p.botId, p.parentSessionId, p.workerSessionId, p.itemUid,
      p.specDigest, p.specJson, p.cwd, p.originalCwd, p.isolatedWorktree,
      p.repoRoot, p.worktreePath, p.branchName, p.baseSha, now, now,
    );
    db.prepare('UPDATE bot_work SET current = 0 WHERE bot_id = ? AND source = ? AND external_id = ? AND current = 1')
      .run(p.botId, p.source, p.parentSessionId);
    const nextGen = Number(selectMaxGen.get(p.botId, p.source, p.parentSessionId)?.max_gen ?? 0) + 1;
    db.prepare(`
      INSERT INTO bot_work (
        id, bot_id, source, external_id, generation, task_id, dispatch_id,
        host, asked_in_app, current, created_at, closed_at, close_reason
      ) VALUES (?, ?, ?, ?, ?, ?, ?, 'local', 0, 1, ?, NULL, NULL)
    `).run(p.workId, p.botId, p.source, p.parentSessionId, nextGen, p.taskId, p.dispatchId, now);
  }

  /** @param {any} input @param {number} [now] */
  function reserveExecutionAtomic(input, now = Date.now()) {
    const p = parseReserveInput(input);
    return withTransaction(db, () => {
      const existing = execByDispatch.get(p.dispatchId);
      if (existing) {
        return { idempotent: true, execution: mapExecutionRow(existing), work: mapWorkRow(workByDispatch.get(p.dispatchId)) };
      }
      const activeCount = Number(countActiveExecs.get(p.botId)?.cnt ?? 0) + Number(countLegacyOpenWork.get(p.botId)?.cnt ?? 0);
      if (activeCount >= p.maxConcurrency) {
        throw new BotWorkError(
          'worker_concurrency_exceeded',
          `Worker concurrency limit reached (${activeCount}/${p.maxConcurrency}) for bot ${p.botId}`,
          { allowed: false, activeCount, maxConcurrency: p.maxConcurrency },
        );
      }
      insertReservedRows(p, now);
      return { idempotent: false, execution: mapExecutionRow(execById.get(p.executionId)), work: mapWorkRow(workByDispatch.get(p.dispatchId)) };
    });
  }

  /** @param {any} patch */
  function extractTransitionPatchParams(patch) {
    const optStr = (/** @type {unknown} */ v) => (v !== undefined ? (trimStr(v) || null) : null);
    return [
      optStr(patch.workerSessionId),
      optStr(patch.itemUid),
      optStr(patch.cwd),
      patch.isolatedWorktree !== undefined ? (patch.isolatedWorktree ? 1 : 0) : null,
      optStr(patch.repoRoot),
      optStr(patch.worktreePath),
      optStr(patch.branchName),
      optStr(patch.baseSha),
    ];
  }

  /** @param {any} params */
  function transitionExecutionState(params) {
    assertDatabaseWritable(db, 'db_read_only');
    const dispatchId = trimStr(params?.dispatchId);
    const attemptEpoch = Number(params?.attemptEpoch ?? 1);
    const nextState = trimStr(params?.nextState);
    if (!dispatchId || !EXECUTION_STATES.includes(nextState)) {
      throw new BotWorkError('invalid_argument', `Invalid execution transition to ${nextState}`);
    }
    const allowed = normalizeExpectedStates(params?.expectedState);
    const now = Number.isFinite(params?.now) ? params.now : Date.now();
    const placeholders = allowed.map(() => '?').join(', ');
    const info = db.prepare(`
      UPDATE bot_executions
      SET state = ?,
          worker_session_id = coalesce(?, worker_session_id),
          item_uid = coalesce(?, item_uid),
          cwd = coalesce(?, cwd),
          isolated_worktree = coalesce(?, isolated_worktree),
          repo_root = coalesce(?, repo_root),
          worktree_path = coalesce(?, worktree_path),
          branch_name = coalesce(?, branch_name),
          base_sha = coalesce(?, base_sha),
          updated_at = ?
      WHERE dispatch_id = ? AND attempt_epoch = ? AND state IN (${placeholders})
    `).run(nextState, ...extractTransitionPatchParams(params?.patch ?? {}), now, dispatchId, attemptEpoch, ...allowed);
    return { updated: Number(info.changes ?? 0) > 0, execution: mapExecutionRow(execByDispatch.get(dispatchId)) };
  }

  /** @param {any} params */
  function settleExecutionConditional(params) {
    const dispatchId = trimStr(params?.dispatchId);
    const attemptEpoch = Number(params?.attemptEpoch ?? 1);
    const terminalState = trimStr(params?.terminalState);
    if (!dispatchId || !TERMINAL_EXECUTION_STATES.includes(terminalState)) {
      throw new BotWorkError('invalid_argument', `Invalid terminal execution state: ${terminalState}`);
    }
    const allowed = normalizeExpectedStates(params?.expectedState ?? ACTIVE_EXECUTION_STATES);
    const now = Number.isFinite(params?.now) ? params.now : Date.now();
    const closeReason = validateCloseReason(params?.closeReason || (terminalState === 'succeeded' ? 'task_gone' : 'start_failed'));

    return withTransaction(db, () => {
      const placeholders = allowed.map(() => '?').join(', ');
      const info = db.prepare(`
        UPDATE bot_executions
        SET state = ?,
            tree_digest = ?,
            receipt_json = ?,
            error = ?,
            item_uid = coalesce(?, item_uid),
            settled_at = ?,
            updated_at = ?
        WHERE dispatch_id = ? AND attempt_epoch = ? AND state IN (${placeholders})
      `).run(
        terminalState,
        params?.treeDigest ? String(params.treeDigest) : null,
        params?.receipt ? JSON.stringify(params.receipt) : null,
        params?.error ? String(params.error).slice(0, 2000) : null,
        params?.itemUid ? trimStr(params.itemUid) : null,
        now,
        now,
        dispatchId,
        attemptEpoch,
        ...allowed,
      );
      if (Number(info.changes ?? 0) === 0) {
        return { settled: false, conflict: true, execution: mapExecutionRow(execByDispatch.get(dispatchId)), wakeEntry: null };
      }

      db.prepare(`
        UPDATE bot_work
        SET current = 0, closed_at = coalesce(closed_at, ?), close_reason = coalesce(close_reason, ?)
        WHERE dispatch_id = ? AND closed_at IS NULL
      `).run(now, closeReason, dispatchId);

      const execution = mapExecutionRow(execByDispatch.get(dispatchId));
      let wakeEntry = null;
      if (params?.wakePayload && execution) {
        const wakeId = trimStr(params.wakeId) || `wake-${crypto.randomUUID().slice(0, 12)}`;
        db.prepare(`
          INSERT OR IGNORE INTO bot_wake_outbox (
            id, execution_id, dispatch_id, bot_id, parent_session_id, item_uid,
            payload_json, status, attempts, last_error, created_at, updated_at, delivered_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, 'pending', 0, NULL, ?, ?, NULL)
        `).run(
          wakeId, execution.executionId, execution.dispatchId, execution.botId,
          execution.parentSessionId, execution.itemUid ?? null,
          JSON.stringify(params.wakePayload), now, now,
        );
        const row = db.prepare('SELECT * FROM bot_wake_outbox WHERE dispatch_id = ? AND execution_id = ?')
          .get(execution.dispatchId, execution.executionId);
        wakeEntry = mapWakeRow(row);
      }

      return { settled: true, conflict: false, execution, wakeEntry };
    });
  }

  /** @param {{ botId?: string | null, activeOnly?: boolean, limit?: number }} [filters] */
  function listExecutions({ botId = null, activeOnly = false, limit = 100 } = {}) {
    const { whereSql, params } = buildWhere([
      ['bot_id = ?', botId ? String(botId) : null],
      ["state IN ('queued','preparing','running','verifying')", activeOnly ? true : null],
    ]);
    return db.prepare(`SELECT * FROM bot_executions ${whereSql} ORDER BY created_at DESC LIMIT ?`)
      .all(...params, clampLimit(limit, 100)).map(mapExecutionRow);
  }

  return {
    reserveExecutionAtomic,
    transitionExecutionState,
    settleExecutionConditional,
    getExecutionById: (/** @type {string} */ id) => mapExecutionRow(execById.get(trimStr(id))),
    getExecutionByDispatch: (/** @type {string} */ dispatchId) => mapExecutionRow(execByDispatch.get(trimStr(dispatchId))),
    listExecutions,
    ...createWorktreeTableAccess(db),
    ...createWakeOutboxAccess(db),
  };
}
