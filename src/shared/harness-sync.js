'use strict';

const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const {
  readPin,
  writePin,
  assertFullSha,
  peelToCommit,
  readNpmVersion,
  assertRc5Witness,
  DEFAULT_REPO,
} = require('./harness-upstream');
const {
  assertDesktopForks,
  syncDesktopPackageVersions,
} = require('./harness-desktop-forks');

const PREFIX = 'vendor/deepseek-harness';
const STATE_RELATIVE = 'dsh-harness-sync.json';
const BACKUP_REF = 'refs/backup/harness-pre-sync';
const WORKTREE_NAME = 'dsh-harness-sync-worktree';
const UPSTREAM_REMOTE = 'upstream-harness';
const SYNC_GIT_IDENTITY_ARGS = [
  '-c', 'user.name=wisle-harness-sync',
  '-c', 'user.email=wisle-harness-sync@users.noreply.github.com',
];

/**
 * @typedef {{ status: number, stdout: string, stderr: string }} GitResult
 * @typedef {(args: string[], options?: object) => GitResult} GitRunner
 * @typedef {import('./harness-upstream.js').HarnessPin} HarnessPin
 */

/**
 * In-progress merge state persisted under the repo git dir.
 * @typedef {Object} SyncState
 * @property {string} [worktree]
 * @property {string} [backupRef]
 * @property {string} [targetRef]
 * @property {string} [targetSha]
 * @property {string} [syntheticOurs]
 * @property {HarnessPin} [pinBefore]
 */

/**
 * @param {string[]} args
 * @param {object} [options]
 * @returns {GitResult}
 */
function realGit(args, options = {}) {
  const opts = /** @type {{ cwd?: string, env?: NodeJS.ProcessEnv }} */ (options);
  const result = spawnSync('git', args, {
    encoding: 'utf8',
    shell: false,
    cwd: opts.cwd,
    env: opts.env || process.env,
    maxBuffer: 64 * 1024 * 1024,
  });
  // spawn failure / signal kill reports status null; downstream treats any
  // non-zero as failure, so normalize null to -1 rather than leaking null.
  return { status: result.status ?? -1, stdout: result.stdout, stderr: result.stderr };
}

/**
 * @param {string[]} argv
 */
function parseSyncArgs(argv) {
  /** @type {{ mode: 'sync'|'continue'|'abort', ref?: string, sha?: string, dryRun: boolean }} */
  const parsed = { mode: 'sync', dryRun: false };
  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i];
    if (token === '--continue' || token === '--abort') {
      if (parsed.mode !== 'sync' || parsed.dryRun || parsed.ref || parsed.sha) {
        throw new Error('--continue and --abort are exclusive and take no --ref/--sha/--dry-run');
      }
      parsed.mode = token === '--continue' ? 'continue' : 'abort';
      continue;
    }
    if (token === '--dry-run') {
      if (parsed.mode !== 'sync') {
        throw new Error('--dry-run cannot be combined with --continue or --abort');
      }
      parsed.dryRun = true;
      continue;
    }
    if (token === '--ref') {
      if (parsed.mode !== 'sync') {
        throw new Error('--ref cannot be combined with --continue or --abort');
      }
      parsed.ref = argv[i + 1];
      i += 1;
      if (!parsed.ref) {
        throw new Error('--ref requires a value');
      }
      continue;
    }
    if (token === '--sha') {
      if (parsed.mode !== 'sync') {
        throw new Error('--sha cannot be combined with --continue or --abort');
      }
      parsed.sha = assertFullSha(argv[i + 1]);
      i += 1;
      continue;
    }
    throw new Error(`unknown argument: ${token}`);
  }
  if (parsed.mode === 'sync' && (!parsed.ref || !parsed.sha)) {
    throw new Error('sync requires --ref and --sha');
  }
  return parsed;
}

/**
 * @param {GitRunner} git
 * @param {string[]} args
 * @param {object} [options]
 * @param {string} [message]
 * @returns {GitResult}
 */
function gitOk(git, args, options, message) {
  const result = git(args, options);
  if (result.status !== 0) {
    throw new Error(message || `git ${args.join(' ')} failed: ${(result.stderr || result.stdout).trim()}`);
  }
  return result;
}

/**
 * @param {GitRunner} git
 * @param {string} root
 * @returns {string}
 */
