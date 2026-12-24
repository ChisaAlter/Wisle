import { buttonBusy, clearButtonBusy } from '../ui/button-busy.js?v=20261021-button-feedback';
import { createSurface } from '../ui/surfaces.js?v=20261025-anchored-menus';
import { ARCHIVE_ACTIVE_CONFIRM_DESC, formatArchiveActivityLine } from '../host/archive-activity.js';
import { queuedMessages } from '../host/projections.js?v=20261028-mobile';
import { copyText, setToast } from './chrome.js?v=20261117-app-split';
import { dialogRoot, lightboxRoot, state } from './context.js?v=20261117-app-split';
import { AppCommands, AppEvents, emit, invoke } from './events.js?v=20261117-app-split';
import { navigation, navigationBusy, preserveSurfaceInput, scheduleNavigation } from './navigation.js?v=20261117-app-split';
import { descNode, errorNode, fieldInput, ghostButton, labeledFieldNode, primaryButton } from './nodes.js?v=20261117-app-split';
import { clearExclusiveDialogs } from './selectors.js?v=20261117-app-split';

const createBranch = (/** @type {any[]} */ ...args) => invoke(AppCommands.GIT_CREATE_BRANCH, ...args);
const gitAction = (/** @type {any[]} */ ...args) => invoke(AppCommands.GIT_ACTION, ...args);
const gitBusyLabel = () => invoke(AppCommands.GIT_BUSY_LABEL);
const loadCommitFiles = () => invoke(AppCommands.GIT_LOAD_COMMIT_FILES);
const updateQueueItem = (/** @type {any[]} */ ...args) => invoke(AppCommands.LOG_UPDATE_QUEUE_ITEM, ...args);
const submitFolderCreate = () => invoke(AppCommands.NEW_SESSION_SUBMIT_FOLDER_CREATE);
const submitWorkspaceRename = () => invoke(AppCommands.NEW_SESSION_SUBMIT_WORKSPACE_RENAME);
const runSessionConfirm = () => invoke(AppCommands.SESSION_RUN_CONFIRM);
const submitSessionRename = () => invoke(AppCommands.SESSION_SUBMIT_RENAME);
const closeGitLayer = (/** @type {any} */ next = undefined) => emit(AppEvents.SHEET_CLOSE_GIT_LAYER, next);

/** Destructive confirmations for management writes share one compact dialog. */
export function startConfirmAction({ title, lead, label, run }) {
  clearExclusiveDialogs();
  state.confirmAction = { title, lead, label, run, busy: false };
  renderDialog();
}

function renderConfirmActionDialog() {
  const confirm = state.confirmAction;
  const close = () => {
    if (state.confirmAction?.busy) return;
    state.confirmAction = null;
    renderDialog();
  };
  const { layer, dialog } = dialogLayer(true, close);
  dialogHead(dialog, confirm.title, confirm.lead);
  const ok = document.createElement('button');
  ok.type = 'button';
  ok.className = 'danger-btn';
  ok.textContent = confirm.label;
  buttonBusy(ok, confirm.busy, { label: `${confirm.label}中…` });
  ok.disabled = confirm.busy;
  ok.addEventListener('click', async () => {
    if (confirm.busy) return;
    confirm.busy = true;
    renderDialog();
    await confirm.run();
    if (state.confirmAction === confirm) state.confirmAction = null;
    renderDialog();
  });
  const cancel = ghostButton('取消', close);
  cancel.disabled = confirm.busy;
  dialogFoot(dialog, [cancel, ok]);
  dialogRoot.append(layer);
}

function dialogLayer(compact, onClose = closeGitLayer) {
  const task = !compact;
  const result = createSurface(document, {
    task, variant: task ? 'task' : 'modal', family: 'dialog',
    onClose: () => { if (!navigationBusy()) onClose(); },
    onBack: task ? () => navigation.back() : null,
  });
  return { layer: result.layer, dialog: result.content };
}

function dialogHead(dialog, title, lead) {
  dialog.parentElement.querySelector('.surface-title').textContent = title;
  dialog.parentElement.setAttribute('aria-label', title);
  if (lead) dialog.append(descNode(lead, 'lead'));
}

export async function copyGitError(errorText = state.gitError) {
  const text = typeof errorText === 'string' ? errorText : state.gitError;
  await copyText(text);
}

function dialogFoot(dialog, buttons) {
  const foot = document.createElement('div');
  foot.className = 'dialog-foot';
  foot.append(...buttons);
  dialog.parentElement.append(foot);
}

