import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { openBotsDatabase } from '../lib/bots/db.js';
import { createGroupsStore } from '../lib/bots/groups-store.js';
import { createCoordinatorPlanGate, validatePlanSteps } from '../lib/bots/groups-plan-gate.js';
import { runDagBounded } from '../lib/bots/groups-plan-runner.js';

test('validatePlanSteps preserves versioned ExecutionSpec and rejects unauthorized freeform verifyCmd', () => {
  const valid = validatePlanSteps({
    steps: [
      {
        stepId: 's1',
        botId: 'b1',
        task: 'Write code and test',
        workerAgent: 'codex',
        workerRuntime: 'acp',
        workerLabel: 'Codex',
        verifyProfileId: 'npm-test',
        into: 'new-worktree',
        doneMeans: 'All tests pass',
      },
    ],
    coordinatorBotId: 'b0',
    memberBotIds: ['b0', 'b1', 'b2'],
  });

  assert.equal(valid.length, 1);
  assert.equal(valid[0].workerAgent, 'codex');
  assert.equal(valid[0].workerRuntime, 'acp');
  assert.equal(valid[0].workerLabel, 'Codex');
  assert.equal(valid[0].verifyProfileId, 'npm-test');
  assert.equal(valid[0].into, 'new-worktree');
  assert.equal(valid[0].doneMeans, 'All tests pass');
  assert.equal(valid[0].executionSpec.version, 1);

  assert.throws(
    () => validatePlanSteps({
      steps: [
        {
          stepId: 's2',
          botId: 'b1',
          task: 'Injected shell verify',
          verifyCmd: 'rm -rf /tmp/x',
        },
      ],
      coordinatorBotId: 'b0',
      memberBotIds: ['b0', 'b1', 'b2'],
    }),
    (err) => err?.code === 'unauthorized_verify_cmd',
  );
});

test('runDagBounded never marks failed/stopped/unverified steps completed and records explicit downstream block reasons', async () => {
  const ran = [];

  // 1. Upstream failed -> downstream blocked with upstream_failed
  const stepsFail = [
    { stepId: 'a', dependsOn: [] },
    { stepId: 'b', dependsOn: ['a'] },
    { stepId: 'c', dependsOn: [] },
  ];
  const outFail = await runDagBounded(stepsFail, 2, async (step) => {
    ran.push(step.stepId);
    if (step.stepId === 'a') return { status: 'failed', reason: 'build_error' };
    return { status: 'succeeded' };
  });

  assert.equal(outFail.outcome, 'blocked');
  assert.equal(outFail.completedIds.has('a'), false);
  assert.equal(outFail.completedIds.has('c'), true);
  assert.equal(ran.includes('b'), false, 'downstream step must not run when upstream failed');
  const blockedB = outFail.blockedSteps.find((x) => x.stepId === 'b');
  assert.ok(blockedB);
  assert.equal(blockedB.reason, 'upstream_failed');
  assert.equal(blockedB.blockedBy, 'a');

  // 2. Upstream stopped -> downstream blocked with upstream_stopped
  const outStop = await runDagBounded(
    [{ stepId: 's1', dependsOn: [] }, { stepId: 's2', dependsOn: ['s1'] }],
    2,
    async () => ({ status: 'stopped', reason: 'user_stopped' }),
  );
  assert.equal(outStop.outcome, 'blocked');
  assert.equal(outStop.completedIds.has('s1'), false);
  const blockedS2 = outStop.blockedSteps.find((x) => x.stepId === 's2');
  assert.ok(blockedS2);
  assert.equal(blockedS2.reason, 'upstream_stopped');
  assert.equal(blockedS2.blockedBy, 's1');

  // 3. Upstream requires verifyProfileId but lacks passed verification evidence -> blocked with verification_evidence_missing
  const outVerify = await runDagBounded(
    [
      { stepId: 'v1', dependsOn: [], verifyProfileId: 'npm-test' },
      { stepId: 'v2', dependsOn: ['v1'] },
    ],
    2,
    async () => ({ status: 'succeeded', verifyStatus: 'missing', evidenceSatisfied: false }),
  );
  assert.equal(outVerify.outcome, 'blocked');
  assert.equal(outVerify.completedIds.has('v1'), false);
  const blockedV2 = outVerify.blockedSteps.find((x) => x.stepId === 'v2');
  assert.ok(blockedV2);
  assert.equal(blockedV2.reason, 'verification_evidence_missing');
  assert.equal(blockedV2.blockedBy, 'v1');
});

