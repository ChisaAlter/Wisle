import { parseAndValidateVerifyCommand } from 'dsh-shared/verify-command';
import { branchNameValue, httpError, verifyCommandValue } from './schema.js';

/**
 * Validate optional project-level `verifyCommand` against the shared shell-free allowlist.
 * Empty string clears the command; non-empty values must pass `parseAndValidateVerifyCommand`.
 * @param {any} rawValue
 * @returns {string}
 */
function validateProjectVerifyCommand(rawValue) {
  const cmd = verifyCommandValue(rawValue);
  if (!cmd) return '';
  const parsed = parseAndValidateVerifyCommand(cmd);
  if (!parsed.ok) {
    throw httpError(400, parsed.error || 'Invalid project verifyCommand.', { code: 'invalid_verify_command' });
  }
  return cmd;
}

/**
 * Apply integration-related project settings fields during patch.
 * @param {any} project
 * @param {any} patch
 * @param {{ actor?: string }} [options]
 */
export function applyIntegrationProjectPatch(project, patch, { actor = 'human' } = {}) {
  if (actor === 'coordinator' && patch?.verifyCommand !== undefined) {
    throw httpError(403, 'Coordinator cannot modify project verifyCommand.', { code: 'verify_command_forbidden' });
  }
  if (patch.verifyCommand !== undefined) project.verifyCommand = validateProjectVerifyCommand(patch.verifyCommand);
  if (patch.integrationBranch !== undefined) project.integrationBranch = branchNameValue(patch.integrationBranch);
  if (patch.prBaseBranch !== undefined) project.prBaseBranch = branchNameValue(patch.prBaseBranch);
}

/**
 * Extract optional integration fields from createProject input.
 * @param {any} input
 * @param {{ actor?: string }} [options]
 */
export function createProjectIntegrationFields(input, { actor = 'human' } = {}) {
  if (actor === 'coordinator' && input?.verifyCommand !== undefined) {
    throw httpError(403, 'Coordinator cannot configure project verifyCommand.', { code: 'verify_command_forbidden' });
  }
  return {
    ...(input?.verifyCommand !== undefined ? { verifyCommand: validateProjectVerifyCommand(input.verifyCommand) } : {}),
    ...(input?.integrationBranch !== undefined ? { integrationBranch: branchNameValue(input.integrationBranch) } : {}),
    ...(input?.prBaseBranch !== undefined ? { prBaseBranch: branchNameValue(input.prBaseBranch) } : {}),
  };
}

/**
 * Attach integration and worktree-recovery methods onto ProjectService.prototype.
 * @param {any} proto
 */
export function attachIntegrationMethods(proto) {
  proto.recoverTaskWorktree = function recoverTaskWorktree(/** @type {string} */ projectId, /** @type {string} */ taskId, /** @type {any} */ options = {}) {
    return recoverTaskWorktreeForService(this, projectId, taskId, options);
  };
  proto.getIntegration = function getIntegration(/** @type {string} */ projectId) {
    return getIntegrationForService(this, projectId);
  };
  proto.stageIntegration = function stageIntegration(/** @type {string} */ projectId, /** @type {any} */ body = {}) {
    return stageIntegrationForService(this, projectId, body);
  };
  proto.verifyIntegration = function verifyIntegration(/** @type {string} */ projectId, /** @type {any} */ body = {}) {
    return verifyIntegrationForService(this, projectId, body);
  };
  proto.publishIntegrationPr = function publishIntegrationPr(/** @type {string} */ projectId, /** @type {any} */ body = {}) {
    return publishIntegrationPrForService(this, projectId, body);
  };
}

/**
 * Merge optional staged / stagingWarning metadata onto a resolveTask result.
 * @param {any} updated
 * @param {any} stagedResult
 * @param {any} stagingWarning
 */
export function mergeResolveTaskResult(updated, stagedResult, stagingWarning) {
  return Object.assign(
    {},
    updated,
    stagedResult ? { staged: stagedResult } : {},
    stagingWarning ? { stagingWarning } : {},
  );
}