function renderNamedDialog({ title, hint, field, placeholder, saveLabel, busy, onClose, onSave }) {
  const close = () => {
    if (busy) return;
    onClose();
  };
  const { layer, dialog } = dialogLayer(true, close);
  dialogHead(dialog, title, hint);
  const body = document.createElement('div');
  body.className = 'dialog-body';
  body.append(fieldInput(field, placeholder, (value) => {
    saveBtn.disabled = busy || !value.trim();
    onSave.draft(value);
  }, { label: placeholder }));
  dialog.append(body);
  const saveBtn = buttonBusy(primaryButton(saveLabel, () => onSave.submit()), busy, { label: saveLabel === '创建' ? '创建中…' : '保存中…' });
  saveBtn.disabled = busy || !String(field || '').trim();
  const cancelBtn = ghostButton('取消', close);
  cancelBtn.disabled = busy;
  dialogFoot(dialog, [cancelBtn, saveBtn]);
  dialogRoot.append(layer);
}

function renderWorkspaceRenameDialog() {
  const rename = state.workspaceRename;
  renderNamedDialog({
    title: '重命名工作区',
    hint: '',
    field: rename.value,
    placeholder: '工作区名称',
    saveLabel: '保存',
    busy: rename.busy,
    onClose: () => {
      state.workspaceRename = null;
      renderDialog();
    },
    onSave: {
      draft: (value) => { rename.value = value; },
      submit: () => submitWorkspaceRename(),
    },
  });
}

function renderFolderCreateDialog() {
  const create = state.folderCreate;
  renderNamedDialog({
    title: '新建文件夹',
    hint: '',
    field: create.value,
    placeholder: '文件夹名称',
    saveLabel: '创建',
    busy: create.busy,
    onClose: () => {
      state.folderCreate = null;
      renderDialog();
    },
    onSave: {
      draft: (value) => { create.value = value; },
      submit: () => submitFolderCreate(),
    },
  });
}

function renderSessionRenameDialog() {
  const rename = state.sessionRename;
  const close = () => {
    if (state.sessionRename?.busy) return;
    state.sessionRename = null;
    renderDialog();
  };
  const { layer, dialog } = dialogLayer(true, close);
  dialogHead(dialog, '重命名会话', '');
  const body = document.createElement('div');
  body.className = 'dialog-body';
  body.append(fieldInput(rename.value, '会话名称', (value) => {
    rename.value = value;
    saveBtn.disabled = rename.busy || !value.trim();
  }, { label: '会话名称' }));
  dialog.append(body);
  const saveBtn = buttonBusy(primaryButton('保存', () => submitSessionRename()), rename.busy, { label: '保存中…' });
  saveBtn.disabled = rename.busy || !rename.value.trim();
  const cancelBtn = ghostButton('取消', close);
  cancelBtn.disabled = rename.busy;
  dialogFoot(dialog, [cancelBtn, saveBtn]);
  dialogRoot.append(layer);
}

function renderQueueEditDialog() {
  const edit = state.queueEdit;
  const item = queuedMessages(state.sessionValues).find((candidate) => candidate.id === edit.id);
  if (!item) {
    state.queueEdit = null;
    setToast('这条消息已不在待发送队列', { tone: 'info' });
    return;
  }
  const close = () => {
    if (state.queueEdit?.busy) return;
    state.queueEdit = null;
    renderDialog();
  };
  const { layer, dialog } = dialogLayer(true, close);
  dialogHead(dialog, '编辑待发送消息', '');
  const body = document.createElement('div');
  body.className = 'dialog-body';
  const input = document.createElement('textarea');
  input.className = 'paste queue-edit-input';
  input.rows = 4;
  input.value = edit.value;
  input.placeholder = '消息内容';
  input.setAttribute('aria-label', '待发送消息内容');
  input.disabled = edit.busy;
  body.append(input);
  dialog.append(body);
  const save = buttonBusy(primaryButton('保存修改', async () => {
    if (edit.busy || !edit.value.trim()) return;
    edit.busy = true;
    renderDialog();
    const saved = await updateQueueItem(item, 'edit', edit.value);
    if (state.queueEdit !== edit) return;
    if (saved) state.queueEdit = null;
    else edit.busy = false;
    renderDialog();
  }), edit.busy, { label: '保存中…' });
  save.disabled = edit.busy || !edit.value.trim();
  input.addEventListener('input', () => {
    edit.value = input.value;
    save.disabled = edit.busy || !input.value.trim();
  });
  const cancel = ghostButton('取消', close);
  cancel.disabled = edit.busy;
  dialogFoot(dialog, [cancel, save]);
  dialogRoot.append(layer);
}

