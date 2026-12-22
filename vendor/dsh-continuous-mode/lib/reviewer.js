import { randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  REVIEWER_CATALOG_VERSION,
  REVIEWER_DENIED_TOOLS,
  REVIEWER_DESCRIPTOR_VERSION,
  REVIEWER_LABEL,
  REVIEWER_PROVIDER,
  reviewPromptFor,
} from './policies.js';
import {
  errorText,
  lastAssistantText,
  latestHumanRequest,
  parseReviewVerdict,
  reviewUserMessage,
  reviewerTurnOutcome,
  sessionEventsOf,
} from './verdict.js';

const RM_OPTIONS = Object.freeze({
  recursive: true,
  force: true,
  maxRetries: 5,
  retryDelay: 50,
});

export async function removeWorkspaceSafe(workspace, logger) {
  if (!workspace) return;
  try {
    await rm(workspace, RM_OPTIONS);
  } catch (error) {
    logger?.warn?.(`[continuous-mode] reviewer workspace cleanup failed: ${errorText(error)}`);
  }
}

export async function cleanupReviewer(service, handle, childId, workspace) {
  if (handle) {
    try {
      await handle.dispose?.();
    } catch (error) {
      service.logger.warn?.(`[continuous-mode] reviewer disposal failed: ${errorText(error)}`);
    }
  }
  if (childId) {
    try {
      const registry = service.ctx?.get?.('workspaceRegistry');
      if (typeof registry?.archiveSession === 'function') {
        await registry.archiveSession(childId, { stopActivity: true });
      }
    } catch (error) {
      service.logger.warn?.(`[continuous-mode] reviewer archive failed: ${errorText(error)}`);
    }
  }
  await removeWorkspaceSafe(workspace, service.logger);
}

function buildReviewerAgentOptions(agent) {
  const model = typeof agent?.model?.current === 'function' ? agent.model.current() : undefined;
  const createdOptions = { ...(agent?.options ?? {}) };
  delete createdOptions.provider;
  delete createdOptions.model;
  delete createdOptions.reasoningEffort;
  return { ...createdOptions, ...(model ?? {}), subagentDepth: 1 };
}

function buildReviewerMeta(service, agent, verificationWorkspace) {
  let composedPreset;
  try {
    composedPreset = service.ctx?.get?.('agentPresets')?.composedPreset?.(agent.ctx);
  } catch {
    composedPreset = undefined;
  }
  return {
    ...(typeof composedPreset === 'string' && composedPreset ? { agentPreset: composedPreset } : {}),
    parentSession: agent.id,
    origin: 'subagent',
    delegationDepth: 1,
    cwd: verificationWorkspace,
  };
}

async function setupUnpublishedReviewer(agent, childCtx, child) {
  const presets = childCtx?.get?.('agentPresets');
  if (typeof presets?.composeFrom === 'function') {
    await presets.composeFrom(childCtx, agent.ctx);
  }
  const tools = childCtx?.tools ?? childCtx?.get?.('tools');
  if (typeof tools?.restrict !== 'function') {
    throw new Error('reviewer tool restriction is unavailable');
  }
  tools.restrict({ deny: [...REVIEWER_DENIED_TOOLS] });
  const reviewerSession = child?.session;
  if (typeof reviewerSession?.append !== 'function') {
    throw new Error('reviewer descriptor and sandbox policy cannot be recorded');
  }
  reviewerSession.append('subagent/descriptor', {
    version: REVIEWER_DESCRIPTOR_VERSION,
    mode: 'one-shot',
    provider: REVIEWER_PROVIDER,
    label: REVIEWER_LABEL,
  });
  reviewerSession.append('sandbox/mode', { mode: 'read-only', source: 'delegation' });
  reviewerSession.append('approval/policy', { policy: 'never', source: 'delegation' });
}

function scheduleLateHandleCleanup(service, createPromise, workspace) {
  const task = createPromise.then(
    (late) => {
      const lateId = late?.agent?.session?.header?.id ?? late?.agent?.id;
      return cleanupReviewer(service, late, lateId, workspace);
    },
    (error) => {
      service.logger.warn?.(`[continuous-mode] late reviewer create rejected: ${errorText(error)}`);
      return removeWorkspaceSafe(workspace, service.logger);
    },
  );
  service.trackCleanup(task);
}

async function registerReviewerCatalog(service, agent, createdHandle, sessionId, verificationWorkspace) {
  const reviewerSession = createdHandle?.agent?.session;
  const childId = reviewerSession?.header?.id ?? createdHandle?.agent?.id ?? sessionId;
  const childCreatedAt = reviewerSession?.header?.createdAt;
  if (!Number.isFinite(childCreatedAt)) {
    await cleanupReviewer(service, createdHandle, childId, verificationWorkspace);
    throw new Error('reviewer header has no durable creation timestamp');
  }
  try {
    const titleService = service.ctx?.get?.('sessionTitle');
    if (typeof titleService?.rename === 'function') {
      await titleService.rename(reviewerSession, REVIEWER_LABEL);
    }
    if (typeof agent?.session?.append !== 'function') {
      throw new Error('parent session cannot register reviewer catalog entry');
    }
    agent.session.append('subagent/catalog', {
      version: REVIEWER_CATALOG_VERSION,
      childId,
      childCreatedAt,
      mode: 'one-shot',
      label: REVIEWER_LABEL,
    });
  } catch (error) {
    await cleanupReviewer(service, createdHandle, childId, verificationWorkspace);
    throw error;
  }
  return { handle: createdHandle, childId, workspace: verificationWorkspace, turns: 0 };
}

