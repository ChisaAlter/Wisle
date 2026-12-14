'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { withOwnedTempDir } = require('../shared/fs-safe');
const { asCwd, fail, ok, gitFailureMessage, runGit } = require('./git-exec');
const { resolveInsideAuthorizedBase } = require('./workspace-authority');

/**
 * @typedef {{head: string, branch: string | null}} Base
 * @typedef {{path: string, version: string, insertions: number, deletions: number}} ReviewedFile
 * @typedef {Base & {gitDir: string, files: ReviewedFile[]}} CommitReview
 * @typedef {{root: string, gitDir: string, objects: string, base: Base, dir: string}} ReviewContext
 * @typedef {{ok: boolean, skipped?: boolean, commitSha?: string, message?: string}} CommitResult
 * @typedef {(branch?: string) => Promise<ReturnType<typeof changed> | null>} CheckReview
 */

// Review is a snapshot of the *working tree* against HEAD, not a promise to
// commit whatever happens to be in the user's index when the dialog closes.
/** @param {string} root @param {string[]} args @param {{env?: NodeJS.ProcessEnv, input?: string}} [options] @returns {Promise<string>} */
async function checked(root, args, options = {}) {
  const result = await runGit(root, args, options);
  if (result.truncated) throw new Error('Too many changes to review in one commit.');
  if (result.code !== 0) throw new Error(gitFailureMessage(result, `git ${args[0]} failed.`));
  return result.stdout;
}

/** @param {string} root @returns {Promise<Base>} */
async function baseline(root) {
  const [head, branch] = await Promise.all([
    runGit(root, ['rev-parse', '--verify', '--quiet', 'HEAD']),
    runGit(root, ['symbolic-ref', '--quiet', '--short', 'HEAD']),
  ]);
  if (![0, 1].includes(head.code) || ![0, 1].includes(branch.code)) throw new Error('Cannot read Git HEAD.');
  return { head: head.stdout.trim(), branch: branch.stdout.trim() || null };
}

/** @param {string} message @param {string[]} [paths] */
function changed(message, paths = []) {
  return { ...fail(message), status: 'review_changed', changedPaths: paths };
}

/** @param {Base} expected @param {Base} actual */
function compareBase(expected, actual) {
  if (expected.head === actual.head && expected.branch === actual.branch) return null;
  /** @param {Base} base */
  const label = base => `${base.branch || 'HEAD'} @ ${base.head.slice(0, 10) || 'unborn'}`;
  return changed(`${label(expected)} → ${label(actual)}`);
}

// --no-renames exposes both sides of a move. Each row describes exactly one
// literal path, including deletions, new files and entries in new directories.
/** @param {string} raw @returns {ReviewedFile[]} */
function reviewRows(raw) {
  const parts = raw.split('\0');
  const rows = new Map();
  let i = 0;
  while (parts[i]?.startsWith(':')) {
    const [, mode, , oid] = parts[i++].split(' ');
    const file = parts[i++];
    rows.set(file, { path: file, version: `${mode}:${oid}`, insertions: 0, deletions: 0 });
  }
  for (; parts[i]; i++) {
    const [added, removed, ...name] = parts[i].split('\t');
    const row = rows.get(name.join('\t'));
    row.insertions = Number(added) || 0;
    row.deletions = Number(removed) || 0;
  }
  return [...rows.values()];
}

const literalInput = ['--pathspec-from-file=-', '--pathspec-file-nul'];

/** @param {string} root @param {Base} base @param {NodeJS.ProcessEnv} env @param {string[]} [paths] */
async function stage(root, base, env, paths) {
  await checked(root, ['read-tree', base.head || '--empty'], { env });
  const add = ['--literal-pathspecs', 'add', '-A'];
  if (paths) add.push(...literalInput);
  await checked(root, add, { env, input: paths && paths.join('\0') + '\0' });
  const diff = await checked(root, ['diff', '--cached', '--no-ext-diff', '--no-renames', '--no-abbrev',
    '--raw', '--numstat', '-z', ...(base.head ? [base.head] : [])], { env });
  return reviewRows(diff);
}

/** @param {string} cwd @param {(ctx: ReviewContext) => Promise<CommitResult>} callback */
async function withReview(cwd, callback) {
  try {
    const info = await checked(cwd, ['rev-parse', '--show-toplevel', '--absolute-git-dir', '--path-format=absolute', '--git-path', 'objects']);
    const [top, gitDir, objects] = info.split(/\r?\n/);
    const root = asCwd(top);
    if (!root) return fail('Repository root is outside the workspace.');
    const base = await baseline(root);
    return await withOwnedTempDir('wisle-commit-', dir => callback({ root, gitDir, objects, base, dir }));
  } catch (error) {
    return fail(error instanceof Error ? error.message : 'Could not prepare commit.');
  }
}

