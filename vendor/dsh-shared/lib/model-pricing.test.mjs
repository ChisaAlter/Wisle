import test from 'node:test';
import assert from 'node:assert/strict';
import {
  DEFAULT_CNY_PER_USD,
  MODEL_PRICING_TABLE,
  calculateModelUsageCost,
  isPeakBillingTime,
  resolveModelPricing,
} from './model-pricing.mjs';

// 2026-08-17 is a Monday. Beijing 10:00 (02:00 UTC) is peak; 20:00 (12:00 UTC) is off-peak.
const PEAK_EPOCH_MS = Date.UTC(2026, 7, 17, 2, 0, 0);
const OFF_PEAK_EPOCH_MS = Date.UTC(2026, 7, 17, 12, 0, 0);
const WEEKEND_EPOCH_MS = Date.UTC(2026, 7, 16, 2, 0, 0);

test('unknown or empty models return costKnown:false and costUsd:null without fabricating 0', () => {
  const usage = { inputTokens: 100_000, cacheReadTokens: 50_000, outputTokens: 20_000 };
  for (const badModel of ['unknown-model', 'deepseek-v99-ultra', 'provider/nonexistent', '', null, undefined]) {
    const res = calculateModelUsageCost(usage, badModel);
    assert.deepEqual(res, { costUsd: null, costKnown: false, matchedModel: null });
  }
});

test('official DeepSeek V4 models calculate exact peak and off-peak USD costs matching usage-panel table', () => {
  // deepseek-v4-flash peak CNY/M: hit=0.1, miss=3, output=9; idle CNY/M: hit=0.05, miss=1.5, output=4.5
  const usage = {
    inputTokens: 500_000,
    cacheWriteTokens: 500_000, // billed at miss rate -> total miss = 1_000_000 tokens
    cacheReadTokens: 1_000_000,
    outputTokens: 1_000_000,
  };
  // Peak CNY = 1 * 3 + 1 * 0.1 + 1 * 9 = 12.1 CNY -> USD = 12.1 / 7.2
  const peak = calculateModelUsageCost(usage, 'deepseek-v4-flash', { at: PEAK_EPOCH_MS });
  assert.equal(peak.costKnown, true);
  assert.equal(peak.matchedModel, 'deepseek-v4-flash');
  assert.equal(peak.costUsd, Number((12.1 / DEFAULT_CNY_PER_USD).toFixed(8)));

  // Off-peak CNY = 1 * 1.5 + 1 * 0.05 + 1 * 4.5 = 6.05 CNY -> exactly half of peak
  const offPeak = calculateModelUsageCost(usage, 'deepseek-official/DEEPSEEK-V4-FLASH', { at: OFF_PEAK_EPOCH_MS });
  assert.equal(offPeak.costKnown, true);
  assert.equal(offPeak.matchedModel, 'deepseek-v4-flash');
  assert.equal(offPeak.costUsd, Number((6.05 / DEFAULT_CNY_PER_USD).toFixed(8)));

  // peakValley: false bills off-peak instant at peak column
  const flatPeak = calculateModelUsageCost(usage, 'deepseek-v4-flash', { at: OFF_PEAK_EPOCH_MS, peakValley: false });
  assert.equal(flatPeak.costUsd, peak.costUsd);
});

test('deepseek-chat and deepseek-reasoner USD pricing and customPrices overrides work accurately', () => {
  const usage = { input: 1_000_000, cacheRead: 1_000_000, output: 1_000_000 };
  const chat = calculateModelUsageCost(usage, 'deepseek/deepseek-chat', { isPeak: true });
  assert.equal(chat.costKnown, true);
  assert.equal(chat.matchedModel, 'deepseek-chat');
  assert.equal(chat.costUsd, Number((0.27 + 0.07 + 1.1).toFixed(8)));

  const custom = calculateModelUsageCost(usage, 'relay/my-model', {
    isPeak: false,
    customPrices: {
      'relay/my-model': { inputCacheHitUsd: 0.2, inputCacheMissUsd: 2.0, outputUsd: 4.0 },
    },
  });
  // Off-peak derived as half of peak: 0.1 + 1.0 + 2.0 = 3.1 USD
  assert.equal(custom.costKnown, true);
  assert.equal(custom.matchedModel, 'relay/my-model');
  assert.equal(custom.costUsd, 3.1);
});

test('isPeakBillingTime and resolveModelPricing expose expected metadata', () => {
  assert.equal(isPeakBillingTime(PEAK_EPOCH_MS), true);
  assert.equal(isPeakBillingTime(OFF_PEAK_EPOCH_MS), false);
  assert.equal(isPeakBillingTime(WEEKEND_EPOCH_MS), false);
  assert.ok(MODEL_PRICING_TABLE.length >= 3);
  assert.equal(resolveModelPricing('deepseek-v4-pro')?.matchedModel, 'deepseek-v4-pro');
  assert.equal(resolveModelPricing('no-such-model'), null);
});
