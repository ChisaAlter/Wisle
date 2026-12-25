/**
 * Subagent continuation, inspection, and stop tools for Wisle Bots (`dsh-bot`),
 * plus the worker-facing report tool (`bot_worker_report`) for `dsh-bot-worker`.
 *
 * - `bot_worker_send` delivers a follow-up into one of the bot's own delegated
 *   subagents through the Harness host-prompt seam (queue or steer). Cold
 *   children are restored by the Harness, which also covers interrupted rows.
 * - `bot_worker_list` returns compact digests (never full transcripts).
 * - `bot_worker_stop` interrupts a live child or closes the record.
 * - `bot_worker_report` (worker side) records a structured completion /
 *   failure / blocked report; blocked feeds the needs_you channel.
 */
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  NON_OWNER_IM_REFUSAL_TEXT,
  isNonOwnerImTurn,
  isSessionTainted,
  isUnattendedPulseTurn,
} from '../call-origin.js';
import { readCordisService, unwrapCordisHost } from './cordis-service.js';
import { resolveLiveAgent } from './session-work.js';
import { controllerFrom } from '../shared.js';
import { persistSubagentWake, drainSubagentWakes } from './subagent-lifecycle.js';

const okOut = (detail) => ({ ok: true, detail });
const errOut = (detail) => ({ ok: false, detail });

/** Lazily resolve the Harness internal host-prompt delivery helpers. */
let cachedInternal = null;
async function loadSubagentInternal() {
  if (cachedInternal) return cachedInternal;
  const here = path.dirname(fileURLToPath(import.meta.url));
  // vendor/dsh-whale/lib/bots -> repoRoot/vendor/deepseek-harness/apps/cli/package.json
  const repoRoot = path.resolve(here, '..', '..', '..', '..');
  const cliPkg = path.join(repoRoot, 'vendor', 'deepseek-harness', 'apps', 'cli', 'package.json');
  const req = createRequire(cliPkg);
  const internalPath = req.resolve('@deepseek-ai/dsh-subagent/internal');
  cachedInternal = await import(`file://${internalPath}`);
  return cachedInternal;
}

/** @param {any} runtime */
function subagentsService(runtime, exec) {
  const parentAgent = exec ? (exec.agent ?? null) : null;
  return (readCordisService(parentAgent ? parentAgent.ctx : null, 'subagents')
    ?? readCordisService(unwrapCordisHost(runtime).ctx, 'subagents'));
}

/** @param {any} runtime @param {any} exec */
async function parentAgentFor(runtime, exec) {
  if (exec?.agent) return exec.agent;
  const sessionId = exec?.sessionId ?? exec?.session?.id ?? null;
  if (!sessionId) return null;
  const controller = controllerFrom(runtime.ctx);
  return resolveLiveAgent(runtime.ctx, controller, sessionId).catch(() => null);
}

/**
 * Resolve one of the caller bot's own subagents by child session id, id, or title.
 * @param {any} runtime @param {any} bot @param {string} ref
 */
function resolveOwnSubagent(runtime, bot, ref) {
  const store = runtime?.subagentStore;
  if (!store) return null;
  const needle = String(ref ?? '').trim();
  if (!needle) return null;
  const direct = store.getByChildSessionId(needle) ?? store.getById(needle);
  if (direct && direct.botId === bot.id) return direct;
  if (direct && direct.botId !== bot.id) return null;
  const grouped = store.listSubagentsByBot(bot.id, { limit: 200 });
  const all = [...grouped.values()].flat();
  const titleHits = all.filter((row) => row.title === needle);
  if (titleHits.length === 1) return titleHits[0];
  const partial = all.filter((row) => row.childSessionId.startsWith(needle) || row.id.startsWith(needle));
  return partial.length === 1 ? partial[0] : null;
}

/**
 * Execute `bot_worker_send`: queue or steer a message into an existing subagent.
 * @param {any} runtime @param {any} caller @param {any} args @param {any} deps
 */
