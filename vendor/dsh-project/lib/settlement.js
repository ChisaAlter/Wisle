/**
 * Unified task settlement state machine and empirical `verifyCmd` runner for Projects (#11).
 *
 * Invariants:
 * - Tasks with `verifyCmd` must pass verification on the exact current `headSha` before
 *   entering `review`; failures/timeouts/HEAD-drift land in `blocked` with a receipt.
 * - Tasks without `verifyCmd` record an explicit `verification: 'not_required'` receipt
 *   before entering `review`.
 * - Late `completed` callbacks never overwrite `blocked` or `failed` tasks.
 * - `resolved` is exclusively human-owned and never set or overwritten by settlement.
 */
import { parseAndValidateVerifyCommand, runVerifyCommand } from 'dsh-shared/verify-command';
import {
  MAX_OUTPUT,
  MAX_VERIFY_PROFILES,
  VERIFY_PROFILE_NAME_RE,
  blocksToText,
  httpError,
  messageOf,
} from './schema.js';
import { isDirectory } from './store.js';
import { runGit } from './worktree.js';

const FORBIDDEN_VERIFY_SCOPES = new Set(['readonly', 'research', 'docs']);

/**
 * Returns true when a task's scope forbids `verifyCmd` (read-only/research/docs,
 * writeDenied, or writePaths-restricted tasks where shell execution is disallowed).
 * @param {any} scopeLike
 */
export function isScopeForbiddenForVerifyCmd(scopeLike) {
  if (!scopeLike || typeof scopeLike !== 'object') return false;
  if (scopeLike.writeDenied === true) return true;
  if (typeof scopeLike.scopeCeiling === 'string' && FORBIDDEN_VERIFY_SCOPES.has(scopeLike.scopeCeiling)) {
    return true;
  }
  if (Array.isArray(scopeLike.writePaths) && scopeLike.writePaths.length > 0) return true;
  return false;
}

/** @param {any} scopeLike @param {string} verifyCmd */
export function assertVerifyCmdAllowedForTask(scopeLike, verifyCmd) {
  if (!verifyCmd) return;
  if (isScopeForbiddenForVerifyCmd(scopeLike)) {
    throw httpError(
      400,
      'verifyCmd is forbidden for readonly, research, docs, writeDenied, or writePaths-restricted tasks.',
      { code: 'verify_cmd_forbidden_for_scope' },
    );
  }
  const parsed = parseAndValidateVerifyCommand(verifyCmd);
  if (!parsed.ok) throw httpError(400, parsed.error, { code: 'invalid_verify_command' });
}

/**
 * Validate project-level pre-registered `verifyProfiles` (human/internal only).
 * @param {any} rawProfiles
 * @returns {Record<string, string>}
 */
export function validateProjectVerifyProfiles(rawProfiles) {
  if (rawProfiles === null || rawProfiles === undefined) return {};
  if (typeof rawProfiles !== 'object' || Array.isArray(rawProfiles)) {
    throw httpError(400, 'verifyProfiles must be an object mapping profile names to commands.', {
      code: 'invalid_verify_profiles',
    });
  }
  const entries = Object.entries(rawProfiles);
  if (entries.length > MAX_VERIFY_PROFILES) {
    throw httpError(400, `verifyProfiles supports at most ${MAX_VERIFY_PROFILES} profiles.`, {
      code: 'invalid_verify_profiles',
    });
  }
  /** @type {Record<string, string>} */
  const out = {};
  for (const [rawKey, rawCmd] of entries) {
    const key = typeof rawKey === 'string' ? rawKey.trim() : '';
    if (!VERIFY_PROFILE_NAME_RE.test(key)) {
      throw httpError(400, `Invalid verifyProfile name "${rawKey}".`, { code: 'invalid_verify_profiles' });
    }
    if (typeof rawCmd !== 'string' || !rawCmd.trim()) {
      throw httpError(400, `verifyProfile "${key}" must map to a non-empty command string.`, {
        code: 'invalid_verify_command',
      });
    }
    const cmd = rawCmd.trim();
    const parsed = parseAndValidateVerifyCommand(cmd);
    if (!parsed.ok) throw httpError(400, parsed.error, { code: 'invalid_verify_command' });
    out[key] = cmd;
  }
  return out;
}

