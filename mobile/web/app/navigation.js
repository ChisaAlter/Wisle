import { createNavigation, backTarget, stepBackSettingsPane } from '../ui/navigation.js?v=20261115-subagents';
// @ts-expect-error -- query-stamped import for browser ESM cache busting
import { captureFocusSnapshot, restoreFocusSnapshot } from '../ui/surfaces.js?v=20261025-anchored-menus';
import { hasOfferFragment } from '../chisacode/session.js';
import { accessChip, approvalInboxBtn, backdrop, dialogRoot, el, focusScope, lightboxRoot, menuPositioner, modelChip, phone, sessionsPage, settings, sheetRoot, state, toastRoot, workspacePage } from './context.js?v=20261117-app-split';
// @ts-expect-error -- browser cache-busting query string
import { blankAgentPresetChip } from './context.js?v=20261117-app-split';
import { AppCommands, AppEvents, emit, invoke } from './events.js?v=20261117-app-split';

const getBotsOverlayElement = (/** @type {any} */ root = undefined) => invoke(AppCommands.BOTS_OVERLAY_ELEMENT, root);
const hasBotsSubView = (current) => Boolean(invoke(AppCommands.BOTS_HAS_SUBVIEW, current));
const stepBackBotsView = (/** @type {any} */ current = undefined) => emit(AppEvents.BOTS_STEP_BACK, current);
const renderDialog = () => emit(AppEvents.RENDER_DIALOG);
const renderLightbox = () => emit(AppEvents.RENDER_LIGHTBOX);
const updateNewSession = (/** @type {any} */ patch = undefined) => emit(AppEvents.NEW_SESSION_UPDATE, patch);
const renderSheet = () => emit(AppEvents.RENDER_SHEET);
const closeScan = () => emit(AppEvents.SCAN_CLOSE);
const renderScreen = () => emit(AppEvents.RENDER_SCREEN);
const setDrawerOpen = (/** @type {any} */ open = undefined) => emit(AppEvents.DRAWER_SET_OPEN, open);
const renderSettings = () => emit(AppEvents.RENDER_SETTINGS);
const sheetTrigger = () => invoke(AppCommands.SHEETS_TRIGGER);

let navigationQueued = false;

let lastSurfaceKey = '';

const CONFIRM_TARGETS = new Set([
  'sessionConfirm', 'workspaceRename', 'folderCreate', 'sessionRename', 'queueEdit', 'confirmAction',
]);

/** @param {any} current */
function effectiveBackTarget(current) {
  const base = backTarget(current);
  if (base !== 'root') return base;
  return current.botsOpen ? 'bots' : 'root';
}

export const navigation = createNavigation({
  history: window.history,
  listen: (handler) => window.addEventListener('popstate', handler),
  hasSurface: () => effectiveBackTarget(state) !== 'root',
  getSurfaceKey: () => `${state.sessionEpoch}:${surfaceIdentity()}`,
  canTrack: () => !hasOfferFragment(location.hash),
  isBlocked: navigationBusy,
  onBack: backOneSurface,
});

window.__dshdNavigation = Object.freeze({ back: () => navigation.back() });

export function navigationBusy() {
  const target = effectiveBackTarget(state);
  if (CONFIRM_TARGETS.has(target)) return Boolean(state[target]?.busy);
  if (target === 'bots') return Boolean(state.botsView?.busy);
  return (target === 'git' && state.gitBusy) || Boolean(state.newSession?.creating);
}

function dismissGitBack() {
  state.gitError = '';
  if (state.gitDialog === 'create-branch') {
    state.gitDialog = state.gitConfirmAction ? 'confirm' : 'branch';
    return;
  }
  state.gitDialog = state.gitDialog === 'menu' ? '' : 'menu';
  state.gitConfirmAction = '';
  state.gitConfirmExtra = {};
}

/** @param {string} target */
function dismissBasicSurface(target) {
  if (target === 'directory') updateNewSession({ step: 'workspace', loading: false, error: '' });
  else if (target === 'newSession') state.newSession = null;
  else if (target === 'history') state.history = null;
  else if (target === 'picker') {
    if (state.pickerSheet === 'model' && state.pickerPage) state.pickerPage = '';
    else state.pickerSheet = '';
  } else if (target === 'attachment') state.attachOpen = false;
  else if (target === 'settingsSubPane' || target === 'settingsPane') {
    state.settingsPane = stepBackSettingsPane(state);
    state.settingsParentPane = '';
  }
  else if (target === 'settings') state.settingsOpen = false;
  else if (target === 'drawer') setDrawerOpen(false);
  else if (target === 'sessionMenu' || target === 'workspaceMenu') state[target] = '';
  else if (target === 'approvalInbox') state.approvalInboxOpen = false;
  else if (target === 'subagents') state.subagentSheet = false;
  else if (target === 'sessions') state.sessionsOpen = false;
  else if (target === 'workspace') emit(AppEvents.WORKSPACE_CLOSE);
  else if (target === 'bots') stepBackBotsView(state);
}

