/**
 * DOM builders for Category 2A Federated Self-Hosted Servers in Mobile Web Settings (`连接详情`).
 * Zero innerHTML usage (enforced by `whaleisle/no-raw-html`).
 */

import {
  loadLinkedServersState,
  runCreateLinkedServer,
  runDeleteLinkedServer,
  runRotateLinkedServerSecret,
  runSwitchLinkedNode,
  runToggleLinkedServerPolicy,
} from './cloud-linked-servers.js';
import { OFFICIAL_CLOUD_URL, loadCloudSessionForOrigin } from './cloud-store.js';
import { openSafeExternalBrowserUrl } from './cloud-panels.js';
import { infoTipNode } from '../ui/info-tip.js';

/**
 * @typedef {import('./cloud-panels.js').CloudSettingsUi} CloudSettingsUi
 * @typedef {import('./cloud-store.js').CloudSessionState} CloudSessionState
 * @typedef {import('./cloud-linked-servers.js').CloudLinkedServer} CloudLinkedServer
 * @typedef {import('./cloud-linked-servers.js').LinkedServersUiState} LinkedServersUiState
 */

/** @param {string} text @returns {Promise<boolean>} */
async function copyTextSafe(text) {
  const nav = typeof globalThis !== 'undefined' ? globalThis.navigator : null;
  if (nav?.clipboard && typeof nav.clipboard.writeText === 'function') {
    await nav.clipboard.writeText(text);
    return true;
  }
  const doc = typeof document !== 'undefined' ? document : null;
  if (doc?.createElement && doc?.body) {
    const ta = doc.createElement('textarea');
    ta.value = text;
    ta.style.position = 'fixed';
    ta.style.opacity = '0';
    doc.body.appendChild(ta);
    ta.select?.();
    const ok = typeof doc.execCommand === 'function' ? doc.execCommand('copy') : false;
    ta.remove();
    return Boolean(ok);
  }
  return false;
}

/**
 * @param {CloudSettingsUi} ui
 * @param {LinkedServersUiState} state
 * @param {() => void} onRefresh
 * @param {(msg: string, opts: { tone: string }) => void} [onToast]
 * @returns {HTMLElement | null}
 */
function renderSecretReceiptBox(ui, state, onRefresh, onToast) {
  const receipt = state.secretResult;
  if (!receipt) return null;
  const wrap = document.createElement('div');
  wrap.className = 'cloud-billing-wrap cloud-linked-secret';
  wrap.setAttribute('data-linked-secret', 'true');

  wrap.append(ui.descNode(`「${receipt.serverName}」一次性 .env 配置（仅本次显示）：`, 'cloud-info'));
  const pre = document.createElement('pre');
  pre.className = 'cloud-linked-snippet';
  pre.textContent = receipt.oidcEnvSnippet || receipt.oidcClientSecret;
  wrap.append(pre);

  const actions = document.createElement('div');
  actions.className = 'cloud-actions';
  const copyBtn = ui.primaryButton(receipt.copied ? '已复制 .env 配置' : '复制 .env 配置', async () => {
    try {
      const ok = await copyTextSafe(receipt.oidcEnvSnippet || receipt.oidcClientSecret);
      if (ok && state.secretResult) {
        state.secretResult.copied = true;
        onToast?.('已复制自建服务器 .env 配置', { tone: 'success' });
        onRefresh();
      }
    } catch {
      onToast?.('无法访问剪贴板，请手动全选复制', { tone: 'error' });
    }
  });
  const dismissBtn = ui.ghostButton('已复制，关闭', () => {
    state.secretResult = null;
    onRefresh();
  });
  actions.append(copyBtn, dismissBtn);
  wrap.append(actions);
  return wrap;
}

/**
 * @param {CloudSettingsUi} ui
 * @param {CloudLinkedServer} server
 * @param {{
 *   isCurrent: boolean,
 *   hasSavedSession?: boolean,
 *   canManage: boolean,
 *   busy: boolean,
 *   onConnect: (srv: CloudLinkedServer) => void,
 *   onTogglePolicy: (srv: CloudLinkedServer) => void,
 *   onRotate: (srv: CloudLinkedServer) => void | Promise<void>,
 *   onDelete: (srv: CloudLinkedServer) => void | Promise<void>,
 *   onConfirm?: (opts: { title: string, lead: string, label: string, run: () => void | Promise<void> }) => void,
 * }} handlers
 * @returns {HTMLElement}
 */
