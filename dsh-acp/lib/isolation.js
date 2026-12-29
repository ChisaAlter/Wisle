/** Explicit task checkout creation. Never moves the parent's cwd or removes work. */
import { execFile } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { checkForbiddenDelegateRoot } from './delegate-cwd.js';

const WORKTREE_DIR = '.agent-worktrees';
const EXCLUDED_WORKTREE_PREFIXES = ['.agent-worktrees', '.agents/worktrees'];
const TASK_ID_RE = /^[A-Za-z0-9_-]{1,128}$/;
const GIT_MAX_BUFFER_BYTES = 4 * 1024 * 1024;

export const ACP_SEED_REF_PREFIX = 'refs/wisle/acp-seed/';
export const DEFAULT_MAX_DIRTY_FILES = 500;
export const DEFAULT_MAX_DIRTY_BYTES = 20 * 1024 * 1024;
export const WORKTREE_BASE_MODES = Object.freeze(['head', 'working-tree']);

const identity = (value) => (process.platform === 'win32' ? value.toLowerCase() : value);

function isStrictlyInside(root, target) {
  const rel = path.relative(identity(root), identity(target));
  return Boolean(rel) && rel !== '..' && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel);
}

function isAbortSignal(value) {
  return Boolean(value && typeof value === 'object' && typeof value.aborted === 'boolean' && typeof value.addEventListener === 'function');
}

function validateDirtyLimit(name, value, fallback) {
  if (value === undefined) return fallback;
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0) {
    throw Object.assign(new Error(`Invalid ${name}: ${String(value)}; expected a non-negative safe integer.`), {
      code: 'WORKTREE_CREATE_FAILED',
    });
  }
  return value;
}

export function normalizeWorktreeBase(value) {
  if (value === undefined || value === null || value === '') return 'head';
  if (value === 'head' || value === 'working-tree') return value;
  throw Object.assign(new Error(`Invalid worktree_base ${JSON.stringify(value)}; expected "head" or "working-tree".`), {
    code: 'INVALID_WORKTREE_BASE',
  });
}

function normalizeCheckoutOptions(optionsOrSignal) {
  if (optionsOrSignal === undefined || optionsOrSignal === null) {
    return {
      signal: undefined,
      worktreeBase: 'head',
      maxDirtyFiles: DEFAULT_MAX_DIRTY_FILES,
      maxDirtyBytes: DEFAULT_MAX_DIRTY_BYTES,
      cleanupSeedRef: true,
    };
  }
  if (isAbortSignal(optionsOrSignal)) {
    return {
      signal: optionsOrSignal,
      worktreeBase: 'head',
      maxDirtyFiles: DEFAULT_MAX_DIRTY_FILES,
      maxDirtyBytes: DEFAULT_MAX_DIRTY_BYTES,
      cleanupSeedRef: true,
    };
  }
  if (typeof optionsOrSignal !== 'object') {
    throw new Error('createTaskCheckout options must be an AbortSignal or options object.');
  }
  const rawBase = optionsOrSignal.worktree_base ?? optionsOrSignal.worktreeBase ?? optionsOrSignal.baseMode;
  return {
    signal: optionsOrSignal.signal,
    worktreeBase: normalizeWorktreeBase(rawBase),
    maxDirtyFiles: validateDirtyLimit('maxDirtyFiles', optionsOrSignal.maxDirtyFiles, DEFAULT_MAX_DIRTY_FILES),
    maxDirtyBytes: validateDirtyLimit('maxDirtyBytes', optionsOrSignal.maxDirtyBytes, DEFAULT_MAX_DIRTY_BYTES),
    cleanupSeedRef: optionsOrSignal.cleanupSeedRef !== false,
  };
}