function resolveGitDir(git, root) {
  const gitDir = gitOk(git, ['rev-parse', '--git-dir'], { cwd: root }).stdout.trim();
  return path.resolve(root, gitDir);
}

/**
 * @param {GitRunner} git
 * @param {string} root
 * @returns {void}
 */
function assertClean(git, root) {
  const status = gitOk(git, ['status', '--porcelain'], { cwd: root }).stdout;
  if (status.trim() !== '') {
    throw new Error(`working tree is dirty; commit or stash before sync:\n${status}`);
  }
}

/**
 * @param {GitRunner} git
 * @param {string} root
 * @returns {GitRunner}
 */
function bindGit(git, root) {
  return (args, options = {}) => {
    const opts = /** @type {{ cwd?: string, env?: NodeJS.ProcessEnv }} */ (options);
    return git(args, { cwd: opts.cwd || root, env: opts.env, ...opts });
  };
}

/**
 * @param {string} gitDir
 * @param {typeof fs} io
 * @returns {{ statePath: string, state: SyncState }}
 */
function readState(gitDir, io) {
  const statePath = path.join(gitDir, STATE_RELATIVE);
  if (!io.existsSync(statePath)) {
    throw new Error(`no sync state at ${statePath}; nothing to continue or abort`);
  }
  return { statePath, state: /** @type {SyncState} */ (JSON.parse(io.readFileSync(statePath, 'utf8'))) };
}

/**
 * @param {string} gitDir
 * @param {SyncState} state
 * @param {typeof import('node:fs')} io
 * @returns {void}
 */
function writeState(gitDir, state, io) {
  io.writeFileSync(path.join(gitDir, STATE_RELATIVE), `${JSON.stringify(state, null, 2)}\n`);
}

/**
 * @param {GitRunner} git
 * @param {string} root
 * @param {string} worktree
 * @returns {void}
 */
function removeWorktree(git, root, worktree) {
  const removed = git(['worktree', 'remove', '--force', worktree], { cwd: root });
  if (removed.status !== 0 && fs.existsSync(worktree)) {
    fs.rmSync(worktree, { recursive: true, force: true });
    git(['worktree', 'prune'], { cwd: root });
  }
}

/**
 * @param {GitRunner} git
 * @param {string} root
 * @param {string} gitDir
 * @param {string | undefined} worktree
 * @param {typeof import('node:fs')} io
 * @returns {void}
 */
function cleanupSyncArtifacts(git, root, gitDir, worktree, io) {
  const targetWorktree = worktree || path.join(gitDir, WORKTREE_NAME);
  if (targetWorktree) {
    removeWorktree(git, root, targetWorktree);
  }
  const statePath = path.join(gitDir, STATE_RELATIVE);
  if (io.existsSync(statePath)) {
    io.rmSync(statePath, { force: true });
  }
  git(['update-ref', '-d', BACKUP_REF], { cwd: root });
}

/**
 * @param {GitRunner} git
 * @param {string} worktree
 * @returns {string[]}
 */
function unmergedPaths(git, worktree) {
  const listed = git(['diff', '--name-only', '--diff-filter=U'], { cwd: worktree });
  return listed.stdout.split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
}

/**
 * @param {GitRunner} git
 * @param {string} root
 * @param {HarnessPin} pin
 * @param {string} ref
 * @param {string} sha
 * @returns {string}
 */
function fetchTarget(git, root, pin, ref, sha) {
  const remotes = gitOk(git, ['remote'], { cwd: root }).stdout.split(/\r?\n/).map((line) => line.trim());
  const source = remotes.includes(UPSTREAM_REMOTE) ? UPSTREAM_REMOTE : (pin.repo || DEFAULT_REPO);
  const fetched = git(['fetch', source, ref], { cwd: root });
  if (fetched.status !== 0) {
    const err = /** @type {Error & { code?: string }} */ (
      new Error(`git fetch ${source} ${ref} failed: ${(fetched.stderr || fetched.stdout).trim()}`)
    );
    err.code = 'GIT_NETWORK_ERROR';
    throw err;
  }
  const bound = bindGit(git, root);
  let peeled;
  try {
    peeled = peelToCommit(bound, ref);
  } catch {
    peeled = peelToCommit(bound, 'FETCH_HEAD');
  }
  if (peeled !== sha) {
    throw new Error(`peeled ${ref} is ${peeled}, expected ${sha}`);
  }
  return peeled;
}

