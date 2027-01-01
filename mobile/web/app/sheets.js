import { createSurface } from '../ui/surfaces.js?v=20261025-anchored-menus';
import { buttonBusy } from '../ui/button-busy.js?v=20261021-button-feedback';
import { responseForAction, genericResponse } from '../chisacode/approvals.js';
import { sessionTitle } from '../conversation/title.js';
import { insertSessionMove } from '../host/catalog.js';
import { isCurrentPresetOnlyChoice, presetDisplayText } from '../host/preset-display.js';
import { isLivePeerEntity, resolveCloudSourceBadge } from '../host/peer-provenance.js';
import { isSubagentRow, parentSessionIdOf, subagentSheetItems } from '../chisacode/directory.js?v=20261115-subagents';
import { showBanner, surfaceBusy } from './chrome.js?v=20261117-app-split';
import { accessChip, approvalInboxBtn, drawerDirectory, el, gitPill, modelChip, sessionList, sheetRoot, state, subagentsBtn } from './context.js?v=20261117-app-split';
import { AppCommands, AppEvents, emit, invoke } from './events.js?v=20261117-app-split';
import { navigation, navigationBusy } from './navigation.js?v=20261117-app-split';
import { descNode, fieldInput, ghostButton, primaryButton, sourceBadgeNode } from './nodes.js?v=20261117-app-split';
import { currentRow, sessionRowById, isCloudViewer } from './selectors.js?v=20261117-app-split';
// @ts-expect-error -- browser cache-busting query string
import { newSessionPresetSelection, presetOptionRow } from './preset-mode.js?v=20270101-preset-mode';
// @ts-expect-error -- browser cache-busting query string
import { updateNewSession } from './new-session.js?v=20261117-app-split';

const openSession = (/** @type {any} */ sessionId = undefined, /** @type {any} */ opts = undefined) => invoke(AppCommands.SESSION_OPEN, sessionId, opts);
const renderDialog = () => emit(AppEvents.RENDER_DIALOG);
const loadSubagentCatalog = (/** @type {any} */ parentSessionId = undefined) => invoke(AppCommands.DRAWER_LOAD_SUBAGENT_CATALOG, parentSessionId);
const browseDirectory = (/** @type {any} */ path = undefined) => invoke(AppCommands.NEW_SESSION_BROWSE_DIRECTORY, path);
const chooseNewSessionWorkspace = (/** @type {any} */ workspace = undefined, /** @type {any} */ opts = undefined) => invoke(AppCommands.NEW_SESSION_CHOOSE_WORKSPACE, workspace, opts);
const createBrowsedWorkspace = () => invoke(AppCommands.NEW_SESSION_CREATE_BROWSED);
const retryCreatedSession = () => invoke(AppCommands.NEW_SESSION_RETRY_CREATED);
const startFolderCreate = () => emit(AppEvents.NEW_SESSION_START_FOLDER_CREATE);
const renderSheet = () => emit(AppEvents.RENDER_SHEET);
const answerLegacyApproval = (/** @type {any} */ outcome = undefined, /** @type {any} */ expected = undefined) => invoke(AppCommands.SESSION_ANSWER_LEGACY_APPROVAL, outcome, expected);
const forkSession = (/** @type {any} */ sessionId = undefined) => invoke(AppCommands.SESSION_FORK, sessionId);
const loadHistoryPage = (/** @type {any} */ opts = undefined) => invoke(AppCommands.SESSION_LOAD_HISTORY_PAGE, opts);
const moveSession = (/** @type {any} */ sessionId = undefined, /** @type {any} */ workspaceId = undefined) => invoke(AppCommands.SESSION_MOVE, sessionId, workspaceId);
const respondToPendingApproval = (/** @type {any} */ pending = undefined, /** @type {any} */ reply = undefined) => invoke(AppCommands.SESSION_RESPOND_APPROVAL, pending, reply);
const startSessionConfirm = (/** @type {any} */ kind = undefined, /** @type {any} */ row = undefined) => emit(AppEvents.SESSION_START_CONFIRM, { kind, row });
const startSessionRename = (/** @type {any} */ row = undefined) => emit(AppEvents.SESSION_START_RENAME, row);
const unarchiveFromHistory = (/** @type {any} */ sessionId = undefined) => invoke(AppCommands.SESSION_UNARCHIVE, sessionId);