/** Execute a Git command with hooks, fsmonitor, submodule recursion, and optional locks disabled. */
function runGitRaw(directory, args, { signal, env, stdin } = {}) {
  signal?.throwIfAborted?.();
  return new Promise((resolvePromise, rejectPromise) => {
    const child = execFile(
      'git',
      ['-c', 'core.hooksPath=/dev/null', '-c', 'core.fsmonitor=false', '-c', 'submodule.recurse=false', ...args],
      {
        cwd: directory,
        signal,
        windowsHide: true,
        encoding: 'utf8',
        maxBuffer: GIT_MAX_BUFFER_BYTES,
        env: {
          ...process.env,
          ...(env || {}),
          GIT_OPTIONAL_LOCKS: '0',
          GIT_TERMINAL_PROMPT: '0',
        },
      },
      (error, stdout, stderr) => {
        if (error) {
          rejectPromise(error);
          return;
        }
        resolvePromise({ stdout, stderr });
      },
    );
    if (stdin !== undefined) {
      child.stdin?.on('error', () => {});
      child.stdin?.end(stdin);
    }
  });
}

async function runGit(directory, args, options = {}) {
  return (await runGitRaw(directory, args, options)).stdout.trim();
}

/** Ensure `<repo>/.agent-worktrees` is not a symbolic link or directory junction. */
function verifyWorktreesRoot(worktreesRoot, { mustExist = false } = {}) {
  let stat;
  try {
    stat = fs.lstatSync(worktreesRoot);
  } catch (error) {
    if (error?.code === 'ENOENT' && !mustExist) return null;
    return false;
  }
  if (stat.isSymbolicLink() || !stat.isDirectory()) return false;
  try {
    const real = fs.realpathSync.native(worktreesRoot);
    return identity(real) === identity(worktreesRoot) ? real : false;
  } catch {
    return false;
  }
}

/** Keep retained task checkouts out of the parent's status and `git add -A`. */
function excludeWorktreeDir(commonDir) {
  const file = path.join(commonDir, 'info', 'exclude');
  const entries = EXCLUDED_WORKTREE_PREFIXES.map((prefix) => `/${prefix}/`);
  const current = fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : '';
  const existing = new Set(current.split(/\r?\n/).map((line) => line.trim()));
  const missing = entries.filter((entry) => !existing.has(entry));
  if (missing.length === 0) return;
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const prefix = current && !current.endsWith('\n') ? '\n' : '';
  fs.appendFileSync(file, `${prefix}${missing.join('\n')}\n`);
}

function isExcludedWorktreePath(relPath) {
  const normalized = relPath.replaceAll('\\', '/').replace(/\/+$/, '');
  return EXCLUDED_WORKTREE_PREFIXES.some((prefix) => normalized === prefix || normalized.startsWith(`${prefix}/`));
}

/** Neutralize repository-configured `filter.*` drivers so seeding and checkout never run repo code. */
async function buildFilterDisabledEnv(root, signal) {
  const configured = await runGitRaw(root, ['config', '--null', '--name-only', '--get-regexp', '^filter\\.'], { signal })
    .then((value) => value.stdout, (error) => {
      if (error?.code === 1) return '';
      throw error;
    });
  const filters = new Set(configured.split('\0').map((key) => key.slice(0, key.lastIndexOf('.'))).filter(Boolean));
  const inherited = Number.parseInt(process.env.GIT_CONFIG_COUNT || '0', 10);
  let index = Number.isInteger(inherited) && inherited > 0 ? inherited : 0;
  const env = { ...process.env, GIT_CONFIG_COUNT: String(index + filters.size * 4) };
  for (const filter of filters) {
    for (const attribute of ['clean', 'smudge', 'process', 'required']) {
      env[`GIT_CONFIG_KEY_${index}`] = `${filter}.${attribute}`;
      env[`GIT_CONFIG_VALUE_${index}`] = attribute === 'required' ? 'false' : '';
      index += 1;
    }
  }
  return env;
}