function backOneSurface() {
  const target = effectiveBackTarget(state);
  const pickerPage = state.pickerSheet === 'model' ? state.pickerPage : '';
  if (target === 'scan') { closeScan(); return; }
  if (target === 'lightbox') state.lightbox = null;
  else if (target === 'sessionPanel') {
    state.sessionPanel = state.sessionPanel === 'history' ? 'outline' : state.sessionPanel === 'outline' ? 'summary' : '';
    state.historicalTurn = null;
  }
  else if (CONFIRM_TARGETS.has(target)) state[target] = null;
  else if (target === 'git') dismissGitBack();
  else dismissBasicSurface(target);
  renderSheet(); renderDialog(); renderLightbox(); renderScreen();
  if (pickerPage && state.pickerSheet === 'model' && !state.pickerPage) {
    queueMicrotask(() => sheetRoot.querySelector(`[data-picker-page="${pickerPage}"]`)?.focus({ preventScroll: true }));
  }
  if (state.settingsOpen) renderSettings();
}

function activeSurfaceElement() {
  const top = lightboxRoot.firstElementChild || dialogRoot.firstElementChild || sheetRoot.firstElementChild;
  if (top) return top;
  if (state.settingsOpen) return settings;
  if (state.workspaceOpen) return workspacePage;
  if (state.sessionsOpen) return sessionsPage;
  if (state.botsOpen) return getBotsOverlayElement(phone);
  return state.drawerOpen ? el('drawer') : null;
}

/** @param {any} active */
function syncSurfaceInert(active) {
  for (const child of phone.children) {
    child.inert = Boolean(active && child !== toastRoot && child !== active && !child.contains(active));
  }
  if (active === el('drawer')) backdrop.inert = false;
  if (!state.drawerOpen) el('drawer').inert = true;
}

export function scheduleNavigation() {
  if (navigationQueued) return;
  navigationQueued = true;
  queueMicrotask(() => {
    navigationQueued = false;
    const active = activeSurfaceElement();
    syncSurfaceInert(active);
    el('attach-toggle').setAttribute('aria-expanded', String(state.attachOpen));
    approvalInboxBtn?.setAttribute('aria-expanded', String(state.approvalInboxOpen));
    accessChip.setAttribute('aria-expanded', String(state.pickerSheet === 'mode'));
    modelChip.setAttribute('aria-expanded', String(state.pickerSheet === 'model'));
    blankAgentPresetChip?.setAttribute('aria-expanded', String(state.pickerSheet === 'agentPreset'));
    const menu = active?.matches('.menu-layer') ? active : null;
    menuPositioner.sync(menu, menu ? sheetTrigger() : null, {
      preferAbove: menu?.dataset.anchor === 'composer', alignEnd: Boolean(state.pickerSheet),
    });
    const motionKey = state.pickerSheet ? `picker:${state.pickerSheet}` : surfaceIdentity();
    if (active?.querySelector('.surface-panel') && lastSurfaceKey === motionKey) active.querySelector('.surface-panel').dataset.refreshed = '';
    lastSurfaceKey = active ? motionKey : '';
    focusScope.sync(active, active ? surfaceIdentity() : '');
    navigation.sync();
    if (!active) emit(AppEvents.READ_VISIBLE_RESULT);
  });
}

function surfaceIdentity() {
  if (state.sessionPanel) return `sessionPanel:${state.sessionPanel}`;
  const botsKey = state.botsOpen ? (hasBotsSubView(state) ? 'bots:sub' : 'bots') : '';
  return `${effectiveBackTarget(state)}:${state.gitDialog}:${state.settingsPane}:${state.settingsParentPane}:${state.pickerSheet}:${state.pickerPage}:${state.newSession?.step || ''}:${botsKey}`;
}

export function preserveSurfaceInput(root) {
  const identity = surfaceIdentity();
  const snapshot = captureFocusSnapshot(root, { scrollSelector: '.surface-content' });
  queueMicrotask(() => {
    if (surfaceIdentity() !== identity) return;
    restoreFocusSnapshot(root, snapshot, { scrollSelector: '.surface-content' });
  });
}

document.addEventListener('keydown', (event) => {
  if (event.key !== 'Escape') return;
  if (state.gitToast && toastRoot.contains(/** @type {Node | null} */ (document.activeElement))) {
    event.preventDefault();
    emit(AppEvents.TOAST_DISMISS);
    return;
  }
  if (effectiveBackTarget(state) !== 'root') {
    event.preventDefault(); navigation.back();
  } else if (state.gitToast) {
    event.preventDefault();
    emit(AppEvents.TOAST_DISMISS);
  }
});