// —— sheet / dialog / toast / lightbox —— //

export function sheetItem({ label, hint = '', badge = null, enabled = true, onClick }) {
  const button = document.createElement('button');
  button.type = 'button';
  button.className = 'sheet-item';
  button.disabled = !enabled;
  const main = document.createElement('span');
  main.className = 'sheet-item-main';
  const title = document.createElement('span');
  title.className = 'sheet-item-label';
  title.textContent = label;
  if (badge) {
    const titleRow = document.createElement('span');
    titleRow.className = 'sheet-item-title-row';
    titleRow.append(title, badge);
    main.append(titleRow);
  } else {
    main.append(title);
  }
  if (hint) {
    const hintNode = document.createElement('span');
    hintNode.className = 'sheet-hint';
    hintNode.textContent = hint;
    main.append(hintNode);
  }
  button.append(main);
  if (enabled) button.addEventListener('click', onClick);
  return button;
}

export function sheetTrigger() {
  if (state.attachOpen) return el('attach-toggle');
  if (state.pickerSheet === 'model') return modelChip;
  if (state.pickerSheet === 'mode') return accessChip;
  if (state.pickerSheet === 'agentPreset') return modelChip;
  if (state.gitDialog === 'menu') return gitPill;
  if (state.approvalInboxOpen) return approvalInboxBtn;
  if (state.subagentSheet) return subagentsBtn;
  const directory = state.sessionsOpen ? sessionList : drawerDirectory;
  if (state.sessionMenu) return [...directory.querySelectorAll('.session-row')]
    .find((node) => node.dataset.sessionId === state.sessionMenu)?.querySelector('.session-more');
  if (state.workspaceMenu) return [...directory.querySelectorAll('.workspace-head')]
    .find((node) => node.dataset.workspaceId === state.workspaceMenu)?.querySelector('.session-more:last-child');
  return null;
}

export function sheetLayer(title, closeSheet) {
  const task = Boolean(state.newSession?.step === 'browse' || state.history || state.gitDialog === 'branch');
  const modal = !task && Boolean(state.newSession || state.approvalInboxOpen);
  const anchor = state.pickerSheet || state.attachOpen ? 'composer' : (state.gitDialog === 'menu' || state.subagentSheet) ? 'header' : 'viewport';
  const result = createSurface(document, {
    title, task, variant: task ? 'task' : modal ? 'modal' : 'menu', anchor,
    onClose: () => { if (!navigationBusy()) closeSheet(); },
    onBack: (task || (state.pickerSheet === 'model' && state.pickerPage))
      ? () => navigation.back()
      : null,
  });
  if (result.layer.dataset.surface === 'menu') {
    result.panel.addEventListener('keydown', (event) => {
      if (event.target.matches('input,textarea')) return;
      const rows = [...result.panel.querySelectorAll('button:not([disabled])')];
      let index = rows.indexOf(document.activeElement);
      if (event.key === 'ArrowDown') index = index < 0 ? 0 : (index + 1) % rows.length;
      else if (event.key === 'ArrowUp') index = index < 0 ? rows.length - 1 : (index - 1 + rows.length) % rows.length;
      else if (event.key === 'Home') index = 0;
      else if (event.key === 'End') index = rows.length - 1;
      else if (event.key === 'ArrowLeft' && state.pickerPage) { event.preventDefault(); navigation.back(); return; }
      else return;
      if (rows[index]) { event.preventDefault(); rows[index].focus({ preventScroll: true }); rows[index].scrollIntoView({ block: 'nearest' }); }
    });
  }
  return { layer: result.layer, sheet: result.content };
}

