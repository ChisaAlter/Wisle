/**
 * Unified Execution Engine for Whale Bots (`submitExecution`).
 * Supports atomic dispatch/requestId idempotency, dual-gate in-flight budget
 * reservation, four-carrier dispatch (`local | cloud | paired-device | ssh`),
 * offline turn parking, and conditional receipt settlement with wake outbox.
 */
import crypto from 'node:crypto';
import path from 'node:path';
import { BOT_WORKER_MAX_CONCURRENCY } from '../../src/shared/bot-types.js';
import { BOT_WORKER_PRESET_ID } from '../preset.js';
import { resolveWorkerTarget, runAcpWorkerTurn } from './acp-worker-bridge.js';
import {
  createCloudControlBridgeClient,
  executeRemoteCarrierTurn,
  releaseDualGateBudget,
  reserveDualGateBudget,
  settleDualGateBudget,
} from './execution-carriers.js';
import {
  parkExecution as parkExecutionRecord,
  reapExpiredParkedExecutions as reapExpiredParked,
  resumeParkedExecution as resumeParked,
} from './execution-parking.js';
import {
  BUILTIN_VERIFY_PROFILES,
  EXECUTION_SPEC_VERSION,
  VALID_INTO_MODES,
  computeSpecDigest,
  resolveVerifyProfileCommand,
  validateExecutionSpec,
} from './execution-spec.js';
import { appendDecisionTsv, botMetaDir, botsRootDir, resolveWorktreePath } from './fs-home.js';
import { BOT_OWNER_WORK } from './session-runtime.js';
import { ingestExecutionBrief } from './runtime-live-wiring.js';
import { ACTIVE_EXECUTION_STATES } from './work-store-executions.js';
import {
  createWorktreeRunner,
  formatWorkerOutcomeComment,
  formatWorkerPrompt,
  settleWorkerWorktree,
} from './worktree-runner.js';

export {
  BUILTIN_VERIFY_PROFILES,
  EXECUTION_SPEC_VERSION,
  VALID_INTO_MODES,
  computeSpecDigest,
  resolveVerifyProfileCommand,
  validateExecutionSpec,
};

/** @param {any} settledWorktree @param {any} turn */
function computeTreeDigest(settledWorktree, turn) {
  if (settledWorktree?.treeOid) return `git-tree:${settledWorktree.treeOid}`;
  if (settledWorktree?.candidateOid) return `git-commit:${settledWorktree.candidateOid}`;
  if (settledWorktree?.headSha) return `git-head:${settledWorktree.headSha}`;
  const fallback = JSON.stringify({
    cwd: settledWorktree?.worktreePath ?? null,
    summary: settledWorktree?.summary ?? null,
    reply: String(turn?.reply ?? '').slice(0, 200),
  });
  return `sha256:${crypto.createHash('sha256').update(fallback).digest('hex')}`;
}

/** @param {any} ctx @param {string} taskId @param {Record<string, any>} meta */
function safeRegisterAdmissionTask(ctx, taskId, meta) {
  const admission = ctx?.get?.('desktopTaskAdmission');
  return typeof admission?.registerTask === 'function' ? admission.registerTask(taskId, meta) : null;
}

/** @param {any} ctx @param {string} taskId @param {any} handle */
function safeUnregisterAdmissionTask(ctx, taskId, handle) {
  try {
    if (typeof handle?.unregister === 'function') { handle.unregister(); return; }
    ctx?.get?.('desktopTaskAdmission')?.unregisterTask?.(taskId);
  } catch { /* Best-effort task unregistration. */ }
}

/** @param {any} runtime @param {any} bot @param {any} spec */
function maybeCreateTrackingItem(runtime, bot, spec) {
  if (spec.itemUid) return spec.itemUid;
  if (spec.createTrackingItem !== true || typeof runtime.itemsStore?.add !== 'function') return null;
  try {
    const created = runtime.itemsStore.add({
      ownerBotId: bot.id, chatId: spec.parentSessionId,
      source: { kind: 'chat', title: spec.title || 'worker' },
      title: (spec.title || `Worker · ${path.basename(spec.cwd)}`).slice(0, 180),
      description: spec.prompt.slice(0, 1000), doneMeans: spec.doneMeans || undefined,
      status: 'working', links: [{ kind: 'dispatch', ref: spec.dispatchId }],
    }, { kind: 'orca', why: 'worker_started' });
    return created?.item?.uid ?? null;
  } catch { return null; }
}

/** @param {any} params */
function formatSettlementEvidence({ spec, verify, turn }) {
  if (verify) {
    const cmdLabel = spec.verifyCmd || (Array.isArray(spec.verifyArgv) ? spec.verifyArgv.join(' ') : '');
    return `cmd=${cmdLabel} exit=${verify.exitCode} ${verify.tail || '(no output)'}`;
  }
  return turn?.ok !== false
    ? String(turn?.reply || 'worker turn completed').slice(0, 400)
    : `turn_error=${turn?.error || 'worker_turn_failed'}`;
}

/** @param {any} params */
function maybeAppendSettlementDecision({ homeDir, targetItemUid, bot, spec, verify, turn, passed, worktree }) {
  if (!targetItemUid || !homeDir) return null;
  const evidence = formatSettlementEvidence({ spec, verify, turn });
  const notesParts = [spec.doneMeans ? String(spec.doneMeans).slice(0, 220) : ''];
  if (worktree?.retained && worktree.worktreePath) notesParts.push(`worktree=${worktree.worktreePath}`);
  try {
    return appendDecisionTsv(homeDir, targetItemUid, {
      actor: `worker:${spec.dispatchId}`, phase: spec.verifyCmd || spec.verifyArgv ? 'verify' : 'execute',
      decision: passed ? 'verified' : 'failed',
      evidence: evidence.slice(0, 500), notes: notesParts.filter(Boolean).join(' | ').slice(0, 300),
    }, { botId: bot.id }).entry;
  } catch { return null; }
}

