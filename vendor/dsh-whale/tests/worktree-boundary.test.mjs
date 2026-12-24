import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { createGitWorktreeManager } from 'dsh-shared/git-worktree';
import { botMetaDir } from '../lib/bots/fs-home.js';
import { createBotsRuntime } from '../lib/bots/runtime.js';
import { buildRpcDispatchTable } from '../lib/bots/rpc-router.js';
import { createWorktreeRunner } from '../lib/bots/worktree-runner.js';

function gitSync(cwd, args) {
  return execFileSync('git', args, { cwd, encoding: 'utf8', stdio: 'pipe', windowsHide: true }).trim();
}

function initGitRepo(dir) {
  fs.mkdirSync(dir, { recursive: true });
  gitSync(dir, ['init', '-b', 'main']);
  gitSync(dir, ['config', 'user.name', 'Boundary Test']);
  gitSync(dir, ['config', 'user.email', 'boundary@wisle.local']);
  fs.writeFileSync(path.join(dir, 'README.md'), '# Repo\n', 'utf8');
  gitSync(dir, ['add', '.']);
  gitSync(dir, ['commit', '-m', 'Initial commit']);
  return gitSync(dir, ['rev-parse', 'HEAD']);
}

async function createFixture(t, { registeredWorkspaces = [] } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'wt-boundary-'));
  const dshHome = path.join(root, 'home');
  const metaRoot = botMetaDir(dshHome);
  const ctx = registeredWorkspaces.length > 0
    ? { workspaceRegistry: { list: () => registeredWorkspaces } }
    : {};
  const runtime = createBotsRuntime({
    ctx,
    dshHome,
    allowLegacyMigration: false,
    enableSchedulers: false,
    enableFolderWatcher: false,
    autoRecovery: false,
    _skipImActionBinding: true,
    installAgentPermissionSync: false,
  });
  t.after(() => {
    runtime.close();
    fs.rmSync(root, { recursive: true, force: true });
  });
  const created = await runtime.botsService.createBot({ name: 'BoundaryBot' });
  const botId = (created.bot ?? created).id;
  const actor = { kind: 'bot', botId, chatId: 'planning' };
  const rpc = buildRpcDispatchTable(runtime);
  const createItem = (title) => runtime.itemsStore.add({
    ownerBotId: botId,
    chatId: actor.chatId,
    source: { kind: 'chat', title: 'Task' },
    title,
    status: 'working',
  }, actor).item.uid;
  const submitReview = (uid, details) => runtime.itemsStore.applyItemCommand({
    type: 'submit_for_review',
    uid,
    ...details,
  }, actor).review;
  return { root, dshHome, metaRoot, runtime, botId, actor, rpc, createItem, submitReview };
}

