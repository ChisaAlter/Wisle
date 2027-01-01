import { workspaceChoices, presetChoices, browseStartPath, workspaceIdFromCreate } from '../host/catalog.js';
import { hostCall } from '../host/backend.js';
import { sessionOwner } from '../ui/session-owner.js?v=20260906-interaction';
import { operationError, setToast, showBanner } from './chrome.js?v=20261117-app-split';
import { state } from './context.js?v=20261117-app-split';
import { AppCommands, AppEvents, emit, invoke } from './events.js?v=20261117-app-split';
import { clearExclusiveDialogs, isCloudViewer } from './selectors.js?v=20261117-app-split';
// @ts-expect-error -- browser cache-busting query string
import { ensurePresetCatalogLoaded, newSessionPresetExtra } from './preset-mode.js?v=20270101-preset-mode';

const renderComposer = (/** @type {any} */ opts = undefined) => emit(AppEvents.RENDER_COMPOSER, opts);
const openSession = (/** @type {any} */ sessionId = undefined, /** @type {any} */ opts = undefined) => invoke(AppCommands.SESSION_OPEN, sessionId, opts);
const runReconnectResync = () => invoke(AppCommands.CONNECT_RESYNC);
const renderDialog = () => emit(AppEvents.RENDER_DIALOG);
const renderSessions = () => emit(AppEvents.RENDER_SESSIONS);
const renderHeader = () => emit(AppEvents.RENDER_HEADER);
const renderApproval = () => emit(AppEvents.RENDER_APPROVAL);
const renderLog = (/** @type {any} */ opts = undefined) => emit(AppEvents.RENDER_LOG, opts);
const renderSheet = () => emit(AppEvents.RENDER_SHEET);
const setDrawerOpen = (/** @type {any} */ open = undefined) => emit(AppEvents.DRAWER_SET_OPEN, open);
const refreshHostCatalog = () => invoke(AppCommands.SESSION_REFRESH_CATALOG);

// —— 新会话：已有工作区 / 无目录 / 浏览本机目录 —— //

export function updateNewSession(patch) {
  if (!state.newSession) return;
  Object.assign(state.newSession, patch);
  if (patch.error) {
    const task = state.newSession;
    const retry = task.createdSessionId ? retryCreatedSession : task.retry;
    operationError(patch.error, retry ? () => {
      state.newSession = task;
      renderSheet();
      return retry();
    } : null);
  }
  renderSheet();
}

export function startNewSessionChooser() {
  if (isCloudViewer()) return showBanner('你在当前工作区仅有查看权限。');
  state.pickerSheet = '';
  state.pickerPage = '';
  state.history = null;
  state.sessionMenu = '';
  state.workspaceMenu = '';
  state.subagentSheet = false;
  state.approvalInboxOpen = false;
  state.attachOpen = false;
  state.gitDialog = '';
  setDrawerOpen(false);
  const { choices, noFolder } = workspaceChoices(state.workspaces);
  state.newSession = {
    step: 'workspace',
    loading: false,
    error: '',
    workspaces: [
      noFolder,
      ...choices,
      { id: '__browse__', name: state.transport === 'cloud' ? '浏览云端文件夹…' : '浏览电脑文件夹…', cwd: '', browse: true },
    ],
    browse: null,
    presets: presetChoices(state.presetCatalog?.roster),
    presetRoster: null,
    chatValue: undefined,
    chatSwitchSupported: true,
    selectedPresetId: '',
    workspace: null,
  };
  renderSheet();
  const client = state.chisacode?.client || state.cloud?.client;
  const session = state.newSession;
  if (!client) return;
  void ensurePresetCatalogLoaded({ force: true }).then((/** @type {any} */ catalog) => {
    if (state.newSession !== session || !catalog) return;
    updateNewSession({
      presets: presetChoices(catalog.roster),
      presetRoster: catalog.roster,
      chatValue: catalog.chatValue,
      chatSwitchSupported: catalog.chatSwitchSupported,
    });
  });
}

