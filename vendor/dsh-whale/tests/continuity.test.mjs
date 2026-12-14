import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { createBotsRuntime } from '../lib/bots/runtime.js';
import { buildRpcDispatchTable } from '../lib/bots/rpc-router.js';
import { botsRootDir, initBotHome } from '../lib/bots/fs-home.js';
import { installBotPromptAndTurnHooks, resolveBotForSession } from '../lib/bots/prompt-engine.js';
import { formatOwedMailPrompt as livePrompt } from '../lib/bots/session-mail.js';
import { formatOwedMailPrompt as restartPrompt } from '../lib/bots/mail-reconciler.js';

function setup(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'wisle-continuity-'));
  const dshHome = path.join(root, 'data');
  const seed = [
    { sessionId: 'ordinary', cwd: root, projections: { values: { title: 'Before adoption' } } },
    { sessionId: 'bot-home' }, { sessionId: 'side' }, { sessionId: 'worker', origin: 'subagent' },
    { sessionId: 'plugin', projections: { values: { sessionListMetadata: { presentation: { owner: 'other' } } } } },
  ];
  const sections = [];
  const ctx = {
    agentPresets: { presetForSession: (session) => session.id === 'ordinary' ? 'standard' : 'dsh-bot' },
    systemPrompt: { section: (s) => { sections.push(s); }, context: (s) => { sections.push(s); } },
  };
  const runtime = createBotsRuntime({
    ctx, dshHome, getController: () => ({ list: async () => seed }), allowLegacyMigration: false, enableSchedulers: false,
    enableFolderWatcher: false, autoRecovery: false, _skipImActionBinding: true, installAgentPermissionSync: false,
  });
  const dispose = installBotPromptAndTurnHooks(ctx, runtime);
  t.after(() => { dispose(); runtime.close(); fs.rmSync(root, { recursive: true, force: true }); });
  const bot = { id: 'captain', name: 'Owner', folder: 'owner', chatSessionId: 'bot-home' };
  const home = path.join(botsRootDir(dshHome), bot.folder);
  initBotHome(home, bot);
  runtime.botsStore.insertBot(bot);
  runtime.botsStore.upsertChat({ botId: bot.id, sessionId: 'side', kind: 'side' });
  const rpc = buildRpcDispatchTable(runtime);
  const actor = { kind: 'bot', botId: bot.id, chatId: bot.chatSessionId };
  const create = (title, extra = {}) => runtime.itemsStore.add({
    ownerBotId: bot.id, chatId: actor.chatId, title, source: { kind: 'home' }, ...extra,
  }, actor).item;
  return { root, dshHome, runtime, home, botId: bot.id, rpc, actor, create, sections };
}

test('crew: only ordinary sessions can opt into team rules; release and rejoin do not carry grants forward', async (t) => {
  const { runtime, rpc, botId, home, sections } = setup(t);
  const history = [{ type: 'user/message', data: { text: 'Before handover' } }];
  const session = { id: 'ordinary', snapshotEvents: () => history };
  const assemble = () => sections.map(s => s.text({ agent: { session } })).join('\n');
  fs.writeFileSync(path.join(home, 'CREW.md'), 'Always describe file ownership.');
  fs.writeFileSync(path.join(home, 'plan.md'), 'Private plan marker');
  fs.writeFileSync(path.join(home, 'NOTES.md'), 'Private notes marker');
  const link = (sessionId, shareRules) => rpc['bots.crew.adopt']({ botId, sessionId, shareRules });
  for (const sid of ['bot-home', 'side', 'plugin', 'worker', 'missing']) {
    await assert.rejects(async () => link(sid, true), { code: 'not_ordinary_session' });
  }
  const candidates = await rpc['bots.crew.candidates']({ botId });
  assert.deepEqual(candidates.sessions.map(row => row.sessionId), ['ordinary']);
  assert.equal(candidates.sessions[0].title, 'Before adoption');
  const original = structuredClone(history);
  const initial = rpc['bots.crew.adopt']({ botId, sessionId: 'ordinary', title: 'Original label' });
  assert.equal(initial.ok, true);
  assert.doesNotMatch(assemble(), /Always describe/);
  const { adoption } = await link('ordinary', true);
  assert.equal(adoption.shareRules, true);
  assert.equal(adoption.title, 'Original label');
  assert.equal(resolveBotForSession(runtime, { session }), null, 'preserve the ordinary tool and preset scope');
  assert.match(assemble(), /Always describe file ownership/);
  assert.doesNotMatch(assemble(), /Private|Active Work|SOUL.md|dispatched by/);
  fs.writeFileSync(path.join(home, 'CREW.md'), 'Updated team rule');
  assert.match(assemble(), /Updated team rule/);
  const release = () => rpc['bots.crew.release']({ sessionId: 'ordinary', botId, membershipEpoch: adoption.membershipEpoch });
  assert.equal(release().ok, true);
  assert.doesNotMatch(assemble(), /Updated team rule/);
  await link('ordinary', false);
  assert.equal(release().ok, false, 'a late release must not detach the next membership');
  assert.doesNotMatch(assemble(), /Updated team rule/);
  assert.deepEqual(history, original);
});

