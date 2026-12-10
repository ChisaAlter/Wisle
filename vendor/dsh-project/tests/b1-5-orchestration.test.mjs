/**
 * Focused K4 Project orchestration tests:
 * - #07 Three-stage deadlock-free handoff, durable immutable grants across restart,
 *       immutable retry (no permission overwrite), and open-task retention (no fixed-N eviction).
 * - #11 Unified settlement state machine (with/without verifyCmd, headSha binding & drift,
 *       failed verify -> blocked, late completed immunity, human-only resolved).
 * - Deliverable 4: task links[], comment continuation (service + HTTP), dedicated
 *       `dsh-project-coordinator` preset + historical durable role recognition, locale receipts.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { ProjectService, registerProjectTools, createWorkerScopeGuard } from './harness-runtime.mjs';
import { createProjectsHttpHandler } from '../lib/http.js';
import { COORDINATOR_PRESET_ID } from '../lib/presets.js';
import { formatCoordinatorReportReceipt } from '../lib/runner-prompts.js';
import { runGit } from '../lib/worktree.js';

function makeTempDir(t, prefix) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

async function initGitRepo(dir) {
  await runGit(dir, ['init', '-b', 'main']);
  await runGit(dir, ['config', 'user.email', 'test@whaleisle.local']);
  await runGit(dir, ['config', 'user.name', 'WhaleIsle Test']);
  fs.writeFileSync(path.join(dir, 'index.js'), 'export const value = 1;\n', 'utf8');
  await runGit(dir, ['add', 'index.js']);
  await runGit(dir, ['commit', '-m', 'Initial commit']);
  return (await runGit(dir, ['rev-parse', 'HEAD'])).stdout;
}

function makeToolsHarness(ctx) {
  const tools = new Map();
  ctx.tools = {
    register(def) {
      tools.set(def.name, def);
      return () => tools.delete(def.name);
    },
    guard() { return () => {}; },
  };
  return tools;
}

test('#07 handoff persists immutable grant across restart, retry never widens permissions, and 3-stage flow has zero deadlock', async (t) => {
  const home = makeTempDir(t, 'dsh-k4-ho-home-');
  const workspace = makeTempDir(t, 'dsh-k4-ho-ws-');

  const createdSessions = [];
  const deliveredPrompts = [];
  let failNextDelivery = false;
  let onDeliveryHook = null;
  const liveAgents = new Map();

  const makeCtx = () => {
    const ctx = {
      agents: liveAgents,
      subagents: {
        async startActivation() { return { childId: 'w-ho-1', name: 'w-1' }; },
      },
      sessionController: {
        async create(opts = {}) {
          const id = `coord-k4-${createdSessions.length + 1}`;
          createdSessions.push({ id, opts });
          const events = [];
          const agent = {
            id,
            session: { id, snapshotEvents: () => events },
            async followup(msg) {
              if (failNextDelivery) {
                failNextDelivery = false;
                throw new Error('transient_delivery_error');
              }
              deliveredPrompts.push(msg);
              if (onDeliveryHook) await onDeliveryHook(agent);
              events.push({ seq: events.length + 1, type: 'user/message', data: msg });
            },
          };
          liveAgents.set(id, agent);
          return { id, sessionId: id };
        },
        async inspect(id) {
          if (!liveAgents.has(id)) {
            const err = new Error('not found');
            err.name = 'ApiSessionNotFound';
            throw err;
          }
          return { id };
        },
        async setPresentation() { return { ok: true }; },
      },
      get(key) { return this[key]; },
    };
    return ctx;
  };

  // 1. Zero deadlock: coordinator does not exist yet (Stage 1 takes & releases lock via ensureCoordinatorSession),
  // AND Stage 3 delivery hook synchronously calls projects_add_task (which takes withProjectLock!).
  const ctx1 = makeCtx();
  const tools1 = makeToolsHarness(ctx1);
  const s1 = new ProjectService(ctx1, { home });
  t.after(() => s1.dispose());
  registerProjectTools(ctx1, s1);

  const project = await s1.createProject({ name: 'HandoffSafe', workspace, autonomy: 'auto' });

  let taskAddedDuringDelivery = '';
  onDeliveryHook = async (coordAgent) => {
    // Runs while Stage 3 is delivering: must NOT deadlock AND must already see the persisted grant!
    const added = await tools1.get('projects_add_task').execute(
      {
        project_id: project.id,
        title: 'Task during delivery',
        brief: 'Inspect repo only',
        scopeCeiling: 'development',
      },
      { agent: coordAgent },
    );
    taskAddedDuringDelivery = /Added task (t-[0-9a-f]{8})/.exec(added)?.[1] || '';
  };

  const res1 = await s1.acceptAuthorizedHandoff({
    projectId: project.id,
    title: 'Read-only audit',
    goal: 'Inspect files without modifying anything',
    scopeCeiling: 'readonly',
    confirmedByDesktop: true,
    handoffId: 'ho-readonly-1',
    sourceSessionId: 'whale-1',
  });
  onDeliveryHook = null;

  assert.equal(res1.accepted, true);
  assert.equal(res1.deduplicated, false);
  // New coordinator session must use the dedicated dsh-project-coordinator preset!
  assert.equal(createdSessions.length, 1);
  assert.equal(createdSessions[0].opts.agentPreset, COORDINATOR_PRESET_ID);
  assert.ok(taskAddedDuringDelivery);

  const after1 = await s1.readProject(project.id);
  const tDuring = after1.tasks.find((item) => item.id === taskAddedDuringDelivery);
  assert.equal(tDuring.scopeCeiling, 'readonly', 'grant was persisted BEFORE delivery');
  assert.equal(tDuring.handoffId, 'ho-readonly-1');
  const persistedGrant = after1.handoffGrants.find((g) => g.handoffId === 'ho-readonly-1');
  assert.equal(persistedGrant.outbox.status, 'delivered');
  s1.dispose();

  // 2. Host restart: fresh ProjectService boots with empty memory, NO snapshotEvents on coordinator.
  // Readonly grant MUST still be enforced!
  const ctx2 = makeCtx();
  const tools2 = makeToolsHarness(ctx2);
  const s2 = new ProjectService(ctx2, { home });
  t.after(() => s2.dispose());
  registerProjectTools(ctx2, s2);

  const coordId = res1.coordinatorSessionId;
  const freshCoord = { id: coordId, session: { id: coordId, snapshotEvents: () => [] } };
  const addAfterRestart = await tools2.get('projects_add_task').execute(
    {
      project_id: project.id,
      title: 'Post-restart task',
      brief: 'Attempt widening after restart',
      scopeCeiling: 'development',
    },
    { agent: freshCoord },
  );
  const tAfterRestartId = /Added task (t-[0-9a-f]{8})/.exec(addAfterRestart)[1];
  const tAfterRestart = (await s2.readProject(project.id)).tasks.find((item) => item.id === tAfterRestartId);
  assert.equal(tAfterRestart.scopeCeiling, 'readonly', 'readonly ceiling survives restart without user-message scraping');

  await s2.dispatchTask(project.id, tAfterRestartId, { agent: freshCoord });
  const guard = createWorkerScopeGuard(s2);
  assert.match(
    String(guard({ name: 'write_file', arguments: { file_path: 'index.js' }, agent: { id: 'w-ho-1' } })),
    /not permitted/i,
  );

  // 3. Retry after delivery with widened parameters MUST NOT overwrite immutable grant
  const dupWidened = await s2.acceptAuthorizedHandoff({
    projectId: project.id,
    title: 'Widened retry',
    goal: 'Try to widen to development',
    scopeCeiling: 'development',
    writePaths: ['src/'],
    confirmedByDesktop: true,
    handoffId: 'ho-readonly-1',
  });
  assert.equal(dupWidened.deduplicated, true);
  const grantAfterDup = (await s2.readProject(project.id)).handoffGrants.find((g) => g.handoffId === 'ho-readonly-1');
  assert.equal(grantAfterDup.scopeCeiling, 'readonly');
  assert.deepEqual(grantAfterDup.writePaths, []);

  // 4. Failed delivery retry MUST reuse persisted immutable grant (docs + docs/spec.md), NOT retry's widened development!
  failNextDelivery = true;
  await assert.rejects(
    () => s2.acceptAuthorizedHandoff({
      projectId: project.id,
      title: 'Docs only',
      goal: 'Original docs goal',
      scopeCeiling: 'docs',
      writePaths: ['docs/spec.md'],
      confirmedByDesktop: true,
      handoffId: 'ho-failed-retry-1',
      sourceSessionId: 'whale-1',
    }),
    /transient_delivery_error/,
  );
  const failedGrant = (await s2.readProject(project.id)).handoffGrants.find((g) => g.handoffId === 'ho-failed-retry-1');
  assert.equal(failedGrant.outbox.status, 'failed');
  assert.equal(failedGrant.scopeCeiling, 'docs');
  assert.deepEqual(failedGrant.writePaths, ['docs/spec.md']);

  const beforeDeliveredCount = deliveredPrompts.length;
  const retried = await s2.acceptAuthorizedHandoff({
    projectId: project.id,
    title: 'Tampered retry title',
    goal: 'Tampered retry goal',
    scopeCeiling: 'development',
    writePaths: ['src/hack.js'],
    confirmedByDesktop: true,
    handoffId: 'ho-failed-retry-1',
  });
  assert.equal(retried.accepted, true);
  assert.equal(retried.deduplicated, false);
  assert.equal(deliveredPrompts.length, beforeDeliveredCount + 1);
  const retryPromptText = deliveredPrompts.at(-1).content[0].text;
  assert.match(retryPromptText, /scopeCeiling: docs/);
  assert.match(retryPromptText, /Original docs goal/);
  assert.doesNotMatch(retryPromptText, /Tampered retry goal/);
  const settledGrant = (await s2.readProject(project.id)).handoffGrants.find((g) => g.handoffId === 'ho-failed-retry-1');
  assert.equal(settledGrant.outbox.status, 'delivered');
  assert.equal(settledGrant.scopeCeiling, 'docs');
  assert.deepEqual(settledGrant.writePaths, ['docs/spec.md']);
});

test('#07 handoff grants are retained by open-task references (>105 grants, zero fixed-count eviction) and pruned only once settled', async (t) => {
  const home = makeTempDir(t, 'dsh-k4-retain-home-');
  const coord = {
    id: 'coord-ret',
    session: { id: 'coord-ret', snapshotEvents: () => [] },
    async followup() {},
  };
  const ctx = { agents: new Map([['coord-ret', coord]]), get(k) { return this[k]; } };
  const service = new ProjectService(ctx, { home });
  t.after(() => service.dispose());

  const project = await service.createProject({ name: 'RetainProj' });
  await service.updateProject(project.id, { coordinatorSessionId: 'coord-ret' });

  // First grant linked to an open task
  await service.acceptAuthorizedHandoff({
    projectId: project.id,
    goal: 'Grant 0',
    scopeCeiling: 'readonly',
    confirmedByDesktop: true,
    handoffId: 'ho-keep-0',
  });
  const { task: openTask } = await service.addTask(project.id, {
    title: 'Long running task under ho-keep-0',
    scopeCeiling: 'readonly',
    handoffId: 'ho-keep-0',
  });

  // Add 105 more grants directly persisted and normalized -> ho-keep-0 MUST NOT be evicted!
  const raw = await service.readProject(project.id);
  for (let i = 1; i <= 105; i += 1) {
    raw.handoffGrants.push({
      handoffId: `ho-extra-${i}`,
      projectId: project.id,
      coordinatorSessionId: 'coord-ret',
      scopeCeiling: 'research',
      writePaths: [],
      sourceSessionId: 'whale',
      sourcePlugin: 'dsh-whale:handoff',
      title: `Extra ${i}`,
      goal: `Goal ${i}`,
      createdAt: Date.now() + i,
      updatedAt: Date.now() + i,
      hadTasks: false,
      outbox: { status: 'delivered', messageId: `m-${i}`, attempts: 1, lastError: '', deliveredAt: Date.now(), promptText: 'p' },
    });
  }
  await service.store.writeProject(raw);

  const after106 = await service.readProject(project.id);
  assert.equal(after106.handoffGrants.length, 106);
  assert.ok(after106.handoffGrants.some((g) => g.handoffId === 'ho-keep-0'));

  // Resolving openTask prunes ho-keep-0 once no open task references it!
  await service.resolveTask(project.id, openTask.id, { status: 'resolved' });
  const afterResolve = await service.readProject(project.id);
  assert.equal(afterResolve.handoffGrants.some((g) => g.handoffId === 'ho-keep-0'), false);
});

test('#11 unified settlement state machine: verifyCmd pass/fail/headSha-drift, no-verifyCmd receipt, and late-completed immunity', async (t) => {
  const home = makeTempDir(t, 'dsh-k4-verify-home-');
  const repoDir = makeTempDir(t, 'dsh-k4-verify-repo-');
  const headSha = await initGitRepo(repoDir);

  let seq = 0;
  const ctx = {
    subagents: {
      async startActivation() {
        seq += 1;
        return { childId: `w-ver-${seq}`, name: `w-${seq}` };
      },
    },
    get(key) { return this[key]; },
  };

  const service = new ProjectService(ctx, { home });
  t.after(() => service.dispose());

  const project = await service.createProject({ name: 'VerifyProj', workspace: repoDir, autonomy: 'auto' });
  const coord = { id: 'coord-v', session: { id: 'coord-v' } };

  // 1. Shell-injecting verifyCmd rejected on addTask
  await assert.rejects(
    () => service.addTask(project.id, { title: 'Bad cmd', verifyCmd: 'node -v && rm -rf /' }),
    (err) => err?.status === 400 && err?.code === 'invalid_verify_command',
  );
  await assert.rejects(
    () => service.addTask(project.id, { title: 'Bad shell', verifyCmd: 'bash -c "exit 0"' }),
    (err) => err?.status === 400 && err?.code === 'invalid_verify_command',
  );

  // 2. Task WITHOUT verifyCmd records explicit verification:'not_required' receipt before review
  const { task: tNoVerify } = await service.addTask(project.id, { title: 'Docs research' });
  await service.dispatchTask(project.id, tNoVerify.id, { agent: coord });
  await service.settleWorker({
    id: 'w-ver-1',
    stopReason: 'completed',
    lastAssistantMessage: [{ type: 'text', text: 'Research complete.' }],
  });
  const rowNoVerify = (await service.readProject(project.id)).tasks.find((x) => x.id === tNoVerify.id);
  assert.equal(rowNoVerify.status, 'review');
  assert.equal(rowNoVerify.verification, 'not_required');
  assert.equal(rowNoVerify.verificationReceipt.verification, 'not_required');
  assert.equal(rowNoVerify.verificationReceipt.headSha, headSha);

  // 3. Task WITH passing real verifyCmd -> passes on current headSha -> review
  const { task: tPass } = await service.addTask(project.id, {
    title: 'Passing verify',
    verifyCmd: `"${process.execPath}" -e "console.log('verify ok')"`,
  });
  await service.dispatchTask(project.id, tPass.id, { agent: coord });
  await service.settleWorker({
    id: 'w-ver-2',
    stopReason: 'completed',
    lastAssistantMessage: [{ type: 'text', text: 'Implemented feature.' }],
  });
  const rowPass = (await service.readProject(project.id)).tasks.find((x) => x.id === tPass.id);
  assert.equal(rowPass.status, 'review');
  assert.equal(rowPass.verification, 'passed');
  assert.equal(rowPass.verificationReceipt.exitCode, 0);
  assert.equal(rowPass.verificationReceipt.headSha, headSha);

  // 4. Task WITH failing real verifyCmd -> falls to blocked (NEVER review), late completed does NOT overwrite blocked!
  const { task: tFail } = await service.addTask(project.id, {
    title: 'Failing verify',
    verifyCmd: `"${process.execPath}" -e "console.error('test suite red'); process.exit(1)"`,
  });
  await service.dispatchTask(project.id, tFail.id, { agent: coord });
  await service.settleWorker({
    id: 'w-ver-3',
    stopReason: 'completed',
    lastAssistantMessage: [{ type: 'text', text: 'Claimed done.' }],
  });
  const rowFail = (await service.readProject(project.id)).tasks.find((x) => x.id === tFail.id);
  assert.equal(rowFail.status, 'blocked');
  assert.equal(rowFail.stopReason, 'verify_failed');
  assert.equal(rowFail.verification, 'failed');
  assert.equal(rowFail.verificationReceipt.exitCode, 1);
  assert.match(rowFail.verificationReceipt.tail, /test suite red/);
  assert.match(rowFail.output, /test suite red/);

  // Late completed arrives after blocked -> MUST stay blocked!
  await service.settleWorker({
    id: 'w-ver-3',
    stopReason: 'completed',
    lastAssistantMessage: [{ type: 'text', text: 'Late completed ghost event' }],
  });
  const rowFailAfterLate = (await service.readProject(project.id)).tasks.find((x) => x.id === tFail.id);
  assert.equal(rowFailAfterLate.status, 'blocked');
  assert.equal(rowFailAfterLate.stopReason, 'verify_failed');

  // 5. HEAD changes mid-verification -> fails closed to blocked with head_sha_changed_during_verify
  const driftService = new ProjectService(ctx, {
    home,
    verifyExecutor: async (_cmd, { cwd }) => {
      fs.writeFileSync(path.join(cwd, 'drift.txt'), 'moved head\n', 'utf8');
      await runGit(cwd, ['add', 'drift.txt']);
      await runGit(cwd, ['commit', '-m', 'HEAD moved mid-verify']);
      return { ok: true, exitCode: 0, stdout: 'ok', stderr: '' };
    },
  });
  t.after(() => driftService.dispose());
  const { task: tDrift } = await driftService.addTask(project.id, {
    title: 'HEAD drift verify',
    verifyCmd: 'node -v',
  });
  await driftService.dispatchTask(project.id, tDrift.id, { agent: coord });
  await driftService.settleWorker({
    id: 'w-ver-4',
    stopReason: 'completed',
    lastAssistantMessage: [{ type: 'text', text: 'Done.' }],
  });
  const rowDrift = (await driftService.readProject(project.id)).tasks.find((x) => x.id === tDrift.id);
  assert.equal(rowDrift.status, 'blocked');
  assert.equal(rowDrift.verification, 'failed');
  assert.equal(rowDrift.verificationReceipt.reason, 'head_sha_changed_during_verify');
});

test('Deliverable 4: links[], comment continuation (service + HTTP), coordinator preset & durable role, and locale receipts', async (t) => {
  const home = makeTempDir(t, 'dsh-k4-d4-home-');
  const workspace = makeTempDir(t, 'dsh-k4-d4-ws-');

  const activations = [];
  const sentMessages = [];
  const coord = { id: 'coord-legacy-1', session: { id: 'coord-legacy-1' } };

  const ctx = {
    connection: { admit: () => ({ peer: { principal: { kind: 'owner' } } }) },
    agents: new Map([['coord-legacy-1', coord]]),
    subagents: {
      async startActivation(opts) {
        activations.push(opts);
        return { childId: `w-d4-${activations.length}`, name: `w-${activations.length}` };
      },
      async sendMessage(parent, childId, blocks) {
        sentMessages.push({ parent, childId, blocks });
        return `msg-c-${sentMessages.length}`;
      },
    },
    get(key) { return this[key]; },
  };

  const service = new ProjectService(ctx, { home });
  t.after(() => service.dispose());

  const project = await service.createProject({
    name: 'CollabBoard',
    goal: 'Build collaboration flow.',
    workspace,
    autonomy: 'auto',
  });
  await service.updateProject(project.id, { coordinatorSessionId: 'coord-legacy-1' });

  // Durable historical role recognition + new preset recognition
  assert.equal(service.isCoordinatorSession({ agent: coord }), true);
  assert.equal(
    service.isCoordinatorSession({
      agent: {
        id: 'new-coord',
        ctx: { get: (k) => (k === 'agentPresets' ? { composedPreset: () => COORDINATOR_PRESET_ID } : undefined) },
        session: { id: 'new-coord' },
      },
    }),
    true,
  );
  assert.equal(service.isCoordinatorSession({ agent: { id: 'ordinary', session: { id: 'ordinary' } } }), false);

  // Links normalization (keeps task/pr/file, drops javascript: XSS & .. traversal)
  const { task } = await service.addTask(project.id, {
    title: 'Implement PR feedback',
    brief: 'Address review items',
    links: [
      { kind: 'pr', target: 'https://github.com/org/repo/pull/42', label: 'PR #42' },
      { kind: 'file', target: 'src/app.js', label: 'Main entry' },
      { kind: 'url', target: 'javascript:alert(1)' },
      { kind: 'file', target: '../secret.txt' },
    ],
  });
  assert.equal(task.links.length, 2);
  assert.deepEqual(task.links[0], { kind: 'pr', target: 'https://github.com/org/repo/pull/42', label: 'PR #42' });
  assert.deepEqual(task.links[1], { kind: 'file', target: 'src/app.js', label: 'Main entry' });

  // Dispatch includes links in worker prompt
  await service.dispatchTask(project.id, task.id, { agent: coord });
  assert.match(activations[0].prompt[0].text, /https:\/\/github\.com\/org\/repo\/pull\/42/);
  assert.match(activations[0].prompt[0].text, /src\/app\.js/);

  // Settle into review, then post comment via HTTP -> persists comment & auto-continues existing worker!
  await service.settleWorker({
    id: 'w-d4-1',
    stopReason: 'completed',
    lastAssistantMessage: [{ type: 'text', text: 'Initial implementation ready.' }],
  });
  const handler = createProjectsHttpHandler(ctx, service, { requireConnection: true });
  const server = http.createServer((req, res) => handler(req, res));
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => {
    handler.closeAllStreams();
    server.close();
  });
  const baseUrl = `http://127.0.0.1:${server.address().port}`;

  const commentRes = await fetch(`${baseUrl}/projects-api/projects/${project.id}/tasks/${task.id}/comments`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-projects-api': '1' },
    body: JSON.stringify({ author: 'human', text: 'Please also cover empty input edge cases.' }),
  });
  assert.equal(commentRes.status, 201);
  const commentBody = await commentRes.json();
  assert.equal(commentBody.resumed, true);
  assert.equal(commentBody.task.status, 'running');
  assert.equal(commentBody.task.comments.length, 1);
  assert.equal(commentBody.comment.text, 'Please also cover empty input edge cases.');
  assert.equal(sentMessages.length, 1);
  assert.equal(sentMessages[0].childId, 'w-d4-1');
  assert.match(sentMessages[0].blocks[0].text, /Please also cover empty input edge cases\./);

  // Locale-aware coordinator report receipts (no hardcoded Chinese on English projects!)
  const enReceipt = formatCoordinatorReportReceipt(
    { name: 'Alpha', goal: 'Ship v2 parser.' },
    [{ title: 'Fix parser', status: 'review', verification: 'passed', verificationReceipt: { exitCode: 0, headSha: 'abcdef1234567890' } }],
    true,
  );
  assert.match(enReceipt, /\[Project Worker Receipt\]/);
  assert.match(enReceipt, /verification: passed \(exit 0@abcdef12\)/);
  assert.match(enReceipt, /Summarize the outcome concisely in the user's language/);
  assert.doesNotMatch(enReceipt, /请用简洁的中文/);

  const zhReceipt = formatCoordinatorReportReceipt(
    { name: '星尘项目', goal: '完善任务看板。' },
    [{ title: '修复状态机', status: 'blocked', stopReason: 'verify_failed', verification: 'failed', verificationReceipt: { exitCode: 1, tail: 'assert failed' } }],
    false,
  );
  assert.match(zhReceipt, /\[项目执行回执\]/);
  assert.match(zhReceipt, /校验失败\(exit 1\)/);
  assert.match(zhReceipt, /与用户一致的语言/);
  assert.doesNotMatch(zhReceipt, /请用简洁的中文/);
});
