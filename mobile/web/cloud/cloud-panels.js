import { errorNode, statusNode } from '../app/nodes.js';
import { infoTipNode } from '../ui/info-tip.js';
import { normalizeSafeExternalHttpUrl } from './cloud-api.js';
import {
  appendSubscriptionControls,
  billingStatusSuffix,
  buildSubscriptionCardRows,
  extractSubscription,
  formatComputeHours,
  formatPlanTierLabel,
  renderBillingDisabledSection,
} from './cloud-subscription-panel.js';

let cloudFieldSeq = 0;

/** @param {string} prefix */
function nextCloudFieldId(prefix) {
  cloudFieldSeq += 1;
  return `${prefix}-${cloudFieldSeq}`;
}

/**
 * @typedef {{
 *   sectionNode: (title: string | null, desc: string | Node | null, ...children: Node[]) => HTMLElement,
 *   groupNode: (...rows: Node[]) => HTMLElement,
 *   hairRow: (label: string, hint: string, control: Node) => HTMLElement,
 *   valueNode: (text: string) => HTMLElement,
 *   descNode: (text: string, cls?: string) => HTMLElement,
 *   ghostButton: (label: string, onClick: () => void) => HTMLButtonElement,
 *   primaryButton: (label: string, onClick: () => void) => HTMLButtonElement,
 * }} CloudSettingsUi
 * @typedef {import('./cloud-api.js').CloudAuthProvider} CloudAuthProvider
 * @typedef {import('./cloud-api.js').CloudBillingSummary} CloudBillingSummary
 * @typedef {import('./cloud-api.js').CloudSubscriptionSummary} CloudSubscriptionSummary
 */

/**
 * Format integer cents into a readable currency string.
 * @param {number | null | undefined} cents
 * @param {string} [currency]
 * @returns {string}
 */
export function formatBillingCents(cents, currency = 'USD') {
  if (cents == null || !Number.isFinite(cents)) return '暂不可用';
  const amount = (cents / 100).toFixed(2);
  const code = String(currency || 'USD').trim().toUpperCase();
  if (code === 'CNY' || code === 'RMB') return `¥${amount}`;
  if (code === 'USD') return `$${amount}`;
  return `${amount} ${code}`;
}

/**
 * Build concise one-line billing status text for the connect dock.
 * @param {CloudBillingSummary | null | undefined} billing
 * @returns {string}
 */
export function formatBillingSummaryLine(billing) {
  if (!billing) return '';
  const balance = formatBillingCents(billing.balanceCents, billing.currency);
  const used = formatBillingCents(billing.usedThisPeriodCents, billing.currency);
  const quota = billing.quotaLimitCents !== null
    ? formatBillingCents(billing.quotaLimitCents, billing.currency)
    : '不限额';
  const sub = extractSubscription(billing);
  const suffix = billingStatusSuffix(billing, sub);
  if (!sub) {
    return `余额 ${balance} · 本期已用 ${used} / 配额 ${quota}${suffix}`;
  }
  if (!sub.enforcementEnabled && !sub.includedComputeMinutes && !sub.maxConcurrentSandboxes) {
    return `未启用方案限制 · 余额 ${balance} · 本期已用 ${used}${suffix}`;
  }
  const plan = formatPlanTierLabel(sub);
  if (!sub.allowCloudSandbox && sub.enforcementEnabled) {
    return `${plan} · 云端沙箱 0 分钟（本地/自建免费） · 余额 ${balance}${suffix}`;
  }
  const paidBilling = sub.paidBillingEnabled !== false;
  if (sub.includedComputeMinutes > 0 || sub.remainingComputeMinutes > 0) {
    const h1 = formatComputeHours(sub.remainingComputeMinutes, 60);
    const h2 = formatComputeHours(sub.remainingComputeMinutes, 120);
    const allowed = Array.isArray(sub.allowedMachineSizes) ? sub.allowedMachineSizes : [];
    const specHours = allowed.length === 1 && allowed[0] === 's_2c2g'
      ? `2C/2G ${h1} 小时`
      : `1C/2G ${h1} 小时 · 2C/4G ${h2} 小时`;
    if (!paidBilling) {
      return `${plan} · 剩余 ${sub.remainingComputeMinutes} 分钟（${specHours}） · 并发 ${sub.activeSandboxes}/${sub.maxConcurrentSandboxes}${suffix}`;
    }
    return `${plan} · 剩余 ${sub.remainingComputeMinutes} 分钟（${specHours}） · 并发 ${sub.activeSandboxes}/${sub.maxConcurrentSandboxes} · 余额 ${balance}${suffix}`;
  }
  if (!paidBilling) {
    return `${plan} · 并发 ${sub.activeSandboxes}/${sub.maxConcurrentSandboxes}${suffix}`;
  }
  return `${plan} · 并发 ${sub.activeSandboxes}/${sub.maxConcurrentSandboxes} · 余额 ${balance} · 本期已用 ${used}${suffix}`;
}