test('owner inbox counts all statuses, finds early questions and reviews, and records answers once against the original chat', async (t) => {
  const { runtime, rpc, botId, actor, create } = setup(t);
  const { itemsStore: store } = runtime;
  const ask = { questions: [{ prompt: 'Choose a language', options: [{ label: 'English' }, { label: '中文' }], recommended: 1 }] };
  const first = create('Question', { status: 'needs_you', ask });
  const review = create('Review');
  store.applyItemCommand({ type: 'submit_for_review', uid: review.uid, note: 'Evidence' }, actor);
  const waitUntil = Date.now() + 900_000;
  create('External', { status: 'waiting', waitNote: 'Waiting for supplier', waitUntil });
  const done = create('Done');
  store.close(done.uid, { status: 'done' }, { kind: 'owner' });
  const deferred = create('Later', { status: 'needs_you', ask });
  store.ownerSnooze({ items: [{ uid: deferred.uid, othersLastEventId: deferred.othersLastEventId }], until: waitUntil }, { kind: 'owner' });
  for (let i = 0; i < 100; i++) create(`Other ${i}`, { chatId: 'side' });
  const list = (options = {}) => rpc['bots.items.owner.list']({ botId, attentionFirst: true, limit: 100, ...options });
  const page = list();
  assert.equal(page.items.length, 100);
  assert.equal(page.items[0].uid, first.uid);
  const seen = rpc['bots.items.owner.opened']({ botId });
  assert.equal(seen.itemsSeen, page.latestEventId);
  assert.equal(rpc['bots.items.owner.opened']({ botId, eventId: 1 }).itemsSeen, seen.itemsSeen);
  assert.equal(page.items[0].question.data.ask.questions[0].recommended, 1);
  assert.equal(page.items[1].activeReview.summary, 'Evidence');
  assert.deepEqual(page.counts, { working: 0, planned: 100, needs_you: 2, review: 1, waiting: 1, done: 1, canceled: 0 });
  assert.deepEqual(page.pending, { needs_you: 1, review: 1 });
  assert.equal(store.needsYouCounts([{ id: botId }]).counts[botId], 2);
  assert.deepEqual(store.list({ ownerBotId: botId, now: waitUntil }).pending, { needs_you: 2, review: 1 });
  assert.equal(store.needsYouCounts([{ id: botId }], waitUntil - 1000).staleInMs, 1000);
  assert.equal(list({ statuses: ['waiting'] }).items[0].waitUntil, waitUntil);
  assert.equal(list({ statuses: ['waiting'] }).items[0].waitNote, 'Waiting for supplier');
  assert.equal(list({ statuses: ['done'] }).items[0].uid, done.uid);
  assert.equal(list({ excludeChatId: actor.chatId }).counts.needs_you, 0);
  assert.equal(list({ chatId: actor.chatId, onlyNeedsYou: true }).items.length, 2);
  const next = list({ cursor: page.nextCursor });
  assert.equal(new Set([...page.items, ...next.items].map(x => x.uid)).size, 104);
  assert.equal(next.nextCursor, null);
  const group = { botIds: [botId], id: 'my-group' };
  const groupRpc = buildRpcDispatchTable({ ...runtime, groupsStore: { getGroup: () => group } });
  const groupList = groupRpc['bots.groups.items']({ groupId: group.id, scope: 'all', onlyNeedsYou: true, limit: 1 });
  assert.equal(groupList.items[0].uid, first.uid);
  assert.equal(groupList.counts.needsYou, 2);
  assert.deepEqual(groupList.pending, page.pending);
  assert.deepEqual(groupList.counts.byBot[botId], { needsYou: 2, open: 104, total: 105 });
  for (let i = 0; i < 60; i++) store.comment(first.uid, { text: `Note ${i}` }, actor);
  const answer = () => rpc['bots.items.owner.comment']({ uid: first.uid, text: '中文', requestId: 'same-answer', questionEventId: first.questionEventId });
  assert.equal(answer().item.status, 'planned');
  assert.equal(answer().deduplicated, true);
  const detail = rpc['bots.items.owner.show']({ uid: first.uid, latest: true, limit: 5 });
  assert.equal(detail.hasMore, true);
  assert.equal(detail.item.chatId, actor.chatId);
  assert.equal(detail.events.filter(e => e.data.answers === first.questionEventId).length, 1);
  assert.deepEqual(list().pending, { needs_you: 0, review: 1 });
});