/** @param {any} project @param {any} taskScope @param {any} rawProfile */
function resolveVerifyProfileCmd(project, taskScope, rawProfile) {
  if (typeof rawProfile !== 'string') {
    throw httpError(400, 'verifyProfile must be a string.', { code: 'unknown_verify_profile' });
  }
  const name = rawProfile.trim();
  const profiles = project?.verifyProfiles && typeof project.verifyProfiles === 'object' ? project.verifyProfiles : {};
  const mapped = typeof profiles[name] === 'string' ? profiles[name].trim() : '';
  if (!mapped) {
    throw httpError(400, `Unknown verifyProfile "${name}".`, { code: 'unknown_verify_profile' });
  }
  assertVerifyCmdAllowedForTask(taskScope, mapped);
  return { verifyCmd: mapped, verifyProfile: name };
}

/**
 * Resolve & authorize `verifyCmd` / `verifyProfile` for `addTask`.
 * Coordinator (LLM) cannot inject free-form `verifyCmd`; it may only reference a
 * pre-registered `verifyProfile` on the project (still subject to scope + allowlist checks).
 * @param {any} project
 * @param {any} taskScope
 * @param {any} input
 * @param {string} actor
 */
export function resolveTaskVerifyCmdForActor(project, taskScope, input, actor) {
  const isPrivileged = actor === 'human' || actor === 'internal';
  const hasRawCmd = input?.verifyCmd !== undefined && input?.verifyCmd !== null && String(input.verifyCmd).trim() !== '';
  const hasProfile = input?.verifyProfile !== undefined && input?.verifyProfile !== null && String(input.verifyProfile).trim() !== '';

  if (hasRawCmd) {
    if (!isPrivileged) {
      throw httpError(
        403,
        'Coordinator cannot specify a free-form verifyCmd; reference a pre-registered verifyProfile instead.',
        { code: 'verify_cmd_forbidden_for_coordinator' },
      );
    }
    if (typeof input.verifyCmd !== 'string') {
      throw httpError(400, 'verifyCmd must be a string.', { code: 'invalid_verify_command' });
    }
    const cmd = input.verifyCmd.trim();
    assertVerifyCmdAllowedForTask(taskScope, cmd);
    return { verifyCmd: cmd, verifyProfile: undefined };
  }
  if (hasProfile) return resolveVerifyProfileCmd(project, taskScope, input.verifyProfile);
  return { verifyCmd: undefined, verifyProfile: undefined };
}

/**
 * Validate `updateTask` status and `verifyCmd` transitions for the calling `actor`.
 * @param {any} task
 * @param {any} patch
 * @param {string} actor
 */
export function validateTaskPatchForActor(task, patch, actor) {
  if (!patch || typeof patch !== 'object') return;
  const isPrivileged = actor === 'human' || actor === 'internal';
  if (!isPrivileged) {
    if (patch.status === 'resolved' || patch.status === 'review' || patch.status === 'running') {
      throw httpError(403, `Coordinator cannot set task status to "${patch.status}".`, {
        code: 'forbidden_status_transition',
      });
    }
    if (patch.verifyCmd !== undefined || patch.verifyProfile !== undefined) {
      if (task?.verifyCmd) {
        throw httpError(403, 'Coordinator cannot modify or clear an existing verifyCmd.', {
          code: 'verify_cmd_immutable',
        });
      }
      throw httpError(403, 'Coordinator cannot set verifyCmd via updateTask.', {
        code: 'verify_cmd_forbidden_for_coordinator',
      });
    }
    return;
  }
  if (patch.verifyCmd !== undefined && patch.verifyCmd !== null) {
    if (typeof patch.verifyCmd !== 'string') {
      throw httpError(400, 'verifyCmd must be a string.', { code: 'invalid_verify_command' });
    }
    const trimmed = patch.verifyCmd.trim();
    if (trimmed) assertVerifyCmdAllowedForTask(task, trimmed);
  }
}

/**
 * Resolve current git HEAD SHA for `dir` if it is a git repository with commits.
 * @param {string} dir
 * @returns {Promise<string>}
 */
export async function readGitHeadSha(dir) {
  if (!dir) return '';
  try {
    const res = await runGit(dir, ['rev-parse', '--verify', 'HEAD'], { allowFailure: true });
    if (res.ok && /^[0-9a-f]{7,64}$/i.test(res.stdout)) return res.stdout;
  } catch {
    // Non-git workspace or git unavailable.
  }
  return '';
}

