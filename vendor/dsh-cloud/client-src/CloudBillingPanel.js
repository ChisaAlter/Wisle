/**
 * Billing summary, subscription compute quota, redemption code input,
 * space sandbox machine selector, and recent ledger list for Wisle Cloud settings.
 */

import * as React from 'react';
import { Button, Input, Tag } from '@deepseek-ai/dsh-client-ui-primitives';
import { SafeToast } from './SafeToast.js';
import { normalizeBillingSummary } from './cloud-store.js';

const h = React.createElement;

const SANDBOX_MACHINE_OPTIONS = Object.freeze([
  Object.freeze({ id: 's_1c2g', labelKey: 'account.subMachineS1c2g' }),
  Object.freeze({ id: 's_2c2g', labelKey: 'account.subMachineS2c2g' }),
  Object.freeze({ id: 'm_2c4g', labelKey: 'account.subMachineM2c4g' }),
]);

const WALLET_STATUS_META = Object.freeze({
  active: Object.freeze({ key: 'account.walletStatusActive', tone: 'outline' }),
  frozen: Object.freeze({ key: 'account.walletStatusFrozen', tone: 'danger' }),
  exhausted: Object.freeze({ key: 'account.walletStatusExhausted', tone: 'warning' }),
  suspended: Object.freeze({ key: 'account.walletStatusSuspended', tone: 'danger' }),
});

/**
 * Format cents amount as currency string.
 * @param {number | null | undefined} cents
 * @param {string} [currency]
 * @returns {string}
 */
function formatBillingMoney(cents, currency = 'USD') {
  if (cents === null || cents === undefined || !Number.isFinite(Number(cents))) return '-';
  const numeric = Number(cents);
  const sign = numeric < 0 ? '-' : '';
  const formatted = (Math.abs(numeric) / 100).toFixed(2);
  const code = String(currency || 'USD').toUpperCase();
  if (code === 'CNY') return `${sign}¥${formatted}`;
  if (code === 'USD') return `${sign}$${formatted}`;
  return `${sign}${formatted} ${code}`;
}

const LEDGER_KIND_KEYS = Object.freeze({
  usage: 'account.billingKind.usage',
  topup: 'account.billingKind.topup',
  credit: 'account.billingKind.credit',
  refund: 'account.billingKind.refund',
  adjustment: 'account.billingKind.adjustment',
  subscription: 'account.billingKind.subscription',
});

/**
 * Translate raw billing ledger kinds into localized labels.
 * @param {unknown} rawKind
 * @param {Function} t
 * @returns {string}
 */
function formatLedgerKind(rawKind, t) {
  const normalized = typeof rawKind === 'string' ? rawKind.trim().toLowerCase() : '';
  const key = /** @type {Record<string, string>} */ (LEDGER_KIND_KEYS)[normalized || 'usage'];
  return key ? t(key) : String(rawKind || t('account.billingKind.usage'));
}

/** @param {{ ledger: Array<Record<string, any>>, currency: string, t: Function }} props */
function BillingLedgerList({ ledger, currency, t }) {
  if (!Array.isArray(ledger) || ledger.length === 0) {
    return h('div', { className: 'dshc-caption', 'data-cloud-billing': 'ledger-empty' }, t('account.billingLedgerEmpty'));
  }
  return h(
    'div',
    { className: 'dshc-list', 'data-cloud-billing': 'ledger' },
    ledger.slice(0, 10).map((entry, idx) => {
      const id = String(entry?.id || idx);
      const kindLabel = formatLedgerKind(entry?.kind, t);
      const desc = entry?.description || kindLabel || id;
      return h(
        'div',
        { key: id, className: 'dshc-listItem', 'data-cloud-ledger-item': id },
        h(
          'div',
          { className: 'dshc-col' },
          h('span', null, desc),
          h('span', { className: 'dshc-caption' }, kindLabel),
        ),
        h('span', { className: 'dshc-mono' }, formatBillingMoney(entry?.amountCents, currency)),
      );
    }),
  );
}

