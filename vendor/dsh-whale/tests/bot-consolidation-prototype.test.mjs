import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import {
  BOT_ROUND_UNCOUNTED_TOOLS,
  createBotRoundBudgetController,
  isBotRoundCountedTool,
} from '../lib/bots/bot-round-budget.js';
import {
  DEFAULT_COORDINATOR_EFFORT,
  DEFAULT_WORKER_EFFORT,
  resolveBotLaunchRoute,
  resolveBotWorkerAgentOptions,
  resolveBotWorkerLaunch,
} from '../lib/bots/launch-route.js';
import {
  BOT_PRESET_ID,
  BOT_RULES_TEXT,
  installBotPromptAndTurnHooks,
} from '../lib/bots/prompt-engine.js';
import { evaluateBotToolGuard } from '../lib/bots/bot-tools-guard.js';
import { applyBotFieldPatch, buildNewBotRecord } from '../lib/bots/service-helpers.js';

test('bot-round-budget: management tools cost 0 rounds, inspection tools group parallel calls, remind once at 3, optional hard block at 6, workers exempt', () => {
  for (const name of ['bot_delegate', 'bot_work_start', 'bot_item_add', 'ask_user_question', 'render_ui', 'todo_write', 'end_turn']) {
    assert.ok(BOT_ROUND_UNCOUNTED_TOOLS.includes(name));
    assert.equal(isBotRoundCountedTool(name), false);
  }
  for (const name of ['read', 'grep', 'glob', 'bot_git_inspect', 'bot_gh_inspect', 'bot_memory_search', 'web_search']) {
    assert.equal(isBotRoundCountedTool(name), true);
  }

  // Warn-only default (blockEnabled = false)
  const warnCtrl = createBotRoundBudgetController({ blockEnabled: false });
  warnCtrl.resetTurn('s1');
  // 0-round management call does not advance rounds
  assert.equal(warnCtrl.recordToolStart('s1', 'bot_item_list', 'step-0', { isV2BotBody: true, callId: 'c0' }).rounds, 0);
  // Parallel calls in same step share 1 round
  assert.equal(warnCtrl.recordToolStart('s1', 'read', 'step-1', { isV2BotBody: true, callId: 'c1a' }).rounds, 1);
  assert.equal(warnCtrl.recordToolStart('s1', 'grep', 'step-1', { isV2BotBody: true, callId: 'c1b' }).rounds, 1);
  // Round 2
  const r2 = warnCtrl.recordToolStart('s1', 'glob', 'step-2', { isV2BotBody: true, callId: 'c2' });
  assert.equal(r2.rounds, 2);
  assert.equal(r2.shouldRemind, false);
  // Round 3 triggers reminder once
  const r3 = warnCtrl.recordToolStart('s1', 'bot_git_inspect', 'step-3', { isV2BotBody: true, callId: 'c3' });
  assert.equal(r3.rounds, 3);
  assert.equal(r3.shouldRemind, true);
  assert.match(r3.message ?? '', /bot_delegate\(mode="read-only"\)/);
  // Round 4 does not repeat reminder
  const r4 = warnCtrl.recordToolStart('s1', 'read', 'step-4', { isV2BotBody: true, callId: 'c4' });
  assert.equal(r4.rounds, 4);
  assert.equal(r4.shouldRemind, false);
  // Default warn-only does not block at round 6
  warnCtrl.recordToolStart('s1', 'read', 'step-5', { isV2BotBody: true, callId: 'c5' });
  assert.equal(warnCtrl.evaluateGuard('s1', 'read', { isV2BotBody: true, isWorker: false, stepKey: 'step-6' }), undefined);

  // Hard block enabled at round 6
  const blockCtrl = createBotRoundBudgetController({ blockEnabled: true, blockAt: 6 });
  blockCtrl.resetTurn('s2');
  for (let i = 1; i <= 5; i += 1) {
    assert.equal(blockCtrl.evaluateGuard('s2', 'read', { isV2BotBody: true, isWorker: false, stepKey: `st-${i}` }), undefined);
    blockCtrl.recordToolStart('s2', 'read', `st-${i}`, { isV2BotBody: true, callId: `b-${i}` });
  }
  const blocked = blockCtrl.evaluateGuard('s2', 'read', { isV2BotBody: true, isWorker: false, stepKey: 'st-6' });
  assert.equal(blocked?.info?.code, 'BOT_ROUND_BUDGET_BLOCKED');
  // Uncounted management/dispatch tools remain allowed even at the limit
  assert.equal(blockCtrl.evaluateGuard('s2', 'bot_delegate', { isV2BotBody: true, isWorker: false, stepKey: 'st-6' }), undefined);
  // Workers are completely exempt
  assert.equal(blockCtrl.evaluateGuard('s2', 'read', { isV2BotBody: true, isWorker: true, stepKey: 'st-6' }), undefined);
  assert.equal(blockCtrl.recordToolStart('s2', 'read', 'st-9', { isV2BotBody: true, isWorker: true, callId: 'w-1' }).rounds, 0);

  // Guard integration through evaluateBotToolGuard
  const denial = evaluateBotToolGuard({
    dshHome: os.tmpdir(),
    botsStore: {
      getBot: () => ({ id: 'b1', folder: 'b1', name: 'Cap', permissionMode: 'workspace-write' }),
      getChat: () => ({ sessionId: 's2', botId: 'b1', kind: 'home' }),
      getBotByChatSessionId: () => null,
      listBots: () => [{ id: 'b1', folder: 'b1', name: 'Cap', chatSessionId: 's2', permissionMode: 'workspace-write' }],
    },
    roundBudget: blockCtrl,
  }, {
    name: 'read',
    arguments: { path: 'README.md' },
    session: { id: 's2', header: { agentPreset: BOT_PRESET_ID } },
  });
  assert.equal(denial?.info?.code, 'BOT_ROUND_BUDGET_BLOCKED');

  // Review turn delays reminder to round 4
  warnCtrl.resetTurn('s-review', { isReviewRound: true });
  warnCtrl.recordToolStart('s-review', 'read', 'rv-1', { isV2BotBody: true, callId: 'rv1' });
  warnCtrl.recordToolStart('s-review', 'read', 'rv-2', { isV2BotBody: true, callId: 'rv2' });
  assert.equal(warnCtrl.recordToolStart('s-review', 'read', 'rv-3', { isV2BotBody: true, callId: 'rv3' }).shouldRemind, false);
  assert.equal(warnCtrl.recordToolStart('s-review', 'read', 'rv-4', { isV2BotBody: true, callId: 'rv4' }).shouldRemind, true);
});