/**
 * Open an external authorization URL after validating strict `http:` / `https:` origin.
 * @param {string} rawUrl
 * @returns {{ ok: boolean, url: string, opened: boolean }}
 */
export function openSafeExternalBrowserUrl(rawUrl) {
  const safeUrl = normalizeSafeExternalHttpUrl(rawUrl);
  const opener = typeof globalThis.open === 'function' ? globalThis.open : null;
  const opened = opener ? Boolean(opener(safeUrl, '_blank', 'noopener,noreferrer')) : false;
  return { ok: true, url: safeUrl, opened };
}

/**
 * @param {string} status
 * @returns {string}
 */
function formatBillingStatusLabel(status) {
  if (status === 'active') return '正常';
  if (status === 'quota_exceeded') return '超出配额';
  if (status === 'frozen') return '已冻结';
  if (status === 'suspended') return '已暂停';
  if (status === 'exhausted') return '已用尽';
  return status || '暂不可用';
}

/**
 * Render third-party OAuth/OIDC provider buttons for the signed-out cloud login form.
 * @param {{
 *   providers: CloudAuthProvider[],
 *   loading?: boolean,
 *   error?: string,
 *   pendingUrl?: string,
 *   busy?: boolean,
 *   unsupported?: boolean,
 *   onRetry?: () => void,
 *   onStartProvider: (provider: CloudAuthProvider) => void,
 * }} params
 * @returns {HTMLElement}
 */
export function renderExternalAuthProvidersBlock({
  providers,
  loading = false,
  error = '',
  pendingUrl = '',
  busy = false,
  unsupported = false,
  onRetry,
  onStartProvider,
}) {
  const wrap = document.createElement('div');
  wrap.className = 'cloud-oauth-block';

  if (loading && providers.length === 0) {
    wrap.append(statusNode('正在加载第三方登录方式…', 'cloud-info'));
  }

  if (unsupported) wrap.append(statusNode('此服务器未提供第三方登录。', 'cloud-info'));

  if (providers.length > 0) {
    const label = document.createElement('p');
    label.className = 'cloud-info';
    label.textContent = '第三方登录';
    const list = document.createElement('div');
    list.className = 'cloud-oauth-list';
    for (const provider of providers) {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'ghost-btn cloud-oauth-btn';
      btn.disabled = busy;
      btn.textContent = `使用 ${provider.name} 登录`;
      btn.addEventListener('click', () => onStartProvider(provider));
      list.append(btn);
    }
    wrap.append(label, list);
  }

  if (pendingUrl) {
    try {
      const safeHref = normalizeSafeExternalHttpUrl(pendingUrl);
      const linkRow = document.createElement('p');
      linkRow.className = 'cloud-info';
      const anchor = document.createElement('a');
      anchor.className = 'cloud-oauth-link';
      anchor.href = safeHref;
      anchor.target = '_blank';
      anchor.rel = 'noopener noreferrer';
      anchor.textContent = '打开授权页';
      linkRow.append(anchor, document.createTextNode('（完成后粘贴登录凭据）'));
      wrap.append(linkRow);
    } catch {
      /* Ignore unsafe pending URLs */
    }
  }

  if (error) {
    wrap.append(errorNode(error, 'cloud-error'));
    if (onRetry) {
      const retry = document.createElement('button');
      retry.type = 'button';
      retry.className = 'ghost-btn cloud-oauth-btn';
      retry.disabled = busy || loading;
      retry.textContent = '重新加载';
      retry.addEventListener('click', onRetry);
      wrap.append(retry);
    }
  }

  return wrap;
}

