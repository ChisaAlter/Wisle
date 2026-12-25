/**
 * SQLite schema v9 DDL: durable subagent delegation records (`bot_subagents`).
 *
 * Unlike `bot_executions` (execution-engine carrier workers with orphan
 * recovery semantics), this table tracks native Harness continuable subagents
 * spawned via `bot_delegate`. A dedicated table is required because the
 * execution engine's orphan-recovery sweep would misinterpret these rows.
 */

export const SCHEMA_V9_SQL = `
CREATE TABLE IF NOT EXISTS bot_subagents (
  id TEXT PRIMARY KEY,
  bot_id TEXT NOT NULL,
  parent_session_id TEXT NOT NULL,
  child_session_id TEXT NOT NULL UNIQUE,
  title TEXT NOT NULL,
  prompt TEXT,
  cwd TEXT,
  effective_cwd TEXT,
  mode TEXT,
  isolation TEXT,
  sandbox_mode TEXT,
  worktree_path TEXT,
  repo_root TEXT,
  branch_name TEXT,
  base_sha TEXT,
  state TEXT NOT NULL DEFAULT 'running' CHECK(state IN ('running','needs_you','done','failed','interrupted')),
  report_json TEXT,
  last_report_at INTEGER,
  run_id TEXT,
  generation INTEGER NOT NULL DEFAULT 1,
  wake_run_key TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  settled_at INTEGER,
  close_reason TEXT
);
CREATE INDEX IF NOT EXISTS idx_bot_subagents_bot_state ON bot_subagents(bot_id, state, updated_at);
CREATE INDEX IF NOT EXISTS idx_bot_subagents_parent ON bot_subagents(parent_session_id, created_at);
CREATE INDEX IF NOT EXISTS idx_bot_subagents_child ON bot_subagents(child_session_id);

-- Settlement wakes for native subagents. Kept separate from bot_wake_outbox:
-- the execution engine drains that table and would misdeliver these entries
-- as worker execution results.
CREATE TABLE IF NOT EXISTS bot_subagent_wakes (
  id TEXT PRIMARY KEY,
  child_session_id TEXT NOT NULL,
  bot_id TEXT NOT NULL,
  parent_session_id TEXT NOT NULL,
  wake_key TEXT,
  payload_json TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'pending' CHECK(status IN ('pending','delivering','delivered','failed')),
  attempts INTEGER NOT NULL DEFAULT 0,
  last_error TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  delivered_at INTEGER
);
CREATE INDEX IF NOT EXISTS idx_bot_subagent_wakes_status ON bot_subagent_wakes(status, created_at);
CREATE INDEX IF NOT EXISTS idx_bot_subagent_wakes_child ON bot_subagent_wakes(child_session_id);
`;
