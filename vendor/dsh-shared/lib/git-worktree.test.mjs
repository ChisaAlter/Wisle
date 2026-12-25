import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  GIT_UNSET_KEYS,
  captureDirtyBaseline,
  createGitWorktreeManager,
  sanitizeGitEnv,
} from './git-worktree.mjs';

function makeTempDir(t, prefix) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function gitSync(cwd, args) {
  return execFileSync('git', args, { cwd, encoding: 'utf8', windowsHide: true }).trim();
}

function initGitRepo(dir) {
  gitSync(dir, ['init', '-b', 'main']);
  gitSync(dir, ['config', 'user.email', 'test@wisle.local']);
  gitSync(dir, ['config', 'user.name', 'Wisle Test']);
  fs.writeFileSync(path.join(dir, 'README.md'), '# Repo\nline 1\nline 2\n', 'utf8');
  fs.writeFileSync(path.join(dir, 'shared.txt'), 'alpha\nbeta\ngamma\n', 'utf8');
  gitSync(dir, ['add', '.']);
  gitSync(dir, ['commit', '-m', 'Initial commit']);
  return gitSync(dir, ['rev-parse', 'HEAD']);
}

test('sanitizeGitEnv strips all 15 GIT_* pollution variables while preserving explicit overrides', () => {
  assert.equal(GIT_UNSET_KEYS.length, 15);
  /** @type {Record<string, string>} */
  const polluted = { PATH: '/usr/bin', CUSTOM_KEEP: 'ok' };
  for (const key of GIT_UNSET_KEYS) polluted[key] = `/evil/${key}`;

  const clean = sanitizeGitEnv({ GIT_INDEX_FILE: '/tmp/isolated.idx' }, polluted);
  for (const key of GIT_UNSET_KEYS) {
    if (key === 'GIT_INDEX_FILE') {
      assert.equal(clean[key], '/tmp/isolated.idx');
    } else {
      assert.equal(clean[key], undefined, `expected ${key} to be stripped`);
    }
  }
  assert.equal(clean.CUSTOM_KEEP, 'ok');
  assert.equal(clean.GIT_TERMINAL_PROMPT, '0');
  assert.equal(clean.GIT_LFS_SKIP_SMUDGE, '1');
});

test('prepare fails explicitly on non-Git and unborn repositories when useWorktree !== false', async (t) => {
  const manager = createGitWorktreeManager();
  const nonGitDir = makeTempDir(t, 'dsh-wt-nongit-');
  const unbornDir = makeTempDir(t, 'dsh-wt-unborn-');
  const wtRoot = makeTempDir(t, 'dsh-wt-pool-');
  gitSync(unbornDir, ['init', '-b', 'main']);

  await assert.rejects(
    () => manager.prepare({ repoPath: nonGitDir, worktreePath: path.join(wtRoot, 'w1'), dispatchId: 'd1' }),
    (err) => err?.code === 'NOT_A_GIT_REPO',
  );

  await assert.rejects(
    () => manager.prepare({ repoPath: unbornDir, worktreePath: path.join(wtRoot, 'w2'), dispatchId: 'd2' }),
    (err) => err?.code === 'UNBORN_REPOSITORY',
  );
});

test('prepare with useWorktree:false captures pre-dispatch dirty baseline without creating a worktree', async (t) => {
  const repoDir = makeTempDir(t, 'dsh-wt-direct-');
  const head = initGitRepo(repoDir);
  fs.writeFileSync(path.join(repoDir, 'README.md'), '# Modified\n', 'utf8');
  fs.writeFileSync(path.join(repoDir, 'untracked.txt'), 'new file\n', 'utf8');

  const manager = createGitWorktreeManager();
  const prep = await manager.prepare({ repoPath: repoDir, useWorktree: false });
  assert.equal(prep.ok, true);
  assert.equal(prep.isolatedWorktree, false);
  assert.equal(prep.worktreePath, null);
  assert.equal(prep.baseCommit, head);
  assert.equal(prep.dirtyBaseline.available, true);
  assert.deepEqual(prep.dirtyBaseline.dirtyPaths, ['README.md', 'untracked.txt']);

  const standalone = await captureDirtyBaseline(repoDir);
  assert.equal(standalone.dirtySet.has('untracked.txt'), true);
});

