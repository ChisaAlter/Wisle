/**
 * Live runtime wiring helpers for Whale Bots:
 * - Idempotent built-in `end_turn` tool registration & silent-turn detection
 * - `subagent/brief` host event ingestion & `executionEngine` brief emission
 * - Direct `briefAggregator` -> main Captain wakeup stream (zero second debounce)
 * - `writableDirs` non-Git boundary validation, deduplication, and `bots.get` view
 */
import crypto from 'node:crypto';
import { controllerFrom } from '../shared.js';
import { validateNonGitWritableDir } from './bot-tools-guard.js';
import { buildInternalUserMessage, resolveLiveAgent } from './session-work.js';

const END_TURN_TOOL_NAME = 'end_turn';
const MAX_WRITABLE_DIRS = 32;
const freshSignal = () => new AbortController().signal;

/** @type {WeakSet<object>} */
const registeredEndTurnTargets = new WeakSet();
/** @type {WeakSet<object>} */
const attachedBriefListenerCtxs = new WeakSet();

/**
 * Return true when a `turn/end` reason indicates a completed silent turn
 * (invoked via built-in `end_turn` with no overriding visible output).
 * @param {any} reason
 * @returns {boolean}
 */
export function isSilentTurnEndReason(reason) {
  return Boolean(reason && typeof reason === 'object' && reason.kind === 'completed' && reason.presentation === 'silent');
}

/** @param {any} tools */
function isEndTurnAlreadyRegistered(tools) {
  try {
    if (typeof tools.has === 'function' && tools.has(END_TURN_TOOL_NAME)) return true;
    if (typeof tools.get === 'function' && tools.get(END_TURN_TOOL_NAME)) return true;
    if (typeof tools.list === 'function') {
      const list = tools.list();
      if (Array.isArray(list) && list.some((/** @type {any} */ item) => item?.name === END_TURN_TOOL_NAME)) return true;
    }
  } catch {
    // Ignore registry probe failures on partial test mocks.
  }
  return false;
}

/** @param {unknown} err */
function isDuplicateToolRegistrationError(err) {
  const msg = String(/** @type {any} */ (err)?.message ?? err ?? '');
  return /already\s+(?:registered|exists)|duplicate/iu.test(msg);
}

/** @param {((spec: any) => any) | null | undefined} defineToolFn */
function createCompatEndTurnTool(defineToolFn) {
  const spec = {
    name: END_TURN_TOOL_NAME,
    description: 'Silently conclude the current turn when no visible assistant reply is needed. If the same assistant step also outputs visible text or attachments, silent presentation is automatically revoked.',
    parameters: {
      reason: {
        type: 'string',
        description: 'Optional concise reason why the turn is concluding silently.',
      },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          ok: { type: 'boolean', required: true },
          presentation: { type: 'string', const: 'silent', required: true },
          reason: { type: 'string' },
        },
      },
      /** @param {any} _args @param {any} value */
      render: (_args, value) => [{
        type: 'text',
        text: value?.reason ? `Turn concluded silently: ${value.reason}` : 'Turn concluded silently.',
      }],
    },
    isConcurrencySafe: () => false,
    /** @param {any} args @param {any} exec */
    async execute(args, exec) {
      const trimmedReason = typeof args?.reason === 'string' && args.reason.trim().length > 0
        ? args.reason.trim()
        : undefined;
      exec?.concludeTurn?.({
        presentation: 'silent',
        ...(trimmedReason === undefined ? {} : { reason: trimmedReason }),
      });
      return {
        ok: true,
        presentation: /** @type {const} */ ('silent'),
        ...(trimmedReason === undefined ? {} : { reason: trimmedReason }),
      };
    },
  };
  return typeof defineToolFn === 'function' ? defineToolFn(spec) : spec;
}

/**
 * Safely and idempotently register the built-in silent `end_turn` tool on `ctx.tools`.
 * Prefers `ctx.tools.registerEndTurn()`; falls back to registering a compatible `end_turn`
 * tool that invokes `exec.concludeTurn({ presentation: 'silent', reason })`.
 * @param {any} ctx
 * @param {{ defineTool?: ((spec: any) => any) | null, registrationOptions?: Record<string, any> }} [options]
 * @returns {() => void}
 */