/**
 * @param {CloudBillingSummary} billing
 * @param {CloudSubscriptionSummary | null} sub
 * @param {CloudSettingsUi} ui
 * @param {boolean} [paidBilling]
 * @returns {HTMLElement}
 */
function buildBillingSummaryCard(billing, sub, ui, paidBilling = true) {
  const { groupNode, hairRow, valueNode } = ui;
  const subRows = sub ? buildSubscriptionCardRows(sub, ui, { paidBilling }) : [];
  if (!paidBilling) {
    if (subRows.length > 0) return groupNode(...subRows);
    return groupNode(hairRow('账号状态', '', valueNode(formatBillingStatusLabel(billing.status))));
  }
  const quotaText = billing.quotaLimitCents !== null
    ? formatBillingCents(billing.quotaLimitCents, billing.currency)
    : '不限额';
  return groupNode(
    ...subRows,
    hairRow('账号状态', '', valueNode(formatBillingStatusLabel(billing.status))),
    hairRow('可用余额', '', valueNode(formatBillingCents(billing.balanceCents, billing.currency))),
    hairRow('本期已用', '', valueNode(formatBillingCents(billing.usedThisPeriodCents, billing.currency))),
    hairRow('周期配额上限', '', valueNode(quotaText)),
  );
}

/**
 * @param {HTMLElement} wrap
 * @param {CloudBillingSummary} billing
 * @param {CloudSettingsUi} ui
 */
function appendBillingLedgerRows(wrap, billing, ui) {
  if (!Array.isArray(billing.items) || billing.items.length === 0) return;
  const { hairRow, valueNode, descNode } = ui;
  const ledgerTitle = descNode('近期账单明细', 'row-desc');
  const ledgerList = document.createElement('div');
  ledgerList.className = 'group';
  for (const item of billing.items.slice(0, 3)) {
    const sign = item.amountCents != null && item.amountCents > 0 ? '+' : '';
    const text = `${sign}${formatBillingCents(item.amountCents, item.currency)}`;
    ledgerList.append(hairRow(item.description || item.kind || '变动', '', valueNode(text)));
  }
  wrap.append(ledgerTitle, ledgerList);
}

/**
 * @param {HTMLElement} options
 * @param {CloudSettingsUi} ui
 * @param {boolean} loading
 * @param {string} error
 * @param {HTMLButtonElement} refreshBtn
 */
function renderEmptyBillingSection(options, ui, loading, error, refreshBtn) {
  const { sectionNode, descNode } = ui;
  const fallbackWrap = document.createElement('div');
  fallbackWrap.className = 'cloud-billing-wrap';
  fallbackWrap.append(
    descNode(loading ? '正在查询云端账号余额与周期配额…' : (error || '暂未加载到余额与配额信息，请稍后重试。'), error ? 'cloud-error' : 'row-desc'),
    refreshBtn,
  );
  options.append(sectionNode('账号余额与周期配额', null, fallbackWrap));
}

/** @param {string} owner @param {string} [currentUser] */
function billingOwnerLabel(owner, currentUser) {
  if (!owner) return '服务器未提供归属信息';
  return owner === currentUser ? '我的账号' : '空间所有者账号';
}

/** @typedef {{ options: HTMLElement, ui: CloudSettingsUi, billing: CloudBillingSummary | null, billingDisabled?: boolean, cloudSandboxPaused?: boolean, paidBilling?: boolean, loading?: boolean, error?: string, busy?: boolean, onRefresh: () => void, activeSpace?: CloudSpaceSummary | null, currentUserId?: string, redeemCode?: string, redeemBusy?: boolean, redeemMessage?: string, redeemError?: string, onRedeemCodeInput?: (code: string) => void, onRedeemSubmit?: () => void, machineSizeBusy?: boolean, machineSizeMessage?: string, machineSizeError?: string, onMachineSizeChange?: (machineSize: string) => void }} CloudBillingSectionParams */