test('prepare creates named bot/<dispatchId> worktree, syncs authorized .worktreeinclude, inspect diffs untracked files without touching index', async (t) => {
  const repoDir = makeTempDir(t, 'dsh-wt-repo-');
  const wtPool = makeTempDir(t, 'dsh-wt-pool-');
  const baseHead = initGitRepo(repoDir);

  // Configure .gitignore + .worktreeinclude with safe local file + unsafe entries
  fs.writeFileSync(path.join(repoDir, '.gitignore'), '.env.local\n', 'utf8');
  fs.writeFileSync(path.join(repoDir, '.worktreeinclude'), '.env.local\n../escape.txt\n.git/config\n', 'utf8');
  fs.writeFileSync(path.join(repoDir, '.env.local'), 'LOCAL_KEY=demo\n', 'utf8');
  gitSync(repoDir, ['add', '.gitignore', '.worktreeinclude']);
  gitSync(repoDir, ['commit', '-m', 'Add worktreeinclude']);

  const manager = createGitWorktreeManager();
  const wtPath = path.join(wtPool, 'dispatch-1');
  const prep = await manager.prepare({
    repoPath: repoDir,
    worktreePath: wtPath,
    dispatchId: 'dispatch-1',
  });
  assert.equal(prep.ok, true);
  assert.equal(prep.isolatedWorktree, true);
  assert.equal(prep.branchName, 'bot/dispatch-1');
  assert.deepEqual(prep.includedFiles, ['.env.local']);
  assert.equal(fs.readFileSync(path.join(wtPath, '.env.local'), 'utf8'), 'LOCAL_KEY=demo\n');
  assert.equal(gitSync(repoDir, ['status', '--porcelain']), '');

  // Modify tracked file and add untracked file inside worktree (not committed yet)
  fs.writeFileSync(path.join(wtPath, 'README.md'), '# Repo\nline 1\nline 2\nadded by worker\n', 'utf8');
  fs.writeFileSync(path.join(wtPath, 'feature.txt'), 'brand new file\n', 'utf8');

  const indexBefore = fs.readFileSync(path.join(gitSync(wtPath, ['rev-parse', '--git-dir']), 'index'));
  const inspection = await manager.inspect({
    repoPath: repoDir,
    worktreePath: wtPath,
    baseRef: baseHead,
    targetRef: 'main',
  });
  const indexAfter = fs.readFileSync(path.join(gitSync(wtPath, ['rev-parse', '--git-dir']), 'index'));
  assert.deepEqual(indexAfter, indexBefore, 'inspect must not mutate .git/index');

  assert.equal(inspection.ok, true);
  assert.equal(inspection.hasUncommittedChanges, true);
  assert.ok(inspection.files.some((f) => f.path === 'README.md'));
  assert.ok(inspection.files.some((f) => f.path === 'feature.txt'));
  assert.match(inspection.treeOid, /^[0-9a-f]{40}$/i);
  assert.match(inspection.candidateOid, /^[0-9a-f]{40}$/i);
  assert.notEqual(inspection.candidateOid, inspection.headOid);
  assert.equal(inspection.mergePreview.status, 'clean');
  assert.equal(inspection.mergePreview.clean, true);
  assert.equal(inspection.mergePreview.sourceOid, inspection.candidateOid);
  assert.equal(inspection.mergePreview.sourceTreeOid, inspection.treeOid);
  assert.equal(inspection.mergePreview.targetOid, inspection.targetOid);

  // Reclaim cleans worktree and branch cleanly
  const reclaimed = await manager.reclaim({
    repoPath: repoDir,
    worktreePath: wtPath,
    branchName: 'bot/dispatch-1',
    force: true,
  });
  assert.equal(reclaimed.ok, true);
  assert.equal(reclaimed.removed, true);
  assert.equal(reclaimed.branchDeleted, true);
  assert.equal(fs.existsSync(wtPath), false);
});

