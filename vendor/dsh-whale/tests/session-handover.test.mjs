import assert from 'node:assert/strict';
import test from 'node:test';

import {
  createResetHomeChatHelper,
  createSessionHandoverOps,
} from '../lib/bots/session-handover.js';

function createFixture({
  bot = { id: 'bot-1', name: 'Whale', chatSessionId: 'home-1', launch: {}, permissionMode: 'workspace-write' },
  chats = [],
  works = [],
  itemsByChat = new Map(),
  owedMailBatches = [],
} = {}) {
  const botMap = new Map([[bot.id, { ...bot }]]);
  const chatMap = new Map(chats.map((c) => [c.sessionId, { ...c }]));
  const workMap = new Map(works.map((w) => [w.id, { ...w }]));
  const cancelledSessions = [];
  const closedWorkCalls = [];
  const deletedActsFor = [];
  const deletedChats = [];
  const events = [];
  const rehomedWork = [];
  const rehomedItems = [];
  const followups = [];
  const controllerPrompts = [];
  const controllerDeletes = [];
  const controllerCloses = [];
  const liveBySession = new Map();
  const startingSessions = new Set();
  const inFlightTurns = new Map();
  let liveAgent = null;

  const botsStore = {
    getBot: (id) => botMap.get(id) ?? null,
    listBots: () => [...botMap.values()],
    updateBot: (id, patch) => {
      const prev = botMap.get(id);
      if (prev) botMap.set(id, { ...prev, ...patch });
    },
    getChat: (sid) => chatMap.get(sid) ?? null,
    listChats: (botId, { includeClosed = false } = {}) => [...chatMap.values()]
      .filter((c) => c.botId === botId && (includeClosed || !c.closedAt)),
    upsertChat: (chat) => { chatMap.set(chat.sessionId, { ...chat }); },
    closeChat: (sid, at) => {
      const c = chatMap.get(sid);
      if (c) chatMap.set(sid, { ...c, closedAt: at });
    },
    deleteChat: (sid) => {
      deletedChats.push(sid);
      chatMap.delete(sid);
    },
  };

  const workStore = {
    getWorkById: (id) => workMap.get(id) ?? null,
    getWorkByDispatch: (did) => [...workMap.values()].find((w) => w.dispatchId === did) ?? null,
    listWork: ({ botId, openOnly = false } = {}) => [...workMap.values()]
      .filter((w) => (!botId || w.botId === botId) && (!openOnly || !w.closedAt)),
    listChatWorkersByBot: (botId, { chatIds = [], openOnly = false } = {}) => {
      const out = new Map();
      for (const cid of chatIds) {
        out.set(cid, [...workMap.values()].filter((w) => (
          w.botId === botId && w.chatId === cid && (!openOnly || !w.closedAt)
        )));
      }
      return out;
    },
    closeWork: (id, opts) => {
      closedWorkCalls.push({ id, opts });
      const w = workMap.get(id);
      if (!w) return null;
      const updated = { ...w, closedAt: opts.now, closeReason: opts.reason };
      workMap.set(id, updated);
      return updated;
    },
    withTransaction: (fn) => fn(),
    rehomeChatBindings: (botId, fromSid, toSid, now) => {
      rehomedWork.push({ botId, fromSid, toSid, now });
      return { movedWorksCount: 1, movedWorkIds: ['w-1'], movedAutomationsCount: 0, movedAutomationIds: [] };
    },
    deleteActsFor: (sid) => { deletedActsFor.push(sid); },
  };

  const itemsStore = {
    list: ({ chatId }) => ({ items: itemsByChat.get(chatId) ?? [] }),
    owedMail: () => owedMailBatches,
    linkedDispatchRefs: () => ({}),
    rehomeChatItems: (botId, fromSid, toSid, now) => {
      rehomedItems.push({ botId, fromSid, toSid, now });
      return { movedItemsCount: 1, itemUids: ['it-1'], movedMailEvents: 0 };
    },
  };

  const controller = {
    prompt: async (req) => { controllerPrompts.push(req); },
    delete: async (req) => { controllerDeletes.push(req); },
    close: async (req) => { controllerCloses.push(req); },
  };

  const ops = createSessionHandoverOps({
    botsStore,
    itemsStore,
    workStore,
    eventBus: { emit: (ev) => events.push(ev) },
    liveBySession,
    startingSessions,
    inFlightTurns,
    controllerOf: () => controller,
    requireBot: (id) => {
      const found = botMap.get(id);
      if (!found) throw Object.assign(new Error(`Bot not found: ${id}`), { code: 'not_found' });
      return found;
    },
    cancelSession: async (sid) => { cancelledSessions.push(sid); },
    resolveLiveAgent: async () => liveAgent,
    buildInternalUserMessage: async (text, source) => ({ text, source }),
  });

  return {
    ops,
    botsStore,
    workStore,
    botMap,
    chatMap,
    workMap,
    liveBySession,
    inFlightTurns,
    cancelledSessions,
    closedWorkCalls,
    deletedActsFor,
    deletedChats,
    events,
    rehomedWork,
    rehomedItems,
    followups,
    controllerPrompts,
    controllerDeletes,
    controllerCloses,
    setLiveAgent(agent) { liveAgent = agent; },
  };
}

