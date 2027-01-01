// Layer 2 session-mode feature glue: shared roster/chat-setting cache, in-session
// mode menu rows, blank hero chip, topbar read-only label, and agentPreset.select.
import { h } from '../ui/dom.js';
import { hostCall } from '../host/backend.js';
import {
  chatSettingFromDescribe,
  currentPresetText,
  defaultVisiblePresetId,
  isCurrentPresetOnlyChoice,
  presetDisplayText,
  presetModeCopy,
  sessionPresetLabelVisible,
  sessionPresetSelectable,
  visiblePresetModes,
} from '../host/preset-display.js';
import { sessionOwner } from '../ui/session-owner.js';
// @ts-expect-error -- browser cache-busting query string
import { composerOffline, setToast } from './chrome.js?v=20261117-app-split';
// @ts-expect-error -- browser cache-busting query string
import { blankAgentPresetChip, blankAgentPresetChipLabel, blankWorkspaceChip, state, topbarPresetLabel, topbarPresetLabelText, topbarPresetSep, topbarStatusDot } from './context.js?v=20261117-app-split';
// @ts-expect-error -- browser cache-busting query string
import { AppCommands, AppEvents, emit, invoke, on } from './events.js?v=20261117-app-split';
// @ts-expect-error -- browser cache-busting query string
import { currentReadOnlyReason, currentRow, isCloudViewer } from './selectors.js?v=20261117-app-split';

/**
 * Mode menu / sheet row matching desktop `PresetMenu` and existing `pickerRow` DOM.
 * @param {{ label: string, hint?: string, current?: boolean, enabled?: boolean, presetId?: string, onClick: () => void }} opts
 * @returns {HTMLButtonElement}
 */
export function presetOptionRow(opts) {
  const enabled = opts.enabled !== false;
  const button = /** @type {HTMLButtonElement} */ (h('button', {
    type: 'button',
    class: 'sheet-item mode-row',
    'aria-pressed': opts.current ? 'true' : 'false',
    disabled: !enabled,
    ...(opts.presetId ? { dataset: { presetId: opts.presetId } } : {}),
  },
  h('span', { class: 'sheet-item-main' },
    h('span', {}, opts.label),
    opts.hint ? h('span', { class: 'sheet-hint' }, opts.hint) : null),
  opts.current ? h('span', { class: 'mode-current' }, '✓') : null));
  if (enabled) button.addEventListener('click', opts.onClick);
  return button;
}

/** @type {{ client: any, promise: Promise<any> } | null} */
let inflightCatalog = null;
/** @type {Promise<any> | null} */
let inflightForceRerun = null;
let installed = false;

/**
 * Load (or reuse for this session) `agentPreset.list` + `ui-agent-preset.chatEnabled`.
 * Older hosts without `settings.describe` / namespace fall back to keeping Chat offered.
 * @param {boolean | { force?: boolean }} [options]
 * @returns {Promise<any>}
 */
export function ensurePresetCatalogLoaded(options = {}) {
  const force = options === true || Boolean(typeof options === 'object' && options?.force);
  const client = sessionOwner(state).client;
  if (!client) return Promise.resolve(state.presetCatalog);
  const cached = state.presetCatalog;
  if (!force && cached?.client === client && cached.loaded && cached.sessionId === state.sessionId) {
    return Promise.resolve(cached);
  }
  const running = inflightCatalog;
  if (running && running.client === client) {
    if (!force) return running.promise;
    if (!inflightForceRerun) {
      inflightForceRerun = running.promise.catch(() => null).then(() => {
        inflightForceRerun = null;
        return ensurePresetCatalogLoaded({ force: true });
      });
    }
    return inflightForceRerun;
  }
  const promise = Promise.all([
    hostCall(client, 'agentPreset.list', {}).then((value) => value, () => null),
    hostCall(client, 'settings.describe', { args: {} }).then(
      (value) => chatSettingFromDescribe(value),
      () => ({ chatSwitchSupported: false, chatValue: undefined }),
    ),
  ]).then(([listed, chat]) => {
    const sameClient = (state.chisacode?.client || state.cloud?.client) === client;
    const prev = state.presetCatalog?.client === client ? state.presetCatalog : null;
    const roster = listed && Array.isArray(listed.presets) ? listed : (prev?.roster || { presets: [] });
    const next = {
      client,
      sessionId: state.sessionId,
      loaded: true,
      roster,
      chatValue: chat.chatValue,
      chatSwitchSupported: chat.chatSwitchSupported,
    };
    if (sameClient) {
      state.presetCatalog = next;
      syncPresetModeChrome();
      if (state.pickerSheet === 'agentPreset') emit(AppEvents.RENDER_SHEET);
    }
    return sameClient ? next : prev;
  }).finally(() => {
    if (inflightCatalog?.promise === promise) inflightCatalog = null;
  });
  inflightCatalog = { client, promise };
  return promise;
}

