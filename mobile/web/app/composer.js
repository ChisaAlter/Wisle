import { buttonBusy } from '../ui/button-busy.js?v=20261021-button-feedback';
import { filterSlashCommands, slashQuery, applySlashCommand } from '../chisacode/commands.js';
// @ts-expect-error -- query-stamped import for browser ESM cache busting
import { isSubagentRow } from '../chisacode/directory.js?v=20261115-subagents';
import { hostCall } from '../host/backend.js';
import { commandListPayload, mapHostSlashList } from '../host/commands.js';
import { ALLOWED_IMAGE_TYPES, imageBlock } from '../host/prompt.js';
import { h } from '../ui/dom.js';
import { createNextPromptController, isManagedComposer, turnSeqFromEvents } from '../ui/next-prompt.js';
import { sessionOwner } from '../ui/session-owner.js?v=20260906-interaction';
// @ts-expect-error -- query-stamped import for browser ESM cache busting
import { syncNextPromptSetting } from '../ui/settings-hub.js?v=20261028-mobile';
import { composerOffline, operationError, showBanner } from './chrome.js?v=20261117-app-split';
import { accessChip, attachRail, composer, composerBehavior, composerNote, composerNotice, composerRetry, draft, draftExpandToggle, fileCamera, fileGallery, modelChip, modelEffortDot, nextPromptBar, planChip, sendBtn, slashPop, state, store } from './context.js?v=20261117-app-split';
import { AppCommands, AppEvents, emit, invoke } from './events.js?v=20261117-app-split';
import { scheduleNativeSnapshot } from './native.js?v=20261117-app-split';
import { scheduleNavigation } from './navigation.js?v=20261117-app-split';
import { currentModeState, currentModelState, currentReadOnlyReason, currentRow } from './selectors.js?v=20261117-app-split';

const draftStore = {
  save: (/** @type {any[]} */ ...args) => invoke(AppCommands.CONNECT_DRAFT_STORE)?.save(...args),
  saveAttachments: (/** @type {any[]} */ ...args) => invoke(AppCommands.CONNECT_DRAFT_STORE)?.saveAttachments(...args),
};
const renderLightbox = () => emit(AppEvents.RENDER_LIGHTBOX);
const sendPrompt = () => invoke(AppCommands.SESSION_SEND_PROMPT);
const closeSettings = () => emit(AppEvents.SETTINGS_CLOSE);

let fileSelectionOwner = null;
let lastNextPromptEnabled = true;

const nextPromptController = createNextPromptController({
  fetchNextPrompt: (client, sessionId) => hostCall(client, 'conversation.next-prompt', { sessionId }),
  onUpdate: () => renderNextPromptBar(),
});

/** @param {any} row */
function isNextPromptEligible(row) {
  if (!state.sessionId || composerOffline() || state.offlinePeerBanner || state.timelineLoading || state.sendBusy) return false;
  if (state.outbox.length > 0 || row?.running === true || row?.blank === true || state.events.length === 0) return false;
  if (isSubagentRow(row) || state.subagentRow || currentReadOnlyReason()) return false;
  if (isManagedComposer(row, state.sessionValues) || state.attachments.length > 0 || state.slash.open) return false;
  const hasPending = state.pendingApprovals.some((/** @type {any} */ item) => !item.sessionId || item.sessionId === state.sessionId)
    || state.pendingQuestions.some((/** @type {any} */ item) => item.sessionId === state.sessionId);
  return !hasPending;
}