/**
 * Format compute minutes into equivalent hours for `1C/2G` (1x) or `2C/4G` (2x).
 * @param {number | null | undefined} minutes
 * @param {number} multiplier
 * @returns {string}
 */
function formatComputeHours(minutes, multiplier) {
  const numeric = Number(minutes);
  if (!Number.isFinite(numeric) || numeric <= 0) return '0';
  const hours = numeric / (60 * multiplier);
  const rounded = Math.round(hours * 10) / 10;
  return Number.isInteger(rounded) ? String(rounded) : rounded.toFixed(1);
}

/**
 * Show the expiry date in the same local time zone as other account controls.
 * @param {number | null | undefined} ms
 * @returns {string}
 */
function formatExpiryDate(ms) {
  if (ms === null || ms === undefined || !Number.isFinite(Number(ms)) || Number(ms) <= 0) return '';
  return new Date(Number(ms)).toLocaleDateString('sv-SE');
}

/**
 * Determine why the active Space sandbox machine spec selector should be disabled, if any.
 * @param {Record<string, any>} sub
 * @param {Record<string, any> | null} activeSpace
 * @param {string} activeSpaceId
 * @param {Function} t
 * @returns {string}
 */
function resolveMachineDisabledReason(sub, activeSpace, activeSpaceId, t) {
  if (!activeSpaceId) return t('account.subMachineDisabledNoSpace');
  const role = typeof activeSpace?.role === 'string' ? activeSpace.role.trim().toLowerCase() : '';
  if (typeof activeSpace?.sandboxConfigAllowed === 'boolean') {
    if (activeSpace.sandboxConfigAllowed) return '';
    return role && role !== 'owner' && role !== 'admin'
      ? t('account.subMachineDisabledRole')
      : t('account.subMachineDisabledFree');
  }
  const noAllowedSizes = Array.isArray(sub.allowedMachineSizes) && sub.allowedMachineSizes.length === 0;
  if (sub.enforcementEnabled && (!sub.allowCloudSandbox || noAllowedSizes)) {
    return t('account.subMachineDisabledFree');
  }
  if (role && role !== 'owner' && role !== 'admin') {
    return t('account.subMachineDisabledRole');
  }
  return '';
}

/**
 * Format wallet account status independently from subscription status.
 * @param {unknown} rawStatus
 * @param {Function} t
 * @returns {{ label: string, tone: string } | null}
 */
function formatWalletStatusMeta(rawStatus, t) {
  const status = typeof rawStatus === 'string' ? rawStatus.trim().toLowerCase() : '';
  if (!status) return null;
  const known = WALLET_STATUS_META[status];
  if (known) return { label: t(known.key), tone: known.tone };
  return { label: String(rawStatus).trim(), tone: 'outline' };
}

async function fetchBillingSummary(cloudStore, queryOpts) {
  if (typeof cloudStore?.getBillingSummary === 'function') {
    const res = await cloudStore.getBillingSummary(queryOpts);
    return res?.summary || null;
  }
  const raw = await globalThis?.window?.shell?.cloud?.getBillingSummary?.(queryOpts);
  return normalizeBillingSummary(raw);
}

async function invokeRedeemCode(cloudStore, payload) {
  if (typeof cloudStore?.redeemSubscriptionCode === 'function') {
    return cloudStore.redeemSubscriptionCode(payload);
  }
  return globalThis?.window?.shell?.cloud?.redeemSubscriptionCode?.(payload);
}

async function invokeMachineSizeUpdate(cloudStore, payload) {
  if (typeof cloudStore?.setSpaceSandboxConfig === 'function') {
    return cloudStore.setSpaceSandboxConfig(payload);
  }
  return globalThis?.window?.shell?.cloud?.setSpaceSandboxConfig?.(payload);
}

