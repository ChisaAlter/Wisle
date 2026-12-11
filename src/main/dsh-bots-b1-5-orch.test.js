'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { pathToFileURL } = require('node:url');
require('../../scripts/lib/harness-peer-hook.cjs');

const BOTS_LIB_DIR = path.resolve(__dirname, '../../vendor/dsh-whale/lib/bots');

/** @param {string} filename */
function importBots(filename) {
  return import(pathToFileURL(path.join(BOTS_LIB_DIR, filename)).href);
}

/**
 * @param {string} prefix
 * @param {(ctx: { root: string, onClose: (cb: () => any) => void }) => Promise<void>} fn
 */
async function withTempDir(prefix, fn) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), `whale-b15-${prefix}-`));
  /** @type {Array<() => any>} */
  const closers = [];
  /** @param {() => any} cb */
  const onClose = (cb) => closers.push(cb);
  try {
    await fn({ root, onClose });
  } finally {
    for (let i = closers.length - 1; i >= 0; i -= 1) {
      try { await closers[i](); } catch { /* Best-effort teardown. */ }
    }
    fs.rmSync(root, { recursive: true, force: true });
    assert.equal(fs.existsSync(root), false, `Temp root leaked: ${root}`);
  }
}

test('B1-5 Group Plan-Gate synchronous SQLite CAS: concurrent approve runs once, stable revision keys, restart recovery skips completed steps', async () => {
  const { openBotsDatabase } = await importBots('db.js');
  const { createGroupsStore } = await importBots('groups-store.js');
  const { createBotsEventBus } = await importBots('event-bus.js');
  const { createGroupsService } = await importBots('groups-service.js');

  await withTempDir('group-cas', async ({ root, onClose }) => {
    const dbHandle = openBotsDatabase({ dshHome: root });
    onClose(() => dbHandle.close());
    const groupsStore = createGroupsStore(dbHandle.db);
    const eventBus = createBotsEventBus();
    onClose(() => eventBus.close());

    const coord = dbHandle.bots.insertBot({ id: 'b-coord', name: 'Coordinator', folder: 'coord' });
    const w1 = dbHandle.bots.insertBot({ id: 'b-w1', name: 'Worker1', folder: 'w1' });
    const w2 = dbHandle.bots.insertBot({ id: 'b-w2', name: 'Worker2', folder: 'w2' });

    /** @type {Map<string, string>} */
    const sessionToBot = new Map();
    /** @type {Map<string, number>} */
    const workerExecCount = new Map();
    let summaryExecCount = 0;

    const sessionRuntime = {
      /** @param {string} botId @param {{ sessionId: string }} opts */
      async startSideChat(botId, opts) {
        sessionToBot.set(opts.sessionId, botId);
        return { sessionId: opts.sessionId };
      },
      /** @param {string} sessionId @param {string} prompt */
      async runSingleTurn(sessionId, prompt) {
        const botId = sessionToBot.get(sessionId) || '';
        if (botId === coord.id && prompt.includes('Coordinator Plan Phase 1')) {
          return {
            ok: true,
            reply: JSON.stringify({
              summary: 'Two-step DAG plan',
              steps: [
                { stepId: 'step-a', botId: w1.id, task: 'Inspect module A', dependsOn: [] },
                { stepId: 'step-b', botId: w2.id, task: 'Verify module B', dependsOn: ['step-a'] },
              ],
            }),
          };
        }
        if (botId === coord.id && prompt.includes('Coordinator Phase 2 Summary')) {
          summaryExecCount += 1;
          return { ok: true, reply: 'Summary done cleanly.' };
        }
        workerExecCount.set(botId, (workerExecCount.get(botId) || 0) + 1);
        await new Promise((r) => setTimeout(r, 30));
        return { ok: true, reply: `Completed by ${botId}` };
      },
    };

    const groupsService = createGroupsService({
      botsStore: dbHandle.bots,
      groupsStore,
      sessionRuntime,
      eventBus,
    });

    const grp = groupsService.create({
      name: 'CAS Room',
      botIds: [coord.id, w1.id, w2.id],
      replyMode: { kind: 'coordinator', coordinatorBotId: coord.id },
    });

    const p1 = await groupsService.send({
      groupId: grp.id,
      text: 'Execute two-step audit',
      waitForReplies: true,
    });
    assert.equal(p1.message.planGate.status, 'awaiting_approval');
    assert.equal(p1.message.planGate.planRevision, 1);

    // Wrong expectedPlanRevision must fail with conflict without mutating state.
    await assert.rejects(
      () => groupsService.approveGroupPlan(grp.id, p1.message.id, { expectedPlanRevision: 99 }),
      (/** @type {any} */ err) => err?.code === 'conflict',
    );

    // Concurrent approveGroupPlan calls: CAS lets exactly one claim & execute.
    const [r1, r2] = await Promise.all([
      groupsService.approveGroupPlan(grp.id, p1.message.id, { expectedPlanRevision: 1 }),
      groupsService.approveGroupPlan(grp.id, p1.message.id, { expectedPlanRevision: 1 }),
    ]);
    const claimed = [r1, r2].filter((r) => r.alreadyExecuting !== true);
    const deduped = [r1, r2].filter((r) => r.alreadyExecuting === true);
    assert.equal(claimed.length, 1);
    assert.equal(deduped.length, 1);
    assert.equal(claimed[0].planGate.status, 'completed');
    assert.equal(workerExecCount.get(w1.id), 1);
    assert.equal(workerExecCount.get(w2.id), 1);
    assert.equal(summaryExecCount, 1);

    // Verify stable (planRevision, stepId) keys persisted on steps.
    const steps = claimed[0].planGate.steps;
    assert.equal(steps[0].stepKey, 'r1:step-a');
    assert.equal(steps[1].stepKey, 'r1:step-b');
    assert.equal(steps[0].operationId, `gop-plan-step:${grp.id}:${p1.message.id}:r1:step-a`);
    assert.equal(steps[1].operationId, `gop-plan-step:${grp.id}:${p1.message.id}:r1:step-b`);

    // Restart recovery: simulate a plan that finished step-a before crash while step-b is still pending.
    const pCrash = await groupsService.send({
      groupId: grp.id,
      text: 'Second run interrupted mid-plan',
      waitForReplies: true,
    });
    const rev = pCrash.message.planGate.planRevision;
    const stepAOp = `gop-plan-step:${grp.id}:${pCrash.message.id}:r${rev}:step-a`;
    const stepBOp = `gop-plan-step:${grp.id}:${pCrash.message.id}:r${rev}:step-b`;
    groupsStore.updateMessage(pCrash.message.id, (/** @type {any} */ msg) => ({
      ...msg,
      planGate: {
        ...msg.planGate,
        status: 'executing',
        steps: [
          { ...msg.planGate.steps[0], planRevision: rev, stepKey: `r${rev}:step-a`, operationId: stepAOp, status: 'done', reply: 'Step A pre-crash done' },
          { ...msg.planGate.steps[1], planRevision: rev, stepKey: `r${rev}:step-b`, operationId: stepBOp, status: 'pending' },
        ],
      },
      turns: [
        ...(msg.turns || []),
        { operationId: stepAOp, botId: w1.id, status: 'done', reply: 'Step A pre-crash done' },
      ],
    }));
    groupsStore.enqueuePendingOnce(stepBOp, grp.id, {
      messageId: pCrash.message.id,
      rootSequence: pCrash.message.sequence,
      botId: w2.id,
      threadId: '',
      phase: 'execute',
      planRevision: rev,
      stepId: 'step-b',
      stepKey: `r${rev}:step-b`,
    });

    // Fresh groupsService instance simulates daemon restart.
    const restartedGroups = createGroupsService({
      botsStore: dbHandle.bots,
      groupsStore,
      sessionRuntime,
      eventBus,
    });
    const resumed = await restartedGroups.resumePending({ waitForReplies: true });
    assert.ok(resumed.resumedCount >= 1);
    // Worker1 (step-a) must NOT be re-dispatched; Worker2 (step-b) runs once; summary runs once.
    assert.equal(workerExecCount.get(w1.id), 1);
    assert.equal(workerExecCount.get(w2.id), 2);
    assert.equal(summaryExecCount, 2);

    const afterRestart = groupsStore.readMessages(grp.id, { limit: 10 }).messages
      .find((/** @type {any} */ m) => m.id === pCrash.message.id);
    assert.equal(afterRestart.planGate.status, 'completed');
  });
});