/** @param {boolean} paidBilling @param {boolean} loading @returns {string} */
function billingRefreshButtonLabel(paidBilling, loading) {
  if (loading) return paidBilling ? '正在刷新余额…' : '正在刷新额度…';
  return paidBilling ? '刷新余额' : '刷新沙箱额度';
}

/** @param {boolean} paidBilling @param {string | undefined} ownerUserId @param {string | undefined} currentUserId @returns {[string, string | Node | null]} */
function billingSectionTitleDesc(paidBilling, ownerUserId, currentUserId) {
  if (!paidBilling) return ['云端沙箱公测额度', infoTipNode('云端沙箱公测额度', '测试阶段暂不开启收费与兑换码，免费提供 2C/2G 云端沙箱额度（每 30 天重置 600 分钟，源码标明等效 $5/月 规格），用完后将在下个周期自动恢复。')];
  return ['账号余额与周期配额', `账单归属：${billingOwnerLabel(ownerUserId || '', currentUserId)}`];
}

/** @param {CloudBillingSectionParams} params @param {CloudBillingSummary} billing @param {CloudSubscriptionSummary | null} sub @param {boolean} paidBilling @param {HTMLButtonElement} refreshBtn @returns {HTMLElement} */
function buildBillingSectionWrap(params, billing, sub, paidBilling, refreshBtn) {
  const { ui, error = '', busy = false, currentUserId = '' } = params;
  const wrap = document.createElement('div');
  wrap.className = 'cloud-billing-wrap';
  wrap.append(buildBillingSummaryCard(billing, sub, ui, paidBilling));
  if (paidBilling) appendBillingLedgerRows(wrap, billing, ui);
  wrap.append(refreshBtn);
  if (error) wrap.append(ui.descNode(error, 'cloud-error'));
  if (sub) {
    appendSubscriptionControls({ ...params, paidBilling, wrap, ui, sub, activeSpace: params.activeSpace ?? null, currentUserId, busy });
  }
  return wrap;
}

/**
 * Render account balance, subscription quota, redemption input, space machine spec selector,
 * and recent ledger rows inside Settings -> 连接详情.
 * @param {CloudBillingSectionParams} params
 */
export function renderBillingSummarySection(params) {
  const { options, ui, billing, billingDisabled = false, cloudSandboxPaused = false, paidBilling: paidBillingProp = true, loading = false, error = '', busy = false, onRefresh } = params;
  if (billingDisabled) {
    renderBillingDisabledSection(options, ui, cloudSandboxPaused);
    return;
  }
  const sub = billing ? extractSubscription(billing) : null;
  const paidBilling = paidBillingProp !== false && sub?.paidBillingEnabled !== false;
  const refreshBtn = ui.ghostButton(billingRefreshButtonLabel(paidBilling, loading), onRefresh);
  refreshBtn.disabled = busy || loading;
  if (!billing) {
    renderEmptyBillingSection(options, ui, loading, error, refreshBtn);
    return;
  }
  const wrap = buildBillingSectionWrap(params, billing, sub, paidBilling, refreshBtn);
  const [title, desc] = billingSectionTitleDesc(paidBilling, billing.account?.ownerUserId, params.currentUserId);
  options.append(ui.sectionNode(title, desc, wrap));
}

/**
 * Render session backup export and import controls inside Settings -> 高级网络与迁移.
 * @param {{
 *   options: HTMLElement,
 *   ui: CloudSettingsUi,
 *   sessionId: string,
 *   spaceId: string,
 *   busy?: boolean,
 *   exportedBundle?: Record<string, any> | null,
 *   importText: string,
 *   message?: string,
 *   error?: string,
 *   onExport: () => void,
 *   onDownloadBundle: () => void,
 *   onImportTextChange: (next: string) => void,
 *   onImportSubmit: () => void,
 * }} params
 */
