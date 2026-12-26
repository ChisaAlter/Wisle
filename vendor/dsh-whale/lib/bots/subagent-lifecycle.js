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
/** @param {any} row @param {{ outputText?: string }} result */
function settlementResultSection(row, result) {
  const reportSection = formatReportSection(row?.report);
  if (reportSection) return reportSection;
  if (result.outputText) return `结果(未正式回报，取最后输出): ${result.outputText}`;
  return '结果: (子代理结束，无正式回报，也无输出)';
}

/** @param {any} row */
function settlementGuidance(row) {
  if (row?.state === 'needs_you' && row?.report?.decision) {
    return '该子代理在等你决定：请先回答用户，再用 bot_worker_send 把决定发回同一个子代理。';
  }
  return '请核对结果是否符合要求，再用自己的话汇报给用户；缺漏时用 bot_worker_send 发回同一子代理补做。';
}

/** @param {any} row @param {any} [result] */
export function formatSettlementNotice(row, result = {}) {
  const title = row?.title || row?.childSessionId || '子代理';
  const stateLabel = row?.state === 'failed' ? '失败'
    : row?.state === 'interrupted' ? '中断'
    : row?.state === 'needs_you' ? '阻塞' : '完成';
  const lines = [
    `[Wisle: 子代理${stateLabel}回报]`,
    `任务: ${title} | childSessionId: ${row?.childSessionId ?? ''}`,
    settlementResultSection(row, result),
    settlementGuidance(row),
  ];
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
  // One pending wake per generation: a blocked report followed by settlement
  // of the same run must not queue two notices.
  const wakeKey = `gen${row.generation ?? 1}`;
  try {
    const pending = db.prepare(
      "SELECT id, status FROM bot_subagent_wakes WHERE child_session_id = ? AND wake_key = ? AND status IN ('pending','delivering')",
    ).get(row.childSessionId, wakeKey);
    if (pending) return { id: pending.id, duplicate: true };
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
/** Rows stuck in `delivering` longer than this are re-deliverable: the process
 * either died mid-delivery or the delivery attempt hung. */
const STALE_DELIVERING_MS = 120_000;

/**
 * Return rows stuck in `delivering` to `pending`. Delivery completion is not
 * atomic with the channel ack, so a row re-delivered this way can duplicate a
 * notice that actually landed before the crash — an acceptable cost next to
 * losing the completion notice entirely.
 * @param {any} db @param {{ staleBeforeMs?: number, resetAll?: boolean }} [opts]
 */
function recoverStaleDeliveringWakes(db, { staleBeforeMs = Date.now() - STALE_DELIVERING_MS, resetAll = false } = {}) {
  try {
    if (resetAll) {
      return db.prepare("UPDATE bot_subagent_wakes SET status = 'pending', updated_at = ? WHERE status = 'delivering'").run(Date.now()).changes ?? 0;
    }
    return db.prepare("UPDATE bot_subagent_wakes SET status = 'pending', updated_at = ? WHERE status = 'delivering' AND updated_at < ?").run(Date.now(), staleBeforeMs).changes ?? 0;
  } catch {
    return 0;
  }
}

/** @param {any} runtime @param {any} [opts] */
export async function drainSubagentWakes(runtime, opts = {}) {
  const db = runtime?.db;
  if (!db || runtime.isClosed?.()) return { delivered: 0, failed: 0 };
  const counts = { delivered: 0, failed: 0 };
  recoverStaleDeliveringWakes(db);
  const rows = db.prepare(
    "SELECT * FROM bot_subagent_wakes WHERE status = 'pending' ORDER BY created_at LIMIT 50",
  ).all();
  for (const entry of rows) {
    const wake = /** @type {any} */ (entry);
    if (opts.botId && wake.bot_id !== opts.botId) continue;
    const outcome = await drainOneWake(runtime, db, entry);
    if (outcome === 'delivered') counts.delivered++;
    if (outcome === 'failed') counts.failed++;
  }
  return counts;
}

/**
 * Claim and deliver one pending wake entry. The claim is an atomic
 * compare-and-swap on status='pending', so concurrent drains cannot both
 * deliver the same entry. A failed delivery returns the entry to pending —
 * the wake must survive until delivered, otherwise a transient offline parent
 * loses the completion notice forever.
 * @param {any} runtime @param {any} db @param {any} entry
 * @returns {Promise<'delivered' | 'failed' | 'skipped'>}
 */
async function drainOneWake(runtime, db, entry) {
  let payload = null;
  try { payload = JSON.parse(String(entry.payload_json ?? '{}')); } catch { payload = null; }
  if (!payload?.childSessionId) {
    db.prepare("UPDATE bot_subagent_wakes SET status = 'failed', last_error = 'malformed_payload', updated_at = ? WHERE id = ?").run(Date.now(), entry.id);
    return 'skipped';
  }
  const claim = db.prepare(
    "UPDATE bot_subagent_wakes SET status = 'delivering', updated_at = ? WHERE id = ? AND status = 'pending'",
  ).run(Date.now(), entry.id);
  if (Number(claim.changes ?? 0) === 0) return 'skipped';
  const sub = runtime.subagentStore?.getByChildSessionId?.(payload.childSessionId);
  const row = sub ?? {
    childSessionId: payload.childSessionId, title: payload.title, state: payload.state,
    botId: entry.bot_id, parentSessionId: entry.parent_session_id, report: null, runId: payload.runId,
  };
  const text = formatSettlementNotice(row, { outputText: payload.summary ?? '' });
  try {
    const ack = await deliverWakeToParentSession(runtime, entry.parent_session_id, text, {
      kind: 'dsh-bots:subagent-settlement', form: 'notice', rpcId: `bot-subagent-wake-${entry.id}`,
      childSessionId: payload.childSessionId, wakeId: entry.id,
    });
    if (!ack) throw new Error('subagent_wake_unacknowledged');
    db.prepare("UPDATE bot_subagent_wakes SET status = 'delivered', delivered_at = ?, updated_at = ? WHERE id = ?")
      .run(Date.now(), Date.now(), entry.id);
    return 'delivered';
  } catch (err) {
    db.prepare("UPDATE bot_subagent_wakes SET status = 'pending', attempts = attempts + 1, last_error = ?, updated_at = ? WHERE id = ?")
      .run(String(/** @type {any} */ (err)?.message ?? err).slice(0, 1000), Date.now(), entry.id);
    return 'failed';
  }
}

/** Mirror of cordis FiberState.ACTIVE (numeric enum; vendor/cordis/src/fiber.ts). */
const FIBER_STATE_ACTIVE = 2;

/**
 * Mirror of the Harness `isSessionParked` scan (manager.js): latest
 * `subagent/parked` event wins unless a later `turn/start` cleared it.
 * @param {any[]} events
 */
function sessionEventsParked(events) {
  if (!Array.isArray(events)) return false;
  for (let i = events.length - 1; i >= 0; i -= 1) {
    const event = events[i];
    if (event?.type === 'turn/start') return false;
    if (event?.type === 'subagent/parked') return event?.data?.parked === true;
  }
  return false;
}

/**
 * Look up a live agent WITHOUT loading it. `resolveLiveAgent` goes through
 * `controller.resolveAgent`, which materializes an offline session as a side
 * effect — after which the Harness settlement notice would be delivered to a
 * freshly-loaded parent, except the Harness already dropped it, so neither
 * path would fire. The Harness `notifySettlement` itself only consults the
 * live registry (`ctx.agents.get`), so the online check must do the same.
 * @param {any} ctx @param {string} sessionId
 */
function liveAgentFromRegistry(ctx, sessionId) {
  try {
    const agents = typeof ctx?.get === 'function' ? ctx.get('agents') : null;
    const agent = agents && typeof agents.get === 'function' ? agents.get(sessionId) : null;
    return agent ?? null;
  } catch {
    return null;
  }
}

/**
 * True when the parent agent can receive the Harness-native settlement notice
 * right now, replicating manager.js notifySettlement exactly: the parent must
 * be live in the agents registry (never load it), its fiber must be ACTIVE
 * (numeric enum value 2), and the session must not be parked. In every other
 * case the Harness drops its notice silently and Wisle's persisted wake is the
 * only delivery path.
 * @param {any} runtime @param {string} sessionId
 */
export async function parentAgentOnline(runtime, sessionId) {
  try {
    const agent = liveAgentFromRegistry(runtime.ctx, sessionId);
    if (!agent) return false;
    const fiberState = agent.ctx?.fiber?.state;
    if (fiberState !== FIBER_STATE_ACTIVE) return false;
    const events = typeof agent.session?.snapshotEvents === 'function'
      ? agent.session.snapshotEvents()
      : [];
    if (sessionEventsParked(events)) return false;
    return true;
  } catch {
    return false;
  }
}

/**
 * Watch one activation's result promise; on settlement, finalize the durable
 * record and wake the parent exactly once per run.
 *
 * Wake ownership: the Harness delivers its own settlement notice to an online
 * parent, so Wisle persists + delivers its richer wake only when the parent is
 * offline — both paths together still yield exactly one wake. Interrupted rows
 * (owner stop, restart sweep) never wake: the owner already knows.
 * @param {any} runtime @param {any} linkage @param {any} started
 */
export function watchSubagentSettlement(runtime, linkage, started) {
  if (!started?.result || typeof started.result.then !== 'function') return;
  /** @param {any} res @param {string} outputText */
  const settle = async (res, outputText) => {
    if (runtime.isClosed?.()) return;
    const store = runtime.subagentStore;
    if (!store) return;
    const stopReason = res?.stopReason ?? 'completed';
    const state = stopReason === 'completed' ? 'done' : 'failed';
    const row = store.settleSubagent(linkage.childId, {
      state, closeReason: stopReason, runId: res?.runId ?? linkage.runId ?? null,
    });
    if (!row) return;
    runtime.eventBus?.emit?.({ botIds: [row.botId], kinds: ['workers', 'chats', 'status'] });
    // Owner-stopped and restart-interrupted rows are terminal decisions the
    // owner already knows about: no wake, no "failed" noise.
    if (row.state === 'interrupted') return;
    // When the parent is online the Harness itself delivers the settlement
    // notice; persisting ours too would double-wake. Offline parents get the
    // durable wake instead — deduped per generation inside persistSubagentWake,
    // so a blocked report that already persisted one stays a single wake, and
    // redelivery on resume repeats until it lands.
    if (await parentAgentOnline(runtime, row.parentSessionId)) return;
    persistSubagentWake(runtime, row, { outputText });
    await drainSubagentWakes(runtime, { botId: row.botId });
  };
  started.result.then(async (/** @type {any} */ res) => {
    try {
      await settle(res, extractClosingText(res));
    } catch {
      /* Best-effort settlement watch. */
    }
  }, async (/** @type {any} */ err) => {
    // A rejected activation result is still a settlement: the child is gone.
    // Leaving the row running forever would ghost the sidebar, so finalize it
    // as failed with the rejection as its close reason.
    try {
      await settle(
        { stopReason: 'error', output: [] },
        String(/** @type {any} */ (err)?.message ?? err ?? '').slice(0, 1000),
      );
    } catch {
      /* Best-effort. */
    }
  });
}

/** @param {any} res */
function extractClosingText(res) {
  try {
    const blocks = Array.isArray(res?.output) ? res.output : [];
    const texts = blocks.filter((/** @type {any} */ b) => b?.type === 'text' && b.text).map((/** @type {any} */ b) => String(b.text));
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
  // A process restart means no delivery can still be in flight: every row
  // stuck in `delivering` is a crash leftover and goes back to pending so the
  // drain below (and every future drain) can complete it.
  if (runtime?.db) recoverStaleDeliveringWakes(runtime.db, { resetAll: true });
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

/** @param {any} info */
function endClosingText(info) {
  const blocks = Array.isArray(info?.lastAssistantMessage) ? info.lastAssistantMessage : [];
  return blocks
    .filter((/** @type {any} */ b) => b?.type === 'text' && b.text)
    .map((/** @type {any} */ b) => String(b.text))
    .join('\n').trim().slice(0, 2000);
}

/**
 * Settle one still-open registered row at `subagent/end` time and wake an
 * offline parent. Settled rows were already handled by their own watcher (or
 * an owner stop) and must not be resurrected or re-notified here.
 * @param {any} runtime @param {any} info
 */
function handleSubagentEnd(runtime, info) {
  if (!runtime || runtime.isClosed?.()) return;
  const store = runtime.subagentStore;
  if (!store) return;
  const childSessionId = String(info?.id ?? '').trim();
  if (!childSessionId) return;
  const row = store.getByChildSessionId(childSessionId);
  if (!row) return;
  if (row.state !== 'running' && row.state !== 'needs_you') return;
  const stopReason = String(info?.stopReason ?? 'completed');
  const settled = store.settleSubagent(childSessionId, {
    state: stopReason === 'completed' ? 'done' : 'failed',
    closeReason: stopReason,
    runId: info?.runId ?? null,
  });
  if (!settled) return;
  runtime.eventBus?.emit?.({ botIds: [settled.botId], kinds: ['workers', 'chats', 'status'] });
  if (settled.state === 'interrupted') return;
  void (async () => {
    if (await parentAgentOnline(runtime, settled.parentSessionId)) return;
    persistSubagentWake(runtime, settled, { outputText: endClosingText(info) });
    await drainSubagentWakes(runtime, { botId: settled.botId });
  })().catch((/** @type {any} */ err) => {
    try { runtime?.onError?.('subagent_end_wake', err); } catch { /* Error reporting must not recurse. */ }
  });
}

/**
 * Install a `subagent/end` lifecycle listener covering subagent runs Wisle did
 * not start watching — above all continuation runs re-materialized by
 * `bot_worker_send`, whose activation receipt Wisle never sees. The first
 * activation's own watcher settles the row and claims the generation's wake;
 * this listener is the backstop: it settles rows still open at `subagent/end`
 * time and reuses the same generation-scoped claim, so the wake count stays
 * exactly one per run no matter which path fires first.
 * @param {any} ctx @param {() => any} getRuntime
 * @returns {() => void} unsubscribe
 */
export function installSubagentEndListener(ctx, getRuntime) {
  if (!ctx || typeof ctx.on !== 'function') return () => {};
  const off = ctx.on('subagent/end', (/** @type {any} */ info) => {
    try {
      handleSubagentEnd(getRuntime?.(), info);
    } catch {
      /* Best-effort lifecycle backstop. */
    }
  }, { global: true });
  let disposed = false;
  return () => {
    if (disposed) return;
    disposed = true;
    try { off?.(); } catch { /* Best-effort unsubscribe. */ }
  };
}
