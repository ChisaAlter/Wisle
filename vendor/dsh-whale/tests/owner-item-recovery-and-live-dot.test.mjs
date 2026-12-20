import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { createBotsRuntime } from '../lib/bots/runtime.js';
import { buildRpcDispatchTable } from '../lib/bots/rpc-router.js';
import { buildZeroTrustBotItemTools } from '../lib/bots/bot-tools-items-adapter.js';
import { BotItemError } from '../lib/bots/items-store.js';

function createEventCtx() {
  /** @type {Map<string, Set<(...args: any[]) => any>>} */
  const listeners = new Map();
  return {
    on(eventName, handler) {
      let set = listeners.get(eventName);
      if (!set) {
        set = new Set();
        listeners.set(eventName, set);
      }
      set.add(handler);
      return () => {
        set.delete(handler);
      };
    },
    emit(eventName, ...args) {
      for (const fn of [...(listeners.get(eventName) ?? [])]) {
        fn(...args);
      }
    },
    listenerCount(eventName) {
      return listeners.get(eventName)?.size ?? 0;
    },
  };
}

async function createFixture(t, extraOptions = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'wisle-issue2-backend-'));
  const ctx = createEventCtx();
  const runtime = createBotsRuntime({
    ctx,
    dshHome: path.join(root, 'home'),
    allowLegacyMigration: false,
    enableSchedulers: false,
    enableFolderWatcher: false,
    autoRecovery: false,
    _skipImActionBinding: true,
    installAgentPermissionSync: false,
    ...extraOptions,
  });
  t.after(() => {
    runtime.close();
    fs.rmSync(root, { recursive: true, force: true });
  });
  const created = await runtime.botsService.createBot({ name: '鱼鱼', skipKickoff: true });
  const bot = created.bot ?? created;
  const homeSid = created.sessionId || `bot-home-${bot.id.slice(0, 8)}`;
  if (!bot.chatSessionId) {
    runtime.botsStore.upsertChat({
      sessionId: homeSid,
      botId: bot.id,
      kind: 'home',
      origin: 'home',
      title: 'Home Chat',
    });
    runtime.botsStore.updateBot(bot.id, { chatSessionId: homeSid });
  }
  const rpc = buildRpcDispatchTable(runtime);
  const botActor = { kind: 'bot', botId: bot.id, chatId: homeSid };
  const ownerActor = { kind: 'owner' };
  return { root, ctx, runtime, bot: runtime.botsStore.getBot(bot.id), homeSid, rpc, botActor, ownerActor };
}

