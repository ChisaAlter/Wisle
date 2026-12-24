import {
  AUDIT_PHASE,
  MAX_GOAL_ROUNDS,
  WORK_PHASE,
  objectiveDigest,
  rootObjectiveOf,
} from './policies.js';
import { HttpError, errorText, summary } from './verdict.js';

function isRecordActive(service, sessionId, rec, run) {
  return !run?.cancelled && !service.disposed && service.records.get(sessionId) === rec;
}

function recordVerdict(rec, verdict, attempt) {
  delete rec.lastError;
  rec.lastReview = {
    outcome: verdict.verdict,
    summary: verdict.summary,
    issues: [...verdict.issues].slice(0, 20),
    evidence: [...verdict.evidence].slice(0, 20),
    improvements: (verdict.improvements ?? []).slice(0, 8),
    innovations: (verdict.innovations ?? []).slice(0, 8),
    at: Date.now(),
    failures: attempt - 1,
  };
}

function recordReviewAttemptFailure(service, sessionId, rec, attempt, maxAttempts, message) {
  service.logger.warn?.(`[continuous-mode] ${sessionId}: independent review attempt ${attempt}/${maxAttempts} failed: ${message}`);
  rec.lastReview = {
    outcome: 'unavailable',
    summary: `独立复核暂不可用（${attempt}/${maxAttempts}）：${message}`,
    issues: [],
    evidence: [],
    improvements: [],
    innovations: [],
    at: Date.now(),
    failures: attempt,
  };
}

function isAdmissionLockedError(error) {
  return error?.code === 'dshd/admission-locked'
    || /dshd\/admission-locked/i.test(errorText(error));
}

async function stopBlindReviewForMaintenance(service, agent, rec, run) {
  if (!isRecordActive(service, agent.id, rec, run)) return;
  if (service.reviewRuns.get(agent.id) === run) service.reviewRuns.delete(agent.id);
  run.settled = true;
  rec.reviewing = false;
  rec.reviewDirty = false;
  if (service.stopRecord(agent, agent.id, 'desktop-maintenance', '桌面端正在退出或维护，已停止启动独立复核。')) {
    await service.persistBestEffort('save admission-locked review stop state');
  }
}

async function finishBlindReviewFailure(service, agent, rec, run, reason, detail) {
  if (!isRecordActive(service, agent.id, rec, run)) return;
  if (service.reviewRuns.get(agent.id) === run) service.reviewRuns.delete(agent.id);
  run.settled = true;
  rec.reviewing = false;
  await service.releaseReviewer(run);
  await service.stopAfterReview(agent, rec, reason, detail);
}

export async function runBlindReviewLoop(service, agent, rec, goal, run) {
  const sessionId = agent.id;
  const maxAttempts = service.reviewLimits.maxReviewFailures;
  let lastError = 'reviewer unavailable';
  let unregisterAdmission = null;
  try {
    unregisterAdmission = service.registerReviewAdmission(sessionId, run);
    for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
      if (!isRecordActive(service, sessionId, rec, run)) return;
      try {
        const verdict = await service.waitForReviewer(agent, rootObjectiveOf(goal.objective), run);
        if (!verdict || !isRecordActive(service, sessionId, rec, run)) return;
        recordVerdict(rec, verdict, attempt);
        if (service.reviewRuns.get(sessionId) === run) service.reviewRuns.delete(sessionId);
        run.settled = true;
        await service.applyBlindVerdict(agent, rec, goal, verdict, run);
        return;
      } catch (error) {
        lastError = errorText(error);
        if (!isRecordActive(service, sessionId, rec, run)) return;
        recordReviewAttemptFailure(service, sessionId, rec, attempt, maxAttempts, lastError);
        if (attempt < maxAttempts) {
          rec.lastError = `独立复核暂不可用（${attempt}/${maxAttempts}）：${lastError}`;
          await service.waitReviewRetryDelay(run);
        }
      }
    }
    await finishBlindReviewFailure(
      service,
      agent,
      rec,
      run,
      'review-unavailable',
      `独立复核连续 ${maxAttempts} 次不可用或未给出有效裁决：${lastError}`,
    );
  } catch (error) {
    if (isAdmissionLockedError(error)) {
      await stopBlindReviewForMaintenance(service, agent, rec, run);
    } else {
      await finishBlindReviewFailure(service, agent, rec, run, 'review-error', errorText(error));
    }
  } finally {
    if (service.reviewRuns.get(sessionId) === run) service.reviewRuns.delete(sessionId);
    await service.releaseReviewer(run);
    unregisterAdmission?.();
  }
}

