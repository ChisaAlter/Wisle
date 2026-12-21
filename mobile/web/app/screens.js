import { syncBotsOfflinePeerState } from '../host/offline-peer.js';
import { visibleScreen } from '../ui/chrome.js';
// @ts-expect-error cache-busting query string on browser ESM sibling import
import { focusScreenRoot } from '../ui/surfaces.js?v=20261025-anchored-menus';
// @ts-expect-error cache-busting query string on browser ESM sibling import
import { refreshBotsOverview, renderBotsOverlay, syncBotsDrawerEntry } from './bots-view.js?v=20261117-app-split';
import { backdrop, dialogRoot, el, lightboxRoot, phone, screenChat, screenConnect, screenPermission, screenScan, sessionsPage, settings, sheetRoot, state } from './context.js?v=20261117-app-split';
import { AppCommands, AppEvents, emit, invoke } from './events.js?v=20261117-app-split';
import { scheduleNativeSnapshot } from './native.js?v=20261117-app-split';
import { navigation, scheduleNavigation } from './navigation.js?v=20261117-app-split';

const renderCloudDock = () => emit(AppEvents.RENDER_CLOUD_DOCK);
const renderSavedComputers = () => emit(AppEvents.RENDER_SAVED_COMPUTERS);
const openFilesPane = (/** @type {any} */ path = undefined) => emit(AppEvents.FILES_OPEN_PANE, path);
const refreshGit = () => invoke(AppCommands.GIT_REFRESH);
const renderBlankHero = () => emit(AppEvents.RENDER_BLANK_HERO);
const openSettings = (/** @type {any} */ pane = undefined) => emit(AppEvents.SETTINGS_OPEN, pane);
const openChangesTab = () => emit(AppEvents.WORK_OPEN_CHANGES_TAB);

const botsBack = () => { navigation.back(); };
const botsConnections = () => {
  state.botsOpen = false;
  openSettings('连接详情');
};

let lastVisibleScreen = '';

function openBotsPane() {
  setDrawerOpen(false);
  state.settingsOpen = false;
  state.sessionsOpen = false;
  state.botsOpen = true;
  renderScreen();
  void refreshBotsOverview({ phone, state, onBack: botsBack, onConnections: botsConnections });
}

export function handleBotsDevicesChanged(/** @type {any} */ change) {
  const res = syncBotsOfflinePeerState(state, change || {});
  if (!state.botsOpen) return;
  const surface = { phone, state, onBack: botsBack, onConnections: botsConnections };
  if (res.changed) renderBotsOverlay({ ...surface, visible: true });
  if (change?.cameOnlineMachineIds?.length || res.recovered) {
    void refreshBotsOverview(surface);
  }
}

export function renderScreen() {
  scheduleNavigation();
  const name = visibleScreen(state);
  const prevScreen = lastVisibleScreen;
  lastVisibleScreen = name;
  if (name === 'connect') {
    renderSavedComputers();
    renderCloudDock();
  }
  screenConnect.classList.toggle('hidden', name !== 'connect');
  screenConnect.hidden = name !== 'connect';
  screenScan.classList.toggle('hidden', name !== 'scan');
  screenScan.hidden = name !== 'scan';
  screenPermission.classList.toggle('hidden', name !== 'permission');
  screenPermission.hidden = name !== 'permission';
  screenChat.classList.toggle('hidden', name !== 'chat');
  screenChat.hidden = name !== 'chat';
  settings.classList.toggle('hidden', !(name === 'chat' && state.settingsOpen));
  sessionsPage.classList.toggle('hidden', !(name === 'chat' && state.sessionsOpen));
  syncBotsDrawerEntry({ drawer: el('drawer'), state, onOpen: openBotsPane });
  renderBotsOverlay({ phone, state, visible: name === 'chat' && Boolean(state.botsOpen), onBack: botsBack, onConnections: botsConnections });
  renderBlankHero();
  const hasOpenSurface = Boolean(
    lightboxRoot.firstElementChild
    || dialogRoot.firstElementChild
    || sheetRoot.firstElementChild
    || (name === 'chat' && (state.settingsOpen || state.sessionsOpen || state.botsOpen || state.drawerOpen)),
  );
  if (prevScreen && prevScreen !== name && !hasOpenSurface) {
    const screenMap = {
      connect: screenConnect,
      scan: screenScan,
      permission: screenPermission,
      chat: screenChat,
    };
    focusScreenRoot(screenMap[name]);
  }
  scheduleNativeSnapshot();
}

// The drawer owns its close control and shares the normal Back hierarchy.
export function setDrawerOpen(open) {
  state.drawerOpen = open;
  phone.toggleAttribute('data-drawer', open);
  backdrop.classList.toggle('hidden', !open);
  el('menu').setAttribute('aria-expanded', open ? 'true' : 'false');
  scheduleNavigation();
}

export function openWorkspacePane() {
  openSettings('工作区');
  refreshGit();
  if (state.wsTab === 'files') openFilesPane();
  else openChangesTab();
}