function parsePorcelainStatusZ(porcelainZ) {
  const activePaths = new Set();
  const renamedSources = new Set();
  if (!porcelainZ) return { activePaths, renamedSources };
  const tokens = porcelainZ.split('\0');
  for (let i = 0; i < tokens.length; i += 1) {
    const token = tokens[i];
    if (!token || token.length < 4) continue;
    const x = token[0];
    const y = token[1];
    const rawPath = token.slice(3);
    let origPath;
    if (x === 'R' || x === 'C' || y === 'R' || y === 'C') {
      i += 1;
      origPath = tokens[i];
    }
    const cleanPath = rawPath.replaceAll('\\', '/').replace(/\/+$/, '');
    if (cleanPath && !isExcludedWorktreePath(cleanPath)) activePaths.add(cleanPath);
    if ((x === 'R' || y === 'R') && origPath) {
      const cleanOrig = origPath.replaceAll('\\', '/').replace(/\/+$/, '');
      if (cleanOrig && !isExcludedWorktreePath(cleanOrig)) renamedSources.add(cleanOrig);
    }
  }
  return { activePaths, renamedSources };
}

function assertDirtyLimits(dirtyFiles, dirtyBytes, maxDirtyFiles, maxDirtyBytes) {
  if (dirtyFiles > maxDirtyFiles || dirtyBytes > maxDirtyBytes) {
    throw Object.assign(
      new Error(
        `working-tree snapshot exceeds safety limits (${dirtyFiles} files / ${dirtyBytes} bytes; max ${maxDirtyFiles} files / ${maxDirtyBytes} bytes). Commit or clean changes, or use worktree_base: "head".`,
      ),
      { code: 'WORKTREE_DIRTY_TOO_LARGE', dirtyFiles, dirtyBytes, maxDirtyFiles, maxDirtyBytes },
    );
  }
}

function collectWorkingTreeChanges(root, porcelainZ, maxDirtyFiles, maxDirtyBytes) {
  const { activePaths, renamedSources } = parsePorcelainStatusZ(porcelainZ);
  const forceRemovePaths = [];
  const addPaths = [];
  let dirtyFiles = 0;
  let dirtyBytes = 0;

  for (const origPath of renamedSources) {
    if (!activePaths.has(origPath)) forceRemovePaths.push(origPath);
  }

  for (const filePath of activePaths) {
    const abs = path.join(root, filePath);
    let st;
    try {
      st = fs.lstatSync(abs);
    } catch (error) {
      if (error?.code === 'ENOENT') {
        forceRemovePaths.push(filePath);
        dirtyFiles += 1;
        assertDirtyLimits(dirtyFiles, dirtyBytes, maxDirtyFiles, maxDirtyBytes);
        continue;
      }
      throw Object.assign(new Error(`Failed to inspect working-tree path "${filePath}": ${error.message}`), {
        code: 'WORKTREE_CREATE_FAILED',
      });
    }
    if (st.isDirectory()) {
      if (fs.existsSync(path.join(abs, '.git'))) {
        throw Object.assign(
          new Error(`Cannot snapshot working-tree containing dirty submodule or nested git repository "${filePath}". Commit or clean it, or use worktree_base: "head".`),
          { code: 'WORKTREE_CREATE_FAILED' },
        );
      }
      forceRemovePaths.push(filePath);
      continue;
    }
    addPaths.push(filePath);
    dirtyFiles += 1;
    dirtyBytes += st.size;
    assertDirtyLimits(dirtyFiles, dirtyBytes, maxDirtyFiles, maxDirtyBytes);
  }

  return { forceRemovePaths, addPaths, dirtyFiles, dirtyBytes };
}

async function deleteSeedRef(commonDir, seedRef, seedCommit) {
  if (!commonDir || !seedRef || !seedRef.startsWith(ACP_SEED_REF_PREFIX)) return;
  const args = seedCommit
    ? ['--git-dir', commonDir, 'update-ref', '-d', seedRef, seedCommit]
    : ['--git-dir', commonDir, 'update-ref', '-d', seedRef];
  await runGitRaw(path.dirname(commonDir), args).catch(() => {
    /* Best-effort deletion of temporary synthetic seed ref. */
  });
}

