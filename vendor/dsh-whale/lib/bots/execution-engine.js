/**
 * Unified Execution Engine for Whale Bots (`submitExecution`).
 *
 * Guarantees:
 * - Single-transaction idempotent reservation by `dispatchId` + atomic per-bot quota check
 * - Persisted `botId`, `parentSessionId`, `attemptEpoch`, frozen `specDigest`, branch/worktree ownership
 * - Strict worktree isolation (fail-closed on non-Git / unborn repos when `into === 'new-worktree'`)
 * - Safe long-lived task registration/unregistration with `desktopTaskAdmission`
 * - Conditional settlement by `(dispatchId, attemptEpoch, expectedState)` committing immutable receipt
 *   (`executionId + attempt + specDigest + treeDigest`), releasing quota, refreshing item `lastActivityAt`,
 *   and enqueuing persistent parent-Bot wake entries into `bot_wake_outbox`.
 */
import crypto from 'node:crypto';
import path from 'node:path';
import { parseAndValidateVerifyCommand } from 'dsh-shared/verify-command';
import { BOT_WORKER_MAX_CONCURRENCY } from '../../src/shared/bot-types.js';
import { BOT_WORKER_PRESET_ID } from '../preset.js';
import { resolveWorkerTarget, runAcpWorkerTurn } from './acp-worker-bridge.js';
import { appendDecisionTsv, botMetaDir, botsRootDir, resolveWorktreePath } from './fs-home.js';
import { BOT_OWNER_WORK } from './session-runtime.js';
import { ACTIVE_EXECUTION_STATES } from './work-store-executions.js';
import {
  createWorktreeRunner,
  formatWorkerOutcomeComment,
  formatWorkerPrompt,
  settleWorkerWorktree,
} from './worktree-runner.js';

export const EXECUTION_SPEC_VERSION = 1;
export const VALID_INTO_MODES = Object.freeze(['new-worktree', 'shared', 'direct']);
const VERIFY_PROFILE_ID_RE = /^[a-zA-Z0-9._:-]{1,64}$/u;

/** Built-in allowlisted verification profiles (no freeform model-injected shell). */
export const BUILTIN_VERIFY_PROFILES = Object.freeze({
  'node-version': 'node --version',
  'npm-test': 'npm test',
  'npm-check': 'npm run check',
  'npm-lint': 'npm run lint',
  'npm-typecheck': 'npm run typecheck',
  'pytest': 'pytest',
  'go-test': 'go test ./...',
  'cargo-test': 'cargo test',
});

/** @param {unknown} value @returns {unknown} */
function canonicalizeValue(value) {
  if (value === null || typeof value !== 'object') return value;
  if (Array.isArray(value)) return value.map(canonicalizeValue);
  /** @type {Record<string, unknown>} */
  const sorted = {};
  for (const key of Object.keys(value).sort()) {
    const v = /** @type {Record<string, unknown>} */ (value)[key];
    if (v !== undefined) sorted[key] = canonicalizeValue(v);
  }
  return sorted;
}

/** @param {Record<string, any>} spec */
export function computeSpecDigest(spec) {
  const payload = JSON.stringify(canonicalizeValue(spec));
  return `sha256:${crypto.createHash('sha256').update(payload).digest('hex')}`;
}

/**
 * Resolve an allowlisted verification profile ID into a validated command string.
 * @param {string | null | undefined} profileId
 * @param {Record<string, string> | null} [customProfiles]
 */
export function resolveVerifyProfileCommand(profileId, customProfiles = null) {
  const id = typeof profileId === 'string' ? profileId.trim() : '';
  if (!id) return null;
  if (!VERIFY_PROFILE_ID_RE.test(id)) {
    throw Object.assign(new Error(`Invalid verifyProfileId: ${id}`), { code: 'invalid_verify_profile' });
  }
  const map = /** @type {Record<string, string>} */ ({ ...BUILTIN_VERIFY_PROFILES, ...(customProfiles ?? {}) });
  const cmd = typeof map[id] === 'string' ? map[id].trim() : '';
  if (!cmd) {
    throw Object.assign(new Error(`Unknown verifyProfileId: ${id}`), { code: 'unknown_verify_profile' });
  }
  const checked = parseAndValidateVerifyCommand(cmd);
  if (!checked.ok) {
    throw Object.assign(new Error(checked.error || `Unsafe verify profile command for ${id}`), { code: 'invalid_verify_profile' });
  }
  return cmd;
}

