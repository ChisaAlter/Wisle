import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { createBotsRuntime } from '../lib/bots/runtime.js';
import { createExecutionEngine, validateExecutionSpec } from '../lib/bots/execution-engine.js';
import { createWorktreeRunner } from '../lib/bots/worktree-runner.js';

function makeTempDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function cleanupTempDir(dir) {
  fs.rmSync(dir, { recursive: true, force: true });
}

function initGitRepo(dir, { commit = true } = {}) {
  fs.mkdirSync(dir, { recursive: true });
  execFileSync('git', ['init', '-b', 'main'], { cwd: dir, stdio: 'pipe' });
  execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: dir, stdio: 'pipe' });
  execFileSync('git', ['config', 'user.name', 'Test User'], { cwd: dir, stdio: 'pipe' });
  if (commit) {
    fs.writeFileSync(path.join(dir, 'README.md'), '# demo\n', 'utf8');
    execFileSync('git', ['add', 'README.md'], { cwd: dir, stdio: 'pipe' });
    execFileSync('git', ['commit', '-m', 'init'], { cwd: dir, stdio: 'pipe' });
  }
}

test('validateExecutionSpec rejects unauthorized freeform verifyCmd and resolves allowlisted verifyProfileId', () => {
  assert.throws(
    () => validateExecutionSpec({
      botId: 'b1', parentSessionId: 's1', cwd: '/repo', prompt: 'fix bug',
      verifyCmd: 'node -e "process.exit(0)"',
    }),
    (err) => err?.code === 'unauthorized_verify_cmd',
  );

  const { spec, specDigest } = validateExecutionSpec({
    botId: 'b1', parentSessionId: 's1', cwd: '/repo', prompt: 'fix bug',
    verifyProfileId: 'node-version',
  });
  assert.equal(spec.version, 1);
  assert.equal(spec.verifyProfileId, 'node-version');
  assert.equal(spec.verifyCmd, 'node --version');
  assert.match(specDigest, /^sha256:[0-9a-f]{64}$/u);
});

test('prepareWorkerCwd fails closed on non-Git and unborn repositories when new-worktree is requested', async (t) => {
  const root = makeTempDir('whale-exec-git-');
  t.after(() => cleanupTempDir(root));
  const dshHome = path.join(root, 'dsh');
  const nonGit = path.join(root, 'plain-dir');
  const unbornGit = path.join(root, 'unborn-repo');
  fs.mkdirSync(nonGit, { recursive: true });
  initGitRepo(unbornGit, { commit: false });

  const runner = createWorktreeRunner({ metaRoot: path.join(dshHome, 'data', 'bots', '_meta'), dshHome });

  await assert.rejects(
    () => runner.prepareWorkerCwd({ botId: 'b1', cwd: nonGit, dispatchId: 'd-non-git', into: 'new-worktree' }),
    (err) => err?.code === 'NOT_A_GIT_REPO',
  );

  await assert.rejects(
    () => runner.prepareWorkerCwd({ botId: 'b1', cwd: unbornGit, dispatchId: 'd-unborn', into: 'new-worktree' }),
    (err) => err?.code === 'UNBORN_REPOSITORY',
  );
});

