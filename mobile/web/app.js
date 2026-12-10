// Split #442: app.js keeps the boot sequence and cross-page event wiring;
// feature pages and shared runtime live under ./app/.
// Keep ESM child modules on the same cache-busting contract as index.html.
// Mobile WebViews cache module URLs independently, so updating app.js alone
// can otherwise combine a new parent with an older fold implementation.
import { buttonBusy } from './ui/button-busy.js?v=20261021-button-feedback';
import { hasOfferFragment, listStickyServerIds, getMostRecentStickyServerId, loadSecrets } from './chisacode/session.js';
import { loadCloudSession } from './cloud/cloud-store.js';
import { applyAppearance, applyComposerPreferences, showBanner, showError } from './app/chrome.js?v=20261117-app-split';
// @ts-expect-error cache-busting query string on browser ESM sibling import
import { getBotsOverlayElement, hasBotsSubView, stepBackBotsView } from './app/bots-view.js?v=20261117-app-split';
import { insertMention, renderComposer, renderSlashPop } from './app/composer.js?v=20261117-app-split';
import { clearApproval, connect, connectCloud, connectSaved, draftStore, forceLogout, logoutCloudAccount, onCloudBundleImported, openSession, renderCloudDock, renderSavedComputers, resumeRemoteConnection, runReconnectResync, shell, switchCloudSpace } from './app/connect.js?v=20261117-app-split';
import { accessChip, backdrop, blankWorkspaceChip, el, phone, planChip, settingsBack, state, stopBtn, subagentsBtn } from './app/context.js?v=20261117-app-split';
import { copyGitError, renderDialog, renderLightbox, startConfirmAction } from './app/dialogs.js?v=20261117-app-split';
import { loadSubagentCatalog, openSessionsPage, openSubagentSheet, renderDrawer, renderSessions } from './app/drawer.js?v=20261117-app-split';
import { AppCommands, AppEvents, handle, on } from './app/events.js?v=20261117-app-split';
import { openFilesPane, resetWorkPanes } from './app/files.js?v=20261117-app-split';
import { createBranch, currentQuick, gitAction, gitBusyLabel, loadBranches, loadCommitFiles, maybeConfirm, refreshGit, runGitPrimary, switchBranch } from './app/git.js?v=20261117-app-split';
import { renderHeader, syncSubagentButton } from './app/header.js?v=20261117-app-split';
import { updateQueueItem } from './app/log-rows.js?v=20261117-app-split';
import { loadOlderMessages, renderApproval, renderLog } from './app/log.js?v=20261117-app-split';
import { scheduleNativeSnapshot } from './app/native.js?v=20261117-app-split';
import { navigation, navigationBusy, scheduleNavigation } from './app/navigation.js?v=20261117-app-split';
import { browseDirectory, chooseNewSessionWorkspace, clearSessionView, createBrowsedWorkspace, createWorkspaceSession, openDirectoryBrowse, retryCreatedSession, startFolderCreate, startNewSessionChooser, startWorkspaceRename, submitFolderCreate, submitWorkspaceRename, updateNewSession } from './app/new-session.js?v=20261117-app-split';
import { openPicker, renderSheet } from './app/pickers.js?v=20261117-app-split';
import { closeScan, initScanButton } from './app/scan.js?v=20261117-app-split';
import { openWorkspacePane, renderScreen, setDrawerOpen } from './app/screens.js?v=20261117-app-split';
import { call, pullCurrentHistory, refreshHostCatalog, refreshProjections, renderBlankHero } from './app/session.js?v=20261117-app-split';
import { answerLegacyApproval, cancelRun, createSession, forkSession, loadHistoryPage, moveSession, openHistorySheet, respondToPendingApproval, runHostCommand, runSessionConfirm, sendPrompt, startSessionConfirm, startSessionRename, submitSessionRename, unarchiveFromHistory } from './app/session-actions.js?v=20261117-app-split';
import { changeAgentMode, changeAgentModel, closeSettings, loadModelPane, openSettings, renderSettings, renderSettingsForSession } from './app/settings.js?v=20261117-app-split';
import { closeGitLayer, sheetTrigger } from './app/sheets.js?v=20261117-app-split';
import { broadcastWhaleUiTheme, resetWhaleUiCards } from './app/whale-ui.js?v=20261117-app-split';
import { openChangesTab } from './app/work-panes.js?v=20261117-app-split';