/** @param {string} cwd */
function gitCommitPreview(cwd) {
  const workspace = asCwd(cwd);
  if (!workspace) return fail('Git status is unavailable.');
  return withReview(workspace, async ({ root, gitDir, objects, base, dir }) => {
    // Even blobs created by a cancelled preview belong to the scratch directory.
    const scratch = path.join(dir, 'objects');
    await fs.promises.mkdir(scratch);
    const files = await stage(root, base, {
      GIT_INDEX_FILE: path.join(dir, 'index'),
      GIT_OBJECT_DIRECTORY: scratch,
      GIT_ALTERNATE_OBJECT_DIRECTORIES: objects,
    });
    return compareBase(base, await baseline(root)) || ok({ review: { gitDir, ...base, files } });
  });
}

/** @param {Set<string>} selected @param {CommitReview} review @param {ReviewedFile[]} files */
function compareFiles(selected, review, files) {
  const expected = new Map(review.files.map(file => [file.path, file.version]));
  const actual = new Map(files.map(file => [file.path, file.version]));
  const drift = [...selected].filter(name => !expected.has(name) || actual.get(name) !== expected.get(name));
  for (const file of files) if (!selected.has(file.path)) drift.push(file.path);
  return drift.length ? changed('Selected files changed.', drift) : null;
}

/**
 * Synchronize only the committed paths. The real index was never the staging
 * area for generation, hooks or a failed/cancelled commit.
 * @param {string} root @param {ReviewedFile[]} files @param {CommitResult} result
 */
async function syncCommittedPaths(root, files, result) {
  if (!result.ok || result.skipped) return result;
  if (!result.commitSha) return fail('Commit created but its revision could not be read.');
  const sync = await runGit(root, ['--literal-pathspecs', 'reset', '-q', result.commitSha, ...literalInput], {
    input: files.map(file => file.path).join('\0') + '\0',
  });
  if (sync.code !== 0) return fail(`Commit ${result.commitSha} created. ${gitFailureMessage(sync, 'Could not update the index.')}`);
  return result;
}

/**
 * @param {string} cwd
 * @param {string[] | null | undefined} paths
 * @param {CommitReview | undefined} review
 * @param {(root: string, env: NodeJS.ProcessEnv, check: CheckReview) => Promise<CommitResult>} commit
 */
function withSelectedCommit(cwd, paths, review, commit) {
  if (!Array.isArray(paths) || !paths.length) return fail('No files selected.');
  return withReview(cwd, async ({ root, gitDir, base, dir }) => {
    if (review && review.gitDir !== gitDir) return changed('Repository changed.');
    if (review) {
      const drift = compareBase(review, base);
      if (drift) return drift;
    }
    if (['MERGE_HEAD', 'CHERRY_PICK_HEAD', 'REVERT_HEAD', 'index.lock'].some(name => fs.existsSync(path.join(gitDir, name)))
        || await checked(root, ['ls-files', '--unmerged'])) {
      return fail('Cannot partially commit while another Git operation is in progress.');
    }
    const selected = new Set();
    for (const file of paths) {
      const target = typeof file === 'string' && resolveInsideAuthorizedBase(review ? root : cwd, file);
      if (!target || target === root) return fail('Path is outside the workspace.');
      selected.add(path.relative(root, target).split(path.sep).join('/'));
    }
    const names = [...selected];
    const env = { GIT_INDEX_FILE: path.join(dir, 'index') };
    const deleted = new Set(review?.files.filter(file => file.version.startsWith('000000:')).map(file => file.path));
    const existenceChanges = () => names.filter(name => deleted.has(name) === fs.existsSync(path.join(root, name)));
    if (review) {
      const drift = existenceChanges();
      if (drift.length) return changed('Selected files changed.', drift);
    }
    const files = await stage(root, base, env, names);
    if (review) {
      const drift = compareFiles(selected, review, files);
      if (drift) return drift;
    }
    /** @type {CheckReview} */
    const check = async (branch) => {
      const modified = await checked(root, ['diff-files', '--name-only', '-z'], { env });
      const drift = modified.split('\0').filter(file => selected.has(file));
      if (review) drift.push(...existenceChanges().filter(name => !drift.includes(name)));
      if (drift.length) return changed('Selected files changed.', drift);
      return compareBase(branch ? { ...base, branch } : base, await baseline(root));
    };
    return syncCommittedPaths(root, files, await commit(root, env, check));
  });
}

module.exports = { gitCommitPreview, withSelectedCommit };