/** @param {any} params */
function recordSettledItemAndDecision({ runtime, bot, homeDir, spec, executionId, attemptEpoch, verify, turn, passed, worktree, receipt }) {
  const comment = formatWorkerOutcomeComment({
    passed, verify, verifyCmd: spec.verifyCmd || '', turn, dispatchId: spec.dispatchId, worktree,
  });
  const targetItemUid = maybeCreateTrackingItem(runtime, bot, spec);
  const decisionEntry = maybeAppendSettlementDecision({ homeDir, targetItemUid, bot, spec, verify, turn, passed, worktree });
  if (targetItemUid && typeof runtime.itemsStore?.recordWorkerReceipt === 'function') {
    try {
      runtime.itemsStore.recordWorkerReceipt(targetItemUid, {
        dispatchId: spec.dispatchId, executionId, attemptEpoch,
        status: passed ? undefined : 'needs_you', text: comment, receipt,
      });
    } catch { /* Preserve settlement even if item was deleted/closed concurrently. */ }
  }
  return { itemUid: targetItemUid, decisionEntry, comment };
}

/** @param {any} turn @param {any} verify */
function evaluateTurnOutcome(turn, verify) {
  const turnOk = turn?.ok !== false;
  const passed = turnOk && (!verify || verify.ok);
  const exitCode = verify ? verify.exitCode : (turnOk ? 0 : 1);
  const terminalState = turn?.stopped ? 'stopped' : (passed ? 'succeeded' : 'failed');
  const error = passed
    ? null
    : (verify && !verify.ok ? `verify_failed(exit=${verify.exitCode})` : (turn?.error || 'worker_turn_failed'));
  return { passed, exitCode, terminalState, error };
}

/** @param {any} row @param {any} tracked @param {any} inspection @param {boolean} shouldRetain @param {string} reason */
function buildOrphanWorktreeSummary(row, tracked, inspection, shouldRetain, reason) {
  const info = inspection && typeof inspection === 'object' ? inspection : {};
  return {
    isolated: true, retained: shouldRetain, cleanupPending: !shouldRetain && Boolean(tracked),
    worktreePath: tracked?.worktreePath || row.worktreePath || row.cwd,
    branch: info.branch ?? row.branchName ?? null, headSha: info.headSha ?? null,
    treeOid: info.treeOid ?? null, candidateOid: info.candidateOid ?? null, summary: info.summary ?? reason,
  };
}

