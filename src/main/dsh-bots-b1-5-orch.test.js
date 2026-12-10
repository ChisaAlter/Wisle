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