async function buildWorkingTreeSeed({ root, commonDir, headCommit, taskId, maxDirtyFiles, maxDirtyBytes, filterEnv, signal }) {
  const { stdout: statusOut } = await runGitRaw(
    root,
    ['status', '--porcelain=v1', '-z', '--untracked-files=all', '--ignore-submodules=none'],
    { signal, env: filterEnv },
  );
  const { forceRemovePaths, addPaths, dirtyFiles, dirtyBytes } = collectWorkingTreeChanges(
    root,
    statusOut,
    maxDirtyFiles,
    maxDirtyBytes,
  );
  if (forceRemovePaths.length === 0 && addPaths.length === 0) {
    return { seedCommit: undefined, seedRef: undefined, includedDirtyFiles: 0, includedDirtyBytes: 0 };
  }

  const headTree = await runGit(root, ['rev-parse', '--verify', `${headCommit}^{tree}`], { signal });
  const tempIndexDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wisle-acp-seed-'));
  const tempIndexFile = path.join(tempIndexDir, 'index');
  try {
    const seedEnv = {
      ...filterEnv,
      GIT_INDEX_FILE: tempIndexFile,
      GIT_AUTHOR_NAME: 'Wisle ACP Seed',
      GIT_AUTHOR_EMAIL: 'acp-seed@wisle.local',
      GIT_COMMITTER_NAME: 'Wisle ACP Seed',
      GIT_COMMITTER_EMAIL: 'acp-seed@wisle.local',
    };
    await runGit(root, ['read-tree', headCommit], { signal, env: seedEnv });
    if (forceRemovePaths.length > 0) {
      await runGitRaw(root, ['update-index', '--force-remove', '-z', '--stdin'], {
        signal, env: seedEnv, stdin: `${forceRemovePaths.join('\0')}\0`,
      });
    }
    if (addPaths.length > 0) {
      await runGitRaw(root, ['update-index', '--add', '--replace', '-z', '--stdin'], {
        signal, env: seedEnv, stdin: `${addPaths.join('\0')}\0`,
      });
    }
    const seedTree = await runGit(root, ['write-tree'], { signal, env: seedEnv });
    if (seedTree === headTree) {
      return { seedCommit: undefined, seedRef: undefined, includedDirtyFiles: 0, includedDirtyBytes: 0 };
    }
    const seedCommit = await runGit(
      root,
      ['-c', 'commit.gpgsign=false', 'commit-tree', seedTree, '-p', headCommit, '-m', `wisle acp working-tree seed (${taskId})`],
      { signal, env: seedEnv },
    );
    const seedRef = `${ACP_SEED_REF_PREFIX}${taskId}`;
    await runGit(path.dirname(commonDir), ['--git-dir', commonDir, 'update-ref', seedRef, seedCommit], { signal });
    return { seedCommit, seedRef, includedDirtyFiles: dirtyFiles, includedDirtyBytes: dirtyBytes };
  } finally {
    await fs.promises.rm(tempIndexDir, { recursive: true, force: true });
  }
}

function prepareCheckoutDirectory(root, taskId) {
  const worktreesRoot = path.join(root, WORKTREE_DIR);
  if (verifyWorktreesRoot(worktreesRoot, { mustExist: false }) === false) {
    throw new Error(`Refusing to use symlinked or non-directory worktrees root: ${worktreesRoot}`);
  }
  fs.mkdirSync(worktreesRoot, { recursive: true });
  const realWorktreesRoot = verifyWorktreesRoot(worktreesRoot, { mustExist: true });
  if (!realWorktreesRoot) {
    throw new Error(`Worktrees root failed containment verification: ${worktreesRoot}`);
  }
  const directory = path.join(realWorktreesRoot, taskId);
  if (!isStrictlyInside(realWorktreesRoot, directory)) {
    throw new Error(`Refusing to create worktree outside ${realWorktreesRoot}.`);
  }
  try {
    if (fs.lstatSync(directory).isSymbolicLink()) {
      throw new Error(`Refusing to overwrite symlinked worktree target: ${directory}`);
    }
  } catch (error) {
    if (error?.code !== 'ENOENT') throw error;
  }
  return directory;
}

