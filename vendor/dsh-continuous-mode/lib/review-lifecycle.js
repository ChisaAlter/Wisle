import {
  AUDIT_PHASE,
  MAX_GOAL_ROUNDS,
  WORK_PHASE,
  auditObjectiveFor,
  objectiveDigest,
  reviewOutcomeNotice,
  reworkGuidanceFor,
  rootObjectiveOf,
} from './policies.js';
import { errorText, reviewUserMessage } from './verdict.js';

export async function stopAfterReviewFor(service, agent, rec, reason, detail) {
  if (service.disposed || service.records.get(agent.id) !== rec) return;
  rec.reviewing = false;
  rec.reviewDirty = false;
  if (!service.stopRecord(agent, agent.id, reason, detail)) return;
  const stop = service.lastStops.get(agent.id);
  if (stop && rec.lastReview) stop.review = rec.lastReview;
  await service.persistBestEffort('save review stop state');
  if (service.disposed) return;
  const deliver = typeof agent?.steer === 'function'
    ? agent.steer.bind(agent)
    : typeof agent?.followup === 'function' ? agent.followup.bind(agent) : null;
  if (!deliver) return;
  try {
    const notice = reviewOutcomeNotice(rec.lastReview, reason, detail);
    await deliver(reviewUserMessage(notice.text, { summary: notice.summary }));
    const deliveredStop = service.lastStops.get(agent.id);
    if (deliveredStop) deliveredStop.reviewDelivered = true;
  } catch (error) {
    const failedStop = service.lastStops.get(agent.id);
    if (failedStop) failedStop.reviewDeliveryError = errorText(error);
    service.logger.warn?.(`[continuous-mode] ${agent.id}: could not deliver final review: ${errorText(error)}`);
  }
}

export async function applyBlindVerdictFor(service, agent, rec, goal, verdict, run) {
  if (run.cancelled || service.disposed || service.records.get(agent.id) !== rec) return;
  if (verdict.verdict === 'blocked') {
    await service.stopAfterReview(agent, rec, 'review-blocked', verdict.summary || '独立复核报告了阻塞条件。');
    return;
  }
  const dirty = rec.reviewDirty === true;
  if (verdict.verdict === 'pass' && !dirty) {
    await service.stopAfterReview(agent, rec, 'verified-pass', verdict.summary || 'Independent reviewer passed the completed work.');
    return;
  }
  const issues = [...verdict.issues];
  if (dirty) {
    issues.unshift('用户在独立复核进行期间补充了新的要求或反馈。先完整阅读并纳入这些新增约束，再对照原目标验证；不要忽略这次补充。');
  }
  if (!issues.length) issues.push('独立复核认为仍需继续验证或打磨；请对照原目标重新检查实际结果，并以新证据决定是否完成。');
  if ((rec.iteration ?? 0) >= service.reviewLimits.maxIterations) {
    await service.stopAfterReview(agent, rec, 'iteration-budget', `已达到 ${service.reviewLimits.maxIterations} 次整改上限；最后一次独立复核仍未通过：${verdict.summary || issues[0]}`);
    return;
  }
  if (Date.now() - (rec.startedAt ?? Date.now()) >= service.reviewLimits.maxWallMinutes * 60 * 1000) {
    await service.stopAfterReview(agent, rec, 'time-budget', `已达到 ${service.reviewLimits.maxWallMinutes} 分钟累计时长上限；最后一次独立复核仍未通过：${verdict.summary || issues[0]}`);
    return;
  }
  rec.iteration = (rec.iteration ?? 0) + 1;
  rec.reviewing = false;
  rec.reviewDirty = false;
  rec.stage = 'reworking';
  const objective = rootObjectiveOf(goal.objective);
  rec.reworkGuidance = reworkGuidanceFor(objective, issues, verdict.summary, {
    improvements: verdict.improvements,
    innovations: verdict.innovations,
  });
  rec.reworkDraft = { objective, issues, summary: verdict.summary };
  rec.reworkDigest = objectiveDigest(objective);
  delete rec.reworkAttempts;
  delete rec.lastError;
  await service.persist().catch((error) => service.setRecordError(agent.id, error));
  if (!service.disposed && service.records.get(agent.id) === rec) await service.enqueueReconcile(agent);
}