test('submitExecution enforces atomic idempotency, quota, immutable receipt, wake outbox, item activity refresh, and desktopTaskAdmission', async (t) => {
  const root = makeTempDir('whale-exec-engine-');
  const dshHome = path.join(root, 'dsh');
  const repoDir = path.join(root, 'repo');
  initGitRepo(repoDir, { commit: true });

  const registeredTasks = new Map();
  const unregisterCalls = [];
  const ctx = {
    get(name) {
      if (name === 'desktopTaskAdmission') {
        return {
          registerTask(taskId, meta) {
            registeredTasks.set(taskId, meta);
            return {
              taskId,
              unregister() {
                registeredTasks.delete(taskId);
                unregisterCalls.push(taskId);
              },
            };
          },
          unregisterTask(taskId) {
            registeredTasks.delete(taskId);
            unregisterCalls.push(taskId);
          },
        };
      }
      return undefined;
    },
  };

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
    cleanupTempDir(root);
  });

  const createdBot = await runtime.botsService.createBot({ name: 'Builder' });
  const bot = createdBot.bot ?? createdBot;
  const addedItem = runtime.itemsStore.add({
    ownerBotId: bot.id,
    chatId: 'sess-parent',
    source: { kind: 'chat', title: 'Build' },
    title: 'Implement feature X',
    status: 'working',
  }, { kind: 'bot', botId: bot.id, chatId: 'sess-parent' }, 1000);
  const itemUid = addedItem.item.uid;
  assert.equal(runtime.itemsStore.get(itemUid).lastActivityAt, 1000);

  const deliveredWakes = [];
  const engine = createExecutionEngine({
    runtime,
    maxConcurrency: 1,
    deliverWake: async (entry) => { deliveredWakes.push(entry); return true; },
  });

  // Gate first worker turn to verify concurrency quota & desktopTaskAdmission while running
  let releaseFirstTurn;
  const firstTurnDone = new Promise((resolve) => { releaseFirstTurn = resolve; });
  let sawAdmissionWhileRunning = false;

  const firstPromise = engine.submitExecution({
    dispatchId: 'disp-001',
    botId: bot.id,
    parentSessionId: 'sess-parent',
    cwd: repoDir,
    into: 'new-worktree',
    prompt: 'add feature file',
    verifyProfileId: 'node-version',
    itemUid,
    awaitCompletion: true,
  }, {
    awaitCompletion: true,
    runWorkerTurn: async ({ effectiveCwd }) => {
      sawAdmissionWhileRunning = registeredTasks.has('bot-exec:disp-001');
      fs.writeFileSync(path.join(effectiveCwd, 'feature.txt'), 'hello\n', 'utf8');
      await firstTurnDone;
      return { ok: true, reply: 'Implemented feature.txt' };
    },
  });

  // Wait until execution transitions to running
  for (let i = 0; i < 40; i += 1) {
    const cur = runtime.workStore.getExecutionByDispatch('disp-001');
    if (cur?.state === 'running') break;
    await new Promise((r) => setTimeout(r, 25));
  }

  // Same dispatchId -> idempotent reservation (does not fail quota)
  const dup = await engine.submitExecution({
    dispatchId: 'disp-001',
    botId: bot.id,
    parentSessionId: 'sess-parent',
    cwd: repoDir,
    into: 'new-worktree',
    prompt: 'add feature file',
    verifyProfileId: 'node-version',
    itemUid,
  });
  assert.equal(dup.idempotent, true);

  // Different dispatchId while quota (1/1) is occupied -> atomic quota rejection
  await assert.rejects(
    () => engine.submitExecution({
      dispatchId: 'disp-002',
      botId: bot.id,
      parentSessionId: 'sess-parent',
      cwd: repoDir,
      into: 'new-worktree',
      prompt: 'concurrent task',
    }),
    (err) => err?.code === 'worker_concurrency_exceeded',
  );

  // Release first turn and verify settlement
  releaseFirstTurn();
  const res = await firstPromise;
  assert.equal(sawAdmissionWhileRunning, true);
  assert.equal(registeredTasks.has('bot-exec:disp-001'), false);
  assert.ok(unregisterCalls.includes('bot-exec:disp-001'));
  assert.equal(res.passed, true);
  assert.equal(res.state, 'succeeded');
  assert.equal(res.receipt.executionId, res.executionId);
  assert.equal(res.receipt.attempt, 1);
  assert.equal(res.receipt.specDigest, res.specDigest);
  assert.ok(res.receipt.treeDigest);
  assert.equal(res.receipt.verifyStatus, 'passed');

  // Conditional settlement with stale attemptEpoch or wrong state must NOT overwrite settled execution
  const staleSettle = runtime.workStore.settleExecutionConditional({
    dispatchId: 'disp-001',
    attemptEpoch: 99,
    expectedState: ['running', 'verifying'],
    terminalState: 'failed',
    error: 'stale callback',
  });
  assert.equal(staleSettle.settled, false);
  assert.equal(runtime.workStore.getExecutionByDispatch('disp-001').state, 'succeeded');

  // Item receipt used `{ kind: 'orca', why: 'worker_settled' }`, preserved dispatchId in data, and refreshed lastActivityAt
  const updatedItem = runtime.itemsStore.get(itemUid);
  assert.ok(updatedItem.lastActivityAt > 1000, 'worker receipt must refresh item lastActivityAt');
  const evRes = runtime.itemsStore.events(itemUid);
  const events = Array.isArray(evRes) ? evRes : (evRes?.events ?? []);
  const receiptEv = events.find((ev) => ev.actor?.kind === 'orca' && ev.actor?.why === 'worker_settled');
  assert.ok(receiptEv, 'expected worker_settled system actor event');
  assert.equal(receiptEv.data?.dispatchId, 'disp-001');
  assert.equal(receiptEv.data?.executionId, res.executionId);
  assert.equal(receiptEv.data?.receipt?.specDigest, res.specDigest);

  // The synchronous caller already owns this receipt.
  await engine.drainWakeOutbox();
  assert.equal(deliveredWakes.length, 0);
  assert.deepEqual(runtime.workStore.listWakeOutbox({ status: null }), []);

  // Quota is now released; submitting a second execution succeeds (and tests createTrackingItem when no itemUid)
  const second = await engine.submitExecution({
    dispatchId: 'disp-002',
    botId: bot.id,
    parentSessionId: 'sess-parent',
    cwd: repoDir,
    into: 'direct',
    prompt: 'quick direct check',
    createTrackingItem: true,
    awaitCompletion: true,
  }, {
    awaitCompletion: true,
    runWorkerTurn: async () => ({ ok: true, reply: 'done' }),
  });
  assert.equal(second.passed, true);
  assert.equal(second.isolatedWorktree, false);
});

