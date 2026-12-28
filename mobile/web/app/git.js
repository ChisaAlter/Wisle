import { resolveGitQuick } from '../git/quick.js';
import { buttonBusy } from '../ui/button-busy.js?v=20261021-button-feedback';
import { gitCall } from '../host/backend.js';
import { parseVcsStatus, parseBranchList } from '../git/vcs-parse.js';
import { sessionOwner } from '../ui/session-owner.js?v=20260906-interaction';
import { gitTunnelAction, gitCommitListing, reviewedCommitPayload } from '../git/bridge.js';
import { runStackedGit } from '../git/stack.js?v=20260906-interaction';
import { openPullRequest, operationError, renderToast, setToast, showBanner, toastTimer } from './chrome.js?v=20261117-app-split';
import { gitPill, phone, state } from './context.js?v=20261117-app-split';
import { AppEvents, emit } from './events.js?v=20261117-app-split';

const copyGitError = (/** @type {any} */ text = undefined) => emit(AppEvents.DIALOG_COPY_GIT_ERROR, text);
const renderDialog = () => emit(AppEvents.RENDER_DIALOG);
const renderHeader = () => emit(AppEvents.RENDER_HEADER);
const renderSheet = () => emit(AppEvents.RENDER_SHEET);
function renderGitControls() {
  if (state.workspaceOpen) emit(AppEvents.RENDER_WORKSPACE);
  else if (state.settingsOpen) emit(AppEvents.RENDER_SETTINGS);
}

// —— Git / 工作区（M5）—— //

export function currentQuick() {
  if (state.gitAuthError) {
    return { label: 'Git', disabled: true, kind: 'show_hint', action: null, hint: state.gitAuthError };
  }
  if (state.gitStatus.isRepo === false) {
    return { label: '初始化 Git', disabled: state.gitBusy, kind: 'run_init', action: null, hint: '' };
  }
  // Keep the resting caption while pending so feedback cannot resize it.
  return resolveGitQuick(state.gitStatus, false);
}

export function gitBusyLabel() {
  /** @type {Record<string, string>} */
  const labels = {
    commit: '提交中…', push: '推送中…', pull: '拉取中…', init: '初始化中…',
    'create-branch': '创建分支中…', 'switch-branch': '切换分支中…',
    publish: '发布中…', 'create-change-request': '创建 PR 中…',
  };
  return labels[state.gitProgress] || 'Git 操作进行中…';
}

function refreshGitButtonFeedback() {
  for (const button of phone.querySelectorAll('[data-git-feedback]')) {
    buttonBusy(button, state.gitBusy, { label: gitBusyLabel() });
  }
}

/** @param {any} client @param {string} cwd @param {() => boolean} current */
async function refreshPullRequest(client, cwd, current) {
  try {
    const result = await gitCall(client, 'git-pull-request', cwd, {});
    const pr = result?.pr || result;
    if (current() && (pr?.url || pr?.state)) {
      state.gitStatus.pr = { state: pr.state || null, number: pr.number ?? null, url: pr.url || null };
    }
  } catch (error) {
    console.warn('[mobile/web/app/git.js] pull request status load failed', error instanceof Error ? error.message : (state.transport === 'cloud' ? '云端服务无响应' : '桌面端无响应'));
    if (current()) showBanner('Git 状态已加载，PR 不可用。');
  }
}

function refreshAfterGitChange() {
  // Retain the chosen base and expanded paths. Replacing the pane also makes
  // any diff request started before the mutation stale.
  if (state.diffPane) {
    state.diffPane = { ...state.diffPane, loaded: false, loading: false, view: null, error: '' };
  }
  return refreshGit();
}

