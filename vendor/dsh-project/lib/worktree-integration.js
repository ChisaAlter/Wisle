import { spawn } from 'node:child_process';
import { mkdir, rm } from 'node:fs/promises';
import { basename, dirname, resolve } from 'node:path';
import { withinPath } from '../../dsh-shared/lib/path-guard.mjs';
import { MAX_CONCURRENCY, PROJECT_ID_RE, defaultIntegrationBranch, httpError, messageOf } from './schema.js';
import { isDirectory, pathExists } from './store.js';

export const INTEGRATION_WORKTREE_DIR = '_integration';
const MAX_PAIRWISE_BRANCHES = MAX_CONCURRENCY;
const MAX_CONFLICT_FILES = 20;
const MAX_VERIFY_OUTPUT_BYTES = 64 * 1024;
const DEFAULT_VERIFY_TIMEOUT_MS = 120_000;
const MAX_VERIFY_TIMEOUT_MS = 300_000;

/**
 * @param {(cwd: string, args: string[], opts?: any) => Promise<any>} runGit
 * @param {(stdout: string) => string[]} parseMergeTreeConflicts
 * @param {string} mainRoot
 * @param {string} leftRef
 * @param {string} rightRef
 */
export async function probeMergeTreeWith(runGit, parseMergeTreeConflicts, mainRoot, leftRef, rightRef) {
  const probe = await runGit(mainRoot, ['merge-tree', '--write-tree', '--name-only', leftRef, rightRef], {
    allowFailure: true,
    trim: false,
  });
  if (probe.ok) return { status: 'clean', conflictFiles: /** @type {string[]} */ ([]) };
  if (probe.code === 1) {
    return { status: 'conflicts', conflictFiles: parseMergeTreeConflicts(probe.stdout) };
  }
  return { status: 'unavailable', conflictFiles: /** @type {string[]} */ ([]) };
}

/**
 * @param {(cwd: string, args: string[], opts?: any) => Promise<any>} runGit
 * @param {string} mainRoot
 * @param {string} baseRef
 * @param {string} branch
 */
async function computeBranchDiffStats(runGit, mainRoot, baseRef, branch) {
  const res = await runGit(mainRoot, ['diff', '--numstat', `${baseRef}...${branch}`], { allowFailure: true });
  if (!res.ok || !res.stdout) return { additions: 0, deletions: 0, changedFiles: 0 };
  let additions = 0;
  let deletions = 0;
  let changedFiles = 0;
  for (const line of res.stdout.split(/\r?\n/).filter(Boolean)) {
    const parts = line.split('\t');
    if (parts.length < 3) continue;
    changedFiles += 1;
    if (parts[0] !== '-') additions += Number(parts[0]) || 0;
    if (parts[1] !== '-') deletions += Number(parts[1]) || 0;
  }
  return { additions, deletions, changedFiles };
}

/**
 * @param {string} cwd
 * @param {string} command
 * @param {number} timeoutMs
 * @param {Record<string, any>} env
 */
function runBoundedShellCommand(cwd, command, timeoutMs, env) {
  return new Promise((resolveRun) => {
    const startedAt = Date.now();
    let settled = false;
    let timedOut = false;
    let truncated = false;
    let totalBytes = 0;
    /** @type {Buffer[]} */
    const chunks = [];

    const child = spawn(command, {
      cwd,
      shell: true,
      env,
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe'],
    });

    /** @param {Buffer | string} chunk */
    const appendChunk = (chunk) => {
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk), 'utf8');
      if (totalBytes >= MAX_VERIFY_OUTPUT_BYTES) {
        truncated = true;
        return;
      }
      const remaining = MAX_VERIFY_OUTPUT_BYTES - totalBytes;
      if (buf.length > remaining) {
        chunks.push(buf.subarray(0, remaining));
        totalBytes += remaining;
        truncated = true;
      } else {
        chunks.push(buf);
        totalBytes += buf.length;
      }
    };

    child.stdout?.on('data', appendChunk);
    child.stderr?.on('data', appendChunk);

    const timer = setTimeout(() => {
      timedOut = true;
      try {
        child.kill('SIGKILL');
      } catch {
        // Process already exited.
      }
    }, timeoutMs);
    timer.unref?.();

    /** @param {number | null} exitCode @param {string} [errorMessage] */
    const finish = (exitCode, errorMessage = '') => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      let output = Buffer.concat(chunks).toString('utf8');
      if (errorMessage) output = output ? `${output}\n${errorMessage}` : errorMessage;
      resolveRun({
        ok: exitCode === 0 && !timedOut,
        exitCode: typeof exitCode === 'number' ? exitCode : null,
        timedOut,
        durationMs: Math.max(0, Date.now() - startedAt),
        output,
        truncated,
      });
    };

    child.on('error', (err) => finish(null, messageOf(err)));
    child.on('close', (code) => finish(code));
  });
}