// —— Layer 3 Composition Root: wire cross-layer event listeners & commands before boot —— //

function registerAppBus() {
  on(AppEvents.RENDER_SCREEN, () => renderScreen());
  on(AppEvents.RENDER_SETTINGS, () => renderSettings());
  on(AppEvents.RENDER_SETTINGS_FOR_SESSION, () => renderSettingsForSession());
  on(AppEvents.RENDER_SHEET, () => renderSheet());
  on(AppEvents.RENDER_DIALOG, () => renderDialog());
  on(AppEvents.RENDER_LIGHTBOX, () => renderLightbox());
  on(AppEvents.RENDER_HEADER, () => renderHeader());
  on(AppEvents.RENDER_COMPOSER, (opts) => renderComposer(opts));
  on(AppEvents.RENDER_SLASH_POP, () => renderSlashPop());
  on(AppEvents.RENDER_LOG, (opts) => renderLog(opts));
  on(AppEvents.RENDER_APPROVAL, () => renderApproval());
  on(AppEvents.RENDER_SESSIONS, () => renderSessions());
  on(AppEvents.RENDER_DRAWER, () => renderDrawer());
  on(AppEvents.RENDER_BLANK_HERO, () => renderBlankHero());
  on(AppEvents.RENDER_CLOUD_DOCK, () => renderCloudDock());
  on(AppEvents.RENDER_SAVED_COMPUTERS, () => renderSavedComputers());
  on(AppEvents.NAV_SCHEDULE, () => scheduleNavigation());
  on(AppEvents.NATIVE_SNAPSHOT, () => scheduleNativeSnapshot());
  on(AppEvents.WHALE_THEME, () => broadcastWhaleUiTheme());
  on(AppEvents.WHALE_RESET, () => resetWhaleUiCards());
  on(AppEvents.DRAWER_SET_OPEN, (open) => setDrawerOpen(open));
  on(AppEvents.HEADER_SYNC_SUBAGENT, (row) => syncSubagentButton(row));
  on(AppEvents.SCAN_CLOSE, () => closeScan());
  on(AppEvents.BOTS_STEP_BACK, (current) => stepBackBotsView(current));
  on(AppEvents.NEW_SESSION_UPDATE, (patch) => updateNewSession(patch));
  on(AppEvents.NEW_SESSION_START_CHOOSER, () => startNewSessionChooser());
  on(AppEvents.NEW_SESSION_CLEAR_VIEW, (id) => clearSessionView(id));
  on(AppEvents.NEW_SESSION_START_FOLDER_CREATE, () => startFolderCreate());
  on(AppEvents.NEW_SESSION_START_WORKSPACE_RENAME, (ws) => startWorkspaceRename(ws));
  on(AppEvents.COMPOSER_INSERT_MENTION, (path) => insertMention(path));
  on(AppEvents.DIALOG_CONFIRM_ACTION, (opts) => startConfirmAction(opts));
  on(AppEvents.DIALOG_COPY_GIT_ERROR, (text) => copyGitError(text));
  on(AppEvents.FILES_OPEN_PANE, (path) => openFilesPane(path));
  on(AppEvents.FILES_RESET_WORK_PANES, () => resetWorkPanes());
  on(AppEvents.WORK_OPEN_CHANGES_TAB, () => openChangesTab());
  on(AppEvents.SETTINGS_OPEN, (pane) => openSettings(pane));
  on(AppEvents.SETTINGS_CLOSE, () => closeSettings());
  on(AppEvents.PICKER_OPEN, (sheet) => openPicker(sheet));
  on(AppEvents.SHEET_CLOSE_GIT_LAYER, (next) => closeGitLayer(next));
  on(AppEvents.CONNECT_CLEAR_APPROVAL, (id) => clearApproval(id));
  on(AppEvents.CONNECT_FORCE_LOGOUT, (msg) => forceLogout(msg));
  on(AppEvents.SESSION_START_CONFIRM, ({ kind, row }) => startSessionConfirm(kind, row));
  on(AppEvents.SESSION_START_RENAME, (row) => startSessionRename(row));
  on(AppEvents.SESSION_OPEN_HISTORY, (opts) => openHistorySheet(opts));
  on(AppEvents.GIT_MAYBE_CONFIRM, ({ action, extra }) => maybeConfirm(action, extra));

  handle(AppCommands.CONNECT_PAIR, (input) => connect(input));
  handle(AppCommands.CONNECT_CLOUD, (spaceId) => connectCloud(spaceId));
  handle(AppCommands.CONNECT_SAVED, (serverId) => connectSaved(serverId));
  handle(AppCommands.CONNECT_RESUME, () => resumeRemoteConnection());
  handle(AppCommands.CONNECT_RESYNC, () => runReconnectResync());
  handle(AppCommands.CONNECT_LOGOUT_CLOUD, (opts) => logoutCloudAccount(opts));
  handle(AppCommands.CONNECT_SWITCH_CLOUD_SPACE, (spaceId) => switchCloudSpace(spaceId));
  handle(AppCommands.CONNECT_CLOUD_BUNDLE_IMPORTED, (res) => onCloudBundleImported(res));
  handle(AppCommands.CONNECT_SHELL, (name, payload) => shell(name, payload));
  handle(AppCommands.CONNECT_DRAFT_STORE, () => draftStore);
  handle(AppCommands.SESSION_OPEN, (sessionId, opts) => openSession(sessionId, opts));
  handle(AppCommands.SESSION_CALL, (...args) => call(...args));
  handle(AppCommands.SESSION_SEND_PROMPT, () => sendPrompt());
  handle(AppCommands.SESSION_CANCEL_RUN, () => cancelRun());
  handle(AppCommands.SESSION_RUN_HOST_COMMAND, (cmd) => runHostCommand(cmd));
  handle(AppCommands.SESSION_ANSWER_LEGACY_APPROVAL, (id) => answerLegacyApproval(id));
  handle(AppCommands.SESSION_RESPOND_APPROVAL, (pending, reply) => respondToPendingApproval(pending, reply));
  handle(AppCommands.SESSION_PULL_HISTORY, () => pullCurrentHistory());
  handle(AppCommands.SESSION_REFRESH_CATALOG, () => refreshHostCatalog());
  handle(AppCommands.SESSION_REFRESH_PROJECTIONS, (opts) => refreshProjections(opts));
  handle(AppCommands.SESSION_FORK, (sessionId) => forkSession(sessionId));
  handle(AppCommands.SESSION_MOVE, (sessionId, workspaceId) => moveSession(sessionId, workspaceId));
  handle(AppCommands.SESSION_LOAD_HISTORY_PAGE, (opts) => loadHistoryPage(opts));
  handle(AppCommands.SESSION_UNARCHIVE, (sessionId) => unarchiveFromHistory(sessionId));
  handle(AppCommands.SESSION_RUN_CONFIRM, () => runSessionConfirm());
  handle(AppCommands.SESSION_SUBMIT_RENAME, () => submitSessionRename());
  handle(AppCommands.NEW_SESSION_CREATE_WORKSPACE, (workspaceId, extra) => createWorkspaceSession(workspaceId, extra));
  handle(AppCommands.NEW_SESSION_BROWSE_DIRECTORY, (path) => browseDirectory(path));
  handle(AppCommands.NEW_SESSION_CHOOSE_WORKSPACE, (ws) => chooseNewSessionWorkspace(ws));
  handle(AppCommands.NEW_SESSION_CREATE_BROWSED, () => createBrowsedWorkspace());
  handle(AppCommands.NEW_SESSION_RETRY_CREATED, () => retryCreatedSession());
  handle(AppCommands.NEW_SESSION_SUBMIT_FOLDER_CREATE, () => submitFolderCreate());
  handle(AppCommands.NEW_SESSION_SUBMIT_WORKSPACE_RENAME, () => submitWorkspaceRename());
  handle(AppCommands.DRAWER_LOAD_SUBAGENT_CATALOG, (id) => loadSubagentCatalog(id));
  handle(AppCommands.LOG_LOAD_OLDER, () => loadOlderMessages());
  handle(AppCommands.LOG_UPDATE_QUEUE_ITEM, (...args) => updateQueueItem(...args));
  handle(AppCommands.SETTINGS_CHANGE_MODE, (id) => changeAgentMode(id));
  handle(AppCommands.SETTINGS_CHANGE_MODEL, (provider, model, effort) => changeAgentModel(provider, model, effort));
  handle(AppCommands.SETTINGS_LOAD_MODEL_PANE, () => loadModelPane());
  handle(AppCommands.GIT_REFRESH, () => refreshGit());
  handle(AppCommands.GIT_CURRENT_QUICK, () => currentQuick());
  handle(AppCommands.GIT_ACTION, (...args) => gitAction(...args));
  handle(AppCommands.GIT_BUSY_LABEL, () => gitBusyLabel());
  handle(AppCommands.GIT_LOAD_BRANCHES, () => loadBranches());
  handle(AppCommands.GIT_RUN_PRIMARY, () => runGitPrimary());
  handle(AppCommands.GIT_SWITCH_BRANCH, (name) => switchBranch(name));
  handle(AppCommands.GIT_CREATE_BRANCH, (...args) => createBranch(...args));
  handle(AppCommands.GIT_LOAD_COMMIT_FILES, () => loadCommitFiles());
  handle(AppCommands.SHEETS_TRIGGER, () => sheetTrigger());
  handle(AppCommands.BOTS_OVERLAY_ELEMENT, (root) => getBotsOverlayElement(root));
  handle(AppCommands.BOTS_HAS_SUBVIEW, (current) => hasBotsSubView(current));
}