async function createAdjustedGoal(service, agent, rec, objective) {
  rec.adjusting = true;
  try {
    return await service.goals.create(agent, { objective, maxGoalRounds: MAX_GOAL_ROUNDS });
  } finally {
    delete rec.adjusting;
  }
}

async function resumeAdjustedGoal(service, agent, rec, live) {
  if (live.phase === 'active' && live.activation === 'armed') return live;
  rec.adjusting = true;
  try {
    return await service.goals.resume(agent, { id: live.id, revision: live.revision });
  } finally {
    delete rec.adjusting;
  }
}

export async function createReworkGoalFor(service, agent, rec) {
  const sessionId = agent.id;
  const draft = rec.reworkDraft;
  if (!draft || service.disposed || service.records.get(sessionId) !== rec) return;
  if (!service.isDesktopAdmissionOpen()) {
    service.stopRecord(agent, sessionId, 'desktop-maintenance', '应用正在退出或维护，已停止创建新一轮整改 Goal。');
    await service.persistBestEffort('save desktop maintenance stop');
    return;
  }
  rec.reworkCreating = true;
  rec.stage = 'reworking';
  rec.reviewing = false;
  const objective = rootObjectiveOf(draft.objective);
  rec.reworkDigest = objectiveDigest(objective);
  try {
    const created = await createAdjustedGoal(service, agent, rec, objective);
    if (!created) throw new Error('native Goal.create returned no rework goal');
    if (service.disposed || service.records.get(sessionId) !== rec) {
      await service.pauseGoalQuietly(agent, created.id);
      return;
    }
    rec.goalId = created.id;
    rec.phase = WORK_PHASE;
    delete rec.reviewing;
    delete rec.stage;
    delete rec.reworkDraft;
    delete rec.reworkDigest;
    delete rec.reworkAttempts;
    delete rec.lastError;
    await service.persist().catch((error) => service.setRecordError(sessionId, error));
    if (service.disposed || service.records.get(sessionId) !== rec) return;
    const live = await resumeAdjustedGoal(service, agent, rec, service.goals.get(agent) ?? created);
    if (service.disposed || service.records.get(sessionId) !== rec) {
      await service.pauseGoalQuietly(agent, live?.id ?? created.id);
      return;
    }
    delete rec.lastError;
    await service.persist().catch((error) => service.setRecordError(sessionId, error));
  } catch (error) {
    await handleReworkCreateFailure(service, agent, rec, error);
  } finally {
    delete rec.reworkCreating;
  }
}

async function handleReworkCreateFailure(service, agent, rec, error) {
  const sessionId = agent.id;
  if (service.disposed || service.records.get(sessionId) !== rec) return;
  rec.reworkAttempts = (rec.reworkAttempts ?? 0) + 1;
  rec.lastError = `独立复核要求整改，但创建新一轮工作 Goal 失败：${errorText(error)}`;
  service.logger.warn?.(`[continuous-mode] ${sessionId}: ${rec.lastError}`);
  if (rec.reworkAttempts >= 8) {
    await service.stopAfterReview(agent, rec, 'rework-create-failed', rec.lastError);
    return;
  }
  const delay = Math.min(
    60_000,
    Math.max(0, service.reviewLimits.reviewRetryDelayMs) * 2 ** Math.min(rec.reworkAttempts - 1, 10),
  );
  service.scheduleReconcileRetry(agent, rec, delay);
}