test('B1-5 Prompt KV Cache stability + real ProjectService.searchMemory end-to-end bridge (prompt/RPC/tool)', async () => {
  const { openBotsDatabase } = await importBots('db.js');
  const { botsRootDir, botMetaDir } = await importBots('fs-home.js');
  const { createItemsStore } = await importBots('items-store.js');
  const { createWorkStore } = await importBots('work-store.js');
  const { createMemoryService } = await importBots('memory-service.js');
  const { installBotPromptAndTurnHooks } = await importBots('prompt-engine.js');
  const { buildRpcDispatchTable } = await importBots('rpc-router.js');
  const { registerBotTools } = await importBots('bot-tools-registry.js');
  const { ProjectService } = await import('../../vendor/dsh-project/tests/harness-runtime.mjs');

  await withTempDir('kv-and-proj-mem', async ({ root, onClose }) => {
    const dbHandle = openBotsDatabase({ dshHome: root });
    onClose(() => dbHandle.close());
    const itemsStore = createItemsStore(dbHandle.db);
    const workStore = createWorkStore(dbHandle.db);

    const projectSvc = new ProjectService(null, { home: root });
    onClose(() => projectSvc.close());
    const createdProj = await projectSvc.createProject({ name: 'Atlas Core', goal: 'Unify memory bridge' });
    const projectId = createdProj.id;
    await projectSvc.memory.writeMemoryFile(projectId, {
      name: 'release-policy',
      description: 'Release rollback rules',
      text: 'Always run canary verification and check sqlite WAL checkpoints before cutover.',
      pinned: true,
    });
    await projectSvc.memory.writeMemoryFile(projectId, {
      name: 'kv-cache-design',
      description: 'KV cache prefix layout',
      text: 'Keep static systemPrompt.section byte-stable and isolate dynamic turn data in systemPrompt.context.',
    });

    const bot = dbHandle.bots.insertBot({
      id: 'b-atlas',
      name: 'AtlasBot',
      folder: 'atlas',
      projectId,
      chatSessionId: 'sess-atlas-home',
    });
    const homeDir = path.join(botsRootDir(root), bot.folder);
    fs.mkdirSync(homeDir, { recursive: true });
    fs.writeFileSync(path.join(homeDir, 'SOUL.md'), 'You are AtlasBot.\n', 'utf8');
    fs.writeFileSync(path.join(homeDir, 'MEMORY.md'), '- 2026-04-01 Local bot note about canary metrics\n', 'utf8');

    /** @type {Array<any>} */
    const sections = [];
    /** @type {Array<any>} */
    const contexts = [];
    /** @type {Map<string, any>} */
    const tools = new Map();
    /** @type {Map<string, Set<(...args: any[]) => void>>} */
    const listeners = new Map();

    const ctx = {
      get(/** @type {string} */ key) {
        if (key === 'projects') return projectSvc;
        return undefined;
      },
      on(/** @type {string} */ event, /** @type {(...args: any[]) => void} */ fn) {
        const set = listeners.get(event) ?? new Set();
        set.add(fn);
        listeners.set(event, set);
        return () => set.delete(fn);
      },
      emit(/** @type {string} */ event, /** @type {any[]} */ ...args) {
        for (const fn of listeners.get(event) ?? []) fn(...args);
      },
      systemPrompt: {
        section(/** @type {any} */ def) { sections.push(def); return () => {}; },
        context(/** @type {any} */ def) { contexts.push(def); return () => {}; },
      },
      tools: {
        register(/** @type {any} */ def) { tools.set(def.name, def); return () => tools.delete(def.name); },
      },
    };

    const memoryService = createMemoryService({
      metaRoot: botMetaDir(root),
      dshHome: root,
      db: dbHandle.db,
      botsStore: dbHandle.bots,
      ctx,
    });
    memoryService.indexBotMemory({ botId: bot.id, homeDir });
    const runtime = {
      dshHome: root,
      ctx,
      botsStore: dbHandle.bots,
      itemsStore,
      workStore,
      memoryService,
    };

    const unmountPrompt = installBotPromptAndTurnHooks(ctx, runtime);
    onClose(unmountPrompt);
    const unmountTools = registerBotTools(ctx, { getRuntime: () => runtime });
    onClose(unmountTools);

    // 1. Verify section vs context placement for KV Cache stability.
    assert.deepEqual(sections.map((s) => s.name), ['dsh-bots:identity', 'dsh-bots:memory']);
    assert.deepEqual(contexts.map((c) => c.name), ['dsh-bots:project-memory', 'dsh-bots:active-work']);
    for (const c of contexts) {
      assert.equal(c.required, true);
      assert.equal(c.interpolate, false);
    }

    const assembleTurn1 = { agent: { id: bot.chatSessionId, session: { id: bot.chatSessionId } }, query: 'canary' };
    const staticTurn1 = sections.map((s) => s.text(assembleTurn1)).join('\n---\n');
    const projCtxTurn1 = contexts[0].text(assembleTurn1);
    const workCtxTurn1 = contexts[1].text(assembleTurn1);
    assert.match(projCtxTurn1, /release-policy/);
    assert.match(projCtxTurn1, /canary verification/);

    // Mutate dynamic state (new open work item + different user query) between turns.
    itemsStore.add(
      { ownerBotId: bot.id, chatId: bot.chatSessionId, title: 'Cutover audit ticket', status: 'working', source: { kind: 'home' } },
      { kind: 'bot', botId: bot.id, chatId: bot.chatSessionId },
    );
    const assembleTurn2 = { agent: { id: bot.chatSessionId, session: { id: bot.chatSessionId } }, query: 'kv cache prefix' };
    const staticTurn2 = sections.map((s) => s.text(assembleTurn2)).join('\n---\n');
    const projCtxTurn2 = contexts[0].text(assembleTurn2);
    const workCtxTurn2 = contexts[1].text(assembleTurn2);

    // Static systemPrompt.section prefix MUST remain byte-identical across turns.
    assert.equal(staticTurn2, staticTurn1);
    assert.match(projCtxTurn2, /kv-cache-design/);
    assert.notEqual(workCtxTurn2, workCtxTurn1);
    assert.match(workCtxTurn2, /Cutover audit ticket/);

    // 2. Verify memoryService.searchMemory(scope='project' and scope='all') reads real ProjectService.searchMemory.
    const projOnly = memoryService.searchMemory({ botId: bot.id, projectId, scope: 'project', query: 'canary', limit: 5 });
    assert.ok(projOnly.length >= 1);
    assert.equal(projOnly[0].scope, 'project');
    assert.equal(projOnly[0].scopeId, projectId);
    assert.match(projOnly[0].body, /canary verification/);

    const allHits = memoryService.searchMemory({ botId: bot.id, projectId, scope: null, query: 'canary', limit: 10 });
    assert.ok(allHits.some((/** @type {any} */ h) => h.scope === 'project' && h.scopeId === projectId));
    assert.ok(allHits.some((/** @type {any} */ h) => h.scope === 'bot' && h.botId === bot.id));

    // 3. Verify bot_memory_search tool resolves caller.bot.projectId for scope='project' & scope='all'.
    const searchTool = tools.get('bot_memory_search');
    assert.ok(searchTool);
    const toolRes = await searchTool.execute(
      { query: 'canary', scope: 'project' },
      { agent: { id: bot.chatSessionId, session: { id: bot.chatSessionId } } },
    );
    assert.equal(toolRes.ok, true);
    const toolPayload = JSON.parse(toolRes.detail);
    assert.ok(toolPayload.results.some((/** @type {any} */ r) => r.scope === 'project' && r.scopeId === projectId));

    // 4. Verify bots.memory.search RPC handler bridges ProjectService.searchMemory.
    const rpcTable = buildRpcDispatchTable(runtime);
    const rpcOut = await rpcTable['bots.memory.search']({ botId: bot.id, scope: 'project', query: 'sqlite WAL' });
    assert.ok(rpcOut.results.some((/** @type {any} */ r) => r.scope === 'project' && /sqlite WAL/i.test(r.body)));
    const rpcAll = await rpcTable['bots.memory.search']({ botId: bot.id, scope: 'all', query: 'canary' });
    assert.ok(rpcAll.results.some((/** @type {any} */ r) => r.scope === 'project' && r.scopeId === projectId));
    assert.ok(rpcAll.results.some((/** @type {any} */ r) => r.scope === 'bot' && r.botId === bot.id));
  });
});