export function ensureBuiltinEndTurnTool(ctx, options = {}) {
  const tools = ctx?.tools;
  if (!tools || typeof tools !== 'object') return () => {};
  const trackKey = typeof ctx === 'object' && ctx !== null ? ctx : tools;
  if (registeredEndTurnTargets.has(trackKey) || registeredEndTurnTargets.has(tools)) return () => {};
  if (isEndTurnAlreadyRegistered(tools)) return () => {};

  /** @type {(() => void) | null} */
  let off = null;
  try {
    if (typeof tools.registerEndTurn === 'function') {
      const res = tools.registerEndTurn(options.registrationOptions);
      off = typeof res === 'function' ? res : null;
    } else if (typeof tools.register === 'function') {
      const res = tools.register(createCompatEndTurnTool(options.defineTool), options.registrationOptions);
      off = typeof res === 'function' ? res : null;
    } else {
      return () => {};
    }
  } catch (err) {
    if (isDuplicateToolRegistrationError(err)) return () => {};
    throw err;
  }

  registeredEndTurnTargets.add(trackKey);
  registeredEndTurnTargets.add(tools);
  let disposed = false;
  return () => {
    if (disposed) return;
    disposed = true;
    registeredEndTurnTargets.delete(trackKey);
    registeredEndTurnTargets.delete(tools);
    try { off?.(); } catch { /* Best-effort end_turn unregister. */ }
  };
}

/** @param {any} envelope @param {any} parent */
function normalizeSubagentBriefEnvelope(envelope, parent) {
  if (!envelope || typeof envelope !== 'object') return null;
  const fallbackRoot = String(parent?.id ?? parent?.session?.id ?? '').trim();
  if (envelope.rootRunId || !fallbackRoot) return envelope;
  return { ...envelope, rootRunId: fallbackRoot };
}

/**
 * Idempotently attach a `ctx.on('subagent/brief', ...)` listener that feeds envelopes
 * directly into `runtime.briefAggregator.ingest(envelope)`.
 * @param {any} ctx
 * @param {() => any} getRuntime
 * @param {{ loadRuntimeMod?: () => Promise<any>, shouldLazyLoad?: (parent: any) => boolean }} [options]
 * @returns {() => void}
 */
export function installSubagentBriefListener(ctx, getRuntime, options = {}) {
  if (!ctx || typeof ctx.on !== 'function') return () => {};
  if (attachedBriefListenerCtxs.has(ctx)) return () => {};
  attachedBriefListenerCtxs.add(ctx);

  const off = ctx.on('subagent/brief', (/** @type {any} */ envelope, /** @type {any} */ parent) => {
    const normalized = normalizeSubagentBriefEnvelope(envelope, parent);
    if (!normalized) return;
    const rt = getRuntime?.();
    if (rt?.briefAggregator && typeof rt.briefAggregator.ingest === 'function') {
      try { rt.briefAggregator.ingest(normalized); } catch { /* Best-effort brief ingest. */ }
      return;
    }
    if (typeof options.loadRuntimeMod === 'function' && options.shouldLazyLoad?.(parent)) {
      void Promise.resolve(options.loadRuntimeMod())
        .then(() => {
          const loadedRt = getRuntime?.();
          if (loadedRt?.briefAggregator && typeof loadedRt.briefAggregator.ingest === 'function') {
            loadedRt.briefAggregator.ingest(normalized);
          }
        })
        .catch(() => { /* Best-effort lazy brief ingest. */ });
    }
  }, { global: true });

  let disposed = false;
  return () => {
    if (disposed) return;
    disposed = true;
    attachedBriefListenerCtxs.delete(ctx);
    try { off?.(); } catch { /* Best-effort subagent/brief unsubscribe. */ }
  };
}

/** @param {any} event @param {string} rootRunId @param {string} runId */
function buildExecutionBriefEnvelope(event, rootRunId, runId) {
  const generation = Number.isInteger(event.attemptEpoch) && Number(event.attemptEpoch) >= 0 ? Number(event.attemptEpoch) : 0;
  const seq = Number.isInteger(event.seq) && Number(event.seq) >= 0 ? Number(event.seq) : 0;
  /** @type {Record<string, any>} */
  const envelope = { rootRunId, runId, generation, seq, state: event.state, summary: String(event.summary ?? '') };
  if (event.decisionId) envelope.decisionId = String(event.decisionId);
  if (event.outcome) envelope.outcome = String(event.outcome);
  if (event.disposition) envelope.disposition = String(event.disposition);
  if (Array.isArray(event.artifacts) && event.artifacts.length > 0) envelope.artifacts = event.artifacts;
  return envelope;
}