test('worktree boundary rejects unmanaged directories, repo subdirs, unregistered repos, symlinks, and caller mismatches', async (t) => {
  const { root, metaRoot, runtime, botId, rpc, createItem, submitReview } = await createFixture(t);
  const knownRepo = path.join(root, 'known-repo');
  const unknownRepo = path.join(root, 'unknown-repo');
  const ordinaryDir = path.join(root, 'ordinary-dir');
  initGitRepo(knownRepo);
  initGitRepo(unknownRepo);
  fs.mkdirSync(ordinaryDir, { recursive: true });
  fs.writeFileSync(path.join(ordinaryDir, 'important.txt'), 'preserve\n', 'utf8');

  const repoSubdir = path.join(knownRepo, 'src');
  fs.mkdirSync(repoSubdir, { recursive: true });
  fs.writeFileSync(path.join(repoSubdir, 'app.js'), 'export const ok = true;\n', 'utf8');

  gitSync(knownRepo, ['checkout', '-b', 'keep-branch']);
  fs.writeFileSync(path.join(knownRepo, 'branch-file.txt'), 'keep\n', 'utf8');
  gitSync(knownRepo, ['add', 'branch-file.txt']);
  gitSync(knownRepo, ['commit', '-m', 'keep branch commit']);
  gitSync(knownRepo, ['checkout', 'main']);

  // Seed a tracked worktree so knownRepo is registered in bot_worktrees
  const manager = createGitWorktreeManager();
  const managedWt = path.join(metaRoot, 'worktrees', 'dsp-tracked');
  const prep = await manager.prepare({ repoPath: knownRepo, worktreePath: managedWt, dispatchId: 'dsp-tracked' });
  runtime.workStore.upsertWorktreeRecord({
    dispatchId: 'dsp-tracked',
    botId,
    repoRoot: knownRepo,
    worktreePath: prep.worktreePath,
    branchName: prep.branchName,
    baseSha: prep.baseCommit,
    status: 'retained',
  });

  // 1. Discard unmanaged ordinary directory -> invalid_worktree_boundary, directory intact
  await assert.rejects(
    () => rpc['bots.work.discard']({ worktreePath: ordinaryDir }),
    { code: 'invalid_worktree_boundary' },
  );
  assert.equal(fs.existsSync(path.join(ordinaryDir, 'important.txt')), true);

  // 2. Discard main repository subdirectory -> invalid_worktree_boundary, directory intact
  await assert.rejects(
    () => rpc['bots.work.discard']({ repoPath: knownRepo, worktreePath: repoSubdir }),
    { code: 'invalid_worktree_boundary' },
  );
  assert.equal(fs.existsSync(path.join(repoSubdir, 'app.js')), true);

  // 3. Only repoPath + branchName (no tracked record) -> branch remains intact
  await rpc['bots.work.discard']({ repoPath: knownRepo, branchName: 'keep-branch' });
  const refCheck = gitSync(knownRepo, ['rev-parse', '--verify', 'refs/heads/keep-branch']);
  assert.match(refCheck, /^[0-9a-f]{40}$/i);

  // 4. Diff or merge an unregistered repository -> rejected with invalid_worktree_boundary
  fs.writeFileSync(path.join(unknownRepo, 'secret.txt'), 'unregistered\n', 'utf8');
  await assert.rejects(
    () => rpc['bots.work.diff']({ repoPath: unknownRepo }),
    { code: 'invalid_worktree_boundary' },
  );
  await assert.rejects(
    () => rpc['bots.work.merge']({ repoPath: unknownRepo, sourceRef: 'HEAD' }),
    { code: 'invalid_worktree_boundary' },
  );

  // 5. Mismatched path, repo, or branch against tracked record -> rejected, both dirs and review state intact
  const uid = createItem('Tracked mismatch check');
  const review = submitReview(uid, { note: 'Pending report review' });
  const otherDir = path.join(metaRoot, 'worktrees', 'other-dir');
  fs.mkdirSync(otherDir, { recursive: true });
  await assert.rejects(
    () => rpc['bots.work.discard']({ dispatchId: 'dsp-tracked', itemUid: uid, worktreePath: otherDir }),
    { code: 'invalid_worktree_boundary' },
  );
  await assert.rejects(
    () => rpc['bots.work.discard']({ dispatchId: 'dsp-tracked', itemUid: uid, repoPath: unknownRepo }),
    { code: 'invalid_worktree_boundary' },
  );
  await assert.rejects(
    () => rpc['bots.work.discard']({ dispatchId: 'dsp-tracked', itemUid: uid, branchName: 'keep-branch' }),
    { code: 'invalid_worktree_boundary' },
  );
  assert.equal(fs.existsSync(managedWt), true);
  assert.equal(fs.existsSync(otherDir), true);
  assert.equal(runtime.itemsStore.getReview(review.reviewUid).phase, 'pending');

  // 6. Symlink inside managed worktrees directory pointing outside -> rejected, target intact
  const symlinkInside = path.join(metaRoot, 'worktrees', 'symlink-escape');
  fs.symlinkSync(ordinaryDir, symlinkInside, 'dir');
  await assert.rejects(
    () => rpc['bots.work.discard']({ worktreePath: symlinkInside }),
    { code: 'invalid_worktree_boundary' },
  );
  assert.equal(fs.existsSync(path.join(ordinaryDir, 'important.txt')), true);
});