/** @param {any} confirm */
function sessionConfirmCopy(confirm) {
  const isDelete = confirm.kind === 'delete';
  const isWorkspace = confirm.kind === 'workspace-delete';
  const isArchiveActive = confirm.kind === 'archive'
    && Array.isArray(confirm.acknowledgedActivity)
    && confirm.acknowledgedActivity.length > 0;
  if (isWorkspace) {
    return {
      title: `移除工作区「${confirm.title}」？`,
      desc: '仅从列表移除，保留本地目录。',
      okLabel: '移除',
      busyLabel: '移除中…',
      danger: true,
      isArchiveActive: false,
    };
  }
  if (isDelete) {
    return {
      title: `删除「${confirm.title}」？`,
      desc: state.transport === 'cloud' ? '永久删除此云端会话，不可恢复。' : '永久删除此会话，不可恢复。',
      okLabel: '删除',
      busyLabel: '删除中…',
      danger: true,
      isArchiveActive: false,
    };
  }
  if (isArchiveActive) {
    return {
      title: `停止并归档「${confirm.title}」？`,
      desc: ARCHIVE_ACTIVE_CONFIRM_DESC,
      okLabel: '停止并归档',
      busyLabel: '停止并归档中…',
      danger: true,
      isArchiveActive: true,
    };
  }
  return {
    title: `归档「${confirm.title}」？`,
    desc: '移入「已归档会话」，可随时恢复。',
    okLabel: '归档',
    busyLabel: '归档中…',
    danger: false,
    isArchiveActive: false,
  };
}

function renderSessionConfirmDialog() {
  const confirm = state.sessionConfirm;
  const close = () => {
    if (state.sessionConfirm?.busy) return;
    state.sessionConfirm = null;
    renderDialog();
  };
  const { layer, dialog } = dialogLayer(true, close);
  const copy = sessionConfirmCopy(confirm);
  dialogHead(dialog, copy.title, copy.desc);
  if (copy.isArchiveActive) {
    const list = document.createElement('ul');
    list.className = 'dialog-list';
    list.setAttribute('aria-label', '将受影响的工作');
    for (const entry of confirm.acknowledgedActivity) {
      const li = document.createElement('li');
      li.textContent = formatArchiveActivityLine(entry);
      list.append(li);
    }
    dialog.append(list);
  }
  if (confirm.error) dialog.append(errorNode(confirm.error));
  const cancelBtn = ghostButton('取消', close);
  cancelBtn.disabled = confirm.busy;
  const okBtn = document.createElement('button');
  okBtn.type = 'button';
  okBtn.className = copy.danger ? 'danger-btn' : 'primary-btn';
  okBtn.textContent = copy.okLabel;
  buttonBusy(okBtn, confirm.busy, { label: copy.busyLabel });
  okBtn.disabled = confirm.busy || Boolean(confirm.permanentError);
  okBtn.addEventListener('click', () => runSessionConfirm());
  dialogFoot(dialog, [cancelBtn, okBtn]);
  dialogRoot.append(layer);
}

function commitLabel() {
  if (state.pendingStacked === 'commit_push_pr') return '提交、推送并创建 PR';
  return state.pendingStacked === 'commit_push' ? '提交并推送' : '提交';
}

/**
 * @param {HTMLElement} body
 * @param {HTMLButtonElement} submit
 * @param {import('../git/bridge.js').CommitListing} files
 */
function appendCommitSelection(body, submit, files) {
  const locked = state.gitBusy || files.loading || Boolean(state.gitRetry);
  const bar = document.createElement('div');
  bar.className = 'commit-selection';
  const summary = descNode('', 'field-label');
  const refresh = ghostButton('刷新变更', () => {
    void loadCommitFiles();
    renderDialog();
  }, { disabled: locked });
  bar.append(summary, refresh);
  body.append(bar);
  if (files.error) body.append(errorNode(files.error));
  else if (!files.loading && !files.entries.length) body.append(descNode('没有可提交的变更。'));
  const update = () => {
    summary.textContent = files.loading ? '正在读取变更…' : `已选 ${files.selected.size} / ${files.entries.length} 个文件`;
    submit.disabled = state.gitBusy || (!state.gitRetry && (files.loading || Boolean(files.error) || !files.selected.size));
  };
  for (const entry of files.entries) {
    const row = document.createElement('label');
    row.className = 'file-choice';
    const input = document.createElement('input');
    input.type = 'checkbox';
    input.checked = files.selected.has(entry.path);
    input.disabled = locked;
    input.addEventListener('change', () => {
      if (input.checked) files.selected.add(entry.path);
      else files.selected.delete(entry.path);
      update();
    });
    row.append(input, document.createTextNode(entry.path));
    body.append(row);
  }
  update();
}