async function materializeWorktreeWithRollback({ root, commonDir, directory, targetCommit, seed, filterEnv, signal }) {
  let worktreeAdded = false;
  try {
    await runGit(root, ['worktree', 'add', '--detach', '--no-checkout', '--', directory, targetCommit], { signal, env: filterEnv });
    worktreeAdded = true;
    await runGit(directory, ['reset', '--hard', '--no-recurse-submodules', targetCommit], { signal, env: filterEnv });
    signal?.throwIfAborted?.();
  } catch (error) {
    await deleteSeedRef(commonDir, seed?.seedRef, seed?.seedCommit);
    if (worktreeAdded) {
      await removeTaskCheckout(root, directory).catch(() => {
        /* Best-effort rollback of partially created task checkout. */
      });
    }
    throw new Error(`Could not prepare task checkout at ${directory}; rollback attempted. ${error.message}`);
  }
}

function formatTaskCheckoutResult({ directory, root, targetCommit, headCommit, worktreeBase, seed, seedRefCleaned }) {
  const result = { cwd: directory, repositoryRoot: root, baseCommit: targetCommit, headCommit, worktreeBase };
  if (seed?.seedCommit) result.seedCommit = seed.seedCommit;
  if (seed?.seedRef && !seedRefCleaned) result.seedRef = seed.seedRef;
  if (worktreeBase === 'working-tree') {
    result.includedDirtyFiles = seed?.includedDirtyFiles ?? 0;
    result.includedDirtyBytes = seed?.includedDirtyBytes ?? 0;
    result.seedRefCleaned = seedRefCleaned;
  }
  return result;
}

export async function createTaskCheckout(cwd, taskId, optionsOrSignal) {
  if (typeof taskId !== 'string' || !TASK_ID_RE.test(taskId)) {
    throw new Error('Invalid taskId for isolated worktree checkout.');
  }
  const { signal, worktreeBase, maxDirtyFiles, maxDirtyBytes, cleanupSeedRef } = normalizeCheckoutOptions(optionsOrSignal);
  const rawRoot = await runGit(cwd, ['rev-parse', '--show-toplevel'], { signal });
  const root = fs.realpathSync.native(path.resolve(rawRoot));
  const forbidden = checkForbiddenDelegateRoot(root);
  if (forbidden) {
    throw new Error(`Refusing to create worktree in restricted repository root: ${forbidden}`);
  }
  const headCommit = await runGit(root, ['rev-parse', '--verify', 'HEAD^{commit}'], { signal });
  const directory = prepareCheckoutDirectory(root, taskId);
  const commonDir = fs.realpathSync.native(path.resolve(root, await runGit(root, ['rev-parse', '--git-common-dir'], { signal })));
  excludeWorktreeDir(commonDir);

  const filterEnv = await buildFilterDisabledEnv(root, signal);
  const seed = worktreeBase === 'working-tree'
    ? await buildWorkingTreeSeed({ root, commonDir, headCommit, taskId, maxDirtyFiles, maxDirtyBytes, filterEnv, signal })
    : null;
  const targetCommit = seed?.seedCommit || headCommit;

  await materializeWorktreeWithRollback({ root, commonDir, directory, targetCommit, seed, filterEnv, signal });

  let seedRefCleaned = false;
  if (seed?.seedRef && cleanupSeedRef) {
    await deleteSeedRef(commonDir, seed.seedRef, seed.seedCommit);
    seedRefCleaned = true;
  }

  return formatTaskCheckoutResult({ directory, root, targetCommit, headCommit, worktreeBase, seed, seedRefCleaned });
}