/**
 * Prepare staging or warning before resolving an upstream task with queued dependents.
 * @param {any} service
 * @param {string} projectId
 * @param {string} taskId
 * @param {any} body
 */
export async function prepareResolveStaging(service, projectId, taskId, body) {
  if (body.status !== 'resolved') return { stagedResult: undefined, stagingWarning: undefined };
  const snapshot = await service.store.readProject(projectId);
  const target = snapshot.tasks.find((/** @type {any} */ candidate) => candidate.id === taskId);
  if (!target) throw httpError(404, 'task_not_found');
  const queuedDependents = (snapshot.tasks || []).filter(
    (/** @type {any} */ candidate) => candidate.status === 'queued' && (candidate.dependsOn || []).includes(taskId),
  );
  if (!target.branch || queuedDependents.length === 0) {
    return { stagedResult: undefined, stagingWarning: undefined };
  }
  const unmerged = await service.worktree.isTaskBranchUnmerged(snapshot, target);
  if (!unmerged) return { stagedResult: undefined, stagingWarning: undefined };
  if (body.stage === true) {
    const stagedResult = await stageIntegrationForService(service, projectId, { taskIds: [taskId] });
    return { stagedResult, stagingWarning: undefined };
  }
  if (body.force === true) return { stagedResult: undefined, stagingWarning: undefined };
  return {
    stagedResult: undefined,
    stagingWarning: {
      code: 'upstream_unmerged',
      branch: target.branch,
      dependentTaskIds: queuedDependents.map((/** @type {any} */ d) => d.id),
      message: `Branch "${target.branch}" is not staged into the integration branch yet; ${queuedDependents.length} dependent task(s) are waiting for staging before dispatch.`,
    },
  };
}

/**
 * @param {string[]} list
 * @param {any[]} candidates
 */
function appendUniquePaths(list, candidates) {
  for (const file of candidates || []) {
    const trimmed = typeof file === 'string' ? file.trim() : '';
    if (trimmed && !list.includes(trimmed)) list.push(trimmed);
  }
}

/**
 * @param {any} options
 * @param {any} mergeability
 * @param {any} branchEntry
 */
function collectRecoveryConflictFiles(options, mergeability, branchEntry) {
  /** @type {string[]} */
  const detected = [];
  if (Array.isArray(options?.conflictFiles) && options.conflictFiles.length > 0) {
    appendUniquePaths(detected, options.conflictFiles);
  } else {
    appendUniquePaths(detected, mergeability.conflictFiles);
    appendUniquePaths(detected, branchEntry?.vsIntegration?.conflictFiles);
    for (const sibling of branchEntry?.siblingConflicts || []) {
      appendUniquePaths(detected, sibling.conflictFiles);
    }
  }
  return detected.slice(0, 20);
}

/**
 * @param {string} mode
 * @param {any} task
 * @param {string} targetRef
 * @param {string[]} conflictFiles
 */
function buildRecoveryInstructions(mode, task, targetRef, conflictFiles) {
  if (mode === 'commit') {
    return [
      `Your worktree (${task.worktreePath || task.branch}) has uncommitted changes that block merging/staging.`,
      '1. Inspect `git status` and `git diff` in your worktree.',
      '2. Commit all intended changes on your task branch (or discard unintended temporary files) so `git status --porcelain` is clean.',
      '3. Run relevant verification checks and summarize what was committed.',
    ].join('\n');
  }
  return [
    `Your task branch (${task.branch}) has merge conflicts and needs to be rebased onto \`${targetRef}\`.`,
    ...(conflictFiles.length > 0 ? [`Conflicting files: ${conflictFiles.join(', ')}`] : []),
    `1. Run \`git rebase ${targetRef}\` inside your worktree (${task.worktreePath || task.branch}).`,
    '2. Resolve all conflicts carefully while preserving both upstream changes and this task\'s requirements.',
    '3. Stage resolved files, finish with `git rebase --continue`, and ensure `git status --porcelain` is clean.',
    '4. Re-run relevant tests and report the resolved files.',
  ].join('\n');
}