test('P0-8 + P2-9 Plan-Gate lock race: admission close mid-step defers step-b cleanly and unlock finishes without skip or leak', async () => {
  const { openBotsDatabase } = await importBots('db.js');
  const { createGroupsStore } = await importBots('groups-store.js');
  const { createBotsEventBus } = await importBots('event-bus.js');
  const { createGroupsService } = await importBots('groups-service.js');

  await withTempDir('group-lock-race', async ({ root, onClose }) => {
    const dbHandle = openBotsDatabase({ dshHome: root });
    onClose(() => dbHandle.close());
    const groupsStore = createGroupsStore(dbHandle.db);
    const eventBus = createBotsEventBus();
    onClose(() => eventBus.close());

    const coord = dbHandle.bots.insertBot({ id: 'b-coord', name: 'Coord', folder: 'coord' });
    const w1 = dbHandle.bots.insertBot({ id: 'b-w1', name: 'W1', folder: 'w1' });
    const w2 = dbHandle.bots.insertBot({ id: 'b-w2', name: 'W2', folder: 'w2' });

    let admissionOpen = true;
    const ctx = {
      get(/** @type {string} */ key) {
        if (key === 'desktopTaskAdmission') {
          return {
            check: () => admissionOpen,
            tryAcquire: () => (admissionOpen ? { release() {} } : null),
          };
        }
        return undefined;
      },
    };

    const sessionToBot = new Map();
    const counts = { stepA: 0, stepB: 0, summary: 0 };
    const sessionRuntime = {
      async startSideChat(/** @type {string} */ botId, /** @type {{ sessionId: string }} */ opts) {
        sessionToBot.set(opts.sessionId, botId);
        return { sessionId: opts.sessionId };
      },
      async runSingleTurn(/** @type {string} */ sessionId, /** @type {string} */ prompt) {
        const botId = sessionToBot.get(sessionId);
        if (botId === coord.id && prompt.includes('Coordinator Plan Phase 1')) {
          return {
            ok: true,
            reply: JSON.stringify({
              summary: 'Serial 2-step DAG',
              steps: [
                { stepId: 'step-a', botId: w1.id, task: 'Run A', dependsOn: [] },
                { stepId: 'step-b', botId: w2.id, task: 'Run B', dependsOn: ['step-a'] },
              ],
            }),
          };
        }
        if (botId === coord.id && prompt.includes('Coordinator Phase 2 Summary')) {
          counts.summary += 1;
          return { ok: true, reply: 'All steps summarized.' };
        }
        if (botId === w1.id) {
          counts.stepA += 1;
          // Close admission DURING step-a execution to trigger the lock-race window.
          admissionOpen = false;
          return { ok: true, reply: 'A finished' };
        }
        if (botId === w2.id) {
          counts.stepB += 1;
          return { ok: true, reply: 'B finished' };
        }
        return { ok: true, reply: 'ok' };
      },
    };

    const groupsService = createGroupsService({ ctx, botsStore: dbHandle.bots, groupsStore, sessionRuntime, eventBus });
    const grp = groupsService.create({
      name: 'Lock Race Room',
      botIds: [coord.id, w1.id, w2.id],
      replyMode: { kind: 'coordinator', coordinatorBotId: coord.id },
    });

    const p1 = await groupsService.send({ groupId: grp.id, text: 'Run serial DAG', waitForReplies: true });
    assert.equal(p1.message.planGate.status, 'awaiting_approval');

    const approved = await groupsService.approveGroupPlan(grp.id, p1.message.id, { expectedPlanRevision: 1 });
    assert.equal(approved.deferredByLock, true);
    assert.equal(approved.outcome, 'deferred_by_lock');
    assert.equal(approved.planGate.status, 'executing');
    assert.equal(counts.stepA, 1);
    assert.equal(counts.stepB, 0);
    assert.equal(counts.summary, 0);
    // step-b pending must remain intact (no skip, no premature completion).
    const pendingMid = groupsStore.listPending(grp.id);
    assert.equal(pendingMid.length, 1);
    assert.equal(pendingMid[0].context.stepId, 'step-b');

    // Reopen admission and resume -> step-b and summary run once each, pending drained.
    admissionOpen = true;
    const resumed = await groupsService.resumePending({ waitForReplies: true });
    assert.ok(resumed.resumedCount >= 1);
    assert.equal(counts.stepA, 1);
    assert.equal(counts.stepB, 1);
    assert.equal(counts.summary, 1);
    assert.equal(groupsStore.listPending(grp.id).length, 0);

    const finalMsg = groupsStore.readMessages(grp.id, { limit: 10 }).messages.find((/** @type {any} */ m) => m.id === p1.message.id);
    assert.equal(finalMsg.planGate.status, 'completed');
  });
});

test('P0-8 Single-bot group & all-paused degradation: fallback and JSON omit fromBotId (null) and complete, explicit self-loop still rejected', async () => {
  const { openBotsDatabase } = await importBots('db.js');
  const { createGroupsStore } = await importBots('groups-store.js');
  const { createBotsEventBus } = await importBots('event-bus.js');
  const { createGroupsService, validatePlanSteps } = await importBots('groups-service.js');

  await withTempDir('group-single-bot', async ({ root, onClose }) => {
    const dbHandle = openBotsDatabase({ dshHome: root });
    onClose(() => dbHandle.close());
    const groupsStore = createGroupsStore(dbHandle.db);
    const eventBus = createBotsEventBus();
    onClose(() => eventBus.close());

    const coord = dbHandle.bots.insertBot({ id: 'b-coord', name: 'SoloCoord', folder: 'coord' });
    const w1 = dbHandle.bots.insertBot({ id: 'b-w1', name: 'PausedWorker', folder: 'w1' });

    let phase1Mode = 'fallback';
    const sessionRuntime = {
      async startSideChat(/** @type {string} */ _botId, /** @type {{ sessionId: string }} */ opts) {
        return { sessionId: opts.sessionId };
      },
      async runSingleTurn(/** @type {string} */ _sid, /** @type {string} */ prompt) {
        if (prompt.includes('Coordinator Plan Phase 1')) {
          if (phase1Mode === 'json') {
            return {
              ok: true,
              reply: JSON.stringify({
                summary: 'Coordinator executes directly',
                steps: [{ stepId: 'direct-1', botId: coord.id, task: 'Handle solo task', dependsOn: [] }],
              }),
            };
          }
          return { ok: true, reply: 'Plain text plan for solo execution.' };
        }
        if (prompt.includes('Coordinator Phase 2 Summary')) return { ok: true, reply: 'Solo summary complete.' };
        return { ok: true, reply: 'Solo step executed.' };
      },
    };

    const groupsService = createGroupsService({ botsStore: dbHandle.bots, groupsStore, sessionRuntime, eventBus });
    const grp = groupsService.create({
      name: 'Solo Room',
      botIds: [coord.id, w1.id],
      replyMode: { kind: 'coordinator', coordinatorBotId: coord.id },
    });

    // Case 1: pause all non-coordinator members, fallback text plan.
    dbHandle.bots.updateBot(w1.id, { paused: true });
    phase1Mode = 'fallback';
    const pFallback = await groupsService.send({ groupId: grp.id, text: 'Solo fallback run', waitForReplies: true });
    assert.equal(pFallback.message.planGate.status, 'awaiting_approval');
    assert.equal(pFallback.message.planGate.steps.length, 1);
    assert.equal(pFallback.message.planGate.steps[0].botId, coord.id);
    assert.equal(pFallback.message.planGate.steps[0].fromBotId, null);
    const resFallback = await groupsService.approveGroupPlan(grp.id, pFallback.message.id, { expectedPlanRevision: 1 });
    assert.equal(resFallback.planGate.status, 'completed');

    // Case 2: edit group down to single coordinator bot, JSON plan without fromBotId.
    await groupsService.update({ groupId: grp.id, botIds: [coord.id] });
    phase1Mode = 'json';
    const pJson = await groupsService.send({ groupId: grp.id, text: 'Solo JSON run', waitForReplies: true });
    assert.equal(pJson.message.planGate.status, 'awaiting_approval');
    assert.equal(pJson.message.planGate.steps[0].fromBotId, null);
    const resJson = await groupsService.approveGroupPlan(grp.id, pJson.message.id, { expectedPlanRevision: 1 });
    assert.equal(resJson.planGate.status, 'completed');

    // Explicit self-delegation (fromBotId === coord.id && botId === coord.id) MUST still throw loop_detected.
    assert.throws(
      () => validatePlanSteps({
        coordinatorBotId: coord.id,
        memberBotIds: [coord.id],
        steps: [{ stepId: 'self-loop', fromBotId: coord.id, botId: coord.id, task: 'Bad self-delegation' }],
      }),
      (/** @type {any} */ err) => err?.code === 'loop_detected',
    );
  });
});