test('createSessionHandoverOps.stopWork resolves work directly, via chat, and via taskId, and rejects invalid/missing targets', async () => {
  const fx = createFixture({
    chats: [
      { sessionId: 'home-1', botId: 'bot-1', kind: 'home', origin: 'home' },
      { sessionId: 'worker-sess-1', botId: 'bot-1', kind: 'worker', workId: 'w-direct', dispatchId: 'd-direct' },
      { sessionId: 'worker-sess-2', botId: 'bot-1', kind: 'worker', dispatchId: 'd-via-chat' },
      { sessionId: 'worker-sess-3', botId: 'bot-1', kind: 'worker', taskId: 'task-3' },
    ],
    works: [
      { id: 'w-direct', botId: 'bot-1', dispatchId: 'd-direct', taskId: 'task-1', closedAt: null },
      { id: 'w-chat', botId: 'bot-1', dispatchId: 'd-via-chat', taskId: 'task-2', closedAt: null },
      { id: 'w-task', botId: 'bot-1', dispatchId: 'd-task', taskId: 'task-3', closedAt: null },
      { id: 'w-other', botId: 'bot-other', dispatchId: 'd-other', taskId: 'task-other', closedAt: null },
    ],
  });

  // Error: empty workId and sessionId
  await assert.rejects(() => fx.ops.stopWork('bot-1', ''), { code: 'invalid_argument' });
  // Error: unknown or cross-bot work
  await assert.rejects(() => fx.ops.stopWork('bot-1', 'w-other'), { code: 'not_found' });
  await assert.rejects(() => fx.ops.stopWork('bot-1', 'home-1'), { code: 'not_found' });

  // 1. Direct lookup by workId
  const res1 = await fx.ops.stopWork('bot-1', 'w-direct');
  assert.equal(res1.ok, true);
  assert.equal(res1.workId, 'w-direct');
  assert.deepEqual(res1.cancelledSessionIds, ['worker-sess-1']);
  assert.ok(fx.chatMap.get('worker-sess-1').closedAt > 0);
  assert.equal(fx.workMap.get('w-direct').closeReason, 'owner_reset');

  // 2. Lookup via sessionId -> chat -> dispatchId
  const res2 = await fx.ops.stopWork('bot-1', '', { sessionId: 'worker-sess-2' });
  assert.equal(res2.workId, 'w-chat');
  assert.deepEqual(res2.cancelledSessionIds, ['worker-sess-2']);

  // 3. Lookup via listWork fallback matching taskId + extra inFlightTurns session
  fx.inFlightTurns.set('task-3', new Set([{ abort() {} }]));
  const res3 = await fx.ops.stopWork('bot-1', 'task-3');
  assert.equal(res3.workId, 'w-task');
  assert.deepEqual(res3.cancelledSessionIds, ['worker-sess-3', 'task-3']);
});

