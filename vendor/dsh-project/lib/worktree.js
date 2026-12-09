/**
 * Opt-in per-task Git worktree isolation, diff inspection, safe merge, and cleanup.
 *
 * Worktrees are created under `$DSH_HOME/project-worktrees/<projectId>/<taskId>`
 * on branch `project/<taskId>`, outside the user's repository so they never
 * pollute `git status` or require `.gitignore` modifications.
 */
import { execFile, spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { copyFile, lstat, mkdir, readFile, realpath, rm, stat, utimes } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { promisify } from 'node:util';
import { withinPath } from '../../dsh-shared/lib/path-guard.mjs';
import { MAX_CONCURRENCY, PROJECT_ID_RE, TASK_ID_RE, defaultIntegrationBranch, httpError, messageOf } from './schema.js';
import { isDirectory, pathExists } from './store.js';

const execFileAsync = promisify(execFile);

export const WORKTREE_BRANCH_PREFIX = 'project/';
export const WORKTREE_INCLUDE_FILE = '.worktreeinclude';
export const INTEGRATION_WORKTREE_DIR = '_integration';
const GIT_TIMEOUT_MS = 120_000;
const GIT_MAX_BUFFER = 8 * 1024 * 1024;
const MAX_DIFF_BYTES = 512 * 1024;
const MAX_INCLUDE_RULES = 200;
const MAX_INCLUDE_FILES = 100;
const MAX_INCLUDE_FILE_BYTES = 10 * 1024 * 1024;
const MAX_PAIRWISE_BRANCHES = MAX_CONCURRENCY;
const MAX_CONFLICT_FILES = 20;
const MAX_VERIFY_OUTPUT_BYTES = 64 * 1024;
const DEFAULT_VERIFY_TIMEOUT_MS = 120_000;
const MAX_VERIFY_TIMEOUT_MS = 300_000;

const GIT_UNSET_KEYS = [
  'GIT_DIR', 'GIT_WORK_TREE', 'GIT_COMMON_DIR', 'GIT_INDEX_FILE', 'GIT_OBJECT_DIRECTORY',
  'GIT_ALTERNATE_OBJECT_DIRECTORIES', 'GIT_CONFIG', 'GIT_CONFIG_PARAMETERS', 'GIT_CONFIG_COUNT',
  'GIT_CEILING_DIRECTORIES', 'GIT_PREFIX', 'GIT_SHALLOW_FILE', 'GIT_GRAFT_FILE',
  'GIT_REPLACE_REF_BASE', 'GIT_ATTR_SOURCE',
];

function gitEnv(extra = {}) {
  /** @type {Record<string, any>} */
  const env = {
    ...process.env,
    GIT_TERMINAL_PROMPT: '0',
    GIT_LFS_SKIP_SMUDGE: '1',
    GIT_NO_LAZY_FETCH: '1',
  };
  for (const key of GIT_UNSET_KEYS) delete env[key];
  for (const [k, v] of Object.entries(extra)) {
    if (v === undefined) delete env[k];
    else env[k] = v;
  }
  return env;
}

function normalizeGitFailure(error, trim) {
  const out = typeof error?.stdout === 'string' ? error.stdout : '';
  const err = typeof error?.stderr === 'string' ? error.stderr : '';
  return {
    ok: false,
    code: typeof error?.code === 'number' ? error.code : null,
    stdout: trim ? out.trim() : out,
    stderr: trim ? err.trim() : err,
    error,
  };
}

export async function runGit(cwd, args, { allowFailure = false, env = {}, trim = true } = {}) {
  const effectiveArgs = process.platform === 'win32'
    ? ['-c', 'core.longpaths=true', ...args]
    : args;
  try {
    const { stdout, stderr } = await execFileAsync('git', effectiveArgs, {
      cwd,
      env: gitEnv(env),
      timeout: GIT_TIMEOUT_MS,
      maxBuffer: GIT_MAX_BUFFER,
      windowsHide: true,
    });
    const out = String(stdout ?? '');
    const err = String(stderr ?? '');
    return { ok: true, code: 0, stdout: trim ? out.trim() : out, stderr: trim ? err.trim() : err };
  } catch (error) {
    const result = normalizeGitFailure(error, trim);
    if (allowFailure) return result;
    const codeLabel = result.code === null ? '' : ` (exit ${result.code})`;
    throw new Error(`git ${args.join(' ')} failed${codeLabel}: ${result.stderr || result.stdout || messageOf(error)}`);
  }
}

export async function gitRepositoryRoot(directory) {
  const result = await runGit(directory, ['rev-parse', '--show-toplevel'], { allowFailure: true });
  if (result.ok) return result.stdout;
  if (result.code === 128 && /not a git repository/i.test(result.stderr)) return null;
  throw new Error(
    `Could not read the git repository at ${directory}: ${result.stderr || result.stdout || (result.code === null ? 'git is not available' : `exit ${result.code}`)}`,
  );
}

export async function gitMainRepositoryRoot(directory) {
  const result = await runGit(directory, ['worktree', 'list', '--porcelain'], { allowFailure: true });
  if (!result.ok) return null;
  const first = result.stdout.split(/\r?\n/).find((line) => line.startsWith('worktree '));
  return first ? first.slice('worktree '.length).trim() : null;
}

function parseDiffFiles(numstatOut, nameStatusOut) {
  const statuses = new Map();
  for (const line of String(nameStatusOut || '').split(/\r?\n/).filter(Boolean)) {
    const tab = line.indexOf('\t');
    if (tab === -1) continue;
    const status = line.slice(0, tab).trim().slice(0, 1) || 'M';
    const filePath = line.slice(tab + 1).trim();
    if (filePath) statuses.set(filePath, status);
  }
  const files = [];
  for (const line of String(numstatOut || '').split(/\r?\n/).filter(Boolean)) {
    const parts = line.split('\t');
    if (parts.length < 3) continue;
    const added = parts[0];
    const deleted = parts[1];
    const filePath = parts.slice(2).join('\t').trim();
    if (!filePath) continue;
    const binary = added === '-' || deleted === '-';
    files.push({
      path: filePath,
      status: statuses.get(filePath) || 'M',
      additions: binary ? 0 : Number(added) || 0,
      deletions: binary ? 0 : Number(deleted) || 0,
      ...(binary ? { binary: true } : {}),
    });
  }
  return files;
}

async function computeGitDiff(repoDir, baseRef, pathspec = '') {
  const gitIndexRes = await runGit(repoDir, ['rev-parse', '--git-path', 'index'], { allowFailure: true });
  if (!gitIndexRes.ok) {
    throw new Error(`Could not locate git index in ${repoDir}: ${gitIndexRes.stderr}`);
  }
  const realIndexPath = resolve(repoDir, gitIndexRes.stdout);
  const tempIndex = join(tmpdir(), `whale-proj-idx-${randomUUID()}`);
  const tail = pathspec ? ['--', pathspec] : [];
  try {
    if (await pathExists(realIndexPath)) {
      const indexStat = await stat(realIndexPath);
      await copyFile(realIndexPath, tempIndex);
      // Floor mtime to whole seconds (<= realIndexPath mtime) so git's racy-git check
      // still re-hashes working tree files modified in the same tick with identical size.
      await utimes(tempIndex, indexStat.atime, Math.floor(indexStat.mtimeMs / 1000));
    }
    const env = { GIT_INDEX_FILE: tempIndex };
    await runGit(repoDir, ['add', '-A', ...tail], { env });
    const [numstat, nameStatus, rawDiff] = await Promise.all([
      runGit(repoDir, ['-c', 'core.quotepath=off', 'diff', '--cached', '--no-renames', '--numstat', baseRef, ...tail], { env }),
      runGit(repoDir, ['-c', 'core.quotepath=off', 'diff', '--cached', '--no-renames', '--name-status', baseRef, ...tail], { env }),
      runGit(repoDir, ['-c', 'core.quotepath=off', 'diff', '--cached', '--no-renames', baseRef, ...tail], { env, trim: false }),
    ]);
    const files = parseDiffFiles(numstat.stdout, nameStatus.stdout);
    const fullDiff = rawDiff.stdout;
    const truncated = Buffer.byteLength(fullDiff, 'utf8') > MAX_DIFF_BYTES;
    const diff = truncated ? fullDiff.slice(0, MAX_DIFF_BYTES) : fullDiff;
    return { files, diff, truncated };
  } finally {
    await rm(tempIndex, { force: true }).catch(() => { /* Temporary git index may already be absent. */ });
  }
}

function hasUnsafeRelSegment(rel) {
  if (!rel || isAbsolute(rel) || /^[A-Za-z]:/.test(rel)) return true;
  const parts = rel.split(/[\\/]+/);
  return parts.some((part) => !part || part === '.' || part === '..' || part.toLowerCase() === '.git');
}

async function parseWorktreeIncludeRules(includePath) {
  let includeInfo;
  try {
    includeInfo = await lstat(includePath);
  } catch {
    return [];
  }
  if (!includeInfo.isFile() || includeInfo.isSymbolicLink() || includeInfo.size > 256 * 1024) {
    return [];
  }
  let raw;
  try {
    raw = await readFile(includePath, 'utf8');
  } catch {
    return [];
  }
  /** @type {string[]} */
  const rules = [];
  for (const rawLine of raw.split(/\r?\n/)) {
    const trimmed = rawLine.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    const cleaned = trimmed.replace(/\\/g, '/').replace(/^\.\//, '');
    if (!cleaned || cleaned.startsWith('/') || /^[A-Za-z]:/.test(cleaned)) continue;
    const segments = cleaned.split('/');
    if (segments.some((part) => part === '..' || part.toLowerCase() === '.git')) continue;
    if (!rules.includes(cleaned)) rules.push(cleaned);
    if (rules.length >= MAX_INCLUDE_RULES) break;
  }
  return rules;
}

async function collectIncludeCandidates(repoRoot, rules) {
  const pathspecs = rules.map((rule) => `:(glob)${rule}`);
  const [ignoredRes, untrackedRes] = await Promise.all([
    runGit(repoRoot, ['ls-files', '--others', '--ignored', '--exclude-standard', '-z', '--', ...pathspecs], {
      allowFailure: true,
      trim: false,
    }),
    runGit(repoRoot, ['ls-files', '--others', '--exclude-standard', '-z', '--', ...pathspecs], {
      allowFailure: true,
      trim: false,
    }),
  ]);
  const candidates = new Set();
  for (const res of [ignoredRes, untrackedRes]) {
    if (!res.ok || !res.stdout) continue;
    for (const entry of res.stdout.split('\0')) {
      const normalized = entry.replace(/\\/g, '/').trim();
      if (normalized) candidates.add(normalized);
    }
  }
  return candidates;
}

async function copyIncludedFile(realRepoRoot, realWorktreeRoot, rel) {
  if (hasUnsafeRelSegment(rel)) return false;
  const src = resolve(realRepoRoot, rel);
  if (!withinPath(realRepoRoot, src)) return false;
  let srcLstat;
  try {
    srcLstat = await lstat(src);
  } catch {
    return false;
  }
  if (!srcLstat.isFile() || srcLstat.isSymbolicLink() || srcLstat.size > MAX_INCLUDE_FILE_BYTES) {
    return false;
  }
  const realSrc = await realpath(src).catch(() => '');
  if (!realSrc || !withinPath(realRepoRoot, realSrc)) return false;
  const dest = resolve(realWorktreeRoot, rel);
  if (!withinPath(realWorktreeRoot, dest)) return false;
  try {
    await mkdir(dirname(dest), { recursive: true });
    await copyFile(realSrc, dest);
    return true;
  } catch {
    // Skip individual unreadable or conflicting include targets without breaking worktree setup.
    return false;
  }
}

async function syncWorktreeIncludeFiles(repoRoot, worktreePath) {
  const rules = await parseWorktreeIncludeRules(join(repoRoot, WORKTREE_INCLUDE_FILE));
  if (rules.length === 0) return [];
  const candidates = await collectIncludeCandidates(repoRoot, rules);
  if (candidates.size === 0) return [];

  const [realRepoRoot, realWorktreeRoot] = await Promise.all([
    realpath(repoRoot),
    realpath(worktreePath),
  ]);
  const copied = [];
  for (const rel of candidates) {
    if (copied.length >= MAX_INCLUDE_FILES) break;
    if (await copyIncludedFile(realRepoRoot, realWorktreeRoot, rel)) {
      copied.push(rel);
    }
  }
  return copied;
}

function parseMergeTreeConflicts(stdout) {
  const lines = String(stdout || '').split(/\r?\n/);
  /** @type {string[]} */
  const files = [];
  // Output format of `git merge-tree --write-tree --name-only`:
  // line 0: <tree-oid>
  // lines 1..k: conflicted file paths (terminated by an empty line)
  for (let i = 1; i < lines.length; i += 1) {
    const line = lines[i].trim();
    if (!line) break;
    if (!files.includes(line)) files.push(line);
    if (files.length >= MAX_CONFLICT_FILES) break;
  }
  return files;
}

export async function probeMergeTree(mainRoot, leftRef, rightRef) {
  const probe = await runGit(mainRoot, ['merge-tree', '--write-tree', '--name-only', leftRef, rightRef], {
    allowFailure: true,
    trim: false,
  });
  if (probe.ok) {
    return { status: 'clean', conflictFiles: [] };
  }
  if (probe.code === 1) {
    return { status: 'conflicts', conflictFiles: parseMergeTreeConflicts(probe.stdout) };
  }
  return { status: 'unavailable', conflictFiles: [] };
}

async function computeBranchDiffStats(mainRoot, baseRef, branch) {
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

function runBoundedShellCommand(cwd, command, timeoutMs) {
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
      env: gitEnv(),
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe'],
      detached: process.platform !== 'win32',
    });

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

    const killChild = () => {
      try {
        if (process.platform !== 'win32' && child.pid) {
          process.kill(-child.pid, 'SIGKILL');
        } else {
          child.kill('SIGKILL');
        }
      } catch {
        try {
          child.kill('SIGKILL');
        } catch {
          // Process already exited.
        }
      }
    };

    const timer = setTimeout(() => {
      timedOut = true;
      killChild();
    }, timeoutMs);
    timer.unref?.();

    const finish = (exitCode, errorMessage = '') => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      let output = Buffer.concat(chunks).toString('utf8');
      if (errorMessage) {
        output = output ? `${output}\n${errorMessage}` : errorMessage;
      }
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

async function checkWorktreeMergeability(mainRoot, wtPath, branch, changedFiles) {
  const unavailable = {
    status: 'unavailable',
    canMergeCleanly: false,
    changedFiles,
    conflictFiles: [],
    reason: '',
  };
  if (!mainRoot || !branch) return unavailable;
  try {
    const ref = await runGit(mainRoot, ['show-ref', '--verify', '--quiet', `refs/heads/${branch}`], { allowFailure: true });
    if (!ref.ok) return unavailable;

    if (wtPath && (await isDirectory(wtPath))) {
      const wtStatus = await runGit(wtPath, ['status', '--porcelain'], { allowFailure: true });
      if (wtStatus.ok && wtStatus.stdout.length > 0) {
        return {
          status: 'dirty_worktree',
          canMergeCleanly: false,
          changedFiles,
          conflictFiles: [],
          reason: '工作树存在未提交改动',
        };
      }
    }

    const mainStatus = await runGit(mainRoot, ['status', '--porcelain'], { allowFailure: true });
    if (mainStatus.ok && mainStatus.stdout.length > 0) {
      return {
        status: 'dirty_workspace',
        canMergeCleanly: false,
        changedFiles,
        conflictFiles: [],
        reason: '主工作区存在未提交改动',
      };
    }

    const ancestor = await runGit(mainRoot, ['merge-base', '--is-ancestor', branch, 'HEAD'], { allowFailure: true });
    if (ancestor.ok) {
      return {
        status: 'already_merged',
        canMergeCleanly: true,
        changedFiles,
        conflictFiles: [],
        reason: '',
      };
    }

    const probe = await runGit(mainRoot, ['merge-tree', '--write-tree', '--name-only', 'HEAD', branch], {
      allowFailure: true,
      trim: false,
    });
    if (probe.ok) {
      return {
        status: 'clean',
        canMergeCleanly: true,
        changedFiles,
        conflictFiles: [],
        reason: '',
      };
    }
    if (probe.code === 1) {
      const conflictFiles = parseMergeTreeConflicts(probe.stdout);
      return {
        status: 'conflicts',
        canMergeCleanly: false,
        changedFiles,
        conflictFiles,
        reason: conflictFiles.length > 0
          ? `与主分支存在冲突（${conflictFiles.slice(0, 3).join(', ')}${conflictFiles.length > 3 ? '…' : ''}）`
          : '与主分支存在合并冲突',
      };
    }
    return unavailable;
  } catch {
    return unavailable;
  }
}

export function createWorktreeManager(store) {
  function worktreePlan(project, task) {
    const projectId = typeof project?.id === 'string' ? project.id : '';
    const taskId = typeof task?.id === 'string' ? task.id : '';
    if (!PROJECT_ID_RE.test(projectId)) {
      throw new Error(`Project id ${JSON.stringify(projectId)} cannot be used as a worktree directory.`);
    }
    if (!TASK_ID_RE.test(taskId)) {
      throw new Error(`Task id ${JSON.stringify(taskId)} cannot be used as a worktree name.`);
    }
    const poolRoot = resolve(store.worktreesRootDir());
    const projectPool = resolve(poolRoot, projectId);
    const targetPath = resolve(projectPool, taskId);
    if (!withinPath(poolRoot, targetPath) || dirname(targetPath) !== projectPool || basename(targetPath) !== taskId) {
      throw new Error(`Worktree path for ${projectId}/${taskId} escapes ${poolRoot}.`);
    }
    return {
      projectId,
      taskId,
      poolRoot,
      projectPool,
      path: targetPath,
      branch: `${WORKTREE_BRANCH_PREFIX}${taskId}`,
    };
  }

  function isManagedWorktreePath(project, task, candidatePath) {
    if (!candidatePath) return false;
    try {
      const plan = worktreePlan(project, task);
      return resolve(candidatePath) === plan.path && withinPath(plan.poolRoot, candidatePath);
    } catch {
      return false;
    }
  }

  async function cleanupFailedWorktree(repoRoot, plan, branchExistedBefore) {
    try {
      await runGit(repoRoot, ['worktree', 'remove', '--force', '--', plan.path], { allowFailure: true });
      await runGit(repoRoot, ['worktree', 'prune'], { allowFailure: true });
      if (!branchExistedBefore) {
        const ref = await runGit(repoRoot, ['show-ref', '--verify', '--quiet', `refs/heads/${plan.branch}`], { allowFailure: true });
        if (ref.ok) await runGit(repoRoot, ['branch', '-D', '--', plan.branch], { allowFailure: true });
      }
      if (await pathExists(plan.path)) {
        await rm(plan.path, { recursive: true, force: true });
      }
    } catch {
      // Preserve original error.
    }
  }

  function integrationBranchOf(project) {
    const custom = typeof project?.integrationBranch === 'string' ? project.integrationBranch.trim() : '';
    if (custom) return custom;
    const projectId = typeof project?.id === 'string' ? project.id : '';
    return defaultIntegrationBranch(projectId);
  }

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

  async function resolveBaseBranchName(mainRoot, project) {
    const configured = typeof project?.prBaseBranch === 'string' ? project.prBaseBranch.trim() : '';
    if (configured) return configured;
    const cur = await runGit(mainRoot, ['rev-parse', '--abbrev-ref', 'HEAD'], { allowFailure: true });
    if (cur.ok && cur.stdout && cur.stdout !== 'HEAD') return cur.stdout;
    return 'main';
  }

  async function resolveDependencyStartRef(repoRoot, project, task, fallbackHeadSha) {
    const deps = Array.isArray(task?.dependsOn) ? task.dependsOn : [];
    if (deps.length === 0) return { startRef: 'HEAD', baseCommit: fallbackHeadSha };

    const tasks = Array.isArray(project?.tasks) ? project.tasks : [];
    const byId = new Map(tasks.map((candidate) => [candidate.id, candidate]));
    /** @type {Array<{ id: string, branch: string, sha: string }>} */
    const upstreamBranches = [];
    for (const depId of deps) {
      const dep = byId.get(depId);
      const branch = typeof dep?.branch === 'string' ? dep.branch.trim() : '';
      if (!branch) continue;
      const rev = await runGit(repoRoot, ['rev-parse', '--verify', `refs/heads/${branch}^{commit}`], { allowFailure: true });
      if (rev.ok && rev.stdout) {
        upstreamBranches.push({ id: depId, branch, sha: rev.stdout });
      }
    }

    const integrationBranch = integrationBranchOf(project);
    const integrationRev = await runGit(repoRoot, ['rev-parse', '--verify', `refs/heads/${integrationBranch}^{commit}`], { allowFailure: true });
    if (integrationRev.ok && integrationRev.stdout) {
      let allUpstreamInIntegration = true;
      for (const up of upstreamBranches) {
        const anc = await runGit(repoRoot, ['merge-base', '--is-ancestor', up.sha, integrationRev.stdout], { allowFailure: true });
        if (!anc.ok) {
          allUpstreamInIntegration = false;
          break;
        }
      }
      if (allUpstreamInIntegration && (upstreamBranches.length > 0 || integrationRev.stdout !== fallbackHeadSha)) {
        return { startRef: integrationRev.stdout, baseCommit: integrationRev.stdout };
      }
    }

    if (upstreamBranches.length === 1) {
      return { startRef: upstreamBranches[0].sha, baseCommit: upstreamBranches[0].sha };
    }

    if (integrationRev.ok && integrationRev.stdout) {
      return { startRef: integrationRev.stdout, baseCommit: integrationRev.stdout };
    }

    return { startRef: 'HEAD', baseCommit: fallbackHeadSha };
  }

  async function createTaskWorktree(project, task) {
    const workspace = typeof project?.workspace === 'string' ? project.workspace.trim() : '';
    if (!workspace) {
      return {
        degraded: 'workspace_missing',
        note: 'Worktree isolation is on, but the project has no workspace; the worker ran in the coordinator directory.',
      };
    }
    if (!(await isDirectory(workspace))) {
      return {
        degraded: 'workspace_missing',
        note: `Worktree isolation is on, but workspace ${workspace} is not a directory; the worker ran in the shared workspace.`,
      };
    }
    const repoRoot = await gitRepositoryRoot(workspace);
    if (!repoRoot) {
      return {
        degraded: 'not_a_git_repository',
        note: `Worktree isolation is on, but ${workspace} is not inside a git repository; the worker ran in the shared workspace.`,
      };
    }
    const headRev = await runGit(repoRoot, ['rev-parse', '--verify', 'HEAD'], { allowFailure: true });
    if (!headRev.ok || !headRev.stdout) {
      return {
        degraded: 'no_commits',
        note: `Worktree isolation is on, but the git repository at ${repoRoot} has no commits yet; the worker ran in the shared workspace.`,
      };
    }
    const { startRef, baseCommit } = await resolveDependencyStartRef(repoRoot, project, task, headRev.stdout);
    const plan = worktreePlan(project, task);
    const refCheck = await runGit(repoRoot, ['check-ref-format', `refs/heads/${plan.branch}`], { allowFailure: true });
    if (!refCheck.ok) {
      throw new Error(`"${plan.branch}" is not a valid git branch name for task ${task.id}.`);
    }

    const existsOnDisk = await pathExists(plan.path);
    const branchExists = (
      await runGit(repoRoot, ['show-ref', '--verify', '--quiet', `refs/heads/${plan.branch}`], { allowFailure: true })
    ).ok;

    if (existsOnDisk) {
      const head = await runGit(plan.path, ['rev-parse', '--abbrev-ref', 'HEAD'], { allowFailure: true });
      if (!head.ok || head.stdout !== plan.branch) {
        throw new Error(
          `Worktree path ${plan.path} already exists and is not a checkout of ${plan.branch}. Clean it up before dispatching task ${task.id}.`,
        );
      }
      return {
        path: plan.path,
        branch: plan.branch,
        repoRoot,
        baseCommit: task.baseCommit || baseCommit,
        reused: true,
      };
    }

    await mkdir(plan.projectPool, { recursive: true });
    try {
      if (branchExists) {
        await runGit(repoRoot, [
          '-c', 'core.hooksPath=/dev/null', '-c', 'core.fsmonitor=false', '-c', 'submodule.recurse=false',
          'worktree', 'add', '--', plan.path, plan.branch,
        ]);
      } else {
        await runGit(repoRoot, [
          '-c', 'core.hooksPath=/dev/null', '-c', 'core.fsmonitor=false', '-c', 'submodule.recurse=false',
          'worktree', 'add', '-b', plan.branch, '--', plan.path, startRef,
        ]);
      }
      const head = await runGit(plan.path, ['rev-parse', '--abbrev-ref', 'HEAD'], { allowFailure: true });
      if (!head.ok || head.stdout !== plan.branch) {
        throw new Error(`the new checkout is not on ${plan.branch} (git reported ${head.stdout || head.stderr || 'no branch'})`);
      }
    } catch (error) {
      await cleanupFailedWorktree(repoRoot, plan, branchExists);
      throw new Error(`Could not create git worktree for task ${task.id}: ${messageOf(error)}`);
    }

    const includedFiles = await syncWorktreeIncludeFiles(repoRoot, plan.path);
    return { path: plan.path, branch: plan.branch, repoRoot, baseCommit, reused: false, includedFiles };
  }

  async function resolveWorktreeBaseRef(wtPath, baseCommit) {
    if (baseCommit) {
      const valid = await runGit(wtPath, ['rev-parse', '--verify', `${baseCommit}^{commit}`], { allowFailure: true });
      if (valid.ok) return valid.stdout;
    }
    const mainRoot = await gitMainRepositoryRoot(wtPath);
    if (mainRoot && (await isDirectory(mainRoot))) {
      const mainHead = await runGit(mainRoot, ['rev-parse', '--verify', 'HEAD'], { allowFailure: true });
      if (mainHead.ok && mainHead.stdout) {
        const mb = await runGit(wtPath, ['merge-base', mainHead.stdout, 'HEAD'], { allowFailure: true });
        if (mb.ok && mb.stdout) return mb.stdout;
      }
    }
    const head = await runGit(wtPath, ['rev-parse', '--verify', 'HEAD'], { allowFailure: true });
    return head.ok ? head.stdout : 'HEAD';
  }

  async function diffSharedWorkspace(workspace) {
    if (!workspace || !(await isDirectory(workspace))) return null;
    const repoRoot = await gitRepositoryRoot(workspace).catch(() => null);
    if (!repoRoot) return null;
    const head = await runGit(repoRoot, ['rev-parse', '--verify', 'HEAD'], { allowFailure: true });
    if (!head.ok || !head.stdout) return null;
    const curBranchRes = await runGit(repoRoot, ['rev-parse', '--abbrev-ref', 'HEAD'], { allowFailure: true });
    const [realRepoRoot, realWorkspace] = await Promise.all([
      realpath(repoRoot).catch(() => resolve(repoRoot)),
      realpath(workspace).catch(() => resolve(workspace)),
    ]);
    const rel = relative(realRepoRoot, realWorkspace).split(sep).join('/');
    const pathspec = rel && rel !== '.' && !rel.startsWith('..') ? rel : '';
    const { files, diff, truncated } = await computeGitDiff(repoRoot, head.stdout, pathspec);
    return {
      available: true,
      branch: curBranchRes.ok ? curBranchRes.stdout : '',
      worktreePath: '',
      baseRef: head.stdout,
      files,
      diff,
      truncated,
      mergeability: {
        status: 'unavailable',
        canMergeCleanly: false,
        changedFiles: files.length,
        conflictFiles: [],
        reason: '',
      },
      note: 'Task has no isolated worktree; showing uncommitted changes in the shared workspace.',
    };
  }

  async function getTaskDiff(project, task) {
    const wtPath = typeof task?.worktreePath === 'string' ? task.worktreePath.trim() : '';
    const branch = typeof task?.branch === 'string' ? task.branch.trim() : '';

    if (wtPath && (await isDirectory(wtPath))) {
      const wtRepo = await gitRepositoryRoot(wtPath).catch(() => null);
      if (wtRepo) {
        const baseRef = await resolveWorktreeBaseRef(wtPath, task.baseCommit);
        const [{ files, diff, truncated }, mainRoot] = await Promise.all([
          computeGitDiff(wtPath, baseRef),
          gitMainRepositoryRoot(wtPath),
        ]);
        const mergeability = await checkWorktreeMergeability(mainRoot, wtPath, branch, files.length);
        return {
          available: true,
          branch,
          worktreePath: wtPath,
          baseRef,
          files,
          diff,
          truncated,
          mergeability,
          note: '',
        };
      }
    }

    const shared = await diffSharedWorkspace(typeof project?.workspace === 'string' ? project.workspace.trim() : '');
    if (shared) return shared;

    return {
      available: false,
      branch,
      worktreePath: wtPath,
      baseRef: '',
      files: [],
      diff: '',
      truncated: false,
      mergeability: {
        status: 'unavailable',
        canMergeCleanly: false,
        changedFiles: 0,
        conflictFiles: [],
        reason: '',
      },
      note: 'No git repository or worktree is available for this task.',
    };
  }

  async function assertCleanForMerge(mainRoot, wtPath, taskId, branch) {
    if (wtPath && (await isDirectory(wtPath))) {
      const wtStatus = await runGit(wtPath, ['status', '--porcelain'], { allowFailure: true });
      if (wtStatus.ok && wtStatus.stdout.length > 0) {
        throw httpError(
          409,
          `Worktree for task ${taskId} has uncommitted changes. Commit or discard them before merging ${branch}.`,
          { dirtyWorktree: true },
        );
      }
    }
    const mainStatus = await runGit(mainRoot, ['status', '--porcelain'], { allowFailure: true });
    if (mainStatus.ok && mainStatus.stdout.length > 0) {
      throw httpError(
        409,
        'Main workspace has uncommitted changes. Commit or stash them before merging this task branch.',
        { dirtyWorkspace: true },
      );
    }
  }

  async function mergeTaskWorktree(project, task) {
    const branch = typeof task?.branch === 'string' ? task.branch.trim() : '';
    const wtPath = typeof task?.worktreePath === 'string' ? task.worktreePath.trim() : '';
    if (!branch) throw httpError(400, 'This task has no isolated worktree branch to merge.');
    const workspace = typeof project?.workspace === 'string' ? project.workspace.trim() : '';
    if (!workspace || !(await isDirectory(workspace))) {
      throw httpError(400, 'Project workspace is missing; cannot merge worktree branch.');
    }
    const mainRoot = await gitMainRepositoryRoot(workspace);
    if (!mainRoot) throw httpError(400, 'Project workspace is not a git repository.');
    const branchRef = await runGit(mainRoot, ['show-ref', '--verify', '--quiet', `refs/heads/${branch}`], { allowFailure: true });
    if (!branchRef.ok) throw httpError(404, `Branch "${branch}" no longer exists in the repository.`);

    await assertCleanForMerge(mainRoot, wtPath, task.id, branch);

    const targetBranchRes = await runGit(mainRoot, ['rev-parse', '--abbrev-ref', 'HEAD'], { allowFailure: true });
    const targetBranch = targetBranchRes.ok ? targetBranchRes.stdout : 'HEAD';
    const already = await runGit(mainRoot, ['merge-base', '--is-ancestor', branch, 'HEAD'], { allowFailure: true });
    if (already.ok) {
      const head = await runGit(mainRoot, ['rev-parse', 'HEAD']);
      return { merged: true, alreadyMerged: true, branch, targetBranch, commit: head.stdout };
    }

    const mergeRes = await runGit(
      mainRoot,
      ['-c', 'core.hooksPath=/dev/null', 'merge', '--no-edit', '--', branch],
      { allowFailure: true },
    );
    if (!mergeRes.ok) {
      await runGit(mainRoot, ['merge', '--abort'], { allowFailure: true });
      throw httpError(
        409,
        `Merging "${branch}" into "${targetBranch}" hit conflicts and was aborted cleanly: ${mergeRes.stderr || mergeRes.stdout}`,
        { conflict: true },
      );
    }

    const newHead = await runGit(mainRoot, ['rev-parse', 'HEAD']);
    return { merged: true, alreadyMerged: false, branch, targetBranch, commit: newHead.stdout };
  }

  async function removeWorktreeCheckout(repoRoot, project, task, wtPath) {
    if (!wtPath || !(await pathExists(wtPath))) return false;
    const result = await runGit(repoRoot, ['worktree', 'remove', '--force', '--', wtPath], { allowFailure: true });
    if (!result.ok) {
      if (!isManagedWorktreePath(project, task, wtPath)) {
        throw new Error(`Could not remove worktree ${wtPath}: ${result.stderr || result.stdout || `exit ${result.code}`}`);
      }
      await rm(wtPath, { recursive: true, force: true });
    }
    return true;
  }

  async function deleteBranchIfPresent(repoRoot, branch) {
    if (!branch) return false;
    const exists = await runGit(repoRoot, ['show-ref', '--verify', '--quiet', `refs/heads/${branch}`], { allowFailure: true });
    if (!exists.ok) return false;
    const deleted = await runGit(repoRoot, ['branch', '-D', '--', branch], { allowFailure: true });
    if (!deleted.ok) {
      throw new Error(`Could not delete branch ${branch}: ${deleted.stderr || deleted.stdout || `exit ${deleted.code}`}`);
    }
    return true;
  }

  async function cleanupTaskWorktree(project, task) {
    const wtPath = typeof task?.worktreePath === 'string' ? task.worktreePath.trim() : '';
    const branch = typeof task?.branch === 'string' ? task.branch.trim() : '';
    if (!wtPath && !branch) return null;

    const start = wtPath && (await isDirectory(wtPath)) ? wtPath : project?.workspace;
    const repoRoot = start && (await isDirectory(start)) ? await gitMainRepositoryRoot(start) : null;
    if (!repoRoot) {
      if (wtPath && (await pathExists(wtPath))) {
        if (isManagedWorktreePath(project, task, wtPath)) {
          await rm(wtPath, { recursive: true, force: true });
          return { removed: true, branchDeleted: false, note: 'removed orphaned managed worktree directory' };
        }
        throw new Error(`Could not find the git repository for worktree ${wtPath}; remove it manually.`);
      }
      return { removed: false, branchDeleted: false, note: 'worktree and repository are already gone' };
    }

    const removed = await removeWorktreeCheckout(repoRoot, project, task, wtPath);
    await runGit(repoRoot, ['worktree', 'prune'], { allowFailure: true });
    const branchDeleted = await deleteBranchIfPresent(repoRoot, branch);
    return { removed, branchDeleted };
  }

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
        throw httpError(
          409,
          `Integration worktree ${plan.path} is not checked out on ${plan.branch}.`,
        );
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
      if (branchExists) {
        await runGit(mainRoot, [
          '-c', 'core.hooksPath=/dev/null', '-c', 'core.fsmonitor=false', '-c', 'submodule.recurse=false',
          'worktree', 'add', '--', plan.path, plan.branch,
        ]);
      } else {
        await runGit(mainRoot, [
          '-c', 'core.hooksPath=/dev/null', '-c', 'core.fsmonitor=false', '-c', 'submodule.recurse=false',
          'worktree', 'add', '-b', plan.branch, '--', plan.path, startRef,
        ]);
      }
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

  async function getIntegrationStatus(project, { lastVerification = null, lastPr = null } = {}) {
    const integrationBranch = integrationBranchOf(project);
    const verifyCommand = typeof project?.verifyCommand === 'string' ? project.verifyCommand.trim() : '';
    const workspace = typeof project?.workspace === 'string' ? project.workspace.trim() : '';
    const emptyBase = {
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
    };
    if (!workspace || !(await isDirectory(workspace))) {
      return { ...emptyBase, reason: 'Project workspace is missing.' };
    }
    const mainRoot = await gitMainRepositoryRoot(workspace);
    if (!mainRoot) {
      return { ...emptyBase, reason: 'Project workspace is not a git repository.' };
    }
    const headRev = await runGit(mainRoot, ['rev-parse', '--verify', 'HEAD'], { allowFailure: true });
    if (!headRev.ok || !headRev.stdout) {
      return { ...emptyBase, reason: 'Git repository has no commits yet.' };
    }

    const baseBranch = await resolveBaseBranchName(mainRoot, project);
    const intRev = await runGit(mainRoot, ['rev-parse', '--verify', `refs/heads/${integrationBranch}^{commit}`], { allowFailure: true });
    const integrationExists = intRev.ok && Boolean(intRev.stdout);
    const integrationCommit = integrationExists ? intRev.stdout : '';

    let targetRef = integrationExists ? integrationBranch : 'HEAD';
    if (!integrationExists && baseBranch) {
      const baseCheck = await runGit(mainRoot, ['rev-parse', '--verify', `${baseBranch}^{commit}`], { allowFailure: true });
      if (baseCheck.ok && baseCheck.stdout) targetRef = baseBranch;
    }

    const tasks = Array.isArray(project?.tasks) ? project.tasks : [];
    const byId = new Map(tasks.map((t) => [t.id, t]));
    /** @type {any[]} */
    const branchEntries = [];

    for (const task of tasks) {
      const branch = typeof task?.branch === 'string' ? task.branch.trim() : '';
      const wtPath = typeof task?.worktreePath === 'string' ? task.worktreePath.trim() : '';
      const unresolvedDeps = (task.dependsOn || [])
        .map((id) => byId.get(id))
        .filter((dep) => dep && dep.status !== 'resolved')
        .map((dep) => ({ taskId: dep.id, title: dep.title, status: dep.status }));

      if (!branch && unresolvedDeps.length === 0) continue;

      let branchExists = false;
      if (branch) {
        branchExists = (
          await runGit(mainRoot, ['show-ref', '--verify', '--quiet', `refs/heads/${branch}`], { allowFailure: true })
        ).ok;
      }

      if (!branchExists && unresolvedDeps.length === 0) continue;

      let staged = false;
      let dirtyWorktree = false;
      let stats = { additions: 0, deletions: 0, changedFiles: 0 };
      let vsIntegration = { status: 'unavailable', conflictFiles: [] };

      if (branchExists) {
        if (wtPath && (await isDirectory(wtPath))) {
          const wtStatus = await runGit(wtPath, ['status', '--porcelain'], { allowFailure: true });
          dirtyWorktree = wtStatus.ok && wtStatus.stdout.length > 0;
        }
        if (integrationExists) {
          const anc = await runGit(mainRoot, ['merge-base', '--is-ancestor', branch, integrationBranch], { allowFailure: true });
          staged = anc.ok;
        }
        const statBase = task.baseCommit || (integrationExists ? baseBranch : targetRef);
        const statBaseValid = await runGit(mainRoot, ['rev-parse', '--verify', `${statBase}^{commit}`], { allowFailure: true });
        stats = await computeBranchDiffStats(mainRoot, statBaseValid.ok ? statBaseValid.stdout : 'HEAD', branch);

        if (staged) {
          vsIntegration = { status: 'already_merged', conflictFiles: [] };
        } else {
          vsIntegration = await probeMergeTree(mainRoot, targetRef, branch);
        }
      }

      branchEntries.push({
        taskId: task.id,
        title: task.title,
        taskStatus: task.status,
        branch: branch || `${WORKTREE_BRANCH_PREFIX}${task.id}`,
        branchExists,
        worktreePath: wtPath,
        dependsOn: Array.isArray(task.dependsOn) ? task.dependsOn : [],
        staged,
        dirtyWorktree,
        additions: stats.additions,
        deletions: stats.deletions,
        changedFiles: stats.changedFiles,
        vsIntegration,
        siblingConflicts: [],
        blockedBy: unresolvedDeps,
        state: 'ready',
      });
    }

    // Cap pairwise checks to active unmerged review branches (up to MAX_CONCURRENCY = 8).
    const activeUnmerged = branchEntries
      .filter((entry) => entry.branchExists && !entry.staged && entry.taskStatus === 'review')
      .slice(0, MAX_PAIRWISE_BRANCHES);

    /** @type {any[]} */
    const matrix = [];
    for (let i = 0; i < activeUnmerged.length; i += 1) {
      for (let j = i + 1; j < activeUnmerged.length; j += 1) {
        const left = activeUnmerged[i];
        const right = activeUnmerged[j];
        const probe = await probeMergeTree(mainRoot, left.branch, right.branch);
        const clean = probe.status === 'clean';
        const conflictFiles = probe.conflictFiles;
        matrix.push({
          leftTaskId: left.taskId,
          rightTaskId: right.taskId,
          leftBranch: left.branch,
          rightBranch: right.branch,
          status: probe.status,
          clean,
          conflictFiles,
        });
        if (probe.status === 'conflicts') {
          left.siblingConflicts.push({
            taskId: right.taskId,
            title: right.title,
            branch: right.branch,
            conflictFiles,
          });
          right.siblingConflicts.push({
            taskId: left.taskId,
            title: left.title,
            branch: left.branch,
            conflictFiles,
          });
        }
      }
    }

    for (const entry of branchEntries) {
      if (entry.staged) {
        entry.state = 'staged';
      } else if (entry.taskStatus === 'running') {
        entry.state = 'running';
      } else if (!entry.branchExists && entry.blockedBy.length > 0) {
        entry.state = 'blocked';
      } else if (entry.dirtyWorktree) {
        entry.state = 'dirty';
      } else if (entry.vsIntegration.status === 'conflicts' || entry.siblingConflicts.length > 0) {
        entry.state = 'conflict';
      } else if (entry.blockedBy.length > 0) {
        entry.state = 'blocked';
      } else if (entry.branchExists) {
        entry.state = 'ready';
      } else {
        entry.state = 'unavailable';
      }
    }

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
      : tasks.filter((t) => t.status === 'review' && t.branch).map((t) => t.id);

    if (requestedIds.length === 0) {
      throw httpError(400, 'No task branches selected to stage.');
    }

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

    const integration = await ensureIntegrationWorktree(mainRoot, project);
    const staged = [];

    for (const { task, branch } of targets) {
      const already = await runGit(integration.path, ['merge-base', '--is-ancestor', branch, 'HEAD'], { allowFailure: true });
      if (already.ok) {
        const cur = await runGit(integration.path, ['rev-parse', 'HEAD']);
        staged.push({ taskId: task.id, branch, alreadyStaged: true, commit: cur.stdout });
        continue;
      }

      const mergeRes = await runGit(
        integration.path,
        ['-c', 'core.hooksPath=/dev/null', 'merge', '--no-edit', '--', branch],
        { allowFailure: true },
      );
      if (!mergeRes.ok) {
        const unmerged = await runGit(integration.path, ['diff', '--name-only', '--diff-filter=U'], { allowFailure: true });
        const conflictFiles = unmerged.ok
          ? unmerged.stdout.split(/\r?\n/).map((line) => line.trim()).filter(Boolean).slice(0, MAX_CONFLICT_FILES)
          : [];
        await runGit(integration.path, ['merge', '--abort'], { allowFailure: true });
        throw httpError(
          409,
          `Staging "${branch}" into "${integration.branch}" hit conflicts and was aborted cleanly: ${mergeRes.stderr || mergeRes.stdout}`,
          { conflict: true, taskId: task.id, branch, conflictFiles },
        );
      }

      const newHead = await runGit(integration.path, ['rev-parse', 'HEAD']);
      staged.push({ taskId: task.id, branch, alreadyStaged: false, commit: newHead.stdout });
    }

    const finalHead = await runGit(integration.path, ['rev-parse', 'HEAD']);
    return {
      integrationBranch: integration.branch,
      integrationWorktreePath: integration.path,
      integrationCommit: finalHead.stdout,
      staged,
    };
  }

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
    const runResult = await runBoundedShellCommand(integration.path, effectiveCommand, boundedTimeout);

    return {
      ...runResult,
      command: effectiveCommand,
      integrationBranch: integration.branch,
      integrationCommit: integration.commit,
      at: Date.now(),
    };
  }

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

  async function removeProjectWorktrees(project) {
    const removed = [];
    const failed = [];
    for (const task of project.tasks || []) {
      if (!task.worktreePath && !task.branch) continue;
      try {
        const result = await cleanupTaskWorktree(project, task);
        removed.push({ taskId: task.id, ...(result || {}) });
        delete task.worktreePath;
        delete task.branch;
        delete task.baseCommit;
        delete task.worktreeDegraded;
        delete task.worktreeNote;
      } catch (error) {
        failed.push({ taskId: task.id, error: messageOf(error) });
        task.worktreeNote = `Worktree cleanup failed while archiving: ${messageOf(error)}`;
      }
    }
    try {
      const intResult = await removeIntegrationWorktree(project);
      if (intResult && (intResult.removed || intResult.branchDeleted)) {
        removed.push({ taskId: INTEGRATION_WORKTREE_DIR, ...intResult });
      }
    } catch (error) {
      failed.push({ taskId: INTEGRATION_WORKTREE_DIR, error: messageOf(error) });
    }
    return { removed, failed };
  }

  return {
    worktreePlan,
    integrationBranchOf,
    integrationWorktreePlan,
    createTaskWorktree,
    getTaskDiff,
    mergeTaskWorktree,
    cleanupTaskWorktree,
    removeProjectWorktrees,
    getIntegrationStatus,
    stageTaskBranches,
    verifyIntegrationWorktree,
    isTaskBranchUnmerged,
  };
}