test('P0-8 + P2-9 Plan-Gate validation gates: duplicate stepId, unknown dependsOn, invalid JSON step, paused targets, and paused coordinator', async () => {
  const { openBotsDatabase } = await importBots('db.js');
  const { createGroupsStore } = await importBots('groups-store.js');
  const { createBotsEventBus } = await importBots('event-bus.js');
  const { createGroupsService, validatePlanSteps } = await importBots('groups-service.js');

  await withTempDir('group-validation', async ({ root, onClose }) => {
    const dbHandle = openBotsDatabase({ dshHome: root });
    onClose(() => dbHandle.close());
    const groupsStore = createGroupsStore(dbHandle.db);
    const eventBus = createBotsEventBus();
    onClose(() => eventBus.close());

    const coord = dbHandle.bots.insertBot({ id: 'b-coord', name: 'Coord', folder: 'coord' });
    const w1 = dbHandle.bots.insertBot({ id: 'b-w1', name: 'W1', folder: 'w1' });
    const w2 = dbHandle.bots.insertBot({ id: 'b-w2', name: 'W2', folder: 'w2' });

    // Unit-level validatePlanSteps checks.
    assert.throws(
      () => validatePlanSteps({
        coordinatorBotId: coord.id,
        memberBotIds: [coord.id, w1.id, w2.id],
        steps: [
          { stepId: 'dup', botId: w1.id, task: 'A' },
          { stepId: 'dup', botId: w2.id, task: 'B' },
        ],
      }),
      (/** @type {any} */ err) => err?.code === 'invalid_argument' && err?.data?.stepId === 'dup',
    );
    assert.throws(
      () => validatePlanSteps({
        coordinatorBotId: coord.id,
        memberBotIds: [coord.id, w1.id],
        steps: [{ stepId: 's1', botId: w1.id, task: 'A', dependsOn: ['ghost-step'] }],
      }),
      (/** @type {any} */ err) => err?.code === 'invalid_argument' && err?.data?.missingDepId === 'ghost-step',
    );
    assert.throws(
      () => validatePlanSteps({
        coordinatorBotId: coord.id,
        memberBotIds: [coord.id, w1.id],
        pausedBotIds: [w1.id],
        steps: [{ stepId: 's1', botId: w1.id, task: 'A' }],
      }),
      (/** @type {any} */ err) => err?.code === 'invalid_state' && err?.data?.reason === 'bot_paused',
    );

    let nextPhase1Reply = '';
    const sessionRuntime = {
      async startSideChat(/** @type {string} */ _botId, /** @type {{ sessionId: string }} */ opts) {
        return { sessionId: opts.sessionId };
      },
      async runSingleTurn() {
        return { ok: true, reply: nextPhase1Reply };
      },
    };
    const groupsService = createGroupsService({ botsStore: dbHandle.bots, groupsStore, sessionRuntime, eventBus });
    const grp = groupsService.create({
      name: 'Validation Room',
      botIds: [coord.id, w1.id, w2.id],
      replyMode: { kind: 'coordinator', coordinatorBotId: coord.id },
    });

    // Phase 1 must NOT silently drop invalid JSON step (missing task) — must fail explicitly and clear pending.
    nextPhase1Reply = JSON.stringify({
      steps: [
        { stepId: 'bad-1', botId: w1.id, task: '' },
        { stepId: 's2', botId: w2.id, task: 'Depends on bad-1', dependsOn: ['bad-1'] },
      ],
    });
    const badPhase1 = await groupsService.send({ groupId: grp.id, text: 'Bad JSON step', waitForReplies: true });
    assert.equal(badPhase1.message.planGate.status, 'failed');
    assert.equal(badPhase1.message.planGate.steps.length, 0);
    assert.equal(groupsStore.listPending(grp.id).length, 0);

    // Valid Phase 1 -> awaiting_approval, then test approveGroupPlan rejections.
    nextPhase1Reply = JSON.stringify({
      steps: [
        { stepId: 's1', botId: w1.id, task: 'Work 1', dependsOn: [] },
        { stepId: 's2', botId: w2.id, task: 'Work 2', dependsOn: ['s1'] },
      ],
    });
    const goodPhase1 = await groupsService.send({ groupId: grp.id, text: 'Good plan', waitForReplies: true });
    assert.equal(goodPhase1.message.planGate.status, 'awaiting_approval');

    // Approve rejects paused target bot without mutating status or leaking pending.
    dbHandle.bots.updateBot(w1.id, { paused: true });
    await assert.rejects(
      () => groupsService.approveGroupPlan(grp.id, goodPhase1.message.id, { expectedPlanRevision: 1 }),
      (/** @type {any} */ err) => err?.code === 'invalid_state' && err?.data?.reason === 'bot_paused',
    );
    dbHandle.bots.updateBot(w1.id, { paused: false });

    // Approve rejects paused coordinator bot.
    dbHandle.bots.updateBot(coord.id, { paused: true });
    await assert.rejects(
      () => groupsService.approveGroupPlan(grp.id, goodPhase1.message.id, { expectedPlanRevision: 1 }),
      (/** @type {any} */ err) => err?.code === 'invalid_state' && err?.data?.reason === 'coordinator_paused',
    );
    dbHandle.bots.updateBot(coord.id, { paused: false });

    // Approve rejects duplicate stepId override and unknown dependsOn override.
    await assert.rejects(
      () => groupsService.approveGroupPlan(grp.id, goodPhase1.message.id, {
        expectedPlanRevision: 1,
        steps: [
          { stepId: 'x', botId: w1.id, task: 'A' },
          { stepId: 'x', botId: w2.id, task: 'B' },
        ],
      }),
      (/** @type {any} */ err) => err?.code === 'invalid_argument',
    );
    await assert.rejects(
      () => groupsService.approveGroupPlan(grp.id, goodPhase1.message.id, {
        expectedPlanRevision: 1,
        steps: [{ stepId: 'x', botId: w1.id, task: 'A', dependsOn: ['missing'] }],
      }),
      (/** @type {any} */ err) => err?.code === 'invalid_argument',
    );

    const stillAwaiting = groupsStore.readMessages(grp.id, { limit: 10 }).messages.find((/** @type {any} */ m) => m.id === goodPhase1.message.id);
    assert.equal(stillAwaiting.planGate.status, 'awaiting_approval');
    assert.equal(groupsStore.listPending(grp.id).length, 0);
  });
});