export async function refreshGit() {
  const { client, owns } = sessionOwner(state);
  const cwd = state.cwd;
  if (!cwd || !client) return;
  const request = ++state.gitStatusRequest;
  const current = () => owns() && state.cwd === cwd && state.gitStatusRequest === request;
  try {
    const status = await gitCall(client, 'git-status', cwd, {});
    if (!current()) return;
    if (typeof status?.isRepo !== 'boolean') throw new Error('当前文件夹 Git 状态不可用，请确认是 Git 仓库后重试。');
    state.gitAuthError = '';
    state.gitStatus = parseVcsStatus(status);
    if (status.isRepo && status.supportsRemoteActions !== false && status.hasRemote !== false) await refreshPullRequest(client, cwd, current);
  } catch (error) {
    if (!current()) return;
    state.gitAuthError = error instanceof Error ? error.message : '无法读取 Git 状态，请刷新后重试。';
    state.gitStatus = parseVcsStatus(null);
  }
  if (!current()) return;
  renderHeader();
  renderGitControls();
}

/** @param {string} name @param {Record<string, any>} [extra] */
export async function gitAction(name, extra = {}) {
  if (!state.cwd || state.gitBusy) return false;
  const owner = sessionOwner(state);
  const cwd = state.cwd;
  const current = () => owner.owns() && state.cwd === cwd;
  const retry = extra.retry === true ? state.gitRetry : null;
  if (retry && (retry.cwd !== cwd || retry.client !== owner.client)) return;
  state.gitBusy = true;
  state.gitProgress = gitTunnelAction(name).replace('git-', '');
  state.gitPendingRef = name === 'gitSwitchBranch' ? extra.ref || '' : '';
  state.gitProgressDismissed = false;
  state.gitToast = '';
  clearTimeout(toastTimer);
  state.gitError = '';
  renderToast();
  renderGitControls();
  renderSheet();
  renderDialog();
  let stacked = '';
  /** @type {Record<string, any>} */
  let payload = {};
  let succeeded = false;
  try {
    const action = gitTunnelAction(name);
    const request = prepareGitAction(action, extra, retry);
    stacked = request.stacked;
    payload = request.payload;
    if (stacked && stacked !== 'commit') {
      await runStackedGit(
        (/** @type {string} */ step, /** @type {object} */ body) => {
          if (!current()) throw new Error('会话或文件夹已切换，剩余操作已停止。');
          return gitCall(owner.client, step, cwd,
            step === 'git-commit' ? payload : step === 'git-create-branch' ? { name: payload.name } : body || {});
        },
        stacked,
        {},
        { completed: request.completed, onProgress: (/** @type {string} */ step) => {
          if (current()) {
            state.gitProgress = step.replace('git-', '');
            refreshGitButtonFeedback();
            renderToast();
          }
        } },
      );
    } else {
      await gitCall(owner.client, action, cwd, payload);
    }
    if (!current()) return;
    state.pendingStacked = '';
    state.gitRetry = null;
    if (action === 'git-commit') state.commitMessage = '';
    state.gitProgress = '';
    state.commitFiles = null;
    state.gitDialog = '';
    state.gitConfirmAction = '';
    state.gitConfirmExtra = {};
    state.commitOnNewBranch = false;
    renderSheet();
    renderDialog();
    state.gitBusy = false;
    setToast('已完成', { tone: 'success' });
    succeeded = true;
    await refreshAfterGitChange();
  } catch (error) {
    if (!current()) return;
    const partial = reportGitFailure(error, name, extra, { action: stacked, payload, cwd, client: owner.client });
    // A successful commit still changes the tree if a later push fails.
    if (partial) await refreshAfterGitChange();
  }
  if (!current()) return;
  renderSheet(); renderDialog();
  renderToast();
  if (!succeeded) renderGitControls();
  return succeeded;
}

/** @param {string} action @param {Record<string, any>} extra @param {Record<string, any> | null} retry */
function prepareGitAction(action, extra, retry) {
  if (retry) return { stacked: retry.action, payload: retry.payload, completed: retry.completed };
  if (action !== 'git-commit') return { stacked: extra.stacked || '', payload: extra, completed: [] };
  const payload = reviewedCommitPayload(state.commitFiles, extra.message || state.commitMessage,
    extra.featureBranch === true || state.commitOnNewBranch);
  return { stacked: extra.stacked || state.pendingStacked || 'commit', payload, completed: [] };
}

