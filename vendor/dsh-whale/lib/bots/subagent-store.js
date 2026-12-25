/**
 * Durable store for native Harness continuable subagents delegated by Wisle Bots.
 *
 * Tracks lifecycle in `bot_subagents` (schema v9): registration at delegation,
 * worker self-reports, settlement, interruption across restarts, and wake
 * deduplication. Projection into the sidebar chat tree happens in
 * `session-work.js` through `listChatWorkersByBot`-compatible rows.
 */
import crypto from 'node:crypto';
import { withTransaction } from './db.js';

export const SUBAGENT_STATES = Object.freeze(['running', 'needs_you', 'done', 'failed', 'interrupted']);
const OPEN_STATES = new Set(['running', 'needs_you']);

/** @param {unknown} v */
const trimStr = (v) => (typeof v === 'string' && v.trim() ? v.trim() : '');

/** @param {any} row */
function parseReportJson(row) {
  try { return row.report_json ? JSON.parse(row.report_json) : null; } catch { return null; }
}

/** @param {any} row */
function mapSubagentWorkspace(row) {
  return {
    cwd: row.cwd ?? null,
    effectiveCwd: row.effective_cwd ?? null,
    mode: row.mode ?? null,
    isolation: row.isolation ?? null,
    sandboxMode: row.sandbox_mode ?? null,
    worktreePath: row.worktree_path ?? null,
    repoRoot: row.repo_root ?? null,
    branchName: row.branch_name ?? null,
    baseSha: row.base_sha ?? null,
  };
}

/** @param {any} row */
function mapSubagentRow(row) {
  if (!row) return null;
  return {
    id: row.id,
    botId: row.bot_id,
    parentSessionId: row.parent_session_id,
    childSessionId: row.child_session_id,
    // Sidebar projection uses externalId as the chat session key, mirroring bot_work.
    externalId: row.parent_session_id,
    dispatchId: row.id,
    title: row.title,
    prompt: row.prompt ?? null,
    ...mapSubagentWorkspace(row),
    state: row.state,
    report: parseReportJson(row),
    lastReportAt: row.last_report_at ?? null,
    runId: row.run_id ?? null,
    generation: Number.isInteger(row.generation) ? row.generation : 1,
    wakeRunKey: row.wake_run_key ?? null,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    settledAt: row.settled_at ?? null,
    closeReason: row.close_reason ?? null,
    closedAt: row.settled_at ?? null,
    workerSessionId: row.child_session_id,
    kind: 'subagent',
  };
}

