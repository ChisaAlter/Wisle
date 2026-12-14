import { errorNode, statusNode } from '../app/nodes.js';
import { normalizeSafeExternalHttpUrl } from './cloud-api.js';
import {
  appendSubscriptionControls,
  billingStatusSuffix,
  buildSubscriptionCardRows,
  extractSubscription,
  formatComputeHours,
  formatPlanTierLabel,
} from './cloud-subscription-panel.js';

let cloudFieldSeq = 0;

/** @param {string} prefix */
function nextCloudFieldId(prefix) {
  cloudFieldSeq += 1;
  return `${prefix}-${cloudFieldSeq}`;
}

/**
 * @typedef {{
 *   sectionNode: (title: string | null, desc: string | null, ...children: Node[]) => HTMLElement,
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
    return `未启用套餐限制 · 余额 ${balance} · 本期已用 ${used}${suffix}`;
  }
  const plan = formatPlanTierLabel(sub);
  if (sub.planId === 'free' && sub.enforcementEnabled) {
    return `${plan} · 云沙箱 0 分钟（本地/自建免费） · 余额 ${balance}${suffix}`;
  }
  if (sub.includedComputeMinutes > 0 || sub.remainingComputeMinutes > 0) {
    const h1 = formatComputeHours(sub.remainingComputeMinutes, 60);
    const h2 = formatComputeHours(sub.remainingComputeMinutes, 120);
    return `${plan} · 剩余 ${sub.remainingComputeMinutes} 分钟（1C/2G ${h1}h · 2C/4G ${h2}h） · 并发 ${sub.activeSandboxes}/${sub.maxConcurrentSandboxes} · 余额 ${balance}${suffix}`;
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
    label.textContent = '第三方账号快捷登录：';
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
      anchor.textContent = '如未自动跳转，点此打开授权页';
      linkRow.append(anchor, document.createTextNode('（完成后可粘贴登录凭证继续）'));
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
      retry.textContent = '重试加载第三方登录';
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
 * @returns {HTMLElement}
 */
function buildBillingSummaryCard(billing, sub, ui) {
  const { groupNode, hairRow, valueNode } = ui;
  const quotaText = billing.quotaLimitCents !== null
    ? formatBillingCents(billing.quotaLimitCents, billing.currency)
    : '不限额';
  return groupNode(
    ...(sub ? buildSubscriptionCardRows(sub, ui) : []),
    hairRow('账户状态', '', valueNode(formatBillingStatusLabel(billing.status))),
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
  const ledgerTitle = descNode('近期账本流水：', 'row-desc');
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
    descNode(loading ? '正在查询云端账户余额与周期配额…' : (error || '暂未加载到余额与配额信息。'), error ? 'cloud-error' : 'row-desc'),
    refreshBtn,
  );
  options.append(sectionNode('账户余额与周期配额', null, fallbackWrap));
}

/** @param {string} owner @param {string} [currentUser] */
function billingOwnerLabel(owner, currentUser) {
  if (!owner) return '节点未提供归属信息';
  return owner === currentUser ? '我的账户' : '空间所有者账户';
}