function renderCommitDialog() {
  if (!state.commitFiles) void loadCommitFiles();
  const { layer, dialog } = dialogLayer(false);
  dialogHead(dialog, '提交更改', '包含未暂存改动');
  const body = document.createElement('div');
  body.className = 'dialog-body';
  const card = document.createElement('div');
  card.className = 'commit-card';
  const refRow = document.createElement('div');
  refRow.className = 'ref-row';
  const refLabel = document.createElement('span');
  refLabel.className = 'row-desc';
  refLabel.textContent = '分支';
  const refName = document.createElement('b');
  refName.textContent = state.commitFiles?.review?.branch ?? state.gitStatus.refName ?? '—';
  refRow.append(refLabel, refName);
  if (state.gitStatus.isDefaultRef) {
    const warn = document.createElement('span');
    warn.className = 'warn';
    warn.textContent = '默认分支';
    refRow.append(warn);
  }
  card.append(refRow);
  body.append(card);
  const messageField = labeledFieldNode({
    label: '提交信息（可选）',
    value: state.commitMessage,
    placeholder: '留空则自动生成',
    onInput: (/** @type {string} */ value) => {
      state.commitMessage = value;
    },
    disabled: state.gitBusy || Boolean(state.gitRetry),
  });
  body.append(...messageField.nodes);
  const onBranch = document.createElement('label');
  onBranch.className = 'row-desc file-choice';
  const check = document.createElement('input');
  check.type = 'checkbox';
  check.checked = state.commitOnNewBranch;
  check.disabled = state.gitBusy || Boolean(state.gitRetry);
  check.addEventListener('change', () => {
    state.commitOnNewBranch = check.checked;
  });
  onBranch.append(check, document.createTextNode(' 在新分支提交'));
  body.append(onBranch);
  const files = state.commitFiles;
  const submit = primaryButton(state.gitRetry ? '继续未完成操作' : commitLabel(),
    () => gitAction('gitCommit', state.gitRetry ? { retry: true } : { message: state.commitMessage }));
  submit.dataset.gitFeedback = '';
  buttonBusy(submit, state.gitBusy || files?.loading, { label: state.gitBusy ? gitBusyLabel() : '加载中…' });
  appendCommitSelection(body, submit, files);
  dialog.append(body);
  dialogFoot(dialog, [ghostButton('取消', closeGitLayer, { disabled: state.gitBusy }), submit]);
  dialogRoot.append(layer);
}