export function renderBundleMigrationSection({
  options,
  ui,
  sessionId,
  spaceId,
  busy = false,
  exportedBundle = null,
  importText,
  message = '',
  error = '',
  onExport,
  onDownloadBundle,
  onImportTextChange,
  onImportSubmit,
}) {
  const { sectionNode, descNode, ghostButton, primaryButton } = ui;
  const wrap = document.createElement('div');
  wrap.className = 'cloud-bundle-wrap';

  const exportRow = document.createElement('div');
  exportRow.className = 'cloud-actions';
  const exportBtn = primaryButton(busy ? '正在导出…' : '导出备份', onExport);
  exportBtn.disabled = busy || !sessionId || !spaceId;
  exportRow.append(exportBtn);

  if (exportedBundle) {
    const downloadBtn = ghostButton('下载备份文件', onDownloadBundle);
    downloadBtn.disabled = busy;
    exportRow.append(downloadBtn);
  }
  wrap.append(exportRow);

  if (!sessionId) {
    wrap.append(descNode('打开云端会话后可导出备份', 'row-desc'));
  } else if (exportedBundle) {
    const digest = String(exportedBundle.bundleSha256 || '').slice(0, 16);
    const idLabel = exportedBundle.bundleId || exportedBundle.sessionId || sessionId;
    wrap.append(descNode(`已生成会话备份：${idLabel}${digest ? ` · 校验码 ${digest}…` : ''}`, 'cloud-info'));
  }

  const fileInput = document.createElement('input');
  fileInput.type = 'file';
  fileInput.accept = '.json,application/json';
  fileInput.className = 'cloud-bundle-file';
  fileInput.disabled = busy;
  fileInput.setAttribute('aria-label', '选择会话备份文件');
  fileInput.addEventListener('change', () => {
    const file = fileInput.files?.[0];
    if (!file) return;
    void file.text().then((content) => onImportTextChange(content)).catch(() => {
      /* File read failure leaves textarea untouched. */
    });
  });

  const textarea = document.createElement('textarea');
  textarea.className = 'cloud-bundle-textarea';
  textarea.rows = 3;
  textarea.disabled = busy;
  textarea.placeholder = '粘贴已导出的会话备份内容，或从上方选择备份文件';
  textarea.value = importText;
  textarea.setAttribute('aria-label', '会话备份内容');
  textarea.addEventListener('input', () => onImportTextChange(textarea.value));

  const importBtn = ghostButton(busy ? '正在导入…' : '导入备份', onImportSubmit);
  importBtn.disabled = busy || !spaceId || !importText.trim();

  wrap.append(fileInput, textarea, importBtn);
  if (message) wrap.append(descNode(message, 'cloud-info'));
  if (error) wrap.append(descNode(error, 'cloud-error'));

  options.append(sectionNode(
    '会话备份与迁移',
    null,
    wrap,
  ));
}

/**
 * @typedef {import('./cloud-store.js').CloudSessionState} CloudSessionState
 * @typedef {import('./cloud-store.js').CloudSpaceSummary} CloudSpaceSummary
 */

/**
 * Compute readable metadata labels for Settings -> 连接详情.
 * @param {Record<string, any>} cloud
 * @param {CloudSessionState | null} session
 */
export function buildCloudSummaryLabels(cloud, session) {
  const userLabel = cloud.user?.displayName || cloud.user?.username || session?.user?.displayName || '已登录';
  const serverLabel = cloud.serverDisplayName || cloud.serverOrigin || session?.serverOrigin || '';
  const spaceLabel = cloud.spaceName || cloud.spaceId || '默认空间';
  const runtime = /** @type {Record<string, string>} */ ({
    running: '运行中', stopped: '已停止', starting: '启动中', sleeping: '休眠中', error: '异常',
  });
  const statusLabel = `${spaceRole(cloud.role)} · 运行环境${runtime[cloud.runtimeState] || '状态未知'}`;
  const spaces = Array.isArray(cloud.spaces) && cloud.spaces.length ? cloud.spaces : (session?.spaces || []);
  return { userLabel, serverLabel, spaceLabel, statusLabel, spaces };
}

