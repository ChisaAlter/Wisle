import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { openBotsDatabase } from '../lib/bots/db.js';
import { createWorkStore } from '../lib/bots/work-store.js';
import { createBudgetService, isPeakNow, utcDayKey } from '../lib/bots/budget-service.js';
import { installBotPromptAndTurnHooks } from '../lib/bots/prompt-engine.js';
import { createLookAroundService } from '../lib/bots/look-around-service.js';

test('budgetService.recordUsage deduplicates by usageEventId in one SQLite tx, attributes to original occurredAt, and marks unknown pricing explicitly', (t) => {
  const dshHome = fs.mkdtempSync(path.join(os.tmpdir(), 'whale-budget-tx-'));
  const dbHandle = openBotsDatabase({ dshHome });
  t.after(() => {
    dbHandle.close();
    fs.rmSync(dshHome, { recursive: true, force: true });
  });
  const workStore = createWorkStore(dbHandle.db);
  const budgetService = createBudgetService({ workStore });

  // Monday 2026-08-17 02:30:00 UTC = 10:30 Beijing time (PEAK)
  const peakOccurredAt = Date.parse('2026-08-17T02:30:00Z');
  assert.equal(isPeakNow(peakOccurredAt), true);
  // Recorded/replayed much later on Tuesday 2026-08-18 15:00:00 UTC = 23:00 Beijing time (OFF-PEAK)
  const lateRecordedAt = Date.parse('2026-08-18T15:00:00Z');
  assert.equal(isPeakNow(lateRecordedAt), false);

  const first = budgetService.recordUsage({
    usageEventId: 'evt-chat-1',
    botId: 'bot-1',
    sourceKind: 'bot_chats',
    modelId: 'deepseek-chat',
    occurredAt: peakOccurredAt,
    inputTokens: 1_000_000,
    cacheReadTokens: 0,
    cacheWriteTokens: 0,
    outputTokens: 500_000,
  }, lateRecordedAt);

  assert.equal(first.deduplicated, false);
  assert.equal(first.costKnown, true);
  assert.equal(first.matchedModel, 'deepseek-chat');
  assert.equal(first.dayUtc, utcDayKey(peakOccurredAt));
  assert.equal(first.isPeak, true);
  // Peak deepseek-chat: 1M * $0.27 + 0.5M * $1.10 = $0.82
  assert.equal(first.costUsd, 0.82);
  assert.equal(first.usage.peakCostUsd, 0.82);
  assert.equal(first.usage.offPeakCostUsd, 0);

  // Replay exact same usageEventId -> deduplicated, zero double counting
  const replay = budgetService.recordUsage({
    usageEventId: 'evt-chat-1',
    botId: 'bot-1',
    sourceKind: 'bot_chats',
    modelId: 'deepseek-chat',
    occurredAt: peakOccurredAt,
    inputTokens: 1_000_000,
    outputTokens: 500_000,
  }, lateRecordedAt + 5000);

  assert.equal(replay.deduplicated, true);
  const daySummary = budgetService.getBudgetSummary('bot-1', { dayUtc: '2026-08-17', at: peakOccurredAt });
  assert.equal(daySummary.today.inputTokens, 1_000_000);
  assert.equal(daySummary.today.outputTokens, 500_000);
  assert.equal(daySummary.today.costUsd, 0.82);
  assert.equal(daySummary.today.costKnown, true);

  // Late UTC day has zero usage attributed to it
  const lateDaySummary = budgetService.getBudgetSummary('bot-1', { dayUtc: '2026-08-18', at: lateRecordedAt });
  assert.equal(lateDaySummary.today.totalTokens, 0);

  // Unknown model pricing -> costKnown: false, costUsd: null, unknownCostEvents: 1 (never fabricate known 0 cost)
  const unknown = budgetService.recordUsage({
    usageEventId: 'evt-unknown-1',
    botId: 'bot-1',
    sourceKind: 'bot_chats',
    modelId: 'custom-unpriced-model-v9',
    occurredAt: lateRecordedAt,
    inputTokens: 1200,
    outputTokens: 300,
  }, lateRecordedAt);

  assert.equal(unknown.costKnown, false);
  assert.equal(unknown.costUsd, null);
  assert.equal(unknown.matchedModel, null);
  const storedEv = workStore.getBotUsageEvent('evt-unknown-1');
  assert.equal(storedEv.costKnown, false);
  assert.equal(storedEv.costUsd, null);
  const unknownDay = budgetService.getBudgetSummary('bot-1', { dayUtc: '2026-08-18', at: lateRecordedAt });
  assert.equal(unknownDay.today.totalTokens, 1500);
  assert.equal(unknownDay.today.unknownCostEvents, 1);
  assert.equal(unknownDay.today.costKnown, false);
});

