import { sessionTitle } from '../conversation/title.js';
import {
  LEGACY_DESKTOP_ACTIVE_ARCHIVE_ERROR,
  LEGACY_DESKTOP_SCHEDULE_ARCHIVE_ERROR,
  archiveSessionPayload,
  hasScheduleActivity,
  parseArchiveActiveRefusal,
} from '../host/archive-activity.js';
import { hostCall } from '../host/backend.js';
import { insertSessionMove } from '../host/catalog.js';
import { isLivePeerDeleteSourceOnlyError } from '../host/peer-provenance.js';
import { promptPayload, textBlock } from '../host/prompt.js';
import { applyHostFrame } from '../host/frames.js';
import { sessionOwner } from '../ui/session-owner.js?v=20260906-interaction';
import { commandExecutePayload, admitCommandResult, isSlashSubmitLine } from '../host/commands.js';
import { attachmentGuard } from '../host/attach-guard.js';
import { promptIdentity, userRowIds } from '../conversation/outbox.js?v=20261028-mobile';
import { foldEvents } from '../conversation/fold.js?v=20261028-mobile';
import { buttonBusy } from '../ui/button-busy.js?v=20261021-button-feedback';
import { deliverApprovalRespond } from '../host/approval-respond.js';
import { respond } from '../host/rpc.js';
import { composerOffline, operationError, setToast, showBanner } from './chrome.js?v=20261117-app-split';
import { draft, origin, state, stopBtn, store } from './context.js?v=20261117-app-split';
import { AppCommands, AppEvents, emit, invoke } from './events.js?v=20261117-app-split';
import { clearExclusiveDialogs, currentModelState, currentReadOnlyReason, currentRow, historyRequest, isCloudViewer, promoteHeldLive, sessionRowById } from './selectors.js?v=20261117-app-split';
import { applyHistoryPayload, assertNotLegacyHostRpc, call, markActivePeerOfflineFromError, pullCurrentHistory, refreshHostCatalog, refreshProjections } from './session.js?v=20261117-app-split';

const currentDraftStore = () => invoke(AppCommands.CONNECT_DRAFT_STORE);
const renderComposer = (/** @type {any} */ opts = undefined) => emit(AppEvents.RENDER_COMPOSER, opts);
const renderSlashPop = () => emit(AppEvents.RENDER_SLASH_POP);
const clearApproval = (/** @type {any} */ id = undefined) => emit(AppEvents.CONNECT_CLEAR_APPROVAL, id);
const openSession = (/** @type {any} */ sessionId = undefined, /** @type {any} */ opts = undefined) => invoke(AppCommands.SESSION_OPEN, sessionId, opts);
const renderDialog = () => emit(AppEvents.RENDER_DIALOG);
const renderSessions = () => emit(AppEvents.RENDER_SESSIONS);
const renderHeader = () => emit(AppEvents.RENDER_HEADER);
const renderApproval = () => emit(AppEvents.RENDER_APPROVAL);
const renderLog = (/** @type {any} */ opts = undefined) => emit(AppEvents.RENDER_LOG, opts);
const clearSessionView = (/** @type {any} */ id = undefined) => emit(AppEvents.NEW_SESSION_CLEAR_VIEW, id);
const startNewSessionChooser = () => emit(AppEvents.NEW_SESSION_START_CHOOSER);
const renderSheet = () => emit(AppEvents.RENDER_SHEET);
const setDrawerOpen = (/** @type {any} */ open = undefined) => emit(AppEvents.DRAWER_SET_OPEN, open);
const renderSettings = () => emit(AppEvents.RENDER_SETTINGS);

export function startSessionRename(row) {
  state.sessionMenu = '';
  clearExclusiveDialogs();
  state.sessionRename = {
    sessionId: row.sessionId,
    value: sessionTitle(row),
    busy: false,
    error: '',
  };
  renderSheet();
  renderDialog();
}