function resolveSubStatus(sub, t) {
  if (!sub) return { subStatusLabel: '', subStatusTone: 'outline' };
  const subStatusLabel = sub.status === 'expired'
    ? t('account.subStatusExpired')
    : (sub.status === 'active' ? t('account.subStatusActive') : sub.status);
  const subStatusTone = sub.status === 'expired' ? 'warning' : 'outline';
  return { subStatusLabel, subStatusTone };
}

/** @param {any} activeSpace @param {any} sub @returns {string} */
function resolveCurrentMachineSize(activeSpace, sub) {
  const spaceSize = activeSpace?.sandboxMachineSize;
  if (spaceSize === 'm_2c4g' || spaceSize === 's_2c2g' || spaceSize === 's_1c2g') return spaceSize;
  return sub?.defaultMachineSize || 's_1c2g';
}

/** @param {any} sub @returns {number} */
function resolveComputeProgressPct(sub) {
  if (!sub || sub.includedComputeMinutes <= 0) return 0;
  return Math.min(100, Math.max(0, Math.round((sub.remainingComputeMinutes / sub.includedComputeMinutes) * 100)));
}

function resolveSubscriptionDisplay(sub, activeSpace, activeSpaceId, currentUserId, t) {
  const activeSpaceName = String(activeSpace?.name || activeSpaceId || t('account.subMachineDefaultSpace'));
  const spaceOwnerId = typeof activeSpace?.ownerUserId === 'string' ? activeSpace.ownerUserId.trim() : '';
  const isOwnedActiveSpace = Boolean(activeSpaceId && spaceOwnerId && currentUserId && spaceOwnerId === currentUserId);
  const isNonOwnerSpace = Boolean(activeSpace && !isOwnedActiveSpace);
  const redeemSpaceId = isOwnedActiveSpace ? activeSpaceId : undefined;
  const currentMachineSize = resolveCurrentMachineSize(activeSpace, sub);
  const machineDisabledReason = sub ? resolveMachineDisabledReason(sub, activeSpace, activeSpaceId, t) : '';
  const expiryDate = sub ? formatExpiryDate(sub.currentPeriodEndMs) : '';
  const computeProgressPct = resolveComputeProgressPct(sub);
  const { subStatusLabel, subStatusTone } = resolveSubStatus(sub, t);
  return {
    activeSpaceName,
    isNonOwnerSpace,
    redeemSpaceId,
    currentMachineSize,
    machineDisabledReason,
    expiryDate,
    computeProgressPct,
    subStatusLabel,
    subStatusTone,
  };
}

function SubscriptionRedeemRow({
  redeemCode,
  onRedeemCodeChange,
  redeeming,
  busy,
  onRedeem,
  redeemFeedback,
  onClearRedeemFeedback,
  isNonOwnerSpace,
  t,
}) {
  return h(
    'div',
    { className: 'dshc-col', 'data-cloud-subscription': 'redeem' },
    h('span', { className: 'dshc-fieldLabel' }, t('account.subRedeemLabel')),
    h(
      'div',
      { className: 'dshc-row' },
      h(Input, {
        className: 'dshc-grow',
        value: redeemCode,
        'data-cloud-input': 'redeem-code',
        'aria-label': t('account.subRedeemLabel'),
        placeholder: t('account.subRedeemPlaceholder'),
        onChange: (e) => onRedeemCodeChange(e?.target ? e.target.value : String(e || '')),
      }),
      h(
        Button,
        {
          type: 'button',
          variant: 'primary',
          size: 'sm',
          className: 'dshc-btnPrimary',
          'data-cloud-action': 'redeem-code',
          loading: redeeming,
          feedback: redeeming ? t('account.subRedeeming') : undefined,
          disabled: Boolean(busy || redeeming || !redeemCode.trim()),
          onClick: onRedeem,
        },
        t('account.subRedeemButton'),
      ),
    ),
    redeemFeedback
      ? h(SafeToast, {
        key: `redeem:${redeemFeedback.seq}:${redeemFeedback.text}`,
        text: redeemFeedback.text,
        tone: redeemFeedback.tone === 'error' ? 'error' : 'success',
        holdMs: redeemFeedback.tone === 'error' ? 5000 : 3500,
        onDone: () => onClearRedeemFeedback(redeemFeedback.seq),
      })
      : null,
    isNonOwnerSpace
      ? h('div', { className: 'dshc-caption', 'data-cloud-subscription': 'redeem-personal-hint' }, t('account.subRedeemPersonalHint'))
      : null,
  );
}