export async function executeWorkerSend(runtime, caller, args, deps) {
  const { exec } = deps;
  if (isNonOwnerImTurn(exec)) return errOut(NON_OWNER_IM_REFUSAL_TEXT);
  if (isUnattendedPulseTurn(exec)) return errOut('UNATTENDED 回合禁止向子代理续发写入指令。');
  const ref = String(args.childSessionId ?? args.worker ?? args.id ?? '').trim();
  const message = String(args.message ?? '').trim();
  if (!ref) return errOut('invalid_argument: childSessionId is required.');
  if (!message) return errOut('invalid_argument: message is required.');
  const delivery = String(args.delivery ?? 'queue').trim().toLowerCase() === 'steer' ? 'steer' : 'queue';

  const row = resolveOwnSubagent(runtime, caller.bot, ref);
  if (!row) return errOut(`subagent_not_found: no own subagent matches "${ref}". Use bot_worker_list to inspect.`);

  const subagents = subagentsService(runtime, exec);
  if (!subagents) return errOut('subagents_unavailable: Harness subagents service is unavailable.');
  const parentAgent = await parentAgentFor(runtime, exec);
  if (!parentAgent) return errOut('parent_agent_unavailable: the bot chat agent is not live; try again after the chat is open.');

  try {
    const internal = await loadSubagentInternal();
    const deliver = delivery === 'steer' ? internal.steerHostSubagentPrompt : internal.queueHostSubagentPrompt;
    const signal = exec?.signal ?? new AbortController().signal;
    const messageId = await deliver(
      subagents, parentAgent, row.childSessionId,
      [{ type: 'text', text: message }],
      { kind: 'dsh-bots:worker-send', form: 'notice', botId: caller.bot.id, parentSessionId: caller.sessionId },
      signal,
    );
    if (row.state === 'interrupted') runtime.subagentStore?.reopenSubagent?.(row.childSessionId);
    runtime.eventBus?.emit?.({ botIds: [caller.bot.id], kinds: ['workers', 'chats', 'status'] });
    return okOut(JSON.stringify({
      ok: true, childSessionId: row.childSessionId, title: row.title, delivery, messageId,
      notice: delivery === 'steer'
        ? '已插话给该子代理。告诉用户一句，然后正常结束本轮。'
        : '已排队给该子代理，它做完手头的事就会处理。告诉用户一句，然后正常结束本轮。',
    }));
  } catch (err) {
    const e = err;
    const code = e?.code ? `${e.code}: ` : '';
    return errOut(`${code}${e?.message ?? String(err)}`);
  }
}

/** Compact per-row digest, capped well under 2KB total for typical lists. @param {any} row @param {number} now */
function digestRow(row, now) {
  const elapsedMin = row.settledAt
    ? null
    : Math.max(0, Math.round((now - (row.startedAt ?? row.createdAt)) / 60000));
  return {
    childSessionId: row.childSessionId,
    title: row.title,
    state: row.state,
    elapsedMin,
    settledAgoMin: row.settledAt ? Math.max(0, Math.round((now - row.settledAt) / 60000)) : null,
    cwd: row.effectiveCwd ?? row.cwd ?? null,
    worktree: row.worktreePath ?? null,
    branch: row.branchName ?? null,
    reportSummary: row.report?.result ? String(row.report.result).slice(0, 200) : null,
    decision: row.state === 'needs_you' ? String(row.report?.decision ?? '').slice(0, 200) : null,
  };
}

/**
 * Execute `bot_worker_list`: compact digests of the caller bot's subagents.
 * @param {any} runtime @param {any} caller
 */
export function executeWorkerList(runtime, caller) {
  const grouped = runtime?.subagentStore?.listSubagentsByBot?.(caller.bot.id, { limit: 200 }) ?? new Map();
  const all = [...grouped.values()].flat();
  const now = Date.now();
  const order = { needs_you: 0, running: 1, interrupted: 2, done: 3, failed: 3 };
  all.sort((a, b) => (order[a.state] ?? 9) - (order[b.state] ?? 9) || (b.createdAt - a.createdAt));
  return okOut(JSON.stringify({
    ok: true,
    total: all.length,
    open: all.filter((r) => r.state === 'running' || r.state === 'needs_you').length,
    workers: all.slice(0, 50).map((row) => digestRow(row, now)),
  }));
}