test('coordinator plan runner routes coding-worker steps to submitExecution and rejects stale planRevision callbacks', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'whale-plan-gate-'));
  const dshHome = path.join(root, 'dsh');
  const workDir = path.join(root, 'repo');
  fs.mkdirSync(workDir, { recursive: true });

  const dbHandle = openBotsDatabase({ dshHome });
  t.after(() => {
    dbHandle.close();
    fs.rmSync(root, { recursive: true, force: true });
  });
  const { db, bots: botsStore } = dbHandle;
  const groupsStore = createGroupsStore(db);

  const coord = botsStore.insertBot({ id: 'bot-coord', name: 'Coord', folder: 'coord' });
  const coder = botsStore.insertBot({ id: 'bot-coder', name: 'Coder', folder: 'coder' });
  const group = groupsStore.createGroup({
    name: 'Dev Room',
    botIds: [coord.id, coder.id],
    coordinatorBotId: coord.id,
  });

  const submittedSpecs = [];
  const fakeExecutionEngine = {
    async submitExecution(spec) {
      submittedSpecs.push(spec);
      return {
        ok: true,
        passed: true,
        state: 'succeeded',
        executionId: 'exec-plan-1',
        exitCode: 0,
        verify: { ok: true, exitCode: 0 },
        receipt: {
          version: 1,
          executionId: 'exec-plan-1',
          verifyStatus: 'passed',
          summary: 'Verified via executionEngine',
        },
      };
    },
  };

  const gate = createCoordinatorPlanGate({
    dshHome,
    botsStore,
    groupsStore,
    eventBus: { emit() {} },
    executionEngine: fakeExecutionEngine,
    ensureMemberSession: async (_g, bot) => `sess-${bot.id}`,
    driveMemberReply: async () => ({ status: 'done', reply: 'Coordinator final summary' }),
    enrichGroup: (g) => g,
    isRunning: () => false,
    formatImageLines: () => '',
  });

  const msgId = 'msg-plan-1';
  const op1 = `gplan:${group.id}:${msgId}:r1:s1`;
  groupsStore.appendMessage(group.id, {
    id: msgId,
    rootRequestId: msgId,
    threadId: 'main',
    author: { kind: 'owner' },
    authorName: 'Owner',
    text: 'Ship feature',
    targetBotIds: [coord.id, coder.id],
    turns: [],
    planGate: {
      status: 'awaiting_approval',
      coordinatorBotId: coord.id,
      coordinatorBotName: coord.name,
      planRevision: 1,
      planText: 'Step 1: implement and verify',
      steps: [
        {
          stepId: 's1',
          operationId: op1,
          botId: coder.id,
          botName: coder.name,
          task: 'Implement module and run npm-test',
          workerAgent: 'codex',
          workerRuntime: 'acp',
          workerLabel: 'Codex',
          verifyProfileId: 'npm-test',
          cwd: workDir,
          into: 'new-worktree',
          depth: 1,
          dependsOn: [],
          status: 'pending',
          attemptEpoch: 1,
        },
      ],
    },
  });

  // Approve and execute -> step s1 must route through executionEngine.submitExecution
  const approved = await gate.approveGroupPlan({
    groupId: group.id,
    messageId: msgId,
    planRevision: 1,
    action: 'approve',
    waitForCompletion: true,
  });
  assert.ok(approved.message);
  assert.equal(submittedSpecs.length, 1);
  assert.equal(submittedSpecs[0].verifyProfileId, 'npm-test');
  assert.equal(submittedSpecs[0].workerAgent, 'codex');
  assert.equal(submittedSpecs[0].cwd, workDir);

  // Now simulate planRevision advancing to 2 and a stale revision=1 callback arriving late
  groupsStore.updateMessage(msgId, {
    planGate: {
      ...gate.findGroupMessage(group.id, msgId, 'main').message.planGate,
      planRevision: 2,
      status: 'executing',
      steps: [
        {
          stepId: 's1',
          operationId: op1,
          botId: coder.id,
          botName: coder.name,
          task: 'New revision task',
          status: 'running',
          attemptEpoch: 2,
          reply: null,
          error: null,
        },
      ],
    },
  });

  const staleRevWrite = gate.recordPlanStepResult({
    messageId: msgId,
    planRevision: 1,
    operationId: op1,
    stepId: 's1',
    attemptEpoch: 1,
    result: { botId: coder.id, status: 'failed', error: 'stale_revision_callback' },
  });
  assert.equal(staleRevWrite.applied, false);
  assert.equal(staleRevWrite.reason, 'stale_plan_revision');

  const staleEpochWrite = gate.recordPlanStepResult({
    messageId: msgId,
    planRevision: 2,
    operationId: op1,
    stepId: 's1',
    attemptEpoch: 1,
    result: { botId: coder.id, status: 'failed', error: 'stale_epoch_callback' },
  });
  assert.equal(staleEpochWrite.applied, false);
  assert.equal(staleEpochWrite.reason, 'stale_attempt_epoch');

  const afterMsg = gate.findGroupMessage(group.id, msgId, 'main').message;
  assert.equal(afterMsg.planGate.steps[0].status, 'running');
  assert.equal(afterMsg.planGate.steps[0].error, null);
});