/** @param {{ sessionId: string, seq: number, text: string }} suggestion */
function buildNextPromptPill(suggestion) {
  const pill = document.createElement('div');
  pill.className = 'next-prompt-pill';
  const acceptBtn = document.createElement('button');
  acceptBtn.type = 'button';
  acceptBtn.className = 'next-prompt-accept';
  acceptBtn.setAttribute('aria-label', `建议追问：${suggestion.text}`);
  acceptBtn.title = suggestion.text;
  const spark = h('svg', { class: 'next-prompt-icon', width: '13', height: '13', viewBox: '0 0 16 16', fill: 'none', 'aria-hidden': 'true' },
    h('path', { d: 'M8 1.75 9.65 6.35 14.25 8 9.65 9.65 8 14.25 6.35 9.65 1.75 8 6.35 6.35 8 1.75Z', fill: 'currentColor' }));
  const label = document.createElement('span');
  label.className = 'next-prompt-text';
  label.textContent = suggestion.text;
  acceptBtn.append(spark, label);
  acceptBtn.addEventListener('click', () => {
    nextPromptController.accept(suggestion.sessionId, suggestion.seq);
    draft.value = suggestion.text;
    if (state.sessionId) draftStore?.save(state.sessionId, draft.value);
    renderComposer();
    draft.focus();
  });
  const dismissBtn = document.createElement('button');
  dismissBtn.type = 'button';
  dismissBtn.className = 'next-prompt-dismiss';
  dismissBtn.setAttribute('aria-label', '忽略建议');
  dismissBtn.textContent = '×';
  dismissBtn.addEventListener('click', () => {
    nextPromptController.dismiss(suggestion.sessionId, suggestion.seq);
    renderNextPromptBar();
  });
  pill.append(acceptBtn, dismissBtn);
  return pill;
}

function renderNextPromptBar() {
  if (!nextPromptBar) return;
  const client = state.transport === 'cloud' ? state.cloud?.client : state.chisacode?.client;
  if (!state.connected || !client) {
    nextPromptController.reset();
    nextPromptBar.classList.add('hidden');
    delete nextPromptBar.dataset.suggestionKey;
    nextPromptBar.replaceChildren();
    return;
  }
  const setting = state.nextPromptSetting;
  if (!setting.loaded && !setting.loading && !composerOffline()) {
    void syncNextPromptSetting({ hostCall, client, setting, onUpdated: () => renderNextPromptBar() });
  }
  const enabled = setting.enabled !== false;
  if (enabled !== lastNextPromptEnabled) {
    lastNextPromptEnabled = enabled;
    nextPromptController.setEnabled(enabled);
  }
  const row = currentRow();
  const suggestion = nextPromptController.sync({
    sessionId: state.sessionId,
    epoch: state.sessionEpoch,
    client,
    enabled,
    running: row?.running === true,
    eligible: isNextPromptEligible(row),
    draftBlank: draft.value.trim() === '',
    sourceSeq: turnSeqFromEvents(state.events),
  });
  if (!suggestion) {
    nextPromptBar.classList.add('hidden');
    delete nextPromptBar.dataset.suggestionKey;
    nextPromptBar.replaceChildren();
    return;
  }
  const currentKey = `${suggestion.sessionId}:${suggestion.seq}:${suggestion.text}`;
  if (!nextPromptBar.classList.contains('hidden') && nextPromptBar.dataset.suggestionKey === currentKey) return;
  nextPromptBar.dataset.suggestionKey = currentKey;
  nextPromptBar.replaceChildren(buildNextPromptPill(suggestion));
  nextPromptBar.classList.remove('hidden');
}

function composerChoiceHint(/** @type {boolean} */ peerOffline) {
  if (!state.sessionId) return '先打开或新建一个会话';
  if (peerOffline) return state.offlinePeerBanner?.message || '源设备已离线';
  return composerOffline() ? '等待连接恢复' : currentReadOnlyReason();
}

/** @type {Record<string, { shortLabel: string, tone: string }>} */
const PERMISSION_META = {
  'read-only': { shortLabel: '仅可查看', tone: 'readonly' },
  'workspace-write': { shortLabel: '工作区内', tone: 'workspace' },
  auto: { shortLabel: '自动审查', tone: 'auto' },
  'danger-full-access': { shortLabel: '完全权限', tone: 'danger' },
};

function isLongDraft(/** @type {string} */ value) {
  if (!value) return false;
  if (value.length > 220) return true;
  return value.split('\n').length > 5;
}

function syncDraftExpand() {
  const long = isLongDraft(draft.value);
  if (!long && state.draftExpanded) state.draftExpanded = false;
  composer.classList.toggle('is-draft-expanded', long && Boolean(state.draftExpanded));
  if (!draftExpandToggle) return;
  draftExpandToggle.classList.toggle('hidden', !long);
  draftExpandToggle.textContent = state.draftExpanded ? '收起' : '展开';
  draftExpandToggle.setAttribute('aria-expanded', String(Boolean(long && state.draftExpanded)));
}