/**
 * @param {GitRunner} git
 * @param {string} root
 * @param {string} mergedTree
 * @returns {string}
 */
function buildCandidate(git, root, mergedTree) {
  const indexFile = path.join(os.tmpdir(), `dsh-harness-index-${process.pid}-${Date.now()}`);
  const env = { ...process.env, GIT_INDEX_FILE: indexFile };
  try {
    gitOk(git, ['read-tree', 'HEAD'], { cwd: root, env });
    gitOk(git, ['rm', '-r', '-q', '--cached', '--ignore-unmatch', PREFIX], { cwd: root, env });
    gitOk(git, ['read-tree', `--prefix=${PREFIX}/`, mergedTree], { cwd: root, env });
    return gitOk(git, ['write-tree'], { cwd: root, env }).stdout.trim();
  } finally {
    fs.rmSync(indexFile, { force: true });
  }
}

/**
 * @param {GitRunner} git
 * @param {string} root
 * @param {string} candidate
 * @param {boolean} [quiet]
 * @returns {string[]}
 */
function assertPrefixOnly(git, root, candidate, quiet = false) {
  // -z emits raw NUL-separated paths: core.quotepath C-quotes non-ASCII names
  // (upstream ships e.g. snapshots/说明.txt) and the quoted form fails the
  // prefix check below.
  const names = gitOk(git, ['diff-tree', '-z', '--name-only', '-r', 'HEAD', candidate], { cwd: root })
    .stdout.split('\0').map((line) => line.trim()).filter(Boolean);
  const leaked = names.filter((name) => name !== PREFIX && !name.startsWith(`${PREFIX}/`));
  if (leaked.length > 0) {
    throw new Error(`candidate tree touches paths outside ${PREFIX}: ${leaked.join(', ')}`);
  }
  if (!quiet) {
    console.log(gitOk(git, ['-c', 'core.quotepath=false', 'diff-tree', '--name-status', '-r', 'HEAD', candidate], { cwd: root }).stdout);
  }
  return names;
}

/**
 * @param {GitRunner} git
 * @param {string} root
 * @param {string} pinSha
 * @param {boolean} [quiet]
 * @returns {Array<{ status: string, path: string }>}
 */
function collectBaseDivergence(git, root, pinSha, quiet = false) {
  const diff = git(['-c', 'core.quotepath=false', 'diff-tree', '--name-status', '-r', `${pinSha}^{tree}`, `HEAD:${PREFIX}`], { cwd: root });
  if (!quiet && diff.stdout.trim()) {
    console.log(diff.stdout);
  }
  return diff.stdout
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean)
    .map((line) => {
      const [status, ...rest] = line.split('\t');
      return { status: status || 'M', path: rest.join('\t') };
    })
    .filter((entry) => entry.path.length > 0);
}

/**
 * @param {string} name
 * @returns {string}
 */
function stripVendorPrefix(name) {
  return name.startsWith(`${PREFIX}/`) ? name.slice(PREFIX.length + 1) : name;
}

/**
 * @param {GitRunner} git
 * @param {string} worktree
 * @param {string[]} conflicts
 * @returns {string[]}
 */
function collectWorktreeChangedFiles(git, worktree, conflicts) {
  const staged = git(['-c', 'core.quotepath=false', 'diff', '--cached', '--name-only'], { cwd: worktree });
  const paths = new Set(conflicts);
  for (const line of staged.stdout.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (trimmed) {
      paths.add(trimmed);
    }
  }
  return [...paths].sort();
}

/**
 * @param {GitRunner} git
 * @param {string} root
 * @param {HarnessPin} pin
 * @param {string} ref
 * @param {string} sha
 * @param {string} mergedTree
 * @param {typeof fs} io
 * @param {string} worktree
 * @param {(vendorRoot: string, npmVersion: string) => void} assertForks
 * @returns {HarnessPin}
 */