export function closeGitLayer() {
  if (state.gitBusy) return;
  state.gitDialog = '';
  state.gitConfirmAction = '';
  state.gitConfirmExtra = {};
  renderSheet();
  renderDialog();
}

function newSessionStepTitle(step) {
  if (step === 'browse') return state.transport === 'cloud' ? '新会话 · 浏览云端文件夹' : '新会话 · 浏览桌面端文件夹';
  return '新会话 · 选择工作区';
}

export function renderNewSessionSheet() {
  const session = state.newSession;
  const { layer, sheet } = sheetLayer(newSessionStepTitle(session.step), () => {
    state.newSession = null;
    renderSheet();
  });
  surfaceBusy(sheet, session.loading);
  if (session.createdSessionId) {
    sheet.append(primaryButton('打开已创建会话', retryCreatedSession));
    sheetRoot.append(layer);
    return;
  }
  if (session.step === 'workspace') {
    const { rows: modeRows, currentId: currentModeId } = newSessionPresetSelection(session);
    if (modeRows.length > 0 && !isCurrentPresetOnlyChoice(modeRows, currentModeId)) {
      const modeTitle = document.createElement('p');
      modeTitle.className = 'sheet-title';
      modeTitle.textContent = '会话模式';
      const modeCard = document.createElement('div');
      modeCard.className = 'card';
      for (const preset of modeRows) {
        const disp = presetDisplayText(preset, 'zh');
        modeCard.append(presetOptionRow({
          label: disp.name,
          hint: disp.description || '',
          current: preset.id === currentModeId,
          enabled: !session.loading,
          presetId: preset.id,
          onClick: () => {
            if (state.newSession !== session) return;
            updateNewSession({ selectedPresetId: preset.id });
          },
        }));
      }
      sheet.append(modeTitle, modeCard);
    }
    const wsTitle = document.createElement('p');
    wsTitle.className = 'sheet-title';
    wsTitle.textContent = '选择工作区';
    sheet.append(wsTitle);
    const wsCard = document.createElement('div');
    wsCard.className = 'card';
    for (const workspace of session.workspaces) {
      const badge = state.transport === 'cloud' && workspace.id && !workspace.browse
        ? sourceBadgeNode(resolveCloudSourceBadge(workspace, {
          isCloud: true,
          devices: state.cloud?.devices,
          fallbackId: workspace.id,
        }))
        : null;
      wsCard.append(sheetItem({
        label: workspace.name,
        hint: workspace.cwd || '',
        badge,
        enabled: !session.loading,
        onClick: () => chooseNewSessionWorkspace(workspace, currentModeId ? { agentPreset: currentModeId } : {}),
      }));
    }
    sheet.append(wsCard);
  } else if (session.step === 'browse' && session.browse) {
    const browse = session.browse;
    sheet.append(descNode(browse.path || ''));
    const crumbs = Array.isArray(browse.crumbs) ? browse.crumbs : [];
    if (crumbs.length > 1) {
      const parent = crumbs[crumbs.length - 2];
      sheet.append(sheetItem({
        label: '上级文件夹',
        hint: parent.path,
        enabled: !session.loading,
        onClick: () => browseDirectory(parent.path),
      }));
    }
    for (const entry of browse.entries || []) {
      sheet.append(sheetItem({
        label: entry.name,
        hint: entry.path,
        enabled: !session.loading,
        onClick: () => browseDirectory(entry.path),
      }));
    }
    const actions = document.createElement('footer');
    actions.className = 'task-actions';
    const createFolder = ghostButton('新建文件夹', startFolderCreate);
    const useDirectory = buttonBusy(primaryButton('使用此文件夹', createBrowsedWorkspace), session.creating, { label: '创建中…' });
    createFolder.disabled = session.loading;
    useDirectory.disabled = session.loading;
    actions.append(createFolder, useDirectory);
    sheet.parentElement.append(actions);
  }
  sheetRoot.append(layer);
}