export async function handleNativeWorkCompleteFor(service, agent, rec, goal) {
  const sessionId = agent.id;
  if (service.disposed || service.records.get(sessionId) !== rec) return;
  rec.reviewMode = true;
  if (!rec.startedAt) rec.startedAt = Date.now();
  rec.phase = AUDIT_PHASE;
  const rounds = Number.isFinite(goal.roundsStarted) && goal.roundsStarted > 0 ? Math.floor(goal.roundsStarted) : 0;
  if (rec.lastBankedGoalId !== goal.id) {
    rec.roundsBanked = (rec.roundsBanked ?? 0) + rounds;
    rec.lastBankedGoalId = goal.id;
  }
  if (rec.reworkDraft) {
    if (!rec.reworkCreating) await service.createReworkGoal(agent, rec);
    return;
  }
  if (rec.reviewing || service.reviewRuns.has(sessionId)) return;
  if (Date.now() - rec.startedAt >= service.reviewLimits.maxWallMinutes * 60 * 1000) {
    service.stopRecord(agent, sessionId, 'time-budget', `已达到 ${service.reviewLimits.maxWallMinutes} 分钟累计时长上限，停止开启新的工作轮次。`);
    await service.persistBestEffort('save time-budget stop');
    return;
  }
  if ((rec.roundsBanked ?? 0) >= service.reviewLimits.maxTotalRounds) {
    service.stopRecord(agent, sessionId, 'round-budget', `累计自动工作轮次已达到 ${service.reviewLimits.maxTotalRounds} 轮上限。`);
    await service.persistBestEffort('save round-budget stop');
    return;
  }
  delete rec.reworkGuidance;
  delete rec.lastError;
  await service.persist().catch((error) => service.setRecordError(sessionId, error));
  if (!service.disposed && service.records.get(sessionId) === rec) service.launchBlindReview(agent, rec, goal);
}

export async function reconcileGoalOwnershipFor(service, agent, rec, goal) {
  const sessionId = agent.id;
  if (goal && rec.reworkDigest && rec.goalId !== undefined && goal.id !== rec.goalId && objectiveDigest(goal.objective) === rec.reworkDigest) {
    rec.goalId = goal.id;
    rec.phase = WORK_PHASE;
    delete rec.reworkDigest;
    delete rec.reworkDraft;
    delete rec.stage;
    delete rec.lastError;
    await service.persist().catch((error) => service.setRecordError(sessionId, error));
    return { stop: service.disposed || service.records.get(sessionId) !== rec };
  }
  if (goal && rec.goalId !== undefined && goal.id !== rec.goalId) {
    service.suppressAutomatic(sessionId);
    if (service.stopRecord(agent, sessionId, 'goal-replaced')) await service.persistBestEffort('save goal-replaced stop');
    return { stop: true };
  }
  if (!goal && (rec.goalId !== undefined || rec.phase === AUDIT_PHASE)) {
    if (rec.goalId !== undefined) service.suppressAutomatic(sessionId);
    if (service.stopRecord(agent, sessionId, 'goal-removed')) await service.persistBestEffort('save goal-removed stop');
    return { stop: true };
  }
  return { stop: false };
}

export async function createLegacyAuditGoalFor(service, agent, rec, goal) {
  const sessionId = agent.id;
  const auditObjective = auditObjectiveFor(goal.objective);
  if (!auditObjective) {
    if (service.stopRecord(agent, sessionId, 'empty-objective')) await service.persistBestEffort('save empty-objective stop');
    return;
  }
  rec.auditDigest = objectiveDigest(auditObjective);
  rec.phase = AUDIT_PHASE;
  delete rec.goalId;
  delete rec.lastError;
  await service.persist().catch((error) => service.setRecordError(sessionId, error));
  if (service.disposed || service.records.get(sessionId) !== rec) return;
  rec.adjusting = true;
  let audit;
  try {
    audit = await service.goals.create(agent, { objective: auditObjective, maxGoalRounds: MAX_GOAL_ROUNDS });
  } finally {
    delete rec.adjusting;
  }
  if (!audit) throw new Error('native Goal.create returned no goal');
  if (service.disposed) return;
  const current = service.records.get(sessionId);
  if (current !== rec) {
    await service.pauseGoalQuietly(agent, audit.id);
    return;
  }
  current.goalId = audit.id;
  delete current.auditDigest;
  delete current.lastError;
  await service.persist().catch((error) => service.setRecordError(sessionId, error));
}

export async function ensureGoalArmedFor(service, agent, rec, initialGoal) {
  const sessionId = agent.id;
  let goal = initialGoal;
  if (rec.goalId === undefined) rec.goalId = goal.id;
  const patch = {};
  if (Number.isFinite(goal.maxGoalRounds) && Number.isFinite(goal.roundsStarted) && goal.roundsStarted >= goal.maxGoalRounds) {
    patch.maxGoalRounds = Math.max(goal.maxGoalRounds, goal.roundsStarted) + MAX_GOAL_ROUNDS;
  }
  rec.adjusting = true;
  try {
    if (Object.keys(patch).length) {
      goal = await service.goals.edit(agent, { id: goal.id, revision: goal.revision }, patch);
      if (service.disposed || !service.records.has(sessionId)) return;
    }
    if (!(goal.phase === 'active' && goal.activation === 'armed')) {
      await service.goals.resume(agent, { id: goal.id, revision: goal.revision });
      if (service.disposed) return;
      if (!service.records.has(sessionId)) {
        await service.pauseGoalQuietly(agent, goal.id);
        return;
      }
    }
  } finally {
    delete rec.adjusting;
  }
  delete rec.lastError;
  await service.persist().catch((error) => service.setRecordError(sessionId, error));
}
