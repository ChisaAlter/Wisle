import assert from 'node:assert/strict';
import test from 'node:test';

import {
  evaluateBudgetGuard,
  executePhasedAutomationTurn,
  normalizeTriggers,
  recoverInterruptedClaims,
} from '../lib/bots/automations-recovery.js';

function makeEventCtx() {
  const listeners = new Map();
  return {
    on(event, fn) {
      if (!listeners.has(event)) listeners.set(event, new Set());
      listeners.get(event).add(fn);
      return () => listeners.get(event)?.delete(fn);
    },
    emit(event, ...args) {
      for (const fn of listeners.get(event) ?? []) fn(...args);
    },
    listenerCount(event) {
      return listeners.get(event)?.size ?? 0;
    },
  };
}

test('executePhasedAutomationTurn completes happy paths for home, side, and group runs', async () => {
  const claimUpdates = [];
  const workStore = {
    updateAutomationClaim: (claimId, patch, at) => claimUpdates.push({ claimId, patch, at }),
  };

  // 1. Home chat happy path with launch phase progression
  const ctx = makeEventCtx();
  const homeRes = await executePhasedAutomationTurn({
    auto: { id: 'auto-1', name: 'Digest', runsIn: 'home' },
    bot: { id: 'bot-1' },
    groupDest: null,
    prompt: 'Summarize today',
    claimId: 'claim-1',
    triggerKind: 'schedule',
    sourceKind: 'dsh-bots:automation',
    groupsSvc: null,
    sessionRuntime: {
      openHomeChat: async () => ({ ok: true, sessionId: 'sess-home-1' }),
      runSingleTurn: async (sid, prompt, opts) => {
        assert.equal(sid, 'sess-home-1');
        assert.equal(prompt, 'Summarize today');
        opts.onLaunchPhase('prompt_delivered');
        opts.onLaunchPhase('first_packet');
        return { ok: true, reply: 'Done' };
      },
    },
    workStore,
    ctx,
    nowFn: () => 1_700_000_000_000,
    timeouts: { prepareTimeoutMs: 200, deliverTimeoutMs: 200, firstPacketTimeoutMs: 200, turnTimeoutMs: 500 },
    isClosed: () => false,
  });
  assert.equal(homeRes.targetSessionId, 'sess-home-1');
  assert.deepEqual(homeRes.turn, { ok: true, reply: 'Done' });
  assert.equal(claimUpdates.length, 1);
  assert.deepEqual(claimUpdates[0], {
    claimId: 'claim-1',
    patch: { status: 'running', sessionId: 'sess-home-1' },
    at: 1_700_000_000_000,
  });
  assert.equal(ctx.listenerCount('session/event'), 0);

  // 2. Side chat (runsIn: 'new') happy path
  const startedSide = [];
  const sideRes = await executePhasedAutomationTurn({
    auto: { id: 'auto-2', name: 'Nightly', runsIn: 'new' },
    bot: { id: 'bot-1' },
    groupDest: null,
    prompt: 'Run check',
    claimId: null,
    triggerKind: 'manual',
    sourceKind: 'dsh-bots:automation',
    groupsSvc: null,
    sessionRuntime: {
      startSideChat: async (botId, opts) => {
        startedSide.push({ botId, opts });
        return { ok: true, sessionId: 'sess-side-2' };
      },
      runSingleTurn: async () => ({ ok: true, reply: 'Side ok' }),
    },
    workStore,
    ctx: null,
    nowFn: () => 1_700_000_001_000,
    timeouts: { prepareTimeoutMs: 200, deliverTimeoutMs: 200, firstPacketTimeoutMs: 200, turnTimeoutMs: 500 },
    isClosed: () => false,
  });
  assert.equal(sideRes.targetSessionId, 'sess-side-2');
  assert.equal(sideRes.turn.ok, true);
  assert.equal(startedSide[0].opts.kind, 'automation');

  // 3. Group chat dispatch
  const groupRes = await executePhasedAutomationTurn({
    auto: { id: 'auto-3', name: 'Standup', runsIn: 'chat' },
    bot: { id: 'bot-1' },
    groupDest: { groupId: 'grp-1', threadId: 'th-1' },
    prompt: 'Post standup',
    claimId: 'claim-3',
    triggerKind: 'schedule',
    sourceKind: 'dsh-bots:automation',
    groupsSvc: {
      runAutomationInGroup: async (args) => {
        assert.equal(args.groupId, 'grp-1');
        assert.equal(args.threadId, 'th-1');
        return { ok: true, sessionId: 'grp-sess-1', reply: 'Posted' };
      },
    },
    sessionRuntime: {},
    workStore,
    ctx: null,
    nowFn: () => 1_700_000_002_000,
    timeouts: { prepareTimeoutMs: 200, deliverTimeoutMs: 200, firstPacketTimeoutMs: 200, turnTimeoutMs: 500 },
    isClosed: () => false,
  });
  assert.equal(groupRes.targetSessionId, 'grp-sess-1');
  assert.equal(groupRes.turn.reply, 'Posted');
});