test('createSessionHandoverOps handOverBotChatToHome, deleteChat, and sweepQuietChats preserve active work and enforce guards', async () => {
  const now = 1_700_000_000_000;
  const fx = createFixture({
    chats: [
      { sessionId: 'home-1', botId: 'bot-1', kind: 'home', origin: 'home', updatedAt: now - 10_000_000 },
      { sessionId: 'side-handover', botId: 'bot-1', kind: 'side', origin: 'side', updatedAt: now - 1000 },
      { sessionId: 'side-force', botId: 'bot-1', kind: 'side', origin: 'side', updatedAt: now - 1000 },
      { sessionId: 'side-quiet', botId: 'bot-1', kind: 'side', origin: 'side', updatedAt: now - 10 * 86_400_000 },
      { sessionId: 'side-open-tab', botId: 'bot-1', kind: 'side', origin: 'side', updatedAt: now - 10 * 86_400_000 },
      { sessionId: 'side-task-done', botId: 'bot-1', kind: 'side', origin: 'side', updatedAt: now - 1000 },
      { sessionId: 'side-owed-mail', botId: 'bot-1', kind: 'side', origin: 'side', updatedAt: now - 10 * 86_400_000 },
    ],
    works: [
      { id: 'w-force', botId: 'bot-1', chatId: 'side-force', dispatchId: 'd-force', closedAt: null },
    ],
    itemsByChat: new Map([
      ['side-task-done', [{ uid: 'it-done', status: 'done' }]],
    ]),
    owedMailBatches: [
      { ownerBotId: 'bot-1', chatId: 'side-owed-mail', events: [] },
    ],
  });

  // handOverBotChatToHome skips when fromSessionId === targetSid
  const skipped = await fx.ops.handOverBotChatToHome('bot-1', 'home-1');
  assert.equal(skipped.skipped, true);
  await assert.rejects(() => fx.ops.handOverBotChatToHome('bot-1', ''), { code: 'invalid_argument' });

  // Live agent receives handover notice on deleteChat without forceStopWorkers
  const followups = [];
  fx.setLiveAgent({ followup: async (msg) => followups.push(msg) });
  await assert.rejects(() => fx.ops.deleteChat('bot-1', 'home-1'), { code: 'cannot_delete_home_chat' });
  await assert.rejects(() => fx.ops.deleteChat('bot-1', 'missing-chat'), { code: 'not_found' });

  const delHandover = await fx.ops.deleteChat('bot-1', 'side-handover');
  assert.equal(delHandover.ok, true);
  assert.equal(delHandover.handover.noticeWritten, true);
  assert.equal(followups.length, 1);
  assert.equal(fx.rehomedWork.length, 1);
  assert.equal(fx.deletedChats.includes('side-handover'), true);
  assert.equal(fx.deletedActsFor.includes('side-handover'), true);

  // deleteChat with forceStopWorkers: true stops open workers instead of handing over
  const delForce = await fx.ops.deleteChat('bot-1', 'side-force', { forceStopWorkers: true });
  assert.equal(delForce.ok, true);
  assert.equal(delForce.handover, undefined);
  assert.equal(fx.workMap.get('w-force').closeReason, 'owner_reset');

  // sweepQuietChats: syncOnly + full sweep protecting open tabs, home chat, and owed mail
  const syncRes = await fx.ops.sweepQuietChats({ openTabSessionIds: [' side-open-tab ', ''], syncOnly: true });
  assert.equal(syncRes.synced, true);
  assert.deepEqual(syncRes.openTabSessionIds, ['side-open-tab']);

  const sweepRes = await fx.ops.sweepQuietChats({ now, quietMs: 7 * 86_400_000 });
  const closedIds = sweepRes.closed.map((c) => `${c.sessionId}:${c.reason}`).sort();
  assert.deepEqual(closedIds, ['side-quiet:quiet', 'side-task-done:task']);
  assert.equal(fx.chatMap.get('side-open-tab').closedAt, undefined);
  assert.equal(fx.chatMap.get('side-owed-mail').closedAt, undefined);
});