/**
 * Execute `bot_worker_stop`: interrupt a live child (or close an interrupted record).
 * @param {any} runtime @param {any} caller @param {any} args @param {any} deps
 */
export async function executeWorkerStop(runtime, caller, args, deps) {
  const { exec } = deps;
  if (isNonOwnerImTurn(exec)) return errOut(NON_OWNER_IM_REFUSAL_TEXT);
  const ref = String(args.childSessionId ?? args.worker ?? args.id ?? '').trim();
  if (!ref) return errOut('invalid_argument: childSessionId is required.');
  const row = resolveOwnSubagent(runtime, caller.bot, ref);
  if (!row) return errOut(`subagent_not_found: no own subagent matches "${ref}".`);

  if (row.state === 'done' || row.state === 'failed') {
    return okOut(JSON.stringify({ ok: true, childSessionId: row.childSessionId, already: row.state }));
  }

  const subagents = subagentsService(runtime, exec);
  const parentAgent = await parentAgentFor(runtime, exec);
  let interrupted = false;
  if (subagents && parentAgent && typeof subagents.interrupt === 'function') {
    try {
      await subagents.interrupt(row.childSessionId, { kind: 'ancestor', agent: parentAgent });
      interrupted = true;
    } catch (err) {
      // Cold rows have nothing to interrupt; closing the record is enough.
      if (!/NOT_RESUMABLE|UNAUTHORIZED|unavailable/i.test(String(err?.message ?? err))) {
        return errOut(`interrupt_failed: ${err?.message ?? String(err)}`);
      }
    }
  }
  runtime.subagentStore?.settleSubagent?.(row.childSessionId, { state: 'interrupted', closeReason: interrupted ? 'stopped_by_owner' : 'closed_by_owner' });
  runtime.eventBus?.emit?.({ botIds: [caller.bot.id], kinds: ['workers', 'chats', 'status'] });
  return okOut(JSON.stringify({ ok: true, childSessionId: row.childSessionId, interrupted }));
}

const REPORT_STATUS = new Set(['completed', 'failed', 'blocked']);

/**
 * Execute `bot_worker_report` inside a worker session. The worker's parent bot
 * and subagent row resolve through the caller linkage recorded at delegation.
 * @param {any} runtime @param {any} caller @param {any} args
 */
export function executeWorkerReport(runtime, caller, args) {
  const status = String(args.status ?? '').trim().toLowerCase();
  if (!REPORT_STATUS.has(status)) {
    return errOut('invalid_argument: status must be completed | failed | blocked.');
  }
  const childSessionId = caller?.sessionId ?? null;
  if (!childSessionId) return errOut('worker_context_unavailable: no child session on this turn.');
  const store = runtime?.subagentStore;
  const row = store?.getByChildSessionId?.(childSessionId);
  if (!row) {
    return errOut('subagent_not_registered: this worker session has no delegation record; report verbally in your final answer instead.');
  }
  const report = {
    result: typeof args.result === 'string' ? args.result.trim() : '',
    changes: typeof args.changes === 'string' ? args.changes.trim() : '',
    verification: typeof args.verification === 'string' ? args.verification.trim() : '',
    remaining: typeof args.remaining === 'string' ? args.remaining.trim() : '',
    decision: typeof args.decision === 'string' ? args.decision.trim() : '',
  };
  const updated = store.recordReport(childSessionId, { status, report });
  runtime.eventBus?.emit?.({ botIds: [row.botId], kinds: ['workers', 'chats', 'status'] });

  // A blocked report must reach the owner immediately: persist + deliver the wake now.
  if (status === 'blocked' && updated) {
    const wakeKey = `${childSessionId}:needs_you:${updated.lastReportAt ?? Date.now()}`;
    if (store.claimWake?.(childSessionId, wakeKey)) {
      persistSubagentWake(runtime, updated, { outputText: report.decision || report.result });
      void drainSubagentWakes(runtime, { botId: row.botId }).catch(() => {});
    }
  }
  return okOut(JSON.stringify({ ok: true, status, state: updated?.state ?? null }));
}