test('executePhasedAutomationTurn enforces prepare_session, deliver_prompt, and first_packet timeouts and handles errors', async (t) => {
  const keepAlive = setInterval(() => {}, 25);
  t.after(() => clearInterval(keepAlive));

  // 1. prepare_session timeout withdraws late-resolving session
  const cancelled = [];
  let resolveLatePrepare;
  const prepareTimeoutRes = await executePhasedAutomationTurn({
    auto: { id: 'auto-t1', name: 'SlowPrep', runsIn: 'home' },
    bot: { id: 'bot-1' },
    groupDest: null,
    prompt: 'Hi',
    claimId: null,
    triggerKind: 'schedule',
    sourceKind: 'dsh-bots:automation',
    groupsSvc: null,
    sessionRuntime: {
      openHomeChat: () => new Promise((resolve) => { resolveLatePrepare = resolve; }),
      cancelSession: async (sid) => { cancelled.push(sid); },
    },
    workStore: {},
    ctx: null,
    nowFn: () => 1000,
    timeouts: { prepareTimeoutMs: 15, deliverTimeoutMs: 50, firstPacketTimeoutMs: 50, turnTimeoutMs: 200 },
    isClosed: () => false,
  });
  assert.equal(prepareTimeoutRes.targetSessionId, null);
  assert.equal(prepareTimeoutRes.turn.timedOut, true);
  assert.equal(prepareTimeoutRes.turn.phase, 'prepare_session');
  assert.equal(prepareTimeoutRes.turn.error, 'launch_timeout:prepare_session');
  resolveLatePrepare({ ok: true, sessionId: 'sess-late' });
  await new Promise((r) => setTimeout(r, 10));
  assert.deepEqual(cancelled, ['sess-late']);

  // 2. prepare_session unavailable error
  const unavailRes = await executePhasedAutomationTurn({
    auto: { id: 'auto-t2', name: 'Unavail', runsIn: 'home' },
    bot: { id: 'bot-1' },
    groupDest: null,
    prompt: 'Hi',
    claimId: null,
    triggerKind: 'schedule',
    sourceKind: 'dsh-bots:automation',
    groupsSvc: null,
    sessionRuntime: {
      openHomeChat: async () => ({ ok: false, error: 'bot_offline' }),
    },
    workStore: {},
    ctx: null,
    nowFn: () => 1000,
    timeouts: { prepareTimeoutMs: 50, deliverTimeoutMs: 50, firstPacketTimeoutMs: 50, turnTimeoutMs: 200 },
    isClosed: () => false,
  });
  assert.equal(unavailRes.turn.ok, false);
  assert.equal(unavailRes.turn.error, 'bot_offline');

  // 3. deliver_prompt timeout cancels session
  const deliverCancelled = [];
  const deliverTimeoutRes = await executePhasedAutomationTurn({
    auto: { id: 'auto-t3', name: 'NoDeliver', runsIn: 'home' },
    bot: { id: 'bot-1' },
    groupDest: null,
    prompt: 'Hi',
    claimId: null,
    triggerKind: 'schedule',
    sourceKind: 'dsh-bots:automation',
    groupsSvc: null,
    sessionRuntime: {
      openHomeChat: async () => ({ ok: true, sessionId: 'sess-deliver' }),
      runSingleTurn: () => new Promise(() => {}),
      cancelSession: async (sid) => { deliverCancelled.push(sid); },
    },
    workStore: {},
    ctx: makeEventCtx(),
    nowFn: () => 1000,
    timeouts: { prepareTimeoutMs: 100, deliverTimeoutMs: 15, firstPacketTimeoutMs: 100, turnTimeoutMs: 500 },
    isClosed: () => false,
  });
  assert.equal(deliverTimeoutRes.turn.phase, 'deliver_prompt');
  assert.equal(deliverTimeoutRes.turn.error, 'launch_timeout:deliver_prompt');
  assert.deepEqual(deliverCancelled, ['sess-deliver']);

  // 4. first_packet timeout after user/message event advances phase
  const fpCtx = makeEventCtx();
  const fpCancelled = [];
  const firstPacketTimeoutRes = await executePhasedAutomationTurn({
    auto: { id: 'auto-t4', name: 'NoPacket', runsIn: 'home' },
    bot: { id: 'bot-1' },
    groupDest: null,
    prompt: 'Hi',
    claimId: null,
    triggerKind: 'schedule',
    sourceKind: 'dsh-bots:automation',
    groupsSvc: null,
    sessionRuntime: {
      openHomeChat: async () => ({ ok: true, sessionId: 'sess-fp' }),
      runSingleTurn: () => {
        fpCtx.emit('session/event', { id: 'sess-fp' }, { type: 'user/message' });
        return new Promise(() => {});
      },
      cancelSession: async (sid) => { fpCancelled.push(sid); },
    },
    workStore: {},
    ctx: fpCtx,
    nowFn: () => 1000,
    timeouts: { prepareTimeoutMs: 100, deliverTimeoutMs: 200, firstPacketTimeoutMs: 15, turnTimeoutMs: 500 },
    isClosed: () => false,
  });
  assert.equal(firstPacketTimeoutRes.turn.phase, 'first_packet');
  assert.equal(firstPacketTimeoutRes.turn.error, 'launch_timeout:first_packet');
  assert.deepEqual(fpCancelled, ['sess-fp']);
  assert.equal(fpCtx.listenerCount('session/event'), 0);

  // 5. runSingleTurn rejection is caught cleanly
  const errRes = await executePhasedAutomationTurn({
    auto: { id: 'auto-t5', name: 'Throw', runsIn: 'home' },
    bot: { id: 'bot-1' },
    groupDest: null,
    prompt: 'Hi',
    claimId: null,
    triggerKind: 'schedule',
    sourceKind: 'dsh-bots:automation',
    groupsSvc: null,
    sessionRuntime: {
      openHomeChat: async () => ({ ok: true, sessionId: 'sess-err' }),
      runSingleTurn: async () => { throw new Error('transport_boom'); },
    },
    workStore: {},
    ctx: null,
    nowFn: () => 1000,
    timeouts: { prepareTimeoutMs: 100, deliverTimeoutMs: 100, firstPacketTimeoutMs: 100, turnTimeoutMs: 200 },
    isClosed: () => false,
  });
  assert.deepEqual(errRes.turn, { ok: false, error: 'transport_boom', reply: '' });
});