/** @type {Record<string, string>} */
const GIT_STEP_LABELS = {
  'git-commit': '提交',
  'git-push': '推送',
  'git-pull': '拉取',
  'git-init': '初始化 Git',
  'git-create-branch': '新建分支',
  'git-switch-branch': '切换分支',
  'git-publish': '发布仓库',
  'git-create-change-request': '创建 PR',
};

/** @param {unknown} error @param {string} name @param {object} extra @param {object} resume */
function reportGitFailure(error, name, extra, resume) {
  state.gitBusy = false;
  state.gitProgress = '';
  state.gitError = error instanceof Error ? error.message : 'Git 操作失败，请重试';
  const done = error && typeof error === 'object' && 'completedSteps' in error ? error.completedSteps : null;
  const partial = Array.isArray(done) && done.length > 0;
  if (partial) {
    state.gitRetry = { ...resume, completed: done };
    console.warn('[mobile/web/app/git.js] git operation failed after partial completion', done.map((step) => GIT_STEP_LABELS[step] || step.replace('git-', '')).join('、'), state.gitError);
    state.gitError = '已完成部分 Git 步骤，后续操作失败，请重试。';
  }
  const errorText = state.gitError;
  if (name === 'gitCommit' && !state.gitRetry && state.commitFiles) {
    state.commitFiles.error = errorText;
  } else {
    operationError(errorText, () => gitAction(name, state.gitRetry ? { retry: true } : extra), [{ label: '复制错误', onClick: () => copyGitError(errorText) }]);
  }
  return partial;
}

/** @param {string} name @param {object} [extra] */
export function maybeConfirm(name, extra = {}) {
  if (name === 'gitCreateChangeRequest') extra = { stacked: 'create_pr', ...extra };
  if (state.gitStatus.isDefaultRef && (name === 'gitPush' || name === 'gitCreateChangeRequest')) {
    state.gitConfirmAction = name;
    state.gitConfirmExtra = extra;
    state.gitDialog = 'confirm';
    renderSheet();
    renderDialog();
  } else {
    gitAction(name, extra);
  }
}

export function runGitPrimary() {
  const quick = currentQuick();
  if (state.gitBusy) return;
  if (quick.disabled) {
    setToast(quick.hint);
    return;
  }
  if (quick.kind === 'run_init') {
    gitAction('gitInit');
    return;
  }
  if (quick.kind === 'run_pull') {
    gitAction('gitPull');
    return;
  }
  if (quick.action === 'commit' || quick.action === 'commit_push' || quick.action === 'commit_push_pr') {
    state.pendingStacked = quick.action;
    state.commitFiles = null;
    state.gitDialog = 'commit';
    renderDialog();
    return;
  }
  if (quick.action === 'push') {
    maybeConfirm('gitPush');
    return;
  }
  if (quick.action === 'create_pr') {
    maybeConfirm('gitCreateChangeRequest', { stacked: 'create_pr' });
    return;
  }
  if (quick.kind === 'open_publish') {
    state.gitDialog = 'publish';
    renderSheet();
    renderDialog();
    return;
  }
  if (quick.kind === 'open_pr') {
    openPullRequest();
    return;
  }
  setToast(quick.hint);
}