function renderLinkedServerItem(ui, server, { isCurrent, hasSavedSession = false, canManage, busy, onConnect, onTogglePolicy, onRotate, onDelete, onConfirm }) {
  const row = document.createElement('div');
  row.className = 'cloud-linked-item';
  row.setAttribute('data-linked-item', server.id);

  const policy = server.allowAnyWisleUser ? '允许所有 Wisle 用户' : '仅本人账号';
  const sessionTag = isCurrent ? '当前' : (hasSavedSession ? '已登录' : '');
  const title = document.createElement('div');
  title.className = 'cloud-head-title';
  title.textContent = sessionTag ? `${server.name}（${sessionTag}）` : server.name;

  const meta = document.createElement('div');
  meta.className = 'cloud-meta';
  meta.textContent = `${server.serverOrigin} · ${policy}`;

  /** @type {{ box: HTMLElement, title: HTMLElement, lead: HTMLElement, confirm: HTMLButtonElement } | null} */
  let inlineConfirm = null;
  /** @type {(() => void | Promise<void>) | null} */
  let inlinePendingRun = null;

  const ensureInlineConfirm = () => {
    if (inlineConfirm) return inlineConfirm;
    const box = document.createElement('div');
    box.className = 'cloud-linked-confirm';
    box.setAttribute('data-linked-confirm', 'true');
    box.hidden = true;
    const confirmTitle = document.createElement('div');
    confirmTitle.className = 'cloud-head-title';
    const confirmLead = ui.descNode('', 'cloud-info');
    const confirmActions = document.createElement('div');
    confirmActions.className = 'cloud-actions';
    const cancelBtn = ui.ghostButton('取消', () => {
      inlinePendingRun = null;
      if (inlineConfirm) inlineConfirm.box.hidden = true;
    });
    cancelBtn.setAttribute('data-linked-confirm-action', 'cancel');
    const okBtn = document.createElement('button');
    okBtn.type = 'button';
    okBtn.className = 'danger-btn';
    okBtn.setAttribute('data-linked-confirm-action', 'confirm');
    okBtn.addEventListener('click', () => {
      const pending = inlinePendingRun;
      inlinePendingRun = null;
      if (inlineConfirm) inlineConfirm.box.hidden = true;
      if (pending) void pending();
    });
    confirmActions.append(cancelBtn, okBtn);
    box.append(confirmTitle, confirmLead, confirmActions);
    row.append(box);
    inlineConfirm = { box, title: confirmTitle, lead: confirmLead, confirm: okBtn };
    return inlineConfirm;
  };

  /**
   * @param {{ title: string, lead: string, label: string, run: () => void | Promise<void> }} opts
   */
  const requestConfirmation = (opts) => {
    if (busy) return;
    if (typeof onConfirm === 'function') {
      onConfirm(opts);
      return;
    }
    const confirm = ensureInlineConfirm();
    confirm.title.textContent = opts.title;
    confirm.lead.textContent = opts.lead;
    confirm.confirm.textContent = opts.label;
    inlinePendingRun = opts.run;
    confirm.box.hidden = false;
  };

  const actions = document.createElement('div');
  actions.className = 'cloud-actions';
  const switchLabel = hasSavedSession ? '直接切换' : '连接并切换';
  const switchBtn = isCurrent
    ? ui.ghostButton('当前已连接', () => {})
    : ui.primaryButton(switchLabel, () => onConnect(server));
  switchBtn.disabled = busy || isCurrent;
  switchBtn.setAttribute('data-linked-action', 'connect');
  actions.append(switchBtn);

  if (canManage) {
    const toggleBtn = ui.ghostButton('访问策略', () => onTogglePolicy(server));
    toggleBtn.disabled = busy;
    toggleBtn.setAttribute('data-linked-action', 'toggle-policy');

    const rotateBtn = ui.ghostButton('重置密钥', () => requestConfirmation({
      title: '重置密钥？',
      lead: `重置「${server.name}」的 OIDC 密钥后，旧密钥将立即失效。你需要将新生成的 .env 配置更新到该自建服务器。`,
      label: '重置密钥',
      run: () => onRotate(server),
    }));
    rotateBtn.disabled = busy;
    rotateBtn.setAttribute('data-linked-action', 'rotate');

    const delBtn = ui.ghostButton('移除', () => requestConfirmation({
      title: '移除自建服务器？',
      lead: `移除「${server.name}」后，将无法再通过此列表快捷切换登录该服务器。`,
      label: '移除',
      run: () => onDelete(server),
    }));
    delBtn.disabled = busy;
    delBtn.setAttribute('data-linked-action', 'delete');
    actions.append(toggleBtn, rotateBtn, delBtn);
  }

  row.append(title, meta, actions);
  return row;
}

/**
 * @param {CloudSettingsUi} ui
 * @param {LinkedServersUiState} state
 * @param {() => void} onSubmit
 * @returns {HTMLElement}
 */