test('recoverInterruptedClaims settles stale/invalid claims, deduplicates, and reruns valid claims in order', async () => {
  const now = 1_700_000_100_000;
  const updatedClaims = [];
  const emitted = [];
  const runCalls = [];
  let markedAt = null;

  const automations = new Map([
    ['auto-ok', { id: 'auto-ok', botId: 'bot-ok', enabled: true, once: false, nextRunAt: now + 60_000 }],
    ['auto-dedup', { id: 'auto-dedup', botId: 'bot-ok', enabled: true, once: true, nextRunAt: now + 60_000 }],
    ['auto-disabled', { id: 'auto-disabled', botId: 'bot-ok', enabled: false }],
    ['auto-bot-missing', { id: 'auto-bot-missing', botId: 'bot-ghost', enabled: true }],
    ['auto-bot-paused', { id: 'auto-bot-paused', botId: 'bot-paused', enabled: true }],
  ]);
  const bots = new Map([
    ['bot-ok', { id: 'bot-ok', paused: false }],
    ['bot-paused', { id: 'bot-paused', paused: true }],
  ]);

  const claims = [
    { claimId: 'c-skip-neg', automationId: 'auto-ok', slotAt: -5, claimedAt: now - 1000 },
    { claimId: 'c-skip-done', automationId: 'auto-ok', slotAt: 100, claimedAt: now - 1000, error: 'recovered:prev' },
    { claimId: 'c-missing-auto', automationId: 'auto-none', slotAt: 101, claimedAt: now - 900 },
    { claimId: 'c-disabled', automationId: 'auto-disabled', slotAt: 102, claimedAt: now - 800 },
    { claimId: 'c-bot-missing', automationId: 'auto-bot-missing', slotAt: 103, claimedAt: now - 700 },
    { claimId: 'c-bot-paused', automationId: 'auto-bot-paused', slotAt: 104, claimedAt: now - 600 },
    { claimId: 'c-expired', automationId: 'auto-ok', slotAt: 105, claimedAt: now - 20_000 },
    { claimId: 'c-future', automationId: 'auto-ok', slotAt: 106, claimedAt: now + 5_000 },
    { claimId: 'c-dedup', automationId: 'auto-dedup', slotAt: 200, claimedAt: now - 400, triggerKind: 'webhook' },
    { claimId: 'c-rerun', automationId: 'auto-ok', slotAt: 300, claimedAt: now - 500, coalescedCount: 3 },
  ];

  const workStore = {
    markInterruptedAutomationClaims: (at) => { markedAt = at; },
    listAutomationClaims: () => claims,
    getAutomation: (id) => automations.get(id) ?? null,
    updateAutomationClaim: (claimId, patch) => updatedClaims.push({ claimId, patch }),
  };
  const botsStore = { getBot: (id) => bots.get(id) ?? null };

  const summary = await recoverInterruptedClaims({
    now,
    windowMs: 10_000,
    spacingMs: 0,
    workStore,
    botsStore,
    runNow: async (autoId, opts) => {
      runCalls.push({ autoId, opts });
      if (autoId === 'auto-dedup') return { deduplicated: true, claimId: 'claim-dedup-existing' };
      return { ok: true, claimId: 'claim-rerun-1' };
    },
    eventBus: { emit: (ev) => emitted.push(ev) },
    isClosed: () => false,
  });

  assert.equal(markedAt, now);
  assert.equal(summary.settledCount, 6);
  assert.equal(summary.rerunCount, 1);
  assert.equal(summary.deduplicatedCount, 1);
  assert.equal(summary.results.length, 1);
  assert.equal(emitted.length, 1);
  assert.deepEqual(emitted[0], { botIds: [], kinds: ['automations'] });

  // Verify chronological ordering (c-rerun claimedAt = now-500 runs before c-dedup claimedAt = now-400)
  assert.deepEqual(runCalls.map((c) => c.autoId), ['auto-ok', 'auto-dedup']);
  assert.equal(runCalls[0].opts.slotAt, -301);
  assert.equal(runCalls[0].opts.coalescedCount, 3);
  assert.equal(runCalls[0].opts.nextRunAtOverride, now + 60_000);
  assert.equal(runCalls[1].opts.nextRunAtOverride, undefined);

  const errorByClaim = new Map(updatedClaims.map((u) => [u.claimId, u.patch.error]));
  assert.equal(errorByClaim.get('c-missing-auto'), 'settled:automation_missing');
  assert.equal(errorByClaim.get('c-disabled'), 'settled:automation_disabled');
  assert.equal(errorByClaim.get('c-bot-missing'), 'settled:bot_missing');
  assert.equal(errorByClaim.get('c-bot-paused'), 'settled:bot_paused');
  assert.equal(errorByClaim.get('c-expired'), 'settled:outside_recovery_window');
  assert.equal(errorByClaim.get('c-future'), 'settled:outside_recovery_window');
  assert.equal(errorByClaim.get('c-rerun'), 'recovered:claim-rerun-1');
  assert.equal(errorByClaim.get('c-dedup'), 'recovered:claim-dedup-existing');
  assert.equal(errorByClaim.has('c-skip-neg'), false);
  assert.equal(errorByClaim.has('c-skip-done'), false);
});

