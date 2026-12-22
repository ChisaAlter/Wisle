/**
 * @typedef {import('./cloud-billing.js').CloudBillingSummary} CloudBillingSummary
 * @typedef {import('./cloud-billing.js').CloudSubscriptionSummary} CloudSubscriptionSummary
 * @typedef {import('./cloud-store.js').CloudSpaceSummary} CloudSpaceSummary
 * @typedef {{
 *   sectionNode: (title: string | null, desc: string | null, ...children: Node[]) => HTMLElement,
 *   groupNode: (...rows: Node[]) => HTMLElement,
 *   hairRow: (label: string, hint: string, control: Node) => HTMLElement,
 *   valueNode: (text: string) => HTMLElement,
 *   descNode: (text: string, cls?: string) => HTMLElement,
 *   ghostButton: (label: string, onClick: () => void) => HTMLButtonElement,
 *   primaryButton: (label: string, onClick: () => void) => HTMLButtonElement,
 * }} CloudSettingsUi
 */

const MACHINE_SPEC_OPTIONS = [
  ['s_1c2g', '1C/2G（1x）'],
  ['s_2c2g', '2C/2G（1x）'],
  ['m_2c4g', '2C/4G（2x）'],
];

/**
 * @param {CloudBillingSummary | null | undefined} billing
 * @returns {CloudSubscriptionSummary | null}
 */
export function extractSubscription(billing) {
  return billing?.subscription ?? billing?.account?.subscription ?? null;
}

/**
 * @param {CloudSubscriptionSummary} sub
 * @returns {string}
 */
export function formatPlanTierLabel(sub) {
  const id = String(sub.planId || '').trim().toLowerCase();
  if (id === 'free') return sub.allowCloudSandbox ? '免费公测版' : '免费版';
  if (id === 'pro') return 'Pro';
  if (id === 'max') return 'Max';
  return sub.planName || sub.planId || '免费版';
}

/**
 * @param {string} status
 * @returns {string}
 */
function formatSubscriptionStatusLabel(status) {
  const labels = /** @type {Record<string, string>} */ ({
    active: '正常',
    expired: '已过期',
    canceled: '已取消',
    cancelled: '已取消',
    past_due: '待续费',
  });
  return labels[status] || status || '正常';
}

/**
 * @param {number} minutes
 * @param {number} divisor
 * @returns {string}
 */
export function formatComputeHours(minutes, divisor) {
  const safeMinutes = Number.isFinite(Number(minutes)) ? Math.max(0, Number(minutes)) : 0;
  const hours = safeMinutes / divisor;
  return Number.isInteger(hours) ? String(hours) : String(Number(hours.toFixed(1)));
}

/**
 * @param {number | null | undefined} timestampMs
 * @returns {string}
 */
function formatSubscriptionPeriodEnd(timestampMs) {
  if (timestampMs === null || timestampMs === undefined || !Number.isFinite(Number(timestampMs))) return '';
  try {
    return new Date(Number(timestampMs)).toLocaleDateString('zh-CN');
  } catch {
    return '';
  }
}

/**
 * @param {CloudBillingSummary} billing
 * @param {CloudSubscriptionSummary | null} sub
 * @returns {string}
 */
export function billingStatusSuffix(billing, sub) {
  if (billing.status === 'quota_exceeded') return ' · 配额已超限';
  if (billing.status === 'frozen') return ' · 已冻结';
  if (sub?.status === 'expired') return ' · 订阅已过期';
  return '';
}

/**
 * @param {CloudSubscriptionSummary} sub
 * @returns {string}
 */
function formatRemainingMinutesText(sub) {
  if (!sub.allowCloudSandbox && sub.enforcementEnabled) {
    return '0 分钟（仅本地与自建）';
  }
  const allowed = Array.isArray(sub.allowedMachineSizes) ? sub.allowedMachineSizes : [];
  const allow2c2gOnly = allowed.length === 1 && allowed[0] === 's_2c2g';
  const h1 = formatComputeHours(sub.remainingComputeMinutes, 60);
  const h2 = formatComputeHours(sub.remainingComputeMinutes, 120);
  const specSummary = allow2c2gOnly
    ? `2C/2G ${h1} 小时`
    : `1C/2G ${h1} 小时 · 2C/4G ${h2} 小时`;
  if (sub.includedComputeMinutes > 0 || sub.remainingComputeMinutes > 0) {
    const total = sub.includedComputeMinutes > 0
      ? `${sub.remainingComputeMinutes} / ${sub.includedComputeMinutes}`
      : String(sub.remainingComputeMinutes);
    return `${total} 分钟（${specSummary}）`;
  }
  return sub.enforcementEnabled ? `0 分钟（${specSummary}）` : '自建不限时长';
}