function renderCreateLinkedServerForm(ui, state, onSubmit) {
  const box = document.createElement('div');
  box.className = 'cloud-form';
  box.setAttribute('data-linked-form', 'true');

  const nameInput = document.createElement('input');
  nameInput.type = 'text';
  nameInput.className = 'cloud-input';
  nameInput.placeholder = '服务器名称（例如 Tokyo VPS）';
  nameInput.value = state.nameInput;
  nameInput.disabled = state.busy;
  nameInput.setAttribute('aria-label', '自建服务器名称');

  const originInput = document.createElement('input');
  originInput.type = 'url';
  originInput.className = 'cloud-input';
  originInput.placeholder = '服务器地址（例如 https://vps.example.com）';
  originInput.value = state.originInput;
  originInput.disabled = state.busy;
  originInput.setAttribute('aria-label', '自建服务器地址');

  const checkLabel = document.createElement('label');
  checkLabel.className = 'cloud-linked-check';
  const checkbox = document.createElement('input');
  checkbox.type = 'checkbox';
  checkbox.checked = state.allowAnyInput;
  checkbox.disabled = state.busy;
  checkbox.addEventListener('change', () => {
    state.allowAnyInput = checkbox.checked;
  });
  const checkText = document.createElement('span');
  checkText.textContent = '允许所有 Wisle 账号登录';
  checkLabel.append(checkbox, checkText);

  const submitBtn = ui.primaryButton(state.busy ? '提交中…' : '添加服务器', onSubmit);
  const refreshDisabled = () => {
    submitBtn.disabled = state.busy || !state.nameInput.trim() || !state.originInput.trim();
  };
  refreshDisabled();
  nameInput.addEventListener('input', () => {
    state.nameInput = nameInput.value;
    refreshDisabled();
  });
  originInput.addEventListener('input', () => {
    state.originInput = originInput.value;
    refreshDisabled();
  });

  box.append(nameInput, originInput, checkLabel, submitBtn);
  return box;
}

/**
 * Render the Category 2A linked servers panel inside `Settings -> 连接详情`.
 * @param {{
 *   options: HTMLElement,
 *   ui: CloudSettingsUi,
 *   session: CloudSessionState,
 *   state: LinkedServersUiState,
 *   onRefresh: () => void,
 *   onCreate: () => void,
 *   onTogglePolicy: (srv: CloudLinkedServer) => void,
 *   onRotateSecret: (srv: CloudLinkedServer) => void | Promise<void>,
 *   onDelete: (srv: CloudLinkedServer) => void | Promise<void>,
 *   onSwitchNode: (target: { mode: 'official' } | { mode: 'self-hosted', serverOrigin: string, oidcProviderId?: string, name?: string }) => void,
 *   onRefreshSection: () => void,
 *   onToast?: (msg: string, opts: { tone: string }) => void,
 *   onConfirm?: (opts: { title: string, lead: string, label: string, run: () => void | Promise<void> }) => void,
 * }} params
 */