/** @param {string} role */
function spaceRole(role) {
  const roles = /** @type {Record<string, string>} */ ({
    owner: '所有者', admin: '管理员', member: '成员', editor: '编辑者', viewer: '只读成员', guest: '访客',
  });
  return roles[role] || role || '角色未知';
}

/**
 * Trigger a browser download for an exported Portable Session Bundle JSON.
 * @param {Record<string, any> | null} bundle
 * @param {string} fallbackSessionId
 */
export function downloadExportedBundleJson(bundle, fallbackSessionId) {
  if (!bundle || typeof Blob === 'undefined' || typeof URL?.createObjectURL !== 'function') return;
  const jsonText = JSON.stringify(bundle, null, 2);
  const blob = new Blob([jsonText], { type: 'application/json;charset=utf-8' });
  const href = URL.createObjectURL(blob);
  const anchor = document.createElement('a');
  anchor.href = href;
  anchor.download = `session-${bundle.sessionId || fallbackSessionId || 'export'}.wisle-bundle.json`;
  anchor.click();
  setTimeout(() => URL.revokeObjectURL(href), 1000);
}

/**
 * Build the Space switcher group element for Settings -> 连接详情.
 * @param {{
 *   spaces: CloudSpaceSummary[],
 *   activeSpaceId: string,
 *   switchingTo?: string,
 *   onSwitchSpace?: (spaceId: string) => Promise<void> | void,
 * }} params
 * @returns {HTMLElement | null}
 */
export function renderCloudSpaceSwitcherGroup({ spaces, activeSpaceId, switchingTo = '', onSwitchSpace }) {
  if (!spaces.length) return null;
  const spaceGroup = document.createElement('div');
  spaceGroup.className = 'group';
  for (const space of spaces) {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'sheet-item mode-row';
    const active = space.id === activeSpaceId;
    btn.disabled = !!switchingTo;
    btn.setAttribute('aria-pressed', String(active));
    const main = document.createElement('span');
    main.className = 'sheet-item-main';
    const title = document.createElement('span');
    title.textContent = space.name;
    const hint = document.createElement('span');
    hint.className = 'sheet-hint';
    const specTag = space.sandboxMachineSize === 'm_2c4g' ? '2C/4G（2x）' : '1C/2G（1x）';
    hint.textContent = `${space.kind === 'team' ? '团队空间' : '个人空间'} · ${spaceRole(space.role)} · ${specTag}`;
    main.append(title, hint);
    btn.append(main);
    if (active || space.id === switchingTo) {
      const mark = document.createElement('span');
      mark.className = 'mode-current';
      mark.textContent = space.id === switchingTo ? (active ? '同步中' : '切换中') : '当前';
      btn.append(mark);
    }
    btn.addEventListener('click', () => {
      if (!active) void onSwitchSpace?.(space.id);
    });
    spaceGroup.append(btn);
  }
  return spaceGroup;
}

/**
 * Render signed-in Wisle Cloud dock controls (user, billing summary, Space select, actions).
 * @param {{
 *   card: HTMLElement,
 *   session: CloudSessionState,
 *   spaces: CloudSpaceSummary[],
 *   selectedSpaceId: string,
 *   billing: CloudBillingSummary | null,
 *   busy: boolean,
 *   submitting: boolean,
 *   refreshing: boolean,
 *   error: string,
 *   applyButtonBusy: (button: HTMLButtonElement, isBusy: boolean, opts?: { label?: string }) => unknown,
 *   onSpaceSelect: (nextSpaceId: string) => void,
 *   onConnect: (spaceId: string) => void,
 *   onRefresh: (spaceId: string) => void,
 *   onLogout: () => void,
 * }} params
 */