test('cleanupWorktree failure persists cleanup_pending in DB and retryPendingCleanups recovers', async (t) => {
  const root = makeTempDir('whale-exec-cleanup-');
  const dshHome = path.join(root, 'dsh');
  const repoDir = path.join(root, 'repo');
  initGitRepo(repoDir, { commit: true });

  const runtime = createBotsRuntime({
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
    cleanupTempDir(root);
  });

  let failFirstRemove = true;
  const runner = createWorktreeRunner({
    metaRoot: path.join(dshHome, 'data', 'bots', '_meta'),
    dshHome,
    workStore: runtime.workStore,
    gitManager: {
      async prepare({ repoPath, worktreePath, branchName }) {
        fs.mkdirSync(worktreePath, { recursive: true });
        return { repoRoot: repoPath, worktreePath, branchName, baseCommit: 'abc123' };
      },
      async reclaim({ worktreePath }) {
        if (failFirstRemove) {
          failFirstRemove = false;
          throw new Error('EBUSY: worktree locked');
        }
        fs.rmSync(worktreePath, { recursive: true, force: true });
        return { ok: true, removed: true };
      },
    },
  });

  await runner.prepareWorkerCwd({ botId: 'b1', cwd: repoDir, dispatchId: 'disp-lock', into: 'new-worktree' });
  const failedCleanup = await runner.cleanupWorktree('disp-lock');
  assert.equal(failedCleanup.ok, false);
  assert.equal(failedCleanup.retryable, true);

  const pendingRow = runtime.workStore.getWorktreeRecord('disp-lock');
  assert.equal(pendingRow.status, 'cleanup_pending');
  assert.match(pendingRow.cleanupError, /EBUSY/u);

  const retried = await runner.retryPendingCleanups();
  assert.deepEqual(retried.filter((r) => r.removed).map((r) => r.dispatchId), ['disp-lock']);
  assert.equal(runtime.workStore.getWorktreeRecord('disp-lock').status, 'cleaned');
});