/**
 * @param {CloudSubscriptionSummary} sub
 * @param {CloudSettingsUi} ui
 * @param {{ paidBilling?: boolean }} [options]
 * @returns {HTMLElement[]}
 */
export function buildSubscriptionCardRows(sub, ui, options = {}) {
  const { hairRow, valueNode } = ui;
  const paidBilling = options.paidBilling !== false && sub.paidBillingEnabled !== false;
  if (!sub.enforcementEnabled && !sub.includedComputeMinutes && !sub.maxConcurrentSandboxes) {
    return [hairRow('方案限制', '由当前服务器管理', valueNode('未启用'))];
  }
  const rows = [
    hairRow('当前方案', '', valueNode(`${formatPlanTierLabel(sub)}（${formatSubscriptionStatusLabel(sub.status)}）`)),
    hairRow('剩余算力', '', valueNode(formatRemainingMinutesText(sub))),
  ];
  const expiryText = formatSubscriptionPeriodEnd(sub.currentPeriodEndMs);
  if (expiryText) {
    rows.push(hairRow(paidBilling ? '到期时间' : '下次重置', '', valueNode(expiryText)));
  }
  rows.push(hairRow('并发沙箱', '', valueNode(`${sub.activeSandboxes} / ${sub.maxConcurrentSandboxes}`)));
  return rows;
}

/**
 * @param {{
 *   ui: CloudSettingsUi,
 *   activeSpace: CloudSpaceSummary | null,
 *   currentUserId: string,
 *   busy: boolean,
 *   redeemCode: string,
 *   redeemBusy: boolean,
 *   redeemMessage: string,
 *   redeemError: string,
 *   onRedeemCodeInput?: (code: string) => void,
 *   onRedeemSubmit?: () => void,
 * }} params
 * @returns {HTMLElement}
 */
function renderRedeemCodeBlock({
  ui,
  activeSpace,
  currentUserId,
  busy,
  redeemCode,
  redeemBusy,
  redeemMessage,
  redeemError,
  onRedeemCodeInput,
  onRedeemSubmit,
}) {
  const { descNode, primaryButton } = ui;
  const block = document.createElement('div');
  block.className = 'cloud-billing-wrap';

  const uid = String(currentUserId || '').trim();
  const ownerId = String(activeSpace?.ownerUserId || '').trim();
  const isSharedNonOwner = Boolean(
    activeSpace?.id && (
      uid
        ? ownerId !== uid
        : (ownerId && String(activeSpace?.role || '').trim().toLowerCase() !== 'owner')
    ),
  );
  if (isSharedNonOwner) {
    block.append(descNode('共享空间：兑换码将激活到个人账号，不影响此空间配额。', 'cloud-info'));
  }

  const row = document.createElement('div');
  row.className = 'cloud-redeem-row';
  const input = document.createElement('input');
  input.type = 'text';
  input.className = 'cloud-input';
  input.placeholder = '输入订阅兑换码激活 Pro / Max';
  input.value = redeemCode;
  input.disabled = busy || redeemBusy;
  input.setAttribute('aria-label', '订阅兑换码');

  const submitBtn = primaryButton(redeemBusy ? '兑换中…' : '兑换激活', () => onRedeemSubmit?.());
  submitBtn.disabled = busy || redeemBusy || !String(redeemCode || '').trim();
  input.addEventListener('input', () => {
    const nextVal = input.value;
    submitBtn.disabled = busy || redeemBusy || !nextVal.trim();
    onRedeemCodeInput?.(nextVal);
  });

  row.append(input, submitBtn);
  block.append(row);
  if (redeemMessage) block.append(descNode(redeemMessage, 'cloud-info'));
  if (redeemError) block.append(descNode(redeemError, 'cloud-error'));
  return block;
}

/**
 * @param {boolean} isBlockedFree
 * @param {CloudSpaceSummary | null} activeSpace
 * @param {boolean} isAdminOrOwner
 * @param {CloudSubscriptionSummary} sub
 * @returns {string}
 */