/** @param {any} deps */
export function createExecutionEngine(deps) {
  const { runtime, maxConcurrency = BOT_WORKER_MAX_CONCURRENCY, customVerifyProfiles = null, deliverWake = null, onError = null } = deps;
  if (!runtime) throw new Error('createExecutionEngine requires runtime');
  /** @type {Set<string>} */
  const inFlightDispatches = new Set();

  const resolveBridge = (/** @type {any} */ override) => (
    override ?? deps.controlBridge ?? runtime.controlBridge ?? createCloudControlBridgeClient()
  );

  const resolveRunner = (/** @type {any} */ override) => (
    override ?? deps.worktreeRunner ?? runtime.worktreeRunner
    ?? createWorktreeRunner({ metaRoot: botMetaDir(runtime.dshHome), dshHome: runtime.dshHome, workStore: runtime.workStore })
  );

  /** @param {any} bot */
  const resolveBotHomeDir = (bot) => (runtime.dshHome && bot?.folder ? path.join(botsRootDir(runtime.dshHome), bot.folder) : '');

  /** Drain pending entries from `bot_wake_outbox` and wake parent bots. */
  async function drainWakeOutbox() {
    const workStore = runtime.workStore;
    if (!workStore || typeof workStore.listWakeOutbox !== 'function') return { delivered: 0, failed: 0 };
    const pending = workStore.listWakeOutbox({ status: 'pending', limit: 50 });
    let delivered = 0;
    let failed = 0;
    for (const entry of pending) {
      try {
        if (typeof deliverWake === 'function') {
          if ((await deliverWake(entry)) === false) { failed += 1; continue; }
        } else if (entry.itemUid && typeof runtime.sessionRuntime?.triggerOwedMail === 'function') {
          await runtime.sessionRuntime.triggerOwedMail();
        }
        workStore.markWakeDelivered(entry.id);
        delivered += 1;
      } catch (err) {
        failed += 1;
        workStore.markWakeAttemptFailed(entry.id, String(/** @type {any} */ (err)?.message ?? err));
      }
    }
    return { delivered, failed };
  }

  /** @param {any} params */
  async function launchWorkerChannel({ bot, spec, prepared, workId, taskId, exec, toolOptions, runWorkerTurn }) {
    if (typeof runWorkerTurn === 'function') {
      return {
        ok: true, workerSessionId: `custom-${spec.dispatchId}`,
        activeTarget: { kind: spec.workerRuntime, agentId: spec.workerAgent || 'wisle-core', agentName: spec.workerLabel, model: spec.workerModel },
        runTurn: runWorkerTurn,
      };
    }
    const caller = { bot, sessionId: spec.parentSessionId };
    const target = resolveWorkerTarget(runtime, caller, spec, toolOptions);
    if (!target.ok) return { ok: false, error: target.error };
    if (target.kind === 'acp') {
      return {
        ok: true, workerSessionId: `acp-${spec.dispatchId}`, activeTarget: target,
        /** @param {{ workerPrompt: string, effectiveCwd: string }} args */
        runTurn: ({ workerPrompt, effectiveCwd }) => runAcpWorkerTurn({
          runtime, caller, target, effectiveCwd, workerPrompt, dispatchId: spec.dispatchId, args: spec, exec,
        }),
      };
    }
    const started = await runtime.sessionRuntime.startSideChat(bot.id, {
      title: spec.title || `Worker · ${path.basename(spec.cwd)}`,
      kind: 'worker', origin: 'work', owner: BOT_OWNER_WORK,
      preset: BOT_WORKER_PRESET_ID, cwd: prepared.cwd,
      workId, dispatchId: spec.dispatchId, taskId, parentSessionId: spec.parentSessionId,
    });
    const sessionId = typeof started?.sessionId === 'string' ? started.sessionId.trim() : '';
    if (!started || started.ok === false || !sessionId) {
      return { ok: false, error: `Failed to start worker session: ${String(started?.refusal?.reason || started?.error || started?.code || 'worker_session_unavailable')}` };
    }
    return {
      ok: true, workerSessionId: sessionId, activeTarget: target,
      /** @param {{ workerPrompt: string }} args */
      runTurn: ({ workerPrompt }) => runtime.sessionRuntime.runSingleTurn(sessionId, workerPrompt, {
        botId: bot.id, sourceKind: 'dsh-bots:worker', source: { kind: 'dsh-bots:worker', dispatchId: spec.dispatchId },
      }),
    };
  }

  /** @param {any} params */
  function settleExecution(params) {
    const { bot, spec, executionId, attemptEpoch, expectedState, terminalState, passed, exitCode, turn, verify, worktree, error } = params;
    const settledAt = Date.now();
    const treeDigest = computeTreeDigest(worktree, turn);
    const receipt = Object.freeze({
      version: 1, executionId, dispatchId: spec.dispatchId, attempt: attemptEpoch,
      specDigest: params.specDigest, treeDigest, state: terminalState, passed, exitCode,
      verifyStatus: verify ? (verify.ok ? 'passed' : 'failed') : null,
      verifyExitCode: verify ? verify.exitCode : null,
      worktree, error: error ?? null, settledAt,
    });
    const itemOutcome = recordSettledItemAndDecision({
      runtime, bot, homeDir: resolveBotHomeDir(bot), spec, executionId, attemptEpoch, verify, turn, passed, worktree, receipt,
    });
    const settled = runtime.workStore.settleExecutionConditional({
      dispatchId: spec.dispatchId, attemptEpoch, expectedState: expectedState ?? ACTIVE_EXECUTION_STATES,
      terminalState, treeDigest, receipt, error: error ?? null,
      closeReason: passed ? 'task_gone' : 'start_failed', itemUid: itemOutcome.itemUid,
      wakePayload: {
        kind: 'worker_settled', executionId, dispatchId: spec.dispatchId, attempt: attemptEpoch,
        state: terminalState, passed, summary: itemOutcome.comment, receipt,
      },
      now: settledAt,
    });
    runtime.eventBus?.emit?.({ botIds: [bot.id], kinds: ['workers', 'items', 'chats'] });
    if (settled.settled) {
      ingestExecutionBrief(runtime, { bot, spec, executionId, attemptEpoch, seq: 4, state: 'final', outcome: passed ? 'succeeded' : terminalState, disposition: passed ? 'completed' : 'needs_you', summary: itemOutcome.comment, artifacts: worktree?.worktreePath ? [worktree.worktreePath] : undefined });
      void drainWakeOutbox().catch((err) => onError?.('execution_engine:wake', err, { dispatchId: spec.dispatchId }));
    }
    return { ...settled, receipt, treeDigest, decisionEntry: itemOutcome.decisionEntry, itemUid: itemOutcome.itemUid };
  }

  /** @param {any} params */
  async function runLocalWorkerLifecycle(params) {
    const { bot, spec, specDigest, executionId, attemptEpoch, prepared, launched, worktreeRunner, admissionTaskId, admissionHandle, reservationId, controlBridge } = params;
    /** @type {any} */
    let worktree = null;
    let worktreeSettled = false;
    const settleWtOnce = async () => {
      if (worktreeSettled) return worktree;
      worktreeSettled = true;
      worktree = await settleWorkerWorktree({
        isolatedWorktree: prepared.isolatedWorktree, keepWorktree: spec.keepWorktree,
        worktreeRunner, dispatchId: spec.dispatchId, effectiveCwd: prepared.cwd, onError: onError ?? undefined,
      });
      return worktree;
    };
    try {
      const turn = await launched.runTurn({
        workerPrompt: formatWorkerPrompt(spec, prepared.cwd), effectiveCwd: prepared.cwd,
        dispatchId: spec.dispatchId, sessionId: launched.workerSessionId,
      });
      if (turn?.needsYou) ingestExecutionBrief(runtime, { bot, spec, executionId, attemptEpoch, seq: 3, state: 'needs_you', decisionId: turn.decisionId || `worker:${spec.dispatchId}:${attemptEpoch}`, summary: String(turn.needsYouSummary || turn.error || turn.reply || 'Worker requires owner decision.') });
      let verify = null;
      if (turn?.ok !== false && spec.verifyCmd) {
        runtime.workStore.transitionExecutionState({ dispatchId: spec.dispatchId, attemptEpoch, expectedState: 'running', nextState: 'verifying' });
        ingestExecutionBrief(runtime, { bot, spec, executionId, attemptEpoch, seq: 2, state: 'working', summary: `Verifying worker ${spec.dispatchId} (${spec.verifyCmd})` });
        verify = await worktreeRunner.verifyWorkerResult(spec.verifyCmd, { cwd: prepared.cwd });
      }
      const evalRes = evaluateTurnOutcome(turn, verify);
      const settledWt = await settleWtOnce();
      const settledRes = settleExecution({
        bot, spec, specDigest, executionId, attemptEpoch, expectedState: ['running', 'verifying'],
        ...evalRes, turn, verify, worktree: settledWt,
      });
      await settleDualGateBudget({
        budgetService: runtime.budgetService, controlBridge, spec, executionId, attemptEpoch,
        reservationId, usage: turn?.usage ?? null, passed: evalRes.passed,
      });
      return {
        ok: evalRes.passed, state: evalRes.terminalState, exitCode: evalRes.exitCode, turn, verify,
        worktree: settledWt, receipt: settledRes.receipt, decisionEntry: settledRes.decisionEntry,
        itemUid: settledRes.itemUid, executionId, dispatchId: spec.dispatchId, attemptEpoch, sessionId: launched.workerSessionId,
      };
    } catch (err) {
      const msg = String(/** @type {any} */ (err)?.message ?? err);
      onError?.('execution_engine:lifecycle', err, { dispatchId: spec.dispatchId, executionId });
      const settledWt = await settleWtOnce();
      const settledRes = settleExecution({
        bot, spec, specDigest, executionId, attemptEpoch, expectedState: ['running', 'verifying'],
        terminalState: 'failed', passed: false, exitCode: 1,
        turn: { ok: false, error: msg }, verify: null, worktree: settledWt, error: msg,
      });
      await releaseDualGateBudget({ budgetService: runtime.budgetService, controlBridge, spec, reservationId, reason: 'worker_exception' });
      return {
        ok: false, state: 'failed', exitCode: 1, error: msg, worktree: settledWt,
        receipt: settledRes.receipt, decisionEntry: settledRes.decisionEntry,
        itemUid: settledRes.itemUid, executionId, dispatchId: spec.dispatchId, attemptEpoch, sessionId: launched.workerSessionId,
      };
    } finally {
      if (!worktreeSettled && prepared.isolatedWorktree) {
        await settleWtOnce().catch((/** @type {unknown} */ e) => onError?.('execution_engine:cleanup', e, { dispatchId: spec.dispatchId }));
      }
      safeUnregisterAdmissionTask(runtime.ctx, admissionTaskId, admissionHandle);
      inFlightDispatches.delete(spec.dispatchId);
    }
  }

  /** @param {any} params */
  async function runRemoteCarrierLifecycle(params) {
    const { bot, spec, specDigest, executionId, attemptEpoch, safeCwd, controlBridge, admissionTaskId, admissionHandle, reservationId } = params;
    try {
      const remoteRes = await executeRemoteCarrierTurn({
        spec, controlBridge, localWorkspaceRoot: safeCwd, dshHome: runtime.dshHome,
        onVerifying: () => {
          runtime.workStore.transitionExecutionState({
            dispatchId: spec.dispatchId, attemptEpoch, expectedState: 'running', nextState: 'verifying',
          });
          ingestExecutionBrief(runtime, { bot, spec, executionId, attemptEpoch, seq: 2, state: 'working', summary: `Verifying remote worker ${spec.dispatchId}` });
        },
      });
      if (remoteRes.parked) {
        const parked = parkExecutionRecord({
          workStore: runtime.workStore, eventBus: runtime.eventBus,
          dispatchId: spec.dispatchId, attemptEpoch, expectedState: ['running', 'verifying'],
          checkpoint: remoteRes.checkpoint ?? null, parkedReason: remoteRes.parkedReason || 'node_offline',
          deadlineMs: spec.parkDeadlineMs,
        });
        ingestExecutionBrief(runtime, { bot, spec, executionId, attemptEpoch, seq: 3, state: 'needs_you', decisionId: `parked:${spec.dispatchId}:${attemptEpoch}`, disposition: 'parked', summary: `Remote execution ${spec.dispatchId} parked (${remoteRes.parkedReason || 'node_offline'})` });
        return {
          ok: true, parked: true, state: 'parked', exitCode: null,
          parkedReason: remoteRes.parkedReason || 'node_offline', deadline: parked.deadline,
          executionId, dispatchId: spec.dispatchId, attemptEpoch, sessionId: `remote-${spec.machineKind}-${spec.dispatchId}`,
        };
      }
      const evalRes = evaluateTurnOutcome(remoteRes.turn, remoteRes.verify);
      const settledRes = settleExecution({
        bot, spec, specDigest, executionId, attemptEpoch, expectedState: ['running', 'verifying'],
        ...evalRes, turn: remoteRes.turn, verify: remoteRes.verify, worktree: remoteRes.worktree,
      });
      await settleDualGateBudget({
        budgetService: runtime.budgetService, controlBridge, spec, executionId, attemptEpoch,
        reservationId, usage: remoteRes.usage ?? null, passed: evalRes.passed,
      });
      return {
        ok: evalRes.passed, state: evalRes.terminalState, exitCode: evalRes.exitCode,
        code: remoteRes.code ?? undefined, diffVerdict: remoteRes.diffVerdict ?? undefined,
        turn: remoteRes.turn, verify: remoteRes.verify, worktree: remoteRes.worktree,
        receipt: settledRes.receipt, decisionEntry: settledRes.decisionEntry,
        itemUid: settledRes.itemUid, executionId, dispatchId: spec.dispatchId, attemptEpoch,
        sessionId: `remote-${spec.machineKind}-${spec.dispatchId}`,
      };
    } catch (err) {
      const msg = String(/** @type {any} */ (err)?.message ?? err);
      onError?.('execution_engine:remote', err, { dispatchId: spec.dispatchId, executionId });
      const settledRes = settleExecution({
        bot, spec, specDigest, executionId, attemptEpoch, expectedState: ['running', 'verifying'],
        terminalState: 'failed', passed: false, exitCode: 1,
        turn: { ok: false, error: msg }, verify: null, worktree: null, error: msg,
      });
      await releaseDualGateBudget({ budgetService: runtime.budgetService, controlBridge, spec, reservationId, reason: 'remote_exception' });
      return {
        ok: false, state: 'failed', exitCode: 1, error: msg,
        receipt: settledRes.receipt, decisionEntry: settledRes.decisionEntry,
        itemUid: settledRes.itemUid, executionId, dispatchId: spec.dispatchId, attemptEpoch,
        sessionId: `remote-${spec.machineKind}-${spec.dispatchId}`,
      };
    } finally {
      safeUnregisterAdmissionTask(runtime.ctx, admissionTaskId, admissionHandle);
      inFlightDispatches.delete(spec.dispatchId);
    }
  }

  /** @param {any} params */
  async function prepareAndLaunchLocal(params) {
    const { bot, spec, specDigest, executionId, attemptEpoch, work, safeCwd, worktreeRunner, options, admissionTaskId, reservationId, controlBridge } = params;
    /** @type {any} */
    let admissionHandle = null;
    /** @type {any} */
    let prepared = null;
    const abortFail = async (/** @type {string} */ errMsg) => {
      if (prepared?.isolatedWorktree) {
        await worktreeRunner.cleanupWorktree(spec.dispatchId).catch((/** @type {unknown} */ e) => onError?.('execution_engine:rollback', e, { dispatchId: spec.dispatchId }));
      }
      safeUnregisterAdmissionTask(runtime.ctx, admissionTaskId, admissionHandle);
      settleExecution({
        bot, spec, specDigest, executionId, attemptEpoch,
        expectedState: ['queued', 'preparing', 'running', 'verifying'],
        terminalState: 'failed', passed: false, exitCode: 1,
        turn: { ok: false, error: errMsg }, verify: null,
        worktree: prepared ? { isolated: prepared.isolatedWorktree, retained: false, cleaned: true, worktreePath: prepared.cwd } : null,
        error: errMsg,
      });
      await releaseDualGateBudget({ budgetService: runtime.budgetService, controlBridge, spec, reservationId, reason: 'launch_failed' });
    };
    try {
      admissionHandle = safeRegisterAdmissionTask(runtime.ctx, admissionTaskId, {
        kind: 'bot-worker', label: spec.title || `Worker · ${path.basename(safeCwd)}`,
        detail: `${bot.name} (${spec.workerLabel})`, owner: bot.id,
      });
      runtime.workStore.transitionExecutionState({ dispatchId: spec.dispatchId, attemptEpoch, expectedState: 'queued', nextState: 'preparing' });
      prepared = await worktreeRunner.prepareWorkerCwd({
        botId: bot.id, cwd: safeCwd, dispatchId: spec.dispatchId, executionId,
        useWorktree: spec.useWorktree, into: spec.into, baseRef: spec.baseRef || undefined,
        branchName: spec.branchName || undefined, skipQuotaCheck: true,
      });
    } catch (err) {
      await abortFail(String(/** @type {any} */ (err)?.message ?? err));
      throw err;
    }
    const launched = await launchWorkerChannel({
      bot, spec, prepared, workId: work.id, taskId: work.taskId,
      exec: options.exec, toolOptions: options.toolOptions, runWorkerTurn: options.runWorkerTurn,
    });
    if (!launched.ok) {
      await abortFail(launched.error || 'worker_launch_failed');
      throw Object.assign(new Error(launched.error || 'worker_launch_failed'), { code: 'worker_launch_failed' });
    }
    return { admissionHandle, prepared, launched };
  }

  /** @param {any} params */
  function formatSubmitResponse({ spec, specDigest, executionId, attemptEpoch, work, prepared, launched, outcome, reservationId }) {
    const base = {
      ok: true, idempotent: false, executionId, dispatchId: spec.dispatchId,
      requestId: spec.requestId ?? null, attemptEpoch, specDigest, work,
      machineKind: spec.machineKind, machineId: spec.machineId ?? null, machineSize: spec.machineSize ?? null,
      intoMode: spec.into, budgetReservationId: reservationId ?? null,
      sessionId: launched.workerSessionId, preset: BOT_WORKER_PRESET_ID,
      workerRuntime: launched.activeTarget.kind, workerAgent: launched.activeTarget.agentId,
      workerAgentName: launched.activeTarget.agentName, workerModel: launched.activeTarget.model,
      cwd: prepared.cwd, isolatedWorktree: prepared.isolatedWorktree, branchName: prepared.branchName ?? null,
    };
    if (!outcome) {
      const policy = spec.keepWorktree === true ? 'keep' : (spec.keepWorktree === false ? 'discard' : 'keep-if-changed');
      return { ...base, worktreeRetentionPolicy: policy };
    }
    if (outcome.parked) {
      return { ...base, parked: true, state: 'parked', parkedReason: outcome.parkedReason, deadline: outcome.deadline };
    }
    const wt = outcome.worktree ?? null;
    return {
      ...base, worktreeRetained: Boolean(wt?.retained), worktreePath: wt?.retained ? wt.worktreePath : null,
      worktree: wt, completed: true, state: outcome.state, passed: outcome.ok, exitCode: outcome.exitCode,
      ...(outcome.code ? { code: outcome.code } : {}),
      ...(outcome.diffVerdict ? { diffVerdict: outcome.diffVerdict } : {}),
      verify: outcome.verify ?? null, receipt: outcome.receipt, decisionEntry: outcome.decisionEntry ?? null,
    };
  }

  /** @param {any} reserved */
  function formatIdempotentSubmitResponse(reserved) {
    const ex = reserved.execution;
    return {
      ok: true, idempotent: true, executionId: ex.executionId, dispatchId: ex.dispatchId,
      requestId: ex.requestId ?? null, attemptEpoch: ex.attemptEpoch, specDigest: ex.specDigest,
      machineKind: ex.machineKind, machineId: ex.machineId, machineSize: ex.machineSize,
      intoMode: ex.intoMode, budgetReservationId: ex.budgetReservationId,
      execution: ex, work: reserved.work, cwd: ex.cwd,
      isolatedWorktree: ex.isolatedWorktree, receipt: ex.receipt ?? null,
    };
  }

  /** @param {any} spec @param {any} bot */
  function safeLinkStartedWorker(spec, bot) {
    if (!spec.itemUid || typeof runtime.itemsStore?.linkStartedWorker !== 'function') return;
    try { runtime.itemsStore.linkStartedWorker(spec.itemUid, spec.dispatchId, { chatId: spec.parentSessionId, botId: bot.id }); }
    catch { /* Item may already be linked or closed. */ }
  }

  /** @param {any} params */
  async function dispatchRemoteExecution({ bot, spec, specDigest, executionId, attemptEpoch, work, safeCwd, controlBridge, admissionTaskId, reservationId, awaitCompletion }) {
    const admissionHandle = safeRegisterAdmissionTask(runtime.ctx, admissionTaskId, {
      kind: 'bot-worker', label: spec.title || `Remote Worker · ${spec.machineKind}`,
      detail: `${bot.name} (${spec.machineRef || spec.machineKind})`, owner: bot.id,
    });
    runtime.workStore.transitionExecutionState({ dispatchId: spec.dispatchId, attemptEpoch, expectedState: 'queued', nextState: 'preparing' });
    const remoteSessionId = `remote-${spec.machineKind}-${spec.dispatchId}`;
    runtime.workStore.transitionExecutionState({
      dispatchId: spec.dispatchId, attemptEpoch, expectedState: 'preparing', nextState: 'running',
      patch: { workerSessionId: remoteSessionId, cwd: safeCwd, isolatedWorktree: spec.useWorktree },
    });
    safeLinkStartedWorker(spec, bot);
    ingestExecutionBrief(runtime, { bot, spec, executionId, attemptEpoch, seq: 1, state: 'working', summary: `Remote worker ${spec.dispatchId} running on ${spec.machineKind}` });
    runtime.eventBus?.emit?.({ botIds: [bot.id], kinds: ['workers', 'items', 'chats'] });
    const prepared = { cwd: safeCwd, isolatedWorktree: spec.useWorktree, branchName: spec.branchName ?? null };
    const launched = {
      workerSessionId: remoteSessionId,
      activeTarget: { kind: spec.machineKind, agentId: spec.machineRef || spec.machineKind, agentName: spec.machineRef || spec.machineKind, model: spec.workerModel },
    };
    const lifecycle = runRemoteCarrierLifecycle({
      bot, spec, specDigest, executionId, attemptEpoch, safeCwd, controlBridge,
      admissionTaskId, admissionHandle, reservationId,
    });
    if (awaitCompletion) {
      const outcome = await lifecycle;
      return formatSubmitResponse({ spec, specDigest, executionId, attemptEpoch, work, prepared, launched, outcome, reservationId });
    }
    lifecycle.then(undefined, (err) => onError?.('execution_engine:remote-async', err, { dispatchId: spec.dispatchId }));
    return formatSubmitResponse({ spec, specDigest, executionId, attemptEpoch, work, prepared, launched, outcome: null, reservationId });
  }

  /** @param {any} botId @param {string | null} requestId @param {string} specDigest */
  function lookupExistingByRequestId(botId, requestId, specDigest) {
    if (!requestId || typeof runtime.workStore.getExecutionByRequestId !== 'function') return null;
    const existing = runtime.workStore.getExecutionByRequestId(botId, requestId);
    if (!existing) return null;
    if (existing.specDigest !== specDigest) {
      throw Object.assign(new Error(`requestId "${requestId}" already bound to a different execution specDigest`), {
        code: 'request_id_conflict', requestId, existingDispatchId: existing.dispatchId,
      });
    }
    return formatIdempotentSubmitResponse({
      execution: existing, work: runtime.workStore.getWorkByDispatch?.(existing.dispatchId) ?? null,
    });
  }

  /** @param {any} params */
  async function reserveExecutionOrRollbackBudget({ bot, fullSpec, specDigest, safeCwd, isRemote, budgetGate, controlBridge }) {
    const plannedWtPath = (!isRemote && fullSpec.useWorktree) ? resolveWorktreePath(botMetaDir(runtime.dshHome), fullSpec.dispatchId) : null;
    const plannedBranch = (!isRemote && fullSpec.useWorktree) ? (fullSpec.branchName || `bot/${fullSpec.dispatchId}`) : null;
    try {
      return runtime.workStore.reserveExecutionAtomic({
        dispatchId: fullSpec.dispatchId, requestId: fullSpec.requestId, botId: bot.id,
        parentSessionId: fullSpec.parentSessionId, itemUid: fullSpec.itemUid,
        specDigest, spec: fullSpec, cwd: plannedWtPath || safeCwd, originalCwd: safeCwd,
        isolatedWorktree: !isRemote && fullSpec.useWorktree, worktreePath: plannedWtPath, branchName: plannedBranch,
        machineKind: fullSpec.machineKind, machineId: fullSpec.machineId, machineSize: fullSpec.machineSize,
        intoMode: fullSpec.into, budgetReservationId: budgetGate.reservationId, maxConcurrency,
      });
    } catch (err) {
      if (budgetGate.reserved && !budgetGate.idempotent) {
        await releaseDualGateBudget({ budgetService: runtime.budgetService, controlBridge, spec: fullSpec, reservationId: budgetGate.reservationId, reason: 'reserve_execution_failed' });
      }
      throw err;
    }
  }

  /** @param {any} params */
  async function dispatchLocalExecution({ bot, spec, specDigest, executionId, attemptEpoch, work, safeCwd, worktreeRunner, options, admissionTaskId, reservationId, controlBridge, awaitCompletion }) {
    let launchedBundle;
    try {
      launchedBundle = await prepareAndLaunchLocal({
        bot, spec, specDigest, executionId, attemptEpoch, work, safeCwd, worktreeRunner,
        options, admissionTaskId, reservationId, controlBridge,
      });
    } catch (err) {
      inFlightDispatches.delete(spec.dispatchId);
      throw err;
    }
    const { admissionHandle, prepared, launched } = launchedBundle;
    runtime.workStore.transitionExecutionState({
      dispatchId: spec.dispatchId, attemptEpoch, expectedState: 'preparing', nextState: 'running',
      patch: {
        workerSessionId: launched.workerSessionId, cwd: prepared.cwd, isolatedWorktree: prepared.isolatedWorktree,
        repoRoot: prepared.repoRoot, worktreePath: prepared.worktreePath, branchName: prepared.branchName, baseSha: prepared.baseSha,
      },
    });
    safeLinkStartedWorker(spec, bot);
    ingestExecutionBrief(runtime, { bot, spec, executionId, attemptEpoch, seq: 1, state: 'working', summary: `Worker ${spec.dispatchId} running in ${prepared.cwd}` });
    runtime.eventBus?.emit?.({ botIds: [bot.id], kinds: ['workers', 'items', 'chats'] });

    const lifecycle = runLocalWorkerLifecycle({
      bot, spec, specDigest, executionId, attemptEpoch, prepared, launched, worktreeRunner,
      admissionTaskId, admissionHandle, reservationId, controlBridge,
    });
    if (awaitCompletion) {
      const outcome = await lifecycle;
      return formatSubmitResponse({ spec, specDigest, executionId, attemptEpoch, work, prepared, launched, outcome, reservationId });
    }
    lifecycle.then(undefined, (err) => onError?.('execution_engine:async', err, { dispatchId: spec.dispatchId }));
    return formatSubmitResponse({ spec, specDigest, executionId, attemptEpoch, work, prepared, launched, outcome: null, reservationId });
  }

  /**
   * Single execution submission entry point across all four machine carriers.
   * @param {any} rawSpec
   * @param {Record<string, any>} [options]
   */
  async function submitExecution(rawSpec, options = {}) {
    const { spec, specDigest } = validateExecutionSpec(rawSpec, {
      allowCustomVerifyCmd: options.allowCustomVerifyCmd === true, customVerifyProfiles,
    });
    const fullSpec = { ...spec, createTrackingItem: Boolean(options.createTrackingItem ?? rawSpec?.createTrackingItem) };
    const bot = runtime.botsStore?.getBot?.(spec.botId);
    if (!bot) throw Object.assign(new Error(`Bot not found: ${spec.botId}`), { code: 'bot_not_found' });

    const worktreeRunner = resolveRunner(options.worktreeRunner);
    const controlBridge = resolveBridge(options.controlBridge);
    const isRemote = spec.machineKind !== 'local';
    const safeCwd = (!isRemote || spec.machineKind === 'cloud') ? worktreeRunner.validateWorkerCwd(spec.cwd) : spec.cwd;

    const existingReplay = lookupExistingByRequestId(bot.id, spec.requestId, specDigest);
    if (existingReplay) return existingReplay;

    const budgetGate = await reserveDualGateBudget({ budgetService: runtime.budgetService, controlBridge, spec: fullSpec });
    const reserved = await reserveExecutionOrRollbackBudget({ bot, fullSpec, specDigest, safeCwd, isRemote, budgetGate, controlBridge });
    if (reserved.idempotent) {
      if (budgetGate.reserved && !budgetGate.idempotent && reserved.execution.dispatchId !== spec.dispatchId) {
        await releaseDualGateBudget({ budgetService: runtime.budgetService, controlBridge, spec: fullSpec, reservationId: budgetGate.reservationId, reason: 'idempotent_replay' });
      }
      return formatIdempotentSubmitResponse(reserved);
    }

    const { execution, work } = reserved;
    const dispatchArgs = {
      bot, spec: fullSpec, specDigest, executionId: execution.executionId, attemptEpoch: execution.attemptEpoch,
      work, safeCwd, worktreeRunner, options, controlBridge, admissionTaskId: `bot-exec:${spec.dispatchId}`,
      reservationId: budgetGate.reservationId, awaitCompletion: options.awaitCompletion === true || rawSpec?.awaitCompletion === true,
    };
    inFlightDispatches.add(spec.dispatchId);
    return isRemote ? dispatchRemoteExecution(dispatchArgs) : dispatchLocalExecution(dispatchArgs);
  }

  /** @param {any} row @param {any} worktreeRunner @param {string} reason */
  async function reconcileOrphanWorktree(row, worktreeRunner, reason) {
    const tracked = runtime.workStore?.getWorktreeRecord?.(row.dispatchId) ?? null;
    if (!row.isolatedWorktree && !tracked) return null;
    const inspectFn = worktreeRunner?.inspectWorktreeChanges;
    const inspection = typeof inspectFn === 'function'
      ? await inspectFn(row.dispatchId).catch(() => ({ exists: false, hasChanges: false, inspectionError: reason }))
      : { exists: false, hasChanges: false, inspectionError: null };
    const shouldRetain = Boolean(inspection.hasChanges || (inspection.inspectionError && inspection.exists));
    if (shouldRetain) worktreeRunner?.markWorktreeRetained?.(row.dispatchId);
    else if (tracked) runtime.workStore?.markWorktreeCleanupPending?.(row.dispatchId, reason);
    return buildOrphanWorktreeSummary(row, tracked, inspection, shouldRetain, reason);
  }

  /** @param {{ now?: number, reason?: string }} [recoveryOpts] */
  async function recoverOrphanedExecutions(recoveryOpts = {}) {
    const workStore = runtime.workStore;
    if (!workStore || typeof workStore.listExecutions !== 'function') {
      return { ok: true, recoveredCount: 0, recoveredDispatchIds: [], skippedInFlight: 0 };
    }
    const now = Number.isFinite(recoveryOpts.now) ? Number(recoveryOpts.now) : Date.now();
    const reason = typeof recoveryOpts.reason === 'string' && recoveryOpts.reason.trim() ? recoveryOpts.reason.trim() : 'host_restarted';
    const active = workStore.listExecutions({ activeOnly: true, limit: 500 });
    const worktreeRunner = resolveRunner(null);
    /** @type {string[]} */
    const recoveredDispatchIds = [];
    /** @type {Set<string>} */
    const affectedBots = new Set();
    let skippedInFlight = 0;

    for (const row of active) {
      if (inFlightDispatches.has(row.dispatchId)) { skippedInFlight += 1; continue; }
      const worktree = await reconcileOrphanWorktree(row, worktreeRunner, reason);
      const treeDigest = computeTreeDigest(worktree, { ok: false, error: reason });
      const receipt = Object.freeze({
        version: 1, executionId: row.executionId, dispatchId: row.dispatchId, attempt: row.attemptEpoch,
        specDigest: row.specDigest, treeDigest, state: 'failed', passed: false, exitCode: 1,
        verifyStatus: null, verifyExitCode: null, worktree, error: reason, recovered: true, settledAt: now,
      });
      const settled = workStore.settleExecutionConditional({
        dispatchId: row.dispatchId, attemptEpoch: row.attemptEpoch, expectedState: ACTIVE_EXECUTION_STATES,
        terminalState: 'failed', treeDigest, receipt, error: reason, closeReason: 'task_gone', itemUid: row.itemUid,
        wakePayload: {
          kind: 'worker_settled', executionId: row.executionId, dispatchId: row.dispatchId, attempt: row.attemptEpoch,
          state: 'failed', passed: false, recovered: true, reason, summary: `Worker ${row.dispatchId} interrupted (${reason}).`, receipt,
        },
        now,
      });
      if (settled.settled) {
        recoveredDispatchIds.push(row.dispatchId);
        affectedBots.add(row.botId);
        runtime.budgetService?.releaseDispatchBudget?.({ dispatchId: row.dispatchId, at: now });
        if (row.itemUid && typeof runtime.itemsStore?.recordWorkerReceipt === 'function') {
          try {
            runtime.itemsStore.recordWorkerReceipt(row.itemUid, {
              dispatchId: row.dispatchId, executionId: row.executionId, attemptEpoch: row.attemptEpoch,
              status: 'needs_you', text: `Worker \`${row.dispatchId}\` interrupted (${reason}).`, receipt,
            });
          } catch { /* Item may already be closed/deleted. */ }
        }
      }
    }
    if (affectedBots.size > 0) {
      runtime.eventBus?.emit?.({ botIds: [...affectedBots], kinds: ['workers', 'items', 'chats'] });
    }
    return { ok: true, recoveredCount: recoveredDispatchIds.length, recoveredDispatchIds, skippedInFlight };
  }

  /** Report active executions for `botsTaskControl.inspect()`. */
  function inspectActiveExecutions() {
    const active = runtime.workStore?.listExecutions?.({ activeOnly: true, includeParked: true, limit: 200 }) ?? [];
    return active.map((/** @type {any} */ row) => ({
      kind: 'bot-worker', id: `bot-exec:${row.dispatchId}`, executionId: row.executionId,
      dispatchId: row.dispatchId, botId: row.botId, state: row.state,
      machineKind: row.machineKind, detail: `${row.state} (${row.cwd})`,
    }));
  }

  return {
    submitExecution,
    drainWakeOutbox,
    recoverOrphanedExecutions,
    inspectActiveExecutions,
    parkExecution: (/** @type {any} */ params) => parkExecutionRecord({ workStore: runtime.workStore, eventBus: runtime.eventBus, ...params }),
    resumeParkedExecution: (/** @type {any} */ params) => resumeParked({
      workStore: runtime.workStore, budgetService: runtime.budgetService, itemsStore: runtime.itemsStore,
      eventBus: runtime.eventBus, controlBridge: resolveBridge(params?.controlBridge), ...params,
    }),
    reapExpiredParkedExecutions: (/** @type {any} */ params = {}) => reapExpiredParked({
      workStore: runtime.workStore, budgetService: runtime.budgetService, itemsStore: runtime.itemsStore,
      eventBus: runtime.eventBus, controlBridge: resolveBridge(params?.controlBridge), ...params,
    }),
    settleExecutionConditional: (/** @type {any} */ params) => runtime.workStore.settleExecutionConditional(params),
    getExecutionByDispatch: (/** @type {string} */ dispatchId) => runtime.workStore.getExecutionByDispatch(dispatchId),
    listExecutions: (/** @type {any} */ opts) => runtime.workStore.listExecutions(opts),
  };
}