test('legacy Project history is read-only; one explicit transfer creates one linked planned task', async (t) => {
  const { runtime, dshHome, root, rpc, botId } = setup(t);
  const projectId = 'p-team';
  const dir = path.join(dshHome, 'projects', projectId);
  const file = path.join(dir, 'project.json');
  fs.mkdirSync(dir, { recursive: true });
  const workspace = path.join(root, 'repo');
  fs.mkdirSync(workspace);
  const content = JSON.stringify({ id: projectId, name: 'Old team', workspace, goal: 'Deliver v2', tasks: [
    { id: 't-one', title: 'Follow up', status: 'review', brief: 'Compare logs', output: 'Inconclusive', childName: 'Research',
      verificationReceipt: { verification: 'failed', tail: 'Missing day two' }, comments: [{ text: 'Use the same timezone' }],
      pendingNotes: ['Check the archive'] },
    { id: 't-long', title: 'A'.repeat(210), output: 'Output'.repeat(4000) },
    { id: 't-done', title: 'Accepted', status: 'resolved', output: 'Published' },
  ] });
  fs.writeFileSync(file, content);
  const list = await rpc['bots.projects.list']({});
  assert.equal(list.projects.find(row => row.id === projectId)?.kind, 'project');
  runtime.botsStore.updateBot(botId, { projectId });
  const show = () => rpc['bots.projects.history']({ botId, projectId });
  assert.equal(show().tasks.length, 3);
  assert.equal(show().tasks[0].output, 'Inconclusive');
  assert.equal(runtime.itemsStore.list().items.length, 0);
  const resume = taskId => rpc['bots.projects.continue']({ botId, projectId, taskId });
  assert.throws(() => resume('t-done'), { code: 'legacy_task_closed' });
  const { item } = resume('t-one');
  assert.equal(item.status, 'planned');
  assert.equal(item.ownerBotId, botId);
  assert.equal(item.chatId, 'bot-home');
  assert.match(item.description, /Compare logs/);
  assert.match(item.description, /原验证记录（历史）：failed[\s\S]*Missing day two[\s\S]*Use the same timezone/);
  const batch = runtime.itemsStore.owedMail().find(group => group.itemUids.includes(item.uid));
  assert.ok(batch);
  for (const format of [livePrompt, restartPrompt]) {
    const body = format(batch, runtime.itemsStore);
    assert.match(body, /Check the archive[\s\S]*Compare logs[\s\S]*Inconclusive[\s\S]*Missing day two[\s\S]*Use the same timezone/);
    assert.doesNotMatch(format({ ...batch, events: batch.events.filter(event => event.kind !== 'made') }, runtime.itemsStore), /Compare logs/);
  }
  assert.equal(item.source.title, 'Old team');
  assert.equal(resume('t-one').item.uid, item.uid);
  assert.equal(show().tasks[0].itemUid, item.uid);
  assert.equal(runtime.itemsStore.list().items.length, 1);
  assert.equal(runtime.itemsStore.links(item.uid)[0].ref, file);
  const long = resume('t-long').item;
  assert.equal(long.title.length, 200);
  assert.equal(long.description.length, 20000);
  const longBatch = runtime.itemsStore.owedMail().find(group => group.itemUids.includes(long.uid));
  const longPrompt = livePrompt(longBatch, runtime.itemsStore);
  assert.match(longPrompt, /bot_item_show/);
  assert.ok(longPrompt.length < 3000);
  assert.equal(show().tasks[1].output.length, 24000);
  const other = path.join(root, 'other');
  fs.mkdirSync(other);
  runtime.ctx.workspaceRegistry = { list: () => [{ id: projectId, path: other, name: 'Different workspace' }] };
  const conflicted = (await rpc['bots.projects.list']({})).projects.find(row => row.id === projectId);
  assert.equal(conflicted.title, 'Different workspace');
  assert.equal(conflicted.hasLegacy, true);
  assert.equal(show().canContinue, false);
  assert.equal(fs.readFileSync(file, 'utf8'), content);
});
