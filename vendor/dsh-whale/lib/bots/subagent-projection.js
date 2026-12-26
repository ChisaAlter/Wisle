/**
 * Sidebar projection for durable native subagent rows (`bot_subagents`):
 * open rows land in the running bucket, settled rows in finished with their
 * honest terminal state (failed stays failed, interrupted renders unreachable).
 */

/**
 * Project one durable subagent row into the sidebar worker shape.
 * Open subagents (running / needs_you) never have a closedAt, so they land
 * in `running`; settled rows land in `finished` with failed/done/interrupted.
 * @param {any} row
 */
export function projectSubagentWorker(row) {
  const base = {
    id: row.id,
    dispatchId: row.id,
    sessionId: row.childSessionId,
    parentSessionId: row.parentSessionId ?? null,
    title: row.title,
    statusText: row.report?.result ?? null,
    workspaceId: row.repoRoot ?? row.cwd ?? row.effectiveCwd ?? null,
    worktreePath: row.worktreePath ?? undefined,
    repoRoot: row.repoRoot ?? undefined,
    branch: row.branchName ?? undefined,
    startedAt: row.createdAt,
    updatedAt: row.updatedAt,
    subagent: true,
  };
  if (row.state === 'running' || row.state === 'needs_you') {
    return { ...base, state: row.state === 'needs_you' ? 'needs-you' : 'working', createdAt: row.createdAt };
  }
  if (row.state === 'interrupted') {
    return { ...base, state: 'unreachable', createdAt: row.createdAt, closedAt: row.settledAt ?? row.updatedAt, settledAt: row.settledAt ?? undefined };
  }
  return {
    ...base,
    state: row.state === 'failed' ? 'failed' : 'done',
    createdAt: row.createdAt,
    closedAt: row.settledAt ?? row.updatedAt,
    settledAt: row.settledAt ?? undefined,
  };
}

/**
 * Merge durable subagent rows for one chat into the worker list the sidebar projects.
 * Rows keyed by parentSessionId equal to the chat session id only.
 * @param {any[]} workers @param {any} subagentStore @param {string} botId @param {string} chatSessionId
 */
export function mergeSubagentWorkers(workers, subagentStore, botId, chatSessionId) {
  if (!subagentStore) return workers;
  let rows = [];
  try {
    rows = subagentStore.listSubagentsByBot(botId, { chatIds: [chatSessionId] }).get(chatSessionId) ?? [];
  } catch {
    return workers;
  }
  if (rows.length === 0) return workers;
  const existingIds = new Set(workers.map((/** @type {any} */ w) => String(w?.sessionId ?? w?.workerSessionId ?? '')));
  const merged = [...workers];
  for (const row of rows) {
    if (existingIds.has(String(row.childSessionId))) continue;
    merged.push(projectSubagentWorker(row));
  }
  return merged;
}