export function renderLinkedServersSection({
  options,
  ui,
  session,
  state,
  onRefresh,
  onCreate,
  onTogglePolicy,
  onRotateSecret,
  onDelete,
  onSwitchNode,
  onRefreshSection,
  onToast,
  onConfirm,
}) {
  const wrap = document.createElement('div');
  wrap.className = 'cloud-billing-wrap';
  wrap.setAttribute('data-linked-section', 'true');

  const isSelfHosted = session.serverMode === 'self-hosted';
  const currentRow = ui.hairRow(
    '当前服务器',
    '',
    ui.valueNode(isSelfHosted ? `自建服务器 · ${session.serverOrigin}` : `官方云 · ${session.serverOrigin}`),
  );
  wrap.append(ui.groupNode(currentRow));

  const topActions = document.createElement('div');
  topActions.className = 'cloud-actions';
  if (session.serverMode === 'official') {
    const refreshBtn = ui.ghostButton(state.loading ? '刷新中…' : '刷新列表', onRefresh);
    refreshBtn.disabled = state.loading || state.busy;
    topActions.append(refreshBtn);
  } else {
    const hasOfficialSaved = Boolean(loadCloudSessionForOrigin(OFFICIAL_CLOUD_URL, globalThis.localStorage));
    const officialBtn = ui.primaryButton(hasOfficialSaved ? '切回官方云（已登录）' : '切回官方云', () => onSwitchNode({ mode: 'official' }));
    officialBtn.disabled = state.busy;
    officialBtn.setAttribute('data-linked-action', 'switch-official');
    topActions.append(officialBtn);
  }
  wrap.append(topActions);

  if (state.cached && !state.enabled) {
    wrap.append(ui.descNode('当前为自建服务器（本地缓存列表），切回官方云可管理。', 'cloud-info'));
  }

  const secretBox = renderSecretReceiptBox(ui, state, onRefreshSection, onToast);
  if (secretBox) wrap.append(secretBox);

  if (state.pendingSwitchUrl) {
    const openPendingBtn = ui.ghostButton(`重新打开 ${state.pendingSwitchLabel || '自建服务器'} 授权页`, () => {
      openSafeExternalBrowserUrl(state.pendingSwitchUrl);
    });
    wrap.append(openPendingBtn);
  }

  if (state.servers.length === 0) {
    wrap.append(ui.descNode(state.loading ? '正在加载已关联自建服务器…' : '尚未关联自建服务器。', 'cloud-info'));
  } else {
    const listWrap = document.createElement('div');
    listWrap.className = 'cloud-billing-wrap';
    for (const srv of state.servers) {
      listWrap.append(renderLinkedServerItem(ui, srv, {
        isCurrent: session.serverOrigin === srv.serverOrigin,
        hasSavedSession: Boolean(loadCloudSessionForOrigin(srv.serverOrigin, globalThis.localStorage)),
        canManage: state.enabled,
        busy: state.busy,
        onConnect: (target) => onSwitchNode({
          mode: 'self-hosted',
          serverOrigin: target.serverOrigin,
          oidcProviderId: target.oidcProviderId || 'wisle',
          name: target.name,
        }),
        onTogglePolicy,
        onRotate: onRotateSecret,
        onDelete,
        onConfirm,
      }));
    }
    wrap.append(listWrap);
  }

  if (state.message) wrap.append(ui.descNode(state.message, 'cloud-info'));
  if (state.error) wrap.append(ui.descNode(state.error, 'cloud-error'));
  if (state.enabled) wrap.append(renderCreateLinkedServerForm(ui, state, onCreate));

  options.append(ui.sectionNode(
    '自建服务器',
    infoTipNode('自建服务器', '关联你的自建 Wisle 服务器后，可用当前 Wisle 账号快捷切换并登录。\n• 在官方云状态下可新增、移除服务器，切换访问策略（仅本人或所有 Wisle 用户）以及重置接入密钥。\n• 当前处于自建服务器时仅显示本地缓存列表，切回官方云后可管理。'),
    wrap,
  ));
}

/**
 * Convenience coordinator binding REST actions, session race checks, and DOM rendering
 * for `renderCloudDetailsSection`.
 * @param {{
 *   options: HTMLElement,
 *   ui: CloudSettingsUi,
 *   session: CloudSessionState,
 *   state: LinkedServersUiState,
 *   getLiveState: () => { session: CloudSessionState | null },
 *   onRefresh?: () => void,
 *   onDirectSwitch?: (session: CloudSessionState) => void | Promise<void>,
 *   onPrepareSwitch?: (prep: { mode: 'official' | 'self-hosted', serverOrigin: string, authorizeUrl: string }) => void,
 *   onToast?: (msg: string, opts: { tone: string }) => void,
 *   onConfirm?: (opts: { title: string, lead: string, label: string, run: () => void | Promise<void> }) => void,
 * }} params
 */
export function mountLinkedServersSection({
  options,
  ui,
  session,
  state,
  getLiveState,
  onRefresh,
  onDirectSwitch,
  onPrepareSwitch,
  onToast,
  onConfirm,
}) {
  const notifyRefresh = () => onRefresh?.();
  void loadLinkedServersState({ state, session, getLiveState, onDone: notifyRefresh });
  renderLinkedServersSection({
    options,
    ui,
    session,
    state,
    onRefresh: () => void loadLinkedServersState({ state, session, force: true, getLiveState, onDone: notifyRefresh }),
    onCreate: () => void runCreateLinkedServer({ state, session, getLiveState, onRefresh: notifyRefresh, onToast }),
    onTogglePolicy: (srv) => void runToggleLinkedServerPolicy({ state, session, server: srv, getLiveState, onRefresh: notifyRefresh, onToast }),
    onRotateSecret: (srv) => runRotateLinkedServerSecret({ state, session, server: srv, getLiveState, onRefresh: notifyRefresh, onToast }),
    onDelete: (srv) => runDeleteLinkedServer({ state, session, server: srv, getLiveState, onRefresh: notifyRefresh, onToast }),
    onSwitchNode: (target) => void runSwitchLinkedNode({
      state,
      target,
      session,
      getLiveState,
      onOpenExternal: openSafeExternalBrowserUrl,
      onDirectSwitch,
      onPrepareSwitch,
      onRefresh: notifyRefresh,
      onToast,
    }),
    onRefreshSection: notifyRefresh,
    onToast,
    onConfirm,
  });
}
