/**
 * `bot_delegate` MCP tool implementation for the WhaleIsle MCP server.
 *
 * Allows ACP Team leads to list or invoke registered Whale Bots (via
 * `getActiveBotsRuntime()` / `Symbol.for('whaleisle.dsh-whale.bots-runtime')`)
 * and native DSH subagents (via the host `subagents` service), enforcing:
 * - Fail-closed desktop confirmation (`confirmModelAction`)
 * - Delegation depth limit (`depth <= 6`)
 * - Cycle / loop detection across cross-runtime chains
 * - Completion delivery without polling
 */
import crypto from 'node:crypto';
import { DELEGATION_PROVIDER, formatConfirmPromptSection } from './delegation.js';
import { confirmModelAction, DECLINED_TEXT } from './desktop-confirm.js';

export const BOTS_RUNTIME_BRIDGE_SYMBOL = Symbol.for('whaleisle.dsh-whale.bots-runtime');
export const MAX_BOT_DELEGATE_DEPTH = 6;

const RUNNING_TASK_NEXT = 'Completion wakes this conversation and delivers the result, so end your turn. Do not wait on it or poll it.';

export const BOT_DELEGATE_TOOL = {
  name: 'bot_delegate',
  description:
    'List registered Whale Bots or delegate a task to a persistent Whale Bot or native DSH model teammate. ' +
    'Use action "list" to inspect available Whale Bots and native subagent support. ' +
    'Use action "delegate" (default) with a prompt and either bot_id (for a Whale Bot) or target_kind "native" (for a native DSH teammate). ' +
    'Every delegation requires desktop confirmation and enforces depth <= 6 and cycle guards.',
  inputSchema: {
    type: 'object',
    properties: {
      action: { type: 'string', enum: ['list', 'delegate'], description: 'Use "list" to inspect available Whale Bots, or "delegate" (default) to run a task.' },
      target_kind: { type: 'string', enum: ['whale_bot', 'native'], description: 'Target runtime: "whale_bot" (when bot_id is provided) or "native" (host DSH subagent).' },
      bot_id: { type: 'string', description: 'Target Whale Bot id or name when delegating to a Whale Bot.' },
      prompt: { type: 'string', description: 'Task prompt and context for the delegated teammate.' },
      description: { type: 'string', description: 'Short task label.' },
      name: { type: 'string', description: 'Optional teammate name (1-32 lower-case letters, digits or hyphens, starting with a letter, not "lead").' },
      provider: { type: 'string', description: 'Optional native model provider id or subagent provider id.' },
      model: { type: 'string', description: 'Optional model id for native DSH teammate.' },
      mode: { type: 'string', enum: ['async', 'wait'], description: 'Execution mode: "async" wakes this conversation on completion; "wait" waits for the result directly.' },
      depth: { type: 'integer', description: 'Optional current delegation depth (must remain <= 6).' },
      chain: { type: 'array', items: { type: 'string' }, description: 'Optional ancestor chain identifiers for cycle detection.' },
      root_key: { type: 'string', description: 'Optional correlation root key for cross-runtime delegation tracking.' },
    },
    additionalProperties: false,
  },
};

function textResult(text, extra = {}) {
  return { content: [{ type: 'text', text }], ...extra };
}

function errorResult(text) {
  return textResult(text, { isError: true });
}

export function resolveBotsRuntime(getBotsRuntime) {
  if (typeof getBotsRuntime === 'function') {
    const resolved = getBotsRuntime();
    if (resolved) return resolved;
  }
  const globalSource = globalThis[BOTS_RUNTIME_BRIDGE_SYMBOL];
  if (typeof globalSource === 'function') return globalSource();
  return globalSource || null;
}

function listRegisteredBots(botsRuntime) {
  if (!botsRuntime) return [];
  const raw = typeof botsRuntime.botsStore?.listBots === 'function'
    ? botsRuntime.botsStore.listBots()
    : (typeof botsRuntime.botsService?.roster === 'function' ? botsRuntime.botsService.roster() : []);
  if (!Array.isArray(raw)) return [];
  return raw.map((bot) => ({
    id: String(bot.id),
    name: String(bot.name || bot.id),
    description: String(bot.description || bot.purpose || ''),
    paused: Boolean(bot.paused),
    permissionMode: bot.permissionMode ?? null,
    defaultWorkerAgent: bot.defaultWorkerAgent ?? null,
  }));
}