registerAppBus();

el('menu').addEventListener('click', () => {
  setDrawerOpen(!phone.hasAttribute('data-drawer'));
});

backdrop.addEventListener('click', () => setDrawerOpen(false));

el('drawer-close').addEventListener('click', () => setDrawerOpen(false));

el('drawer-add-workspace').addEventListener('click', () => {
  startNewSessionChooser();
  void openDirectoryBrowse();
});

el('new-session').addEventListener('click', () => {
  createSession().catch((error) => showBanner(error.message));
});

el('new-chat-top').addEventListener('click', () => {
  createSession().catch((error) => showBanner(error.message));
});

subagentsBtn.addEventListener('click', () => openSubagentSheet());

el('nav-sessions').addEventListener('click', () => openSessionsPage());

el('nav-workspace').addEventListener('click', () => openWorkspacePane());

el('nav-settings').addEventListener('click', () => openSettings(''));

el('drawer-account').addEventListener('click', () => openSettings('连接详情'));

el('sessions-back').addEventListener('click', () => {
  navigation.back();
});

el('sessions-new').addEventListener('click', () => {
  createSession().catch((error) => showBanner(error.message));
});

settingsBack.addEventListener('click', () => {
  navigation.back();
});

el('close-settings').addEventListener('click', () => closeSettings());