test('evaluateBudgetGuard handles function, checkAutomationBudget, evaluateDispatch, and fallback shapes', async () => {
  const ctx = { botId: 'bot-1', automation: { id: 'auto-1' }, triggerKind: 'schedule', now: 1234 };

  assert.deepEqual(await evaluateBudgetGuard(null, ctx), { allowed: true });
  assert.deepEqual(await evaluateBudgetGuard({}, ctx), { allowed: true });

  // Function guard allowing and deferring off-peak
  assert.deepEqual(await evaluateBudgetGuard(async () => ({ allowed: true }), ctx), { allowed: true });
  assert.deepEqual(
    await evaluateBudgetGuard(async () => ({ allowed: false, offPeakDeferred: true, deferUntilMs: 9999.7 }), ctx),
    { allowed: false, reason: 'off_peak_only', deferUntilMs: 9999, offPeakDeferred: true },
  );

  // checkAutomationBudget
  assert.deepEqual(
    await evaluateBudgetGuard({ checkAutomationBudget: async () => ({ allowed: false, reason: 'daily_cap' }) }, ctx),
    { allowed: false, reason: 'daily_cap', deferUntilMs: null, offPeakDeferred: false },
  );

  // evaluateDispatch
  let seenDispatchArgs = null;
  const dispatchRes = await evaluateBudgetGuard({
    evaluateDispatch: async (args) => {
      seenDispatchArgs = args;
      return { allowed: false, deferUntilMs: Number.NaN };
    },
  }, ctx);
  assert.deepEqual(seenDispatchArgs, {
    botId: 'bot-1',
    sourceKind: 'automation',
    automationId: 'auto-1',
    triggerKind: 'schedule',
    now: 1234,
  });
  assert.deepEqual(dispatchRes, {
    allowed: false,
    reason: 'budget_exceeded',
    deferUntilMs: null,
    offPeakDeferred: false,
  });
});

test('normalizeTriggers filters invalid entries, normalizes kinds, and sanitizes webhook contains', () => {
  assert.deepEqual(normalizeTriggers(null), []);
  assert.deepEqual(normalizeTriggers('not-an-array'), []);

  const normalized = normalizeTriggers([
    null,
    'invalid',
    { kind: '   ' },
    { kind: ' Schedule ', cron: '0 * * * *' },
    { kind: 'WEBHOOK', webhookId: 'wh-1', contains: '  deploy  ' },
    { kind: 'webhook', webhookId: 'wh-2', contains: '   ' },
  ]);

  assert.equal(normalized.length, 3);
  assert.deepEqual(normalized[0], { kind: 'schedule', cron: '0 * * * *' });
  assert.equal(normalized[1].kind, 'webhook');
  assert.equal(normalized[1].webhookId, 'wh-1');
  assert.ok(normalized[1].contains !== undefined);
  assert.equal(normalized[2].kind, 'webhook');
  assert.equal('contains' in normalized[2], false);
});