export async function submitSessionRename() {
  const rename = state.sessionRename;
  const paired = state.chisacode || state.cloud;
  if (!rename || rename.busy || !paired) return;
  rename.busy = true;
  rename.error = '';
  renderDialog();
  try {
    await hostCall(paired.client, 'session.rename', {
      sessionId: rename.sessionId,
      title: rename.value,
    });
    if (state.sessionRename !== rename) return;
    // The daemon accepted; reflect the confirmed name locally right away
    // (the authoritative agent_update upsert follows).
    const row = sessionRowById(rename.sessionId);
    if (row) {
      row.projections = row.projections || { values: {} };
      row.projections.values = { ...row.projections.values, title: rename.value.trim() };
      row.title = rename.value.trim();
    }
    state.sessionRename = null;
    renderDialog();
    renderSessions();
    renderHeader();
    setToast('已重命名', { tone: 'success' });
  } catch (error) {
    if (state.sessionRename !== rename) return;
    rename.busy = false;
    rename.error = error?.message || (state.transport === 'cloud' ? '云端服务无响应' : '桌面端无响应');
    operationError(rename.error, () => {
      state.sessionRename = rename;
      renderDialog();
      return submitSessionRename();
    });
    renderDialog();
  }
}

export async function forkSession(row) {
  state.sessionMenu = '';
  renderSheet();
  try {
    const client = state.chisacode?.client || state.cloud?.client;
    const created = await hostCall(client, 'session.fork', {
      sessionId: row.sessionId,
    });
    await refreshHostCatalog();
    renderSessions();
    if (created.sessionId) await openSession(created.sessionId);
  } catch (error) {
    console.warn('[mobile/web/app/session-actions.js] fork session failed', error?.message || (state.transport === 'cloud' ? '云端服务无响应' : '桌面端无响应'));
    showBanner('无法创建分支会话，请重试。');
  }
}

export async function moveSession(row, direction) {
  const client = state.chisacode?.client || state.cloud?.client;
  const payload = insertSessionMove(row, direction, state.workspaces, state.sessions);
  if (!client || !payload) return;
  state.sessionMenu = '';
  renderSheet();
  try {
    await hostCall(client, 'workspace.insertSessionBefore', payload);
    await refreshHostCatalog();
    renderSessions();
  } catch (error) {
    console.warn('[mobile/web/app/session-actions.js] reorder session failed', error?.message || (state.transport === 'cloud' ? '云端服务无响应' : '桌面端无响应'));
    showBanner('排序失败，请刷新后重试。');
  }
}

async function regenerateSessionTitle(row) {
  state.sessionMenu = '';
  renderSheet();
  try {
    const client = state.chisacode?.client || state.cloud?.client;
    const value = await hostCall(client, 'session.prompt', {
      sessionId: row.sessionId,
      ...promptPayload([textBlock('/rename')]),
    });
    requirePromptReceipt(value);
    setToast('已请求重新生成标题', { tone: 'info' });
  } catch (error) {
    console.warn('[mobile/web/app/session-actions.js] regenerate title failed', error?.message || (state.transport === 'cloud' ? '云端服务无响应' : '桌面端无响应'));
    showBanner('无法重新生成标题，请稍后重试。');
  }
}

export function startSessionConfirm(kind, row) {
  state.sessionMenu = '';
  state.workspaceMenu = '';
  clearExclusiveDialogs();
  state.sessionConfirm = {
    kind,
    sessionId: row.sessionId,
    title: sessionTitle(row),
    busy: false,
    error: '',
    acknowledgedActivity: null,
    permanentError: false,
  };
  renderSheet();
  renderDialog();
}

/**
 * @param {any} confirm
 * @param {unknown} error
 */
function handleArchiveActiveRefusal(confirm, error) {
  if (confirm.kind !== 'archive') return false;
  const refusal = parseArchiveActiveRefusal(error);
  if (!refusal) return false;
  if (!refusal.pausesSchedules) {
    confirm.permanentError = true;
    confirm.acknowledgedActivity = null;
    confirm.error = hasScheduleActivity(refusal.activity)
      ? LEGACY_DESKTOP_SCHEDULE_ARCHIVE_ERROR
      : LEGACY_DESKTOP_ACTIVE_ARCHIVE_ERROR;
    operationError(confirm.error);
    renderDialog();
    return true;
  }
  const hadAcknowledged = Array.isArray(confirm.acknowledgedActivity) && confirm.acknowledgedActivity.length > 0;
  confirm.acknowledgedActivity = refusal.activity;
  confirm.permanentError = false;
  confirm.error = hadAcknowledged ? '会话新增了进行中的工作或定时任务，请重新确认。' : '';
  renderDialog();
  return true;
}