test('createResetHomeChatHelper resets home and side chats with and without forceStopWorkers', async () => {
  const fx = createFixture({
    chats: [
      { sessionId: 'home-1', botId: 'bot-1', kind: 'home', origin: 'home' },
      { sessionId: 'side-1', botId: 'bot-1', kind: 'side', origin: 'side', title: 'Side A' },
      { sessionId: 'side-2', botId: 'bot-1', kind: 'side', origin: 'side', title: 'Side B' },
    ],
    works: [
      { id: 'w-home', botId: 'bot-1', chatId: 'home-1', dispatchId: 'd-home', closedAt: null },
      { id: 'w-side', botId: 'bot-1', chatId: 'side-2', dispatchId: 'd-side', closedAt: null },
    ],
  });

  const handoverCalls = [];
  const stopWorkCalls = [];
  let ensureResult = { ok: true, sessionId: 'home-2' };
  let sideResult = { ok: true, sessionId: 'side-new-1' };

  const resetHomeChat = createResetHomeChatHelper({
    botsStore: fx.botsStore,
    workStore: fx.workStore,
    eventBus: { emit: (ev) => fx.events.push(ev) },
    requireBot: (id) => fx.botMap.get(id),
    ensureControllerSession: async () => ensureResult,
    homeDirFor: () => '/tmp/fake-bot-home',
    stopWork: async (botId, workId) => { stopWorkCalls.push({ botId, workId }); return { ok: true }; },
    cancelSession: async (sid) => { fx.cancelledSessions.push(sid); },
    startSideChat: async () => sideResult,
    handOverBotChatToHome: async (botId, fromSid, opts) => {
      handoverCalls.push({ botId, fromSid, opts });
      return { ok: true, movedWorksCount: 1 };
    },
    botOwnerHome: 'bot-home',
  });

  // 1. Home Chat reset without forceStopWorkers -> hands over to new session
  const homeHandover = await resetHomeChat('bot-1');
  assert.equal(homeHandover.ok, true);
  assert.equal(homeHandover.sessionId, 'home-2');
  assert.equal(homeHandover.previousSessionId, 'home-1');
  assert.equal(handoverCalls.length, 1);
  assert.equal(handoverCalls[0].opts.toSessionId, 'home-2');
  assert.equal(stopWorkCalls.length, 0);
  assert.equal(fx.botMap.get('bot-1').chatSessionId, 'home-2');

  // 2. Home Chat reset with forceStopWorkers: true -> stops open workers instead of handing over
  fx.workMap.set('w-home-2', { id: 'w-home-2', botId: 'bot-1', chatId: 'home-2', dispatchId: 'd-home-2', closedAt: null });
  ensureResult = { ok: true, sessionId: 'home-3' };
  const homeForce = await resetHomeChat('bot-1', { forceStopWorkers: true });
  assert.equal(homeForce.ok, true);
  assert.equal(homeForce.sessionId, 'home-3');
  assert.equal(homeForce.handover, undefined);
  assert.deepEqual(stopWorkCalls, [{ botId: 'bot-1', workId: 'w-home-2' }]);
  assert.equal(handoverCalls.length, 1);

  // 3. Home Chat reset error when ensureControllerSession fails
  ensureResult = { ok: false, error: 'session_create_failed', refusal: 'denied' };
  const homeFailed = await resetHomeChat('bot-1');
  assert.equal(homeFailed.ok, false);
  assert.equal(homeFailed.error, 'session_create_failed');
  assert.equal(homeFailed.refusal, 'denied');
  assert.equal(fx.botMap.get('bot-1').chatSessionId, 'home-3');

  // 4. Side chat reset without forceStopWorkers -> hands over to Home Chat
  const sideHandover = await resetHomeChat('bot-1', { sessionId: 'side-1' });
  assert.equal(sideHandover.ok, true);
  assert.equal(sideHandover.sessionId, 'side-new-1');
  assert.equal(handoverCalls.length, 2);
  assert.equal(handoverCalls[1].fromSid, 'side-1');

  // 5. Side chat reset with forceStopWorkers: true -> stops workers on that side chat
  sideResult = { ok: true, sessionId: 'side-new-2' };
  const sideForce = await resetHomeChat('bot-1', { sessionId: 'side-2', forceStopWorkers: true });
  assert.equal(sideForce.ok, true);
  assert.equal(sideForce.handover, undefined);
  assert.deepEqual(stopWorkCalls.at(-1), { botId: 'bot-1', workId: 'w-side' });

  // 6. Side chat not found throws not_found
  await assert.rejects(() => resetHomeChat('bot-1', { sessionId: 'missing-side' }), { code: 'not_found' });
});