/** @param {import('node:sqlite').DatabaseSync} db */
export function createSubagentStore(db) {
  const insertStmt = () => db.prepare(`
    INSERT INTO bot_subagents (
      id, bot_id, parent_session_id, child_session_id, title, prompt, cwd, effective_cwd,
      mode, isolation, sandbox_mode, worktree_path, repo_root, branch_name, base_sha,
      state, run_id, generation, created_at, updated_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'running', ?, ?, ?, ?)
  `);

  /**
   * Register a freshly delegated subagent. Idempotent per childSessionId.
   * @param {Record<string, any>} input
   */
  function registerSubagent(input) {
    const id = trimStr(input.id) || `sub-${crypto.randomUUID()}`;
    const now = Number.isFinite(input.now) ? input.now : Date.now();
    const childSessionId = trimStr(input.childSessionId);
    if (!childSessionId) throw Object.assign(new Error('childSessionId is required'), { code: 'invalid_argument' });
    const existing = db.prepare('SELECT * FROM bot_subagents WHERE child_session_id = ?').get(childSessionId);
    if (existing) return { subagent: mapSubagentRow(existing), inserted: false };
    insertStmt().run(
      id,
      trimStr(input.botId),
      trimStr(input.parentSessionId),
      childSessionId,
      trimStr(input.title) || '子代理任务',
      input.prompt ?? null,
      input.cwd ?? null,
      input.effectiveCwd ?? null,
      input.mode ?? null,
      input.isolation ?? null,
      input.sandboxMode ?? null,
      input.worktreePath ?? null,
      input.repoRoot ?? null,
      input.branchName ?? null,
      input.baseSha ?? null,
      input.runId ?? null,
      Number.isInteger(input.generation) ? input.generation : 1,
      now,
      now,
    );
    const row = db.prepare('SELECT * FROM bot_subagents WHERE id = ?').get(id);
    return { subagent: mapSubagentRow(row), inserted: true };
  }

  /** @param {string} childSessionId */
  function getByChildSessionId(childSessionId) {
    return mapSubagentRow(db.prepare('SELECT * FROM bot_subagents WHERE child_session_id = ?').get(trimStr(childSessionId)));
  }

  /** @param {string} id */
  function getById(id) {
    return mapSubagentRow(db.prepare('SELECT * FROM bot_subagents WHERE id = ?').get(trimStr(id)));
  }

  /**
   * List subagents of one bot, optionally filtered by parent chat ids.
   * Groups by parentSessionId like `listChatWorkersByBot` for sidebar projection.
   * @param {string} botId
   * @param {{ chatIds?: string[] | null, openOnly?: boolean, limit?: number }} [options]
   */
  function listSubagentsByBot(botId, { chatIds = null, openOnly = false, limit = 500 } = {}) {
    /** @type {Map<string, any[]>} */
    const byChat = new Map();
    if (!botId) return byChat;
    if (Array.isArray(chatIds) && chatIds.length === 0) return byChat;
    const clauses = ['bot_id = ?'];
    const params = [String(botId)];
    if (Array.isArray(chatIds)) {
      clauses.push('parent_session_id IN (SELECT value FROM json_each(?))');
      params.push(JSON.stringify(chatIds.map(String)));
    }
    const safeLimit = Math.min(Math.max(1, Number(limit) || 500), 2000);
    const rows = db.prepare(
      `SELECT * FROM bot_subagents WHERE ${clauses.join(' AND ')} ORDER BY created_at DESC LIMIT ?`,
    ).all(...params, safeLimit);
    for (const row of rows) {
      const mapped = mapSubagentRow(row);
      if (!mapped) continue;
      if (openOnly && !OPEN_STATES.has(mapped.state)) continue;
      const list = byChat.get(mapped.parentSessionId) ?? [];
      list.push(mapped);
      byChat.set(mapped.parentSessionId, list);
    }
    return byChat;
  }

  /**
   * Record a worker self-report (`bot_worker_report`). `status` is one of
   * `completed | failed | blocked`; blocked maps to the `needs_you` row state.
   * @param {string} childSessionId @param {{ status: string, report: any, now?: number }} input
   */
  function recordReport(childSessionId, { status, report, now = Date.now() }) {
    const row = db.prepare('SELECT * FROM bot_subagents WHERE child_session_id = ?').get(trimStr(childSessionId));
    if (!row) return null;
    const state = status === 'blocked' ? 'needs_you' : status === 'failed' ? 'failed' : 'done';
    const settled = status === 'blocked' ? row.settled_at : now;
    db.prepare(`
      UPDATE bot_subagents SET state = ?, report_json = ?, last_report_at = ?, updated_at = ?, settled_at = ?
      WHERE child_session_id = ?
    `).run(state, JSON.stringify(report ?? {}), now, now, settled, trimStr(childSessionId));
    return getByChildSessionId(childSessionId);
  }

  /**
   * Mark a subagent settled from the Harness activation result.
   * - An interrupted row stays interrupted: owner stops and restart sweeps are
   *   terminal decisions, so a late activation settlement (`aborted`) must not
   *   flip them to failed (and must not wake the owner again).
   * - Otherwise a formal `bot_worker_report` already on file wins over the
   *   fallback state derived from the stop reason.
   * @param {string} childSessionId @param {{ state: string, closeReason?: string | null, runId?: string | null, now?: number }} input
   */
  function settleSubagent(childSessionId, { state, closeReason = null, runId = null, now = Date.now() }) {
    const row = db.prepare('SELECT * FROM bot_subagents WHERE child_session_id = ?').get(trimStr(childSessionId));
    if (!row) return null;
    const terminalStates = new Set(['done', 'failed', 'needs_you']);
    const hasFormalReport = Boolean(row.report_json && row.last_report_at);
    /** @type {string} */
    let nextState;
    if (row.state === 'interrupted') {
      nextState = 'interrupted';
    } else if (hasFormalReport && terminalStates.has(String(row.state)) && state !== 'interrupted') {
      nextState = String(row.state);
    } else {
      nextState = SUBAGENT_STATES.includes(state) ? state : 'done';
    }
    const nextReason = row.state === 'interrupted' ? (row.close_reason ?? closeReason) : closeReason;
    db.prepare(`
      UPDATE bot_subagents SET state = ?, close_reason = ?, run_id = coalesce(?, run_id), updated_at = ?, settled_at = ?
      WHERE child_session_id = ?
    `).run(nextState, nextReason, runId, now, now, trimStr(childSessionId));
    return getByChildSessionId(childSessionId);
  }

  /**
   * Explicitly settle a row as interrupted (owner stop / restart sweep).
   * Wins over any formal report state: a blocked or running subagent the owner
   * stopped is interrupted, not needs_you.
   * @param {string} childSessionId @param {{ closeReason?: string, now?: number }} [input]
   */
  function interruptSubagent(childSessionId, { closeReason = 'stopped_by_owner', now = Date.now() } = {}) {
    const row = db.prepare('SELECT * FROM bot_subagents WHERE child_session_id = ?').get(trimStr(childSessionId));
    if (!row) return null;
    db.prepare(`
      UPDATE bot_subagents SET state = 'interrupted', close_reason = ?, updated_at = ?, settled_at = ?
      WHERE child_session_id = ?
    `).run(closeReason, now, now, trimStr(childSessionId));
    return getByChildSessionId(childSessionId);
  }

  /**
   * Begin a new run after a continuation is delivered: the row returns to
   * running, the previous run's report is cleared (a stale report would
   * outrank the new run's outcome), settlement timestamps reset, and the
   * generation increments so wake keys never collide across runs.
   * @param {string} childSessionId @param {{ now?: number }} [input]
   */
  function beginRun(childSessionId, { now = Date.now() } = {}) {
    const row = db.prepare('SELECT * FROM bot_subagents WHERE child_session_id = ?').get(trimStr(childSessionId));
    if (!row) return null;
    db.prepare(`
      UPDATE bot_subagents SET state = 'running', report_json = NULL, last_report_at = NULL,
        settled_at = NULL, close_reason = NULL, generation = generation + 1, updated_at = ?
      WHERE child_session_id = ?
    `).run(now, trimStr(childSessionId));
    return getByChildSessionId(childSessionId);
  }

  /** @param {string} childSessionId @param {string} state */
  function setState(childSessionId, state, { now = Date.now() } = {}) {
    if (!SUBAGENT_STATES.includes(state)) return null;
    db.prepare('UPDATE bot_subagents SET state = ?, updated_at = ? WHERE child_session_id = ?')
      .run(state, now, trimStr(childSessionId));
    return getByChildSessionId(childSessionId);
  }

  /**
   * On host restart, every still-open subagent is marked interrupted: the child
   * session survives on disk (continuable) but its in-memory activation is gone.
   * @returns {any[]} interrupted rows for owner notification
   */
  function markOpenSubagentsInterrupted({ now = Date.now() } = {}) {
    const openRows = db.prepare(
      "SELECT * FROM bot_subagents WHERE state IN ('running','needs_you')",
    ).all();
    /** @type {any[]} */
    const interrupted = [];
    withTransaction(db, () => {
      for (const row of openRows) {
        db.prepare(
          "UPDATE bot_subagents SET state = 'interrupted', close_reason = 'host_restarted', updated_at = ?, settled_at = ? WHERE id = ?",
        ).run(now, now, row.id);
        interrupted.push(mapSubagentRow(db.prepare('SELECT * FROM bot_subagents WHERE id = ?').get(row.id)));
      }
    });
    // note: restart interruption applies uniformly, including needs_you rows — after a
    // restart the activation is gone, so the honest state is interrupted.
    return interrupted;
  }

  /**
   * Reopen an interrupted subagent when a continuation is delivered to it.
   * @param {string} childSessionId @param {{ now?: number }} [opts]
   */
  function reopenSubagent(childSessionId, { now = Date.now() } = {}) {
    db.prepare(
      "UPDATE bot_subagents SET state = 'running', settled_at = NULL, close_reason = NULL, updated_at = ? WHERE child_session_id = ?",
    ).run(now, trimStr(childSessionId));
    return getByChildSessionId(childSessionId);
  }

  /**
   * Wake deduplication: claim the right to notify the parent for one run.
   * Returns true only for the first caller for a given wake key.
   * @param {string} childSessionId @param {string} wakeKey
   */
  function claimWake(childSessionId, wakeKey) {
    const row = db.prepare('SELECT wake_run_key FROM bot_subagents WHERE child_session_id = ?').get(trimStr(childSessionId));
    if (!row) return false;
    if (row.wake_run_key === wakeKey) return false;
    db.prepare('UPDATE bot_subagents SET wake_run_key = ?, updated_at = updated_at WHERE child_session_id = ?')
      .run(String(wakeKey), trimStr(childSessionId));
    return true;
  }

  /** Delete all rows of one bot (bot deletion cleanup). @param {string} botId */
  function deleteByBot(botId) {
    db.prepare('DELETE FROM bot_subagents WHERE bot_id = ?').run(trimStr(botId));
  }

  /** List rows by parent session regardless of bot (home-chat reset / handover). @param {string} parentSessionId */
  function listByParentSession(parentSessionId, { limit = 500 } = {}) {
    return db.prepare('SELECT * FROM bot_subagents WHERE parent_session_id = ? ORDER BY created_at DESC LIMIT ?')
      .all(trimStr(parentSessionId), Math.min(Math.max(1, Number(limit) || 500), 2000)).map(mapSubagentRow);
  }

  return {
    registerSubagent,
    getByChildSessionId,
    getById,
    listSubagentsByBot,
    listByParentSession,
    recordReport,
    settleSubagent,
    interruptSubagent,
    beginRun,
    setState,
    markOpenSubagentsInterrupted,
    reopenSubagent,
    claimWake,
    deleteByBot,
  };
}