export function renderSignedInCloudCardBody({
  card,
  session,
  spaces,
  selectedSpaceId,
  billing,
  busy,
  submitting,
  refreshing,
  error,
  applyButtonBusy,
  onSpaceSelect,
  onConnect,
  onRefresh,
  onLogout,
}) {
  const userLabel = session.user?.displayName || session.user?.username || 'Wisle 用户';
  const serverLabel = session.serverDisplayName || session.serverOrigin;
  const meta = document.createElement('div');
  meta.className = 'cloud-meta';
  meta.textContent = `${userLabel} · ${serverLabel}`;
  card.append(meta);

  if (billing) {
    const billingLine = document.createElement('div');
    billingLine.className = 'cloud-info';
    billingLine.textContent = formatBillingSummaryLine(billing);
    card.append(billingLine);
  }

  if (spaces.length > 0) {
    const select = document.createElement('select');
    select.className = 'cloud-select';
    select.disabled = busy;
    select.setAttribute('aria-label', '选择 Wisle 云端空间');
    for (const space of spaces) {
      const opt = document.createElement('option');
      opt.value = space.id;
      opt.textContent = space.role ? `${space.name}（${spaceRole(space.role)}）` : space.name;
      if (space.id === selectedSpaceId) opt.selected = true;
      select.append(opt);
    }
    select.addEventListener('change', () => onSpaceSelect(select.value));
    card.append(select);
  }

  if (error) {
    const errEl = document.createElement('p');
    errEl.className = 'cloud-error';
    errEl.textContent = error;
    card.append(errEl);
  }

  const actions = document.createElement('div');
  actions.className = 'cloud-actions';

  const connectBtn = document.createElement('button');
  connectBtn.type = 'button';
  connectBtn.className = 'primary-btn cloud-connect-btn';
  connectBtn.disabled = busy;
  connectBtn.textContent = '进入云端空间';
  applyButtonBusy(connectBtn, submitting, { label: '连接中…' });
  connectBtn.addEventListener('click', () => onConnect(selectedSpaceId));

  const refreshBtn = document.createElement('button');
  refreshBtn.type = 'button';
  refreshBtn.className = 'ghost-btn';
  refreshBtn.disabled = busy;
  refreshBtn.textContent = '刷新空间';
  applyButtonBusy(refreshBtn, refreshing, { label: '刷新中…' });
  refreshBtn.addEventListener('click', () => onRefresh(selectedSpaceId));

  const logoutBtn = document.createElement('button');
  logoutBtn.type = 'button';
  logoutBtn.className = 'ghost-btn';
  logoutBtn.disabled = busy;
  logoutBtn.textContent = '退出登录';
  logoutBtn.addEventListener('click', onLogout);

  actions.append(connectBtn, refreshBtn, logoutBtn);
  card.append(actions);
}

/**
 * Append official/self-hosted server selector controls inside the cloud login form.
 * @param {{
 *   formWrap: HTMLElement,
 *   serverKind: string,
 *   serverUrl: string,
 *   officialUrl: string,
 *   busy: boolean,
 *   probing: boolean,
 *   probeNote: string,
 *   onServerKindChange: (kind: string) => void,
 *   onServerUrlInput: (url: string) => void,
 *   onServerUrlChange?: () => void,
 *   onProbe: () => void,
 * }} params
 */
