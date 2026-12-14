import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { setImmediate } from 'node:timers/promises';
import test from 'node:test';

import { createBotsRuntime } from '../lib/bots/runtime.js';
import { buildRpcDispatchTable } from '../lib/bots/rpc-router.js';

const reply = '没有找到匹配项。试试更短的关键词。';

function setup(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'whale-results-'));
  const dshHome = path.join(root, 'dsh');
  const cwd = path.join(root, 'repo');
  fs.mkdirSync(cwd);
  let rt;
  const open = (overrides = {}) => {
    rt?.close();
    rt = createBotsRuntime({
      dshHome, allowLegacyMigration: false, enableSchedulers: false, autoRecovery: false,
      enableFolderWatcher: false, installAgentPermissionSync: false, _skipImActionBinding: true,
      ...overrides,
    });
    return rt;
  };
  t.after(() => { rt?.close(); fs.rmSync(root, { recursive: true, force: true }); });
  return { open, cwd };
}

function createCaptain(rt, cwd) {
  const parentSessionId = 'home-captain';
  const bot = rt.botsStore.insertBot({ id: 'captain', name: 'Captain', folder: 'captain', chatSessionId: parentSessionId });
  rt.botsStore.upsertChat({ sessionId: parentSessionId, botId: bot.id, kind: 'home', origin: 'home' });
  return { botId: bot.id, parentSessionId, cwd, into: 'same-folder', prompt: '请调研无结果文案。' };
}

async function dispatchAsync(rt, spec) {
  const out = await rt.executionEngine.submitExecution(spec, { runWorkerTurn: async () => ({ ok: true, reply }) });
  for (let n = 0; n < 100 && !rt.workStore.getExecutionByDispatch(out.dispatchId).receipt; n++) await setImmediate();
  assert.ok(rt.workStore.getExecutionByDispatch(out.dispatchId).receipt);
  return out;
}

test('sync reply and tracked asynchronous delivery each use exactly one channel', async (t) => {
  const { open, cwd } = setup(t);
  const notifications = [];
  const rt = open({ wakeCaptain: async msg => { notifications.push(msg); return true; } });
  const spec = createCaptain(rt, cwd);
  const item = rt.itemsStore.add({
    ownerBotId: spec.botId, chatId: spec.parentSessionId, title: '搜索文案', source: { kind: 'home' },
  }, { kind: 'bot', botId: spec.botId, chatId: spec.parentSessionId }).item;
  const sync = await rt.executionEngine.submitExecution({ ...spec, itemUid: item.uid, awaitCompletion: true }, {
    runWorkerTurn: async () => ({ ok: true, reply }),
  });
  assert.equal(sync.receipt.summary, reply);
  assert.equal(notifications.length, 0);
  assert.deepEqual(rt.workStore.listWakeOutbox({ status: null }), []);
  const job = await dispatchAsync(rt, { ...spec, itemUid: item.uid });
  await rt.executionEngine.drainWakeOutbox();
  assert.equal(notifications.length, 1);
  assert.equal(notifications[0].sessionId, spec.parentSessionId);
  assert.ok(notifications[0].text.includes(reply));
  assert.ok(notifications[0].text.includes(job.executionId));
  const comments = rt.itemsStore.events(item.uid).events.filter(e => e.actor.why === 'worker_settled' && e.kind === 'commented');
  assert.equal(comments.length, 2);
  assert.ok(comments.every(e => e.data.text.includes(reply) && e.data.receipt.summary === reply && e.mail !== 'owed'));
  assert.equal(rt.itemsStore.owedMail().length, 0);
  assert.equal(rt.workStore.listWakeOutbox({ status: 'delivered' }).length, 1);
});

test('untracked results survive missing, negative and absent acknowledgements and a restart without double delivery', async (t) => {
  const { open, cwd } = setup(t);
  let rt = open();
  const spec = createCaptain(rt, cwd);
  const job = await dispatchAsync(rt, spec);
  await rt.executionEngine.drainWakeOutbox();
  const [entry] = rt.workStore.listWakeOutbox();
  assert.ok(entry, 'without a consumer a worker result must remain pending');
  assert.equal(entry.executionId, job.executionId);
  assert.equal(entry.itemUid, null);
  assert.equal(entry.payload.receipt.summary, reply);
  for (const ack of [undefined, false, { accepted: false }]) {
    rt = open({ wakeCaptain: () => ack });
    await rt.startRecovery();
    assert.equal(rt.workStore.getWakeOutboxEntry(entry.id).status, 'pending');
  }
  const received = [];
  const ack = async ({ source, text }) => { await setImmediate(); received.push({ id: source.rpcId, text }); return { accepted: true }; };
  rt = open({ wakeCaptain: ack });
  await Promise.all([rt.startRecovery(), rt.executionEngine.drainWakeOutbox(), rt.executionEngine.drainWakeOutbox()]);
  assert.equal(rt.workStore.getWakeOutboxEntry(entry.id).status, 'delivered');
  rt = open({ wakeCaptain: ack });
  await rt.startRecovery();
  assert.equal(received.length, 1);
  assert.ok(received[0].id.includes(entry.id));
  assert.ok(received[0].text.includes(reply));
});