function applyMergedTree(git, root, pin, ref, sha, mergedTree, io, worktree, assertForks) {
  const npm = readNpmVersion(bindGit(git, root), sha);
  const bumped = syncDesktopPackageVersions(worktree, npm);
  let effectiveTree = mergedTree;
  if (bumped.length > 0) {
    gitOk(git, ['add', '--', ...bumped], { cwd: worktree });
    effectiveTree = writeTree(git, worktree);
  }
  assertForks(worktree, npm);
  const candidate = buildCandidate(git, root, effectiveTree);
  assertPrefixOnly(git, root, candidate);
  assertClean(git, root);
  // checkout <tree> -- <path> only overwrites paths the tree still has; drop
  // the prefix first so paths the merge deleted (upstream renames/reorgs)
  // leave the index and worktree instead of lingering as pre-merge content.
  gitOk(git, ['rm', '-r', '-q', '--ignore-unmatch', '--', PREFIX], { cwd: root });
  gitOk(git, ['checkout', candidate, '--', PREFIX], { cwd: root });
  const next = { repo: pin.repo, ref, sha, npm };
  writePin(root, next, io);
  return next;
}

/**
 * @param {GitRunner} git
 * @param {string} worktree
 * @returns {string}
 */
function writeTree(git, worktree) {
  const leftover = unmergedPaths(git, worktree);
  if (leftover.length > 0) {
    throw new Error(`worktree still has unresolved conflicts: ${leftover.join(', ')}`);
  }
  return gitOk(git, ['write-tree'], { cwd: worktree }).stdout.trim();
}

/**
 * @param {GitRunner} git
 * @param {string} root
 * @param {typeof fs} io
 * @returns {{ status: string, worktree: string | undefined }}
 */
function abortSync(git, root, io) {
  const gitDir = resolveGitDir(git, root);
  /** @type {string | undefined} */
  let worktree;
  try {
    const { state, statePath } = readState(gitDir, io);
    worktree = state.worktree;
    if (worktree) {
      removeWorktree(git, root, worktree);
    }
    io.rmSync(statePath, { force: true });
  } catch (error) {
    const leftover = path.join(gitDir, WORKTREE_NAME);
    if (io.existsSync(leftover)) {
      removeWorktree(git, root, leftover);
    }
    io.rmSync(path.join(gitDir, STATE_RELATIVE), { force: true });
    const message = error instanceof Error && error.message ? error.message : String(error);
    if (!message.includes('no sync state')) {
      throw error;
    }
  }
  git(['update-ref', '-d', BACKUP_REF], { cwd: root });
  return { status: 'aborted', worktree };
}

/**
 * @param {GitRunner} git
 * @param {string} root
 * @param {typeof fs} io
 * @param {(vendorRoot: string, npmVersion: string) => void} assertForks
 * @returns {{ status: string, pin: HarnessPin, worktree: string | undefined }}
 */
function continueSync(git, root, io, assertForks) {
  const gitDir = resolveGitDir(git, root);
  const { state } = readState(gitDir, io);
  const worktree = /** @type {string} */ (state.worktree);
  const mergedTree = writeTree(git, worktree);
  const next = applyMergedTree(git, root, /** @type {HarnessPin} */ (state.pinBefore),
    /** @type {string} */ (state.targetRef), /** @type {string} */ (state.targetSha), mergedTree, io, worktree, assertForks);
  cleanupSyncArtifacts(git, root, gitDir, worktree, io);
  return { status: 'applied', pin: next, worktree };
}

/**
 * @param {GitRunner} git
 * @param {string} root
 * @param {{ ref?: string, sha?: string, dryRun?: boolean, quiet?: boolean }} args
 * @param {typeof fs} io
 * @param {(vendorRoot: string, npmVersion: string) => void} assertForks
 * @returns {{
 *   status: string,
 *   pin?: HarnessPin,
 *   worktree?: string,
 *   conflicts?: string[],
 *   changedFiles?: string[],
 *   baseDivergence?: Array<{ status: string, path: string }>,
 *   targetRef?: string,
 *   targetSha?: string,
 * }}
 */