/** @param {any} entry */
function classifyBranchState(entry) {
  if (entry.staged) return 'staged';
  if (entry.taskStatus === 'running') return 'running';
  if (!entry.branchExists && entry.blockedBy.length > 0) return 'blocked';
  if (entry.dirtyWorktree) return 'dirty';
  if (entry.vsIntegration.status === 'conflicts' || entry.siblingConflicts.length > 0) return 'conflict';
  if (entry.blockedBy.length > 0) return 'blocked';
  return entry.branchExists ? 'ready' : 'unavailable';
}

/**
 * Create integration-branch, conflict-matrix, staging, and verification helpers.
 * @param {{
 *   store: any,
 *   runGit: (cwd: string, args: string[], opts?: any) => Promise<any>,
 *   gitEnv: (extra?: Record<string, any>) => Record<string, any>,
 *   gitMainRepositoryRoot: (dir: string) => Promise<string | null>,
 *   syncWorktreeIncludeFiles: (repoRoot: string, wtPath: string) => Promise<string[]>,
 *   cleanupFailedWorktree: (repoRoot: string, plan: any, branchExistedBefore: boolean) => Promise<void>,
 *   deleteBranchIfPresent: (repoRoot: string, branch: string) => Promise<boolean>,
 *   parseMergeTreeConflicts: (stdout: string) => string[],
 *   WORKTREE_BRANCH_PREFIX: string,
 * }} deps
 */