test('inspect computes pairwise peer conflict matrix and merge enforces drift, tree digest, cleanliness, and conflict abort', async (t) => {
  const repoDir = makeTempDir(t, 'dsh-wt-merge-');
  const wtPool = makeTempDir(t, 'dsh-wt-merge-pool-');
  initGitRepo(repoDir);
  const manager = createGitWorktreeManager();

  // Create two branches: bot/a modifies shared.txt line 1, bot/b modifies shared.txt line 1 (conflict), bot/c modifies new-c.txt (clean)
  const wtA = (await manager.prepare({ repoPath: repoDir, worktreePath: path.join(wtPool, 'a'), dispatchId: 'a' })).worktreePath;
  const wtB = (await manager.prepare({ repoPath: repoDir, worktreePath: path.join(wtPool, 'b'), dispatchId: 'b' })).worktreePath;
  const wtC = (await manager.prepare({ repoPath: repoDir, worktreePath: path.join(wtPool, 'c'), dispatchId: 'c' })).worktreePath;

  fs.writeFileSync(path.join(wtA, 'shared.txt'), 'alpha-A\nbeta\ngamma\n', 'utf8');
  gitSync(wtA, ['add', 'shared.txt']);
  gitSync(wtA, ['commit', '-m', 'Worker A edit']);

  fs.writeFileSync(path.join(wtB, 'shared.txt'), 'alpha-B\nbeta\ngamma\n', 'utf8');
  gitSync(wtB, ['add', 'shared.txt']);
  gitSync(wtB, ['commit', '-m', 'Worker B edit']);

  fs.writeFileSync(path.join(wtC, 'new-c.txt'), 'worker C\n', 'utf8');
  gitSync(wtC, ['add', 'new-c.txt']);
  gitSync(wtC, ['commit', '-m', 'Worker C edit']);

  const inspA = await manager.inspect({
    repoPath: repoDir,
    worktreePath: wtA,
    targetRef: 'main',
    peerRefs: ['bot/b', 'bot/c'],
  });
  assert.equal(inspA.pairwiseConflicts.length, 3);
  const abPair = inspA.pairwiseConflicts.find((p) => p.leftRef === 'bot/a' && p.rightRef === 'bot/b');
  const acPair = inspA.pairwiseConflicts.find((p) => p.leftRef === 'bot/a' && p.rightRef === 'bot/c');
  assert.equal(abPair?.status, 'conflicts');
  assert.ok(abPair?.conflictFiles.includes('shared.txt'));
  assert.equal(acPair?.status, 'clean');

  // Merge rejects source tree digest mismatch
  const badTree = await manager.merge({
    repoPath: repoDir,
    sourceRef: 'bot/a',
    targetRef: 'main',
    expectedSourceTreeOid: '0'.repeat(40),
    expectedTargetOid: inspA.targetOid,
  });
  assert.equal(badTree.ok, false);
  assert.equal(badTree.code, 'source_tree_mismatch');

  // Merge rejects target drift
  const drifted = await manager.merge({
    repoPath: repoDir,
    sourceRef: 'bot/a',
    targetRef: 'main',
    expectedSourceTreeOid: inspA.treeOid,
    expectedTargetOid: '1'.repeat(40),
  });
  assert.equal(drifted.ok, false);
  assert.equal(drifted.code, 'target_ref_drifted');

  // Merge rejects dirty target worktree
  fs.writeFileSync(path.join(repoDir, 'dirty.tmp'), 'dirty\n', 'utf8');
  const dirtyRes = await manager.merge({
    repoPath: repoDir,
    sourceRef: 'bot/a',
    targetRef: 'main',
    expectedSourceTreeOid: inspA.treeOid,
    expectedTargetOid: inspA.targetOid,
  });
  assert.equal(dirtyRes.ok, false);
  assert.equal(dirtyRes.code, 'dirty_target_worktree');
  fs.rmSync(path.join(repoDir, 'dirty.tmp'));

  // Valid merge of bot/a succeeds
  const mergedA = await manager.merge({
    repoPath: repoDir,
    sourceRef: 'bot/a',
    targetRef: 'main',
    expectedSourceTreeOid: inspA.treeOid,
    expectedTargetOid: inspA.targetOid,
    strategy: 'no-ff',
  });
  assert.equal(mergedA.ok, true);
  assert.equal(mergedA.merged, true);
  assert.equal(mergedA.alreadyMerged, false);

  // Conflicting merge of bot/b automatically runs git merge --abort and leaves repo clean
  const conflictB = await manager.merge({
    repoPath: repoDir,
    sourceRef: 'bot/b',
    targetRef: 'main',
  });
  assert.equal(conflictB.ok, false);
  assert.equal(conflictB.code, 'merge_conflict');
  assert.equal(conflictB.conflict, true);
  assert.equal(conflictB.aborted, true);
  assert.ok(conflictB.conflictFiles.includes('shared.txt'));
  assert.equal(gitSync(repoDir, ['status', '--porcelain']), '', 'main repo must stay clean after conflict abort');

  // Cleanup all worktrees
  for (const [wt, br] of [[wtA, 'bot/a'], [wtB, 'bot/b'], [wtC, 'bot/c']]) {
    const rec = await manager.reclaim({ repoPath: repoDir, worktreePath: wt, branchName: br, force: true });
    assert.equal(rec.ok, true);
  }
});