test('Fix 1: owner can cancel items without reason (single, batch, cancel RPC) while bot tools still require a reason', async (t) => {
  const { runtime, bot, homeSid, rpc, botActor } = await createFixture(t);
  const { itemsStore } = runtime;
  const makeItem = (title, status = 'needs_you') => itemsStore.add({
    ownerBotId: bot.id,
    chatId: homeSid,
    source: { kind: 'home', title: null },
    title,
    status,
  }, botActor).item;

  const itOmitted = makeItem('Cancel omitted reason');
  const itEmpty = makeItem('Cancel empty reason');
  const itBlank = makeItem('Cancel whitespace reason');
  const itNull = makeItem('Cancel null reason');
  const itExplicit = makeItem('Cancel explicit reason');
  const itBatchA = makeItem('Batch A');
  const itBatchB = makeItem('Batch B');
  const itCancelRpc = makeItem('Cancel RPC');
  const itBotGuard = makeItem('Bot guard', 'planned');

  assert.equal(itemsStore.needsYouCounts([bot]).counts[bot.id], 8);

  // Owner one-click cancel via bots.items.owner.status without reason / empty / whitespace / null
  const r1 = rpc['bots.items.owner.status']({ uid: itOmitted.uid, status: 'canceled' });
  assert.equal(r1.updated[0].status, 'canceled');
  assert.equal(r1.updated[0].closeNote, null);

  const r2 = rpc['bots.items.owner.status']({ uid: itEmpty.uid, status: 'canceled', reason: '' });
  assert.equal(r2.updated[0].status, 'canceled');
  assert.equal(r2.updated[0].closeNote, null);

  const r3 = rpc['bots.items.owner.status']({ uid: itBlank.uid, status: 'canceled', reason: '   ' });
  assert.equal(r3.updated[0].status, 'canceled');
  assert.equal(r3.updated[0].closeNote, null);

  const r4 = rpc['bots.items.owner.status']({ uid: itNull.uid, status: 'canceled', reason: null });
  assert.equal(r4.updated[0].status, 'canceled');
  assert.equal(r4.updated[0].closeNote, null);

  // Explicit reason still preserved
  const r5 = rpc['bots.items.owner.status']({ uid: itExplicit.uid, status: 'canceled', reason: 'Duplicate request' });
  assert.equal(r5.updated[0].status, 'canceled');
  assert.equal(r5.updated[0].closeNote, 'Duplicate request');

  // Batch cancel without reason
  const rBatch = rpc['bots.items.owner.status']({ uids: [itBatchA.uid, itBatchB.uid], status: 'canceled' });
  assert.equal(rBatch.updated.length, 2);
  assert.ok(rBatch.updated.every((it) => it.status === 'canceled' && it.closeNote === null));

  // Direct owner cancel RPC without reason
  const rDirect = rpc['bots.items.cancel']({ uid: itCancelRpc.uid });
  assert.equal(rDirect.item.status, 'canceled');
  assert.equal(rDirect.item.closeNote, null);

  assert.equal(itemsStore.needsYouCounts([bot]).counts[bot.id], 0);

  // Bot-side tools MUST still require a non-empty reason
  const tools = new Map(
    buildZeroTrustBotItemTools(() => runtime, () => ({ bot, sessionId: homeSid })).map((tool) => [tool.name, tool]),
  );
  const botCancelMissing = await tools.get('bot_item_cancel').execute({ id: itBotGuard.uid }, {});
  assert.equal(botCancelMissing.ok, false);
  assert.match(botCancelMissing.detail, /invalid_argument/);

  const botCancelBlank = await tools.get('bot_item_cancel').execute({ id: itBotGuard.uid, reason: '   ' }, {});
  assert.equal(botCancelBlank.ok, false);
  assert.match(botCancelBlank.detail, /invalid_argument/);

  const botSetCancelMissing = await tools.get('bot_item_set').execute({ id: itBotGuard.uid, status: 'canceled' }, {});
  assert.equal(botSetCancelMissing.ok, false);
  assert.match(botSetCancelMissing.detail, /invalid_argument/);

  const botCancelValid = await tools.get('bot_item_cancel').execute({ id: itBotGuard.uid, reason: 'Superseded by task #2' }, {});
  assert.equal(botCancelValid.ok, true);
  assert.equal(itemsStore.get(itBotGuard.uid).status, 'canceled');
  assert.equal(itemsStore.get(itBotGuard.uid).closeNote, 'Superseded by task #2');
});