function SubscriptionMachineSizeRow({
  sub,
  paidBilling = true,
  activeSpaceName,
  currentMachineSize,
  machineDisabledReason,
  busy,
  updatingMachine,
  onMachineSizeChange,
  machineFeedback,
  onClearMachineFeedback,
  t,
}) {
  const allowed = Array.isArray(sub.allowedMachineSizes) ? sub.allowedMachineSizes : [];
  const visibleOptions = !paidBilling && allowed.length > 0
    ? SANDBOX_MACHINE_OPTIONS.filter((opt) => allowed.includes(opt.id))
    : SANDBOX_MACHINE_OPTIONS;
  return h(
    'div',
    { className: 'dshc-col', 'data-cloud-subscription': 'machine-size' },
    h('span', { className: 'dshc-fieldLabel' }, t('account.subMachineTitle', { space: activeSpaceName })),
    h(
      'div',
      { className: 'dshc-row', role: 'group', 'aria-label': t('account.subMachineTitle', { space: activeSpaceName }) },
      visibleOptions.map((opt) => {
        const disallowedByPlan = sub.enforcementEnabled
          && allowed.length > 0
          && !allowed.includes(opt.id);
        const active = currentMachineSize === opt.id;
        return h(
          Button,
          {
            key: opt.id,
            type: 'button',
            variant: active ? 'primary' : 'outline',
            size: 'sm',
            'data-cloud-machine-size': opt.id,
            'aria-pressed': active,
            disabled: Boolean(busy || updatingMachine || machineDisabledReason || disallowedByPlan),
            onClick: () => onMachineSizeChange(opt.id),
          },
          t(opt.labelKey),
        );
      }),
    ),
    machineDisabledReason
      ? h('div', { className: 'dshc-caption', 'data-cloud-machine-hint': 'disabled' }, machineDisabledReason)
      : null,
    machineFeedback
      ? h(SafeToast, {
        key: `machine:${machineFeedback.seq}:${machineFeedback.text}`,
        text: machineFeedback.text,
        tone: machineFeedback.tone === 'error' ? 'error' : 'success',
        holdMs: machineFeedback.tone === 'error' ? 5000 : 3500,
        onDone: () => onClearMachineFeedback(machineFeedback.seq),
      })
      : null,
  );
}