export async function runSessionConfirm() {
  const confirm = state.sessionConfirm;
  const paired = state.chisacode || state.cloud;
  if (!confirm || confirm.busy || !paired) return;
  confirm.busy = true;
  confirm.error = '';
  renderDialog();
  try {
    if (confirm.kind === 'archive') {
      await hostCall(
        paired.client,
        'workspace.archiveSession',
        archiveSessionPayload(confirm.sessionId, confirm.acknowledgedActivity),
      );
    } else if (confirm.kind === 'delete') {
      await hostCall(paired.client, 'session.delete', { sessionId: confirm.sessionId });
    } else if (confirm.kind === 'workspace-delete') {
      await hostCall(paired.client, 'workspace.delete', { workspaceId: confirm.sessionId });
    }
    if (state.sessionConfirm !== confirm) return;
    await refreshHostCatalog();
    clearSessionView(confirm.sessionId);
    state.sessionConfirm = null;
    renderDialog();
    renderSessions();
    setToast(confirm.kind === 'archive' ? '已归档' : confirm.kind === 'workspace-delete' ? '已从列表移除' : '已删除', { tone: 'success' });
  } catch (error) {
    if (state.sessionConfirm !== confirm) return;
    confirm.busy = false;
    if (handleArchiveActiveRefusal(confirm, error)) return;
    const sourceOnly = isLivePeerDeleteSourceOnlyError(error);
    confirm.permanentError = sourceOnly;
    confirm.error = sourceOnly
      ? (confirm.kind === 'workspace-delete'
        ? '共享工作区仅支持在来源设备移除。'
        : '共享会话仅支持在来源设备删除。')
      : (error?.message || (state.transport === 'cloud' ? '云端服务无响应' : '桌面端无响应'));
    if (sourceOnly) {
      operationError(confirm.error);
    } else {
      operationError(confirm.error, () => {
        state.sessionConfirm = confirm;
        renderDialog();
        return runSessionConfirm();
      });
    }
    renderDialog();
  }
}

export function openHistorySheet() {
  setDrawerOpen(false);
  state.history = {
    rows: state.archivedRows.slice(),
    nextCursor: null,
    hasMore: false,
    loading: false,
    error: '',
    busyId: '',
  };
  renderSheet();
}

export async function loadHistoryPage() {
  return;
}

export async function unarchiveFromHistory(row) {
  const view = state.history;
  const paired = state.chisacode || state.cloud;
  if (!view || !paired || view.busyId) return;
  view.busyId = row.sessionId;
  view.error = '';
  renderSheet();
  try {
    await hostCall(paired.client, 'workspace.unarchiveSession', { sessionId: row.sessionId });
    await refreshHostCatalog();
    if (state.history !== view) return;
    view.rows = state.archivedRows.slice();
    view.busyId = '';
    renderSheet();
    renderSessions();
    setToast('已取消归档', { tone: 'success' });
  } catch (error) {
    if (state.history !== view) return;
    view.busyId = '';
    console.warn('[mobile/web/app/session-actions.js] unarchive failed', error?.message || (state.transport === 'cloud' ? '云端服务无响应' : '桌面端无响应'));
    view.error = '取消归档失败，请重试。';
    operationError(view.error, () => {
      state.history = view;
      renderSheet();
      return unarchiveFromHistory(row);
    });
    renderSheet();
  }
}

export async function createSession() {
  if (state.transport === 'chisacode' || state.transport === 'cloud') {
    startNewSessionChooser();
    return;
  }
  const created = await call('session.create', {});
  const sessionId = created.value?.sessionId;
  if (!sessionId) return;
  state.sessions = applyHostFrame(state.sessions, {
    type: 'host/session-added',
    sessionId,
    blank: true,
  });
  await openSession(sessionId);
}

/** @typedef {import('../host/commands.js').SubmittedImage} SubmittedImage */