function computeParentDepthAndAncestors(parent, agentsService) {
  const ancestors = new Set();
  let depth = 0;
  let cursor = parent;
  const seen = new Set();
  while (cursor?.id && !seen.has(cursor.id)) {
    seen.add(cursor.id);
    ancestors.add(String(cursor.id));
    const parentId = cursor.session?.header?.parentSession;
    if (!parentId) break;
    depth += 1;
    cursor = agentsService?.get?.(parentId) ?? null;
  }
  return { parentDepth: depth, ancestors };
}

function resolveNativeSubagentProvider(subagents, requestedProvider) {
  if (requestedProvider && typeof subagents?.getProvider === 'function' && subagents.getProvider(requestedProvider)) {
    return requestedProvider;
  }
  if (typeof subagents?.getProvider === 'function') {
    for (const candidate of ['in-process', 'spawn-in-process', 'native']) {
      if (subagents.getProvider(candidate)) return candidate;
    }
  }
  if (typeof subagents?.listProviders === 'function') {
    const list = subagents.listProviders();
    if (Array.isArray(list)) {
      const native = list.find((p) => {
        const name = typeof p === 'string' ? p : p?.name;
        return name && name !== DELEGATION_PROVIDER;
      });
      if (native) return typeof native === 'string' ? native : native.name;
    }
  }
  return 'in-process';
}

function extractTextFromOutput(output) {
  if (typeof output === 'string') return output;
  if (!Array.isArray(output)) return '';
  return output
    .map((part) => (part && typeof part.text === 'string' ? part.text : ''))
    .filter(Boolean)
    .join('\n')
    .trim();
}

