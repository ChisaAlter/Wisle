import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { sweepSettledWorktrees } from '../lib/bots/worktree-sweep.js';

function makeTempLayout(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'whale-wt-sweep-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const repoRoot = path.join(root, 'repo');
  const gitDir = path.join(repoRoot, '.git');
  const worktreesRoot = path.join(root, '_meta', 'worktrees');
  fs.mkdirSync(gitDir, { recursive: true });
  fs.mkdirSync(worktreesRoot, { recursive: true });
  return { root, repoRoot, gitDir, worktreesRoot };
}

test('sweepSettledWorktrees fails closed on invalid windows, missing/unreadable dirs, missing stores, and active dispatches', async (t) => {
  const { root, repoRoot, gitDir, worktreesRoot } = makeTempLayout(t);

  // 1. Invalid sweep windows
  assert.deepEqual(
    await sweepSettledWorktrees({ worktreesRoot, now: Number.NaN }),
    { scanned: 0, removed: [], skipped: [{ reason: 'invalid_sweep_window' }] },
  );
  assert.deepEqual(
    await sweepSettledWorktrees({ worktreesRoot, now: 1000, settledMs: -1 }),
    { scanned: 0, removed: [], skipped: [{ reason: 'invalid_sweep_window' }] },
  );

  // 2. Missing worktrees dir
  assert.deepEqual(
    await sweepSettledWorktrees({ worktreesRoot: path.join(root, 'does-not-exist'), now: 1000 }),
    { scanned: 0, removed: [], skipped: [] },
  );

  // 3. Unreadable worktrees dir (file path triggers ENOTDIR on readdirSync)
  const notADir = path.join(root, 'not-a-dir');
  fs.writeFileSync(notADir, 'x', 'utf8');
  assert.deepEqual(
    await sweepSettledWorktrees({ worktreesRoot: notADir, now: 1000 }),
    { scanned: 0, removed: [], skipped: [{ reason: 'worktrees_dir_unreadable' }] },
  );

  // Create candidate worktree directories plus ignored hidden dir & symlink
  const activeWt = path.join(worktreesRoot, 'disp-active');
  const badLayoutWt = path.join(worktreesRoot, 'disp-bad-layout');
  const selfRootWt = path.join(worktreesRoot, 'disp-self-root');
  fs.mkdirSync(activeWt);
  fs.mkdirSync(badLayoutWt);
  fs.mkdirSync(selfRootWt);
  fs.mkdirSync(path.join(worktreesRoot, '.hidden'));
  fs.symlinkSync(repoRoot, path.join(worktreesRoot, 'disp-symlink'), process.platform === 'win32' ? 'junction' : 'dir');

  // 4. Missing both workStore and db -> work_store_unavailable
  const noStoreRes = await sweepSettledWorktrees({
    worktreesRoot,
    now: Date.now(),
    execGit: async () => { throw new Error('should not run git'); },
  });
  assert.equal(noStoreRes.scanned, 3);
  assert.equal(noStoreRes.removed.length, 0);
  assert.equal(noStoreRes.skipped.every((s) => s.reason === 'work_store_unavailable'), true);

  // 5. Active dispatch skipped, unsupported git layout and self-root boundary rejected
  const gitCalls = [];
  const res = await sweepSettledWorktrees({
    worktreesRoot,
    now: Date.now(),
    workStore: {
      listWork: () => [{ dispatchId: 'disp-active' }],
      getWorkByDispatch: () => null,
    },
    execGit: async (args, opts) => {
      gitCalls.push({ args, cwd: opts.cwd });
      if (args[0] === 'rev-parse' && args[1] === '--git-common-dir') {
        if (opts.cwd === badLayoutWt) return { stdout: '/tmp/not-dot-git\n' };
        if (opts.cwd === selfRootWt) return { stdout: path.join(selfRootWt, '.git') + '\n' };
        return { stdout: gitDir + '\n' };
      }
      throw new Error('unexpected git call');
    },
  });

  const reasonById = new Map(res.skipped.map((s) => [s.dispatchId, s.reason]));
  assert.equal(reasonById.get('disp-active'), 'active_work');
  assert.equal(reasonById.get('disp-bad-layout'), 'unsupported_git_layout');
  assert.equal(reasonById.get('disp-self-root'), 'repo_root_unknown');
  assert.equal(res.removed.length, 0);
  assert.equal(gitCalls.some((c) => c.cwd === activeWt), false);
});