function syncComposerChips(/** @type {boolean} */ choiceDisabled, /** @type {string} */ choiceHint) {
  accessChip.disabled = choiceDisabled;
  modelChip.disabled = choiceDisabled;
  const modeState = currentModeState();
  const modeId = modeState.currentModeId || '';
  const meta = PERMISSION_META[modeId] || { shortLabel: modeState.currentLabel || '权限', tone: 'workspace' };
  const accessFullLabel = modeState.currentLabel || meta.shortLabel;
  accessChip.dataset.tone = meta.tone;
  const accessLabelEl = accessChip.querySelector('.chip-label');
  if (accessLabelEl) accessLabelEl.textContent = meta.shortLabel;
  accessChip.title = choiceDisabled ? choiceHint : `权限：${accessFullLabel}`;
  accessChip.setAttribute('aria-label', `权限：${accessFullLabel}`);

  const modelState = currentModelState();
  const modelLabel = modelState.label || '模型';
  const hasEffort = Boolean(modelState.current?.reasoningEffort) && modelLabel.includes(' · ');
  modelEffortDot?.classList.toggle('hidden', !hasEffort);
  // The label span (not a bare text node) is what lets the chip ellipsize
  // "model · effort" on a narrow phone instead of wrapping the tool row.
  const modelLabelEl = modelChip.querySelector('.chip-label');
  if (modelLabelEl) modelLabelEl.textContent = modelLabel;
  modelChip.title = choiceDisabled ? choiceHint : modelLabel;
  modelChip.setAttribute('aria-label', choiceDisabled ? `模型：${choiceHint}` : `模型：${modelLabel}`);
  planChip.classList.toggle('hidden', !state.permission.planOn || Boolean(currentReadOnlyReason()));
}

export function renderComposer({ nativeSnapshot = true } = {}) {
  renderComposerNotice();
  renderNextPromptBar();
  syncDraftExpand();
  composerBehavior.refresh();
  const peerOffline = Boolean(state.offlinePeerBanner);
  const sendBlocked = composerOffline() || peerOffline;
  const canSend = Boolean(draft.value.trim()) || state.attachments.length > 0;
  sendBtn.disabled = !canSend || sendBlocked || state.sendBusy;
  buttonBusy(sendBtn, state.sendBusy, { iconOnly: true, label: '正在发送消息…' });
  const choiceDisabled = !state.sessionId || sendBlocked || Boolean(currentReadOnlyReason());
  syncComposerChips(choiceDisabled, composerChoiceHint(peerOffline));
  attachRail.classList.toggle('hidden', state.attachments.length === 0);
  attachRail.replaceChildren(...state.attachments.map((image, index) => {
    const wrap = document.createElement('div');
    wrap.className = 'attach-thumb';
    const preview = document.createElement('button');
    preview.type = 'button';
    preview.className = 'attach-preview';
    preview.setAttribute('aria-label', '预览附件图片');
    const img = document.createElement('img');
    img.src = `data:${image.mediaType};base64,${image.data}`;
    img.alt = '附件图片';
    preview.append(img);
    preview.addEventListener('click', () => {
      state.lightbox = image;
      renderLightbox();
    });
    const remove = document.createElement('button');
    remove.type = 'button';
    remove.className = 'attach-remove';
    remove.setAttribute('aria-label', '移除附件');
    remove.textContent = '×';
    remove.addEventListener('click', () => {
      state.attachments.splice(index, 1);
      draftStore?.saveAttachments(state.sessionId, state.attachments);
      if (state.lightbox && !state.attachments.includes(state.lightbox)) {
        state.lightbox = null;
        renderLightbox();
      }
      renderComposer();
    });
    wrap.append(preview, remove);
    return wrap;
  }));
  if (nativeSnapshot) scheduleNativeSnapshot();
  if (state.pickerSheet || state.attachOpen) scheduleNavigation();
}

// —— Slash 命令 popup（`/` 触发，host commands/list，按会话缓存）—— //

let slashActiveIndex = 0;
/** @type {any[]} */
let slashVisibleRows = [];