function resolveMachineSpecHint(isBlockedFree, activeSpace, isAdminOrOwner, sub) {
  if (isBlockedFree) return '当前方案仅支持本地与自建，激活兑换码后可调整。';
  if (!activeSpace?.id) return '请先选择云端空间';
  if (!isAdminOrOwner) return '无权修改此空间算力规格';
  if (!sub.enforcementEnabled) return '未启用方案限制';
  const allowed = Array.isArray(sub.allowedMachineSizes) ? sub.allowedMachineSizes : [];
  if (allowed.length === 1 && allowed[0] === 's_2c2g') {
    return '当前公测方案免费提供 2C/2G（1x）云端算力，按每分钟 1 分钟扣减额度';
  }
  return '2C/4G 按 2 倍消耗算力时长';
}

/**
 * @param {{
 *   sub: CloudSubscriptionSummary,
 *   currentSize: string,
 *   disabled: boolean,
 *   onMachineSizeChange?: (machineSize: string) => void,
 * }} params
 * @returns {HTMLSelectElement}
 */
function buildMachineSpecSelect({ sub, currentSize, disabled, onMachineSizeChange }) {
  const select = document.createElement('select');
  select.className = 'cloud-select';
  select.disabled = disabled;
  select.setAttribute('aria-label', '当前空间云端沙箱算力规格');
  const allowed = Array.isArray(sub.allowedMachineSizes) ? sub.allowedMachineSizes : [];
  const enforceAllowed = Boolean(sub.enforcementEnabled && allowed.length > 0);
  for (const [value, label] of MACHINE_SPEC_OPTIONS) {
    const opt = document.createElement('option');
    opt.value = value;
    opt.textContent = label;
    if (enforceAllowed && !allowed.includes(value)) opt.disabled = true;
    if (currentSize === value) opt.selected = true;
    select.append(opt);
  }
  select.value = currentSize;
  select.addEventListener('change', () => onMachineSizeChange?.(select.value));
  return select;
}

/**
 * @param {CloudSubscriptionSummary} sub
 * @param {CloudSpaceSummary | null} activeSpace
 * @returns {{ canConfigure: boolean, isBlockedFree: boolean, currentSize: string, lockedSingleAllowed: boolean }}
 */
function resolveSandboxSpecState(sub, activeSpace) {
  const role = String(activeSpace?.role || '').trim().toLowerCase();
  const canConfigure = typeof activeSpace?.sandboxConfigAllowed === 'boolean'
    ? activeSpace.sandboxConfigAllowed
    : (role === 'owner' || role === 'admin');
  const isBlockedFree = Boolean(sub.enforcementEnabled && !sub.allowCloudSandbox);
  const allowed = Array.isArray(sub.allowedMachineSizes) ? sub.allowedMachineSizes : [];
  const rawSize = String(activeSpace?.sandboxMachineSize || '').trim();
  const defaultSize = typeof sub.defaultMachineSize === 'string' ? sub.defaultMachineSize : '';
  const fallbackSize = defaultSize && allowed.includes(defaultSize)
    ? defaultSize
    : (allowed.length === 1 ? allowed[0] : 's_1c2g');
  const recognizedSize = MACHINE_SPEC_OPTIONS.some(([k]) => k === rawSize) ? rawSize : fallbackSize;
  const currentSize = sub.enforcementEnabled && allowed.length > 0 && !allowed.includes(recognizedSize)
    ? fallbackSize
    : recognizedSize;
  const lockedSingleAllowed = Boolean(sub.enforcementEnabled && allowed.length === 1 && currentSize === allowed[0]);
  return { canConfigure, isBlockedFree, currentSize, lockedSingleAllowed };
}

/**
 * @param {{
 *   ui: CloudSettingsUi,
 *   sub: CloudSubscriptionSummary,
 *   activeSpace: CloudSpaceSummary | null,
 *   busy: boolean,
 *   machineSizeBusy: boolean,
 *   machineSizeMessage: string,
 *   machineSizeError: string,
 *   onMachineSizeChange?: (machineSize: string) => void,
 * }} params
 * @returns {HTMLElement}
 */