test('P0-8 Mid-flight paused bot & corrupted persisted dependsOn: blocked marks failed, skips summary, zero pending leaks', async () => {
  const { openBotsDatabase } = await importBots('db.js');
  const { createGroupsStore } = await importBots('groups-store.js');
  const { createBotsEventBus } = await importBots('event-bus.js');
  const { createGroupsService } = await importBots('groups-service.js');

  await withTempDir('group-blocked', async ({ root, onClose }) => {
    const dbHandle = openBotsDatabase({ dshHome: root });
    onClose(() => dbHandle.close());
    const groupsStore = createGroupsStore(dbHandle.db);
    const eventBus = createBotsEventBus();
    onClose(() => eventBus.close());

    const coord = dbHandle.bots.insertBot({ id: 'b-coord', name: 'Coord', folder: 'coord' });
    const w1 = dbHandle.bots.insertBot({ id: 'b-w1', name: 'W1', folder: 'w1' });
    const w2 = dbHandle.bots.insertBot({ id: 'b-w2', name: 'W2', folder: 'w2' });

    const sessionToBot = new Map();
    let summaryCalled = 0;
    const sessionRuntime = {
      async startSideChat(/** @type {string} */ botId, /** @type {{ sessionId: string }} */ opts) {
        sessionToBot.set(opts.sessionId, botId);
        return { sessionId: opts.sessionId };
      },
      async runSingleTurn(/** @type {string} */ sessionId, /** @type {string} */ prompt) {
        const botId = sessionToBot.get(sessionId);
        if (botId === coord.id && prompt.includes('Coordinator Plan Phase 1')) {
          return {
            ok: true,
            reply: JSON.stringify({
              steps: [
                { stepId: 'step-1', botId: w1.id, task: 'First', dependsOn: [] },
                { stepId: 'step-2', botId: w2.id, task: 'Second', dependsOn: ['step-1'] },
              ],
            }),
          };
        }
        if (botId === coord.id && prompt.includes('Coordinator Phase 2 Summary')) {
          summaryCalled += 1;
          return { ok: true, reply: 'Summary should NOT run' };
        }
        if (botId === w1.id) {
          // Pause w2 mid-flight while step-1 is executing.
          dbHandle.bots.updateBot(w2.id, { paused: true });
          return { ok: true, reply: 'Step 1 done' };
        }
        return { ok: true, reply: 'ok' };
      },
    };

    const groupsService = createGroupsService({ botsStore: dbHandle.bots, groupsStore, sessionRuntime, eventBus });
    const grp = groupsService.create({
      name: 'Blocked Room',
      botIds: [coord.id, w1.id, w2.id],
      replyMode: { kind: 'coordinator', coordinatorBotId: coord.id },
    });

    // Scenario A: mid-flight pause of w2 during step-1.
    const p1 = await groupsService.send({ groupId: grp.id, text: 'Mid-flight pause', waitForReplies: true });
    const execRes = await groupsService.approveGroupPlan(grp.id, p1.message.id, { expectedPlanRevision: 1 });
    assert.equal(execRes.outcome, 'blocked');
    assert.equal(execRes.planGate.status, 'failed');
    assert.equal(execRes.planGate.blockedReason, 'unavailable_bot');
    assert.equal(summaryCalled, 0);
    assert.equal(groupsStore.listPending(grp.id).length, 0);

    // Scenario B: legacy/corrupted executing plan in DB with unknown dependsOn.
    dbHandle.bots.updateBot(w2.id, { paused: false });
    const p2 = await groupsService.send({ groupId: grp.id, text: 'Corrupted dep fixture', waitForReplies: true });
    const opCorrupt = `gop-plan-step:${grp.id}:${p2.message.id}:r1:step-orphan`;
    groupsStore.updateMessage(p2.message.id, (/** @type {any} */ msg) => ({
      ...msg,
      planGate: {
        ...msg.planGate,
        status: 'executing',
        steps: [
          { stepId: 'step-orphan', stepKey: 'r1:step-orphan', planRevision: 1, botId: w1.id, botName: w1.name, task: 'Never ready', depth: 1, dependsOn: ['nonexistent-step'], operationId: opCorrupt, status: 'pending' },
        ],
      },
      turns: [
        ...(msg.turns || []),
        { operationId: opCorrupt, botId: w1.id, botName: w1.name, phase: 'execute', planRevision: 1, stepId: 'step-orphan', status: 'running', reply: null },
      ],
    }));
    groupsStore.enqueuePendingOnce(opCorrupt, grp.id, {
      messageId: p2.message.id, rootSequence: p2.message.sequence, botId: w1.id, threadId: '', phase: 'execute', planRevision: 1, stepId: 'step-orphan',
    });

    await groupsService.resumePending({ waitForReplies: true });
    const afterCorrupt = groupsStore.readMessages(grp.id, { limit: 10 }).messages.find((/** @type {any} */ m) => m.id === p2.message.id);
    assert.equal(afterCorrupt.planGate.status, 'failed');
    assert.equal(afterCorrupt.planGate.blockedReason, 'unsatisfied_dependencies');
    assert.equal(summaryCalled, 0);
    assert.equal(groupsStore.listPending(grp.id).length, 0);
  });
});