/**
 * @param {any} service
 * @param {string} projectId
 * @param {string} taskId
 * @param {any} [options]
 */
export async function recoverTaskWorktreeForService(service, projectId, taskId, options = {}) {
  const project = await service.store.readProject(projectId);
  const task = project.tasks.find((/** @type {any} */ candidate) => candidate.id === taskId);
  if (!task) throw httpError(404, 'task_not_found');

  const diff = await service.worktree.getTaskDiff(project, task);
  const mergeability = diff?.mergeability || {};
  const integration = await service.worktree.getIntegrationStatus(project);

  const requestedMode = options?.mode === 'commit' || options?.mode === 'rebase' ? options.mode : '';
  const mode = requestedMode || (mergeability.status === 'dirty_worktree' ? 'commit' : 'rebase');
  const branchEntry = (integration.branches || []).find((/** @type {any} */ entry) => entry.taskId === taskId);
  const conflictFiles = collectRecoveryConflictFiles(options, mergeability, branchEntry);

  const fallbackRef = integration.integrationExists
    ? integration.integrationBranch
    : integration.baseBranch || 'HEAD';
  const targetRef = typeof options?.targetRef === 'string' && options.targetRef.trim()
    ? options.targetRef.trim()
    : fallbackRef;

  const instructions = buildRecoveryInstructions(mode, task, targetRef, conflictFiles);
  return service.runner.recoverTaskWorktree(projectId, taskId, {
    note: instructions,
    targetRef,
    mode,
    conflictFiles,
  });
}

/**
 * @param {any} service
 * @param {string} projectId
 */
export async function getIntegrationForService(service, projectId) {
  const project = await service.store.readProject(projectId);
  return service.worktree.getIntegrationStatus(project, {
    lastVerification: project.lastVerification || null,
    lastPr: project.lastPr || null,
  });
}

/**
 * @param {any} service
 * @param {string} projectId
 * @param {any} [body]
 */
export async function stageIntegrationForService(service, projectId, body = {}) {
  const rawIds = Array.isArray(body?.taskIds)
    ? body.taskIds
    : typeof body?.taskId === 'string' && body.taskId.trim()
      ? [body.taskId.trim()]
      : [];

  const staged = await service.store.withProjectLock(projectId, async () => {
    const project = await service.store.readProject(projectId);
    const result = await service.worktree.stageTaskBranches(project, rawIds);
    const anyNewCommit = (result.staged || []).some((/** @type {any} */ entry) => !entry.alreadyStaged);
    if (anyNewCommit && project.lastVerification && project.lastVerification.integrationCommit !== result.integrationCommit) {
      project.updatedAt = Date.now();
      await service.store.writeProject(project);
    }
    return result;
  });

  service.store.emitChange({ type: 'project.integration_staged', projectId });
  const integration = await getIntegrationForService(service, projectId);
  return { ...staged, integration };
}

/**
 * @param {any} service
 * @param {string} projectId
 * @param {any} [body]
 */
export async function verifyIntegrationForService(service, projectId, body = {}) {
  const project = await service.store.readProject(projectId);
  const verification = await service.worktree.verifyIntegrationWorktree(project, {
    command: typeof body?.command === 'string' ? body.command : '',
    timeoutMs: body?.timeoutMs,
  });

  await service.store.withProjectLock(projectId, async () => {
    const latest = await service.store.readProject(projectId);
    latest.lastVerification = {
      ok: verification.ok,
      exitCode: verification.exitCode,
      timedOut: verification.timedOut,
      durationMs: verification.durationMs,
      command: verification.command,
      output: verification.output,
      truncated: verification.truncated,
      integrationCommit: verification.integrationCommit,
      at: verification.at,
    };
    latest.updatedAt = Date.now();
    await service.store.writeProject(latest);
  });

  service.store.emitChange({ type: 'project.integration_verified', projectId });
  return verification;
}