export function handleGoalChangedFor(service, payload) {
  const agent = payload?.agent;
  const change = payload?.change;
  const rec = agent && service.records.get(agent.id);
  if (!rec || rec.adjusting) return;
  const goal = service.goals.get(agent);
  if (!goal) return;
  if (!syncGoalRecordOnChange(service, rec, goal, change)) return;
  if (goal.phase === 'complete') {
    if (rec.reviewMode === true || rec.reviewing || service.reviewRuns.has(agent.id) || rec.phase !== AUDIT_PHASE) {
      service.enqueueReconcile(agent);
      return;
    }
    service.stopRecord(agent, agent.id, 'goal-complete');
    service.queueSave();
    return;
  }
  if (goal.phase === 'paused' && rec.suspended) return;
  if (goal.phase === 'blocked' || goal.phase === 'paused') {
    service.suppressAutomatic(agent.id);
    service.stopRecord(agent, agent.id, `goal-${goal.phase}`);
    service.queueSave();
    return;
  }
  if (goal.phase === 'active' && goal.activation !== 'armed') {
    service.enqueueReconcile(agent);
  }
}

function syncGoalRecordOnChange(service, rec, goal, change) {
  if (rec.goalId === undefined) {
    if (goal.phase === 'complete') return false;
    rec.goalId = goal.id;
    if (rec.phase === AUDIT_PHASE) rec.phase = WORK_PHASE;
    delete rec.auditDigest;
    delete rec.lastError;
    service.queueSave();
    return true;
  }
  if (rec.goalId !== goal.id) return false;
  if (rec.phase === AUDIT_PHASE && change?.operation === 'edit' && goal.phase !== 'complete') {
    rec.phase = WORK_PHASE;
    service.queueSave();
  }
  return true;
}

async function resolvePendingAuditGoal(service, agent, rec, goal) {
  const sessionId = agent.id;
  if (typeof rec.auditDigest === 'string' && objectiveDigest(goal.objective) === rec.auditDigest) {
    rec.goalId = goal.id;
    delete rec.auditDigest;
    delete rec.lastError;
    await service.persist().catch((error) => service.setRecordError(sessionId, error));
    return service.disposed || service.records.get(sessionId) !== rec;
  }
  if (goal.phase !== 'complete') {
    rec.phase = WORK_PHASE;
    rec.goalId = goal.id;
    delete rec.auditDigest;
    delete rec.lastError;
    await service.persist().catch((error) => service.setRecordError(sessionId, error));
    return service.disposed || service.records.get(sessionId) !== rec;
  }
  return false;
}

async function adoptOrWaitForGoal(service, agent, rec, goal) {
  const sessionId = agent.id;
  if (!goal || goal.phase === 'complete') {
    if (rec.lastError) delete rec.lastError;
    await service.persist().catch((error) => service.setRecordError(sessionId, error));
    return true;
  }
  rec.goalId = goal.id;
  if (rec.phase === AUDIT_PHASE) rec.phase = WORK_PHASE;
  delete rec.lastError;
  await service.persist().catch((error) => service.setRecordError(sessionId, error));
  return service.disposed || service.records.get(sessionId) !== rec;
}

async function handleCompletedGoalInReconcile(service, agent, rec, goal) {
  if (rec.goalId === goal.id && rec.reviewMode === true) {
    await service.handleNativeWorkComplete(agent, rec, goal);
    return;
  }
  if (rec.phase === AUDIT_PHASE && rec.goalId === goal.id) {
    if (service.stopRecord(agent, agent.id, 'goal-complete')) {
      await service.persistBestEffort('save goal-complete stop');
    }
    return;
  }
  if (rec.phase !== AUDIT_PHASE && rec.goalId !== goal.id) return;
  if (rec.phase === AUDIT_PHASE && rec.goalId !== undefined) return;
  await service.createLegacyAuditGoal(agent, rec, goal);
}

export async function reconcileAgent(service, agent) {
  if (service.disposed) return;
  const sessionId = agent.id;
  const rec = service.records.get(sessionId);
  if (!rec || rec.suspended) return;

  const goal = service.goals.get(agent);
  const owned = await service.reconcileGoalOwnership(agent, rec, goal);
  if (owned.stop) return;

  const pendingAudit = rec.phase === AUDIT_PHASE && rec.goalId === undefined;
  if (pendingAudit && goal && await resolvePendingAuditGoal(service, agent, rec, goal)) return;

  if (rec.reworkDigest && !rec.reworkDraft) {
    if (service.stopRecord(agent, sessionId, 'rework-recovery-required', '独立复核已要求整改，但整改目标在重启前尚未创建完成；为避免把旧成果误判为通过，已安全关闭。请重新开启持续模式。')) {
      await service.persistBestEffort('save rework-recovery-required stop');
    }
    return;
  }
  if (rec.goalId === undefined && !pendingAudit && await adoptOrWaitForGoal(service, agent, rec, goal)) return;
  if (goal && goal.phase === 'complete') {
    await handleCompletedGoalInReconcile(service, agent, rec, goal);
    return;
  }
  if (goal) await service.ensureGoalArmed(agent, rec, goal);
}