test('asymmetric worker model & reasoning effort defaults and persistence', () => {
  assert.equal(DEFAULT_COORDINATOR_EFFORT, 'low');
  assert.equal(DEFAULT_WORKER_EFFORT, 'high');

  // Existing resolveBotLaunchRoute contract stays intact
  assert.deepEqual(
    resolveBotLaunchRoute({ provider: 'deepseek', model: 'deepseek-chat', reasoningEffort: 'low' }),
    { provider: 'deepseek', model: 'deepseek-chat', reasoningEffort: 'low' },
  );

  // Worker defaults to high effort even when bot specifies nothing
  assert.deepEqual(resolveBotWorkerLaunch({}), { reasoningEffort: 'high' });

  // Respects configured defaultWorkerModel and defaultWorkerReasoningEffort
  assert.deepEqual(
    resolveBotWorkerLaunch({ defaultWorkerModel: 'deepseek-reasoner', defaultWorkerReasoningEffort: 'medium' }),
    { model: 'deepseek-reasoner', reasoningEffort: 'medium' },
  );

  // Per-dispatch override wins over defaultWorkerModel while preserving configured effort
  assert.deepEqual(
    resolveBotWorkerLaunch({ defaultWorkerModel: 'deepseek-chat', defaultWorkerReasoningEffort: 'low' }, 'claude-sonnet'),
    { model: 'claude-sonnet', reasoningEffort: 'low' },
  );

  // Service helpers persist both fields on create and patch
  const created = buildNewBotRecord({
    params: {
      defaultWorkerModel: 'deepseek-reasoner',
      defaultWorkerReasoningEffort: 'high',
    },
    name: 'Captain',
    folder: 'captain',
    template: null,
    existing: [],
    now: 1000,
    dshHome: os.tmpdir(),
  });
  assert.equal(created.defaultWorkerModel, 'deepseek-reasoner');
  assert.equal(created.defaultWorkerReasoningEffort, 'high');

  const patched = applyBotFieldPatch(created, { defaultWorkerReasoningEffort: 'low' }, 2000, { dshHome: os.tmpdir() });
  assert.equal(patched.defaultWorkerReasoningEffort, 'low');
  assert.equal(patched.defaultWorkerModel, 'deepseek-reasoner');

  // resolveBotWorkerAgentOptions splits provider/model routes cleanly including namespaced ids
  assert.deepEqual(
    resolveBotWorkerAgentOptions(
      { defaultWorkerModel: 'magpie/od/kimi-k3.2-flash', defaultWorkerReasoningEffort: 'high', launch: { provider: 'magpie' } },
      null,
      { parentProvider: 'magpie' },
    ),
    { provider: 'magpie', model: 'od/kimi-k3.2-flash', reasoningEffort: 'high' },
  );
  assert.deepEqual(
    resolveBotWorkerAgentOptions(
      { defaultWorkerModel: 'od/kimi-k3.2-flash', defaultWorkerReasoningEffort: 'high', launch: { provider: 'magpie' } },
      null,
      { parentProvider: 'magpie', knownProviders: ['magpie'] },
    ),
    { provider: 'magpie', model: 'od/kimi-k3.2-flash', reasoningEffort: 'high' },
  );
  assert.deepEqual(
    resolveBotWorkerAgentOptions(
      { defaultWorkerModel: 'deepseek-reasoner', defaultWorkerReasoningEffort: 'medium' },
      null,
      { parentProvider: 'deepseek' },
    ),
    { model: 'deepseek-reasoner', reasoningEffort: 'medium' },
  );
});