test('reclaim returns retryable failure payload instead of swallowing cleanup errors', async (t) => {
  const repoDir = makeTempDir(t, 'dsh-wt-reclaim-');
  const wtPool = makeTempDir(t, 'dsh-wt-reclaim-pool-');
  initGitRepo(repoDir);

  const normalMgr = createGitWorktreeManager();
  const wtPath = path.join(wtPool, 'unmerged');
  await normalMgr.prepare({ repoPath: repoDir, worktreePath: wtPath, dispatchId: 'unmerged' });
  fs.writeFileSync(path.join(wtPath, 'keep.txt'), 'unmerged commit\n', 'utf8');
  gitSync(wtPath, ['add', 'keep.txt']);
  gitSync(wtPath, ['commit', '-m', 'Unmerged commit']);

  // Non-force delete of unmerged branch fails cleanly with retryable: true
  const failBranch = await normalMgr.reclaim({
    repoPath: repoDir,
    worktreePath: wtPath,
    branchName: 'bot/unmerged',
    force: false,
  });
  assert.equal(failBranch.ok, false);
  assert.equal(failBranch.retryable, true);
  assert.equal(failBranch.branchName, 'bot/unmerged');
  assert.match(failBranch.error, /Could not delete branch/i);

  // Refuses to remove the main repository itself
  const refuseMain = await normalMgr.reclaim({ repoPath: repoDir, worktreePath: repoDir });
  assert.equal(refuseMain.ok, false);
  assert.equal(refuseMain.retryable, false);

  // Injected filesystem failure during fallback directory removal surfaces retryable: true
  const orphanDir = path.join(wtPool, 'orphan');
  fs.mkdirSync(orphanDir, { recursive: true });
  const failingMgr = createGitWorktreeManager({
    removeDir: async () => {
      throw new Error('EBUSY: file handle locked');
    },
  });
  const failFs = await failingMgr.reclaim({ worktreePath: orphanDir, branchName: 'bot/orphan', managedRoots: [wtPool] });
  assert.equal(failFs.ok, false);
  assert.equal(failFs.retryable, true);
  assert.equal(failFs.worktreePath, path.resolve(orphanDir));
  assert.equal(failFs.branchName, 'bot/orphan');
  assert.match(failFs.error, /EBUSY/);

  // Force cleanup succeeds
  const cleaned = await normalMgr.reclaim({ repoPath: repoDir, branchName: 'bot/unmerged', force: true });
  assert.equal(cleaned.ok, true);
  assert.equal(cleaned.branchDeleted, true);
});