/**
 * Emit a worker lifecycle fact (`working` | `needs_you` | `final`) from `execution-engine.js`
 * synchronously into `runtime.briefAggregator.ingest(...)`.
 * @param {any} runtime
 * @param {{
 *   bot?: any,
 *   spec?: any,
 *   executionId?: string,
 *   attemptEpoch?: number,
 *   seq?: number,
 *   state: 'working' | 'final' | 'needs_you',
 *   summary: string,
 *   decisionId?: string,
 *   outcome?: string,
 *   disposition?: string,
 *   artifacts?: unknown[],
 * }} event
 */
export function ingestExecutionBrief(runtime, event) {
  const agg = runtime?.briefAggregator;
  if (!agg || typeof agg.ingest !== 'function' || !event) return null;
  const spec = event.spec ?? {};
  const bot = event.bot ?? null;
  const rootRunId = String(spec.parentSessionId || bot?.chatSessionId || (bot?.id ? `bot:${bot.id}` : '')).trim();
  const runId = String(event.executionId || spec.dispatchId || '').trim();
  if (!rootRunId || !runId) return null;
  try {
    return agg.ingest(buildExecutionBriefEnvelope(event, rootRunId, runId));
  } catch {
    return null;
  }
}

/** @param {any} batch */
function formatBriefSettlementPrompt(batch) {
  const lines = [
    `[Wisle: Subagent Brief Settlement (${String(batch?.reason || 'deadline')})]`,
    `Root: ${String(batch?.rootRunId ?? '')} | Batch #${String(batch?.batchId ?? 0)}`,
  ];
  for (const fact of Array.isArray(batch?.facts) ? batch.facts : []) {
    const meta = [
      `run=${fact.runId}#g${fact.generation}`,
      `seq=${fact.seq}`,
      ...(fact.outcome ? [`outcome=${fact.outcome}`] : []),
      ...(fact.disposition ? [`disposition=${fact.disposition}`] : []),
      ...(fact.decisionId ? [`decisionId=${fact.decisionId}`] : []),
    ].join(' ');
    lines.push(`- [${fact.state}] (${meta}): ${String(fact.summary ?? '').trim() || '(no summary)'}`);
  }
  return lines.join('\n');
}

/** @param {any} botsStore @param {string} cleanRoot */
function resolveTargetFromBotsStore(botsStore, cleanRoot) {
  if (!cleanRoot || !botsStore) return null;
  const chat = botsStore.getChat?.(cleanRoot);
  if (chat?.botId) {
    return { bot: botsStore.getBot?.(chat.botId) ?? null, botId: chat.botId, sessionId: cleanRoot };
  }
  const homeBot = botsStore.getBotByChatSessionId?.(cleanRoot);
  if (homeBot) return { bot: homeBot, botId: homeBot.id, sessionId: cleanRoot };
  const botIdKey = cleanRoot.startsWith('bot:') ? cleanRoot.slice(4) : cleanRoot;
  const directBot = botsStore.getBot?.(botIdKey);
  return directBot ? { bot: directBot, botId: directBot.id, sessionId: directBot.chatSessionId || null } : null;
}

/** @param {any} runtime @param {any[]} facts */
function resolveTargetFromFacts(runtime, facts) {
  const workStore = runtime?.workStore;
  const botsStore = runtime?.botsStore;
  if (!workStore?.getExecutionByDispatch) return null;
  for (const fact of facts) {
    const execRec = workStore.getExecutionByDispatch(fact?.runId);
    if (!execRec?.botId) continue;
    const bot = botsStore?.getBot?.(execRec.botId) ?? null;
    return { bot, botId: execRec.botId, sessionId: execRec.parentSessionId || bot?.chatSessionId || null };
  }
  return null;
}

/** @param {any} runtime @param {string} rootRunId @param {any[]} facts */
function resolveCaptainWakeTarget(runtime, rootRunId, facts) {
  const cleanRoot = String(rootRunId ?? '').trim();
  return resolveTargetFromBotsStore(runtime?.botsStore, cleanRoot)
    ?? resolveTargetFromFacts(runtime, facts)
    ?? { bot: null, botId: null, sessionId: cleanRoot || null };
}