/** @param {string} line @param {readonly SubmittedImage[]} [images] @param {() => void} [onAccepted] */
export async function runHostCommand(line, images = [], onAccepted) {
  const owner = sessionOwner(state);
  const value = await hostCall(
    owner.client,
    'commands/execute',
    commandExecutePayload(owner.sessionId, line, images),
  );
  admitCommandResult(value, line);
  // Acknowledgement owns the submitted draft. History may arrive after a session switch.
  onAccepted?.();
  if (!owner.owns()) return;
  await refreshCommandHistory(owner);
  if (!owner.owns()) return;
  void refreshProjections();
}

/** @param {ReturnType<typeof sessionOwner>} owner */
async function refreshCommandHistory(owner) {
  if (!owner.owns()) return;
  state.historyRetry = null;
  renderComposer();
  try {
    const history = await hostCall(owner.client, 'session.history', historyRequest(owner.sessionId));
    if (!owner.owns()) return;
    applyHistoryPayload(history, { merge: true });
    renderLog();
    renderComposer();
    renderSettings();
  } catch (error) {
    // The command already succeeded. Retrying the submission could repeat its effects.
    if (!owner.owns()) return;
    console.warn('[mobile/web/app/session-actions.js] command history refresh failed', error);
    state.historyRetry = { owns: owner.owns, retry: () => refreshCommandHistory(owner) };
    renderComposer();
  }
}

/** @typedef {{sessionId: string, epoch: number, text: string}} CardPrompt */

/** @param {CardPrompt | undefined} card */
function promptBlocker(card) {
  if (state.sendBusy) return { ok: false, error: '正在发送另一条消息' };
  if (card && (card.sessionId !== state.sessionId || card.epoch !== state.sessionEpoch)) {
    return { ok: false, error: '会话已切换，请重新打开卡片。' };
  }
  if (state.pendingApprovals.some((/** @type {any} */ item) => !item.sessionId || item.sessionId === state.sessionId)) {
    return { ok: false, error: '请先处理当前会话的审批' };
  }
  if (state.pendingQuestions.some((/** @type {any} */ item) => item.sessionId === state.sessionId)) {
    return { ok: false, error: '请先回答当前会话的问题' };
  }
  if (currentReadOnlyReason()) {
    if (!card) showBanner('只读会话不能发送消息');
    return { ok: false, error: '只读会话不能发送消息' };
  }
  if (state.offlinePeerBanner) {
    const msg = `${state.offlinePeerBanner.message}；草稿已保留`;
    if (!card) showBanner(msg);
    return { ok: false, error: msg };
  }
  if (composerOffline()) {
    if (!card) showBanner('连接已断开，消息未发送；草稿已保留，恢复连接后再发');
    return { ok: false, error: '连接已断开，消息未发送，请重连后再试。' };
  }
  return null;
}

/** A card sends its own payload. Only a composer submission owns the draft and its retry identity.
 * @param {CardPrompt} [card]
 */
export async function sendPrompt(card) {
  const blocked = promptBlocker(card);
  if (blocked) return blocked;
  const owner = sessionOwner(state);
  const submittedText = card ? card.text : draft.value;
  const text = submittedText.trim();
  const images = card ? [] : state.attachments.slice();
  if (!state.sessionId || (!text && !images.length)) return { ok: false, error: '没有可发送的消息' };
  if (!card && isSlashSubmitLine(text)) {
    const drafts = currentDraftStore();
    state.sendBusy = true;
    renderComposer();
    try {
      await runHostCommand(text, images, () => finishSubmittedDraft(submittedText, images, owner.sessionId, drafts));
    } finally {
      if (owner.owns()) { state.sendBusy = false; renderComposer(); }
    }
    return;
  }
  const guard = attachmentGuard({ current: currentModelState().current, attachments: images });
  if (!guard.ok) {
    showBanner(guard.message);
    return { ok: false, error: guard.message };
  }
  return submitPrompt(owner, submittedText, images, card);
}