export function renderDialog() {
  scheduleNavigation();
  preserveSurfaceInput(dialogRoot);
  clearButtonBusy(dialogRoot);
  dialogRoot.replaceChildren();
  if (state.sessionConfirm) {
    renderSessionConfirmDialog();
    return;
  }
  if (state.confirmAction) {
    renderConfirmActionDialog();
    return;
  }
  if (state.workspaceRename) {
    renderWorkspaceRenameDialog();
    return;
  }
  if (state.folderCreate) {
    renderFolderCreateDialog();
    return;
  }
  if (state.sessionRename) {
    renderSessionRenameDialog();
    return;
  }
  if (state.queueEdit) {
    renderQueueEditDialog();
    if (state.queueEdit) return;
  }
  const kind = state.gitDialog;
  if (!['commit', 'create-branch', 'confirm', 'publish'].includes(kind)) return;
  if (kind === 'commit') return renderCommitDialog();
  if (kind === 'create-branch') {
    const { layer, dialog } = dialogLayer(true);
    dialogHead(dialog, '新建并切换分支', '基于当前 HEAD 创建');
    const body = document.createElement('div');
    body.className = 'dialog-body';
    const branchField = labeledFieldNode({
      label: '分支名',
      value: state.newBranchName,
      placeholder: '例如 feature/git-branch-switcher',
      onInput: (value) => {
        state.newBranchName = value;
        createBtn.disabled = !value.trim();
      },
      disabled: state.gitBusy || Boolean(state.gitRetry),
    });
    body.append(...branchField.nodes);
    dialog.append(body);
    const createBtn = buttonBusy(primaryButton('新建分支', () => createBranch()), state.gitBusy, { label: gitBusyLabel() });
    createBtn.dataset.gitFeedback = '';
    createBtn.disabled = state.gitBusy || !state.newBranchName.trim();
    dialogFoot(dialog, [ghostButton('取消', closeGitLayer), createBtn]);
    dialogRoot.append(layer);
    return;
  }
  if (kind === 'publish') {
    const { layer, dialog } = dialogLayer(false);
    dialogHead(dialog, '发布仓库', '发布至 GitHub 或关联远程仓库');
    const body = document.createElement('div');
    body.className = 'dialog-body';
    const publishNameField = labeledFieldNode({
      label: '仓库名',
      value: state.publishName,
      placeholder: '留空则用目录名',
      onInput: (value) => {
        state.publishName = value;
      },
    });
    body.append(...publishNameField.nodes);
    const publishRemoteField = labeledFieldNode({
      label: '已有远程地址（可选）',
      value: state.publishRemoteUrl,
      placeholder: 'https://… 或 git@…',
      onInput: (value) => { state.publishRemoteUrl = value; },
    });
    body.append(...publishRemoteField.nodes);
    const visibility = document.createElement('div'); visibility.className = 'effort-segment';
    for (const [value, label] of [['private', '私有'], ['public', '公开']]) {
      const choice = ghostButton(label, () => {
        state.publishVisibility = value;
        for (const button of visibility.children) button.setAttribute('aria-pressed', String(button.dataset.value === value));
      });
      choice.dataset.value = value; choice.setAttribute('aria-pressed', String(state.publishVisibility === value));
      visibility.append(choice);
    }
    body.append(visibility);
    dialog.append(body);
    const publish = primaryButton('发布仓库', () => {
      gitAction('gitPublishRepository', { input: { name: state.publishName, visibility: state.publishVisibility, remoteUrl: state.publishRemoteUrl } });
    });
    publish.disabled = state.gitBusy;
    publish.dataset.gitFeedback = '';
    buttonBusy(publish, state.gitBusy, { label: gitBusyLabel() });
    dialogFoot(dialog, [
      ghostButton('取消', closeGitLayer),
      publish,
    ]);
    dialogRoot.append(layer);
    return;
  }
  const { layer, dialog } = dialogLayer(true);
  const isPr = state.gitConfirmAction === 'gitCreateChangeRequest';
  dialogHead(
    dialog,
    isPr ? '从默认分支推送并创建 PR？' : '推送到默认分支？',
    `将作用于「${state.gitStatus.refName ?? ''}」，也可先新建功能分支。`,
  );
  dialogFoot(dialog, [
    ghostButton('取消', closeGitLayer),
    ghostButton('新建功能分支', () => {
      state.gitDialog = 'create-branch';
      renderDialog();
    }),
    primaryButton(isPr ? '推送并创建 PR' : `推送到 ${state.gitStatus.refName ?? ''}`, () => {
      const name = state.gitConfirmAction;
      const extra = state.gitConfirmExtra;
      state.gitConfirmAction = '';
      state.gitConfirmExtra = {};
      state.gitDialog = 'menu';
      renderDialog();
      if (name) gitAction(name, extra);
    }),
  ]);
  dialogRoot.append(layer);
}

export function renderLightbox() {
  scheduleNavigation();
  lightboxRoot.replaceChildren();
  if (!state.lightbox) return;
  const layer = document.createElement('div');
  layer.className = 'lightbox-layer';
  layer.setAttribute('role', 'dialog');
  layer.setAttribute('aria-modal', 'true');
  layer.setAttribute('aria-label', '图片预览');
  layer.tabIndex = -1;
  const mask = document.createElement('button');
  mask.type = 'button';
  mask.className = 'lightbox-mask';
  mask.setAttribute('aria-label', '关闭');
  const img = document.createElement('img');
  img.src = `data:${state.lightbox.mediaType};base64,${state.lightbox.data}`;
  img.alt = '图片预览';
  const close = document.createElement('button');
  close.type = 'button';
  close.className = 'lightbox-close';
  close.setAttribute('aria-label', '关闭');
  close.textContent = '×';
  const dismiss = () => {
    state.lightbox = null;
    renderLightbox();
  };
  mask.addEventListener('click', dismiss);
  close.addEventListener('click', dismiss);
  layer.append(mask, img, close);
  lightboxRoot.append(layer);
}