export function createBotDelegateHandler({
  safeGetService,
  checkOwnershipAndTurn,
  getBotsRuntime,
  confirmAction = confirmModelAction,
}) {
  /** Track active cross-runtime chains by session id to block indirect loops. */
  const activeChains = new Map();

  async function handleList(subagents) {
    const botsRuntime = resolveBotsRuntime(getBotsRuntime);
    const bots = listRegisteredBots(botsRuntime);
    const nativeSubagentAvailable = Boolean(subagents && typeof subagents.startActivation === 'function');
    const payload = {
      bots,
      whaleBotsAvailable: Boolean(botsRuntime),
      nativeSubagentAvailable,
    };
    return textResult(JSON.stringify(payload), { structuredContent: payload });
  }

  function validateDepthAndCycle({ args, parent, agentsService, targetKey }) {
    if (args.depth !== undefined && (!Number.isInteger(args.depth) || args.depth < 0)) {
      return { ok: false, error: 'depth must be a non-negative integer.' };
    }
    const { parentDepth, ancestors } = computeParentDepthAndAncestors(parent, agentsService);
    const activeParent = activeChains.get(parent.id);
    const inheritedDepth = activeParent?.depth ?? 0;
    const explicitDepth = Number.isInteger(args.depth) ? args.depth : 0;
    const nextDepth = Math.max(parentDepth, inheritedDepth, explicitDepth) + 1;
    if (nextDepth > MAX_BOT_DELEGATE_DEPTH) {
      return {
        ok: false,
        error: `Delegation depth ${nextDepth} exceeds maximum allowed depth (${MAX_BOT_DELEGATE_DEPTH}) [depth_exceeded].`,
      };
    }

    const chainSet = new Set([
      ...ancestors,
      ...(activeParent?.chain ?? []),
      ...(Array.isArray(args.chain) ? args.chain.map((entry) => String(entry).trim()).filter(Boolean) : []),
    ]);
    if (chainSet.has(targetKey)) {
      return {
        ok: false,
        error: `Delegation cycle detected for target "${targetKey}" [loop_detected].`,
      };
    }
    chainSet.add(targetKey);
    return { ok: true, nextDepth, nextChain: [...chainSet] };
  }

  function buildNativeConfirmRequest(args, nativeProvider, nextDepth, prompt) {
    const suffix = `${args.name ? ` (${args.name})` : ''}${args.model ? ` [${args.model}]` : ''}`;
    return {
      tool: 'bot_delegate',
      action: 'delegate',
      effect: 'code',
      summary: `派发原生 DSH 子代理队友${suffix}`,
      details: [
        `目标类型: native (${nativeProvider})`,
        ...(args.model ? [`模型: ${args.model}`] : []),
        `委托深度: ${nextDepth}/${MAX_BOT_DELEGATE_DEPTH}`,
        '',
        formatConfirmPromptSection(prompt),
      ].join('\n'),
    };
  }

  function buildNativeActivationInput(args, parent, session, subagents, nativeProvider, prompt) {
    const agentOptions = (args.provider || args.model)
      ? { ...(args.provider ? { provider: args.provider } : {}), ...(args.model ? { model: args.model } : {}) }
      : undefined;
    const hostMaxDepth = typeof subagents.resolveMaxDepth === 'function' ? subagents.resolveMaxDepth() : undefined;
    const maxDepth = hostMaxDepth === undefined
      ? MAX_BOT_DELEGATE_DEPTH
      : Math.min(hostMaxDepth, MAX_BOT_DELEGATE_DEPTH);
    return {
      provider: nativeProvider,
      parent,
      prompt: [{ type: 'text', text: prompt }],
      label: args.description || `Native teammate${args.name ? ` (${args.name})` : ''}`,
      ...(args.name ? { name: args.name } : {}),
      ...(agentOptions ? { agentOptions } : {}),
      maxDepth,
      signal: session.signal,
      delivery: 'parent',
    };
  }

  function formatNativeWaitResult(settled, childId, startedName, nextDepth) {
    const outputText = extractTextFromOutput(settled?.output) || String(settled?.reply || '');
    const status = settled?.stopReason === 'completed' || settled?.ok === true ? 'completed' : 'failed';
    const payload = {
      targetKind: 'native',
      subagentId: childId,
      ...(startedName ? { name: startedName } : {}),
      status,
      depth: nextDepth,
      output: outputText,
      ...(settled?.diagnostic ? { diagnostic: settled.diagnostic } : {}),
    };
    return textResult(outputText || JSON.stringify(payload), {
      structuredContent: payload,
      isError: status !== 'completed',
    });
  }

  function isValidTeammateName(name) {
    return name === undefined
      || (typeof name === 'string' && /^[a-z][a-z0-9-]{0,31}$/.test(name) && name !== 'lead');
  }

  async function confirmAndRecheck(request, session) {
    const confirmation = await confirmAction(request, { signal: session.signal });
    if (confirmation?.ok !== true) return DECLINED_TEXT;
    return checkOwnershipAndTurn('bot_delegate', session);
  }

  function trackActiveChild(childId, started, nextDepth, nextChain) {
    if (!childId) return;
    activeChains.set(childId, { depth: nextDepth, chain: nextChain });
    Promise.resolve(started?.result)
      .finally(() => { activeChains.delete(childId); })
      .catch(() => { /* Best-effort activeChains cleanup; caller observes started.result directly. */ });
  }

  async function delegateToNative({ args, parent, session, subagents, nextDepth, nextChain }) {
    if (!subagents || typeof subagents.startActivation !== 'function') {
      return errorResult('The host subagent service is not available for native teammate delegation.');
    }
    if (!isValidTeammateName(args.name)) {
      return errorResult('name must be 1-32 lower-case letters, digits or hyphens, start with a letter, and not be "lead".');
    }
    const prompt = String(args.prompt || '').trim();
    const nativeProvider = resolveNativeSubagentProvider(subagents, args.provider);
    const rejection = await confirmAndRecheck(buildNativeConfirmRequest(args, nativeProvider, nextDepth, prompt), session);
    if (rejection) return errorResult(rejection);

    const started = await subagents.startActivation(
      buildNativeActivationInput(args, parent, session, subagents, nativeProvider, prompt),
    );
    const childId = started?.childId || started?.id || started?.sessionId || null;
    trackActiveChild(childId, started, nextDepth, nextChain);

    if (args.mode === 'wait' && typeof started?.result?.then === 'function') {
      return formatNativeWaitResult(await started.result, childId, started?.name, nextDepth);
    }

    const payload = {
      targetKind: 'native',
      subagentId: childId,
      ...(started?.name ? { name: started.name } : {}),
      status: 'running',
      depth: nextDepth,
      next: RUNNING_TASK_NEXT,
    };
    return textResult(JSON.stringify(payload), { structuredContent: payload });
  }

  function findWhaleBot(botsRuntime, rawTarget) {
    const bots = typeof botsRuntime?.botsStore?.listBots === 'function' ? botsRuntime.botsStore.listBots() : [];
    return bots.find((b) => b.id === rawTarget)
      ?? bots.find((b) => String(b.name || '').toLowerCase() === rawTarget.toLowerCase())
      ?? null;
  }

  async function resolveWhaleBotSessionId(botsRuntime, targetBot, args, parent, session) {
    let sessionId = targetBot.chatSessionId || '';
    if (typeof botsRuntime.sessionRuntime?.startSideChat === 'function') {
      const started = await botsRuntime.sessionRuntime.startSideChat(targetBot.id, {
        title: args.description || `ACP Delegate · ${session.agentName || 'Team Lead'}`,
        kind: 'side',
        origin: 'acp-delegate',
        parentSessionId: parent.id,
      });
      if (started?.ok !== false && started?.sessionId) sessionId = started.sessionId;
    }
    return sessionId;
  }

  async function executeWhaleBotTurn({ botsRuntime, targetBot, sessionId, prompt, parent, nextDepth, nextChain, rootKey }) {
    activeChains.set(sessionId, { depth: nextDepth, chain: nextChain });
    try {
      const turn = await botsRuntime.sessionRuntime.runSingleTurn(sessionId, prompt, {
        botId: targetBot.id,
        sourceKind: 'dsh-acp:bot-delegate',
        source: {
          kind: 'dsh-acp:bot-delegate',
          fromSessionId: parent.id,
          depth: nextDepth,
          chain: nextChain,
          rootKey,
        },
      });
      const ok = turn?.ok !== false;
      const reply = String(turn?.reply ?? '').trim();
      const error = ok ? undefined : String(turn?.error || 'whale_bot_turn_failed');
      return { ok, reply, error };
    } finally {
      activeChains.delete(sessionId);
    }
  }

  function dispatchAsyncWhaleBotTurn({ runTurn, parent, targetBot, sessionId, nextDepth }) {
    runTurn().then((outcome) => {
      const noticeText = outcome.ok
        ? `Whale Bot "${targetBot.name}" completed delegated task:\n\n${outcome.reply || '(no output)'}`
        : `Whale Bot "${targetBot.name}" failed delegated task: ${outcome.error || 'unknown error'}`;
      parent.followup({
        id: `acp-bot-delegate-${crypto.randomUUID()}`,
        role: 'user',
        content: [{ type: 'text', text: noticeText }],
        source: {
          kind: 'acp-bot-delegate',
          form: 'notice',
          botId: targetBot.id,
          botName: targetBot.name,
          sessionId,
          ok: outcome.ok,
        },
      });
    }).catch(() => { /* Best-effort completion wake; parent may have closed before completion. */ });

    const payload = {
      targetKind: 'whale_bot',
      botId: targetBot.id,
      botName: targetBot.name,
      sessionId,
      status: 'running',
      depth: nextDepth,
      next: RUNNING_TASK_NEXT,
    };
    return textResult(JSON.stringify(payload), { structuredContent: payload });
  }

  async function delegateToWhaleBot({ args, parent, session, botsRuntime, nextDepth, nextChain }) {
    const rawTarget = String(args.bot_id || '').trim();
    const targetBot = findWhaleBot(botsRuntime, rawTarget);
    if (!targetBot) {
      return errorResult(`Whale Bot "${rawTarget}" not found. Call bot_delegate with action "list" to inspect registered bots.`);
    }
    if (targetBot.paused) {
      return errorResult(`Whale Bot "${targetBot.name}" is currently paused and cannot accept delegated tasks.`);
    }
    const prompt = String(args.prompt || '').trim();
    const rootKey = String(args.root_key || `acp-bot-${crypto.randomUUID().slice(0, 12)}`);
    const rejection = await confirmAndRecheck({
      tool: 'bot_delegate',
      action: 'delegate',
      effect: 'code',
      summary: `向 Whale Bot "${targetBot.name}" 派发跨运行时子任务`,
      details: [
        `目标 Bot: ${targetBot.name} (${targetBot.id})`,
        `委托深度: ${nextDepth}/${MAX_BOT_DELEGATE_DEPTH}`,
        '',
        formatConfirmPromptSection(prompt),
      ].join('\n'),
    }, session);
    if (rejection) return errorResult(rejection);

    const sessionId = await resolveWhaleBotSessionId(botsRuntime, targetBot, args, parent, session);
    if (!sessionId || typeof botsRuntime.sessionRuntime?.runSingleTurn !== 'function') {
      return errorResult(`Whale Bot "${targetBot.name}" session runtime is unavailable.`);
    }

    const runTurn = () => executeWhaleBotTurn({
      botsRuntime, targetBot, sessionId, prompt, parent, nextDepth, nextChain, rootKey,
    });
    if (args.mode === 'async' && typeof parent.followup === 'function') {
      return dispatchAsyncWhaleBotTurn({ runTurn, parent, targetBot, sessionId, nextDepth });
    }

    const outcome = await runTurn();
    const payload = {
      targetKind: 'whale_bot',
      botId: targetBot.id,
      botName: targetBot.name,
      sessionId,
      status: outcome.ok ? 'completed' : 'failed',
      depth: nextDepth,
      reply: outcome.reply,
      ...(outcome.error ? { error: outcome.error } : {}),
    };
    return textResult(outcome.reply || outcome.error || JSON.stringify(payload), {
      structuredContent: payload,
      isError: !outcome.ok,
    });
  }

  function dispatchWhaleBotDelegate({ args, parent, session, agentsService }) {
    const botsRuntime = resolveBotsRuntime(getBotsRuntime);
    if (!botsRuntime) return errorResult('Whale Bots runtime is not active on this host.');
    const rawTarget = String(args?.bot_id || '').trim();
    if (!rawTarget) return errorResult('bot_id is required when target_kind is "whale_bot".');
    const matched = findWhaleBot(botsRuntime, rawTarget);
    const guard = validateDepthAndCycle({ args, parent, agentsService, targetKey: `bot:${matched?.id || rawTarget}` });
    if (!guard.ok) return errorResult(guard.error);
    return delegateToWhaleBot({
      args, parent, session, botsRuntime, nextDepth: guard.nextDepth, nextChain: guard.nextChain,
    });
  }

  function dispatchNativeDelegate({ args, parent, session, subagents, agentsService }) {
    const targetKey = `native:${String(args?.name || args?.model || 'default')}`;
    const guard = validateDepthAndCycle({ args, parent, agentsService, targetKey });
    if (!guard.ok) return errorResult(guard.error);
    return delegateToNative({
      args, parent, session, subagents, nextDepth: guard.nextDepth, nextChain: guard.nextChain,
    });
  }

  function resolveDelegateContext(args, session) {
    const preRejection = checkOwnershipAndTurn('bot_delegate', session);
    if (preRejection) return { ok: false, result: errorResult(preRejection) };
    const agentsService = safeGetService('agents');
    const parent = agentsService?.get?.(session.dshSession?.id);
    if (!parent || !session.signal) {
      return { ok: false, result: errorResult('bot_delegate requires an active parent conversation.') };
    }
    if (!String(args?.prompt || '').trim()) {
      return { ok: false, result: errorResult('bot_delegate requires a non-empty prompt when action is "delegate".') };
    }
    return { ok: true, agentsService, parent };
  }

  return async function handleBotDelegate(args, session) {
    const action = String(args?.action || (args?.prompt ? 'delegate' : 'list')).trim().toLowerCase();
    const subagents = safeGetService('subagents');
    if (action === 'list') return handleList(subagents);
    if (action !== 'delegate') {
      return errorResult(`Unknown bot_delegate action "${action}". Expected "list" or "delegate".`);
    }

    const context = resolveDelegateContext(args, session);
    if (!context.ok) return context.result;
    const { agentsService, parent } = context;

    const inferredKind = args?.target_kind || (args?.bot_id ? 'whale_bot' : 'native');
    if (inferredKind === 'native') {
      return dispatchNativeDelegate({ args, parent, session, subagents, agentsService });
    }
    if (inferredKind !== 'whale_bot') {
      return errorResult(`Invalid target_kind "${inferredKind}". Expected "whale_bot" or "native".`);
    }
    return dispatchWhaleBotDelegate({ args, parent, session, agentsService });
  };
}