/**
 * Current open session preset facts shared by hero chip, topbar label, details row, and menu.
 */
export function sessionModeSnapshot() {
  const row = currentRow();
  const rowValues = row?.projections?.values && typeof row.projections.values === 'object' ? row.projections.values : {};
  const values = { ...rowValues, ...(state.sessionValues || {}) };
  const catalog = state.presetCatalog;
  const roster = catalog?.roster || { presets: [] };
  const { rows: visibleRows } = visiblePresetModes(roster, catalog?.chatValue, catalog?.chatSwitchSupported !== false);
  const currentId = typeof values.agentPreset === 'string' && values.agentPreset
    ? values.agentPreset
    : defaultVisiblePresetId(visibleRows);
  const offline = composerOffline() || Boolean(state.offlinePeerBanner);
  const readOnly = offline || Boolean(currentReadOnlyReason()) || isCloudViewer();
  const selectable = sessionPresetSelectable(values, row, { readOnly });
  const canChoose = selectable && visibleRows.length > 0 && !isCurrentPresetOnlyChoice(visibleRows, currentId);
  const labelVisible = !offline && sessionPresetLabelVisible(values, row);
  return { roster, values, visibleRows, currentId, selectable, canChoose, labelVisible };
}

/**
 * Staged mode choice for the new-session workspace sheet (`selectedPresetId === ''` follows visible default).
 * @param {any} session
 */
export function newSessionPresetSelection(session) {
  const roster = session?.presetRoster || { presets: [] };
  const { rows } = visiblePresetModes(roster, session?.chatValue, session?.chatSwitchSupported !== false);
  const defaultId = defaultVisiblePresetId(rows);
  const staged = typeof session?.selectedPresetId === 'string' ? session.selectedPresetId : '';
  const currentId = staged && rows.some((/** @type {any} */ row) => row.id === staged) ? staged : defaultId;
  return { rows, currentId };
}

/**
 * `session.create` extra payload carrying the staged visible preset when non-empty.
 * @param {any} session
 */
export function newSessionPresetExtra(session) {
  const { currentId } = newSessionPresetSelection(session);
  return currentId ? { agentPreset: currentId } : {};
}

export function canSwitchSessionModeMenu() {
  return sessionModeSnapshot().canChoose;
}

export function sessionModeDetailRow() {
  const snap = sessionModeSnapshot();
  const visible = Boolean(state.sessionId) && !snap.values?.presentation?.owner && (snap.labelVisible || snap.selectable);
  const text = currentPresetText(snap.roster, snap.currentId, 'zh');
  return { visible, name: text.name, interactive: snap.canChoose };
}

function updateHeaderPresetLabel() {
  if (!topbarPresetLabel || !topbarPresetLabelText || !topbarPresetSep || !topbarStatusDot) return;
  const snap = sessionModeSnapshot();
  const show = Boolean(state.sessionId) && snap.labelVisible;
  topbarPresetLabel.classList.toggle('hidden', !show);
  topbarPresetSep.classList.toggle('hidden', !show);
  topbarStatusDot.classList.toggle('hidden', show);
  if (show) {
    const text = currentPresetText(snap.roster, snap.values.agentPreset, 'zh');
    topbarPresetLabelText.textContent = text.name;
    topbarPresetLabel.title = text.description || presetModeCopy('headerHint', 'zh');
  }
}