function buildEnabledStatus(service, sessionId, rec, goal, companion) {
  const reviewing = Boolean(rec.reviewing);
  const waiting = rec.phase !== AUDIT_PHASE && (!goal || (goal.phase === 'complete' && rec.goalId === undefined));
  const hideGoal = waiting || (rec.phase === AUDIT_PHASE && rec.goalId === undefined) || rec.stage === 'reworking' || reviewing;
  const reviewMode = Boolean(rec.reviewMode);
  const limits = service.reviewLimits;
  return {
    sessionId,
    enabled: true,
    waiting,
    paused: rec.suspended === true,
    phase: rec.phase || null,
    reviewing,
    stage: rec.stage || null,
    iteration: rec.iteration || 0,
    maxIterations: reviewMode ? limits.maxIterations : null,
    roundsBanked: rec.roundsBanked || 0,
    maxTotalRounds: reviewMode ? limits.maxTotalRounds : null,
    elapsedMs: rec.startedAt ? Math.max(0, Date.now() - rec.startedAt) : 0,
    maxWallMinutes: reviewMode ? limits.maxWallMinutes : null,
    reasoningBoosted: false,
    goal: hideGoal ? null : summary(goal),
    lastError: rec.lastError || null,
    lastStop: null,
    review: service.publicReview(rec),
    companion,
  };
}

function buildDisabledStatus(sessionId, goal, stop, companion) {
  return {
    sessionId,
    enabled: false,
    waiting: false,
    paused: false,
    phase: null,
    reviewing: false,
    stage: null,
    iteration: 0,
    maxIterations: null,
    roundsBanked: 0,
    maxTotalRounds: null,
    elapsedMs: 0,
    maxWallMinutes: null,
    reasoningBoosted: false,
    goal: summary(goal),
    lastError: null,
    lastStop: stop,
    review: stop ? (stop.review || null) : null,
    companion,
  };
}

export async function buildStatusSnapshot(service, sessionId) {
  await service.ready;
  const rec = service.records.get(sessionId);
  const agent = service.agents.get(sessionId);
  const goal = agent ? service.goals.get(agent) : undefined;
  const companion = await service.inspectCompanion();
  if (rec) return buildEnabledStatus(service, sessionId, rec, goal, companion);
  const stop = service.lastStops.get(sessionId) ?? null;
  return buildDisabledStatus(sessionId, goal, stop, companion);
}

function assertAutoEnableEligible(service, agent, rawObjective) {
  if (service.disposed) throw new HttpError(503, 'continuous mode service is stopping');
  if (!service.autoEnable) throw new HttpError(409, 'automatic enabling is disabled in this installation');
  if (!agent?.id) throw new HttpError(409, 'continuous_mode_enable is only available inside a direct session agent');
  if (service.isDelegatedAgent(agent)) throw new HttpError(409, 'continuous_mode_enable cannot be called by a delegated subagent');
  if (service.suppressed.has(agent.id)) {
    throw new HttpError(409, 'the user switched Persistent mode OFF manually in this session; keep it OFF and complete the request normally');
  }
  const objective = typeof rawObjective === 'string' ? rawObjective.trim() : '';
  if (objective.length < 8 || objective.length > 4000) {
    throw new HttpError(400, 'objective must be a self-authored, outcome-focused brief between 8 and 4000 characters');
  }
  return objective;
}