test('prompt-engine meters assistant/message usage idempotently and look-around-service meters sweep usage', async (t) => {
  const dshHome = fs.mkdtempSync(path.join(os.tmpdir(), 'whale-usage-hooks-'));
  const dbHandle = openBotsDatabase({ dshHome });
  t.after(() => {
    dbHandle.close();
    fs.rmSync(dshHome, { recursive: true, force: true });
  });
  const { db, bots: botsStore } = dbHandle;
  const workStore = createWorkStore(db);
  const budgetService = createBudgetService({ workStore });

  const bot = botsStore.insertBot({ id: 'bot-meter', name: 'MeteredBot', folder: 'metered-bot', chatSessionId: 'sess-meter' });
  const listeners = new Map();
  const ctx = {
    on(event, fn) {
      listeners.set(event, fn);
      return () => listeners.delete(event);
    },
    systemPrompt: { section: () => () => {}, context: () => () => {} },
  };
  const runtime = {
    ctx, dshHome, botsStore, workStore, budgetService,
    eventBus: { emit() {} },
  };
  const dispose = installBotPromptAndTurnHooks(ctx, runtime);
  t.after(() => dispose());

  const onSessionEvent = listeners.get('session/event');
  const session = { id: 'sess-meter', header: { agentPreset: 'dsh-bot', model: 'deepseek-chat' } };
  const occurredAt = Date.parse('2026-08-17T02:30:00Z');
  const assistantEvent = {
    id: 'msg-42',
    type: 'assistant/message',
    timestamp: occurredAt,
    data: {
      text: 'Hello',
      model: 'deepseek-chat',
      usage: { inputTokens: 100_000, cacheReadTokens: 0, cacheWriteTokens: 0, outputTokens: 50_000 },
    },
  };

  // Deliver twice (replay) -> only recorded once
  onSessionEvent(session, assistantEvent);
  onSessionEvent(session, assistantEvent);

  const chatRows = budgetService.listUsage({ botId: bot.id, dayUtc: '2026-08-17' });
  assert.equal(chatRows.length, 1);
  assert.equal(chatRows[0].sourceKind, 'bot_chats');
  assert.equal(chatRows[0].inputTokens, 100_000);
  assert.equal(chatRows[0].outputTokens, 50_000);
  assert.ok(chatRows[0].costUsd > 0);

  // Look Around sweep usage metering
  const lookAround = createLookAroundService({
    dshHome,
    botsStore,
    sessionRuntime: {},
    eventBus: { emit() {} },
    budgetService,
    enableScheduler: false,
    runSweep: async () => ({
      ok: true,
      summary: 'checked',
      modelId: 'deepseek-chat',
      occurredAt,
      usage: { inputTokens: 20_000, outputTokens: 10_000 },
    }),
  });
  t.after(() => lookAround.close());

  const sweepRes = await lookAround.lookNow(bot.id, occurredAt);
  assert.equal(sweepRes.ok, true);
  const rowsAfterSweep = budgetService.listUsage({ botId: bot.id, dayUtc: '2026-08-17' });
  const lookRow = rowsAfterSweep.find((r) => r.sourceKind === 'look_around');
  assert.ok(lookRow);
  assert.equal(lookRow.inputTokens, 20_000);
  assert.equal(lookRow.outputTokens, 10_000);
  assert.ok(lookRow.costUsd > 0);
});