/** @param {{sub: any, paidBilling: boolean, display: any, t: Function}} props */
function ComputeStats({ sub, paidBilling, display, t }) {
  if (!sub.enforcementEnabled && sub.includedComputeMinutes === 0 && sub.maxConcurrentSandboxes === 0) {
    return h('div', { className: 'dshc-caption' }, t('account.subNoLimit'));
  }
  const single2c2gOnly = !paidBilling && (
    sub.defaultMachineSize === 's_2c2g' ||
    (Array.isArray(sub.allowedMachineSizes) && sub.allowedMachineSizes.length === 1 && sub.allowedMachineSizes[0] === 's_2c2g')
  );
  return h(
    'div',
    { className: 'dshc-statGrid' },
    h(
      'div',
      { className: 'dshc-statBox', 'data-cloud-subscription': 'compute' },
      h('span', { className: 'dshc-caption' }, t('account.subComputeMinutes')),
      h('strong', { className: 'dshc-mono' }, t('account.subComputeValue', {
        remaining: sub.remainingComputeMinutes,
        included: sub.includedComputeMinutes,
      })),
      h('div', { className: 'dshc-progressTrack' }, h('div', {
        className: 'dshc-progressFill',
        style: { width: `${display.computeProgressPct}%` },
      })),
      h('span', { className: 'dshc-caption' }, single2c2gOnly
        ? t('account.subHoursSingle', {
          spec: '2C/2G',
          h: formatComputeHours(sub.remainingComputeMinutes, 1),
        })
        : t('account.subHoursEquivalent', {
          h1: formatComputeHours(sub.remainingComputeMinutes, 1),
          h2: formatComputeHours(sub.remainingComputeMinutes, 2),
        })),
    ),
    h(
      'div',
      { className: 'dshc-statBox', 'data-cloud-subscription': 'concurrency' },
      h('span', { className: 'dshc-caption' }, t('account.subConcurrency')),
      h('strong', { className: 'dshc-mono' }, `${sub.activeSandboxes} / ${sub.maxConcurrentSandboxes}`),
    ),
  );
}

function SubscriptionSummaryBox({
  sub,
  paidBilling = true,
  display,
  busy,
  redeemCode,
  onRedeemCodeChange,
  redeeming,
  onRedeem,
  redeemFeedback,
  onClearRedeemFeedback,
  updatingMachine,
  onMachineSizeChange,
  machineFeedback,
  onClearMachineFeedback,
  t,
}) {
  const showNoSandboxNotice = sub.enforcementEnabled && !sub.allowCloudSandbox;
  const showBetaFreeNotice = !paidBilling && sub.allowCloudSandbox;
  return h(
    'div',
    { className: 'dshc-subBox', 'data-cloud-subscription': 'panel' },
    h(
      'div',
      { className: 'dshc-rowBetween' },
      h(
        'div',
        { className: 'dshc-row' },
        h('span', { className: 'dshc-fieldLabel' }, t('account.subPlanLabel')),
        h('span', { 'data-cloud-subscription': 'plan-name' }, h(Tag, { tone: 'outline' }, sub.planName)),
        h('span', { 'data-cloud-subscription': 'status' }, h(Tag, { tone: display.subStatusTone }, display.subStatusLabel)),
      ),
      display.expiryDate
        ? h('span', { className: 'dshc-caption', 'data-cloud-subscription': 'expiry' }, t(paidBilling ? 'account.subExpiresAt' : 'account.subResetsAt', { date: display.expiryDate }))
        : null,
    ),
    showNoSandboxNotice
      ? h('div', { className: 'dshc-infoBanner', 'data-cloud-subscription': 'free-notice' }, t('account.subFreeNotice'))
      : null,
    showBetaFreeNotice
      ? h('div', { className: 'dshc-infoBanner', 'data-cloud-subscription': 'beta-free-notice' }, t('account.subBetaFreeNotice'))
      : null,
    h(ComputeStats, { sub, paidBilling, display, t }),
    paidBilling
      ? h(SubscriptionRedeemRow, {
        redeemCode,
        onRedeemCodeChange,
        redeeming,
        busy,
        onRedeem,
        redeemFeedback,
        onClearRedeemFeedback,
        isNonOwnerSpace: display.isNonOwnerSpace,
        t,
      })
      : null,
    h(SubscriptionMachineSizeRow, {
      sub,
      paidBilling,
      activeSpaceName: display.activeSpaceName,
      currentMachineSize: display.currentMachineSize,
      machineDisabledReason: display.machineDisabledReason,
      busy,
      updatingMachine,
      onMachineSizeChange,
      machineFeedback,
      onClearMachineFeedback,
      t,
    }),
  );
}