/**
 * Render account balance, subscription quota, redemption input, space machine spec selector,
 * and recent ledger rows inside Settings -> 连接详情.
 * @param {{
 *   options: HTMLElement,
 *   ui: CloudSettingsUi,
 *   billing: CloudBillingSummary | null,
 *   loading?: boolean,
 *   error?: string,
 *   busy?: boolean,
 *   onRefresh: () => void,
 *   activeSpace?: CloudSpaceSummary | null,
 *   currentUserId?: string,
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
export function renderBillingSummarySection(params) {
  const { options, ui, billing, loading = false, error = '', busy = false, onRefresh } = params;
  const { sectionNode, descNode, ghostButton } = ui;
  const refreshBtn = ghostButton(loading ? '正在刷新余额…' : '刷新余额与配额', onRefresh);
  refreshBtn.disabled = busy || loading;

  if (!billing) {
    renderEmptyBillingSection(options, ui, loading, error, refreshBtn);
    return;
  }

  const sub = extractSubscription(billing);
  const wrap = document.createElement('div');
  wrap.className = 'cloud-billing-wrap';
  wrap.append(buildBillingSummaryCard(billing, sub, ui));
  appendBillingLedgerRows(wrap, billing, ui);
  wrap.append(refreshBtn);
  if (error) wrap.append(descNode(error, 'cloud-error'));

  if (sub) {
    appendSubscriptionControls({
      wrap,
      ui,
      sub,
      activeSpace: params.activeSpace ?? null,
      currentUserId: params.currentUserId ?? '',
      busy,
      redeemCode: params.redeemCode ?? '',
      redeemBusy: params.redeemBusy ?? false,
      redeemMessage: params.redeemMessage ?? '',
      redeemError: params.redeemError ?? '',
      onRedeemCodeInput: params.onRedeemCodeInput,
      onRedeemSubmit: params.onRedeemSubmit,
      machineSizeBusy: params.machineSizeBusy ?? false,
      machineSizeMessage: params.machineSizeMessage ?? '',
      machineSizeError: params.machineSizeError ?? '',
      onMachineSizeChange: params.onMachineSizeChange,
    });
  }

  const ownerLabel = billingOwnerLabel(billing.account?.ownerUserId, params.currentUserId);
  options.append(sectionNode('账户余额与周期配额', `账单归属：${ownerLabel}`, wrap));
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
  const exportBtn = primaryButton(busy ? '导出处理中…' : '导出当前会话备份', onExport);
  exportBtn.disabled = busy || !sessionId || !spaceId;
  exportRow.append(exportBtn);

  if (exportedBundle) {
    const downloadBtn = ghostButton('下载备份文件', onDownloadBundle);
    downloadBtn.disabled = busy;
    exportRow.append(downloadBtn);
  }
  wrap.append(exportRow);

  if (!sessionId) {
    wrap.append(descNode('先打开一个云端会话即可导出备份文件。', 'row-desc'));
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

  const importBtn = ghostButton(busy ? '导入处理中…' : '导入会话备份到当前空间', onImportSubmit);
  importBtn.disabled = busy || !spaceId || !importText.trim();

  wrap.append(fileInput, textarea, importBtn);
  if (message) wrap.append(descNode(message, 'cloud-info'));
  if (error) wrap.append(descNode(error, 'cloud-error'));

  options.append(sectionNode(
    '会话备份与迁移',
    '导出当前会话记录以便备份，或将已有备份导入到当前云端空间。',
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
    const specTag = space.sandboxMachineSize === 'm_2c4g' ? '2C/4G (2x)' : '1C/2G (1x)';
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
      opt.textContent = space.role ? `${space.name} (${spaceRole(space.role)})` : space.name;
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
  connectBtn.textContent = '直连云端空间';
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
    probeBtn.textContent = probing ? '探测中…' : '探测';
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
  for (const [kind, label] of [['password', '账密登录'], ['token', 'Token 登录']]) {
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

  if (authKind === 'password') {
    const userId = nextCloudFieldId('cloud-username');
    const userLabel = document.createElement('label');
    userLabel.className = 'sr-only';
    userLabel.htmlFor = userId;
    userLabel.textContent = '用户名或邮箱';
    const userInput = document.createElement('input');
    userInput.id = userId;
    userInput.className = 'cloud-input';
    userInput.type = 'text';
    userInput.autocomplete = 'username';
    userInput.placeholder = '用户名或邮箱';
    userInput.setAttribute('aria-label', '用户名或邮箱');
    userInput.value = usernameOrEmail;
    userInput.disabled = busy;
    userInput.addEventListener('input', () => onUsernameInput(userInput.value));

    const passId = nextCloudFieldId('cloud-password');
    const passLabel = document.createElement('label');
    passLabel.className = 'sr-only';
    passLabel.htmlFor = passId;
    passLabel.textContent = '密码';
    const passInput = document.createElement('input');
    passInput.id = passId;
    passInput.className = 'cloud-input';
    passInput.type = 'password';
    passInput.autocomplete = 'current-password';
    passInput.placeholder = '密码';
    passInput.setAttribute('aria-label', '密码');
    passInput.value = password;
    passInput.disabled = busy;
    passInput.addEventListener('input', () => onPasswordInput(passInput.value));

    formWrap.append(userLabel, userInput, passLabel, passInput);
  } else {
    const tokenId = nextCloudFieldId('cloud-token');
    const tokenLabel = document.createElement('label');
    tokenLabel.className = 'sr-only';
    tokenLabel.htmlFor = tokenId;
    tokenLabel.textContent = 'Wisle Bearer JWT Token';
    const tokenInput = document.createElement('input');
    tokenInput.id = tokenId;
    tokenInput.className = 'cloud-input';
    tokenInput.type = 'password';
    tokenInput.autocomplete = 'off';
    tokenInput.placeholder = '粘贴 Wisle 登录凭证';
    tokenInput.setAttribute('aria-label', 'Wisle 登录凭证');
    tokenInput.value = token;
    tokenInput.disabled = busy;
    tokenInput.addEventListener('input', () => onTokenInput(tokenInput.value));
    formWrap.append(tokenLabel, tokenInput);
  }
}