function updateHeroPresetChip() {
  if (!blankAgentPresetChip) return;
  const snap = sessionModeSnapshot();
  const wsVisible = Boolean(blankWorkspaceChip && !blankWorkspaceChip.classList.contains('hidden'));
  const selectable = snap.values.agentPresetSelectable === undefined ? true : snap.selectable;
  const show = Boolean(state.sessionId) && wsVisible && selectable
    && snap.visibleRows.length > 0 && !isCurrentPresetOnlyChoice(snap.visibleRows, snap.currentId);
  blankAgentPresetChip.classList.toggle('hidden', !show);
  blankAgentPresetChip.setAttribute('aria-expanded', String(show && state.pickerSheet === 'agentPreset'));
  if (show) {
    const text = currentPresetText(snap.roster, snap.currentId, 'zh');
    if (blankAgentPresetChipLabel) blankAgentPresetChipLabel.textContent = text.name;
    blankAgentPresetChip.title = presetModeCopy('seatHint', 'zh');
    blankAgentPresetChip.setAttribute('aria-label', `会话模式：${text.name}`);
  }
}

/** Re-sync hero chip and topbar label in place without emitting render loops. */
export function syncPresetModeChrome() {
  updateHeaderPresetLabel();
  updateHeroPresetChip();
}

/**
 * Switch the open session's mode before the first turn locks it (`agentPreset.select` tunnel RPC).
 * @param {string} presetId
 */
export async function selectSessionPresetMode(presetId) {
  if (typeof presetId !== 'string' || !presetId || !state.sessionId) return false;
  const snap = sessionModeSnapshot();
  if (!snap.canChoose && presetId !== snap.values.agentPreset) {
    emit(AppEvents.RENDER_SHEET);
    return false;
  }
  state.pickerSheet = '';
  state.pickerPage = '';
  emit(AppEvents.RENDER_SHEET);
  if (presetId === snap.values.agentPreset) return true;
  const owner = sessionOwner(state);
  if (!owner.client || !owner.sessionId) return false;
  const refreshOpenSession = async () => {
    await invoke(AppCommands.SESSION_REFRESH_PROJECTIONS);
    if (!owner.owns()) return;
    syncPresetModeChrome();
    emit(AppEvents.RENDER_HEADER);
    emit(AppEvents.RENDER_BLANK_HERO);
    emit(AppEvents.RENDER_SETTINGS_FOR_SESSION);
  };
  try {
    await hostCall(owner.client, 'agentPreset.select', { agentId: owner.sessionId, agentPreset: presetId });
    await refreshOpenSession();
    void ensurePresetCatalogLoaded({ force: true });
    return true;
  } catch (error) {
    await refreshOpenSession();
    const code = /** @type {any} */ (error)?.code || '';
    setToast(code === 'agent-preset/locked' ? '会话已开始，会话模式已锁定' : '无法切换会话模式，请重试。', {
      tone: code === 'agent-preset/locked' ? 'info' : 'error',
    });
    return false;
  }
}

export function installPresetModeUi() {
  if (installed) return;
  installed = true;
  blankAgentPresetChip?.addEventListener('click', () => {
    emit(AppEvents.PICKER_OPEN, 'agentPreset');
  });
  on(AppEvents.RENDER_HEADER, () => {
    updateHeaderPresetLabel();
    void ensurePresetCatalogLoaded();
  });
  on(AppEvents.RENDER_BLANK_HERO, () => {
    updateHeroPresetChip();
    void ensurePresetCatalogLoaded();
  });
  on(AppEvents.RENDER_SHEET, () => {
    updateHeroPresetChip();
  });
}