test('sweepSettledWorktrees removes merged and closed-idle worktrees and fails closed on uncertain probes', async (t) => {
  const { repoRoot, gitDir, worktreesRoot } = makeTempLayout(t);
  const mergedWt = path.join(worktreesRoot, 'disp-merged');
  const closedIdleWt = path.join(worktreesRoot, 'disp-closed-idle');
  const uncertainWt = path.join(worktreesRoot, 'disp-uncertain');
  const dirtyRecentWt = path.join(worktreesRoot, 'disp-dirty-recent');
  for (const d of [mergedWt, closedIdleWt, uncertainWt, dirtyRecentWt]) fs.mkdirSync(d);

  // Backdate closedIdleWt so it exceeds settledMs
  const oldDate = new Date(Date.now() - 10 * 86_400_000);
  fs.utimesSync(closedIdleWt, oldDate, oldDate);

  const removedCommands = [];
  const activeWorktrees = new Map([
    ['disp-merged', { path: mergedWt }],
    ['disp-closed-idle', { path: closedIdleWt }],
  ]);

  const res = await sweepSettledWorktrees({
    worktreesRoot,
    now: Date.now(),
    settledMs: 2 * 86_400_000,
    activeWorktrees,
    workStore: {
      listWork: () => [],
      getWorkByDispatch: () => ({ closedAt: Date.now() - 1000 }),
    },
    itemsStore: {
      linksTo: (kind, ref) => {
        if (kind === 'dispatch' && ref === 'disp-closed-idle') return [{ uid: 'it-1', status: 'done' }];
        if (kind === 'dispatch' && ref === 'disp-dirty-recent') return [{ uid: 'it-2', status: 'needs_you' }];
        return [];
      },
    },
    execGit: async (args, opts) => {
      if (args[0] === 'rev-parse' && args[1] === '--git-common-dir') {
        return { stdout: `${gitDir}\n` };
      }
      if (args[0] === 'status' && args[1] === '--porcelain') {
        if (opts.cwd === closedIdleWt || opts.cwd === dirtyRecentWt) return { stdout: ' M file.js\n' };
        return { stdout: '' };
      }
      if (args[0] === 'rev-parse' && args[1] === 'HEAD') {
        if (opts.cwd === mergedWt) return { stdout: 'sha-merged\n' };
        if (opts.cwd === uncertainWt) return { stdout: 'sha-uncertain\n' };
        return { stdout: 'sha-other\n' };
      }
      if (args[0] === 'rev-parse' && args[1] === '--abbrev-ref') {
        return { stdout: 'worker/branch-1\n' };
      }
      if (args[0] === 'symbolic-ref') return { stdout: 'main\n' };
      if (args[0] === 'rev-parse' && args[1] === '--verify') return { stdout: 'sha-main\n' };
      if (args[0] === 'merge-base' && args[1] === '--is-ancestor') {
        if (args[2] === 'sha-merged') return { stdout: '' };
        if (args[2] === 'sha-uncertain') {
          const err = new Error('git fatal');
          err.code = 128;
          throw err;
        }
        const err = new Error('not ancestor');
        err.code = 1;
        throw err;
      }
      if (args[0] === 'worktree' && args[1] === 'remove') {
        removedCommands.push({ args, cwd: opts.cwd });
        return { stdout: '' };
      }
      if (args[0] === 'worktree' && args[1] === 'prune') return { stdout: '' };
      throw new Error(`unexpected git: ${args.join(' ')}`);
    },
  });

  assert.equal(res.scanned, 4);
  const removedMap = new Map(res.removed.map((r) => [r.dispatchId, r.reason]));
  assert.equal(removedMap.get('disp-merged'), 'merged_into_base');
  assert.equal(removedMap.get('disp-closed-idle'), 'closed_items_idle');
  assert.equal(activeWorktrees.size, 0);
  assert.equal(removedCommands.length, 2);
  assert.equal(removedCommands.every((c) => c.cwd === repoRoot), true);

  const skippedMap = new Map(res.skipped.map((s) => [s.dispatchId, s.reason]));
  assert.equal(skippedMap.get('disp-uncertain'), 'merge_probe_uncertain');
  assert.equal(skippedMap.get('disp-dirty-recent'), 'retained_unsettled_or_recent');
});