function syncSlashSelection() {
  const items = slashPop.querySelectorAll('.slash-item[role="option"]');
  if (!items.length) {
    draft.removeAttribute('aria-activedescendant');
    return;
  }
  slashActiveIndex = ((slashActiveIndex % items.length) + items.length) % items.length;
  items.forEach((/** @type {Element} */ item, /** @type {number} */ index) => {
    const selected = index === slashActiveIndex;
    item.setAttribute('aria-selected', String(selected));
    if (selected) {
      draft.setAttribute('aria-activedescendant', item.id);
      item.scrollIntoView?.({ block: 'nearest' });
    }
  });
}

/** @param {any} command */
function chooseSlashCommand(command) {
  draft.value = applySlashCommand(command.name);
  if (state.sessionId) draftStore?.save(state.sessionId, draft.value);
  state.slash = { ...state.slash, open: false };
  renderSlashPop();
  renderComposer();
  draft.focus();
}

export function renderSlashPop() {
  const slash = state.slash;
  const hasActiveApproval = state.pendingApprovals.some((/** @type {any} */ item) => !item.sessionId || item.sessionId === state.sessionId);
  const questioning = state.pendingQuestions.some((/** @type {any} */ item) => item.sessionId === state.sessionId);
  const visible = slash.open && !currentReadOnlyReason() && !hasActiveApproval && !questioning;
  slashPop.setAttribute('role', 'listbox');
  if (!slashPop.getAttribute('aria-label')) slashPop.setAttribute('aria-label', '斜杠命令');
  draft.setAttribute('role', 'combobox');
  draft.setAttribute('aria-autocomplete', 'list');
  draft.setAttribute('aria-controls', slashPop.id || 'slash-pop');
  draft.setAttribute('aria-expanded', String(visible));
  slashPop.classList.toggle('hidden', !visible);
  if (!visible) {
    slashVisibleRows = [];
    slashActiveIndex = 0;
    draft.removeAttribute('aria-activedescendant');
    return;
  }
  const nodes = [];
  slashVisibleRows = [];
  if (slash.loading) {
    slashPop.classList.add('surface-busy');
  } else if (slash.error) {
    slashPop.classList.remove('surface-busy');
  } else {
    slashPop.classList.remove('surface-busy');
    const rows = filterSlashCommands(slash.commands, slashQuery(draft.value) || '').slice(0, 8);
    slashVisibleRows = rows;
    if (slashActiveIndex >= rows.length) slashActiveIndex = 0;
    if (!rows.length) {
      const note = document.createElement('p');
      note.className = 'slash-note';
      note.textContent = '没有匹配的命令';
      nodes.push(note);
    }
    rows.forEach((/** @type {any} */ command, /** @type {number} */ index) => {
      const button = document.createElement('button');
      button.type = 'button';
      button.className = 'slash-item';
      button.id = `slash-opt-${index}`;
      button.tabIndex = -1;
      button.setAttribute('role', 'option');
      button.setAttribute('aria-selected', String(index === slashActiveIndex));
      const name = document.createElement('b');
      name.textContent = `/${command.name}${command.argumentHint ? ` ${command.argumentHint}` : ''}`;
      button.append(name);
      if (command.description) {
        const desc = document.createElement('span');
        desc.textContent = command.description;
        button.append(desc);
      }
      button.addEventListener('click', () => chooseSlashCommand(command));
      nodes.push(button);
    });
  }
  slashPop.replaceChildren(...nodes);
  slashPop.setAttribute('aria-busy', String(slash.loading));
  syncSlashSelection();
}

function updateSlashPopup() {
  const paired = state.chisacode || state.cloud;
  const sessionId = state.sessionId;
  const query = slashQuery(draft.value);
  const usable = (state.transport === 'chisacode' || state.transport === 'cloud') && paired && sessionId
    && query !== null && !currentReadOnlyReason();
  if (!usable) {
    if (state.slash.open) {
      state.slash = { ...state.slash, open: false };
      renderSlashPop();
    }
    return;
  }
  paired.slashCommandsCache ??= new Map();
  paired.slashCommandsInflight ??= new Set();
  const cached = paired.slashCommandsCache.get(sessionId);
  if (cached) {
    state.slash = { open: true, loading: false, error: '', commands: cached };
    renderSlashPop();
    return;
  }
  if (paired.slashCommandsInflight.has(sessionId)) {
    if (!state.slash.open) {
      state.slash = { open: true, loading: true, error: '', commands: [] };
      renderSlashPop();
    }
    return;
  }
  paired.slashCommandsInflight.add(sessionId);
  state.slash = { open: true, loading: true, error: '', commands: [] };
  renderSlashPop();
  hostCall(paired.client, 'commands/list', commandListPayload(sessionId))
    .then((listed) => {
      const mapped = mapHostSlashList(listed);
      paired.slashCommandsCache.set(sessionId, mapped);
      if (state.sessionId !== sessionId || slashQuery(draft.value) === null) return;
      state.slash = { open: true, loading: false, error: '', commands: mapped };
      renderSlashPop();
    })
    .catch((error) => {
      if (state.sessionId !== sessionId) return;
      state.slash = {
        open: true,
        loading: false,
        error: error.message || '无法读取命令，请重试。',
        commands: [],
      };
      operationError(state.slash.error, () => updateSlashPopup());
      renderSlashPop();
    })
    .finally(() => {
      paired.slashCommandsInflight.delete(sessionId);
    });
}

