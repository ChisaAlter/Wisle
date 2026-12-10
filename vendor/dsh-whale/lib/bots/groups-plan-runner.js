/**
 * Bounded DAG step execution and crash/unlock resumption for claimed
 * Coordinator Plan-Gate runs (extracted from `groups-plan-gate.js`).
 */
import { buildQuotedRoomHistory } from '../../src/shared/index.js';
import { isStoppedAt } from './groups-store.js';
import { memberSessionKey } from './groups-handoff.js';

const TERMINAL_STEP_STATUSES = new Set(['done', 'quiet', 'error', 'stopped']);

/** @param {any} plan @param {any} outcome */
function formatStepResultFromOutcome(plan, outcome) {
  return {
    botId: plan.bot.id,
    status: outcome.status,
    reply: outcome.reply ?? '',
    error: outcome.error ?? null,
    stepId: plan.stepId,
    botName: plan.bot.name,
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
    recordPlanStepResult,
    buildPlanStepPrompt,
    runCoordinatorSummary,
    runDagBounded,
    cleanStr,
    buildPlanStepKey,
    buildPlanStepOperationId,
    buildPlanSummaryOperationId,
    planExecutionKey,
    MAX_PLAN_CONCURRENCY,
  } = deps;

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

  /** @param {any} ctx @param {any} plan @param {any} results */
  async function executeSinglePlanStep(ctx, plan, results) {
    const latestMsg = findGroupMessage(ctx.groupId, ctx.messageId, ctx.threadId).message;
    const latestStep = (latestMsg.planGate?.steps ?? []).find((/** @type {any} */ s) => s.stepId === plan.stepId) ?? plan;
    const existingOutcome = resolvePersistedStepOutcome(latestMsg, latestStep);
    if (existingOutcome.terminal) {
      results.push(formatStepResultFromOutcome(plan, existingOutcome));
      groupsStore.deletePending(plan.operationId);
      return;
    }
    const latestGroup = groupsStore.getGroup(ctx.groupId);
    if (!latestGroup || isStoppedAt(latestGroup, plan.bot.id, ctx.message.sequence)) {
      groupsStore.deletePending(plan.operationId);
      const stoppedRes = { botId: plan.bot.id, status: 'stopped', stopped: true, reply: '', error: null };
      results.push({ ...stoppedRes, stepId: plan.stepId, botName: plan.bot.name });
      recordPlanStepResult(ctx.messageId, plan.stepId, stoppedRes);
      return;
    }
    const sessionId = plan.sessionId || await ensureMemberSession(latestGroup, plan.bot, ctx.threadId);
    const quotedHistory = plan.quotedHistory
      ?? buildQuotedRoomHistory(groupsStore.readMessages(ctx.groupId, { threadId: ctx.threadId, limit: 40 }).messages, null, { botId: plan.bot.id, sessionId });
    const stepPrompt = buildPlanStepPrompt({
      group: ctx.group,
      plan: { ...plan, quotedHistory },
      planText: ctx.gate.planText ?? '',
      images: ctx.message.images,
    });
    const res = await driveMemberReply({
      groupId: ctx.groupId, threadId: ctx.threadId, ownerMessage: ctx.message, bot: plan.bot, sessionId,
      operationId: plan.operationId, quotedHistory, customPrompt: stepPrompt, enableHandoff: false,
    });
    const normalizedStatus = res.stopped ? 'stopped' : (res.status ?? 'done');
    results.push({ ...res, status: normalizedStatus, stepId: plan.stepId, botName: plan.bot.name });
    recordPlanStepResult(ctx.messageId, plan.stepId, { ...res, status: normalizedStatus });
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
    if (!admissionOpen()) {
      groupsStore.registerOperation?.(summaryOpId, messageId);
      groupsStore.enqueuePendingOnce?.(summaryOpId, groupId, {
        messageId,
        rootRequestId: message.rootRequestId || messageId,
        rootSequence: message.sequence,
        botId: coordinatorBot.id,
        sessionId: null,
        threadId,
        phase: 'summary',
        planRevision,
      });
      return { deferred: true, pausedMsg: beforeSummaryMsg };
    }
    const summaryRes = await runCoordinatorSummary({ group, message, threadId, coordinatorBot, planRevision, results });
    return { deferred: false, summaryRes };
  }

  /** @param {any} params */
  async function executeClaimedPlan({ groupId, messageId, threadId, planRevision, maxConcurrency, coordinatorBot, stepPlans }) {
    const current = findGroupMessage(groupId, messageId, threadId);
    const { group, message } = current;
    const gate = message.planGate ?? {};
    const { results, completedIds, remainingPlans } = partitionCompletedSteps(message, gate, stepPlans);

    let deferredByLock = false;
    await runDagBounded(
      remainingPlans,
      maxConcurrency,
      async (/** @type {any} */ plan) => {
        if (!admissionOpen()) {
          deferredByLock = true;
          return { deferred: true };
        }
        await executeSinglePlanStep({ groupId, messageId, threadId, group, message, gate }, plan, results);
      },
      { initialCompletedIds: completedIds, shouldStop: () => deferredByLock || !admissionOpen() },
    );

    if (deferredByLock) {
      const pausedMsg = findGroupMessage(groupId, messageId, threadId).message;
      return { deferredByLock: true, alreadyExecuting: false, planRevision, message: pausedMsg, planGate: pausedMsg.planGate, summary: pausedMsg.planGate?.summary ?? '', results };
    }

    const summaryOutcome = await runOrDeferSummary({ group, message, groupId, messageId, threadId, coordinatorBot, planRevision, results });
    if (summaryOutcome.deferred) {
      return { deferredByLock: true, alreadyExecuting: false, planRevision, message: summaryOutcome.pausedMsg, planGate: summaryOutcome.pausedMsg.planGate, summary: summaryOutcome.pausedMsg.planGate?.summary ?? '', results };
    }
    const { summaryRes } = summaryOutcome;
    const allFailed = results.length > 0 && results.every((r) => r.status === 'error');
    const finalStatus = (summaryRes.stopped || summaryRes.status === 'stopped') ? 'stopped' : (allFailed ? 'failed' : 'completed');
    groupsStore.updateMessage(messageId, (/** @type {any} */ msg) => ({
      ...msg, planGate: { ...msg.planGate, status: finalStatus, summary: summaryRes.reply ?? null, completedAt: Date.now() },
    }));
    eventBus.emit({ kinds: ['groups'] });
    const refreshed = findGroupMessage(groupId, messageId, threadId).message;
    return { alreadyExecuting: false, planRevision, message: refreshed, planGate: refreshed.planGate, summary: summaryRes.reply ?? '', results };
  }

  /** @param {any} params */
  function hydrateSingleStep({ step, group, message, groupId, messageId, resolvedThreadId, rev }) {
    const bot = botsStore.getBot(step.botId);
    if (!bot || bot.paused) return null;
    const operationId = cleanStr(step.operationId) || buildPlanStepOperationId(groupId, messageId, rev, step.stepId);
    const outcome = resolvePersistedStepOutcome(message, { ...step, operationId });
    const turn = (message.turns ?? []).find((/** @type {any} */ t) => t.operationId === operationId);
    const pending = groupsStore.getPending(operationId);
    const sessionId = pending?.context?.sessionId
      || turn?.sessionId
      || group.memberSessionIds?.[memberSessionKey(bot.id, resolvedThreadId)]
      || null;
    return {
      operationId,
      needsResume: !outcome.terminal,
      plan: {
        ...step,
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
      if (!hydrated) continue;
      if (hydrated.needsResume) resumedOperations.push(hydrated.operationId);
      hydratedSteps.push(hydrated.plan);
    }
    const summaryOpId = buildPlanSummaryOperationId(groupId, messageId, rev);
    const summaryTurn = (message.turns ?? []).find((/** @type {any} */ t) => t.operationId === summaryOpId);
    if (resumedOperations.length === 0 && !(summaryTurn && TERMINAL_STEP_STATUSES.has(summaryTurn.status))) {
      resumedOperations.push(summaryOpId);
    }
    return { hydratedSteps, resumedOperations };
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

    const coordinatorBot = botsStore.getBot(cleanStr(gate.coordinatorBotId || group.replyMode?.coordinatorBotId));
    if (!coordinatorBot || coordinatorBot.paused) return { kind: 'discarded', resumedOperations: [] };

    const { hydratedSteps, resumedOperations } = hydrateResumeSteps({ group, message, groupId, messageId, resolvedThreadId, gate, rev });
    const maxConcurrency = Math.max(1, Math.min(Number(gate.maxConcurrency) || MAX_PLAN_CONCURRENCY, MAX_PLAN_CONCURRENCY));
    activePlanExecutions.set(execKey, { groupId, messageId, planRevision: rev, threadId: resolvedThreadId });
    const job = executeClaimedPlan({
      groupId, messageId, threadId: resolvedThreadId, planRevision: rev, maxConcurrency, coordinatorBot, stepPlans: hydratedSteps,
    }).finally(() => { activePlanExecutions.delete(execKey); });
    return { kind: 'resumed', resumedOperations, job };
  }

  return { executeClaimedPlan, resumeExecutingPlan };
}
