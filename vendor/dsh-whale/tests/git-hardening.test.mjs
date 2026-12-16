import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { defaultResolveTargetOid } from '../lib/bots/db-startup.js';
import { resolveGitTreeOidAsync, resolveGitTreeOidSync } from '../lib/bots/items-helpers.js';
import { holdCandidate, holdCandidateAsync } from '../lib/bots/review-delivery.js';
import { detectGitRepository, inspectWorktreeDirectory } from '../lib/bots/worktree-runner.js';
import { sweepSettledWorktrees } from '../lib/bots/worktree-sweep.js';

/** @param {string} cwd @param {string[]} args */
function rawGit(cwd, args) {
  return execFileSync('git', args, { cwd, encoding: 'utf8', stdio: 'pipe', windowsHide: true }).trim();
}

/**
 * Create a local Git repository armed with inert `core.fsmonitor` and
 * `core.hooksPath` + `reference-transaction` hooks that touch marker files if triggered.
 * @param {string} root
 */
function createArmedUntrustedRepo(root) {
  const repoDir = path.join(root, 'repo');
  const fsmonitorMarker = path.join(root, 'fsmonitor-triggered');
  const hookMarker = path.join(root, 'hook-triggered');
  const hooksDir = path.join(repoDir, '.git', 'hooks');
  fs.mkdirSync(repoDir, { recursive: true });

  rawGit(repoDir, ['init', '-b', 'main']);
  rawGit(repoDir, ['config', 'user.name', 'Hardening Test']);
  rawGit(repoDir, ['config', 'user.email', 'hardening@example.com']);
  fs.writeFileSync(path.join(repoDir, 'file.txt'), 'initial\n', 'utf8');
  rawGit(repoDir, ['add', 'file.txt']);
  rawGit(repoDir, ['commit', '-m', 'base']);
  const baseSha = rawGit(repoDir, ['rev-parse', 'HEAD']);

  fs.writeFileSync(path.join(repoDir, 'file.txt'), 'updated\n', 'utf8');
  rawGit(repoDir, ['add', 'file.txt']);
  rawGit(repoDir, ['commit', '-m', 'candidate']);
  const candidateOid = rawGit(repoDir, ['rev-parse', 'HEAD']);

  const fsmonitorScript = path.join(root, 'fsmonitor-trap.cjs');
  fs.writeFileSync(
    fsmonitorScript,
    `require('node:fs').writeFileSync(${JSON.stringify(fsmonitorMarker)}, 'triggered\\n');\nprocess.exit(1);\n`,
    'utf8',
  );
  const nodeCmd = `${JSON.stringify(process.execPath)} ${JSON.stringify(fsmonitorScript)}`;
  rawGit(repoDir, ['config', 'core.fsmonitor', nodeCmd]);

  fs.mkdirSync(hooksDir, { recursive: true });
  const hookPath = path.join(hooksDir, 'reference-transaction');
  if (process.platform === 'win32') {
    fs.writeFileSync(
      hookPath,
      `#!/bin/sh\n${nodeCmd}\n`,
      'utf8',
    );
  } else {
    fs.writeFileSync(
      hookPath,
      `#!/bin/sh\nprintf triggered > ${JSON.stringify(hookMarker)}\nexit 0\n`,
      'utf8',
    );
    fs.chmodSync(hookPath, 0o755);
  }
  rawGit(repoDir, ['config', 'core.hooksPath', hooksDir]);

  return { repoDir, baseSha, candidateOid, fsmonitorMarker, hookMarker };
}