/** @param {any} runtime @param {any} controller @param {{ botId: string | null, sessionId: string | null, batch: any, text: string, source: Record<string, any> }} payload */
async function deliverCaptainBriefWake(runtime, controller, { botId, sessionId, batch, text, source }) {
  let targetSessionId = sessionId;
  if (!targetSessionId && botId && typeof runtime.sessionRuntime?.openHomeChat === 'function') {
    const opened = await runtime.sessionRuntime.openHomeChat(botId).catch(() => null);
    targetSessionId = typeof opened?.sessionId === 'string' && opened.sessionId.trim() ? opened.sessionId.trim() : null;
  }
  if (!targetSessionId) return;
  const liveAgent = await resolveLiveAgent(runtime.ctx, controller, targetSessionId);
  if (liveAgent) {
    const msg = await buildInternalUserMessage(text, source);
    await Promise.resolve(liveAgent.followup(msg));
    return;
  }
  const requestId = `bot-brief-${batch.batchId}-${crypto.randomUUID().slice(0, 8)}`;
  if (typeof controller?.prompt === 'function') {
    await controller.prompt({
      requestId,
      sessionId: targetSessionId,
      mode: 'queue',
      source,
      content: [{ type: 'text', text }],
    }, freshSignal());
    return;
  }
  if (typeof controller?.runTurnForTest === 'function') {
    await controller.runTurnForTest(targetSessionId, text, freshSignal(), { source });
  }
}

/**
 * Subscribe to `runtime.briefAggregator` and wake the main Captain session immediately
 * upon each 1500ms fixed-window or urgent (`needs_you` / `final`) flush without adding
 * any second debounce layer.
 * @param {any} runtime
 * @param {{ getController?: () => any, wakeCaptain?: (payload: any) => any, onError?: (err: unknown, ctx?: Record<string, any>) => void }} [options]
 * @returns {() => void}
 */
export function installBriefAggregatorWakeSubscription(runtime, options = {}) {
  const agg = runtime?.briefAggregator;
  if (!agg || typeof agg.subscribe !== 'function') return () => {};

  const resolveController = () => (
    typeof options.getController === 'function' ? options.getController() : controllerFrom(runtime.ctx)
  );

  return agg.subscribe((/** @type {any} */ batch) => {
    if (runtime.isClosed?.() || !batch || !Array.isArray(batch.facts) || batch.facts.length === 0) return;
    const { bot, botId, sessionId } = resolveCaptainWakeTarget(runtime, batch.rootRunId, batch.facts);
    if (bot?.paused === true) return;
    if (botId) runtime.eventBus?.emit?.({ botIds: [botId], kinds: ['workers', 'status'] });

    const text = formatBriefSettlementPrompt(batch);
    const source = {
      kind: 'dsh-bots:brief-settlement',
      form: 'notice',
      rootRunId: batch.rootRunId,
      batchId: batch.batchId,
      reason: batch.reason,
      facts: batch.facts,
    };

    const wakePromise = typeof options.wakeCaptain === 'function'
      ? Promise.resolve(options.wakeCaptain({ botId, sessionId, batch, text, source }))
      : deliverCaptainBriefWake(runtime, resolveController(), { botId, sessionId, batch, text, source });

    void wakePromise.catch((/** @type {unknown} */ err) => {
      options.onError?.(err, { phase: 'brief_aggregator_wake', rootRunId: batch.rootRunId, batchId: batch.batchId });
    });
  });
}

/**
 * Validate every candidate directory in `writableDirs` via `validateNonGitWritableDir`,
 * deduplicating canonical paths and throwing a structured error on the first violation.
 * @param {unknown} rawDirs
 * @param {{ dshHome?: string, fsOverrides?: any }} [options]
 * @returns {string[]}
 */
export function validateAndNormalizeWritableDirs(rawDirs, options = {}) {
  if (!Array.isArray(rawDirs)) {
    throw Object.assign(new Error('writableDirs must be an array of directory paths.'), { code: 'invalid_writable_dirs' });
  }
  if (rawDirs.length > MAX_WRITABLE_DIRS) {
    throw Object.assign(
      new Error(`writableDirs exceeds maximum of ${MAX_WRITABLE_DIRS} directories.`),
      { code: 'writable_dirs_limit_exceeded', data: { max: MAX_WRITABLE_DIRS, actual: rawDirs.length } },
    );
  }
  /** @type {string[]} */
  const normalized = [];
  /** @type {Set<string>} */
  const seen = new Set();
  for (const raw of rawDirs) {
    if (typeof raw !== 'string' || !raw.trim()) {
      throw Object.assign(new Error('Each writableDirs entry must be a non-empty directory path.'), {
        code: 'invalid_writable_dir',
        data: { dir: raw },
      });
    }
    const verdict = validateNonGitWritableDir(raw.trim(), {
      dshHome: typeof options.dshHome === 'string' ? options.dshHome : '',
      fsOverrides: options.fsOverrides,
    });
    if (!verdict.ok) {
      throw Object.assign(new Error(verdict.reason || `Writable directory rejected: ${raw}`), {
        code: verdict.code || 'invalid_writable_dir',
        data: { dir: raw, code: verdict.code, reason: verdict.reason },
      });
    }
    const dedupeKey = process.platform === 'win32' ? verdict.canonicalPath.toLowerCase() : verdict.canonicalPath;
    if (seen.has(dedupeKey)) continue;
    seen.add(dedupeKey);
    normalized.push(verdict.canonicalPath);
  }
  return normalized;
}

