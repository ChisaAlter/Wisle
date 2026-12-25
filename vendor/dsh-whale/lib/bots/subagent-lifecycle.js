/**
 * Lifecycle glue for native Harness subagents delegated by Wisle Bots.
 *
 * Responsibilities:
 * - Persist delegation registration at `bot_delegate` time (subagent-store).
 * - Watch the activation result and settle the durable record.
 * - Wake the parent bot chat on settlement: native Harness `sendWaking` covers
 *   the online parent; when the parent agent is offline the notice is dropped
 *   by the Harness, so we persist the wake and re-deliver on next load.
 * - On host restart, mark still-open subagents interrupted and notify owners.
 */
import { controllerFrom } from '../shared.js';
import { buildInternalUserMessage, resolveLiveAgent } from './session-work.js';

const freshSignal = () => new AbortController().signal;

/** @param {any} report */
export function formatReportSection(report) {
  if (!report || typeof report !== 'object') return '';
  const lines = [];
  if (report.result) lines.push(`结果: ${String(report.result).trim()}`);
  if (report.changes) lines.push(`改动: ${String(report.changes).trim()}`);
  if (report.verification) lines.push(`验证: ${String(report.verification).trim()}`);
  if (report.remaining) lines.push(`剩余: ${String(report.remaining).trim()}`);
  if (report.decision) lines.push(`需要你决定: ${String(report.decision).trim()}`);
  return lines.join('\n');
}

/**
 * Compose the settlement notice text delivered into the parent bot chat.
 * @param {any} row @param {{ stopReason?: string, outputText?: string }} result
 */
export function formatSettlementNotice(row, result = {}) {
  const title = row?.title || row?.childSessionId || '子代理';
  const stateLabel = row?.state === 'failed' ? '失败'
    : row?.state === 'interrupted' ? '中断'
    : row?.state === 'needs_you' ? '阻塞' : '完成';
  const lines = [
    `[Wisle: 子代理${stateLabel}回报]`,
    `任务: ${title} | childSessionId: ${row?.childSessionId ?? ''}`,
  ];
  const reportSection = formatReportSection(row?.report);
  if (reportSection) {
    lines.push(reportSection);
  } else if (result.outputText) {
    lines.push(`结果(未正式回报，取最后输出): ${result.outputText}`);
  } else {
    lines.push('结果: (子代理结束，无正式回报，也无输出)');
  }
  if (row?.state === 'needs_you' && row?.report?.decision) {
    lines.push('该子代理在等你决定：请先回答用户，再用 bot_worker_send 把决定发回同一个子代理。');
  } else {
    lines.push('请核对结果是否符合要求，再用自己的话汇报给用户；缺漏时用 bot_worker_send 发回同一子代理补做。');
  }
  return lines.join('\n');
}

/** @param {any} runtime @param {string} sessionId @param {string} text @param {any} source */
export async function deliverWakeToParentSession(runtime, sessionId, text, source) {
  const controller = controllerFrom(runtime.ctx);
  const agent = await resolveLiveAgent(runtime.ctx, controller, sessionId).catch(() => null);
  if (agent) {
    const msg = await buildInternalUserMessage(text, source);
    const ack = await agent.followup(msg);
    if (ack === true || ack?.accepted === true) return true;
  }
  if (typeof controller?.prompt === 'function') {
    const ack = await controller.prompt({
      requestId: source.rpcId, sessionId, mode: 'queue', source,
      content: [{ type: 'text', text }],
    }, freshSignal());
    return ack?.accepted === true;
  }
  return false;
}

/**
 * Persist a pending wake for one settled subagent so it survives restarts.
 * Uses the dedicated `bot_subagent_wakes` table (never bot_wake_outbox, which
 * the execution engine drains and would misdeliver as a worker result).
 * @param {any} runtime @param {any} row @param {any} result
 */
export function persistSubagentWake(runtime, row, result) {
  const db = runtime?.db;
  if (!db) return null;
  const wakeKey = `${row.childSessionId}:${row.runId ?? row.settledAt ?? 'settled'}`;
  try {
    const existing = db.prepare(
      "SELECT id, status FROM bot_subagent_wakes WHERE child_session_id = ? AND wake_key = ?",
    ).get(row.childSessionId, wakeKey);
    if (existing) return { id: existing.id, duplicate: true };
    const id = `wake-sub-${row.childSessionId.slice(0, 8)}-${Date.now()}`;
    const now = Date.now();
    db.prepare(`
      INSERT OR IGNORE INTO bot_subagent_wakes (
        id, child_session_id, bot_id, parent_session_id, wake_key,
        payload_json, status, attempts, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, 'pending', 0, ?, ?)
    `).run(
      id, row.childSessionId, row.botId, row.parentSessionId, wakeKey,
      JSON.stringify({
        kind: 'subagent-settlement',
        childSessionId: row.childSessionId,
        title: row.title,
        state: row.state,
        runId: row.runId ?? null,
        wakeKey,
        summary: formatReportSection(row.report) || result.outputText || '',
      }),
      now, now,
    );
    return { id, duplicate: false };
  } catch {
    return null;
  }
}