export function renderSandboxSpecBlock({
  ui,
  sub,
  activeSpace,
  busy,
  machineSizeBusy,
  machineSizeMessage,
  machineSizeError,
  onMachineSizeChange,
}) {
  const { groupNode, hairRow, descNode } = ui;
  const block = document.createElement('div');
  block.className = 'cloud-billing-wrap';

  const { canConfigure, isBlockedFree, currentSize, lockedSingleAllowed } = resolveSandboxSpecState(sub, activeSpace);
  const disabled = busy || machineSizeBusy || !activeSpace?.id || isBlockedFree || !canConfigure || lockedSingleAllowed;

  const select = buildMachineSpecSelect({ sub, currentSize, disabled, onMachineSizeChange });
  const hint = resolveMachineSpecHint(isBlockedFree, activeSpace, canConfigure, sub);
  block.append(groupNode(hairRow('当前空间算力规格', hint, select)));
  if (machineSizeMessage) block.append(descNode(machineSizeMessage, 'cloud-info'));
  if (machineSizeError) block.append(descNode(machineSizeError, 'cloud-error'));
  return block;
}

/**
 * Append subscription notice, code redemption form, and active space machine spec selector.
 * @param {{
 *   wrap: HTMLElement,
 *   ui: CloudSettingsUi,
 *   sub: CloudSubscriptionSummary,
 *   activeSpace: CloudSpaceSummary | null,
 *   currentUserId?: string,
 *   busy: boolean,
 *   paidBilling?: boolean,
 *   redeemCode?: string,
 *   redeemBusy?: boolean,
 *   redeemMessage?: string,
 *   redeemError?: string,
 *   onRedeemCodeInput?: (code: string) => void,
 *   onRedeemSubmit?: () => void,
 *   machineSizeBusy?: boolean,
 *   machineSizeMessage?: string,
 *   machineSizeError?: string,
 *   onMachineSizeChange?: (machineSize: string) => void,
 * }} params
 */
export function appendSubscriptionControls({
  wrap,
  ui,
  sub,
  activeSpace,
  currentUserId = '',
  paidBilling: paidBillingProp = true,
  busy,
  redeemCode = '',
  redeemBusy = false,
  redeemMessage = '',
  redeemError = '',
  onRedeemCodeInput,
  onRedeemSubmit,
  machineSizeBusy = false,
  machineSizeMessage = '',
  machineSizeError = '',
  onMachineSizeChange,
}) {
  const paidBilling = paidBillingProp !== false && sub.paidBillingEnabled !== false;
  if (!sub.allowCloudSandbox && sub.enforcementEnabled) {
    wrap.append(ui.descNode('当前方案仅支持本地电脑与自建服务器，升级或激活 Pro / Max 兑换码开启云端沙箱。', 'cloud-info'));
  } else if (!paidBilling && sub.allowCloudSandbox) {
    wrap.append(ui.descNode(
      '测试阶段暂不开启收费与兑换码：免费提供等效 $5/月 规格（2C/2G 云端沙箱，每 30 天 600 分钟额度），用完将在下个周期自动恢复。',
      'cloud-info',
    ));
  }
  if (paidBilling) {
    wrap.append(
      renderRedeemCodeBlock({
        ui,
        activeSpace,
        currentUserId,
        busy,
        redeemCode,
        redeemBusy,
        redeemMessage,
        redeemError,
        onRedeemCodeInput,
        onRedeemSubmit,
      }),
    );
  }
  wrap.append(
    renderSandboxSpecBlock({
      ui,
      sub,
      activeSpace,
      busy,
      machineSizeBusy,
      machineSizeMessage,
      machineSizeError,
      onMachineSizeChange,
    }),
  );
}

/**
 * Render non-error free/paused-cloud status notice when server billing is disabled.
 * @param {HTMLElement} options
 * @param {CloudSettingsUi} ui
 * @param {boolean} cloudSandboxPaused
 */
export function renderBillingDisabledSection(options, ui, cloudSandboxPaused) {
  const wrap = document.createElement('div');
  wrap.className = 'cloud-billing-wrap';
  wrap.append(ui.descNode(
    cloudSandboxPaused
      ? '当前服务器已取消收费，全部本地与账号远程互联功能免费开放；官方云端沙箱暂已关闭，如需云端沙箱请部署并连接自建服务器。'
      : '当前服务器已取消收费，全部本地与互联功能免费开放。',
    'cloud-info',
  ));
  options.append(ui.sectionNode('服务模式', '已取消收费 · 免费开放', wrap));
}