test('Fix 2: owner reply resolves needs_you items when question_event is null without throwing item_changed', async (t) => {
  const { runtime, bot, homeSid, rpc, botActor } = await createFixture(t);
  const { itemsStore } = runtime;

  // Automation-style needs_you item with NO comment/ask -> questionEvent === null
  const noQ1 = itemsStore.add({
    ownerBotId: bot.id,
    chatId: homeSid,
    source: { kind: 'automation', title: 'Daily scan' },
    title: 'Confirm alert threshold',
    description: 'Threshold crossed 90%',
    status: 'needs_you',
  }, botActor).item;
  assert.equal(noQ1.questionEvent, null);
  assert.equal(noQ1.questionEventId, null);
  assert.equal(itemsStore.needsYouCounts([bot]).counts[bot.id], 1);

  // Explicit plain comment still leaves item in needs_you
  const plainRes = rpc['bots.items.owner.comment']({ uid: noQ1.uid, text: 'Noting for later', plain: true });
  assert.equal(plainRes.item.status, 'needs_you');

  // Explicit mismatched questionEventId still throws item_changed (optimistic concurrency preserved)
  assert.throws(
    () => rpc['bots.items.owner.comment']({ uid: noQ1.uid, text: 'Bad ref', questionEventId: 'e1' }),
    (err) => err instanceof BotItemError && err.code === 'item_changed',
  );

  // Owner reply with omitted questionEventId resolves needs_you -> planned
  const replyRes = rpc['bots.items.owner.comment']({ uid: noQ1.uid, text: 'Keep 90% threshold' });
  assert.equal(replyRes.deduplicated, false);
  assert.equal(replyRes.item.status, 'planned');
  assert.equal(replyRes.item.questionEvent, null);
  assert.equal(replyRes.event.data.answers, undefined);
  assert.ok(replyRes.events.some((e) => e.kind === 'status' && e.data.from === 'needs_you' && e.data.to === 'planned' && e.data.cause === 'answer'));
  assert.equal(itemsStore.needsYouCounts([bot]).counts[bot.id], 0);

  // Explicit null / empty questionEventId also resolves needs_you -> planned
  const noQ2 = itemsStore.add({
    ownerBotId: bot.id,
    chatId: homeSid,
    source: { kind: 'home', title: null },
    title: 'Null questionEventId reply',
    status: 'needs_you',
  }, botActor).item;
  const replyNull = rpc['bots.items.owner.comment']({ uid: noQ2.uid, text: 'Looks good', questionEventId: null });
  assert.equal(replyNull.item.status, 'planned');

  // Pre-needs_you identical owner comment must NOT swallow the resolving reply within the dedup window
  const t0 = 1_800_000_000_000;
  const preItem = itemsStore.add({
    ownerBotId: bot.id,
    chatId: homeSid,
    source: { kind: 'home', title: null },
    title: 'Repeated OK test',
    status: 'planned',
  }, botActor, t0).item;
  itemsStore.ownerComment(preItem.uid, { text: 'OK' }, { kind: 'owner' }, t0 + 1000);
  itemsStore.set(preItem.uid, { status: 'needs_you' }, botActor, t0 + 2000);
  assert.equal(itemsStore.get(preItem.uid).questionEvent, null);

  const resolveReply = itemsStore.ownerComment(preItem.uid, { text: 'OK' }, { kind: 'owner' }, t0 + 3000);
  assert.equal(resolveReply.deduplicated, false);
  assert.equal(resolveReply.item.status, 'planned');

  // Immediate duplicate retry AFTER resolution deduplicates cleanly
  const dupRetry = itemsStore.ownerComment(preItem.uid, { text: 'OK' }, { kind: 'owner' }, t0 + 4000);
  assert.equal(dupRetry.deduplicated, true);
  assert.equal(dupRetry.event.id, resolveReply.event.id);
});