test('startRecovery settles orphaned running executions after host restart, releases quota, and allows new dispatch', async (t) => {
  const root = makeTempDir('whale-exec-orphan-');
  const dshHome = path.join(root, 'dsh');
  const repoDir = path.join(root, 'repo');
  initGitRepo(repoDir, { commit: true });

  // Simulate host 1 crashing while `disp-orphan` is actively running
  const rt1 = createBotsRuntime({
    dshHome,
    allowLegacyMigration: false,
    enableSchedulers: false,
    enableFolderWatcher: false,
    autoRecovery: false,
    _skipImActionBinding: true,
    installAgentPermissionSync: false,
  });
  const createdBot = await rt1.botsService.createBot({ name: 'RestartBot' });
  const bot = createdBot.bot ?? createdBot;
  const itemRes = rt1.itemsStore.add({
    ownerBotId: bot.id,
    chatId: 'sess-parent',
    source: { kind: 'chat', title: 'Orphaned task' },
    title: 'Long task before crash',
    status: 'working',
  }, { kind: 'bot', botId: bot.id, chatId: 'sess-parent' }, 1000);
  const itemUid = itemRes.item.uid;

  rt1.workStore.reserveExecutionAtomic({
    dispatchId: 'disp-orphan',
    botId: bot.id,
    parentSessionId: 'sess-parent',
    itemUid,
    specDigest: 'sha256:orphan-digest',
    spec: { version: 1, prompt: 'crashed task' },
    cwd: repoDir,
    originalCwd: repoDir,
    isolatedWorktree: true,
    worktreePath: path.join(dshHome, 'data', 'bots', '_meta', 'worktrees', 'disp-orphan'),
    branchName: 'bot/disp-orphan',
    maxConcurrency: 1,
  });
  rt1.workStore.transitionExecutionState({
    dispatchId: 'disp-orphan',
    attemptEpoch: 1,
    expectedState: 'queued',
    nextState: 'running',
  });
  rt1.workStore.upsertWorktreeRecord({
    dispatchId: 'disp-orphan',
    botId: bot.id,
    repoRoot: repoDir,
    worktreePath: path.join(dshHome, 'data', 'bots', '_meta', 'worktrees', 'disp-orphan'),
    branchName: 'bot/disp-orphan',
    status: 'active',
  });
  rt1.close();

  // Simulate host 2 restarting on the same dshHome
  const rt2 = createBotsRuntime({
    dshHome,
    allowLegacyMigration: false,
    enableSchedulers: false,
    enableFolderWatcher: false,
    autoRecovery: false,
    _skipImActionBinding: true,
    installAgentPermissionSync: false,
  });
  t.after(() => {
    rt2.close();
    cleanupTempDir(root);
  });

  // Before recovery, the orphaned running execution still blocks concurrency=1
  const limitedEngine = createExecutionEngine({ runtime: rt2, maxConcurrency: 1 });
  await assert.rejects(
    () => limitedEngine.submitExecution({
      dispatchId: 'disp-new-before-recovery',
      botId: bot.id,
      parentSessionId: 'sess-parent',
      cwd: repoDir,
      into: 'direct',
      prompt: 'should be blocked before recovery',
    }),
    (err) => err?.code === 'worker_concurrency_exceeded',
  );

  // Run startup recovery -> settles orphaned execution, frees quota, marks worktree, records receipt & wake
  const recovery = await rt2.startRecovery();
  assert.equal(recovery.ok, true);
  assert.equal(recovery.orphanedExecutions.recoveredCount, 1);
  assert.deepEqual(recovery.orphanedExecutions.recoveredDispatchIds, ['disp-orphan']);

  const settledRow = rt2.workStore.getExecutionByDispatch('disp-orphan');
  assert.equal(settledRow.state, 'failed');
  assert.equal(settledRow.error, 'host_restarted');
  assert.equal(settledRow.receipt?.error, 'host_restarted');
  assert.equal(settledRow.receipt?.recovered, true);

  const closedWork = rt2.workStore.getWorkByDispatch('disp-orphan');
  assert.ok(closedWork.closedAt, 'associated bot_work row must be closed to release quota');
  assert.equal(rt2.workStore.getWorktreeRecord('disp-orphan').status, 'cleanup_pending');

  const evRes = rt2.itemsStore.events(itemUid);
  const events = Array.isArray(evRes) ? evRes : (evRes?.events ?? []);
  assert.ok(events.some((ev) => ev.actor?.kind === 'orca' && ev.actor?.why === 'worker_settled' && ev.data?.dispatchId === 'disp-orphan'));

  // Quota is now free: submitting a new execution with maxConcurrency=1 succeeds
  const afterRecovery = await limitedEngine.submitExecution({
    dispatchId: 'disp-after-restart',
    botId: bot.id,
    parentSessionId: 'sess-parent',
    cwd: repoDir,
    into: 'direct',
    prompt: 'fresh work after restart',
    awaitCompletion: true,
  }, {
    awaitCompletion: true,
    runWorkerTurn: async () => ({ ok: true, reply: 'fresh work succeeded' }),
  });
  assert.equal(afterRecovery.passed, true);
  assert.equal(afterRecovery.state, 'succeeded');
});