export async function createWorkspaceSession(workspaceId, extra = {}) {
  const client = state.chisacode?.client || state.cloud?.client;
  if (!client) return;
  try {
    const created = await hostCall(client, 'session.create', {
      ...(workspaceId ? { workspaceId } : {}),
      ...extra,
    });
    const sessionId = created.sessionId;
    await refreshHostCatalog();
    renderSessions();
    if (sessionId) await openSession(sessionId);
  } catch (error) {
    console.warn('[mobile/web/app/new-session.js] create session failed', error?.message || (state.transport === 'cloud' ? '云端服务无响应' : '桌面端无响应'));
    showBanner('无法创建会话，请重试。');
  }
}

async function finishNewSession(owner, task, created) {
  if (!owner.owns() || state.newSession !== task) return;
  task.createdSessionId = created.sessionId;
  await refreshHostCatalog();
  if (!owner.owns() || state.newSession !== task) return;
  state.newSession = null;
  renderSheet(); renderSessions();
  if (task.createdSessionId) await openSession(task.createdSessionId);
}

export async function retryCreatedSession() {
  const owner = sessionOwner(state);
  const task = state.newSession;
  if (!task?.createdSessionId || task.creating) return;
  updateNewSession({ creating: true, loading: true, error: '' });
  try { await finishNewSession(owner, task, { sessionId: task.createdSessionId }); }
  catch (error) {
    if (owner.owns() && state.newSession === task) updateNewSession({ creating: false, loading: false, error: error.message });
  }
}

export async function chooseNewSessionWorkspace(workspace, options = {}) {
  if (workspace?.browse) {
    await openDirectoryBrowse();
    return;
  }
  if (state.newSession?.creating) return;
  const owner = sessionOwner(state);
  state.newSession.retry = () => chooseNewSessionWorkspace(workspace, options);
  updateNewSession({ creating: true, loading: true, error: '' });
  const task = state.newSession;
  const extra = !workspace?.id && workspace?.cwd ? { cwd: workspace.cwd } : {};
  try {
    const created = await hostCall(owner.client, 'session.create', { ...(workspace?.id ? { workspaceId: workspace.id } : {}), ...extra, ...options });
    await finishNewSession(owner, task, created);
  } catch (error) {
    if (!owner.owns() || state.newSession !== task) return;
    updateNewSession({ creating: false, loading: false, error: error?.message || '无法创建会话，请重试。' });
  }
}

export async function openDirectoryBrowse() {
  const client = state.chisacode?.client || state.cloud?.client;
  if (!client) return;
  state.newSession.retry = openDirectoryBrowse;
  if (state.newSession?.browse) {
    updateNewSession({ step: 'browse', loading: false, error: '' });
    return;
  }
  updateNewSession({ step: 'browse', loading: true, error: '', browse: null });
  const session = state.newSession;
  const start = browseStartPath(state.workspaces);
  try {
    const listed = await hostCall(client, 'host.listDirectory', start ? { path: start } : {});
    if (state.newSession !== session) return;
    updateNewSession({ loading: false, browse: listed });
  } catch (error) {
    if (state.newSession !== session) return;
    updateNewSession({ loading: false, error: error?.message || (state.transport === 'cloud' ? '云端服务无响应' : '桌面端无响应') });
  }
}

export async function browseDirectory(path) {
  const client = state.chisacode?.client || state.cloud?.client;
  if (!client || !state.newSession) return;
  state.newSession.retry = () => browseDirectory(path);
  updateNewSession({ loading: true, error: '' });
  const session = state.newSession;
  const request = session.browseRequest = (session.browseRequest || 0) + 1;
  try {
    const listed = await hostCall(client, 'host.listDirectory', { path });
    if (state.newSession !== session || session.browseRequest !== request) return;
    updateNewSession({ loading: false, browse: listed });
  } catch (error) {
    if (state.newSession !== session || session.browseRequest !== request) return;
    updateNewSession({ loading: false, error: error?.message || (state.transport === 'cloud' ? '云端服务无响应' : '桌面端无响应') });
  }
}