test('Fix 3: owner force-done wires force+reason through RPC/commands/store and recovers orphaned review items', async (t) => {
  const { runtime, bot, homeSid, rpc, botActor } = await createFixture(t);
  const { itemsStore, workStore, db } = runtime;
  const now = Date.now();

  // 1. Leaf task blocked by open linked worker
  const taskWorker = itemsStore.add({
    ownerBotId: bot.id,
    chatId: homeSid,
    source: { kind: 'home', title: null },
    title: 'Task with open worker',
    status: 'working',
  }, botActor, now).item;
  workStore.startWork({
    id: 'w-open-1',
    botId: bot.id,
    source: 'app',
    externalId: homeSid,
    taskId: 't-open-1',
    dispatchId: 'disp-open-1',
  }, now);
  itemsStore.link(taskWorker.uid, [{ kind: 'dispatch', ref: 'disp-open-1' }], botActor, now);

  assert.throws(
    () => rpc['bots.items.owner.status']({ uid: taskWorker.uid, status: 'done' }),
    (err) => err instanceof BotItemError && err.code === 'open_work_blocking',
  );
  assert.throws(
    () => rpc['bots.items.owner.status']({ uid: taskWorker.uid, status: 'done', force: true }),
    (err) => err instanceof BotItemError && err.code === 'open_work_blocking',
  );
  assert.throws(
    () => rpc['bots.items.owner.status']({ uid: taskWorker.uid, status: 'done', reason: 'Missing force flag' }),
    (err) => err instanceof BotItemError && err.code === 'invalid_argument',
  );

  // Bot cannot force-bypass via submit_for_review
  assert.throws(
    () => itemsStore.applyItemCommand(
      { type: 'submit_for_review', uid: taskWorker.uid, force: true, reason: 'Bot spoof' },
      botActor,
      { now },
    ),
    (err) => err instanceof BotItemError && err.code === 'open_work_blocking',
  );

  // Owner force-done with non-empty reason succeeds
  const forcedTask = rpc['bots.items.owner.status']({
    uid: taskWorker.uid,
    status: 'done',
    force: true,
    reason: 'Verified deployment manually',
  });
  assert.equal(forcedTask.updated[0].status, 'done');
  assert.ok(forcedTask.updated[0].acceptedReviewUid);
  assert.equal(forcedTask.updated[0].closeNote, 'Verified deployment manually');
  const taskEvents = itemsStore.events(taskWorker.uid).events;
  const doneEv = taskEvents.find((e) => e.kind === 'status' && e.data.to === 'done');
  assert.equal(doneEv?.data?.forced, true);
  assert.equal(doneEv?.data?.reason, 'Verified deployment manually');

  // 2. Group item blocked by active wait period -> force-done with reason succeeds
  const groupWait = itemsStore.add({
    ownerBotId: bot.id,
    chatId: homeSid,
    source: { kind: 'home', title: null },
    title: 'Waiting group',
    nodeKind: 'group',
    status: 'waiting',
    waitNote: 'Awaiting sign-off',
    waitUntil: now + 3_600_000,
  }, { kind: 'owner' }, now).item;

  assert.throws(
    () => rpc['bots.items.owner.status']({ uid: groupWait.uid, status: 'done' }),
    (err) => err instanceof BotItemError && err.code === 'open_work_blocking',
  );
  const forcedGroup = rpc['bots.items.owner.status']({
    uid: groupWait.uid,
    status: 'done',
    force: true,
    reason: 'Approved synchronously',
  });
  assert.equal(forcedGroup.updated[0].status, 'done');
  assert.equal(forcedGroup.updated[0].closeNote, 'Approved synchronously');

  // 3. Orphaned review items (status='review' with NO active bot_item_reviews row)
  const makeOrphanedReview = (title) => {
    const it = itemsStore.add({
      ownerBotId: bot.id,
      chatId: homeSid,
      source: { kind: 'home', title: null },
      title,
      status: 'working',
    }, botActor, now).item;
    db.prepare("UPDATE bot_items SET status = 'review' WHERE uid = ?").run(it.uid);
    assert.equal(itemsStore.get(it.uid).status, 'review');
    assert.equal(itemsStore.getActiveReview(it.uid), null);
    return it;
  };

  const orphanCancel = makeOrphanedReview('Orphan review cancel');
  const orphanDone = makeOrphanedReview('Orphan review done');
  const orphanForceDone = makeOrphanedReview('Orphan review force done');
  workStore.startWork({
    id: 'w-orphan-1',
    botId: bot.id,
    source: 'app',
    externalId: homeSid,
    taskId: 't-orphan-1',
    dispatchId: 'disp-orphan-1',
  }, now);
  itemsStore.link(orphanForceDone.uid, [{ kind: 'dispatch', ref: 'disp-orphan-1' }], botActor, now);

  assert.equal(itemsStore.needsYouCounts([bot]).counts[bot.id], 3);

  const canceledOrphan = rpc['bots.items.owner.status']({ uid: orphanCancel.uid, status: 'canceled' });
  assert.equal(canceledOrphan.updated[0].status, 'canceled');

  const doneOrphan = rpc['bots.items.owner.status']({ uid: orphanDone.uid, status: 'done' });
  assert.equal(doneOrphan.updated[0].status, 'done');
  assert.ok(doneOrphan.updated[0].acceptedReviewUid);

  const forcedOrphan = rpc['bots.items.owner.status']({
    uid: orphanForceDone.uid,
    status: 'done',
    force: true,
    reason: 'Recovered orphaned review',
  });
  assert.equal(forcedOrphan.updated[0].status, 'done');
  assert.equal(forcedOrphan.updated[0].closeNote, 'Recovered orphaned review');
  assert.equal(itemsStore.needsYouCounts([bot]).counts[bot.id], 0);

  // 4. Non-orphaned pending review canceled by owner also marks the active review rejected
  const pendingReviewItem = itemsStore.add({
    ownerBotId: bot.id,
    chatId: homeSid,
    source: { kind: 'home', title: null },
    title: 'Pending report review',
    status: 'working',
  }, botActor, now).item;
  const submitted = itemsStore.applyItemCommand(
    { type: 'submit_for_review', uid: pendingReviewItem.uid, note: 'Draft report' },
    botActor,
    { now },
  );
  assert.equal(itemsStore.getActiveReview(pendingReviewItem.uid)?.reviewUid, submitted.review.reviewUid);

  const canceledPending = rpc['bots.items.owner.status']({ uid: pendingReviewItem.uid, status: 'canceled' });
  assert.equal(canceledPending.updated[0].status, 'canceled');
  assert.equal(itemsStore.getActiveReview(pendingReviewItem.uid), null);
  assert.equal(itemsStore.getReview(submitted.review.reviewUid).phase, 'rejected');

  // 5. Active publishing review cannot be canceled mid-publish
  const publishingItem = itemsStore.add({
    ownerBotId: bot.id,
    chatId: homeSid,
    source: { kind: 'home', title: null },
    title: 'In-flight publish',
    status: 'working',
  }, botActor, now).item;
  const pubRev = itemsStore.applyItemCommand(
    { type: 'submit_for_review', uid: publishingItem.uid, note: 'Publishing report' },
    botActor,
    { now },
  ).review;
  itemsStore.applyItemCommand({ type: 'approve_review', reviewUid: pubRev.reviewUid }, { kind: 'owner' }, { now });
  itemsStore.applyItemCommand({ type: 'begin_publish', reviewUid: pubRev.reviewUid }, { kind: 'owner' }, { now });
  assert.throws(
    () => rpc['bots.items.owner.status']({ uid: publishingItem.uid, status: 'canceled' }),
    (err) => err instanceof BotItemError && err.code === 'publish_conflict',
  );
});