/**
 * Deliver pending subagent wakes for bots whose parent session is now loadable.
 * Called from runtime resume/startup and unpause paths.
 * @param {any} runtime @param {{ botId?: string }} [opts]
 */
export async function drainSubagentWakes(runtime, opts = {}) {
  const db = runtime?.db;
  if (!db || runtime.isClosed?.()) return { delivered: 0, failed: 0 };
  const counts = { delivered: 0, failed: 0 };
  const rows = db.prepare(
    "SELECT * FROM bot_subagent_wakes WHERE status = 'pending' ORDER BY created_at LIMIT 50",
  ).all();
  for (const entry of rows) {
    if (opts.botId && entry.bot_id !== opts.botId) continue;
    let payload = null;
    try { payload = JSON.parse(String(entry.payload_json ?? '{}')); } catch { payload = null; }
    if (!payload?.childSessionId) {
      db.prepare("UPDATE bot_subagent_wakes SET status = 'failed', last_error = 'malformed_payload', updated_at = ? WHERE id = ?").run(Date.now(), entry.id);
      continue;
    }
    const sub = runtime.subagentStore?.getByChildSessionId?.(payload.childSessionId);
    const row = sub ?? {
      childSessionId: payload.childSessionId, title: payload.title, state: payload.state,
      botId: entry.bot_id, parentSessionId: entry.parent_session_id, report: null, runId: payload.runId,
    };
    const text = formatSettlementNotice(row, { outputText: payload.summary ?? '' });
    const rpcId = `bot-subagent-wake-${entry.id}`;
    try {
      const ack = await deliverWakeToParentSession(runtime, entry.parent_session_id, text, {
        kind: 'dsh-bots:subagent-settlement', form: 'notice', rpcId,
        childSessionId: payload.childSessionId, wakeId: entry.id,
      });
      if (!ack) throw new Error('subagent_wake_unacknowledged');
      db.prepare("UPDATE bot_subagent_wakes SET status = 'delivered', delivered_at = ?, updated_at = ? WHERE id = ?")
        .run(Date.now(), Date.now(), entry.id);
      counts.delivered++;
    } catch (err) {
      db.prepare("UPDATE bot_subagent_wakes SET attempts = attempts + 1, last_error = ?, updated_at = ? WHERE id = ?")
        .run(String(err?.message ?? err).slice(0, 1000), Date.now(), entry.id);
      counts.failed++;
    }
  }
  return counts;
}

/**
 * Watch one activation's result promise; on settlement, persist outcome and
 * wake the parent. Wake deduplication is per (childSessionId, runId).
 * @param {any} runtime @param {any} linkage @param {any} started
 */
export function watchSubagentSettlement(runtime, linkage, started) {
  if (!started?.result || typeof started.result.then !== 'function') return;
  started.result.then(async (res) => {
    try {
      if (runtime.isClosed?.()) return;
      const store = runtime.subagentStore;
      if (!store) return;
      const stopReason = res?.stopReason ?? 'completed';
      const outputText = extractClosingText(res);
      const state = stopReason === 'completed' ? 'done' : 'failed';
      const row = store.settleSubagent(linkage.childId, {
        state, closeReason: stopReason, runId: res?.runId ?? linkage.runId ?? null,
      });
      if (!row) return;
      runtime.eventBus?.emit?.({ botIds: [row.botId], kinds: ['workers', 'chats', 'status'] });
      const wakeKey = `${row.childSessionId}:${row.runId ?? row.settledAt ?? Date.now()}`;
      if (!store.claimWake(row.childSessionId, wakeKey)) return;
      persistSubagentWake(runtime, row, { outputText });
      await drainSubagentWakes(runtime, { botId: row.botId });
    } catch {
      /* Best-effort settlement watch. */
    }
  }, () => {
    /* Activation rejections are settlement-less; the record stays open until restart sweeps. */
  });
}

/** @param {any} res */
function extractClosingText(res) {
  try {
    const blocks = Array.isArray(res?.output) ? res.output : [];
    const texts = blocks.filter((b) => b?.type === 'text' && b.text).map((b) => String(b.text));
    return texts.join('\n').trim().slice(0, 2000);
  } catch {
    return '';
  }
}

const counts0 = { delivered: 0, failed: 0 };

/**
 * Startup recovery: mark still-open subagents interrupted (their in-memory
 * activations died with the host) and persist owner notices for redelivery.
 * @param {any} runtime
 */
export async function recoverSubagentsOnStartup(runtime) {
  const store = runtime?.subagentStore;
  if (!store) return { interrupted: 0 };
  const rows = store.markOpenSubagentsInterrupted();
  for (const row of rows) {
    try {
      const wakeKey = `${row.childSessionId}:interrupted:${row.updatedAt}`;
      if (!store.claimWake(row.childSessionId, wakeKey)) continue;
      persistSubagentWake(runtime, row, { outputText: '' });
    } catch {
      /* Best-effort per row. */
    }
  }
  if (rows.length > 0) {
    await drainSubagentWakes(runtime).catch(() => counts0);
  }
  return { interrupted: rows.length };
}