function resolveActiveSpaceContext(state) {
  const spacesList = Array.isArray(state.spaces) ? state.spaces : [];
  const activeSpace = state.activeSpaceId
    ? spacesList.find((sp) => (sp?.spaceId || sp?.id) === state.activeSpaceId) || null
    : spacesList[0] || null;
  const activeSpaceId = String(state.activeSpaceId || activeSpace?.spaceId || activeSpace?.id || '');
  const currentUserId = String(state.user?.id || state.user?.userId || '').trim();
  const contextKey = `${Boolean(state.signedIn)}|${state.serverOrigin || ''}|${currentUserId}|${activeSpaceId}`;
  return { activeSpace, activeSpaceId, currentUserId, contextKey };
}

function formatBillingQuotaText(summary, currency, t) {
  if (!summary) return '-';
  const quotaLimitText = summary.quotaLimitCents === null
    ? t('account.billingQuotaUnlimited')
    : formatBillingMoney(summary.quotaLimitCents, currency);
  return `${formatBillingMoney(summary.usedThisPeriodCents, currency)} / ${quotaLimitText}`;
}

function resolveBillingPanelContext(state, localBillingState, redeemFeedbackState, machineFeedbackState, t) {
  const { activeSpace, activeSpaceId, currentUserId, contextKey } = resolveActiveSpaceContext(state);
  const localBilling = localBillingState?.key === contextKey ? localBillingState.summary : null;
  const redeemFeedback = redeemFeedbackState?.key === contextKey ? redeemFeedbackState : null;
  const machineFeedback = machineFeedbackState?.key === contextKey ? machineFeedbackState : null;
  const rawSummary = state.billingStatus ? state.billingSummary : (state.billingSummary || localBilling);
  const summary = rawSummary?.loaded ? rawSummary : normalizeBillingSummary(rawSummary);
  const currency = summary?.currency || 'USD';
  const quotaText = formatBillingQuotaText(summary, currency, t);
  const sub = summary?.subscription || null;
  const display = resolveSubscriptionDisplay(sub, activeSpace, activeSpaceId, currentUserId, t);
  const walletStatus = formatWalletStatusMeta(summary?.status, t);
  return {
    activeSpaceId,
    contextKey,
    redeemFeedback,
    machineFeedback,
    summary,
    currency,
    quotaText,
    sub,
    display,
    walletStatus,
  };
}

function formatRedeemSuccessText(res, t) {
  const planLabel = res?.result?.subscription?.planName || res?.subscription?.planName || '';
  return planLabel ? t('account.subRedeemSuccessPlan', { plan: planLabel }) : t('account.subRedeemSuccess');
}