el('settings-mask').addEventListener('click', () => closeSettings());

stopBtn.addEventListener('click', () => cancelRun());

el('attach-toggle').addEventListener('click', () => {
  if (navigationBusy()) return;
  state.pickerSheet = '';
  state.pickerPage = '';
  state.newSession = null;
  state.attachOpen = !state.attachOpen;
  state.gitDialog = '';
  renderSheet();
});

accessChip.addEventListener('click', () => openPicker('mode'));

planChip.addEventListener('click', () => {
  if (!state.sessionId || planChip.disabled) return;
  planChip.disabled = true;
  buttonBusy(planChip, true, { label: '关闭中…' });
  runHostCommand('/plan off').then(() => {
    renderComposer();
  }).catch((error) => showBanner(error.message || '无法关闭计划')).finally(() => {
    planChip.disabled = false;
    buttonBusy(planChip, false);
  });
});

el('model-chip').addEventListener('click', () => openPicker('model'));

blankWorkspaceChip?.addEventListener('click', () => startNewSessionChooser());

// —— 启动 —— //

window.addEventListener('hashchange', () => {
  if (hasOfferFragment(location.hash)) void connect(location.href);
});

applyAppearance();

applyComposerPreferences();

renderComposer();

renderScreen();

initScanButton();

if (hasOfferFragment(window.location.hash)) {
  connect(window.location.href).catch((error) => showError(error.message || '配对链接无效'));
} else {
  const stickyId = listStickyServerIds().length ? getMostRecentStickyServerId() : '';
  const stickySavedAt = stickyId ? (Number(loadSecrets()[stickyId]?.savedAt) || 0) : -1;
  const cloudSession = loadCloudSession(localStorage);
  if (cloudSession && (!stickyId || cloudSession.savedAt > stickySavedAt)) {
    void connectCloud(cloudSession.activeSpaceId);
  } else if (stickyId) {
    // Auto-reconnect targets the most recent computer; the connect screen's
    // saved-computer rows stay disabled until this attempt settles.
    void connectSaved(stickyId);
  }
}