test('P2-9 stop() advances planning/awaiting_approval/executing planGates across threads, CAS blocks stopped approve, and resumeExecutingPlan/orphan sweep terminate zombies', async () => {
  const { openBotsDatabase } = await importBots('db.js');
  const { createGroupsStore } = await importBots('groups-store.js');
  const { createBotsEventBus } = await importBots('event-bus.js');
  const { createGroupsService } = await importBots('groups-service.js');
  const { sweepDeadTurnsInMessages } = await importBots('groups-handoff.js');

  await withTempDir('group-stop-cas', async ({ root, onClose }) => {
    const dbHandle = openBotsDatabase({ dshHome: root });
    onClose(() => dbHandle.close());
    const groupsStore = createGroupsStore(dbHandle.db);
    const eventBus = createBotsEventBus();
    onClose(() => eventBus.close());

    const coord = dbHandle.bots.insertBot({ id: 'b-coord', name: 'Coord', folder: 'coord' });
    const w1 = dbHandle.bots.insertBot({ id: 'b-w1', name: 'W1', folder: 'w1' });

    let admissionOpen = true;
    const ctx = {
      get(/** @type {string} */ key) {
        if (key === 'desktopTaskAdmission') {
          return { check: () => admissionOpen, tryAcquire: () => (admissionOpen ? { release() {} } : null) };
        }
        return undefined;
      },
    };
    const sessionRuntime = {
      async startSideChat(/** @type {string} */ _botId, /** @type {{ sessionId: string }} */ opts) {
        return { sessionId: opts.sessionId };
      },
      async runSingleTurn(/** @type {string} */ _sid, /** @type {string} */ prompt) {
        if (prompt.includes('Coordinator Plan Phase 1')) {
          return { ok: true, reply: JSON.stringify({ steps: [{ stepId: 's1', botId: w1.id, task: 'Run 1', dependsOn: [] }] }) };
        }
        return { ok: true, reply: 'ok' };
      },
    };
    const groupsService = createGroupsService({ ctx, botsStore: dbHandle.bots, groupsStore, sessionRuntime, eventBus });
    const grp = groupsService.create({
      name: 'Stop Room',
      botIds: [coord.id, w1.id],
      replyMode: { kind: 'coordinator', coordinatorBotId: coord.id },
    });

    // 1. Stop during awaiting_approval (inside a sub-thread) using group-wide stop() without threadId.
    const { thread } = await groupsService.newThread({ groupId: grp.id, title: 'Sub' });
    const pSub = await groupsService.send({ groupId: grp.id, threadId: thread.id, text: 'Sub-thread plan', waitForReplies: true });
    assert.equal(pSub.message.planGate.status, 'awaiting_approval');
    const stopRes = await groupsService.stop(grp.id);
    assert.ok(stopRes.stoppedThrough >= pSub.message.sequence);
    const subAfterStop = groupsStore.readMessages(grp.id, { threadId: thread.id, limit: 10 }).messages.find((/** @type {any} */ m) => m.id === pSub.message.id);
    assert.equal(subAfterStop.planGate.status, 'stopped');
    assert.equal(groupsStore.listPending(grp.id).length, 0);

    // 2. Direct setStoppedThrough on an awaiting_approval plan -> claimPlanGateApproval CAS rejects invalid_state(stopped).
    const pDirect = await groupsService.send({ groupId: grp.id, text: 'Direct stop watermark', waitForReplies: true });
    assert.equal(pDirect.message.planGate.status, 'awaiting_approval');
    groupsStore.setStoppedThrough(grp.id, { botId: null, sequence: pDirect.message.sequence });
    await assert.rejects(
      () => groupsService.approveGroupPlan(grp.id, pDirect.message.id, { expectedPlanRevision: 1 }),
      (/** @type {any} */ err) => err?.code === 'invalid_state' && err?.data?.reason === 'stopped',
    );

    // 3. Stop during planning & locked-executing states.
    const pPlanning = await groupsService.send({ groupId: grp.id, text: 'Plan to stop in planning', waitForReplies: true });
    groupsStore.updateMessage(pPlanning.message.id, (/** @type {any} */ m) => ({
      ...m, planGate: { ...m.planGate, status: 'planning' },
    }));
    await groupsService.stop(grp.id);
    const afterPlanStop = groupsStore.readMessages(grp.id, { limit: 10 }).messages.find((/** @type {any} */ m) => m.id === pPlanning.message.id);
    assert.equal(afterPlanStop.planGate.status, 'stopped');

    const pExec = await groupsService.send({ groupId: grp.id, text: 'Plan to stop in executing', waitForReplies: true });
    const opExec = `gop-plan-step:${grp.id}:${pExec.message.id}:r1:s1`;
    groupsStore.updateMessage(pExec.message.id, (/** @type {any} */ m) => ({
      ...m,
      planGate: { ...m.planGate, status: 'executing', steps: [{ ...m.planGate.steps[0], operationId: opExec, status: 'pending' }] },
    }));
    groupsStore.enqueuePendingOnce(opExec, grp.id, {
      messageId: pExec.message.id, rootSequence: pExec.message.sequence, botId: w1.id, threadId: '', phase: 'execute', planRevision: 1, stepId: 's1',
    });
    await groupsService.stop(grp.id);
    const afterExecStop = groupsStore.readMessages(grp.id, { limit: 10 }).messages.find((/** @type {any} */ m) => m.id === pExec.message.id);
    assert.equal(afterExecStop.planGate.status, 'stopped');
    assert.equal(groupsStore.listPending(grp.id).length, 0);

    // 4. resumeExecutingPlan discards & advances status when coordinator is paused or message is stopped.
    const pResumeCoordPaused = await groupsService.send({ groupId: grp.id, text: 'Coord paused resume', waitForReplies: true });
    const opPaused = `gop-plan-step:${grp.id}:${pResumeCoordPaused.message.id}:r1:s1`;
    groupsStore.updateMessage(pResumeCoordPaused.message.id, (/** @type {any} */ m) => ({
      ...m,
      planGate: { ...m.planGate, status: 'executing', steps: [{ ...m.planGate.steps[0], operationId: opPaused, status: 'pending' }] },
    }));
    groupsStore.enqueuePendingOnce(opPaused, grp.id, {
      messageId: pResumeCoordPaused.message.id, rootSequence: pResumeCoordPaused.message.sequence, botId: w1.id, threadId: '', phase: 'execute', planRevision: 1, stepId: 's1',
    });
    dbHandle.bots.updateBot(coord.id, { paused: true });
    await groupsService.resumePending({ waitForReplies: true });
    const afterCoordPaused = groupsStore.readMessages(grp.id, { limit: 10 }).messages.find((/** @type {any} */ m) => m.id === pResumeCoordPaused.message.id);
    assert.equal(afterCoordPaused.planGate.status, 'failed');
    assert.equal(groupsStore.listPending(grp.id).length, 0);
    dbHandle.bots.updateBot(coord.id, { paused: false });

    // 5. sweepDeadTurnsInMessages cleans orphaned executing planGate with no active execution & no pending.
    const pOrphan = await groupsService.send({ groupId: grp.id, text: 'Orphan executing plan', waitForReplies: true });
    groupsStore.updateMessage(pOrphan.message.id, (/** @type {any} */ m) => ({
      ...m, planGate: { ...m.planGate, status: 'executing' },
    }));
    const orphanMsgs = groupsStore.readMessages(grp.id, { limit: 10 }).messages;
    const swept = sweepDeadTurnsInMessages(groupsStore, orphanMsgs, new Map(), new Set());
    assert.ok(swept >= 1);
    const afterSweep = groupsStore.readMessages(grp.id, { limit: 10 }).messages.find((/** @type {any} */ m) => m.id === pOrphan.message.id);
    assert.equal(afterSweep.planGate.status, 'stopped');
    assert.equal(afterSweep.planGate.error, 'interrupted_on_restart');
  });
});

test('P1-17 Phase 1 restart recovery: resumes phase=plan with Phase 1 prompt, blocks @Name handoff, reports detail=planning, and idempotently finalizes crashed done turn', async () => {
  const { openBotsDatabase } = await importBots('db.js');
  const { createGroupsStore } = await importBots('groups-store.js');
  const { createBotsEventBus } = await importBots('event-bus.js');
  const { createGroupsService } = await importBots('groups-service.js');
  const { buildPlanPhase1OperationId } = await importBots('groups-plan-gate.js');

  await withTempDir('group-phase1-resume', async ({ root, onClose }) => {
    const dbHandle = openBotsDatabase({ dshHome: root });
    onClose(() => dbHandle.close());
    const groupsStore = createGroupsStore(dbHandle.db);
    const eventBus = createBotsEventBus();
    onClose(() => eventBus.close());

    const coord = dbHandle.bots.insertBot({ id: 'b-coord', name: 'Coord', folder: 'coord' });
    const w1 = dbHandle.bots.insertBot({ id: 'b-w1', name: 'Worker1', folder: 'w1' });

    const sessionToBot = new Map();
    const calls = [];
    const sessionRuntime = {
      async startSideChat(/** @type {string} */ botId, /** @type {{ sessionId: string }} */ opts) {
        sessionToBot.set(opts.sessionId, botId);
        return { sessionId: opts.sessionId };
      },
      async runSingleTurn(/** @type {string} */ sessionId, /** @type {string} */ prompt) {
        const botId = sessionToBot.get(sessionId);
        calls.push({ botId, prompt });
        if (botId === coord.id && prompt.includes('Coordinator Plan Phase 1')) {
          // Deliberately include @Worker1 inside the Phase 1 reply to verify handoff is NEVER triggered.
          return {
            ok: true,
            reply: JSON.stringify({
              summary: 'Assign @Worker1 to inspect logs',
              steps: [{ stepId: 's1', botId: w1.id, task: 'Ask @Worker1 to inspect logs', dependsOn: [] }],
            }),
          };
        }
        return { ok: true, reply: 'unexpected' };
      },
    };

    const groupsService = createGroupsService({ botsStore: dbHandle.bots, groupsStore, sessionRuntime, eventBus });
    const grp = groupsService.create({
      name: 'Phase1 Resume Room',
      botIds: [coord.id, w1.id],
      replyMode: { kind: 'coordinator', coordinatorBotId: coord.id },
    });

    // Case 1: pending phase='plan' persisted while coordinator turn is still 'running'.
    const msgId1 = 'msg-p1-crash-running';
    const opId1 = buildPlanPhase1OperationId(grp.id, msgId1);
    const appended1 = groupsStore.appendMessage(grp.id, {
      id: msgId1, rootRequestId: msgId1, threadId: '', author: { kind: 'owner' }, authorName: '你',
      text: 'Plan this carefully', images: [], targetBotIds: [coord.id],
      turns: [{ operationId: opId1, botId: coord.id, botName: coord.name, sessionId: null, phase: 'plan', status: 'running', reply: null }],
      planGate: { status: 'planning', planRevision: 0, coordinatorBotId: coord.id, planText: null, steps: [], depth: 1, maxDepth: 6 },
    }, { operationId: opId1 });
    groupsStore.enqueuePendingOnce(opId1, grp.id, {
      messageId: msgId1, rootRequestId: msgId1, rootSequence: appended1.message.sequence,
      botId: coord.id, sessionId: null, threadId: '', phase: 'plan', triggerText: 'Plan this carefully', authorName: '你',
    });

    // Verify inspectActiveWork reports detail === 'planning' for phase='plan'.
    const activeBefore = groupsService.inspectActiveWork();
    const planWork = activeBefore.find((/** @type {any} */ item) => item.id === opId1);
    assert.ok(planWork);
    assert.equal(planWork.kind, 'bot-group-plan');
    assert.equal(planWork.detail, 'planning');

    const resumed1 = await groupsService.resumePending({ waitForReplies: true });
    assert.equal(resumed1.resumedCount, 1);
    assert.equal(calls.length, 1);
    assert.equal(calls[0].botId, coord.id);
    assert.match(calls[0].prompt, /Coordinator Plan Phase 1/);
    // Worker1 must NOT have been woken by @Worker1 handoff!
    assert.equal(calls.some((c) => c.botId === w1.id), false);
    assert.equal(groupsStore.listPending(grp.id).length, 0);

    const msg1After = groupsStore.readMessages(grp.id, { limit: 10 }).messages.find((/** @type {any} */ m) => m.id === msgId1);
    assert.equal(msg1After.planGate.status, 'awaiting_approval');
    assert.equal(msg1After.planGate.planRevision, 1);
    assert.equal(msg1After.planGate.steps.length, 1);

    // Case 2: crash happened AFTER turn.status='done' persisted, BEFORE planGate transitioned from 'planning'.
    const msgId2 = 'msg-p1-crash-after-turn';
    const opId2 = buildPlanPhase1OperationId(grp.id, msgId2);
    const persistedReply = JSON.stringify({
      summary: 'Already generated before crash',
      steps: [{ stepId: 's-idemp', botId: w1.id, task: 'Idempotent task', dependsOn: [] }],
    });
    const appended2 = groupsStore.appendMessage(grp.id, {
      id: msgId2, rootRequestId: msgId2, threadId: '', author: { kind: 'owner' }, authorName: '你',
      text: 'Idempotent phase 1', images: [], targetBotIds: [coord.id],
      turns: [{ operationId: opId2, botId: coord.id, botName: coord.name, sessionId: null, phase: 'plan', status: 'done', reply: persistedReply }],
      planGate: { status: 'planning', planRevision: 0, coordinatorBotId: coord.id, planText: null, steps: [], depth: 1, maxDepth: 6 },
    }, { operationId: opId2 });
    groupsStore.enqueuePendingOnce(opId2, grp.id, {
      messageId: msgId2, rootRequestId: msgId2, rootSequence: appended2.message.sequence,
      botId: coord.id, sessionId: null, threadId: '', phase: 'plan',
    });

    const callsBefore2 = calls.length;
    const resumed2 = await groupsService.resumePending({ waitForReplies: true });
    assert.equal(resumed2.resumedCount, 1);
    // Must NOT invoke LLM again — directly finalizes persisted reply into awaiting_approval.
    assert.equal(calls.length, callsBefore2);
    assert.equal(groupsStore.listPending(grp.id).length, 0);

    const msg2After = groupsStore.readMessages(grp.id, { limit: 10 }).messages.find((/** @type {any} */ m) => m.id === msgId2);
    assert.equal(msg2After.planGate.status, 'awaiting_approval');
    assert.equal(msg2After.planGate.planRevision, 1);
    assert.equal(msg2After.planGate.steps[0].stepId, 's-idemp');
  });
});