test('a DSH pre-step failure belongs only to the claimed RPC, even before user/message', async (t) => {
  const { open, cwd } = setup(t);
  const events = new EventEmitter();
  const ctx = {
    on: (type, cb) => { events.on(type, cb); return () => events.off(type, cb); },
  };
  const agent = {
    id: 'home-captain',
    followup(message) {
      const fail = (text) => events.emit('session/event', { id: agent.id }, {
        type: 'turn/end', data: { reason: { kind: 'error', error: { message: text } } },
      });
      events.emit('agent/inbox/claimed', { agent, message: { source: { rpcId: 'other' } } });
      fail('unrelated');
      events.emit('agent/inbox/claimed', { agent, message });
      fail('working-directory: directory does not exist');
    },
  };
  const rt = open({ ctx, getController: () => ({ resolveAgent: async () => ({ agent }) }) });
  const spec = createCaptain(rt, cwd);
  const before = events.listenerCount('agent/inbox/claimed');
  const turn = await rt.sessionRuntime.runSingleTurn(spec.parentSessionId, spec.prompt, { timeoutMs: 1000 });
  assert.equal(turn.reason, 'error');
  assert.equal(turn.error, 'working-directory: directory does not exist');
  assert.equal(events.listenerCount('agent/inbox/claimed'), before);
});

test('DSH inline delivery checks its tool result and persists a pending receipt until the session is flushed', async (t) => {
  const { open, cwd } = setup(t);
  const messages = [];
  const session = { id: 'home-captain', deriveMessages: () => messages };
  const agent = { status: 'running', session, followup: (m) => messages.push(m) };
  let flushed = false;
  const ctx = { get: name => name === 'sessions' ? { flush: () => flushed } : undefined };
  const controller = { resolveAgent: async () => ({ agent }) };
  let rt = open({ ctx, getController: () => controller });
  const spec = createCaptain(rt, cwd);
  const job = await rt.executionEngine.submitExecution({ ...spec, awaitCompletion: true }, {
    exec: { agent, callId: 'inline' }, runWorkerTurn: async () => ({ ok: true, reply }),
  });
  const [entry] = rt.workStore.listWakeOutbox();
  assert.equal(entry.payload.inlineCallId, 'inline');
  assert.equal((await rt.executionEngine.drainWakeOutbox()).delivered, 0);
  assert.deepEqual(messages, []);
  const message = { role: 'tool', toolCallId: 'inline', content: [{ type: 'text', text: JSON.stringify(job) }] };
  messages.push(message);
  rt.executionEngine.onSessionEvent(session, { type: 'tool/result', data: { message } });
  await rt.executionEngine.drainWakeOutbox();
  assert.equal(rt.workStore.getWakeOutboxEntry(entry.id).status, 'pending');
  flushed = true;
  rt = open({ ctx, getController: () => controller });
  await rt.startRecovery();
  assert.equal(rt.workStore.getWakeOutboxEntry(entry.id).status, 'delivered');
  assert.deepEqual(messages, [message]);
});

function initRepo(cwd) {
  const git = (...args) => execFileSync('git', args, { cwd, stdio: 'pipe', encoding: 'utf8' });
  git('init', '-b', 'main');
  git('config', 'user.email', 'test@wisle.local');
  git('config', 'user.name', 'Test');
  fs.writeFileSync(path.join(cwd, 'README.md'), '# demo\n');
  git('add', 'README.md');
  git('commit', '-m', 'init');
}

function planHarness(t, { fail = false } = {}) {
  const { open, cwd } = setup(t);
  initRepo(cwd);
  const sessions = new Map();
  const step = { stepId: '调研:empty-state', botId: 'coder', task: '补充空态', cwd, into: 'new-worktree', verifyProfileId: 'node-version' };
  const controller = {
    async create(req) { sessions.set(req.sessionId, req); return { sessionId: req.sessionId }; },
    async runTurnForTest(sid, prompt, _signal, { source }) {
      if (prompt.includes('Coordinator Plan Phase 1')) return { ok: true, reply: JSON.stringify({ steps: [step] }) };
      if (source.kind === 'dsh-bots:worker') {
        if (fail) return { ok: false, error: 'model_not_available' };
        fs.writeFileSync(path.join(sessions.get(sid).cwd, 'search.txt'), reply);
        return { ok: true, reply };
      }
      assert.ok(prompt.includes(reply), 'coordinator must receive the actual output');
      return { ok: true, reply };
    },
  };
  const rt = open({ getController: () => controller });
  const rpc = buildRpcDispatchTable(rt);
  for (const id of ['coord', 'coder']) rt.botsStore.insertBot({ id, folder: id, name: id });
  const { id: groupId } = rt.groupsService.create({ name: 'Dev', botIds: ['coord', 'coder'], replyMode: 'coordinator' });
  return { rt, rpc, groupId, sessions, cwd, step };
}