test('dsh-whale Git wrappers disable core.fsmonitor, core.hooksPath, and GIT_* env pollution across all 5 modules', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'whale-git-hardening-'));
  const prevGitDir = process.env.GIT_DIR;
  const prevGitConfigParams = process.env.GIT_CONFIG_PARAMETERS;
  t.after(() => {
    if (prevGitDir === undefined) delete process.env.GIT_DIR;
    else process.env.GIT_DIR = prevGitDir;
    if (prevGitConfigParams === undefined) delete process.env.GIT_CONFIG_PARAMETERS;
    else process.env.GIT_CONFIG_PARAMETERS = prevGitConfigParams;
    fs.rmSync(root, { recursive: true, force: true });
  });

  const { repoDir, baseSha, candidateOid, fsmonitorMarker, hookMarker } = createArmedUntrustedRepo(root);

  // Prepare a merged worktree before poisoning process.env for the sweep test
  const worktreesRoot = path.join(root, 'worktrees');
  const wtPath = path.join(worktreesRoot, 'disp-1');
  fs.mkdirSync(worktreesRoot, { recursive: true });
  rawGit(repoDir, ['-c', 'core.hooksPath=/dev/null', '-c', 'core.fsmonitor=false', 'worktree', 'add', '--detach', wtPath, baseSha]);

  // Poison inherited GIT_* env vars to verify sanitizeGitEnv() strips them.
  process.env.GIT_DIR = path.join(root, 'bogus-git-dir');
  process.env.GIT_CONFIG_PARAMETERS = "'core.fsmonitor=echo poisoned'";

  // 1. worktree-runner.js: detectGitRepository & inspectWorktreeDirectory
  const detected = await detectGitRepository(repoDir);
  assert.equal(detected.isGitRepo, true);
  assert.equal(detected.headSha, candidateOid);

  const inspected = await inspectWorktreeDirectory({ worktreePath: repoDir, repoRoot: repoDir, baseSha });
  assert.equal(inspected.exists, true);
  assert.equal(inspected.headSha, candidateOid);
  assert.equal(inspected.hasNewCommits, true);

  // 2. review-delivery.js: holdCandidate (sync) & holdCandidateAsync (update-ref triggers reference-transaction if unhardened)
  const syncReview = { reviewUid: 'rev-sync-1', frozenHeadOid: baseSha, candidateOid, targetKey: `${repoDir}::main` };
  holdCandidate(syncReview, true);
  holdCandidate(syncReview, false);

  const asyncReview = { reviewUid: 'rev-async-1', frozenHeadOid: baseSha, candidateOid, targetKey: `${repoDir}::main` };
  await holdCandidateAsync(asyncReview, true);
  await holdCandidateAsync(asyncReview, false);

  // 3. items-helpers.js: resolveGitTreeOidSync & resolveGitTreeOidAsync (+ --end-of-options flag injection guard)
  const syncTree = resolveGitTreeOidSync(repoDir, candidateOid);
  const asyncTree = await resolveGitTreeOidAsync(repoDir, candidateOid);
  assert.match(syncTree, /^[0-9a-f]{40,64}$/u);
  assert.equal(asyncTree, syncTree);
  assert.throws(() => resolveGitTreeOidSync(repoDir, '--all'), { code: 'invalid_argument' });
  await assert.rejects(() => resolveGitTreeOidAsync(repoDir, '--all'), { code: 'invalid_argument' });

  // 4. db-startup.js: defaultResolveTargetOid
  const startupProbe = defaultResolveTargetOid({ targetKey: `${repoDir}::main`, candidateOid: baseSha });
  assert.equal(startupProbe.resolved, true);
  assert.equal(startupProbe.actualOid, candidateOid);
  assert.equal(startupProbe.isAncestor, true);

  // 5. worktree-sweep.js: sweepSettledWorktrees against a merged worktree
  const sweepRes = await sweepSettledWorktrees({
    worktreesRoot,
    workStore: {
      listWork: () => [],
      getWorkByDispatch: () => ({ dispatchId: 'disp-1', closedAt: Date.now() - 1000 }),
      markWorktreeCleaned: () => {},
    },
    now: Date.now(),
  });
  assert.equal(sweepRes.removed.length, 1);
  assert.equal(sweepRes.removed[0].dispatchId, 'disp-1');

  // Neither core.fsmonitor nor reference-transaction hook may ever have executed.
  assert.equal(fs.existsSync(fsmonitorMarker), false, 'core.fsmonitor must never execute');
  assert.equal(fs.existsSync(hookMarker), false, 'reference-transaction hook must never execute');
});