async function attachOrCreateAutoGoal(service, agent, rec, objective) {
  const sessionId = agent.id;
  let goal = service.goals.get(agent);
  if (goal && goal.phase !== 'complete') {
    if (rec.goalId !== goal.id) {
      rec.goalId = goal.id;
      delete rec.lastError;
      await service.persist();
    }
    return { goal, created: false };
  }
  goal = await createAdjustedGoal(service, agent, rec, objective);
  if (!goal) throw new Error('native Goal.create returned no goal');
  if (service.disposed || service.records.get(sessionId) !== rec) {
    await service.pauseGoalQuietly(agent, goal.id);
    throw new HttpError(409, 'Persistent mode was switched OFF before its goal could be armed');
  }
  rec.goalId = goal.id;
  delete rec.lastError;
  await service.persist();
  return { goal, created: true };
}

export async function enableAutomaticallyFor(service, agent, rawObjective) {
  await service.ready;
  const objective = assertAutoEnableEligible(service, agent, rawObjective);
  const sessionId = agent.id;
  const existing = service.records.get(sessionId);
  if (existing?.goalId !== undefined) {
    const goal = service.goals.get(agent);
    if (goal && goal.id === existing.goalId && goal.phase !== 'complete') {
      await service.enqueueReconcile(agent);
      return { goalId: goal.id, objective: goal.objective ?? objective, phase: goal.phase, activation: goal.activation, created: false };
    }
  }
  const startedHere = !existing;
  if (startedHere) await service.setEnabled(sessionId, true, { origin: 'auto' });
  const rec = service.records.get(sessionId);
  if (!rec) throw new HttpError(409, 'Persistent mode did not remain enabled');
  try {
    const { goal, created } = await attachOrCreateAutoGoal(service, agent, rec, objective);
    await service.enqueueReconcile(agent);
    const live = service.goals.get(agent) ?? goal;
    return { goalId: live.id, objective: live.objective ?? objective, phase: live.phase, activation: live.activation, created };
  } catch (error) {
    if (startedHere && service.records.get(sessionId) === rec) {
      service.stopRecord(agent, sessionId, 'auto-enable-failed');
      await service.persistBestEffort('save auto-enable-failed stop');
    }
    throw error;
  }
}

async function enableSessionRecord(service, sessionId, agent, origin) {
  if (!agent) throw new HttpError(404, 'session is not active');
  if (!service.supportsBlindReview()) {
    throw new HttpError(503, 'native independent reviewer is unavailable; persistent mode was not enabled');
  }
  if (origin === 'auto' && (!service.autoEnable || service.isDelegatedAgent(agent) || service.suppressed.has(sessionId))) {
    throw new HttpError(409, 'automatic enabling is not allowed in this session');
  }
  let changed = origin === 'manual' && service.suppressed.delete(sessionId);
  service.lastStops.delete(sessionId);
  let rec = service.records.get(sessionId);
  if (!rec) {
    rec = { phase: WORK_PHASE, reviewMode: true, startedAt: Date.now(), iteration: 0, roundsBanked: 0 };
    if (origin === 'auto') rec.automatic = true;
    service.records.set(sessionId, rec);
    changed = true;
  }
  if (rec.reviewMode !== true) {
    rec.reviewMode = true;
    rec.startedAt ??= Date.now();
    rec.iteration ??= 0;
    rec.roundsBanked ??= 0;
    changed = true;
  }
  if (changed) {
    try {
      await service.persist();
    } catch (error) {
      if (origin === 'auto') service.records.delete(sessionId);
      throw new HttpError(500, `could not persist continuous mode: ${errorText(error)}`);
    }
  }
  await service.enqueueReconcile(agent);
  return service.status(sessionId);
}

export async function setEnabledFor(service, sessionId, enabled, options = {}) {
  await service.ready;
  if (service.disposed) throw new HttpError(503, 'continuous mode service is stopping');
  const agent = service.agents.get(sessionId);
  const origin = options.origin === 'auto' ? 'auto' : 'manual';
  if (enabled) return enableSessionRecord(service, sessionId, agent, origin);

  const rec = service.records.get(sessionId);
  let changed = origin === 'manual' && service.suppressAutomatic(sessionId);
  if (rec) {
    service.stopRecord(agent, sessionId, origin === 'auto' ? 'auto-disabled' : 'disabled');
    changed = true;
  }
  if (changed) {
    await service.persistBestEffort('save disabled state');
    if (rec && agent && rec.goalId !== undefined) {
      await service.pauseGoalQuietly(agent, rec.goalId);
    }
  }
  return service.status(sessionId);
}