// —— 附件（M3）—— //

function base64FromDataUrl(dataUrl) {
  const index = dataUrl.indexOf(',');
  return index >= 0 ? dataUrl.slice(index + 1) : '';
}

const MAX_IMAGE_BYTES = 1.5 * 1024 * 1024;

async function compressImage(file) {
  // 与 Android TakePicturePreview→JPEG 88% 同量级：大图经 canvas 转 JPEG。
  const bitmap = await createImageBitmap(file);
  const scale = Math.min(1, 1600 / Math.max(bitmap.width, bitmap.height));
  const canvas = document.createElement('canvas');
  canvas.width = Math.max(1, Math.round(bitmap.width * scale));
  canvas.height = Math.max(1, Math.round(bitmap.height * scale));
  canvas.getContext('2d').drawImage(bitmap, 0, 0, canvas.width, canvas.height);
  bitmap.close?.();
  return { mediaType: 'image/jpeg', data: base64FromDataUrl(canvas.toDataURL('image/jpeg', 0.88)) };
}

async function attachmentFromFile(file) {
  if (ALLOWED_IMAGE_TYPES.includes(file.type) && file.size <= MAX_IMAGE_BYTES) {
    const bytes = new Uint8Array(await file.arrayBuffer());
    const block = imageBlock(file.type, bytes);
    return { mediaType: block.mediaType, data: block.data };
  }
  // 非白名单类型（如 HEIC）或大图统一经 canvas 转 JPEG。
  return compressImage(file);
}

async function addFiles(fileList, owner = sessionOwner(state)) {
  if (!owner.owns()) return;
  for (const file of Array.from(fileList || [])) {
    try {
      const attachment = await attachmentFromFile(file);
      if (!owner.owns()) return;
      state.attachments.push(attachment);
    } catch (error) {
      if (!owner.owns()) return;
      showBanner(error.message || '无法读取图片，请重新选择。');
    }
  }
  draftStore?.saveAttachments(state.sessionId, state.attachments);
  renderComposer();
}

export function insertMention(path) {
  draft.value = draft.value ? `${draft.value.trimEnd()} @${path} ` : `@${path} `;
  closeSettings();
  renderComposer();
  draft.focus();
}

draft.addEventListener('input', () => {
  // Only persist for the session the textarea is bound to; a late input event
  // during a switch must not land under the new id.
  if ((state.transport === 'chisacode' || state.transport === 'cloud') && state.sessionId && draft.dataset.draftSession === state.sessionId) {
    draftStore?.save(state.sessionId, draft.value);
  }
  renderComposer();
  updateSlashPopup();
});

composer.addEventListener('submit', (event) => {
  event.preventDefault();
  void submitDraft();
});

/** @param {{text: string, images: readonly unknown[]}} sent */
function matchesDraft(sent) {
  return draft.value === sent.text && sent.images.length === state.attachments.length &&
    sent.images.every((image, index) => state.attachments[index] === image);
}