/**
 * @param {any} project
 * @param {any} status
 * @param {boolean} overrideVerification
 */
function assertVerificationGate(project, status, overrideVerification) {
  const verifyCmd = (project.verifyCommand || '').trim();
  if (!verifyCmd || overrideVerification) return;
  const last = project.lastVerification;
  const isFresh = Boolean(last && last.integrationCommit && last.integrationCommit === status.integrationCommit);
  if (last && last.ok && isFresh) return;
  let message = 'Project verification failed. Fix failures and re-run checks before publishing (or override explicitly).';
  if (!last) {
    message = 'Run project verification checks before publishing a PR (or override explicitly).';
  } else if (!isFresh) {
    message = 'Integration branch changed since the last verification run. Re-run checks before publishing (or override explicitly).';
  }
  throw httpError(409, message, { code: 'verification_required', verificationRequired: true });
}

/**
 * @param {any} project
 * @param {any} status
 * @param {any} body
 */
function buildIntegrationPrContent(project, status, body) {
  const stagedTasks = (status.branches || []).filter((/** @type {any} */ b) => b.staged);
  const title = typeof body?.title === 'string' && body.title.trim()
    ? body.title.trim()
    : `${project.name} (${stagedTasks.length} integrated task${stagedTasks.length === 1 ? '' : 's'})`;
  if (typeof body?.body === 'string' && body.body.trim()) {
    return { title, prBody: body.body };
  }
  const taskSection = stagedTasks.length > 0
    ? ['### Integrated tasks', ...stagedTasks.map((/** @type {any} */ b) => `- **${b.title}** (\`${b.branch}\`)`)].join('\n')
    : `Integrated branch \`${status.integrationBranch}\`.`;
  const verifySection = project.lastVerification
    ? [
        '',
        '### Verification',
        `- Command: \`${project.lastVerification.command}\``,
        `- Result: ${project.lastVerification.ok ? 'Passed' : 'Failed (overridden)'}`,
      ]
    : [];
  return {
    title,
    prBody: [`## Project: ${project.name}`, '', taskSection, ...verifySection].join('\n'),
  };
}

/**
 * @param {any} service
 * @param {string} projectId
 * @param {any} [body]
 */
export async function publishIntegrationPrForService(service, projectId, body = {}) {
  const project = await service.store.readProject(projectId);
  const status = await service.worktree.getIntegrationStatus(project, {
    lastVerification: project.lastVerification || null,
    lastPr: project.lastPr || null,
  });
  if (!status.available) {
    throw httpError(400, status.reason || 'Integration workspace is unavailable.');
  }
  if (!status.integrationExists) {
    throw httpError(400, `Integration branch "${status.integrationBranch}" has no staged commits yet. Stage at least one branch first.`);
  }
  assertVerificationGate(project, status, body?.overrideVerification === true);
  if (!service.desktop) throw httpError(503, 'desktop_bridge_unavailable');

  const { title, prBody } = buildIntegrationPrContent(project, status, body);
  const response = await service.desktop('publish-pr', {
    projectId: project.id,
    workingDirectory: project.workspace,
    branch: status.integrationBranch,
    baseBranch: status.baseBranch,
    title,
    body: prBody,
    preserveProvided: true,
  });

  if (response?.url) {
    await service.store.withProjectLock(projectId, async () => {
      const latest = await service.store.readProject(projectId);
      latest.lastPr = {
        url: response.url,
        ...(response.number ? { number: response.number } : {}),
        title: response.title || title,
        status: response.status || 'created',
        branch: status.integrationBranch,
        baseBranch: status.baseBranch,
        at: Date.now(),
      };
      latest.updatedAt = Date.now();
      await service.store.writeProject(latest);
    });
    service.store.emitChange({ type: 'project.pr_published', projectId });
  }
  return response;
}