/** @param {ReturnType<typeof sessionOwner>} owner @param {string} submittedText @param {any[]} images @param {CardPrompt | undefined} card */
async function submitPrompt(owner, submittedText, images, card) {
  const text = submittedText.trim();
  const blocks = [];
  if (text) blocks.push(textBlock(text));
  for (const image of images) {
    blocks.push({ type: 'image', mediaType: image.mediaType, data: image.data });
  }
  // While a reply runs the phone preference decides between the next turn
  // (queue) and the current reply (steer); an idle session always queues.
  const wasRunning = currentRow()?.running === true;
  const mode = wasRunning && store.runningSend === 'steer' ? 'steer' : 'queue';
  const identity = promptIdentity(card ? null : state.promptIdentity, { sessionId: owner.sessionId, text, images, mode });
  if (!card) state.promptIdentity = identity;
  const entry = {
    id: identity.requestId, text, images, mode, queued: wasRunning && mode === 'queue',
    status: 'sending', sentAt: Date.now(), baseline: userRowIds(foldEvents(state.events)),
  };
  state.outbox = [...state.outbox.filter((item) => item.id !== entry.id), entry];
  state.sendBusy = true;
  renderComposer();
  renderLog({ anchor: 'bottom' });
  let dispatched = false;
  try {
    const receipt = await call('session.prompt', { sessionId: owner.sessionId, requestId: identity.requestId, mode, content: blocks });
    requirePromptReceipt(receipt.value);
    dispatched = receipt.value.accepted === true;
  } catch (error) {
    if (owner.owns()) {
      state.outbox = state.outbox.filter((item) => item !== entry);
      markActivePeerOfflineFromError(error);
      renderLog({ anchor: 'hold' });
    }
    throw error;
  } finally {
    if (owner.owns()) { state.sendBusy = false; renderComposer(); }
  }
  if (!owner.owns()) return { ok: true };
  entry.status = 'sent';
  entry.sentAt = Date.now();
  if (!card) {
    state.promptIdentity = null;
    finishSubmittedDraft(submittedText, images);
  }
  refreshAfterPrompt(dispatched);
  return { ok: true };
}

/** @param {boolean} dispatched */
function refreshAfterPrompt(dispatched) {
  const row = currentRow();
  if (row) {
    // Legacy gateways only confirm storage. Wait for a turn event before showing Stop.
    if (dispatched) row.running = true;
    row.blank = false;
    if (state.heldSession?.sessionId === row.sessionId) {
      state.heldSession = { ...row, blank: false };
    }
    promoteHeldLive();
    renderSessions();
  }
  renderComposer();
  renderSlashPop();
  renderHeader();
  renderLog({ anchor: 'bottom' });
  void pullCurrentHistory();
  void refreshProjections();
}

/** @param {any} value */
function requirePromptReceipt(value) {
  const stored = value?.type === 'user/message' && typeof value.id === 'string' && value.id.trim() !== '';
  if (value?.accepted === false || !(value?.accepted === true || stored)) {
    throw new Error('未能确认消息是否已发送，请刷新会话后重试。');
  }
}

function finishSubmittedDraft(submittedText, images, sessionId = state.sessionId, drafts = currentDraftStore()) {
  const visible = sessionId === state.sessionId && drafts === currentDraftStore();
  if (!visible && !drafts) return;
  const text = visible ? draft.value : drafts.load(sessionId);
  const attachments = visible ? state.attachments : drafts.loadAttachments(sessionId);
  const remainingText = text === submittedText ? '' : text;
  const remainingImages = attachments.filter((/** @type {SubmittedImage} */ image) => !images.includes(image));
  if (text !== remainingText) drafts?.save(sessionId, remainingText);
  if (attachments.length !== remainingImages.length) drafts?.saveAttachments(sessionId, remainingImages);
  if (!visible) return;
  if (draft.value !== remainingText) draft.value = remainingText;
  state.attachments = remainingImages;
  renderComposer(); renderSlashPop(); renderHeader();
}

export async function cancelRun() {
  if (!state.sessionId) return;
  if (stopBtn.disabled) return;
  stopBtn.disabled = true;
  buttonBusy(stopBtn, true, { iconOnly: true, label: '正在停止运行…' });
  try {
    await call('session.cancel', { sessionId: state.sessionId });
  } catch (error) {
    showBanner(error.message || '无法停止当前任务，请重试。');
  } finally {
    stopBtn.disabled = false;
    buttonBusy(stopBtn, false);
  }
}