test('reclaim enforces ownership checks for unmanaged directories, repo subdirectories, symlinks, and cross-repo worktrees', async (t) => {
  const root = makeTempDir(t, 'dsh-wt-boundary-');
  const repoA = path.join(root, 'repo-a');
  const repoB = path.join(root, 'repo-b');
  const ordinaryDir = path.join(root, 'ordinary');
  const wtPool = path.join(root, 'pool');
  fs.mkdirSync(repoA, { recursive: true });
  fs.mkdirSync(repoB, { recursive: true });
  fs.mkdirSync(ordinaryDir, { recursive: true });
  fs.mkdirSync(wtPool, { recursive: true });
  initGitRepo(repoA);
  initGitRepo(repoB);

  const subDir = path.join(repoA, 'src');
  fs.mkdirSync(subDir, { recursive: true });
  fs.writeFileSync(path.join(subDir, 'keep.txt'), 'keep\n', 'utf8');
  fs.writeFileSync(path.join(ordinaryDir, 'note.txt'), 'stay\n', 'utf8');

  const symlinkToOrdinary = path.join(wtPool, 'link-outside');
  fs.symlinkSync(ordinaryDir, symlinkToOrdinary, 'dir');

  const symlinkParent = path.join(root, 'sym-parent');
  fs.symlinkSync(root, symlinkParent, 'dir');
  const symlinkedMainRepo = path.join(symlinkParent, 'repo-a');

  const manager = createGitWorktreeManager();
  const wtB = path.join(wtPool, 'wt-b');
  await manager.prepare({ repoPath: repoB, worktreePath: wtB, dispatchId: 'cross-b' });
  const wtBSubdir = path.join(wtB, 'nested');
  fs.mkdirSync(wtBSubdir, { recursive: true });
  fs.writeFileSync(path.join(wtBSubdir, 'child.txt'), 'nested-b\n', 'utf8');

  // Unmanaged ordinary directory
  const resOrdinary = await manager.reclaim({ worktreePath: ordinaryDir, branchName: 'main', force: true });
  assert.equal(resOrdinary.ok, false);
  assert.equal(resOrdinary.retryable, false);
  assert.equal(resOrdinary.code, 'WORKTREE_NOT_MANAGED');
  assert.equal(fs.existsSync(path.join(ordinaryDir, 'note.txt')), true);

  // Main repository subdirectory
  const resSubdir = await manager.reclaim({ repoPath: repoA, worktreePath: subDir, force: true });
  assert.equal(resSubdir.ok, false);
  assert.equal(resSubdir.retryable, false);
  assert.equal(resSubdir.code, 'WORKTREE_NOT_MANAGED');
  assert.equal(fs.existsSync(path.join(subDir, 'keep.txt')), true);

  // Symbolic link inside managed root pointing outside
  const resSymlink = await manager.reclaim({ worktreePath: symlinkToOrdinary, managedRoots: [wtPool], force: true });
  assert.equal(resSymlink.ok, false);
  assert.equal(resSymlink.retryable, false);
  assert.equal(resSymlink.code, 'WORKTREE_NOT_MANAGED');
  assert.equal(fs.existsSync(path.join(ordinaryDir, 'note.txt')), true);

  // Main repository accessed through a symlinked parent path
  const resSymMain = await manager.reclaim({ repoPath: repoA, worktreePath: symlinkedMainRepo, force: true });
  assert.equal(resSymMain.ok, false);
  assert.equal(resSymMain.retryable, false);
  assert.equal(resSymMain.code, 'WORKTREE_NOT_MANAGED');
  assert.equal(fs.existsSync(path.join(repoA, 'README.md')), true);

  // Repo A parameters cannot reclaim Repo B worktree or a subdirectory inside it
  const resCrossRepo = await manager.reclaim({ repoPath: repoA, worktreePath: wtB, managedRoots: [wtPool], force: true });
  assert.equal(resCrossRepo.ok, false);
  assert.equal(resCrossRepo.retryable, false);
  assert.equal(resCrossRepo.code, 'WORKTREE_NOT_MANAGED');
  assert.equal(fs.existsSync(wtB), true);
  assert.equal(fs.readFileSync(path.join(wtBSubdir, 'child.txt'), 'utf8'), 'nested-b\n');

  const resCrossRepoSubdir = await manager.reclaim({ repoPath: repoA, worktreePath: wtBSubdir, managedRoots: [wtPool], force: true });
  assert.equal(resCrossRepoSubdir.ok, false);
  assert.equal(resCrossRepoSubdir.retryable, false);
  assert.equal(resCrossRepoSubdir.code, 'WORKTREE_NOT_MANAGED');
  assert.equal(fs.readFileSync(path.join(wtBSubdir, 'child.txt'), 'utf8'), 'nested-b\n');

  // Legitimate Repo B cleanup still succeeds
  const cleanB = await manager.reclaim({ repoPath: repoB, worktreePath: wtB, branchName: 'bot/cross-b', managedRoots: [wtPool], force: true });
  assert.equal(cleanB.ok, true);
  assert.equal(fs.existsSync(wtB), false);
});