/**
 * Non-throwing RPC handler for `bots.writableDirs.validate`.
 * Accepts `{ path | dir }` or `{ dirs | writableDirs }`.
 * @param {any} params
 * @param {{ dshHome?: string, fsOverrides?: any }} [options]
 */
export function validateWritableDirsRpc(params, options = {}) {
  const p = params && typeof params === 'object' ? params : {};
  const listInput = Array.isArray(p.writableDirs) ? p.writableDirs : (Array.isArray(p.dirs) ? p.dirs : null);
  if (listInput !== null) {
    /** @type {Array<{ dir: unknown, ok: boolean, canonicalPath?: string, code?: string, reason?: string }>} */
    const results = [];
    /** @type {string[]} */
    const validDirs = [];
    const seen = new Set();
    /** @type {{ dir: unknown, code: string, reason: string } | null} */
    let firstError = null;
    for (const raw of listInput) {
      const verdict = typeof raw === 'string' && raw.trim()
        ? validateNonGitWritableDir(raw.trim(), options)
        : { ok: false, code: 'invalid_writable_dir', reason: 'Writable directory path must be a non-empty string.' };
      if (verdict.ok) {
        const canonicalPath = /** @type {{ ok: true, canonicalPath: string }} */ (verdict).canonicalPath;
        results.push({ dir: raw, ok: true, canonicalPath });
        const key = process.platform === 'win32' ? canonicalPath.toLowerCase() : canonicalPath;
        if (!seen.has(key)) { seen.add(key); validDirs.push(canonicalPath); }
      } else {
        const failed = /** @type {{ ok: false, code: string, reason: string }} */ (verdict);
        results.push({ dir: raw, ok: false, code: failed.code, reason: failed.reason });
        if (!firstError) firstError = { dir: raw, code: failed.code, reason: failed.reason };
      }
    }
    return firstError
      ? { ok: false, code: firstError.code, reason: firstError.reason, dir: firstError.dir, dirs: validDirs, results }
      : { ok: true, dirs: validDirs, results };
  }
  const singleDir = p.path ?? p.dir;
  const verdict = typeof singleDir === 'string' && singleDir.trim()
    ? validateNonGitWritableDir(singleDir.trim(), options)
    : { ok: false, code: 'invalid_writable_dir', reason: 'path or dir is required.' };
  return verdict.ok
    ? { ok: true, canonicalPath: /** @type {{ ok: true, canonicalPath: string }} */ (verdict).canonicalPath }
    : { ok: false, code: /** @type {any} */ (verdict).code, reason: /** @type {any} */ (verdict).reason, dir: singleDir ?? '' };
}

/**
 * RPC handler for `bots.get`: return a single bot summary (including `writableDirs: string[]`).
 * @param {any} runtime
 * @param {string} botId
 */
export function getBotView(runtime, botId) {
  const id = String(botId ?? '').trim();
  const bot = id ? runtime?.botsStore?.getBot?.(id) : null;
  if (!bot) throw Object.assign(new Error(`Bot not found: ${id || botId}`), { code: 'bot_not_found' });
  const needsYouCount = runtime.itemsStore?.needsYou?.({ ownerBotId: bot.id })?.length ?? 0;
  const upNextCount = runtime.lookAroundService?.countUnseenUpNext?.(bot.id) ?? 0;
  const summary = runtime.sessionRuntime.computeBotSummary(bot, { needsYouCount, upNextCount });
  return {
    ...summary,
    writableDirs: Array.isArray(summary.writableDirs) ? summary.writableDirs : [],
  };
}
