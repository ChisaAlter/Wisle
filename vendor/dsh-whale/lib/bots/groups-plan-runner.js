/**
 * Bounded DAG step execution, 3-state lock/block handling, and crash/unlock
 * resumption (`resumeExecutingPlan` + `resumePlanningPhase`) for Coordinator
 * Plan-Gate runs (extracted from `groups-plan-gate.js`).
 */
import { buildQuotedRoomHistory } from '../../src/shared/index.js';
import { isStoppedAt } from './groups-store.js';
import { DEAD_TURN_STATUSES, memberSessionKey, parsePendingContext } from './groups-handoff.js';

const TERMINAL_STEP_STATUSES = new Set(['done', 'quiet', 'error', 'stopped']);
const ACTIVE_PLAN_GATE_STATUSES = new Set(['planning', 'awaiting_approval', 'executing']);
const UNAVAILABLE_BOT_REASONS = new Set(['bot_paused', 'bot_not_found', 'bot_removed']);

/** @param {any} plan @param {any} outcome */
function formatStepResultFromOutcome(plan, outcome) {
  return {
    botId: plan.bot?.id ?? plan.botId,
    status: outcome.status,
    reply: outcome.reply ?? '',
    error: outcome.error ?? null,
    stepId: plan.stepId,
    botName: plan.bot?.name ?? plan.botName ?? plan.botId,
  };
}

/** @param {any} msg @param {any} step */
function resolvePersistedStepOutcome(msg, step) {
  const turn = (msg?.turns ?? []).find((/** @type {any} */ t) => t.operationId === step.operationId);
  if (TERMINAL_STEP_STATUSES.has(step.status)) {
    return { terminal: true, status: step.status, reply: step.reply ?? turn?.reply ?? null, error: step.error ?? turn?.error ?? null };
  }
  if (turn && TERMINAL_STEP_STATUSES.has(turn.status)) {
    return { terminal: true, status: turn.status, reply: turn.reply ?? null, error: turn.error ?? null };
  }
  return { terminal: false, status: step.status ?? 'pending', reply: null, error: null };
}

/**
 * Classify remaining non-runnable DAG steps when `active.size === 0` and lock is open.
 * @param {Array<any>} remainingSteps
 * @param {Set<string>} blockedIds
 * @param {Set<string>} allStepIds
 */
function classifyBlockedRemaining(remainingSteps, blockedIds, allStepIds) {
  /** @type {Map<string, string>} */
  const reasonByStepId = new Map();
  const unresolvedIds = new Set(blockedIds);
  let progressed = true;
  while (progressed) {
    progressed = false;
    for (const step of remainingSteps) {
      if (reasonByStepId.has(step.stepId)) continue;
      const deps = Array.isArray(step.dependsOn) ? step.dependsOn : [];
      if (deps.some((/** @type {string} */ d) => !allStepIds.has(d))) {
        reasonByStepId.set(step.stepId, 'missing_dependency');
        unresolvedIds.add(step.stepId);
        progressed = true;
      } else if (deps.some((/** @type {string} */ d) => unresolvedIds.has(d))) {
        reasonByStepId.set(step.stepId, 'dependency_blocked');
        unresolvedIds.add(step.stepId);
        progressed = true;
      }
    }
  }
  return remainingSteps.map((step) => ({
    stepId: step.stepId,
    botId: step.botId ?? step.bot?.id ?? null,
    operationId: step.operationId,
    reason: reasonByStepId.get(step.stepId) ?? 'dependency_cycle',
  }));
}

/** @param {boolean} stoppedByLock @param {any[]} remainingSteps @param {Set<string>} completedIds @param {any[]} blockedDetails @param {Set<string>} blockedIds @param {Set<string>} allStepIds */
function buildDagOutcome(stoppedByLock, remainingSteps, completedIds, blockedDetails, blockedIds, allStepIds) {
  if (stoppedByLock && remainingSteps.length > 0) {
    return { outcome: 'deferred_by_lock', completedIds, remainingSteps, blockedSteps: blockedDetails };
  }
  if (remainingSteps.length === 0 && blockedDetails.length === 0) {
    return { outcome: 'completed', completedIds, remainingSteps: [], blockedSteps: [] };
  }
  const allBlocked = [...blockedDetails, ...classifyBlockedRemaining(remainingSteps, blockedIds, allStepIds)];
  const reason = allBlocked.some((b) => UNAVAILABLE_BOT_REASONS.has(b.reason))
    ? 'unavailable_bot'
    : 'unsatisfied_dependencies';
  return { outcome: 'blocked', reason, completedIds, remainingSteps, blockedSteps: allBlocked };
}