/** @param {any} pending @param {any} reply */
export async function respondToPendingQuestion(pending, reply) {
  if (pending.responding || !pending.rpcId || !state.pendingQuestions.includes(pending) || isCloudViewer()) return;
  const client = state.chisacode?.client || state.cloud?.client;
  const rpcId = pending.rpcId;
  pending.responding = true;
  pending.cancelling = Boolean(reply.cancelled);
  pending.error = '';
  renderApproval();
  try {
    await hostCall(client, 'respond', {
      rpcId,
      value: { sessionId: pending.sessionId, requestId: pending.requestId, ...reply },
    });
    if (pending.rpcId === rpcId) {
      state.pendingQuestions = state.pendingQuestions.filter((/** @type {any} */ item) => item !== pending);
    }
  } catch (error) {
    if (pending.rpcId === rpcId) pending.error = error instanceof Error ? error.message : '回复失败，请重试。';
  } finally {
    if (pending.rpcId === rpcId) {
      pending.responding = false;
      renderApproval();
    }
  }
}

/** @param {any} pending @param {any} response */
function approvalOutcome(pending, response) {
  return response?.selectedActionId === 'rejected' || response?.behavior === 'deny'
    ? 'rejected'
    : (pending.actions?.find((/** @type {any} */ action) => action.id === response?.selectedActionId)?.outcome || 'allowed-once');
}

export async function respondToPendingApproval(pending, response) {
  if (isCloudViewer() || !state.pendingApprovals.includes(pending) || (pending.host && !pending.rpcId)) {
    operationError('审批已结束或暂不可用，请查看当前会话');
    return;
  }
  if (pending.responding) return;
  const owner = sessionOwner(state);
  const address = pending.rpcId;
  const current = () => address === pending.rpcId && state.pendingApprovals.includes(pending);
  pending.responding = true;
  pending.respondingAction = response?.selectedActionId || response?.behavior || '';
  if (pending.error && state.gitToast === pending.error) setToast('');
  pending.error = '';
  renderApproval();
  const outcome = approvalOutcome(pending, response);
  const client = owner.client;
  try {
    const result = await deliverApprovalRespond({
      hostCall, client, pending: { ...pending, sessionId: pending.sessionId || owner.sessionId },
      outcome,
      loadHistory: (/** @type {string} */ sessionId) => hostCall(client, 'session.history', historyRequest(sessionId)),
    });
    if (!current()) return;
    if (!result.ok) throw result.error;
    clearApproval(address || pending.approvalId || pending.requestId);
  } catch (error) {
    if (current()) {
      pending.error = error?.message || '未能确认审批结果，请刷新后重试。';
      operationError(pending.error, () => respondToPendingApproval(pending, response));
    }
  } finally {
    if (current()) {
      pending.responding = false;
      pending.respondingAction = '';
      renderApproval();
    }
  }
}

export async function answerLegacyApproval(outcome, expected = state.pendingApprovals.find((/** @type {any} */ item) => !item.sessionId || item.sessionId === state.sessionId)) {
  const pending = state.pendingApprovals.find((/** @type {any} */ item) => !item.sessionId || item.sessionId === state.sessionId);
  if (!pending || (pending.approvalId || pending.rpcId || pending.requestId) !== (expected?.approvalId || expected?.rpcId || expected?.requestId)) {
    operationError('审批已结束，请查看当前会话');
    return;
  }
  if (!pending || !pending.legacy || pending.responding) return;
  const owner = sessionOwner(state);
  pending.responding = true;
  pending.respondingAction = outcome;
  if (pending.error && state.gitToast === pending.error) setToast('');
  pending.error = '';
  renderApproval();
  try {
    assertNotLegacyHostRpc();
    await respond({
      origin,
      rpcId: pending.rpcId,
      value: { sessionId: pending.sessionId, approvalId: pending.approvalId, outcome },
    });
    if (owner.owns()) state.pendingApprovals = state.pendingApprovals.filter((item) => item !== pending);
  } catch (error) {
    if (owner.owns()) {
      pending.error = error?.message || '审批未能送达电脑，请稍后重试。';
      operationError(pending.error, () => answerLegacyApproval(outcome, pending));
    }
  } finally {
    pending.responding = false;
    pending.respondingAction = '';
    if (owner.owns()) renderApproval();
  }
}