/** @param {unknown} rawInto @param {unknown} rawUseWorktree */
function resolveIntoMode(rawInto, rawUseWorktree) {
  const intoStr = typeof rawInto === 'string' ? rawInto.trim() : '';
  if (intoStr) {
    if (!VALID_INTO_MODES.includes(intoStr)) {
      throw Object.assign(new Error(`Invalid execution 'into' mode: ${intoStr}`), { code: 'invalid_argument' });
    }
    return /** @type {'new-worktree' | 'shared' | 'direct'} */ (intoStr);
  }
  return rawUseWorktree === false ? 'direct' : 'new-worktree';
}

/**
/** @param {unknown} v */
const optTrimmedStr = (v) => (typeof v === 'string' && v.trim() ? v.trim() : null);

/** @param {any} raw @param {any} options */
function resolveSpecVerifyCommand(raw, options) {
  const rawVerifyCmd = optTrimmedStr(raw.verifyCmd) ?? '';
  if (rawVerifyCmd && options.allowCustomVerifyCmd !== true) {
    throw Object.assign(
      new Error('Freeform verifyCmd is not allowed without explicit authorization; use verifyProfileId instead.'),
      { code: 'unauthorized_verify_cmd' },
    );
  }
  if (rawVerifyCmd) {
    const check = parseAndValidateVerifyCommand(rawVerifyCmd);
    if (!check.ok) throw Object.assign(new Error(check.error || 'Invalid verifyCmd'), { code: 'invalid_verify_cmd' });
  }
  const verifyProfileId = optTrimmedStr(raw.verifyProfileId);
  const profileCmd = verifyProfileId ? resolveVerifyProfileCommand(verifyProfileId, options.customVerifyProfiles) : null;
  return { verifyProfileId, verifyCmd: rawVerifyCmd || profileCmd || null };
}

/** @param {any} raw */
function resolveSpecWorkerIdentity(raw) {
  const workerAgent = optTrimmedStr(raw.workerAgent);
  const workerRuntime = raw.workerRuntime === 'acp' || (workerAgent && workerAgent.toLowerCase() !== 'wisle-core') ? 'acp' : 'native';
  return {
    workerAgent,
    workerRuntime,
    workerModel: optTrimmedStr(raw.workerModel),
    workerLabel: optTrimmedStr(raw.workerLabel) || workerAgent || 'Wisle Core',
  };
}

/**
 * Validate and freeze a versioned `ExecutionSpec`.
 * Rejects freeform `verifyCmd` unless `options.allowCustomVerifyCmd === true`.
 * @param {any} raw
 * @param {{ allowCustomVerifyCmd?: boolean, customVerifyProfiles?: Record<string, string> | null }} [options]
 */
export function validateExecutionSpec(raw, options = {}) {
  if (!raw || typeof raw !== 'object') {
    throw Object.assign(new Error('ExecutionSpec must be an object'), { code: 'invalid_argument' });
  }
  const version = raw.version ?? EXECUTION_SPEC_VERSION;
  if (version !== EXECUTION_SPEC_VERSION) {
    throw Object.assign(new Error(`Unsupported ExecutionSpec version: ${version}`), { code: 'invalid_argument' });
  }
  const botId = optTrimmedStr(raw.botId) ?? '';
  const parentSessionId = optTrimmedStr(raw.parentSessionId) ?? '';
  const cwd = optTrimmedStr(raw.cwd) ?? '';
  const prompt = optTrimmedStr(raw.prompt) ?? optTrimmedStr(raw.task) ?? '';
  if (!botId || !parentSessionId || !cwd || !prompt) {
    throw Object.assign(new Error('ExecutionSpec requires botId, parentSessionId, cwd, and prompt'), { code: 'invalid_argument' });
  }
  const into = resolveIntoMode(raw.into, raw.useWorktree);
  const { verifyProfileId, verifyCmd } = resolveSpecVerifyCommand(raw, options);
  const worker = resolveSpecWorkerIdentity(raw);
  const keepWorktree = typeof raw.keepWorktree === 'boolean' ? raw.keepWorktree : undefined;

  const frozen = Object.freeze({
    version: EXECUTION_SPEC_VERSION,
    dispatchId: optTrimmedStr(raw.dispatchId) || `disp-${crypto.randomUUID().slice(0, 12)}`,
    botId, parentSessionId, cwd, into, useWorktree: into === 'new-worktree', prompt,
    title: optTrimmedStr(raw.title), doneMeans: optTrimmedStr(raw.doneMeans),
    ...worker, verifyProfileId, verifyCmd,
    itemUid: optTrimmedStr(raw.itemUid), keepWorktree,
    baseRef: optTrimmedStr(raw.baseRef), branchName: optTrimmedStr(raw.branchName),
  });
  return { spec: frozen, specDigest: computeSpecDigest(frozen) };
}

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
  if (!admission || typeof admission.registerTask !== 'function') return null;
  return admission.registerTask(taskId, meta);
}