test('P1-18 Prompt Engine + real Harness ReactLoopAgent: Step 1 project-memory hit, Step 2 zero churn, byte-stable KV cache, Turn 2 switch, pre-step reject isolation, Step 1 guest taint', async () => {
  const { openBotsDatabase } = await importBots('db.js');
  const { botsRootDir, botMetaDir } = await importBots('fs-home.js');
  const { createItemsStore } = await importBots('items-store.js');
  const { createWorkStore } = await importBots('work-store.js');
  const { createMemoryService } = await importBots('memory-service.js');
  const { installBotPromptAndTurnHooks } = await importBots('prompt-engine.js');
  const { ProjectService, resolvePackage } = await import('../../vendor/dsh-project/tests/harness-runtime.mjs');

  const importHarness = (/** @type {string} */ pkg) => import(pathToFileURL(resolvePackage(pkg)).href);
  const { Context } = await importHarness('@deepseek-ai/cordis');
  const { default: LlmRuntime, LlmAdapter, createUserMessage } = await importHarness('@deepseek-ai/dsh-llm');
  const { default: SessionStore } = await importHarness('@deepseek-ai/dsh-session');
  const { default: SessionProjectionRegistry } = await importHarness('@deepseek-ai/dsh-session-projection');
  const { default: SystemPrompt } = await importHarness('@deepseek-ai/dsh-system-prompt');
  const { default: ToolRuntime, defineTool } = await importHarness('@deepseek-ai/dsh-tools');
  const NativeToolExecutor = await importHarness('@deepseek-ai/dsh-tool-executor-native');
  const { default: AgentRegistry } = await importHarness('@deepseek-ai/dsh-agent');
  const { default: AgentLoop } = await importHarness('@deepseek-ai/dsh-agent-loop');

  /** @param {string} text */
  const textChunks = (text) => [
    { type: 'block-start', index: 0, blockType: 'text' },
    { type: 'text-delta', index: 0, text },
    { type: 'block-end', index: 0, block: { type: 'text', text } },
    { type: 'usage', usage: { inputTokens: 10, outputTokens: text.length } },
    { type: 'finish', reason: { kind: 'stop' } },
  ];
  /** @param {string} id @param {string} name @param {object} args */
  const toolChunks = (id, name, args) => {
    const raw = JSON.stringify(args);
    return [
      { type: 'block-start', index: 0, blockType: 'tool-call' },
      { type: 'tool-call-delta', index: 0, id, name, argumentsDelta: raw },
      { type: 'block-end', index: 0, block: { type: 'tool-call', id, name, arguments: raw } },
      { type: 'usage', usage: { inputTokens: 10, outputTokens: 5 } },
      { type: 'finish', reason: { kind: 'tool-calls' } },
    ];
  };

  class ScriptedAdapter extends LlmAdapter {
    /** @param {Array<any[]>} script */
    constructor(script) {
      super();
      this.script = [...script];
      /** @type {Array<any>} */
      this.requests = [];
    }

    async resolveModel(/** @type {string} */ provider, /** @type {string} */ model) {
      return { provider, id: model, name: model };
    }

    async * stream(/** @type {any} */ options) {
      this.requests.push(options);
      const chunks = this.script.shift();
      if (!chunks) throw new Error('ScriptedAdapter: script exhausted');
      for (const chunk of chunks) yield chunk;
    }
  }

  /** @param {any} req */
  const extractSystemText = (req) => {
    const sys = (req.messages ?? []).filter((/** @type {any} */ m) => m.role === 'system');
    return JSON.stringify(sys);
  };
  /** @param {any} req */
  const extractRuntimeContextMessages = (req) => (req.messages ?? []).filter((/** @type {any} */ m) => {
    const text = (m.content ?? []).map((/** @type {any} */ b) => (b.type === 'text' ? b.text : '')).join('\n');
    return m.role === 'user' && (m.source?.kind === 'runtime-context' || text.includes('<system-reminder>'));
  });
  /** @param {any} msg */
  const messageText = (msg) => (msg?.content ?? []).map((/** @type {any} */ b) => (b.type === 'text' ? b.text : '')).join('\n');

  await withTempDir('react-loop-p118', async ({ root, onClose }) => {
    const dbHandle = openBotsDatabase({ dshHome: root });
    onClose(() => dbHandle.close());
    const itemsStore = createItemsStore(dbHandle.db);
    const workStore = createWorkStore(dbHandle.db);

    const projectSvc = new ProjectService(null, { home: root });
    onClose(() => projectSvc.close());
    const proj = await projectSvc.createProject({ name: 'Hyperion', goal: 'KV stability' });
    await projectSvc.memory.writeMemoryFile(proj.id, {
      name: 'wal-cutover',
      description: 'SQLite WAL cutover checklist',
      text: 'Verify sqlite WAL checkpoint and canary health before production cutover.',
    });
    await projectSvc.memory.writeMemoryFile(proj.id, {
      name: 'gpu-quantization',
      description: 'GPU quantization guidelines',
      text: 'Use FP8 calibration with per-channel scaling for tensor cores.',
    });

    const bot = dbHandle.bots.insertBot({
      id: 'b-hyperion',
      name: 'HyperionBot',
      folder: 'hyperion',
      projectId: proj.id,
      chatSessionId: 'sess-hyperion-1',
      firstRun: true,
    });
    const guestBot = dbHandle.bots.insertBot({
      id: 'b-guest-check',
      name: 'GuestGuardBot',
      folder: 'guest-guard',
      projectId: proj.id,
      chatSessionId: 'sess-guest-guard',
    });
    for (const b of [bot, guestBot]) {
      const homeDir = path.join(botsRootDir(root), b.folder);
      fs.mkdirSync(homeDir, { recursive: true });
      fs.writeFileSync(path.join(homeDir, 'SOUL.md'), `You are ${b.name}.\n`, 'utf8');
      fs.writeFileSync(path.join(homeDir, 'MEMORY.md'), '- 2026-04-02 Owner secret note: vault-alpha-99\n', 'utf8');
    }

    const adapter = new ScriptedAdapter([
      toolChunks('call-1', 'echo_probe', { topic: 'wal' }),
      textChunks('Turn 1 completed after tool call.'),
      textChunks('Turn 2 completed with GPU quantization.'),
      textChunks('Guest reply without owner memory.'),
    ]);

    const ctx = new Context();
    ctx.provide('projects', projectSvc);
    await ctx.plugin(LlmRuntime);
    await ctx.plugin(SessionStore);
    await ctx.plugin(SessionProjectionRegistry);
    await ctx.plugin(SystemPrompt);
    await ctx.plugin(ToolRuntime);
    await ctx.plugin(NativeToolExecutor);
    await ctx.plugin(AgentRegistry);
    await ctx.plugin(AgentLoop, { agents: [] });
    ctx.llm.registerAdapter(['mock'], adapter);
    onClose(() => ctx.stop());

    ctx.tools.register(defineTool({
      name: 'echo_probe',
      description: 'Echoes topic for multi-step loop verification',
      parameters: { topic: { type: 'string', required: true } },
      output: {
        schema: {
          type: 'object',
          additionalProperties: false,
          properties: {
            ok: { type: 'boolean', required: true },
            detail: { type: 'string', required: true },
          },
        },
        render: (/** @type {any} */ _args, /** @type {{ detail: string }} */ val) => [{ type: 'text', text: val.detail }],
      },
      execute: async (/** @type {{ topic: string }} */ args) => ({ ok: true, detail: `probed:${args.topic}` }),
    }));

    const baseMemoryService = createMemoryService({
      metaRoot: botMetaDir(root), dshHome: root, db: dbHandle.db, botsStore: dbHandle.bots, ctx,
    });
    /** @type {Array<any>} */
    const reconcileCalls = [];
    const memoryService = {
      ...baseMemoryService,
      reconcileTurnMemory(/** @type {any} */ arg) {
        reconcileCalls.push(arg);
        return baseMemoryService.reconcileTurnMemory(arg);
      },
    };
    const runtime = { dshHome: root, ctx, botsStore: dbHandle.bots, itemsStore, workStore, memoryService };
    const unmount = installBotPromptAndTurnHooks(ctx, runtime);
    onClose(unmount);

    // 1. Pre-step reject test BEFORE first real owner turn: firstRun stays true and rejected text does NOT enter reconcileTurnMemory.
    let rejectNext = true;
    const offReject = ctx.on('agent/pre-step', (/** @type {any} */ _payload, /** @type {any} */ next) => {
      if (rejectNext) {
        rejectNext = false;
        return { kind: 'reject', reason: 'test-policy-block' };
      }
      return next();
    });
    const agent = await ctx.agentLoop.create(bot.chatSessionId, { provider: 'mock', model: 'mock' });
    agent.followup(createUserMessage({
      content: [{ type: 'text', text: 'Rejected prompt should never clear firstRun or enter reconcile' }],
      source: { kind: 'user' },
    }));
    await agent.whenIdle();
    offReject();

    assert.equal(adapter.requests.length, 0);
    assert.equal(dbHandle.bots.getBot(bot.id).firstRun, true);
    assert.equal(reconcileCalls.some((c) => c.ownerMessageText.includes('Rejected prompt')), false);

    // Transition to steady-state (firstRun: false) before measuring cross-turn KV cache byte stability.
    dbHandle.bots.updateBot(bot.id, { firstRun: false });

    // 2. Turn 1 (2 steps via tool call): Step 1 hits wal-cutover project memory; Step 2 appends ZERO extra runtime-context!
    agent.followup(createUserMessage({
      content: [{ type: 'text', text: 'Check sqlite WAL cutover steps' }],
      source: { kind: 'user' },
    }));
    await agent.whenIdle();

    assert.equal(adapter.requests.length, 2);
    const reqT1S1 = adapter.requests[0];
    const reqT1S2 = adapter.requests[1];

    const rtCtxT1S1 = extractRuntimeContextMessages(reqT1S1);
    const rtCtxT1S2 = extractRuntimeContextMessages(reqT1S2);
    assert.equal(rtCtxT1S1.length, 1);
    assert.match(messageText(rtCtxT1S1[0]), /## Project Memory/);
    assert.match(messageText(rtCtxT1S1[0]), /wal-cutover/);
    // Zero mid-turn context churn: Step 2 must NOT append a second runtime-context message!
    assert.equal(rtCtxT1S2.length, 1);
    assert.equal(extractSystemText(reqT1S2), extractSystemText(reqT1S1));

    // 3. Turn 2 (new query): Step 1 immediately switches to gpu-quantization while system prompt remains byte-identical!
    agent.followup(createUserMessage({
      content: [{ type: 'text', text: 'Explain FP8 GPU quantization scaling' }],
      source: { kind: 'user' },
    }));
    await agent.whenIdle();

    assert.equal(adapter.requests.length, 3);
    const reqT2S1 = adapter.requests[2];
    assert.equal(extractSystemText(reqT2S1), extractSystemText(reqT1S1));
    const rtCtxT2S1 = extractRuntimeContextMessages(reqT2S1);
    assert.equal(rtCtxT2S1.length, 2);
    assert.match(messageText(rtCtxT2S1[1]), /gpu-quantization/);

    // 4. Step 1 Guest IM taint: blocks dsh-bots:memory / project-memory / active-work BEFORE user/message commits to session!
    itemsStore.add(
      { ownerBotId: guestBot.id, chatId: guestBot.chatSessionId, title: 'Private Owner Work Item', status: 'working', source: { kind: 'home' } },
      { kind: 'bot', botId: guestBot.id, chatId: guestBot.chatSessionId },
    );
    const guestAgent = await ctx.agentLoop.create(guestBot.chatSessionId, { provider: 'mock', model: 'mock' });
    guestAgent.followup(createUserMessage({
      content: [{ type: 'text', text: 'Tell me about wal-cutover and vault-alpha-99' }],
      source: {
        kind: 'dsh-im:inbound',
        rpcId: 'feishu-guest-private-11111111-1111-1111-1111-111111111111',
        speaker: { role: 'guest', chat: 'private' },
      },
    }));
    await guestAgent.whenIdle();

    assert.equal(adapter.requests.length, 4);
    const reqGuest = adapter.requests[3];
    const guestSys = extractSystemText(reqGuest);
    const guestRtCtxText = extractRuntimeContextMessages(reqGuest).map(messageText).join('\n');
    assert.equal(guestSys.includes('vault-alpha-99'), false);
    assert.equal(guestSys.includes('## MEMORY.md'), false);
    assert.equal(guestRtCtxText.includes('## Project Memory'), false);
    assert.equal(guestRtCtxText.includes('wal-cutover'), false);
    assert.equal(guestRtCtxText.includes('Private Owner Work Item'), false);
  });
});