/** Parameters shared by send/stop. */
const WORKER_REF_PARAMETERS = {
  childSessionId: { type: 'string', description: 'Target subagent childSessionId (or id / exact title) from bot_worker_list.', required: true },
};

/**
 * Build the supervisor-side subagent tools.
 * @param {() => any} getRuntime
 * @param {{ resolveCallerBot: any, makeTool: any, timeoutMs?: number }} deps
 */
export function buildSubagentTools(getRuntime, deps) {
  const { resolveCallerBot, makeTool, timeoutMs } = deps;
  return [
    makeTool(
      'bot_worker_send',
      'Send a follow-up message to one of your existing delegated subagents: additional context, corrections, or the user\'s decision. Use delivery="steer" to redirect it immediately, or "queue" (default) to have it handled after the current step. Never re-delegate the same task; continue the existing subagent instead.',
      {
        ...WORKER_REF_PARAMETERS,
        message: { type: 'string', description: 'The follow-up content for the subagent.', required: true },
        delivery: { type: 'string', description: '"queue" (default, handle after current step) or "steer" (redirect immediately).' },
      },
      async (args, exec) => {
        const runtime = getRuntime();
        if (!runtime) return errOut('Bots runtime unavailable.');
        const caller = resolveCallerBot(runtime, exec);
        if (!caller?.bot) return errOut('Caller bot context unavailable.');
        return executeWorkerSend(runtime, caller, args, { exec });
      },
      timeoutMs ?? 20_000,
    ),
    makeTool(
      'bot_worker_list',
      'List your delegated subagents with compact digests: state (running / needs_you / done / failed / interrupted), elapsed time, workspace, and latest report summary. Answers "how is it going" without opening full transcripts.',
      {},
      async (_args, exec) => {
        const runtime = getRuntime();
        if (!runtime) return errOut('Bots runtime unavailable.');
        const caller = resolveCallerBot(runtime, exec);
        if (!caller?.bot) return errOut('Caller bot context unavailable.');
        return executeWorkerList(runtime, caller);
      },
    ),
    makeTool(
      'bot_worker_stop',
      'Stop one of your running delegated subagents. The user can also stop it from the sidebar. Stopped subagents can later be continued with bot_worker_send.',
      WORKER_REF_PARAMETERS,
      async (args, exec) => {
        const runtime = getRuntime();
        if (!runtime) return errOut('Bots runtime unavailable.');
        const caller = resolveCallerBot(runtime, exec);
        if (!caller?.bot) return errOut('Caller bot context unavailable.');
        return executeWorkerStop(runtime, caller, args, { exec });
      },
    ),
  ];
}

/**
 * Build the worker-side report tool (`bot_worker_report`).
 * @param {() => any} getRuntime
 * @param {{ resolveCallerBot: any, makeTool: any }} deps
 */
export function buildWorkerReportTool(getRuntime, deps) {
  const { resolveCallerBot, makeTool } = deps;
  return [
    makeTool(
      'bot_worker_report',
      'Report your outcome to the delegating bot before finishing. status="completed" when done, "failed" when you could not finish, "blocked" when you need the user to decide something before you can continue. Always fill result; fill changes/verification/remaining when relevant; for blocked, fill decision with the exact question for the user.',
      {
        status: { type: 'string', description: '"completed" | "failed" | "blocked".', required: true },
        result: { type: 'string', description: 'What happened, in one or two sentences.', required: true },
        changes: { type: 'string', description: 'What you changed (files, branches, commands run).' },
        verification: { type: 'string', description: 'How you verified it (commands and outcomes).' },
        remaining: { type: 'string', description: 'What is left or known limitations.' },
        decision: { type: 'string', description: 'For blocked: the exact question the user must answer.' },
      },
      async (args, exec) => {
        const runtime = getRuntime();
        if (!runtime) return errOut('Bots runtime unavailable.');
        const caller = resolveCallerBot(runtime, exec);
        if (!caller) return errOut('Caller context unavailable.');
        return executeWorkerReport(runtime, caller, args);
      },
    ),
  ];
}