function renderComposerNotice() {
  if (state.sendFailure && !matchesDraft(state.sendFailure)) state.sendFailure = null;
  if (state.historyRetry && !state.historyRetry.owns()) state.historyRetry = null;
  const historyIssue = state.historyRetry ? '命令已执行，未能刷新会话。' : '';
  const problem = state.sendFailure?.message || historyIssue || state.modelPane?.error || '';
  const message = !composerOffline() && !state.offlinePeerBanner && !state.sendBusy ? problem : '';
  if (composerNote.textContent !== message) composerNote.textContent = message;
  composerNotice.classList.toggle('hidden', !message);
  composerNotice.toggleAttribute('data-failed', Boolean(state.sendFailure));
  composerRetry.textContent = state.sendFailure || historyIssue ? '重试' : '刷新模型';
}

composerRetry.addEventListener('click', () => {
  if (composerOffline() || state.sendBusy || composerNotice.classList.contains('hidden')) return;
  if (state.sendFailure) {
    renderComposerNotice();
    if (state.sendFailure && !sendBtn.disabled) composer.requestSubmit();
  } else if (state.historyRetry) {
    void state.historyRetry.retry();
  } else {
    void invoke(AppCommands.SETTINGS_LOAD_MODEL_PANE);
    renderComposerNotice();
  }
});

async function submitDraft() {
  const owner = sessionOwner(state);
  const text = draft.value;
  const images = state.attachments.slice();
  state.sendFailure = null;
  state.historyRetry = null;
  try {
    await sendPrompt();
  } catch (error) {
    if (!owner.owns()) return;
    if (state.offlinePeerBanner) {
      state.sendFailure = null;
      renderComposerNotice();
      return;
    }
    const detail = error instanceof Error ? error.message.trim().replace(/[。；]+$/, '') : '';
    const reason = detail || (state.transport === 'cloud' ? '云端没有响应' : '电脑没有响应，请确认桌面端在线后重试。');
    const message = /未发送|发送失败/.test(reason) ? reason : `发送失败：${reason}`;
    state.sendFailure = { text, images, message: `${message}；草稿已保留` };
    renderComposerNotice();
    if (!state.sendFailure) operationError(`${message}；当前草稿已保留`);
  }
}

/** @param {KeyboardEvent} event */
function handleSlashKeydown(event) {
  if (!state.slash.open || slashPop.classList.contains('hidden')) return false;
  if (event.key === 'Escape') {
    event.preventDefault();
    state.slash = { ...state.slash, open: false };
    renderSlashPop();
    draft.focus();
    return true;
  }
  if (!slashVisibleRows.length) return false;
  if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
    event.preventDefault();
    const delta = event.key === 'ArrowDown' ? 1 : -1;
    slashActiveIndex = (slashActiveIndex + delta + slashVisibleRows.length) % slashVisibleRows.length;
    syncSlashSelection();
    return true;
  }
  const isPlainEnter = event.key === 'Enter' && !event.shiftKey && !event.altKey && !event.ctrlKey && !event.metaKey;
  if (isPlainEnter || event.key === 'Tab') {
    event.preventDefault();
    const chosen = slashVisibleRows[slashActiveIndex];
    if (chosen) chooseSlashCommand(chosen);
    return true;
  }
  return false;
}

// Ctrl/⌘+Enter always sends; plain Enter sends only with the phone preference
// (hardware keyboards). Shift+Enter and IME composition keep a newline.
draft.addEventListener('keydown', (event) => {
  if (event.isComposing || event.keyCode === 229) return;
  if (handleSlashKeydown(event)) return;
  if (event.key !== 'Enter') return;
  const chord = event.ctrlKey || event.metaKey;
  if (!chord && (!store.enterSend || event.shiftKey || event.altKey)) return;
  event.preventDefault();
  if (!sendBtn.disabled) composer.requestSubmit();
});

fileCamera.addEventListener('change', () => {
  addFiles(fileCamera.files, fileSelectionOwner || sessionOwner(state));
  fileSelectionOwner = null;
  fileCamera.value = '';
});

fileGallery.addEventListener('change', () => {
  addFiles(fileGallery.files, fileSelectionOwner || sessionOwner(state));
  fileSelectionOwner = null;
  fileGallery.value = '';
});

for (const input of [fileCamera, fileGallery]) {
  input.addEventListener('click', () => { fileSelectionOwner = sessionOwner(state); });
  input.addEventListener('cancel', () => { fileSelectionOwner = null; });
}

draftExpandToggle?.addEventListener('click', () => {
  state.draftExpanded = !state.draftExpanded;
  syncDraftExpand();
  composerBehavior.refresh();
});