/**
 * Execute a bounded DAG with strict 3-state outcome (`completed` | `deferred_by_lock` | `blocked`)
 * and exception-safe draining of in-flight jobs.
 * @param {Array<any>} stepPlans
 * @param {number} maxConcurrency
 * @param {(plan: any) => Promise<{ deferred?: boolean, blocked?: boolean, reason?: string } | void>} runStep
 * @param {{ initialCompletedIds?: Iterable<string>, shouldStop?: () => boolean }} [options]
 */
export async function runDagBounded(stepPlans, maxConcurrency, runStep, options = {}) {
  const completedIds = new Set(options.initialCompletedIds ?? []);
  const shouldStop = typeof options.shouldStop === 'function' ? options.shouldStop : () => false;
  const allStepIds = new Set([...completedIds, ...stepPlans.map((p) => p.stepId)]);
  const pendingQueue = [...stepPlans];
  /** @type {Array<any>} */
  const deferredSteps = [];
  /** @type {Array<{ stepId: string, botId: string | null, operationId: string, reason: string }>} */
  const blockedDetails = [];
  const blockedIds = new Set();
  const active = new Set();
  let stoppedByLock = false;
  /** @type {unknown} */
  let firstError = null;

  /** @param {any} nextPlan @param {any} res */
  const settleStepResult = (nextPlan, res) => {
    if (res?.deferred) {
      stoppedByLock = true;
      deferredSteps.push(nextPlan);
    } else if (res?.blocked) {
      blockedIds.add(nextPlan.stepId);
      blockedDetails.push({
        stepId: nextPlan.stepId,
        botId: nextPlan.botId ?? nextPlan.bot?.id ?? null,
        operationId: nextPlan.operationId,
        reason: res.reason || 'unavailable_bot',
      });
    } else {
      completedIds.add(nextPlan.stepId);
    }
  };

  while (true) {
    if (!firstError && shouldStop()) stoppedByLock = true;
    while (!firstError && !stoppedByLock && active.size < maxConcurrency) {
      if (shouldStop()) { stoppedByLock = true; break; }
      const readyIdx = pendingQueue.findIndex((p) => (p.dependsOn ?? []).every((/** @type {string} */ depId) => completedIds.has(depId)));
      if (readyIdx === -1) break;
      const [nextPlan] = pendingQueue.splice(readyIdx, 1);
      const job = Promise.resolve()
        .then(() => runStep(nextPlan))
        .then((res) => settleStepResult(nextPlan, res))
        .catch((err) => { if (!firstError) firstError = err; })
        .finally(() => { active.delete(job); });
      active.add(job);
    }
    if (firstError) {
      if (active.size > 0) await Promise.allSettled(active);
      throw firstError;
    }
    if (active.size > 0) {
      await Promise.race(active);
      if (shouldStop()) stoppedByLock = true;
      continue;
    }
    break;
  }

  return buildDagOutcome(stoppedByLock, [...deferredSteps, ...pendingQueue], completedIds, blockedDetails, blockedIds, allStepIds);
}

/** @param {{ group: any, plan: any, planText: string, images?: any[], formatImageLines: (images: any[]) => string, maxPlanDepth: number }} input */
function buildPlanStepPrompt({ group, plan, planText, images = [], formatImageLines, maxPlanDepth }) {
  const imgLine = formatImageLines(images);
  return [
    `[Wisle: Group "${group.name}" · Coordinator Plan Step ${plan.stepId} (depth ${plan.depth}/${maxPlanDepth})]`,
    plan.quotedHistory ?? '',
    '',
    `Coordinator plan:\n${planText ?? ''}`,
    '',
    `Your assigned task:\n${plan.task}`,
    ...(imgLine ? [imgLine] : []),
  ].join('\n');
}