/** @param {any} ctx @param {string} taskId @param {any} handle */
function safeUnregisterAdmissionTask(ctx, taskId, handle) {
  try {
    if (typeof handle?.unregister === 'function') { handle.unregister(); return; }
    const admission = ctx?.get?.('desktopTaskAdmission');
    admission?.unregisterTask?.(taskId);
  } catch {
    /* Best-effort task unregistration. */
  }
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
  } catch {
    return null;
  }
}

/** @param {any} params */
function maybeAppendSettlementDecision({ homeDir, targetItemUid, bot, spec, verify, turn, passed, worktree }) {
  if (!targetItemUid || !homeDir) return null;
  const turnOk = turn?.ok !== false;
  const evidence = verify
    ? `cmd=${spec.verifyCmd} exit=${verify.exitCode} ${verify.tail || '(no output)'}`
    : (turnOk ? String(turn?.reply || 'worker turn completed').slice(0, 400) : `turn_error=${turn?.error || 'worker_turn_failed'}`);
  const notesParts = [spec.doneMeans ? String(spec.doneMeans).slice(0, 220) : ''];
  if (worktree?.retained && worktree.worktreePath) notesParts.push(`worktree=${worktree.worktreePath}`);
  try {
    return appendDecisionTsv(homeDir, targetItemUid, {
      actor: `worker:${spec.dispatchId}`, phase: spec.verifyCmd ? 'verify' : 'execute',
      decision: passed ? 'verified' : 'failed',
      evidence: evidence.slice(0, 500), notes: notesParts.filter(Boolean).join(' | ').slice(0, 300),
    }, { botId: bot.id }).entry;
  } catch {
    return null;
  }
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
    } catch {
      /* Preserve settlement even if item was deleted/closed concurrently. */
    }
  }
  return { itemUid: targetItemUid, decisionEntry, comment };
}

/**
 * Create the unified Execution Engine bound to a Bots runtime.
 * @param {{
 *   runtime: any,
 *   worktreeRunner?: any,
 *   maxConcurrency?: number,
 *   customVerifyProfiles?: Record<string, string> | null,
 *   deliverWake?: (entry: any) => Promise<boolean | void>,
 *   onError?: (tag: string, err: unknown, meta?: Record<string, any>) => void,
 * }} deps
 */