export function renderCloudServerSelector({
  formWrap,
  serverKind,
  serverUrl,
  officialUrl,
  busy,
  probing,
  probeNote,
  onServerKindChange,
  onServerUrlInput,
  onServerUrlChange,
  onProbe,
}) {
  const serverTabs = document.createElement('div');
  serverTabs.className = 'cloud-tabs';
  for (const [kind, label] of [['official', '官方云'], ['self-hosted', '自建服务器']]) {
    const tab = document.createElement('button');
    tab.type = 'button';
    tab.className = 'cloud-tab';
    tab.textContent = label;
    tab.disabled = busy;
    tab.setAttribute('aria-pressed', String(serverKind === kind));
    tab.addEventListener('click', () => onServerKindChange(kind));
    serverTabs.append(tab);
  }
  formWrap.append(serverTabs);

  if (serverKind === 'self-hosted') {
    const serverRow = document.createElement('div');
    serverRow.className = 'cloud-actions';
    const urlId = nextCloudFieldId('cloud-server-url');
    const urlLabel = document.createElement('label');
    urlLabel.className = 'sr-only';
    urlLabel.htmlFor = urlId;
    urlLabel.textContent = '服务器地址';
    const urlInput = document.createElement('input');
    urlInput.id = urlId;
    urlInput.className = 'cloud-input';
    urlInput.style.flex = '1';
    urlInput.type = 'url';
    urlInput.placeholder = '例如 https://wisle.example.com 或 http://127.0.0.1:8787';
    urlInput.setAttribute('aria-label', '自建服务器地址');
    urlInput.value = serverUrl;
    urlInput.disabled = busy;
    urlInput.addEventListener('input', () => onServerUrlInput(urlInput.value));
    if (onServerUrlChange) urlInput.addEventListener('change', onServerUrlChange);

    const probeBtn = document.createElement('button');
    probeBtn.type = 'button';
    probeBtn.className = 'ghost-btn';
    probeBtn.disabled = busy || probing;
    probeBtn.textContent = probing ? '测试中…' : '测试连接';
    probeBtn.addEventListener('click', onProbe);
    serverRow.append(urlLabel, urlInput, probeBtn);
    formWrap.append(serverRow);
  } else {
    const officialInfo = document.createElement('p');
    officialInfo.className = 'cloud-info';
    officialInfo.textContent = `服务器：${officialUrl}`;
    formWrap.append(officialInfo);
  }

  if (probeNote) {
    const note = document.createElement('p');
    note.className = 'cloud-info cloud-probe-note';
    note.textContent = probeNote;
    formWrap.append(note);
  }
}

/**
 * Append password or Bearer token input tabs inside the cloud login form.
 * @param {{
 *   formWrap: HTMLElement,
 *   authKind: string,
 *   usernameOrEmail: string,
 *   password: string,
 *   token: string,
 *   busy: boolean,
 *   onAuthKindChange: (kind: string) => void,
 *   onUsernameInput: (val: string) => void,
 *   onPasswordInput: (val: string) => void,
 *   onTokenInput: (val: string) => void,
 * }} params
 */
export function renderCloudCredentialInputs({
  formWrap,
  authKind,
  usernameOrEmail,
  password,
  token,
  busy,
  onAuthKindChange,
  onUsernameInput,
  onPasswordInput,
  onTokenInput,
}) {
  const authTabs = document.createElement('div');
  authTabs.className = 'cloud-tabs';
  for (const [kind, label] of [['password', '账号密码登录'], ['token', 'Token 登录']]) {
    const tab = document.createElement('button');
    tab.type = 'button';
    tab.className = 'cloud-tab';
    tab.textContent = label;
    tab.disabled = busy;
    tab.setAttribute('aria-pressed', String(authKind === kind));
    tab.addEventListener('click', () => onAuthKindChange(kind));
    authTabs.append(tab);
  }
  formWrap.append(authTabs);

  /** @param {{ prefix: string, type: string, autocomplete: AutoFill, label: string, placeholder: string, value: string, onInput: (val: string) => void }} spec */
  const appendInput = ({ prefix, type, autocomplete, label, placeholder, value, onInput }) => {
    const id = nextCloudFieldId(prefix);
    const lbl = document.createElement('label');
    lbl.className = 'sr-only';
    lbl.htmlFor = id;
    lbl.textContent = label;
    const input = document.createElement('input');
    input.id = id;
    input.className = 'cloud-input';
    input.type = type;
    input.autocomplete = autocomplete;
    input.placeholder = placeholder;
    input.setAttribute('aria-label', label);
    input.value = value;
    input.disabled = busy;
    input.addEventListener('input', () => onInput(input.value));
    formWrap.append(lbl, input);
  };
  if (authKind === 'password') {
    appendInput({ prefix: 'cloud-username', type: 'text', autocomplete: 'username', label: '用户名或邮箱', placeholder: '用户名或邮箱', value: usernameOrEmail, onInput: onUsernameInput });
    appendInput({ prefix: 'cloud-password', type: 'password', autocomplete: 'current-password', label: '密码', placeholder: '密码', value: password, onInput: onPasswordInput });
  } else {
    appendInput({ prefix: 'cloud-token', type: 'password', autocomplete: 'off', label: 'Wisle 登录凭据', placeholder: '粘贴 Wisle 登录凭据', value: token, onInput: onTokenInput });
  }
}
