import type { BotBudgetUsageSummary } from '../store/rpc';

type Bucket = 'costUsd' | 'peakCostUsd' | 'offPeakCostUsd';

/** The subtotal excludes unpriced events. Only an actual, fully priced zero is $0.00. */
export function budgetCost(usage: BotBudgetUsageSummary | null, zh: boolean, bucket: Bucket = 'costUsd'): string {
  const amount = usage?.[bucket];
  if (typeof amount !== 'number' || !Number.isFinite(amount)) return '—';
  const partial = usage?.costKnown === false || (usage?.unknownCostEvents ?? 0) > 0;
  if (partial && amount === 0) return zh ? '未计价' : 'Unpriced';
  const price = amount > 0 && amount < 0.0001 ? '<$0.0001' : '$' + amount.toFixed(amount > 0 && amount < 0.01 ? 4 : 2);
  return partial ? (zh ? '已计 ' : 'Priced ') + price : price;
}

export function cachePercent(usage: BotBudgetUsageSummary | null): number | null {
  const rate = usage?.cacheHitRate;
  if (!usage || typeof rate !== 'number' || !Number.isFinite(rate)) return null;
  if (usage.inputTokens === 0 && !usage.cacheReadTokens && !usage.cacheWriteTokens) return null;
  return Math.round(rate <= 1 ? rate * 100 : rate);
}