export function createIntegrationWorktreeHelpers(deps) {
  const {
    store,
    runGit,
    gitEnv,
    gitMainRepositoryRoot,
    syncWorktreeIncludeFiles,
    cleanupFailedWorktree,
    deleteBranchIfPresent,
    parseMergeTreeConflicts,
    WORKTREE_BRANCH_PREFIX,
  } = deps;

  /** @param {any} project */
  function integrationBranchOf(project) {
    const custom = typeof project?.integrationBranch === 'string' ? project.integrationBranch.trim() : '';
    if (custom) return custom;
    const projectId = typeof project?.id === 'string' ? project.id : '';
    return defaultIntegrationBranch(projectId);
  }

  /** @param {any} project */
  function integrationWorktreePlan(project) {
    const projectId = typeof project?.id === 'string' ? project.id : '';
    if (!PROJECT_ID_RE.test(projectId)) {
      throw new Error(`Project id ${JSON.stringify(projectId)} cannot be used as an integration worktree directory.`);
    }
    const poolRoot = resolve(store.worktreesRootDir());
    const projectPool = resolve(poolRoot, projectId);
    const targetPath = resolve(projectPool, INTEGRATION_WORKTREE_DIR);
    if (!withinPath(poolRoot, targetPath) || dirname(targetPath) !== projectPool || basename(targetPath) !== INTEGRATION_WORKTREE_DIR) {
      throw new Error(`Integration worktree path for ${projectId} escapes ${poolRoot}.`);
    }
    return {
      projectId,
      poolRoot,
      projectPool,
      path: targetPath,
      branch: integrationBranchOf(project),
    };
  }

  /** @param {string} mainRoot @param {any} project */
  async function resolveBaseBranchName(mainRoot, project) {
    const configured = typeof project?.prBaseBranch === 'string' ? project.prBaseBranch.trim() : '';
    if (configured) return configured;
    const cur = await runGit(mainRoot, ['rev-parse', '--abbrev-ref', 'HEAD'], { allowFailure: true });
    if (cur.ok && cur.stdout && cur.stdout !== 'HEAD') return cur.stdout;
    return 'main';
  }

  /**
   * @param {string} repoRoot
   * @param {any[]} tasks
   * @param {string[]} depsList
   */
  async function collectUpstreamBranches(repoRoot, tasks, depsList) {
    const byId = new Map(tasks.map((candidate) => [candidate.id, candidate]));
    /** @type {Array<{ id: string, branch: string, sha: string }>} */
    const upstreamBranches = [];
    for (const depId of depsList) {
      const dep = byId.get(depId);
      const branch = typeof dep?.branch === 'string' ? dep.branch.trim() : '';
      if (!branch) continue;
      const rev = await runGit(repoRoot, ['rev-parse', '--verify', `refs/heads/${branch}^{commit}`], { allowFailure: true });
      if (rev.ok && rev.stdout) upstreamBranches.push({ id: depId, branch, sha: rev.stdout });
    }
    return upstreamBranches;
  }

  /**
   * @param {string} repoRoot
   * @param {Array<{ sha: string }>} branches
   * @param {string} targetSha
   */
  async function areAllAncestors(repoRoot, branches, targetSha) {
    for (const up of branches) {
      const anc = await runGit(repoRoot, ['merge-base', '--is-ancestor', up.sha, targetSha], { allowFailure: true });
      if (!anc.ok) return false;
    }
    return true;
  }

  /**
   * @param {string} repoRoot
   * @param {any} project
   * @param {any} task
   * @param {string} fallbackHeadSha
   */
  async function resolveDependencyStartRef(repoRoot, project, task, fallbackHeadSha) {
    const depsList = Array.isArray(task?.dependsOn) ? task.dependsOn : [];
    if (depsList.length === 0) return { startRef: 'HEAD', baseCommit: fallbackHeadSha };

    const tasks = Array.isArray(project?.tasks) ? project.tasks : [];
    const upstreamBranches = await collectUpstreamBranches(repoRoot, tasks, depsList);
    const integrationBranch = integrationBranchOf(project);
    const integrationRev = await runGit(repoRoot, ['rev-parse', '--verify', `refs/heads/${integrationBranch}^{commit}`], { allowFailure: true });
    const intSha = integrationRev.ok && integrationRev.stdout ? integrationRev.stdout : '';

    if (intSha) {
      const allIn = await areAllAncestors(repoRoot, upstreamBranches, intSha);
      if (allIn && (upstreamBranches.length > 0 || intSha !== fallbackHeadSha)) {
        return { startRef: intSha, baseCommit: intSha };
      }
    }
    if (upstreamBranches.length === 1) {
      return { startRef: upstreamBranches[0].sha, baseCommit: upstreamBranches[0].sha };
    }
    if (intSha) return { startRef: intSha, baseCommit: intSha };
    return { startRef: 'HEAD', baseCommit: fallbackHeadSha };
  }

  /** @param {string} mainRoot @param {any} project */
  async function ensureIntegrationWorktree(mainRoot, project) {
    const plan = integrationWorktreePlan(project);
    const refCheck = await runGit(mainRoot, ['check-ref-format', `refs/heads/${plan.branch}`], { allowFailure: true });
    if (!refCheck.ok) {
      throw httpError(400, `"${plan.branch}" is not a valid git branch name for project integration.`);
    }

    const existsOnDisk = await pathExists(plan.path);
    const branchExists = (
      await runGit(mainRoot, ['show-ref', '--verify', '--quiet', `refs/heads/${plan.branch}`], { allowFailure: true })
    ).ok;

    if (existsOnDisk) {
      const head = await runGit(plan.path, ['rev-parse', '--abbrev-ref', 'HEAD'], { allowFailure: true });
      if (!head.ok || head.stdout !== plan.branch) {
        throw httpError(409, `Integration worktree ${plan.path} is not checked out on ${plan.branch}.`);
      }
      const rev = await runGit(plan.path, ['rev-parse', 'HEAD']);
      return { ...plan, created: false, commit: rev.stdout };
    }

    const configuredBase = typeof project?.prBaseBranch === 'string' ? project.prBaseBranch.trim() : '';
    let startRef = 'HEAD';
    if (configuredBase) {
      const baseValid = await runGit(mainRoot, ['rev-parse', '--verify', `${configuredBase}^{commit}`], { allowFailure: true });
      if (baseValid.ok && baseValid.stdout) startRef = baseValid.stdout;
    }

    await mkdir(plan.projectPool, { recursive: true });
    try {
      const addArgs = branchExists
        ? ['worktree', 'add', '--', plan.path, plan.branch]
        : ['worktree', 'add', '-b', plan.branch, '--', plan.path, startRef];
      await runGit(mainRoot, ['-c', 'core.hooksPath=/dev/null', '-c', 'core.fsmonitor=false', '-c', 'submodule.recurse=false', ...addArgs]);
      const head = await runGit(plan.path, ['rev-parse', '--abbrev-ref', 'HEAD'], { allowFailure: true });
      if (!head.ok || head.stdout !== plan.branch) {
        throw new Error(`the integration checkout is not on ${plan.branch}`);
      }
    } catch (error) {
      await cleanupFailedWorktree(mainRoot, plan, branchExists);
      throw httpError(500, `Could not create integration worktree: ${messageOf(error)}`);
    }

    await syncWorktreeIncludeFiles(mainRoot, plan.path);
    const rev = await runGit(plan.path, ['rev-parse', 'HEAD']);
    return { ...plan, created: true, commit: rev.stdout };
  }

  /** @param {any} project @param {any} task */
  async function isTaskBranchUnmerged(project, task) {
    const branch = typeof task?.branch === 'string' ? task.branch.trim() : '';
    const workspace = typeof project?.workspace === 'string' ? project.workspace.trim() : '';
    if (!branch || !workspace || !(await isDirectory(workspace))) return false;
    const mainRoot = await gitMainRepositoryRoot(workspace);
    if (!mainRoot) return false;
    const ref = await runGit(mainRoot, ['show-ref', '--verify', '--quiet', `refs/heads/${branch}`], { allowFailure: true });
    if (!ref.ok) return false;

    const inHead = await runGit(mainRoot, ['merge-base', '--is-ancestor', branch, 'HEAD'], { allowFailure: true });
    if (inHead.ok) return false;

    const integrationBranch = integrationBranchOf(project);
    const intRef = await runGit(mainRoot, ['show-ref', '--verify', '--quiet', `refs/heads/${integrationBranch}`], { allowFailure: true });
    if (intRef.ok) {
      const inIntegration = await runGit(mainRoot, ['merge-base', '--is-ancestor', branch, integrationBranch], { allowFailure: true });
      if (inIntegration.ok) return false;
    }
    return true;
  }

  /**
   * @param {{ mainRoot: string, integrationBranch: string, integrationExists: boolean, baseBranch: string, targetRef: string }} ctx
   * @param {any} task
   * @param {string} branch
   * @param {string} wtPath
   */
  async function inspectExistingBranchDetails(ctx, task, branch, wtPath) {
    const { mainRoot, integrationBranch, integrationExists, baseBranch, targetRef } = ctx;
    let dirtyWorktree = false;
    if (wtPath && (await isDirectory(wtPath))) {
      const wtStatus = await runGit(wtPath, ['status', '--porcelain'], { allowFailure: true });
      dirtyWorktree = wtStatus.ok && wtStatus.stdout.length > 0;
    }
    const staged = integrationExists
      ? (await runGit(mainRoot, ['merge-base', '--is-ancestor', branch, integrationBranch], { allowFailure: true })).ok
      : false;
    const statBase = task.baseCommit || (integrationExists ? baseBranch : targetRef);
    const statBaseValid = await runGit(mainRoot, ['rev-parse', '--verify', `${statBase}^{commit}`], { allowFailure: true });
    const stats = await computeBranchDiffStats(runGit, mainRoot, statBaseValid.ok ? statBaseValid.stdout : 'HEAD', branch);
    const vsIntegration = staged
      ? { status: 'already_merged', conflictFiles: /** @type {string[]} */ ([]) }
      : await probeMergeTreeWith(runGit, parseMergeTreeConflicts, mainRoot, targetRef, branch);
    return { staged, dirtyWorktree, stats, vsIntegration };
  }

  /**
   * @param {{ mainRoot: string, integrationBranch: string, integrationExists: boolean, baseBranch: string, targetRef: string, byId: Map<string, any> }} ctx
   * @param {any} task
   */
  async function inspectBranchEntry(ctx, task) {
    const branch = typeof task?.branch === 'string' ? task.branch.trim() : '';
    const wtPath = typeof task?.worktreePath === 'string' ? task.worktreePath.trim() : '';
    const unresolvedDeps = (task.dependsOn || [])
      .map((/** @type {string} */ id) => ctx.byId.get(id))
      .filter((/** @type {any} */ dep) => dep && dep.status !== 'resolved')
      .map((/** @type {any} */ dep) => ({ taskId: dep.id, title: dep.title, status: dep.status }));

    if (!branch && unresolvedDeps.length === 0) return null;
    const branchExists = branch
      ? (await runGit(ctx.mainRoot, ['show-ref', '--verify', '--quiet', `refs/heads/${branch}`], { allowFailure: true })).ok
      : false;
    if (!branchExists && unresolvedDeps.length === 0) return null;

    const details = branchExists
      ? await inspectExistingBranchDetails(ctx, task, branch, wtPath)
      : {
          staged: false,
          dirtyWorktree: false,
          stats: { additions: 0, deletions: 0, changedFiles: 0 },
          vsIntegration: { status: 'unavailable', conflictFiles: /** @type {string[]} */ ([]) },
        };

    return {
      taskId: task.id,
      title: task.title,
      taskStatus: task.status,
      branch: branch || `${WORKTREE_BRANCH_PREFIX}${task.id}`,
      branchExists,
      worktreePath: wtPath,
      dependsOn: Array.isArray(task.dependsOn) ? task.dependsOn : [],
      staged: details.staged,
      dirtyWorktree: details.dirtyWorktree,
      additions: details.stats.additions,
      deletions: details.stats.deletions,
      changedFiles: details.stats.changedFiles,
      vsIntegration: details.vsIntegration,
      siblingConflicts: /** @type {any[]} */ ([]),
      blockedBy: unresolvedDeps,
      state: 'ready',
    };
  }

  /**
   * @param {string} mainRoot
   * @param {any[]} branchEntries
   */
  async function buildPairwiseMatrix(mainRoot, branchEntries) {
    const activeUnmerged = branchEntries
      .filter((entry) => entry.branchExists && !entry.staged && entry.taskStatus === 'review')
      .slice(0, MAX_PAIRWISE_BRANCHES);
    /** @type {any[]} */
    const matrix = [];
    for (let i = 0; i < activeUnmerged.length; i += 1) {
      for (let j = i + 1; j < activeUnmerged.length; j += 1) {
        const left = activeUnmerged[i];
        const right = activeUnmerged[j];
        const probe = await probeMergeTreeWith(runGit, parseMergeTreeConflicts, mainRoot, left.branch, right.branch);
        matrix.push({
          leftTaskId: left.taskId,
          rightTaskId: right.taskId,
          leftBranch: left.branch,
          rightBranch: right.branch,
          status: probe.status,
          clean: probe.status === 'clean',
          conflictFiles: probe.conflictFiles,
        });
        if (probe.status === 'conflicts') {
          left.siblingConflicts.push({ taskId: right.taskId, title: right.title, branch: right.branch, conflictFiles: probe.conflictFiles });
          right.siblingConflicts.push({ taskId: left.taskId, title: left.title, branch: left.branch, conflictFiles: probe.conflictFiles });
        }
      }
    }
    return matrix;
  }

  /**
   * @param {any} project
   * @param {string} integrationBranch
   * @param {string} verifyCommand
   * @param {any} lastVerification
   * @param {any} lastPr
   * @param {string} reason
   */
  function buildUnavailableStatus(project, integrationBranch, verifyCommand, lastVerification, lastPr, reason) {
    return {
      available: false,
      integrationBranch,
      integrationExists: false,
      integrationCommit: '',
      baseBranch: typeof project?.prBaseBranch === 'string' && project.prBaseBranch.trim() ? project.prBaseBranch.trim() : 'main',
      verifyCommand,
      lastVerification: lastVerification || project?.lastVerification || null,
      lastPr: lastPr || project?.lastPr || null,
      branches: [],
      matrix: [],
      updatedAt: Date.now(),
      reason,
    };
  }

  /**
   * @param {string} mainRoot
   * @param {string} integrationBranch
   * @param {string} baseBranch
   */
  async function resolveIntegrationTarget(mainRoot, integrationBranch, baseBranch) {
    const intRev = await runGit(mainRoot, ['rev-parse', '--verify', `refs/heads/${integrationBranch}^{commit}`], { allowFailure: true });
    const integrationExists = intRev.ok && Boolean(intRev.stdout);
    const integrationCommit = integrationExists ? intRev.stdout : '';
    let targetRef = integrationExists ? integrationBranch : 'HEAD';
    if (!integrationExists && baseBranch) {
      const baseCheck = await runGit(mainRoot, ['rev-parse', '--verify', `${baseBranch}^{commit}`], { allowFailure: true });
      if (baseCheck.ok && baseCheck.stdout) targetRef = baseBranch;
    }
    return { integrationExists, integrationCommit, targetRef };
  }

  /**
   * @param {any} project
   * @param {string} integrationBranch
   * @param {string} verifyCommand
   * @param {any} lastVerification
   * @param {any} lastPr
   */
  async function resolveIntegrationWorkspace(project, integrationBranch, verifyCommand, lastVerification, lastPr) {
    const workspace = typeof project?.workspace === 'string' ? project.workspace.trim() : '';
    if (!workspace || !(await isDirectory(workspace))) {
      return { unavailable: buildUnavailableStatus(project, integrationBranch, verifyCommand, lastVerification, lastPr, 'Project workspace is missing.') };
    }
    const mainRoot = await gitMainRepositoryRoot(workspace);
    if (!mainRoot) {
      return { unavailable: buildUnavailableStatus(project, integrationBranch, verifyCommand, lastVerification, lastPr, 'Project workspace is not a git repository.') };
    }
    const headRev = await runGit(mainRoot, ['rev-parse', '--verify', 'HEAD'], { allowFailure: true });
    if (!headRev.ok || !headRev.stdout) {
      return { unavailable: buildUnavailableStatus(project, integrationBranch, verifyCommand, lastVerification, lastPr, 'Git repository has no commits yet.') };
    }
    return { mainRoot };
  }

  /**
   * @param {any} project
   * @param {{ lastVerification?: any, lastPr?: any }} [opts]
   */
  async function getIntegrationStatus(project, { lastVerification = null, lastPr = null } = {}) {
    const integrationBranch = integrationBranchOf(project);
    const verifyCommand = typeof project?.verifyCommand === 'string' ? project.verifyCommand.trim() : '';
    const resolved = await resolveIntegrationWorkspace(project, integrationBranch, verifyCommand, lastVerification, lastPr);
    if (resolved.unavailable || !resolved.mainRoot) return resolved.unavailable;
    const { mainRoot } = resolved;

    const baseBranch = await resolveBaseBranchName(mainRoot, project);
    const { integrationExists, integrationCommit, targetRef } = await resolveIntegrationTarget(mainRoot, integrationBranch, baseBranch);
    const tasks = Array.isArray(project?.tasks) ? project.tasks : [];
    const byId = new Map(tasks.map((/** @type {any} */ t) => [t.id, t]));
    /** @type {any[]} */
    const branchEntries = [];
    const inspectCtx = { mainRoot, integrationBranch, integrationExists, baseBranch, targetRef, byId };
    for (const task of tasks) {
      const entry = await inspectBranchEntry(inspectCtx, task);
      if (entry) branchEntries.push(entry);
    }

    const matrix = await buildPairwiseMatrix(mainRoot, branchEntries);
    for (const entry of branchEntries) entry.state = classifyBranchState(entry);

    return {
      available: true,
      integrationBranch,
      integrationExists,
      integrationCommit,
      baseBranch,
      verifyCommand,
      lastVerification: lastVerification || project?.lastVerification || null,
      lastPr: lastPr || project?.lastPr || null,
      branches: branchEntries,
      matrix,
      updatedAt: Date.now(),
    };
  }

  /**
   * @param {string} mainRoot
   * @param {any[]} tasks
   * @param {string[]} requestedIds
   */
  async function resolveStageTargets(mainRoot, tasks, requestedIds) {
    /** @type {Array<{ task: any, branch: string }>} */
    const targets = [];
    for (const id of requestedIds) {
      const task = tasks.find((t) => t.id === id);
      if (!task) throw httpError(404, `Task ${id} not found.`);
      const branch = typeof task.branch === 'string' ? task.branch.trim() : '';
      if (!branch) throw httpError(400, `Task ${id} has no worktree branch to stage.`);
      const branchRef = await runGit(mainRoot, ['show-ref', '--verify', '--quiet', `refs/heads/${branch}`], { allowFailure: true });
      if (!branchRef.ok) throw httpError(404, `Branch "${branch}" no longer exists in the repository.`);
      const wtPath = typeof task.worktreePath === 'string' ? task.worktreePath.trim() : '';
      if (wtPath && (await isDirectory(wtPath))) {
        const wtStatus = await runGit(wtPath, ['status', '--porcelain'], { allowFailure: true });
        if (wtStatus.ok && wtStatus.stdout.length > 0) {
          throw httpError(
            409,
            `Worktree for task ${task.id} has uncommitted changes. Commit or recover them before staging ${branch}.`,
            { dirtyWorktree: true, taskId: task.id, branch },
          );
        }
      }
      targets.push({ task, branch });
    }
    return targets;
  }

  /**
   * @param {any} integration
   * @param {{ task: any, branch: string }} target
   */
  async function mergeTargetIntoIntegration(integration, { task, branch }) {
    const already = await runGit(integration.path, ['merge-base', '--is-ancestor', branch, 'HEAD'], { allowFailure: true });
    if (already.ok) {
      const cur = await runGit(integration.path, ['rev-parse', 'HEAD']);
      return { taskId: task.id, branch, alreadyStaged: true, commit: cur.stdout };
    }
    const mergeRes = await runGit(
      integration.path,
      ['-c', 'core.hooksPath=/dev/null', 'merge', '--no-edit', '--', branch],
      { allowFailure: true },
    );
    if (!mergeRes.ok) {
      const unmerged = await runGit(integration.path, ['diff', '--name-only', '--diff-filter=U'], { allowFailure: true });
      const conflictFiles = unmerged.ok
        ? unmerged.stdout.split(/\r?\n/).map((/** @type {string} */ line) => line.trim()).filter(Boolean).slice(0, MAX_CONFLICT_FILES)
        : [];
      await runGit(integration.path, ['merge', '--abort'], { allowFailure: true });
      throw httpError(
        409,
        `Staging "${branch}" into "${integration.branch}" hit conflicts and was aborted cleanly: ${mergeRes.stderr || mergeRes.stdout}`,
        { conflict: true, taskId: task.id, branch, conflictFiles },
      );
    }
    const newHead = await runGit(integration.path, ['rev-parse', 'HEAD']);
    return { taskId: task.id, branch, alreadyStaged: false, commit: newHead.stdout };
  }

  /** @param {any} project @param {string[]} [taskIds] */
  async function stageTaskBranches(project, taskIds = []) {
    const workspace = typeof project?.workspace === 'string' ? project.workspace.trim() : '';
    if (!workspace || !(await isDirectory(workspace))) {
      throw httpError(400, 'Project workspace is missing; cannot stage task branches.');
    }
    const mainRoot = await gitMainRepositoryRoot(workspace);
    if (!mainRoot) throw httpError(400, 'Project workspace is not a git repository.');

    const tasks = Array.isArray(project?.tasks) ? project.tasks : [];
    const requestedIds = Array.isArray(taskIds) && taskIds.length > 0
      ? taskIds.filter((id) => typeof id === 'string' && id.trim())
      : tasks.filter((/** @type {any} */ t) => t.status === 'review' && t.branch).map((/** @type {any} */ t) => t.id);
    if (requestedIds.length === 0) throw httpError(400, 'No task branches selected to stage.');

    const targets = await resolveStageTargets(mainRoot, tasks, requestedIds);
    const integration = await ensureIntegrationWorktree(mainRoot, project);
    const staged = [];
    for (const target of targets) {
      staged.push(await mergeTargetIntoIntegration(integration, target));
    }

    const finalHead = await runGit(integration.path, ['rev-parse', 'HEAD']);
    return {
      integrationBranch: integration.branch,
      integrationWorktreePath: integration.path,
      integrationCommit: finalHead.stdout,
      staged,
    };
  }

  /**
   * @param {any} project
   * @param {{ command?: string, timeoutMs?: number }} [opts]
   */
  async function verifyIntegrationWorktree(project, { command = '', timeoutMs = DEFAULT_VERIFY_TIMEOUT_MS } = {}) {
    const effectiveCommand = String(command || project?.verifyCommand || '').trim();
    if (!effectiveCommand) {
      throw httpError(400, 'No verification command is configured for this project. Set verifyCommand in Project Settings.');
    }
    const workspace = typeof project?.workspace === 'string' ? project.workspace.trim() : '';
    if (!workspace || !(await isDirectory(workspace))) {
      throw httpError(400, 'Project workspace is missing; cannot run verification.');
    }
    const mainRoot = await gitMainRepositoryRoot(workspace);
    if (!mainRoot) throw httpError(400, 'Project workspace is not a git repository.');

    const integration = await ensureIntegrationWorktree(mainRoot, project);
    const boundedTimeout = Math.min(Math.max(Number(timeoutMs) || DEFAULT_VERIFY_TIMEOUT_MS, 1000), MAX_VERIFY_TIMEOUT_MS);
    const runResult = await runBoundedShellCommand(integration.path, effectiveCommand, boundedTimeout, gitEnv());

    return {
      ...runResult,
      command: effectiveCommand,
      integrationBranch: integration.branch,
      integrationCommit: integration.commit,
      at: Date.now(),
    };
  }

  /** @param {any} project */
  async function removeIntegrationWorktree(project) {
    const workspace = typeof project?.workspace === 'string' ? project.workspace.trim() : '';
    let plan;
    try {
      plan = integrationWorktreePlan(project);
    } catch {
      return null;
    }
    const start = (await isDirectory(plan.path)) ? plan.path : workspace;
    const repoRoot = start && (await isDirectory(start)) ? await gitMainRepositoryRoot(start) : null;
    if (!repoRoot) {
      if (await pathExists(plan.path)) {
        await rm(plan.path, { recursive: true, force: true });
        return { removed: true, branchDeleted: false };
      }
      return null;
    }
    let removed = false;
    if (await pathExists(plan.path)) {
      const res = await runGit(repoRoot, ['worktree', 'remove', '--force', '--', plan.path], { allowFailure: true });
      if (!res.ok) await rm(plan.path, { recursive: true, force: true });
      removed = true;
    }
    await runGit(repoRoot, ['worktree', 'prune'], { allowFailure: true });
    const branchDeleted = await deleteBranchIfPresent(repoRoot, plan.branch);
    return { removed, branchDeleted };
  }

  return {
    integrationBranchOf,
    integrationWorktreePlan,
    resolveBaseBranchName,
    resolveDependencyStartRef,
    ensureIntegrationWorktree,
    isTaskBranchUnmerged,
    getIntegrationStatus,
    stageTaskBranches,
    verifyIntegrationWorktree,
    removeIntegrationWorktree,
  };
}