test('tracked bot and subagent worktrees support normal diff, merge, discard, and partial-failure retry recovery', async (t) => {
  const { root, metaRoot, runtime, botId, rpc } = await createFixture(t);
  const repoDir = path.join(root, 'repo');
  initGitRepo(repoDir);
  const manager = createGitWorktreeManager();

  // Normal Git-registered worktree diff + merge
  const wtMerge = path.join(metaRoot, 'worktrees', 'dsp-merge-ok');
  const prepMerge = await manager.prepare({ repoPath: repoDir, worktreePath: wtMerge, dispatchId: 'dsp-merge-ok' });
  fs.writeFileSync(path.join(wtMerge, 'merged.txt'), 'ok\n', 'utf8');
  gitSync(wtMerge, ['add', 'merged.txt']);
  gitSync(wtMerge, ['commit', '-m', 'merge ok']);
  runtime.workStore.upsertWorktreeRecord({
    dispatchId: 'dsp-merge-ok',
    botId,
    repoRoot: repoDir,
    worktreePath: prepMerge.worktreePath,
    branchName: prepMerge.branchName,
    baseSha: prepMerge.baseCommit,
    status: 'retained',
  });
  const diffRes = await rpc['bots.work.diff']({ dispatchId: 'dsp-merge-ok', targetRef: 'main' });
  assert.equal(diffRes.ok, true);
  assert.equal(diffRes.hasChanges, true);
  const mergeRes = await rpc['bots.work.merge']({ dispatchId: 'dsp-merge-ok', targetRef: 'main' });
  assert.equal(mergeRes.ok, true);
  assert.equal(fs.existsSync(path.join(repoDir, 'merged.txt')), true);
  assert.equal(fs.existsSync(wtMerge), false);

  // Tracked subagent worktree discard cleans directory and marks cleaned
  const subagentWt = path.join(repoDir, '.agents', 'worktrees', 'sub-discard');
  const prepSub = await manager.prepare({ repoPath: repoDir, worktreePath: subagentWt, dispatchId: 'sub-discard' });
  runtime.workStore.upsertWorktreeRecord({
    dispatchId: 'sub-discard',
    botId,
    repoRoot: repoDir,
    worktreePath: prepSub.worktreePath,
    branchName: prepSub.branchName,
    baseSha: prepSub.baseCommit,
    status: 'retained',
  });
  const subDiscard = await rpc['bots.work.discard']({ dispatchId: 'sub-discard' });
  assert.equal(subDiscard.ok, true);
  assert.equal(fs.existsSync(subagentWt), false);
  assert.equal(runtime.workStore.getWorktreeRecord('sub-discard').status, 'cleaned');

  // Partial failure after Git unregistration: first cleanup fails -> cleanup_pending, retry succeeds
  // Test both a Bot worktree (<metaRoot>/worktrees/...) and a subagent worktree (<repo>/.agents/worktrees/...)
  for (const [id, wtPath] of [
    ['dsp-retry-bot', path.join(metaRoot, 'worktrees', 'dsp-retry-bot')],
    ['dsp-retry-sub', path.join(repoDir, '.agents', 'worktrees', 'dsp-retry-sub')],
  ]) {
    const prepRetry = await manager.prepare({ repoPath: repoDir, worktreePath: wtPath, dispatchId: id });
    runtime.workStore.upsertWorktreeRecord({
      dispatchId: id,
      botId,
      repoRoot: repoDir,
      worktreePath: prepRetry.worktreePath,
      branchName: prepRetry.branchName,
      baseSha: prepRetry.baseCommit,
      status: 'retained',
    });

    // Simulate Git unregistering the worktree metadata while leaving directory behind
    const wtMetaDir = path.join(repoDir, '.git', 'worktrees', path.basename(wtPath));
    fs.rmSync(wtMetaDir, { recursive: true, force: true });

    let shouldFail = true;
    const flakyGitManager = createGitWorktreeManager({
      removeDir: async (target) => {
        if (shouldFail) throw new Error('EBUSY: directory locked');
        await fs.promises.rm(target, { recursive: true, force: true });
      },
    });
    const retryRunner = createWorktreeRunner({
      metaRoot,
      workStore: runtime.workStore,
      gitManager: flakyGitManager,
    });

    const firstAttempt = await retryRunner.cleanupWorktree(id);
    assert.equal(firstAttempt.ok, false);
    assert.equal(firstAttempt.retryable, true);
    assert.equal(runtime.workStore.getWorktreeRecord(id).status, 'cleanup_pending');
    assert.equal(fs.existsSync(wtPath), true);

    shouldFail = false;
    const retries = await retryRunner.retryPendingCleanups();
    const retryRes = retries.find((r) => r.dispatchId === id);
    assert.equal(retryRes?.ok, true);
    assert.equal(fs.existsSync(wtPath), false);
    assert.equal(runtime.workStore.getWorktreeRecord(id).status, 'cleaned');
  }
});

test('residuals inside managed worktree root clean up cleanly after main repository deletion', async (t) => {
  const { root, metaRoot, runtime, botId, rpc } = await createFixture(t);
  const repoDir = path.join(root, 'ephemeral-repo');
  initGitRepo(repoDir);
  const manager = createGitWorktreeManager();

  // Tracked residual
  const trackedWt = path.join(metaRoot, 'worktrees', 'dsp-deleted-repo');
  const prepTracked = await manager.prepare({ repoPath: repoDir, worktreePath: trackedWt, dispatchId: 'dsp-deleted-repo' });
  runtime.workStore.upsertWorktreeRecord({
    dispatchId: 'dsp-deleted-repo',
    botId,
    repoRoot: repoDir,
    worktreePath: prepTracked.worktreePath,
    branchName: prepTracked.branchName,
    baseSha: prepTracked.baseCommit,
    status: 'retained',
  });

  // Untracked residual inside <metaRoot>/worktrees
  const untrackedWt = path.join(metaRoot, 'worktrees', 'untracked-residual');
  await manager.prepare({ repoPath: repoDir, worktreePath: untrackedWt, dispatchId: 'untracked-residual' });

  // Delete main repository
  fs.rmSync(repoDir, { recursive: true, force: true });
  assert.equal(fs.existsSync(repoDir), false);

  // Tracked residual -> directory removed, DB status becomes cleaned
  const trackedRes = await rpc['bots.work.discard']({ dispatchId: 'dsp-deleted-repo' });
  assert.equal(trackedRes.ok, true);
  assert.equal(trackedRes.cleanup?.ok, true);
  assert.equal(fs.existsSync(trackedWt), false);
  assert.equal(runtime.workStore.getWorktreeRecord('dsp-deleted-repo').status, 'cleaned');

  // Untracked residual inside <metaRoot>/worktrees -> cleaned up
  const untrackedRes = await rpc['bots.work.discard']({ worktreePath: untrackedWt });
  assert.equal(untrackedRes.ok, true);
  assert.equal(untrackedRes.cleanup?.ok, true);
  assert.equal(fs.existsSync(untrackedWt), false);
});