/**
 * Determine the effective verification working directory for a task.
 * @param {any} project
 * @param {any} task
 * @returns {Promise<string>}
 */
export async function resolveVerifyCwd(project, task) {
  const wt = typeof task?.worktreePath === 'string' ? task.worktreePath.trim() : '';
  if (wt && (await isDirectory(wt))) return wt;
  const ws = typeof project?.workspace === 'string' ? project.workspace.trim() : '';
  if (ws && (await isDirectory(ws))) return ws;
  return '';
}

/**
 * Build an explicit `not_required` verification outcome for tasks without `verifyCmd`.
 * @param {string} [headSha]
 */
export function buildNotRequiredVerification(headSha = '') {
  const checkedAt = Date.now();
  return {
    passed: true,
    verification: 'not_required',
    stopReason: 'completed',
    receipt: {
      verification: 'not_required',
      ...(headSha ? { headSha } : {}),
      checkedAt,
    },
  };
}

/**
 * @param {string} command
 * @param {Record<string, any>} extra
 */
function buildVerifyFailure(command, extra) {
  return {
    passed: false,
    verification: 'failed',
    stopReason: extra.timedOut ? 'verify_timeout' : 'verify_failed',
    receipt: {
      verification: 'failed',
      command,
      ...(extra.headSha ? { headSha: extra.headSha } : {}),
      exitCode: Number.isInteger(extra.exitCode) ? extra.exitCode : 1,
      ...(extra.timedOut ? { timedOut: true } : {}),
      ...(Number.isFinite(extra.durationMs) ? { durationMs: extra.durationMs } : {}),
      ...(extra.reason ? { reason: extra.reason } : {}),
      tail: extra.tail || 'Verification failed.',
      checkedAt: Date.now(),
    },
  };
}

/**
 * @param {string} verifyCmd
 * @param {any} res
 * @param {string} headShaBefore
 * @param {string} headShaAfter
 */
function finalizeVerifyResult(verifyCmd, res, headShaBefore, headShaAfter) {
  if (headShaBefore && headShaAfter && headShaBefore !== headShaAfter) {
    return buildVerifyFailure(verifyCmd, {
      headSha: headShaAfter,
      exitCode: res.exitCode,
      durationMs: res.durationMs,
      reason: 'head_sha_changed_during_verify',
      tail: `HEAD changed during verification (${headShaBefore.slice(0, 8)} -> ${headShaAfter.slice(0, 8)}). ${res.tail || ''}`.trim(),
    });
  }
  const boundSha = headShaAfter || headShaBefore;
  if (res.ok === true) {
    return {
      passed: true,
      verification: 'passed',
      stopReason: 'completed',
      receipt: {
        verification: 'passed',
        command: verifyCmd,
        ...(boundSha ? { headSha: boundSha } : {}),
        exitCode: res.exitCode,
        durationMs: res.durationMs,
        ...(res.tail ? { tail: res.tail } : {}),
        checkedAt: Date.now(),
      },
    };
  }
  return buildVerifyFailure(verifyCmd, {
    headSha: boundSha,
    exitCode: res.exitCode,
    timedOut: Boolean(res.timedOut),
    durationMs: res.durationMs,
    tail: res.tail || `Verification command exited with code ${res.exitCode}.`,
  });
}

/**
 * Execute `verifyCmd` outside `withProjectLock` and bind the verdict to current `headSha`.
 * @param {any} project
 * @param {any} task
 * @param {{ verifyExecutor?: any }} [options]
 */