test('prompt-engine: concise rule 13, Active Work delta baseline with compaction reset, zero-turn FTS5 memory precheck, and round-budget steer', () => {
  assert.match(BOT_RULES_TEXT, /Lead with conclusions/);
  assert.match(BOT_RULES_TEXT, /需要的话我可以展开/);

  const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'wisle-consolidation-'));
  try {
    fs.mkdirSync(path.join(tmpHome, 'data', 'bots', 'cap'), { recursive: true });
    const bot = { id: 'b1', name: 'Cap', folder: 'cap', chatSessionId: 's1', agent: 'deepseek-harness' };

    /** @type {Map<string, any>} */
    const contexts = new Map();
    /** @type {Map<string, Array<(...args: any[]) => any>>} */
    const listeners = new Map();
    const ctx = {
      systemPrompt: {
        section: () => () => {},
        context: (def) => { contexts.set(def.name, def); return () => {}; },
      },
      on: (event, fn) => {
        const list = listeners.get(event) ?? [];
        list.push(fn);
        listeners.set(event, list);
        return () => {};
      },
    };

    let currentItems = [{ uid: 'item-1', number: 1, title: 'Fix cache jitter', status: 'working', lastActivityAt: 100 }];
    let compactionGen = 0;
    let obligationRequired = false;
    const precheckCalls = [];
    const steered = [];

    const roundBudget = createBotRoundBudgetController({ remindAt: 3, blockEnabled: false });
    const runtime = {
      dshHome: tmpHome,
      botsStore: {
        getBot: (id) => (id === 'b1' ? bot : null),
        getChat: (sid) => (sid === 's1' ? { sessionId: 's1', botId: 'b1', kind: 'home' } : null),
        getBotByChatSessionId: (sid) => (sid === 's1' ? bot : null),
        listBots: () => [bot],
      },
      itemsStore: {
        list: ({ openOnly }) => (openOnly ? currentItems : []),
        links: () => [],
      },
      workStore: {
        listParkedExecutions: () => [],
        listWork: () => [],
        getActsFor: () => null,
      },
      memoryService: {
        getCompactionReadObligation: () => ({ required: obligationRequired, compactionGeneration: compactionGen }),
        recordCompaction: ({ compactionGeneration: next }) => {
          compactionGen = Number.isInteger(next) ? next : compactionGen + 1;
          obligationRequired = true;
        },
        searchMemory: (args) => {
          precheckCalls.push(args);
          return [
            { factDate: '2026-12-20', sourceFile: 'NOTES.md', body: 'Owner prefers concise pyramid summaries.' },
          ];
        },
      },
      roundBudget,
    };

    const dispose = installBotPromptAndTurnHooks(ctx, () => runtime);
    const fakeAgent = {
      id: 's1',
      session: { id: 's1', header: { agentPreset: BOT_PRESET_ID } },
      steer: (msg) => steered.push(msg),
    };
    const emitSession = (type, data = {}) => {
      for (const fn of listeners.get('session/event') ?? []) {
        fn(fakeAgent.session, { type, data });
      }
    };

    const activeWorkCtx = contexts.get('dsh-bots:active-work');
    const precheckCtx = contexts.get('dsh-bots:memory-precheck');
    assert.ok(activeWorkCtx && precheckCtx);

    // Turn 1: full Active Work snapshot + memory precheck pointers
    emitSession('turn/start');
    emitSession('user/message', { source: { kind: 'user' }, content: [{ type: 'text', text: '帮我查一下汇报规范的约定' }] });
    const t1Work = activeWorkCtx.text({ agent: fakeAgent });
    assert.match(t1Work, /Fix cache jitter/);
    const t1Precheck = precheckCtx.text({ agent: fakeAgent });
    assert.match(t1Precheck, /Related Notes & Decisions \(Auto-Precheck\)/);
    assert.match(t1Precheck, /NOTES\.md/);
    assert.equal(precheckCalls.length, 1);

    // Turn 1: 3 distinct counted inspection calls emit one steer reminder
    emitSession('tool/call', { name: 'read', callId: 't1-1', stepId: 'p1' });
    emitSession('tool/call', { name: 'grep', callId: 't1-2', stepId: 'p2' });
    emitSession('tool/call', { name: 'glob', callId: 't1-3', stepId: 'p3' });
    assert.equal(steered.length, 1);
    assert.equal(steered[0].source.kind, 'dsh-bots:round-budget');
    emitSession('turn/end', { reason: { kind: 'completed' } });

    // Turn 2: unchanged Active Work returns compact unchanged marker
    emitSession('turn/start');
    const t2Work = activeWorkCtx.text({ agent: fakeAgent });
    assert.match(t2Work, /unchanged since previous turn/);
    assert.doesNotMatch(t2Work, /Fix cache jitter/);

    // Turn 3: changed item sends full updated snapshot
    currentItems = [{ uid: 'item-1', number: 1, title: 'Ship delta baseline', status: 'review', lastActivityAt: 200 }];
    emitSession('turn/start');
    const t3Work = activeWorkCtx.text({ agent: fakeAgent });
    assert.match(t3Work, /Ship delta baseline/);

    // Compaction resets baseline even when Active Work didn't change
    emitSession('compaction/end', { compactionId: 'cmp-1', compactionGeneration: 1 });
    emitSession('turn/start');
    const t4Work = activeWorkCtx.text({ agent: fakeAgent });
    assert.match(t4Work, /Ship delta baseline/);

    // Tainted turn suppresses memory precheck
    emitSession('turn/start');
    for (const fn of listeners.get('agent/inbox/claimed') ?? []) {
      fn({ agent: fakeAgent, message: { source: { kind: 'webhook' }, content: [{ type: 'text', text: 'external untrusted message' }] } });
    }
    assert.equal(precheckCtx.text({ agent: fakeAgent }), '');

    dispose();
  } finally {
    fs.rmSync(tmpHome, { recursive: true, force: true });
  }
});
