import { normalizeSubscriptionSummary } from './cloud-validation.js';

export { normalizeSubscriptionSummary };

/**
 * @typedef {import('./cloud-validation.js').CloudSubscriptionSummary} CloudSubscriptionSummary
 * @typedef {{
 *   subscription: CloudSubscriptionSummary | null,
 *   redemption: Record<string, any> | null,
 * }} CloudRedeemResult
 * @typedef {{
 *   accountId: string,
 *   ownerUserId: string,
 *   balanceCents: number,
 *   currency: string,
 *   quotaLimitCents: number | null,
 *   usedThisPeriodCents: number,
 *   status: string,
 *   periodStartMs: number | null,
 *   updatedAtMs: number | null,
 *   subscription?: CloudSubscriptionSummary | null,
 * }} CloudBillingAccount
 * @typedef {{
 *   id: string,
 *   kind: string,
 *   amountCents: number,
 *   balanceAfterCents: number,
 *   currency: string,
 *   description: string,
 *   spaceId: string | null,
 *   createdAtMs: number,
 * }} CloudBillingLedgerItem
 * @typedef {{
 *   account: CloudBillingAccount,
 *   items: CloudBillingLedgerItem[],
 *   total: number,
 *   limit: number,
 *   offset: number,
 *   balanceCents: number,
 *   currency: string,
 *   quotaLimitCents: number | null,
 *   usedThisPeriodCents: number,
 *   status: string,
 *   periodStartMs: number | null,
 *   updatedAtMs: number | null,
 *   subscription?: CloudSubscriptionSummary | null,
 * }} CloudBillingSummary
 */

/**
 * @param {unknown} raw
 * @param {string} [fallback]
 * @returns {string}
 */
function nonEmptyString(raw, fallback = '') {
  return typeof raw === 'string' && raw.trim() ? raw.trim() : fallback;
}

/**
 * @param {unknown} raw
 * @param {number} fallback
 * @returns {number}
 */
function finiteNumber(raw, fallback) {
  const n = Number(raw);
  return Number.isFinite(n) ? n : fallback;
}

/**
 * @param {unknown} raw
 * @returns {number | null}
 */
function nullableNumber(raw) {
  if (raw === null || raw === undefined || raw === '') return null;
  const n = Number(raw);
  return Number.isFinite(n) ? n : null;
}

/**
 * Normalize billing account payload from `/api/v1/billing/account`.
 * @param {any} raw
 * @returns {CloudBillingAccount}
 */
export function normalizeBillingAccount(raw) {
  return {
    accountId: typeof raw?.accountId === 'string' ? raw.accountId : '',
    ownerUserId: typeof raw?.ownerUserId === 'string' ? raw.ownerUserId : '',
    balanceCents: finiteNumber(raw?.balanceCents, 0),
    currency: nonEmptyString(raw?.currency, 'USD'),
    quotaLimitCents: nullableNumber(raw?.quotaLimitCents),
    usedThisPeriodCents: finiteNumber(raw?.usedThisPeriodCents, 0),
    status: nonEmptyString(raw?.status, 'active'),
    periodStartMs: typeof raw?.periodStartMs === 'number' ? raw.periodStartMs : null,
    updatedAtMs: typeof raw?.updatedAtMs === 'number' ? raw.updatedAtMs : null,
    subscription: normalizeSubscriptionSummary(raw?.subscription),
  };
}

/**
 * @param {any} raw
 * @param {string} fallbackCurrency
 * @returns {CloudBillingLedgerItem[]}
 */
export function normalizeBillingLedgerItems(raw, fallbackCurrency) {
  const list = Array.isArray(raw?.items) ? raw.items : (Array.isArray(raw) ? raw : []);
  /** @type {CloudBillingLedgerItem[]} */
  const out = [];
  for (const item of list) {
    if (!item || typeof item !== 'object') continue;
    const amountCents = Number(item.amountCents);
    const balanceAfterCents = Number(item.balanceAfterCents);
    out.push({
      id: typeof item.id === 'string' ? item.id : '',
      kind: typeof item.kind === 'string' ? item.kind : 'usage',
      amountCents: Number.isFinite(amountCents) ? amountCents : 0,
      balanceAfterCents: Number.isFinite(balanceAfterCents) ? balanceAfterCents : 0,
      currency: typeof item.currency === 'string' && item.currency.trim() ? item.currency.trim() : fallbackCurrency,
      description: typeof item.description === 'string' ? item.description : '',
      spaceId: typeof item.spaceId === 'string' ? item.spaceId : null,
      createdAtMs: Number.isFinite(Number(item.createdAtMs)) ? Number(item.createdAtMs) : 0,
    });
  }
  return out;
}