export function renderSessionMenuSheet() {
  const row = sessionRowById(state.sessionMenu);
  if (!row) {
    state.sessionMenu = '';
    return;
  }
  const { layer, sheet } = sheetLayer(sessionTitle(row), () => {
    state.sessionMenu = '';
    renderSheet();
  });
  const items = [
    sheetItem({ label: '重命名', onClick: () => startSessionRename(row) }),
    sheetItem({ label: '创建分支会话', onClick: () => forkSession(row) }),
  ];
  if (insertSessionMove(row, 'up', state.workspaces, state.sessions)) {
    items.push(sheetItem({ label: '上移', onClick: () => moveSession(row, 'up') }));
  }
  if (insertSessionMove(row, 'down', state.workspaces, state.sessions)) {
    items.push(sheetItem({ label: '下移', onClick: () => moveSession(row, 'down') }));
  }
  items.push(sheetItem({
    label: '归档',
    hint: '可随时恢复',
    onClick: () => startSessionConfirm('archive', row),
  }));
  sheet.append(...items);
  sheetRoot.append(layer);
}

function subagentTimeText(value) {
  const time = Date.parse(value || '');
  if (!time) return '';
  return new Date(time).toLocaleString('zh-CN', { month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit' });
}

function subagentSheetItem(item) {
  const label = item.row ? sessionTitle(item.row) : (item.entry?.label || item.sessionId);
  const parts = [];
  if (item.diagnostic) {
    parts.push('无法打开');
  } else {
    if (item.running) parts.push('运行中');
    if (item.mode === 'one-shot') parts.push('一次性');
    else if (item.mode === 'continuable') parts.push('可继续');
    const time = subagentTimeText(item.activityAt);
    if (time) parts.push(time);
  }
  return {
    label,
    hint: parts.filter(Boolean).join(' · '),
    enabled: !item.diagnostic,
    onClick: () => {
      state.subagentSheet = false;
      renderSheet();
      openSession(item.sessionId, {
        subagent: {
          parentSessionId: state.sessionId,
          mode: item.mode || 'unknown',
          label,
        },
      }).catch((error) => showBanner(error.message));
    },
  };
}

/** Direct children of the open conversation — the desktop lineage catalog's scope. */
export function renderSubagentSheet() {
  const row = currentRow();
  if (!row) {
    state.subagentSheet = false;
    return;
  }
  const { layer, sheet } = sheetLayer('子智能体', () => {
    state.subagentSheet = false;
    renderSheet();
  });
  const parentId = isSubagentRow(row) ? parentSessionIdOf(row) : '';
  if (parentId) {
    const parentRow = sessionRowById(parentId);
    sheet.append(sheetItem({
      label: '返回上级会话',
      hint: parentRow ? sessionTitle(parentRow) : '',
      onClick: () => {
        state.subagentSheet = false;
        renderSheet();
        openSession(parentId).catch((error) => showBanner(error.message));
      },
    }));
  }
  const catalog = state.subagentCatalog?.sessionId === state.sessionId ? state.subagentCatalog : null;
  const items = subagentSheetItems(state.sessions, state.sessionId, catalog?.entries);
  for (const item of items) {
    sheet.append(sheetItem(subagentSheetItem(item)));
  }
  if (catalog?.error) {
    const note = document.createElement('p');
    note.className = 'sheet-note';
    note.textContent = catalog.error;
    sheet.append(note);
    sheet.append(sheetItem({
      label: '重试',
      onClick: () => void loadSubagentCatalog(state.sessionId),
    }));
  } else if (!items.length && catalog?.loading !== true) {
    const note = document.createElement('p');
    note.className = 'sheet-note';
    note.textContent = '暂无子智能体';
    sheet.append(note);
  }
  surfaceBusy(sheet, catalog?.loading === true);
  sheetRoot.append(layer);
}

export function renderHistorySheet() {
  const view = state.history;
  const { layer, sheet } = sheetLayer('已归档会话', () => {
    state.history = null;
    renderSheet();
  });
  const note = document.createElement('p');
  note.className = 'sheet-note';
  note.textContent = isCloudViewer()
    ? '只读权限'
    : '取消归档后，定时任务会恢复，其他工作不会自动继续。';
  sheet.append(note);
  for (const row of view.rows) {
    if (isCloudViewer()) {
      sheet.append(descNode(sessionTitle(row), 'sheet-note'));
      continue;
    }
    const busy = view.busyId === row.sessionId;
    const isLivePeer = isLivePeerEntity(row, row.sessionId);
    const badge = state.transport === 'cloud'
      ? sourceBadgeNode(resolveCloudSourceBadge(row, {
        isCloud: true,
        devices: state.cloud?.devices,
        fallbackId: row.sessionId,
      }))
      : null;
    sheet.append(buttonBusy(sheetItem({
      label: sessionTitle(row),
      hint: '取消归档',
      badge,
      enabled: !view.busyId && !view.loading,
      onClick: () => unarchiveFromHistory(row),
    }), busy, { label: '取消归档中…' }));
    sheet.append(sheetItem({
      label: `删除「${sessionTitle(row)}」`,
      hint: isLivePeer ? '请前往来源设备删除' : '永久删除',
      enabled: !isLivePeer && !view.busyId && !view.loading,
      onClick: () => startSessionConfirm('delete', row),
    }));
  }
  surfaceBusy(sheet, view.loading);
  if (!view.loading && !view.rows.length && !view.error) {
    const empty = document.createElement('p');
    empty.className = 'sheet-note';
    empty.textContent = '暂无已归档会话';
    sheet.append(empty);
  }
  if (view.hasMore && !view.loading) {
    sheet.append(sheetItem({
      label: '加载更多',
      enabled: !view.busyId,
      onClick: () => loadHistoryPage(false),
    }));
  }
  sheetRoot.append(layer);
}

/** @param {string} sessionId */
function inboxSessionTitle(sessionId) {
  if (!sessionId) return '当前会话';
  const row = sessionRowById(sessionId);
  return row ? sessionTitle(row) : '后台会话';
}

/**
 * @param {string} label
 * @param {string} className
 * @param {() => void} onClick
 * @param {string} actionId
 * @param {any} pending
 */
function approvalInboxActionButton(label, className, onClick, actionId, pending) {
  const button = document.createElement('button');
  button.type = 'button';
  button.className = className;
  button.textContent = label;
  button.dataset.approvalAction = actionId;
  button.disabled = Boolean(pending.responding || (pending.host && !pending.rpcId));
  buttonBusy(button, Boolean(pending.responding && pending.respondingAction === actionId));
  button.addEventListener('click', onClick);
  return button;
}

/** Both entry points preserve the daemon's labels, order and exact decision. @param {any} item */
export function approvalActionButtons(item) {
  /** @type {HTMLButtonElement[]} */
  const actions = [];
  if (item.questions) {
    return [approvalInboxActionButton('查看并回答', 'primary-btn', () => approvalInboxBtn.click(), 'answer', item)];
  }
  if (item.legacy) {
    actions.push(
      approvalInboxActionButton('拒绝', 'ghost-btn', () => {
        answerLegacyApproval('rejected', item).catch((/** @type {any} */ error) => showBanner(error.message));
      }, 'rejected', item),
      approvalInboxActionButton('允许一次', 'primary-btn', () => {
        answerLegacyApproval('allowed-once', item).catch((/** @type {any} */ error) => showBanner(error.message));
      }, 'allowed-once', item),
    );
  } else if (Array.isArray(item.actions) && item.actions.length) {
    for (const action of item.actions) {
      const className = action.variant === 'primary'
        ? 'primary-btn'
        : action.variant === 'danger' ? 'danger-btn' : 'ghost-btn';
      actions.push(approvalInboxActionButton(action.label, className, () => {
        respondToPendingApproval(item, responseForAction(action))
          .catch((/** @type {any} */ error) => showBanner(error.message));
      }, action.id, item));
    }
  } else {
    actions.push(
      approvalInboxActionButton('拒绝', 'ghost-btn', () => {
        respondToPendingApproval(item, genericResponse('deny'))
          .catch((/** @type {any} */ error) => showBanner(error.message));
      }, 'deny', item),
      approvalInboxActionButton('允许一次', 'primary-btn', () => {
        respondToPendingApproval(item, genericResponse('allow'))
          .catch((/** @type {any} */ error) => showBanner(error.message));
      }, 'allow', item),
    );
  }
  return actions;
}

/** @param {string} sessionId */
function inboxSessionHead(sessionId) {
  const top = document.createElement('div');
  top.className = 'approval-inbox-head';
  const sessionWrap = document.createElement('div');
  sessionWrap.className = 'approval-inbox-session-wrap';
  const dot = document.createElement('span');
  dot.className = 'approval-inbox-dot';
  dot.setAttribute('aria-hidden', 'true');
  const sessionName = document.createElement('span');
  sessionName.className = 'approval-inbox-session';
  sessionName.textContent = inboxSessionTitle(sessionId);
  sessionWrap.append(dot, sessionName);
  top.append(sessionWrap);
  if (sessionId) {
    const jump = document.createElement('button');
    jump.type = 'button';
    jump.className = 'approval-inbox-jump';
    jump.textContent = sessionId === state.sessionId ? '当前会话' : '查看会话';
    jump.disabled = sessionId === state.sessionId;
    jump.addEventListener('click', () => {
      state.approvalInboxOpen = false;
      renderSheet();
      openSession(sessionId).catch((/** @type {any} */ error) => showBanner(error?.message || '无法打开会话，请刷新后重试。'));
    });
    top.append(jump);
  }
  return top;
}

/** @param {any} question @param {Map<string, any>} drafts @param {string} key
 * @param {boolean} disabled @param {() => void} updateSubmit */
function questionField(question, drafts, key, disabled, updateSubmit) {
  const group = document.createElement('fieldset');
  group.className = 'inbox-question';
  group.disabled = disabled;
  const legend = document.createElement('legend');
  const multi = question.multiSelect === true;
  const title = question.intent?.display?.question?.zh || question.question || question.header || '请回答';
  legend.textContent = multi ? `${title}（多选）` : title;
  group.append(legend);
  if (question.detail) group.append(descNode(question.detail, 'inbox-detail'));
  const entry = drafts.get(question.id) || { selected: [], custom: '' };
  drafts.set(question.id, entry);
  const options = Array.isArray(question.options) ? question.options : [];
  /** @type {HTMLInputElement[]} */
  const choices = [];
  const custom = fieldInput(entry.custom, options.length ? '其他回答' : '输入回答', (/** @type {string} */ value) => {
    entry.custom = value;
    if (!multi && value.trim()) {
      entry.selected = [];
      for (const choice of choices) choice.checked = false;
    }
    updateSubmit();
  }, { id: key, label: title, className: 'inbox-text' });
  for (const option of options) {
    const label = document.createElement('label');
    const input = document.createElement('input');
    choices.push(input);
    input.type = multi ? 'checkbox' : 'radio';
    input.name = key;
    input.value = option.label;
    input.checked = entry.selected.includes(option.label);
    input.addEventListener('change', () => {
      entry.selected = choices.filter(choice => choice.checked).map(choice => choice.value);
      if (!multi) custom.value = entry.custom = '';
      updateSubmit();
    });
    const caption = document.createElement('span');
    caption.textContent = option.label;
    if (option.description) caption.append(descNode(option.description, 'inbox-detail'));
    label.append(input, caption);
    group.append(label);
  }
  if (!isCloudViewer() && question.intent?.kind !== 'approval') group.append(custom);
  return group;
}

/** Replies use the original option labels, including any recommendation suffix.
 * @param {any} pending @param {HTMLElement} body @param {number} cardIndex */
function renderQuestionFields(pending, body, cardIndex) {
  const readOnly = isCloudViewer();
  const disabled = readOnly || Boolean(pending.responding);
  const drafts = pending.replies ??= new Map();
  const submit = primaryButton('提交回答', () => {
    const answers = pending.questions.map((/** @type {any} */ q) => {
      const { selected, custom } = drafts.get(q.id);
      return { id: q.id, selected, ...(custom.trim() ? { custom: custom.trim() } : {}) };
    });
    void invoke(AppCommands.SESSION_RESPOND_QUESTION, pending, { answers });
  });
  const updateSubmit = () => {
    submit.disabled = disabled || !pending.questions.length || !pending.questions.every((/** @type {any} */ q) => {
      const entry = drafts.get(q.id);
      return entry?.selected.length || entry?.custom.trim();
    });
  };
  for (const [index, question] of pending.questions.entries()) {
    body.append(questionField(question, drafts, `question-${cardIndex}-${index}`, disabled, updateSubmit));
  }
  if (readOnly) {
    body.append(descNode('只读权限，无法回答', 'sheet-note'));
    return;
  }
  if (pending.error) body.append(descNode(pending.error, 'sheet-note ext-error'));
  const actions = document.createElement('div');
  actions.className = 'approval-inbox-actions';
  const cancel = ghostButton('取消回答', () => {
    void invoke(AppCommands.SESSION_RESPOND_QUESTION, pending, { cancelled: true });
  }, { disabled });
  updateSubmit();
  buttonBusy(submit, Boolean(pending.responding && !pending.cancelling));
  buttonBusy(cancel, Boolean(pending.responding && pending.cancelling));
  actions.append(cancel, submit);
  body.append(actions);
}

export function renderApprovalInboxSheet() {
  const total = state.pendingApprovals.length + state.pendingQuestions.length;
  const { layer, sheet } = sheetLayer(state.pendingQuestions.length ? '待处理请求' : '待处理审批', () => {
    state.approvalInboxOpen = false;
    renderSheet();
  });
  layer.classList.add('approval-inbox-layer');
  const titleEl = layer.querySelector('.surface-title');
  if (titleEl && total > 0) {
    const countPill = document.createElement('span');
    countPill.className = 'approval-inbox-count';
    countPill.textContent = String(total);
    titleEl.append(' ', countPill);
  }
  const list = document.createElement('div');
  list.className = 'approval-inbox-list';
  for (const item of state.pendingApprovals) {
    const card = document.createElement('article');
    card.className = 'approval-inbox-card';
    card.dataset.approvalId = item.approvalId || item.rpcId || '';
    const top = inboxSessionHead(item.sessionId);
    const body = document.createElement('div');
    body.className = 'approval-inbox-body';
    const tool = document.createElement('p');
    tool.className = 'approval-inbox-tool';
    tool.textContent = item.title || '需要审批';
    body.append(tool);
    if (item.command) {
      const codeWell = document.createElement('div');
      codeWell.className = 'approval-inbox-code';
      const code = document.createElement('code');
      code.textContent = item.command;
      codeWell.append(code);
      body.append(codeWell);
    }
    const actions = document.createElement('div');
    actions.className = 'approval-inbox-actions';
    if (isCloudViewer()) {
      body.append(descNode('只读权限，无法审批', 'sheet-note'));
    } else if (item.host && !item.rpcId) {
      body.append(descNode('正在同步审批状态…', 'sheet-note'));
    } else {
      actions.append(...approvalActionButtons(item));
    }
    card.append(top, body, actions);
    list.append(card);
  }
  for (const [index, question] of state.pendingQuestions.entries()) {
    const card = document.createElement('article');
    card.className = 'approval-inbox-card';
    card.dataset.questionId = question.requestId || '';
    const top = inboxSessionHead(question.sessionId);
    const body = document.createElement('div');
    body.className = 'approval-inbox-body';
    renderQuestionFields(question, body, index);
    card.append(top, body);
    list.append(card);
  }
  if (!total) {
    const empty = document.createElement('p');
    empty.className = 'sheet-note approval-inbox-empty';
    empty.textContent = '暂无待处理审批';
    list.append(empty);
  }
  sheet.append(list);
  sheetRoot.append(layer);
}