export function createExecutionEngine(deps) {
  const { runtime, maxConcurrency = BOT_WORKER_MAX_CONCURRENCY, customVerifyProfiles = null, deliverWake = null, onError = null } = deps;
  if (!runtime) throw new Error('createExecutionEngine requires runtime');
  /** @type {Set<string>} */
  const inFlightDispatches = new Set();

  const resolveRunner = (/** @type {any} */ override) => {
    if (override) return override;
    if (deps.worktreeRunner) return deps.worktreeRunner;
    if (runtime.worktreeRunner) return runtime.worktreeRunner;
    return createWorktreeRunner({ metaRoot: botMetaDir(runtime.dshHome), dshHome: runtime.dshHome, workStore: runtime.workStore });
  };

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
          const ok = await deliverWake(entry);
          if (ok === false) { failed += 1; continue; }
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
        ok: true,
        workerSessionId: `custom-${spec.dispatchId}`,
        activeTarget: { kind: spec.workerRuntime, agentId: spec.workerAgent || 'wisle-core', agentName: spec.workerLabel, model: spec.workerModel },
        runTurn: runWorkerTurn,
      };
    }
    const caller = { bot, sessionId: spec.parentSessionId };
    const target = resolveWorkerTarget(runtime, caller, spec, toolOptions);
    if (!target.ok) return { ok: false, error: target.error };
    if (target.kind === 'acp') {
      return {
        ok: true,
        workerSessionId: `acp-${spec.dispatchId}`,
        activeTarget: target,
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
      const reason = String(started?.refusal?.reason || started?.error || started?.code || 'worker_session_unavailable');
      return { ok: false, error: `Failed to start worker session: ${reason}` };
    }
    return {
      ok: true,
      workerSessionId: sessionId,
      activeTarget: target,
      /** @param {{ workerPrompt: string }} args */
      runTurn: ({ workerPrompt }) => runtime.sessionRuntime.runSingleTurn(sessionId, workerPrompt, {
        botId: bot.id, sourceKind: 'dsh-bots:worker', source: { kind: 'dsh-bots:worker', dispatchId: spec.dispatchId },
      }),
    };
  }

  /**
   * Conditional settlement: commits terminal state + immutable receipt, releases quota,
   * records item receipt, and enqueues persistent wake outbox entry.
   * @param {any} params
   */
  function settleExecution(params) {
    const { bot, spec, executionId, attemptEpoch, expectedState, terminalState, passed, exitCode, turn, verify, worktree, error } = params;
    const settledAt = Date.now();
    const treeDigest = computeTreeDigest(worktree, turn);
    const receipt = Object.freeze({
      version: 1,
      executionId,
      dispatchId: spec.dispatchId,
      attempt: attemptEpoch,
      specDigest: params.specDigest,
      treeDigest,
      state: terminalState,
      passed,
      exitCode,
      verifyStatus: verify ? (verify.ok ? 'passed' : 'failed') : null,
      verifyExitCode: verify ? verify.exitCode : null,
      worktree,
      error: error ?? null,
      settledAt,
    });

    const itemOutcome = recordSettledItemAndDecision({
      runtime, bot, homeDir: resolveBotHomeDir(bot), spec, executionId, attemptEpoch, verify, turn, passed, worktree, receipt,
    });

    const settled = runtime.workStore.settleExecutionConditional({
      dispatchId: spec.dispatchId,
      attemptEpoch,
      expectedState: expectedState ?? ACTIVE_EXECUTION_STATES,
      terminalState,
      treeDigest,
      receipt,
      error: error ?? null,
      closeReason: passed ? 'task_gone' : 'start_failed',
      itemUid: itemOutcome.itemUid,
      wakePayload: {
        kind: 'worker_settled',
        executionId,
        dispatchId: spec.dispatchId,
        attempt: attemptEpoch,
        state: terminalState,
        passed,
        summary: itemOutcome.comment,
        receipt,
      },
      now: settledAt,
    });

    runtime.eventBus?.emit?.({ botIds: [bot.id], kinds: ['workers', 'items', 'chats'] });
    if (settled.settled) {
      void drainWakeOutbox().catch((err) => onError?.('execution_engine:wake', err, { dispatchId: spec.dispatchId }));
    }
    return { ...settled, receipt, treeDigest, decisionEntry: itemOutcome.decisionEntry, itemUid: itemOutcome.itemUid };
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

  /** @param {any} params */
  async function runWorkerLifecycle(params) {
    const { bot, spec, specDigest, executionId, attemptEpoch, prepared, launched, worktreeRunner, admissionTaskId, admissionHandle } = params;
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
      let verify = null;
      if (turn?.ok !== false && spec.verifyCmd) {
        runtime.workStore.transitionExecutionState({ dispatchId: spec.dispatchId, attemptEpoch, expectedState: 'running', nextState: 'verifying' });
        verify = await worktreeRunner.verifyWorkerResult(spec.verifyCmd, { cwd: prepared.cwd });
      }
      const evalRes = evaluateTurnOutcome(turn, verify);
      const settledWt = await settleWtOnce();
      const settledRes = settleExecution({
        bot, spec, specDigest, executionId, attemptEpoch, expectedState: ['running', 'verifying'],
        ...evalRes, turn, verify, worktree: settledWt,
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
      return {
        ok: false, state: 'failed', exitCode: 1, error: msg,
        worktree: settledWt, receipt: settledRes.receipt, decisionEntry: settledRes.decisionEntry,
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
  async function prepareAndLaunch(params) {
    const { bot, spec, specDigest, executionId, attemptEpoch, work, safeCwd, worktreeRunner, options, admissionTaskId } = params;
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
    };

    try {
      admissionHandle = safeRegisterAdmissionTask(runtime.ctx, admissionTaskId, {
        kind: 'bot-worker',
        label: spec.title || `Worker · ${path.basename(safeCwd)}`,
        detail: `${bot.name} (${spec.workerLabel})`,
        owner: bot.id,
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
  function formatSubmitResponse({ spec, specDigest, executionId, attemptEpoch, work, prepared, launched, outcome }) {
    const base = {
      ok: true,
      idempotent: false,
      executionId,
      dispatchId: spec.dispatchId,
      attemptEpoch,
      specDigest,
      work,
      sessionId: launched.workerSessionId,
      preset: BOT_WORKER_PRESET_ID,
      workerRuntime: launched.activeTarget.kind,
      workerAgent: launched.activeTarget.agentId,
      workerAgentName: launched.activeTarget.agentName,
      workerModel: launched.activeTarget.model,
      cwd: prepared.cwd,
      isolatedWorktree: prepared.isolatedWorktree,
      branchName: prepared.branchName ?? null,
    };
    if (!outcome) {
      const policy = spec.keepWorktree === true ? 'keep' : (spec.keepWorktree === false ? 'discard' : 'keep-if-changed');
      return { ...base, worktreeRetentionPolicy: policy };
    }
    const wt = outcome.worktree ?? null;
    return {
      ...base,
      worktreeRetained: Boolean(wt?.retained),
      worktreePath: wt?.retained ? wt.worktreePath : null,
      worktree: wt,
      completed: true,
      state: outcome.state,
      passed: outcome.ok,
      exitCode: outcome.exitCode,
      verify: outcome.verify ?? null,
      receipt: outcome.receipt,
      decisionEntry: outcome.decisionEntry ?? null,
    };
  }

  /** @param {any} reserved @param {string} dispatchId */
  function formatIdempotentSubmitResponse(reserved, dispatchId) {
    const ex = reserved.execution;
    return {
      ok: true, idempotent: true, executionId: ex.executionId, dispatchId,
      attemptEpoch: ex.attemptEpoch, specDigest: ex.specDigest,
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

  /**
   * Single execution submission entry point.
   * @param {any} rawSpec
   * @param {{
   *   allowCustomVerifyCmd?: boolean,
   *   worktreeRunner?: any,
   *   exec?: any,
   *   toolOptions?: any,
   *   runWorkerTurn?: (ctx: { workerPrompt: string, effectiveCwd: string, dispatchId: string, sessionId: string }) => Promise<any>,
   *   awaitCompletion?: boolean,
   *   createTrackingItem?: boolean,
   * }} [options]
   */
  async function submitExecution(rawSpec, options = {}) {
    const { spec, specDigest } = validateExecutionSpec(rawSpec, {
      allowCustomVerifyCmd: options.allowCustomVerifyCmd === true, customVerifyProfiles,
    });
    const fullSpec = { ...spec, createTrackingItem: Boolean(options.createTrackingItem ?? rawSpec?.createTrackingItem) };
    const bot = runtime.botsStore?.getBot?.(spec.botId);
    if (!bot) throw Object.assign(new Error(`Bot not found: ${spec.botId}`), { code: 'bot_not_found' });

    const worktreeRunner = resolveRunner(options.worktreeRunner);
    const safeCwd = worktreeRunner.validateWorkerCwd(spec.cwd);
    const plannedWtPath = spec.useWorktree ? resolveWorktreePath(botMetaDir(runtime.dshHome), spec.dispatchId) : null;
    const plannedBranch = spec.useWorktree ? (spec.branchName || `bot/${spec.dispatchId}`) : null;

    const reserved = runtime.workStore.reserveExecutionAtomic({
      dispatchId: spec.dispatchId, botId: bot.id, parentSessionId: spec.parentSessionId, itemUid: spec.itemUid,
      specDigest, spec: fullSpec, cwd: plannedWtPath || safeCwd, originalCwd: safeCwd,
      isolatedWorktree: spec.useWorktree, worktreePath: plannedWtPath, branchName: plannedBranch, maxConcurrency,
    });
    if (reserved.idempotent) return formatIdempotentSubmitResponse(reserved, spec.dispatchId);

    const { execution, work } = reserved;
    const { executionId, attemptEpoch } = execution;
    const admissionTaskId = `bot-exec:${spec.dispatchId}`;
    inFlightDispatches.add(spec.dispatchId);
    let launchedBundle;
    try {
      launchedBundle = await prepareAndLaunch({
        bot, spec: fullSpec, specDigest, executionId, attemptEpoch, work, safeCwd, worktreeRunner, options, admissionTaskId,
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
    runtime.eventBus?.emit?.({ botIds: [bot.id], kinds: ['workers', 'items', 'chats'] });

    const lifecycle = runWorkerLifecycle({
      bot, spec: fullSpec, specDigest, executionId, attemptEpoch, prepared, launched, worktreeRunner, admissionTaskId, admissionHandle,
    });
    if (options.awaitCompletion === true || rawSpec?.awaitCompletion === true) {
      const outcome = await lifecycle;
      return formatSubmitResponse({ spec: fullSpec, specDigest, executionId, attemptEpoch, work, prepared, launched, outcome });
    }
    lifecycle.then(undefined, (err) => onError?.('execution_engine:async', err, { dispatchId: spec.dispatchId }));
    return formatSubmitResponse({ spec: fullSpec, specDigest, executionId, attemptEpoch, work, prepared, launched, outcome: null });
  }

  /** @param {any} row @param {any} tracked @param {any} inspection @param {boolean} shouldRetain @param {string} reason */
  function buildOrphanWorktreeSummary(row, tracked, inspection, shouldRetain, reason) {
    const info = inspection && typeof inspection === 'object' ? inspection : {};
    return {
      isolated: true,
      retained: shouldRetain,
      cleanupPending: !shouldRetain && Boolean(tracked),
      worktreePath: tracked?.worktreePath || row.worktreePath || row.cwd,
      branch: info.branch ?? row.branchName ?? null,
      headSha: info.headSha ?? null,
      treeOid: info.treeOid ?? null,
      candidateOid: info.candidateOid ?? null,
      summary: info.summary ?? reason,
    };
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

  /** @param {any} row @param {any} receipt @param {string} reason */
  function recordOrphanItemReceipt(row, receipt, reason) {
    if (!row.itemUid || typeof runtime.itemsStore?.recordWorkerReceipt !== 'function') return;
    try {
      runtime.itemsStore.recordWorkerReceipt(row.itemUid, {
        dispatchId: row.dispatchId, executionId: row.executionId, attemptEpoch: row.attemptEpoch,
        status: 'needs_you', text: `Worker \`${row.dispatchId}\` interrupted (${reason}).`, receipt,
      });
    } catch { /* Item may already be closed/deleted. */ }
  }

  /**
   * Startup recovery: conditionally settle orphaned active executions left over from a prior
   * crashed/restarted host process so they release Bot concurrency quota and notify parent bots.
   * Live in-flight executions owned by this process are never touched.
   * @param {{ now?: number, reason?: string }} [recoveryOpts]
   */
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
        recordOrphanItemReceipt(row, receipt, reason);
      }
    }
    if (affectedBots.size > 0) {
      runtime.eventBus?.emit?.({ botIds: [...affectedBots], kinds: ['workers', 'items', 'chats'] });
    }
    return { ok: true, recoveredCount: recoveredDispatchIds.length, recoveredDispatchIds, skippedInFlight };
  }

  /** Report active executions for `botsTaskControl.inspect()`. */
  function inspectActiveExecutions() {
    const active = runtime.workStore?.listExecutions?.({ activeOnly: true, limit: 200 }) ?? [];
    return active.map((/** @type {any} */ row) => ({
      kind: 'bot-worker',
      id: `bot-exec:${row.dispatchId}`,
      executionId: row.executionId,
      dispatchId: row.dispatchId,
      botId: row.botId,
      state: row.state,
      detail: `${row.state} (${row.cwd})`,
    }));
  }

  return {
    submitExecution,
    drainWakeOutbox,
    recoverOrphanedExecutions,
    inspectActiveExecutions,
    settleExecutionConditional: (/** @type {any} */ params) => runtime.workStore.settleExecutionConditional(params),
    getExecutionByDispatch: (/** @type {string} */ dispatchId) => runtime.workStore.getExecutionByDispatch(dispatchId),
    listExecutions: (/** @type {any} */ opts) => runtime.workStore.listExecutions(opts),
  };
}