export async function loadBranches() {
  if (!state.cwd) return;
  const owner = sessionOwner(state);
  const request = ++state.branchRequest;
  state.gitDialog = 'branch';
  state.branchLoading = true;
  state.gitError = '';
  renderSheet();
  try {
    const result = await gitCall(owner.client, 'git-branch-list', state.cwd, {});
    if (!owner.owns() || request !== state.branchRequest || state.gitDialog !== 'branch') return;
    state.branches = parseBranchList(result);
    state.branchLoading = false;
    renderSheet();
  } catch (error) {
    if (!owner.owns() || request !== state.branchRequest || state.gitDialog !== 'branch') return;
    state.branchLoading = false;
    state.gitError = error instanceof Error ? error.message : '无法列出分支，请刷新后重试。';
    const errorText = state.gitError;
    operationError(errorText, loadBranches, [{ label: '复制错误', onClick: () => copyGitError(errorText) }]);
    renderSheet();
  }
}

/** @param {string} ref */
export function switchBranch(ref) {
  gitAction('gitSwitchBranch', { ref });
}

export async function createBranch() {
  if (state.gitRetry?.action.startsWith('create_branch_')) {
    await gitAction('gitCreateBranch', { retry: true });
    return;
  }
  const name = state.newBranchName.trim();
  if (!name) return;
  const continuation = state.gitConfirmAction;
  const stacked = continuation === 'gitCreateChangeRequest' ? 'create_branch_pr' : continuation === 'gitPush' ? 'create_branch_push' : '';
  await gitAction('gitCreateBranch', { name, ...(stacked ? { stacked } : {}) });
}

export async function loadCommitFiles() {
  const owner = sessionOwner(state);
  const cwd = state.cwd;
  const previous = state.commitFiles;
  const files = { entries: [], selected: new Set(), ...previous, loading: true, error: '' };
  state.commitFiles = files;
  const current = () => owner.owns() && cwd === state.cwd && state.commitFiles === files;
  try {
    const result = await gitCall(owner.client, 'git-status-entries', cwd, { includeReview: true });
    if (!current()) return;
    state.commitFiles = gitCommitListing(result, previous?.entries.length ? previous.selected : null);
  } catch (error) {
    if (!current()) return;
    files.error = error instanceof Error ? error.message : '读取更改失败，请刷新重试。';
  }
  files.loading = false;
  if (state.gitDialog === 'commit') renderDialog();
}

export function gitCapsuleNode() {
  const quick = currentQuick();
  const capsule = document.createElement('div');
  capsule.className = 'git-capsule';
  const branch = document.createElement('button');
  branch.type = 'button';
  branch.className = 'cap-branch';
  branch.disabled = state.gitBusy;
  const branchLabel = document.createElement('span');
  branchLabel.textContent = state.gitStatus.refName ?? '—';
  branch.append(branchLabel, document.createTextNode(' ▾'));
  branch.addEventListener('click', () => loadBranches());
  const primary = document.createElement('button');
  primary.type = 'button';
  primary.className = 'cap-primary';
  primary.disabled = quick.disabled || state.gitBusy;
  const primaryLabel = document.createElement('span');
  primaryLabel.textContent = quick.label;
  primary.append(primaryLabel);
  primary.dataset.gitFeedback = '';
  buttonBusy(primary, state.gitBusy, { label: gitBusyLabel() });
  primary.addEventListener('click', () => runGitPrimary());
  const menu = document.createElement('button');
  menu.type = 'button';
  menu.className = 'cap-menu';
  menu.disabled = state.gitBusy;
  menu.setAttribute('aria-label', 'Git 操作');
  menu.textContent = '▾';
  menu.addEventListener('click', () => {
    state.gitDialog = 'menu';
    renderSheet();
  });
  const dividerA = document.createElement('span');
  dividerA.className = 'divider';
  const dividerB = document.createElement('span');
  dividerB.className = 'divider';
  if (state.gitStatus.isRepo) capsule.append(branch, dividerA, primary, dividerB, menu);
  else capsule.append(primary);
  return capsule;
}

gitPill.addEventListener('click', () => {
  // Scheme A two-line topbar center opens the dedicated Workspace overlay
  // (where the Git capsule, Changes, Files, Terminal & Automation live).
  emit(AppEvents.WORKSPACE_OPEN);
});