/** @param {{ state: Record<string, any>, cloudStore: any, t: Function }} props */
export function BillingSummaryPanel({ state, cloudStore, t }) {
  const [localBillingState, setLocalBillingState] = React.useState(/** @type {{ key: string, summary: Record<string, any> } | null} */ (null));
  const [loading, setLoading] = React.useState(false);
  const [redeemCode, setRedeemCode] = React.useState('');
  const [redeeming, setRedeeming] = React.useState(false);
  const [redeemFeedbackState, setRedeemFeedbackState] = React.useState(/** @type {{ key: string, seq: number, tone: 'ok' | 'error', text: string } | null} */ (null));
  const [updatingMachine, setUpdatingMachine] = React.useState(false);
  const [machineFeedbackState, setMachineFeedbackState] = React.useState(/** @type {{ key: string, seq: number, tone: 'ok' | 'error', text: string } | null} */ (null));

  const ctx = resolveBillingPanelContext(state, localBillingState, redeemFeedbackState, machineFeedbackState, t);
  const { activeSpaceId, contextKey, redeemFeedback, machineFeedback, summary, currency, quotaText, sub, display, walletStatus } = ctx;
  const contextKeyRef = React.useRef(contextKey);
  const billingReqRef = React.useRef(0);
  const redeemReqRef = React.useRef(0);
  const machineReqRef = React.useRef(0);
  const feedbackSeqRef = React.useRef(0);
  contextKeyRef.current = contextKey;

  const isCurrentRequest = (reqRef, reqId, capturedKey) => reqId === reqRef.current && contextKeyRef.current === capturedKey;

  const loadBilling = async () => {
    const reqId = ++billingReqRef.current;
    const capturedKey = contextKeyRef.current;
    const queryOpts = activeSpaceId ? { spaceId: activeSpaceId } : undefined;
    setLoading(true);
    try {
      const normalized = await fetchBillingSummary(cloudStore, queryOpts);
      if (!isCurrentRequest(billingReqRef, reqId, capturedKey)) return;
      if (normalized) setLocalBillingState({ key: capturedKey, summary: normalized });
    } catch {
      if (isCurrentRequest(billingReqRef, reqId, capturedKey)) setLocalBillingState(null);
    } finally {
      if (isCurrentRequest(billingReqRef, reqId, capturedKey)) setLoading(false);
    }
  };

  React.useEffect(() => {
    billingReqRef.current += 1;
    redeemReqRef.current += 1;
    machineReqRef.current += 1;
    setLocalBillingState(null);
    setRedeemCode('');
    setRedeemFeedbackState(null);
    setMachineFeedbackState(null);
    setLoading(false);
    setRedeeming(false);
    setUpdatingMachine(false);
  }, [contextKey]);

  React.useEffect(() => {
    if (!state.signedIn || state.billingSummary?.loaded) return;
    void loadBilling();
  }, [state.signedIn, contextKey]);

  const pushFeedback = (setter, capturedKey, tone, text) => {
    setter({ key: capturedKey, seq: ++feedbackSeqRef.current, tone, text });
  };

  const handleRedeem = async () => {
    const trimmed = redeemCode.trim().toUpperCase();
    if (!trimmed || redeeming || state.busy) return;
    const reqId = ++redeemReqRef.current;
    const capturedKey = contextKeyRef.current;
    setRedeeming(true);
    setRedeemFeedbackState(null);
    try {
      const payload = { code: trimmed, ...(display.redeemSpaceId ? { spaceId: display.redeemSpaceId } : {}) };
      const res = await invokeRedeemCode(cloudStore, payload);
      if (!isCurrentRequest(redeemReqRef, reqId, capturedKey) || res?.stale) return;
      if (res && res.ok === false) {
        pushFeedback(setRedeemFeedbackState, capturedKey, 'error', res.error || t('account.subRedeemError'));
        return;
      }
      setRedeemCode('');
      pushFeedback(setRedeemFeedbackState, capturedKey, 'ok', formatRedeemSuccessText(res, t));
    } catch (err) {
      if (isCurrentRequest(redeemReqRef, reqId, capturedKey)) {
        pushFeedback(setRedeemFeedbackState, capturedKey, 'error', err instanceof Error ? err.message : t('account.subRedeemError'));
      }
    } finally {
      if (isCurrentRequest(redeemReqRef, reqId, capturedKey)) setRedeeming(false);
    }
  };

  const handleMachineSizeChange = async (machineSize) => {
    if (!activeSpaceId || display.machineDisabledReason || updatingMachine || state.busy) return;
    if (machineSize === display.currentMachineSize) return;
    const reqId = ++machineReqRef.current;
    const capturedKey = contextKeyRef.current;
    setUpdatingMachine(true);
    setMachineFeedbackState(null);
    try {
      const res = await invokeMachineSizeUpdate(cloudStore, { spaceId: activeSpaceId, machineSize });
      if (!isCurrentRequest(machineReqRef, reqId, capturedKey) || res?.stale) return;
      if (res && res.ok === false) {
        pushFeedback(setMachineFeedbackState, capturedKey, 'error', res.error || t('account.subMachineError'));
        return;
      }
      const sizeLabel = machineSize === 'm_2c4g'
        ? t('account.subMachineM2c4g')
        : (machineSize === 's_2c2g' ? t('account.subMachineS2c2g') : t('account.subMachineS1c2g'));
      pushFeedback(setMachineFeedbackState, capturedKey, 'ok', t('account.subMachineSaved', { size: sizeLabel }));
    } catch (err) {
      if (isCurrentRequest(machineReqRef, reqId, capturedKey)) {
        pushFeedback(setMachineFeedbackState, capturedKey, 'error', err instanceof Error ? err.message : t('account.subMachineError'));
      }
    } finally {
      if (isCurrentRequest(machineReqRef, reqId, capturedKey)) setUpdatingMachine(false);
    }
  };

  const paidBilling = state.serverInfo?.capabilities?.paidBilling !== false && sub?.paidBillingEnabled !== false;

  return h(
    'div',
    { className: 'dshc-col', 'data-cloud-section': 'billing' },
    h(
      'div',
      { className: 'dshc-rowBetween' },
      h(
        'div',
        { className: 'dshc-row' },
        h('span', { className: 'dshc-fieldLabel' }, t('account.billingTitle')),
        sub ? h('span', { 'data-cloud-subscription': 'plan-tag' }, h(Tag, { tone: 'outline' }, sub.planName)) : null,
        paidBilling && walletStatus
          ? h('span', { 'data-cloud-billing': 'wallet-status' }, h(Tag, { tone: walletStatus.tone }, walletStatus.label))
          : null,
      ),
      h(
        Button,
        {
          type: 'button',
          variant: 'ghost',
          size: 'sm',
          'data-cloud-action': 'refresh-billing',
          loading,
          disabled: state.busy || loading,
          onClick: () => void loadBilling(),
        },
        t('account.billingRefresh'),
      ),
    ),
    !summary
      ? h('div', { className: 'dshc-caption', 'data-cloud-billing': 'unavailable', role: 'status' },
        t(loading ? 'account.billingLoading' : (state.billingStatus === 'disabled' ? 'account.billingUnavailable' : 'account.billingUnknown')))
      : h(
        'div',
        { className: 'dshc-col' },
        paidBilling
          ? h('div', { className: 'dshc-caption', 'data-cloud-billing': 'owner' }, t('account.billingOwner', {
            space: display.activeSpaceName,
            owner: summary.ownerUserId === state.user?.id ? t('account.billingSelf') : (summary.ownerUserId || t('account.billingUnknownOwner')),
            currency,
          }))
          : null,
        sub
          ? h(SubscriptionSummaryBox, {
            sub,
            paidBilling,
            display,
            busy: state.busy,
            redeemCode,
            onRedeemCodeChange: setRedeemCode,
            redeeming,
            onRedeem: () => handleRedeem(),
            redeemFeedback,
            onClearRedeemFeedback: (seq) => setRedeemFeedbackState((cur) => (cur && cur.seq === seq ? null : cur)),
            updatingMachine,
            onMachineSizeChange: (size) => handleMachineSizeChange(size),
            machineFeedback,
            onClearMachineFeedback: (seq) => setMachineFeedbackState((cur) => (cur && cur.seq === seq ? null : cur)),
            t,
          })
          : null,
        paidBilling
          ? h(
            'div',
            { className: 'dshc-statGrid' },
            h(
              'div',
              { className: 'dshc-statBox', 'data-cloud-billing': 'balance' },
              h('span', { className: 'dshc-caption' }, t('account.billingBalance')),
              h('strong', { className: 'dshc-mono' }, formatBillingMoney(summary.balanceCents, currency)),
            ),
            h(
              'div',
              { className: 'dshc-statBox', 'data-cloud-billing': 'usage' },
              h('span', { className: 'dshc-caption' }, t('account.billingUsage')),
              h('strong', { className: 'dshc-mono' }, quotaText),
            ),
          )
          : null,
        paidBilling ? h('div', { className: 'dshc-caption' }, t('account.billingLedgerTitle')) : null,
        paidBilling ? h(BillingLedgerList, { ledger: summary.ledger, currency, t }) : null,
      ),
  );
}