async function ensureReviewerHandle(service, agent, run) {
  if (run.reviewer) return run.reviewer;
  const sessionId = `quality-review-${randomUUID().replace(/-/g, '').slice(0, 20)}`;
  const agentOptions = buildReviewerAgentOptions(agent);
  let verificationWorkspace;
  let createdHandle;
  let timer;
  try {
    verificationWorkspace = await mkdtemp(join(tmpdir(), 'dsh-quality-review-'));
    const meta = buildReviewerMeta(service, agent, verificationWorkspace);
    const createPromise = Promise.resolve().then(() => service.agents.create({
      sessionId,
      meta,
      agentOptions,
      setup: (childCtx, child) => setupUnpublishedReviewer(agent, childCtx, child),
    }));
    const timeout = new Promise((_, reject) => {
      timer = setTimeout(() => {
        reject(new Error(`review timed out after ${service.reviewLimits.reviewTimeoutMs}ms`));
      }, service.reviewLimits.reviewTimeoutMs);
    });
    const cancelled = new Promise((resolve) => { run.wake = resolve; });
    try {
      createdHandle = await Promise.race([createPromise, timeout, cancelled]);
    } catch (error) {
      if (!createdHandle) scheduleLateHandleCleanup(service, createPromise, verificationWorkspace);
      throw error;
    } finally {
      if (timer) { clearTimeout(timer); timer = undefined; }
      run.wake = undefined;
    }
    if (run.cancelled || service.disposed) {
      if (createdHandle) {
        const childId = createdHandle?.agent?.session?.header?.id ?? createdHandle?.agent?.id;
        await cleanupReviewer(service, createdHandle, childId, verificationWorkspace);
      } else {
        await removeWorkspaceSafe(verificationWorkspace, service.logger);
        scheduleLateHandleCleanup(service, createPromise, undefined);
      }
      return null;
    }
    const reviewer = await registerReviewerCatalog(service, agent, createdHandle, sessionId, verificationWorkspace);
    run.reviewer = reviewer;
    run.handle = createdHandle;
    return reviewer;
  } catch (error) {
    if (!createdHandle && verificationWorkspace) {
      await removeWorkspaceSafe(verificationWorkspace, service.logger);
    }
    throw error;
  }
}

async function settleTimedOutTurn(service, handle, idle, run, isSettled) {
  if (typeof handle.agent.cancel === 'function') {
    try {
      handle.agent.cancel({ kind: 'parent' });
    } catch (cancelError) {
      service.logger.warn?.(`[continuous-mode] reviewer cancel failed: ${errorText(cancelError)}`);
    }
  }
  await Promise.race([
    idle.catch((idleError) => {
      service.logger.warn?.(`[continuous-mode] reviewer idle settle failed: ${errorText(idleError)}`);
    }),
    new Promise((resolve) => {
      const grace = setTimeout(resolve, 2000);
      grace.unref?.();
    }),
  ]);
  if (!isSettled()) await service.releaseReviewer(run);
}

function buildReviewerPrompt(agent, objective, reviewer) {
  const report = lastAssistantText(agent.session);
  const request = latestHumanRequest(agent.session, objective);
  const retryNotice = reviewer.turns > 0
    ? '\n\nRETRY INSTRUCTION: An earlier reply in this same reviewer session was not accepted as a valid final verdict. Re-evaluate from actual evidence and return one corrected JSON object matching the schema. Do not repeat an invalid reply or invent evidence.'
    : '';
  return reviewPromptFor(objective, request, report, {
    originalWorkspace: agent?.session?.header?.cwd ?? '',
    verificationWorkspace: reviewer.workspace,
  }) + retryNotice;
}

export async function waitForReviewerTurn(service, agent, objective, run) {
  if (!service.supportsBlindReview()) throw new Error('native agent factory is unavailable');
  let timer;
  try {
    const reviewer = await ensureReviewerHandle(service, agent, run);
    if (!reviewer) return null;
    const handle = reviewer.handle;
    const prompt = buildReviewerPrompt(agent, objective, reviewer);
    reviewer.turns += 1;
    const startIndex = sessionEventsOf(handle.agent.session).length;
    let submitted = false;
    let timedOut = false;
    let idleSettled = false;
    const cancelled = new Promise((resolve) => { run.wake = resolve; });
    const timeout = new Promise((_, reject) => {
      timer = setTimeout(() => {
        timedOut = true;
        reject(new Error(`review timed out after ${service.reviewLimits.reviewTimeoutMs}ms`));
      }, service.reviewLimits.reviewTimeoutMs);
    });
    const idle = Promise.resolve()
      .then(() => {
        handle.agent.followup(reviewUserMessage(prompt));
        submitted = true;
      })
      .then(() => handle.agent.whenIdle())
      .then(() => { idleSettled = true; });
    try {
      await Promise.race([idle, timeout, cancelled]);
    } catch (error) {
      if (timedOut && !run.cancelled && !service.disposed) {
        await settleTimedOutTurn(service, handle, idle, run, () => idleSettled);
      } else if (!submitted) {
        await service.releaseReviewer(run);
      }
      throw error;
    } finally {
      if (timer) { clearTimeout(timer); timer = undefined; }
      run.wake = undefined;
    }
    if (run.cancelled || service.disposed) return null;
    const outcome = reviewerTurnOutcome(handle.agent.session, startIndex);
    if (!outcome.ok) throw new Error(outcome.error);
    const verdict = parseReviewVerdict(outcome.text);
    if (!verdict) throw new Error('reviewer returned no valid JSON verdict');
    await service.releaseReviewer(run);
    return verdict;
  } finally {
    if (timer) clearTimeout(timer);
    run.wake = undefined;
    if (run.cancelled || service.disposed) await service.releaseReviewer(run);
  }
}