function startSync(git, root, args, io, assertForks) {
  const quiet = Boolean(args.quiet);
  assertClean(git, root);
  const pin = readPin(root, io);
  const gitDir = resolveGitDir(git, root);
  gitOk(git, ['update-ref', BACKUP_REF, 'HEAD'], { cwd: root });
  const worktree = path.join(gitDir, WORKTREE_NAME);
  let worktreeCreated = false;
  let keepForConflict = false;
  try {
    const targetSha = fetchTarget(git, root, pin, /** @type {string} */ (args.ref), /** @type {string} */ (args.sha));
    assertRc5Witness(bindGit(git, root), pin);
    const oursTree = gitOk(git, ['rev-parse', `HEAD:${PREFIX}`], { cwd: root }).stdout.trim();
    const synthetic = gitOk(
      git,
      [...SYNC_GIT_IDENTITY_ARGS, 'commit-tree', oursTree, '-p', pin.sha, '-m', 'dsh-harness-sync synthetic ours'],
      { cwd: root },
    ).stdout.trim();
    if (io.existsSync(worktree)) {
      throw new Error(`sync worktree already exists at ${worktree}; run --abort first`);
    }
    gitOk(git, [...SYNC_GIT_IDENTITY_ARGS, 'worktree', 'add', '--detach', worktree, synthetic], { cwd: root });
    worktreeCreated = true;
    const merge = git([...SYNC_GIT_IDENTITY_ARGS, 'merge', '--no-commit', '--no-ff', targetSha], { cwd: worktree });
    const conflicts = unmergedPaths(git, worktree);
    const baseDivergence = collectBaseDivergence(git, root, pin.sha, quiet);
    if (merge.status !== 0 || conflicts.length > 0) {
      if (args.dryRun) {
        const changedFiles = collectWorktreeChangedFiles(git, worktree, conflicts);
        if (!quiet) {
          console.log(`conflicts:\n${conflicts.join('\n')}`);
        }
        return {
          status: 'dry-run',
          pin,
          targetRef: args.ref,
          targetSha,
          conflicts,
          changedFiles,
          baseDivergence,
          worktree,
        };
      }
      writeState(gitDir, {
        worktree,
        backupRef: BACKUP_REF,
        targetRef: args.ref,
        targetSha,
        syntheticOurs: synthetic,
        pinBefore: pin,
      }, io);
      keepForConflict = true;
      if (!quiet) {
        console.log(`conflict in isolated worktree: ${worktree}`);
        console.log('resolve, git add, then: npm run sync:harness -- --continue');
      }
      return { status: 'conflict', worktree, conflicts, pin };
    }
    const mergedTree = writeTree(git, worktree);
    if (args.dryRun) {
      const candidate = buildCandidate(git, root, mergedTree);
      const changedFiles = assertPrefixOnly(git, root, candidate, quiet).map(stripVendorPrefix).sort();
      const nextNpm = readNpmVersion(bindGit(git, root), targetSha);
      syncDesktopPackageVersions(worktree, nextNpm);
      assertForks(worktree, nextNpm);
      return {
        status: 'dry-run',
        pin,
        targetRef: args.ref,
        targetSha,
        conflicts: [],
        changedFiles,
        baseDivergence,
        worktree,
      };
    }
    const next = applyMergedTree(git, root, pin, /** @type {string} */ (args.ref), targetSha, mergedTree, io, worktree, assertForks);
    cleanupSyncArtifacts(git, root, gitDir, worktree, io);
    worktreeCreated = false;
    return { status: 'applied', pin: next, worktree };
  } finally {
    if (args.dryRun || !keepForConflict) {
      if (worktreeCreated) {
        removeWorktree(git, root, worktree);
      }
      git(['update-ref', '-d', BACKUP_REF], { cwd: root });
    }
  }
}

/**
 * @param {{ root: string, args: { mode: string, ref?: string, sha?: string, dryRun?: boolean, quiet?: boolean }, quiet?: boolean, git?: GitRunner, io?: typeof fs, assertForks?: (vendorRoot: string, npmVersion: string) => void }} options
 */
function syncHarness(options) {
  const git = options.git || realGit;
  const io = options.io || fs;
  const assertForks = options.assertForks || assertDesktopForks;
  const { root, args } = options;
  const quiet = Boolean(options.quiet ?? args.quiet);
  if (args.mode === 'abort') {
    return abortSync(git, root, io);
  }
  if (args.mode === 'continue') {
    return continueSync(git, root, io, assertForks);
  }
  if (args.mode !== 'sync') {
    throw new Error(`unknown sync mode: ${args.mode}`);
  }
  if (!args.ref || !args.sha) {
    throw new Error('sync requires --ref and --sha');
  }
  return startSync(git, root, { ...args, sha: assertFullSha(args.sha), quiet }, io, assertForks);
}

module.exports = {
  STATE_RELATIVE,
  BACKUP_REF,
  parseSyncArgs,
  syncHarness,
};