export async function createBrowsedWorkspace() {
  const client = state.chisacode?.client || state.cloud?.client;
  const path = state.newSession?.browse?.path;
  if (!client || !path || state.newSession.creating) return;
  const owner = sessionOwner(state);
  state.newSession.retry = createBrowsedWorkspace;
  updateNewSession({ loading: true, creating: true, error: '' });
  const active = state.newSession;
  try {
    const cachedWorkspaceId = active.createdWorkspacePath === path ? active.createdWorkspaceId : null;
    const created = cachedWorkspaceId ? null : await hostCall(client, 'workspace.create', { path });
    if (!owner.owns() || state.newSession !== active) return;
    const workspaceId = cachedWorkspaceId || workspaceIdFromCreate(created);
    if (!workspaceId) throw new Error('无法创建工作区，请重试。');
    active.createdWorkspaceId = workspaceId;
    active.createdWorkspacePath = path;
    const session = await hostCall(client, 'session.create', { workspaceId, ...newSessionPresetExtra(active) });
    await finishNewSession(owner, active, session);
  } catch (error) {
    if (state.newSession !== active) return;
    updateNewSession({ loading: false, creating: false, error: error?.message || (state.transport === 'cloud' ? '云端服务无响应' : '桌面端无响应') });
  }
}

export function startFolderCreate() {
  if (!state.newSession?.browse?.path) return;
  clearExclusiveDialogs();
  state.folderCreate = { value: '', busy: false, error: '' };
  renderDialog();
}

export async function submitFolderCreate() {
  const create = state.folderCreate;
  const client = state.chisacode?.client || state.cloud?.client;
  const path = state.newSession?.browse?.path;
  const task = state.newSession;
  if (!create || create.busy || !client || !path) return;
  const name = create.value.trim();
  if (!name) return;
  create.busy = true;
  create.error = '';
  renderDialog();
  try {
    const created = await hostCall(client, 'host.createDirectory', { path, name });
    if (state.folderCreate !== create) return;
    state.folderCreate = null;
    renderDialog();
    await browseDirectory(created.path || path);
  } catch (error) {
    if (state.folderCreate !== create) return;
    create.busy = false;
    create.error = error?.message || '无法创建文件夹，请检查名称后重试。';
    operationError(create.error, () => {
      state.newSession = task;
      state.folderCreate = create;
      renderSheet();
      renderDialog();
      return submitFolderCreate();
    });
    renderDialog();
  }
}

export function clearSessionView(sessionId) {
  if (state.sessionId !== sessionId) return;
  state.sessionId = '';
  state.subagentRow = null;
  state.subagentCatalog = null;
  state.events = [];
  state.pendingApprovals = state.pendingApprovals.filter((/** @type {any} */ item) => item && item.rpcId && item.sessionId && item.sessionId !== sessionId);
  state.pendingQuestions = state.pendingQuestions.filter((/** @type {any} */ item) => item && item.sessionId && item.sessionId !== sessionId);
  state.sessionValues = {};
  state.outbox = [];
  state.timelinePage = { hasOlder: false, beforeSeq: null };
  state.timelineError = '';
  state.timelineLoading = false;
  renderLog();
  renderApproval();
  renderComposer();
  renderHeader();
}

export function startWorkspaceRename(workspace) {
  state.workspaceMenu = '';
  clearExclusiveDialogs();
  state.workspaceRename = {
    workspaceId: workspace.workspaceId,
    value: workspace.title || '',
    busy: false,
    error: '',
  };
  renderSheet();
  renderDialog();
}

export async function submitWorkspaceRename() {
  const rename = state.workspaceRename;
  const paired = state.chisacode || state.cloud;
  if (!rename || rename.busy || !paired) return;
  const title = rename.value.trim();
  if (!title) return;
  rename.busy = true;
  rename.error = '';
  renderDialog();
  try {
    await hostCall(paired.client, 'workspace.rename', {
      workspaceId: rename.workspaceId,
      title,
    });
    if (state.workspaceRename !== rename) return;
    state.workspaceRename = null;
    renderDialog();
    try { await refreshHostCatalog(); }
    catch (error) {
      console.warn('[mobile/web/app/new-session.js] workspace rename sync failed', error?.message || (state.transport === 'cloud' ? '云端服务无响应' : '桌面端无响应'));
      operationError('工作区已重命名，但同步失败，请检查网络后重试。', runReconnectResync);
      return;
    }
    renderSessions();
    setToast('已重命名工作区', { tone: 'success' });
  } catch (error) {
    if (state.workspaceRename !== rename) return;
    rename.busy = false;
    rename.error = error?.message || (state.transport === 'cloud' ? '云端服务无响应' : '桌面端无响应');
    operationError(rename.error, () => {
      state.workspaceRename = rename;
      renderDialog();
      return submitWorkspaceRename();
    });
    renderDialog();
  }
}