test('Fix 4: BotSummary exposes chatDotState separate from needsYouCount and clears ghost permission across lifecycle transitions', async (t) => {
  let controllerTurnFn = null;
  const knownSessions = new Set();
  const { ctx, runtime, bot, homeSid, rpc, botActor } = await createFixture(t, {
    getController: () => ({
      list: async () => [...knownSessions].map((sessionId) => ({ sessionId })),
      create: async ({ sessionId }) => {
        knownSessions.add(sessionId);
        return { sessionId };
      },
      runTurnForTest: async (...args) => controllerTurnFn(...args),
    }),
  });
  const { itemsStore, sessionRuntime } = runtime;

  const getSummary = async () => {
    const listed = (await rpc['bots.list']({})).bots.find((b) => b.id === bot.id);
    const single = rpc['bots.get']({ botId: bot.id });
    assert.equal(listed.dotState, single.dotState);
    assert.equal(listed.chatDotState, single.chatDotState);
    return listed;
  };

  // Baseline idle
  let s = await getSummary();
  assert.equal(s.dotState, 'idle');
  assert.equal(s.chatDotState, 'idle');
  assert.equal(s.needsYouCount, 0);

  // Workbench needs_you item sets dotState='permission' (backwards-compatible) while chatDotState stays 'idle'
  const wbItem = itemsStore.add({
    ownerBotId: bot.id,
    chatId: homeSid,
    source: { kind: 'home', title: null },
    title: 'Workbench pending',
    status: 'needs_you',
  }, botActor).item;

  s = await getSummary();
  assert.equal(s.needsYouCount, 1);
  assert.equal(s.dotState, 'permission');
  assert.equal(s.chatDotState, 'idle');

  // Active chat working while workbench item pending -> chatDotState='working', dotState='permission'
  ctx.emit('session/event', { id: homeSid }, { type: 'turn/start', data: {} });
  s = await getSummary();
  assert.equal(s.chatDotState, 'working');
  assert.equal(s.dotState, 'permission');

  // Overlapping chat approval + user-question: clearing one keeps permission until both settle
  ctx.emit('session/event', { id: homeSid }, { type: 'approval/asked', data: { id: 'appr-1' } });
  ctx.emit('session/event', { id: homeSid }, { type: 'user-questions/asked', data: { id: 'uq-1' } });
  s = await getSummary();
  assert.equal(s.chatDotState, 'permission');

  // Cancel workbench item -> dotState still 'permission' because chat itself has active permission
  rpc['bots.items.owner.status']({ uid: wbItem.uid, status: 'canceled' });
  s = await getSummary();
  assert.equal(s.needsYouCount, 0);
  assert.equal(s.chatDotState, 'permission');
  assert.equal(s.dotState, 'permission');

  ctx.emit('session/event', { id: homeSid }, { type: 'approval/decided', data: { id: 'appr-1', outcome: 'allowed-once' } });
  s = await getSummary();
  assert.equal(s.chatDotState, 'permission', 'second pending interaction still open');

  ctx.emit('session/event', { id: homeSid }, { type: 'user-questions/answered', data: { id: 'uq-1', outcome: 'answered' } });
  s = await getSummary();
  assert.equal(s.chatDotState, 'working');
  assert.equal(s.dotState, 'working');

  // Step boundary clears orphaned permission if decided/answered event was missed
  ctx.emit('session/event', { id: homeSid }, { type: 'approval/asked', data: { id: 'appr-missed' } });
  assert.equal((await getSummary()).chatDotState, 'permission');
  ctx.emit('session/event', { id: homeSid }, { type: 'step/end', data: { step: 1 } });
  assert.equal((await getSummary()).chatDotState, 'working');

  // turn/end error moves permission -> failed, and subsequent agent/status(idle) MUST NOT clobber 'failed'
  ctx.emit('session/event', { id: homeSid }, { type: 'approval/asked', data: { id: 'appr-err' } });
  assert.equal((await getSummary()).chatDotState, 'permission');
  ctx.emit('session/event', { id: homeSid }, { type: 'turn/end', data: { reason: { kind: 'error' } } });
  assert.equal((await getSummary()).chatDotState, 'failed');
  ctx.emit('agent/status', { agent: { id: homeSid }, status: 'idle' });
  assert.equal((await getSummary()).chatDotState, 'failed', 'agent/status(idle) must preserve failed state');
  sessionRuntime.markSeen(homeSid);
  assert.equal((await getSummary()).chatDotState, 'idle');

  // Ghost permission cleared when agent/status goes idle without turn/end
  ctx.emit('session/event', { id: homeSid }, { type: 'approval/asked', data: { id: 'appr-ghost-idle' } });
  assert.equal((await getSummary()).chatDotState, 'permission');
  ctx.emit('agent/status', { agent: { id: homeSid }, status: 'idle' });
  assert.equal((await getSummary()).chatDotState, 'idle');

  // Ghost permission cleared on agent/disposed
  ctx.emit('session/event', { id: homeSid }, { type: 'user-questions/asked', data: { id: 'uq-disposed' } });
  assert.equal((await getSummary()).chatDotState, 'permission');
  ctx.emit('agent/disposed', { agent: { id: homeSid } });
  assert.equal((await getSummary()).chatDotState, 'idle');

  // Ghost permission cleared on session/disposed
  ctx.emit('session/event', { id: homeSid }, { type: 'approval/asked', data: { id: 'appr-sess-disposed' } });
  assert.equal((await getSummary()).chatDotState, 'permission');
  ctx.emit('session/disposed', { id: homeSid });
  assert.equal((await getSummary()).chatDotState, 'idle');

  // Same-millisecond clock: markSeen followed immediately by runSingleTurn error or cancelSession must still surface failed/interrupted, then clear on next markSeen
  const realNow = Date.now;
  const frozenMs = realNow() + 60_000;
  Date.now = () => frozenMs;
  try {
    sessionRuntime.markSeen(homeSid);
    assert.equal((await getSummary()).chatDotState, 'idle');

    // Ghost permission cleared when runSingleTurn rejects/errors without turn/end (same ms as markSeen)
    controllerTurnFn = async () => {
      ctx.emit('session/event', { id: homeSid }, { type: 'approval/asked', data: { id: 'appr-turn-fail' } });
      throw new Error('controller disconnected');
    };
    const turnRes = await sessionRuntime.runSingleTurn(homeSid, 'ping', { botId: bot.id });
    assert.equal(turnRes.ok, false);
    assert.equal((await getSummary()).chatDotState, 'failed');
    sessionRuntime.markSeen(homeSid);
    assert.equal((await getSummary()).chatDotState, 'idle');

    // Ghost permission cleared on cancelSession (same ms as markSeen)
    ctx.emit('session/event', { id: homeSid }, { type: 'approval/asked', data: { id: 'appr-cancel' } });
    assert.equal((await getSummary()).chatDotState, 'permission');
    await sessionRuntime.cancelSession(homeSid);
    assert.equal((await getSummary()).chatDotState, 'interrupted');
    sessionRuntime.markSeen(homeSid);
    assert.equal((await getSummary()).chatDotState, 'idle');

    // Idle lifecycle cleanup after markSeen must NOT mark a seen chat unread
    ctx.emit('session/event', { id: homeSid }, { type: 'approval/asked', data: { id: 'appr-idle-unread' } });
    ctx.emit('agent/status', { agent: { id: homeSid }, status: 'idle' });
    const afterIdle = await getSummary();
    assert.equal(afterIdle.chatDotState, 'idle');
    assert.equal(afterIdle.unread, false);
  } finally {
    Date.now = realNow;
  }

  // Ghost permission on home chat is purged on resetHomeChat
  ctx.emit('session/event', { id: homeSid }, { type: 'approval/asked', data: { id: 'appr-reset' } });
  assert.equal((await getSummary()).chatDotState, 'permission');
  const resetRes = await sessionRuntime.resetHomeChat(bot.id);
  assert.equal(resetRes.ok, true);
  assert.notEqual(resetRes.sessionId, homeSid);
  s = await getSummary();
  assert.equal(s.chatDotState, 'idle');
  assert.equal(s.dotState, 'idle');
  const closedOld = sessionRuntime.listChats(bot.id, { includeClosed: true }).find((c) => c.sessionId === homeSid);
  assert.equal(closedOld?.dotState, 'idle');

  // Closing runtime disposes all lifecycle guards cleanly
  runtime.close();
  assert.equal(ctx.listenerCount('agent/status'), 0);
  assert.equal(ctx.listenerCount('agent/disposed'), 0);
  assert.equal(ctx.listenerCount('session/disposed'), 0);
});