/** @param {any} deps */
export function createPlanExecutionRunner(deps) {
  const {
    groupsStore,
    botsStore,
    eventBus,
    activePlanExecutions,
    admissionOpen,
    findGroupMessage,
    ensureMemberSession,
    driveMemberReply,
    driveCoordinatorPhase1,
    finalizeCoordinatorPhase1,
    formatImageLines,
    cleanStr,
    buildPlanStepKey,
    buildPlanStepOperationId,
    buildPlanSummaryOperationId,
    planExecutionKey,
    MAX_PLAN_CONCURRENCY,
    MAX_PLAN_DEPTH,
  } = deps;

  /** @param {string} messageId @param {string} stepId @param {any} res */
  function recordPlanStepResult(messageId, stepId, res) {
    const verifyStatus = res?.verifyStatus
      ?? (res?.verify ? (res.verify.ok ? 'passed' : 'failed') : null);
    const verifyExitCode = typeof res?.verifyExitCode === 'number'
      ? res.verifyExitCode
      : (typeof res?.verify?.exitCode === 'number' ? res.verify.exitCode : null);
    groupsStore.updateMessage(messageId, (/** @type {any} */ msg) => ({
      ...msg,
      planGate: {
        ...msg.planGate,
        steps: (msg.planGate?.steps ?? []).map((/** @type {any} */ s) => (
          s.stepId === stepId
            ? {
              ...s,
              status: res.status ?? 'done',
              ...(verifyStatus !== null ? { verifyStatus } : {}),
              ...(verifyExitCode !== null ? { verifyExitCode } : {}),
              reply: res.reply ?? null,
              error: res.error ?? null,
            }
            : s
        )),
      },
    }));
  }

  /** @param {string} messageId @param {'stopped' | 'failed'} status @param {string | null} error */
  function markPlanGateTerminated(messageId, status, error = null) {
    const finishedAt = Date.now();
    groupsStore.updateMessage(messageId, (/** @type {any} */ msg) => {
      if (!msg.planGate) return msg;
      const nextTurns = (msg.turns ?? []).map((/** @type {any} */ t) => {
        if (!DEAD_TURN_STATUSES.has(t.status)) return t;
        const startedAt = Number.isFinite(t.startedAt) ? t.startedAt : finishedAt;
        return { ...t, status: status === 'stopped' ? 'stopped' : 'error', error: error ?? t.error ?? null, startedAt, finishedAt, durationMs: Math.max(0, finishedAt - startedAt) };
      });
      const nextSteps = (msg.planGate.steps ?? []).map((/** @type {any} */ s) => (
        TERMINAL_STEP_STATUSES.has(s.status)
          ? s
          : { ...s, status: status === 'stopped' ? 'stopped' : 'error', error: error ?? s.error ?? null }
      ));
      return {
        ...msg,
        turns: nextTurns,
        planGate: {
          ...msg.planGate,
          status,
          error: error ?? msg.planGate.error ?? null,
          updatedAt: finishedAt,
          completedAt: msg.planGate.completedAt ?? finishedAt,
          steps: nextSteps,
        },
      };
    });
  }

  /** @param {string} groupId @param {string} threadId @param {string} messageId @param {Array<any>} claimedSteps */
  async function prepareApprovedStepPlans(groupId, threadId, messageId, claimedSteps) {
    const historyBefore = groupsStore.readMessages(groupId, { threadId, limit: 40 }).messages;
    const stepPlans = [];
    for (const step of claimedSteps) {
      const bot = botsStore.getBot(step.botId);
      if (!bot || bot.paused) {
        stepPlans.push({ ...step, bot: bot ?? null, sessionId: step.sessionId ?? null, quotedHistory: null });
        continue;
      }
      const sessionId = step.sessionId || await ensureMemberSession(groupsStore.getGroup(groupId), bot, threadId);
      const quotedHistory = buildQuotedRoomHistory(historyBefore, null, { botId: bot.id, sessionId });
      stepPlans.push({ ...step, bot, sessionId, quotedHistory });
    }
    const hydrated = stepPlans.filter((p) => p.sessionId);
    if (hydrated.length > 0) {
      const sessionByOp = new Map(hydrated.map((p) => [p.operationId, p.sessionId]));
      groupsStore.updateMessage(messageId, (/** @type {any} */ msg) => ({
        ...msg,
        turns: (msg.turns ?? []).map((/** @type {any} */ t) => (
          sessionByOp.has(t.operationId) ? { ...t, sessionId: sessionByOp.get(t.operationId) } : t
        )),
      }));
      for (const p of hydrated) {
        const existingPending = groupsStore.getPending(p.operationId);
        if (existingPending) {
          groupsStore.enqueuePending(p.operationId, groupId, {
            ...existingPending.context,
            sessionId: p.sessionId,
            quotedHistory: p.quotedHistory,
          });
        }
      }
    }
    return stepPlans;
  }

  /** @param {{ group: any, message: any, threadId: string, coordinatorBot: any, planRevision: number, results: Array<any> }} input */
  async function runCoordinatorSummary({ group, message, threadId, coordinatorBot, planRevision, results }) {
    const summaryOpId = buildPlanSummaryOperationId(group.id, message.id, planRevision);
    const coordSessionId = await ensureMemberSession(groupsStore.getGroup(group.id), coordinatorBot, threadId);
    groupsStore.updateMessage(message.id, (/** @type {any} */ msg) => {
      const existingTurns = Array.isArray(msg.turns) ? msg.turns : [];
      const hasSummaryTurn = existingTurns.some((/** @type {any} */ t) => t.operationId === summaryOpId);
      const nextTurns = hasSummaryTurn
        ? existingTurns.map((/** @type {any} */ t) => (
          t.operationId === summaryOpId ? { ...t, sessionId: coordSessionId, status: DEAD_TURN_STATUSES.has(t.status) ? t.status : 'running' } : t
        ))
        : [...existingTurns, {
          operationId: summaryOpId, botId: coordinatorBot.id, botName: coordinatorBot.name,
          sessionId: coordSessionId, phase: 'summary', planRevision, status: 'running', reply: null,
        }];
      return { ...msg, turns: nextTurns };
    });
    groupsStore.registerOperation?.(summaryOpId, message.id);
    groupsStore.enqueuePendingOnce?.(summaryOpId, group.id, {
      messageId: message.id,
      rootRequestId: message.rootRequestId || message.id,
      rootSequence: message.sequence,
      botId: coordinatorBot.id,
      sessionId: coordSessionId,
      threadId,
      phase: 'summary',
      planRevision,
    });
    const memberReport = results.map((/** @type {any} */ r) => `- [${r.stepId}] ${r.botName} (${r.status}): ${r.reply || r.error || '(no output)'}`).join('\n');
    const summaryPrompt = [
      `[Wisle: Group "${group.name}" · Coordinator Phase 2 Summary]`,
      `Original request: ${message.text}`, '', 'Member execution results:', memberReport, '',
      'Provide a concise final summary for the owner.',
    ].join('\n');
    return driveMemberReply({
      groupId: group.id, threadId, ownerMessage: message, bot: coordinatorBot,
      sessionId: coordSessionId, operationId: summaryOpId, quotedHistory: '', customPrompt: summaryPrompt, enableHandoff: false,
    });
  }

  /** @param {any} message @param {any} gate @param {any} stepPlans */
  function partitionCompletedSteps(message, gate, stepPlans) {
    const results = [];
    const completedIds = new Set();
    const remainingPlans = [];
    for (const plan of stepPlans) {
      const persisted = (gate.steps ?? []).find((/** @type {any} */ s) => s.stepId === plan.stepId) ?? plan;
      const outcome = resolvePersistedStepOutcome(message, persisted);
      if (outcome.terminal) {
        completedIds.add(plan.stepId);
        results.push(formatStepResultFromOutcome(plan, outcome));
        groupsStore.deletePending(plan.operationId);
      } else {
        remainingPlans.push(plan);
      }
    }
    return { results, completedIds, remainingPlans };
  }

  /** @param {any} latestGroup @param {string} targetBotId */
  function resolveLiveStepBot(latestGroup, targetBotId) {
    const liveBot = botsStore.getBot(targetBotId);
    if (!liveBot) return { ok: false, reason: 'bot_not_found' };
    if (liveBot.paused) return { ok: false, reason: 'bot_paused' };
    if (!(latestGroup.botIds ?? []).includes(liveBot.id)) return { ok: false, reason: 'bot_removed' };
    return { ok: true, bot: liveBot };
  }

  /** @param {any} ctx @param {any} plan @param {any} results */
  async function executeSinglePlanStep(ctx, plan, results) {
    const latestMsg = findGroupMessage(ctx.groupId, ctx.messageId, ctx.threadId).message;
    const latestStep = (latestMsg.planGate?.steps ?? []).find((/** @type {any} */ s) => s.stepId === plan.stepId) ?? plan;
    const existingOutcome = resolvePersistedStepOutcome(latestMsg, latestStep);
    if (existingOutcome.terminal) {
      results.push(formatStepResultFromOutcome(plan, existingOutcome));
      groupsStore.deletePending(plan.operationId);
      return {};
    }
    const latestGroup = groupsStore.getGroup(ctx.groupId);
    const targetBotId = plan.botId ?? plan.bot?.id;
    if (!latestGroup || isStoppedAt(latestGroup, targetBotId, ctx.message.sequence)) {
      groupsStore.deletePending(plan.operationId);
      const stoppedRes = { botId: targetBotId, status: 'stopped', stopped: true, reply: '', error: null };
      results.push({ ...stoppedRes, stepId: plan.stepId, botName: plan.bot?.name ?? plan.botName ?? targetBotId });
      recordPlanStepResult(ctx.messageId, plan.stepId, stoppedRes);
      return {};
    }
    const botCheck = resolveLiveStepBot(latestGroup, targetBotId);
    if (!botCheck.ok) return { blocked: true, reason: botCheck.reason };
    const liveBot = botCheck.bot;

    const sessionId = plan.sessionId || await ensureMemberSession(latestGroup, liveBot, ctx.threadId);
    const quotedHistory = plan.quotedHistory
      ?? buildQuotedRoomHistory(groupsStore.readMessages(ctx.groupId, { threadId: ctx.threadId, limit: 40 }).messages, null, { botId: liveBot.id, sessionId });
    const stepPrompt = buildPlanStepPrompt({
      group: ctx.group, plan: { ...plan, quotedHistory }, planText: ctx.gate.planText ?? '',
      images: ctx.message.images, formatImageLines, maxPlanDepth: MAX_PLAN_DEPTH,
    });
    const res = await driveMemberReply({
      groupId: ctx.groupId, threadId: ctx.threadId, ownerMessage: ctx.message, bot: liveBot, sessionId,
      operationId: plan.operationId, quotedHistory, customPrompt: stepPrompt, enableHandoff: false,
    });
    const normalizedStatus = res.stopped ? 'stopped' : (res.status ?? 'done');
    results.push({ ...res, status: normalizedStatus, stepId: plan.stepId, botName: liveBot.name });
    recordPlanStepResult(ctx.messageId, plan.stepId, { ...res, status: normalizedStatus });
    return {};
  }

  /** @param {any} params */
  async function runOrDeferSummary({ group, message, groupId, messageId, threadId, coordinatorBot, planRevision, results }) {
    const summaryOpId = buildPlanSummaryOperationId(groupId, messageId, planRevision);
    const beforeSummaryMsg = findGroupMessage(groupId, messageId, threadId).message;
    const existingTurn = (beforeSummaryMsg.turns ?? []).find((/** @type {any} */ t) => t.operationId === summaryOpId);
    if (existingTurn && TERMINAL_STEP_STATUSES.has(existingTurn.status)) {
      groupsStore.deletePending(summaryOpId);
      return {
        deferred: false,
        summaryRes: {
          status: existingTurn.status,
          stopped: existingTurn.status === 'stopped',
          reply: existingTurn.reply ?? '',
          error: existingTurn.error ?? null,
        },
      };
    }
    const latestGroup = groupsStore.getGroup(groupId);
    const liveCoord = botsStore.getBot(coordinatorBot.id);
    if (!latestGroup || isStoppedAt(latestGroup, '*', message.sequence) || isStoppedAt(latestGroup, coordinatorBot.id, message.sequence)) {
      groupsStore.deletePending(summaryOpId);
      return { deferred: false, summaryRes: { status: 'stopped', stopped: true, reply: '', error: null } };
    }
    if (!liveCoord || liveCoord.paused || !(latestGroup.botIds ?? []).includes(liveCoord.id)) {
      groupsStore.deletePending(summaryOpId);
      const reason = !liveCoord ? 'coordinator_not_found' : (liveCoord.paused ? 'coordinator_paused' : 'coordinator_removed');
      return { deferred: false, summaryRes: { status: 'error', stopped: false, reply: '', error: reason } };
    }
    if (!admissionOpen()) {
      groupsStore.registerOperation?.(summaryOpId, messageId);
      groupsStore.enqueuePendingOnce?.(summaryOpId, groupId, {
        messageId,
        rootRequestId: message.rootRequestId || messageId,
        rootSequence: message.sequence,
        botId: liveCoord.id,
        sessionId: null,
        threadId,
        phase: 'summary',
        planRevision,
      });
      return { deferred: true, pausedMsg: beforeSummaryMsg };
    }
    const summaryRes = await runCoordinatorSummary({ group, message, threadId, coordinatorBot: liveCoord, planRevision, results });
    return { deferred: false, summaryRes };
  }

  /** @param {any} params */
  function finalizeBlockedPlan({ groupId, messageId, threadId, planRevision, stepPlans, dagResult, results }) {
    const finishedAt = Date.now();
    const blockedByStepId = new Map(dagResult.blockedSteps.map((/** @type {any} */ b) => [b.stepId, b]));
    const blockedByOpId = new Map(dagResult.blockedSteps.map((/** @type {any} */ b) => [b.operationId, b]));
    for (const b of dagResult.blockedSteps) {
      if (b.operationId) groupsStore.deletePending(b.operationId);
    }
    for (const plan of stepPlans) {
      if (plan.operationId && !dagResult.completedIds.has(plan.stepId)) {
        groupsStore.deletePending(plan.operationId);
      }
    }
    groupsStore.deletePending(buildPlanSummaryOperationId(groupId, messageId, planRevision));
    groupsStore.updateMessage(messageId, (/** @type {any} */ msg) => {
      const nextSteps = (msg.planGate?.steps ?? []).map((/** @type {any} */ s) => {
        const hit = blockedByStepId.get(s.stepId);
        if (!hit || TERMINAL_STEP_STATUSES.has(s.status)) return s;
        return { ...s, status: 'error', error: hit.reason };
      });
      const nextTurns = (msg.turns ?? []).map((/** @type {any} */ t) => {
        const hit = blockedByOpId.get(t.operationId);
        if (!hit || TERMINAL_STEP_STATUSES.has(t.status)) return t;
        const startedAt = Number.isFinite(t.startedAt) ? t.startedAt : finishedAt;
        return { ...t, status: 'error', error: hit.reason, startedAt, finishedAt, durationMs: Math.max(0, finishedAt - startedAt) };
      });
      return {
        ...msg,
        turns: nextTurns,
        planGate: {
          ...msg.planGate,
          status: 'failed',
          error: dagResult.reason,
          blockedReason: dagResult.reason,
          blockedSteps: dagResult.blockedSteps,
          steps: nextSteps,
          completedAt: finishedAt,
          updatedAt: finishedAt,
        },
      };
    });
    eventBus.emit({ kinds: ['groups'] });
    const refreshed = findGroupMessage(groupId, messageId, threadId).message;
    return {
      outcome: 'blocked',
      deferredByLock: false,
      alreadyExecuting: false,
      planRevision,
      message: refreshed,
      planGate: refreshed.planGate,
      summary: refreshed.planGate?.summary ?? '',
      results,
      blockedReason: dagResult.reason,
      blockedSteps: dagResult.blockedSteps,
    };
  }

  /** @param {any} params */
  async function executeClaimedPlan({ groupId, messageId, threadId, planRevision, maxConcurrency, coordinatorBot, stepPlans }) {
    const current = findGroupMessage(groupId, messageId, threadId);
    const { group, message } = current;
    const gate = message.planGate ?? {};
    const { results, completedIds, remainingPlans } = partitionCompletedSteps(message, gate, stepPlans);

    const dagResult = await runDagBounded(
      remainingPlans,
      maxConcurrency,
      async (/** @type {any} */ plan) => {
        if (!admissionOpen()) return { deferred: true };
        return executeSinglePlanStep({ groupId, messageId, threadId, group, message, gate }, plan, results);
      },
      { initialCompletedIds: completedIds, shouldStop: () => !admissionOpen() },
    );

    if (dagResult.outcome === 'deferred_by_lock') {
      const pausedMsg = findGroupMessage(groupId, messageId, threadId).message;
      return {
        outcome: 'deferred_by_lock',
        deferredByLock: true,
        alreadyExecuting: false,
        planRevision,
        message: pausedMsg,
        planGate: pausedMsg.planGate,
        summary: pausedMsg.planGate?.summary ?? '',
        results,
      };
    }
    if (dagResult.outcome === 'blocked') {
      return finalizeBlockedPlan({ groupId, messageId, threadId, planRevision, stepPlans, dagResult, results });
    }

    const latestGroup = groupsStore.getGroup(groupId);
    const groupStopped = !latestGroup
      || isStoppedAt(latestGroup, '*', message.sequence)
      || isStoppedAt(latestGroup, coordinatorBot.id, message.sequence);
    const allStopped = results.length > 0 && results.every((r) => r.status === 'stopped');
    if (groupStopped || allStopped) {
      groupsStore.deletePending(buildPlanSummaryOperationId(groupId, messageId, planRevision));
      markPlanGateTerminated(messageId, 'stopped', null);
      eventBus.emit({ kinds: ['groups'] });
      const stoppedMsg = findGroupMessage(groupId, messageId, threadId).message;
      return { outcome: 'stopped', alreadyExecuting: false, planRevision, message: stoppedMsg, planGate: stoppedMsg.planGate, summary: '', results };
    }

    const summaryOutcome = await runOrDeferSummary({ group, message, groupId, messageId, threadId, coordinatorBot, planRevision, results });
    if (summaryOutcome.deferred) {
      return {
        outcome: 'deferred_by_lock',
        deferredByLock: true,
        alreadyExecuting: false,
        planRevision,
        message: summaryOutcome.pausedMsg,
        planGate: summaryOutcome.pausedMsg.planGate,
        summary: summaryOutcome.pausedMsg.planGate?.summary ?? '',
        results,
      };
    }
    const { summaryRes } = summaryOutcome;
    const allFailed = results.length > 0 && results.every((r) => r.status === 'error');
    const finalStatus = (summaryRes.stopped || summaryRes.status === 'stopped')
      ? 'stopped'
      : ((allFailed || summaryRes.status === 'error') ? 'failed' : 'completed');
    const finishedAt = Date.now();
    groupsStore.updateMessage(messageId, (/** @type {any} */ msg) => ({
      ...msg,
      planGate: {
        ...msg.planGate,
        status: finalStatus,
        summary: summaryRes.reply ?? null,
        ...(finalStatus === 'failed' && summaryRes.error ? { error: summaryRes.error } : {}),
        completedAt: finishedAt,
        updatedAt: finishedAt,
      },
    }));
    eventBus.emit({ kinds: ['groups'] });
    const refreshed = findGroupMessage(groupId, messageId, threadId).message;
    return { outcome: finalStatus, alreadyExecuting: false, planRevision, message: refreshed, planGate: refreshed.planGate, summary: summaryRes.reply ?? '', results };
  }

  /** @param {any} params */
  function hydrateSingleStep({ step, group, message, groupId, messageId, resolvedThreadId, rev }) {
    const bot = botsStore.getBot(step.botId) ?? null;
    const operationId = cleanStr(step.operationId) || buildPlanStepOperationId(groupId, messageId, rev, step.stepId);
    const outcome = resolvePersistedStepOutcome(message, { ...step, operationId });
    const turn = (message.turns ?? []).find((/** @type {any} */ t) => t.operationId === operationId);
    const pending = groupsStore.getPending(operationId);
    const sessionId = pending?.context?.sessionId
      || turn?.sessionId
      || (bot ? group.memberSessionIds?.[memberSessionKey(bot.id, resolvedThreadId)] : null)
      || null;
    return {
      operationId,
      needsResume: !outcome.terminal,
      plan: {
        ...step,
        botId: step.botId,
        botName: step.botName || bot?.name || step.botId,
        planRevision: rev,
        stepKey: step.stepKey || buildPlanStepKey(rev, step.stepId),
        operationId,
        bot,
        sessionId,
        quotedHistory: pending?.context?.quotedHistory ?? null,
      },
    };
  }

  /** @param {any} params */
  function hydrateResumeSteps({ group, message, groupId, messageId, resolvedThreadId, gate, rev }) {
    const hydratedSteps = [];
    const resumedOperations = [];
    for (const step of (Array.isArray(gate.steps) ? gate.steps : [])) {
      const hydrated = hydrateSingleStep({ step, group, message, groupId, messageId, resolvedThreadId, rev });
      if (hydrated.needsResume) resumedOperations.push(hydrated.operationId);
      hydratedSteps.push(hydrated.plan);
    }
    const summaryOpId = buildPlanSummaryOperationId(groupId, messageId, rev);
    const summaryTurn = (message.turns ?? []).find((/** @type {any} */ t) => t.operationId === summaryOpId);
    if (resumedOperations.length === 0 && !(summaryTurn && TERMINAL_STEP_STATUSES.has(summaryTurn.status))) {
      resumedOperations.push(summaryOpId);
    }
    return { hydratedSteps, resumedOperations, summaryOpId };
  }

  /**
   * @param {any} group
   * @param {string} coordId
   * @param {number} seq
   * @returns {{ ok: true, coordinatorBot: any } | { ok: false, status: 'failed' | 'stopped', reason: string | null }}
   */
  function checkPlanCoordinatorForResume(group, coordId, seq) {
    if (isStoppedAt(group, '*', seq) || (coordId && isStoppedAt(group, coordId, seq))) {
      return { ok: false, status: /** @type {'stopped'} */ ('stopped'), reason: null };
    }
    const coordinatorBot = coordId ? botsStore.getBot(coordId) : null;
    if (!coordinatorBot || coordinatorBot.paused || !(group.botIds ?? []).includes(coordinatorBot.id)) {
      const reason = !coordinatorBot ? 'coordinator_not_found' : (coordinatorBot.paused ? 'coordinator_paused' : 'coordinator_removed');
      return { ok: false, status: /** @type {'failed'} */ ('failed'), reason };
    }
    return { ok: true, coordinatorBot };
  }

  /** @param {{ groupId: any, messageId: any, threadId?: string, planRevision?: number | null }} params */
  async function resumeExecutingPlan({ groupId, messageId, threadId = '', planRevision = null }) {
    if (!admissionOpen()) return { kind: 'deferred_by_lock', resumedOperations: [] };
    let found;
    try { found = findGroupMessage(groupId, messageId, threadId); } catch { return { kind: 'discarded', resumedOperations: [] }; }
    const { group, message, threadId: resolvedThreadId } = found;
    const gate = message.planGate;
    if (!gate || gate.status !== 'executing') return { kind: 'discarded', resumedOperations: [] };
    const rev = Number.isInteger(gate.planRevision) && gate.planRevision > 0
      ? gate.planRevision
      : (typeof planRevision === 'number' && Number.isInteger(planRevision) && planRevision > 0 ? planRevision : 1);
    const execKey = planExecutionKey(groupId, messageId, rev);
    if (activePlanExecutions.has(execKey)) return { kind: 'active', resumedOperations: [] };

    const coordId = cleanStr(gate.coordinatorBotId || group.replyMode?.coordinatorBotId);
    const coordCheck = checkPlanCoordinatorForResume(group, coordId, message.sequence);
    if (!coordCheck.ok) {
      markPlanGateTerminated(messageId, coordCheck.status, coordCheck.reason);
      eventBus.emit({ kinds: ['groups'] });
      return { kind: 'discarded', resumedOperations: [] };
    }

    const { hydratedSteps, resumedOperations, summaryOpId } = hydrateResumeSteps({ group, message, groupId, messageId, resolvedThreadId, gate, rev });
    const maxConcurrency = Math.max(1, Math.min(Number(gate.maxConcurrency) || MAX_PLAN_CONCURRENCY, MAX_PLAN_CONCURRENCY));
    activePlanExecutions.set(execKey, { groupId, messageId, planRevision: rev, threadId: resolvedThreadId });
    const job = executeClaimedPlan({
      groupId, messageId, threadId: resolvedThreadId, planRevision: rev, maxConcurrency,
      coordinatorBot: coordCheck.coordinatorBot, stepPlans: hydratedSteps,
    }).catch((err) => {
      markPlanGateTerminated(messageId, 'failed', String(/** @type {any} */ (err)?.message ?? err));
      for (const s of hydratedSteps) groupsStore.deletePending(s.operationId);
      groupsStore.deletePending(summaryOpId);
      eventBus.emit({ kinds: ['groups'] });
      return null;
    }).finally(() => { activePlanExecutions.delete(execKey); });
    return { kind: 'resumed', resumedOperations, job };
  }

  /** @param {any} params */
  async function launchResumedPhase1({ groupId, resolvedThreadId, group, message, coordinatorBot, pending, parsed, turnEntry, inFlightPendingOps, enqueueGroupOp }) {
    inFlightPendingOps.add(pending.operationId);
    let sessionId = parsed.sessionId || turnEntry?.sessionId || null;
    if (!sessionId) {
      try {
        sessionId = await enqueueGroupOp(groupId, () => ensureMemberSession(groupsStore.getGroup(groupId), coordinatorBot, resolvedThreadId));
      } catch {
        inFlightPendingOps.delete(pending.operationId);
        return { kind: 'failed' };
      }
    }
    if (!admissionOpen()) {
      inFlightPendingOps.delete(pending.operationId);
      return { kind: 'deferred_by_lock' };
    }
    const quotedHistory = parsed.quotedHistory
      ?? buildQuotedRoomHistory(groupsStore.readMessages(groupId, { threadId: resolvedThreadId, limit: 40 }).messages, null, { botId: coordinatorBot.id, sessionId });
    const job = driveCoordinatorPhase1({
      group, ownerMessage: message, coordinatorBot, sessionId, operationId: pending.operationId, quotedHistory,
    }).catch((/** @type {unknown} */ err) => {
      markPlanGateTerminated(message.id, 'failed', String(/** @type {any} */ (err)?.message ?? err));
      groupsStore.deletePending(pending.operationId);
      eventBus.emit({ kinds: ['groups'] });
      return null;
    }).finally(() => { inFlightPendingOps.delete(pending.operationId); });
    return { kind: 'resumed', operationId: pending.operationId, job };
  }

  /** @param {string} groupId @param {any} parsed */
  function findPlanningMessage(groupId, parsed) {
    if (!parsed.messageId) return null;
    try {
      const found = findGroupMessage(groupId, parsed.messageId, parsed.threadId);
      return found.message.planGate?.status === 'planning' ? found : null;
    } catch {
      return null;
    }
  }

  /**
   * Resume a pending Coordinator Plan Phase 1 (`phase === 'plan'`) safely without
   * falling into regular group reply / `@Name` handoff routing.
   * @param {{ groupId: string, pending: any, activeTurns: Map<string, any>, inFlightPendingOps: Set<string>, enqueueGroupOp: any }} params
   */
  async function resumePlanningPhase({ groupId, pending, activeTurns, inFlightPendingOps, enqueueGroupOp }) {
    if (!admissionOpen()) return { kind: 'deferred_by_lock' };
    if (activeTurns.has(pending.operationId) || inFlightPendingOps.has(pending.operationId)) return { kind: 'active' };
    const parsed = parsePendingContext(pending);
    const found = findPlanningMessage(groupId, parsed);
    if (!found) {
      groupsStore.deletePending(pending.operationId);
      return { kind: 'discarded' };
    }
    const { group, message, threadId: resolvedThreadId } = found;
    const coordId = cleanStr(message.planGate.coordinatorBotId || group.replyMode?.coordinatorBotId || parsed.botId);
    const coordCheck = checkPlanCoordinatorForResume(group, coordId, parsed.rootSequence ?? message.sequence ?? 0);
    if (!coordCheck.ok) {
      markPlanGateTerminated(message.id, coordCheck.status, coordCheck.reason);
      groupsStore.deletePending(pending.operationId);
      eventBus.emit({ kinds: ['groups'] });
      return { kind: 'discarded' };
    }
    const turnEntry = (message.turns ?? []).find((/** @type {any} */ t) => t.operationId === pending.operationId) ?? null;
    if (turnEntry && TERMINAL_STEP_STATUSES.has(turnEntry.status)) {
      finalizeCoordinatorPhase1({
        groupId, ownerMessageId: message.id, ownerMessageSeq: message.sequence,
        coordinatorBotId: coordCheck.coordinatorBot.id, operationId: pending.operationId,
        res: {
          botId: coordCheck.coordinatorBot.id, status: turnEntry.status,
          stopped: turnEntry.status === 'stopped', reply: turnEntry.reply ?? '', error: turnEntry.error ?? null,
        },
      });
      return { kind: 'resumed', operationId: pending.operationId, job: Promise.resolve() };
    }
    return launchResumedPhase1({
      groupId, resolvedThreadId, group, message, coordinatorBot: coordCheck.coordinatorBot,
      pending, parsed, turnEntry, inFlightPendingOps, enqueueGroupOp,
    });
  }

  return { prepareApprovedStepPlans, executeClaimedPlan, resumeExecutingPlan, resumePlanningPhase };
}