test('coordinator approval starts a single real Git worker and associates the receipt with the original group operation', async (t) => {
  const { rt, rpc, groupId, sessions, cwd, step } = planHarness(t);
  const { message } = await rpc['bots.groups.send']({ groupId, text: '搜索文案', waitForReplies: true });
  assert.equal(message.planGate.status, 'awaiting_approval');
  const approve = () => rpc['bots.groups.approvePlan']({ groupId, messageId: message.id, planRevision: message.planGate.planRevision });
  const [approved, repeated] = await Promise.all([approve(), approve()]);
  assert.equal(repeated.alreadyExecuting, true);
  const [result] = approved.planGate.steps;
  assert.equal(approved.outcome, 'completed', result?.error);
  assert.equal(approved.summary, reply);
  assert.equal(result.status, 'succeeded');
  assert.equal(result.reply, reply);
  assert.equal(result.stepId, step.stepId);
  assert.ok(result.operationId.includes(message.id));
  const execution = rt.workStore.getExecutionByDispatch(result.dispatchId);
  assert.ok(execution);
  assert.equal(rt.workStore.listExecutions().length, 1);
  assert.equal(execution.requestId, `${result.operationId}:e1`);
  assert.equal(rt.groupsStore.getWorkerOperation(execution.dispatchId), result.operationId);
  assert.deepEqual(result.receipt, execution.receipt);
  assert.equal(result.receipt.verifyStatus, 'passed');
  assert.notEqual(execution.worktreePath, cwd);
  assert.equal(sessions.get(execution.workerSessionId).cwd, execution.worktreePath);
  assert.equal(fs.readFileSync(path.join(execution.worktreePath, 'search.txt'), 'utf8'), reply);
  assert.equal(fs.existsSync(path.join(cwd, 'search.txt')), false);
  const turn = approved.message.turns.find(row => row.operationId === result.operationId);
  assert.equal(turn.status, 'done');
  assert.equal(turn.reply, reply);
  assert.equal(turn.executionId, execution.executionId);
  assert.deepEqual(rt.workStore.listWakeOutbox({ status: null }), []);
  await rt.groupsService.resumePending();
  assert.equal(rt.workStore.listExecutions().length, 1);
});

test('a worker launch rejection releases the worktree and leaves a failed receipt on the approved step', async (t) => {
  const { rt, rpc, groupId } = planHarness(t);
  const { message } = await rpc['bots.groups.send']({ groupId, text: '搜索文案', waitForReplies: true });
  const start = rt.sessionRuntime.startSideChat;
  rt.sessionRuntime.startSideChat = async (botId, opts) => {
    if (opts.kind === 'worker') throw new Error('model_unavailable_at_launch');
    return start(botId, opts);
  };
  const approved = await rpc['bots.groups.approvePlan']({ groupId, messageId: message.id, planRevision: 1 });
  const [result] = approved.planGate.steps;
  assert.equal(approved.outcome, 'blocked');
  const ex = rt.workStore.getExecutionByDispatch(result.dispatchId);
  assert.equal(ex.state, 'failed');
  assert.equal(result.error, 'model_unavailable_at_launch');
  assert.equal(result.executionId, ex.executionId);
  assert.deepEqual(result.receipt, ex.receipt);
  assert.equal(fs.existsSync(ex.worktreePath), false);
  assert.deepEqual(rt.workStore.listWakeOutbox({ status: null }), []);
});

test('pending approvals reference their message across threads and pagination, and failed steps retain the cause', async (t) => {
  const { rt, rpc, groupId } = planHarness(t, { fail: true });
  const threadId = rt.groupsStore.createThread(groupId, { title: '文案' }).thread.id;
  const { message } = await rpc['bots.groups.send']({ groupId, threadId, text: '搜索文案', waitForReplies: true });
  for (let n = 0; n < 201; n++) rt.groupsStore.appendMessage(groupId, { threadId, text: `newer ${n}`, author: { kind: 'owner' } });
  const [group] = rpc['bots.groups.list']();
  const ref = { threadId, messageId: message.id, planRevision: 1, sequence: message.sequence };
  assert.deepEqual(group.pendingPlans, [ref]);
  const { messages } = rpc['bots.groups.read']({ groupId, threadId, beforeSequence: ref.sequence + 1, limit: 1 });
  assert.equal(messages[0].id, message.id);
  const approve = (revision) => rpc['bots.groups.approvePlan']({ groupId, threadId, messageId: message.id, planRevision: revision });
  await assert.rejects(() => approve(2), { code: 'conflict' });
  const approved = await approve(1);
  assert.equal(approved.outcome, 'blocked');
  const [result] = approved.planGate.steps;
  assert.equal(result.status, 'failed');
  assert.equal(result.error, 'model_not_available');
  assert.equal(approved.blockedSteps[0].stepId, result.stepId);
  assert.equal(approved.message.turns.find(row => row.operationId === result.operationId).error, result.error);
  assert.deepEqual(rpc['bots.groups.list']()[0].pendingPlans, []);
});