test('reclaim cleans residuals inside managedRoots after main repository deletion without failing on missing branch', async (t) => {
  const root = makeTempDir(t, 'dsh-wt-deleted-repo-');
  const repoDir = path.join(root, 'repo');
  const wtPool = path.join(root, 'pool');
  fs.mkdirSync(repoDir, { recursive: true });
  fs.mkdirSync(wtPool, { recursive: true });
  initGitRepo(repoDir);

  const manager = createGitWorktreeManager();
  const wtPath = path.join(wtPool, 'orphan-after-delete');
  await manager.prepare({ repoPath: repoDir, worktreePath: wtPath, dispatchId: 'orphan-after-delete' });

  fs.rmSync(repoDir, { recursive: true, force: true });
  assert.equal(fs.existsSync(repoDir), false);

  const res = await manager.reclaim({
    repoPath: repoDir,
    worktreePath: wtPath,
    branchName: 'bot/orphan-after-delete',
    managedRoots: [wtPool],
    force: true,
  });
  assert.equal(res.ok, true);
  assert.equal(res.removed, true);
  assert.equal(res.branchDeleted, false);
  assert.equal(fs.existsSync(wtPath), false);
});

test('reclaim retries and removes residual directory under managedRoots when an ancestor directory is a Git repository', async (t) => {
  const ancestorGitDir = makeTempDir(t, 'dsh-wt-ancestor-git-');
  initGitRepo(ancestorGitDir);
  const wtPool = path.join(ancestorGitDir, '.dsh', 'worktrees');
  fs.mkdirSync(wtPool, { recursive: true });

  const repoDir = makeTempDir(t, 'dsh-wt-target-repo-');
  initGitRepo(repoDir);

  const manager = createGitWorktreeManager();
  const wtPath = path.join(wtPool, 'retry-under-ancestor-git');
  await manager.prepare({ repoPath: repoDir, worktreePath: wtPath, dispatchId: 'retry-ancestor' });
  fs.writeFileSync(path.join(wtPath, 'residual.txt'), 'leftover\n', 'utf8');

  // Simulate mid-way cleanup failure where .git is removed and Git worktree registration is pruned,
  // but fallback directory removal fails (leaving a cleanup_pending residual directory on disk).
  const partialFailMgr = createGitWorktreeManager({
    execGit: async (cwd, args) => {
      const wtIdx = args.indexOf('worktree');
      if (wtIdx >= 0 && args[wtIdx + 1] === 'remove') {
        fs.rmSync(path.join(wtPath, '.git'), { recursive: true, force: true });
        gitSync(repoDir, ['worktree', 'prune']);
        return { ok: false, code: 1, stdout: '', stderr: 'failed to delete directory: EBUSY' };
      }
      try {
        const stdout = gitSync(cwd, args);
        return { ok: true, code: 0, stdout, stderr: '' };
      } catch (error) {
        return {
          ok: false,
          code: typeof error?.status === 'number' ? error.status : 1,
          stdout: String(error?.stdout || ''),
          stderr: String(error?.stderr || error?.message || ''),
        };
      }
    },
    removeDir: async () => {
      throw new Error('EBUSY: residual file locked');
    },
  });

  const firstAttempt = await partialFailMgr.reclaim({
    repoPath: repoDir,
    worktreePath: wtPath,
    branchName: 'bot/retry-ancestor',
    managedRoots: [wtPool],
    force: true,
  });
  assert.equal(firstAttempt.ok, false);
  assert.equal(firstAttempt.retryable, true);
  assert.equal(fs.existsSync(path.join(wtPath, '.git')), false);
  assert.equal(fs.existsSync(path.join(wtPath, 'residual.txt')), true);

  // Retry reclaim should recognize the residual as managed and delete it rather than
  // misclassifying it as belonging to the outer ancestor Git repository.
  const retry = await manager.reclaim({
    repoPath: repoDir,
    worktreePath: wtPath,
    branchName: 'bot/retry-ancestor',
    managedRoots: [wtPool],
    force: true,
  });
  assert.equal(retry.ok, true);
  assert.equal(retry.removed, true);
  assert.equal(retry.branchDeleted, true);
  assert.equal(fs.existsSync(wtPath), false);
});