async function cleanupSeedRefForRepo(realRepo, resolvedDir, options) {
  const taskIdFromDir = path.basename(resolvedDir);
  const candidateSeedRef = options?.seedRef || (TASK_ID_RE.test(taskIdFromDir) ? `${ACP_SEED_REF_PREFIX}${taskIdFromDir}` : null);
  if (!candidateSeedRef) return;
  try {
    const commonDir = fs.realpathSync.native(path.resolve(realRepo, await runGit(realRepo, ['rev-parse', '--git-common-dir'])));
    await deleteSeedRef(commonDir, candidateSeedRef, options?.seedCommit);
  } catch {
    // Best-effort seed ref cleanup.
  }
}

function verifyRemovableWorktreeDir(realWorktreesRoot, resolvedDir) {
  let dirStat;
  try {
    dirStat = fs.lstatSync(resolvedDir);
  } catch {
    return { missing: true, realDir: null };
  }
  if (dirStat.isSymbolicLink() || !dirStat.isDirectory()) return { missing: false, realDir: null };
  try {
    const realDir = fs.realpathSync.native(resolvedDir);
    return { missing: false, realDir: isStrictlyInside(realWorktreesRoot, realDir) ? realDir : null };
  } catch {
    return { missing: false, realDir: null };
  }
}

/**
 * Remove an orphaned task worktree created during a failed pre-admission preparation.
 * Only operates on non-symlink directories strictly inside `<repositoryRoot>/.agent-worktrees/`.
 */
export async function removeTaskCheckout(repositoryRoot, directory, options = {}) {
  if (!repositoryRoot || !directory) return false;
  let realRepo;
  try {
    realRepo = fs.realpathSync.native(path.resolve(repositoryRoot));
  } catch {
    return false;
  }
  const worktreesRoot = path.join(realRepo, WORKTREE_DIR);
  const realWorktreesRoot = verifyWorktreesRoot(worktreesRoot, { mustExist: true });
  if (!realWorktreesRoot) return false;

  // Git reports canonical roots. macOS callers can still have /var/... in
  // both arguments. Resolve only the repository prefix, never a task link.
  const requested = path.resolve(directory);
  const taskId = path.basename(requested);
  if (!TASK_ID_RE.test(taskId)) return false;
  const parent = identity(path.dirname(requested));
  const requestedRoot = path.resolve(repositoryRoot, WORKTREE_DIR);
  if (parent !== identity(requestedRoot) && parent !== identity(realWorktreesRoot)) return false;
  const resolvedDir = path.join(realWorktreesRoot, taskId);

  const { missing, realDir } = verifyRemovableWorktreeDir(realWorktreesRoot, resolvedDir);
  if (missing) {
    await cleanupSeedRefForRepo(realRepo, resolvedDir, options);
    return false;
  }
  if (!realDir) return false;

  try {
    await runGitRaw(realRepo, ['worktree', 'remove', '--force', '--', realDir]);
    await cleanupSeedRefForRepo(realRepo, resolvedDir, options);
    return true;
  } catch {
    try {
      // Re-verify right before recursive delete to shrink TOCTOU window.
      if (!verifyWorktreesRoot(worktreesRoot, { mustExist: true })) return false;
      const recheck = fs.lstatSync(realDir);
      if (recheck.isSymbolicLink() || !recheck.isDirectory()) return false;
      if (!isStrictlyInside(realWorktreesRoot, fs.realpathSync.native(realDir))) return false;
      await fs.promises.rm(realDir, { recursive: true, force: true });
      await runGitRaw(realRepo, ['worktree', 'prune']).catch(() => {
        /* Best-effort metadata prune after forced worktree directory removal. */
      });
      await cleanupSeedRefForRepo(realRepo, resolvedDir, options);
      return !fs.existsSync(realDir);
    } catch {
      return false;
    }
  }
}