export async function runTaskVerification(project, task, { verifyExecutor } = {}) {
  const verifyCmd = typeof task?.verifyCmd === 'string' ? task.verifyCmd.trim() : '';
  const cwd = await resolveVerifyCwd(project, task);
  if (!verifyCmd) {
    return buildNotRequiredVerification(cwd ? await readGitHeadSha(cwd) : '');
  }
  if (isScopeForbiddenForVerifyCmd(task)) {
    return buildVerifyFailure(verifyCmd, {
      reason: 'verify_cmd_forbidden_for_scope',
      tail: 'Verification refused: verifyCmd is forbidden for this task scope.',
    });
  }
  const parsedCmd = parseAndValidateVerifyCommand(verifyCmd);
  if (!parsedCmd.ok) {
    return buildVerifyFailure(verifyCmd, {
      reason: 'invalid_verify_command',
      tail: parsedCmd.error || 'Invalid verification command.',
    });
  }
  if (!cwd) {
    return buildVerifyFailure(verifyCmd, {
      reason: 'missing_verify_cwd',
      tail: 'Verification failed: task has no existing workspace or worktree directory.',
    });
  }
  const headShaBefore = await readGitHeadSha(cwd);
  let res;
  try {
    res = await runVerifyCommand(verifyCmd, {
      cwd,
      ...(typeof verifyExecutor === 'function' ? { execCommand: verifyExecutor } : {}),
    });
  } catch (error) {
    return buildVerifyFailure(verifyCmd, {
      headSha: headShaBefore,
      reason: String(/** @type {any} */ (error)?.code || 'verify_error'),
      tail: messageOf(error),
    });
  }
  const headShaAfter = await readGitHeadSha(cwd);
  return finalizeVerifyResult(verifyCmd, res, headShaBefore, headShaAfter);
}

/** @param {string} text */
function clampOutputText(text) {
  return text.length > MAX_OUTPUT ? text.slice(-MAX_OUTPUT) : text;
}

/** @param {any} row @param {any} verifyOutcome @param {number} now */
function resolveCompletedOutcome(row, verifyOutcome, now) {
  if (verifyOutcome) return verifyOutcome;
  if (!row.verifyCmd) return buildNotRequiredVerification();
  return {
    passed: false,
    verification: 'failed',
    stopReason: 'verify_failed',
    receipt: {
      verification: 'failed',
      command: row.verifyCmd,
      exitCode: 1,
      reason: 'verification_missing',
      tail: 'Verification did not run.',
      checkedAt: now,
    },
  };
}

/** @param {any} row @param {string} rawOutput @param {any} outcome */
function applyVerifiedCompletion(row, rawOutput, outcome) {
  row.verification = outcome.verification;
  row.verificationReceipt = outcome.receipt;
  if (outcome.passed === true) {
    row.status = 'review';
    row.stopReason = 'completed';
    row.output = clampOutputText(rawOutput);
    return;
  }
  row.status = 'blocked';
  row.stopReason = outcome.stopReason || 'verify_failed';
  const exitLabel = outcome.receipt?.exitCode !== undefined ? ` (exit ${outcome.receipt.exitCode})` : '';
  const verifyNote = outcome.receipt?.tail
    ? `[verifyCmd failed${exitLabel}]\n${outcome.receipt.tail}`
    : `[verifyCmd failed${exitLabel}]`;
  row.output = clampOutputText(rawOutput ? `${rawOutput}\n\n${verifyNote}` : verifyNote);
}

/**
 * Apply unified settlement transition to a persisted task row under `withProjectLock`.
 * @param {any} row
 * @param {any} info
 * @param {any} [verifyOutcome]
 * @returns {{ mutated: boolean, eventType: string, slotFreed: boolean }}
 */
export function applyUnifiedSettlement(row, info, verifyOutcome = null) {
  const now = Date.now();
  const rawOutput = blocksToText(info?.lastAssistantMessage);
  const stopReason = typeof info?.stopReason === 'string' && info.stopReason ? info.stopReason : '';

  // Human owns `resolved`: if resolved while worker was still live, settle output & slot without altering status.
  if (row.status === 'resolved') {
    if (row.finishedAt) return { mutated: false, eventType: '', slotFreed: false };
    if (stopReason) row.stopReason = stopReason;
    row.output = clampOutputText(rawOutput);
    row.finishedAt = now;
    row.updatedAt = now;
    return { mutated: true, eventType: 'task.settled', slotFreed: true };
  }

  // Late callbacks (including late `completed`) must NEVER overwrite already-settled `blocked`/`failed` tasks.
  if (row.finishedAt || row.status !== 'running') {
    return { mutated: false, eventType: '', slotFreed: false };
  }

  if (stopReason !== 'completed') {
    row.status = 'failed';
    row.stopReason = stopReason || 'failed';
    row.output = clampOutputText(rawOutput);
  } else {
    applyVerifiedCompletion(row, rawOutput, resolveCompletedOutcome(row, verifyOutcome, now));
  }

  row.finishedAt = now;
  row.updatedAt = now;
  return { mutated: true, eventType: 'task.settled', slotFreed: true };
}
