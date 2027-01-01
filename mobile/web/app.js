// WebViews cache each module URL separately. Keep sibling versions in sync with index.html.
import { buttonBusy } from './ui/button-busy.js?v=20261021-button-feedback';
import { hasOfferFragment, listStickyServerIds, getMostRecentStickyServerId, loadSecrets } from './chisacode/session.js';
import { loadCloudSession } from './cloud/cloud-store.js';
import { applyAppearance, applyComposerPreferences, showBanner, showError } from './app/chrome.js?v=20261117-app-split';
// @ts-expect-error cache-busting query string on browser ESM sibling import
import { getBotsOverlayElement, hasBotsSubView, stepBackBotsView } from './app/bots-view.js?v=20261117-app-split';
import { insertMention, renderComposer, renderSlashPop } from './app/composer.js?v=20261117-app-split';
import { connect, connectCloud, connectSaved } from './app/connect.js?v=20261117-app-split';
// @ts-expect-error cache-busting query string on browser ESM sibling import
import { clearApproval, draftStore, forceLogout, logoutCloudAccount, onCloudBundleImported, openSession, renderCloudDock, renderSavedComputers, resumeRemoteConnection, runReconnectResync, shell, switchCloudSpace } from './app/connect.js?v=20261117-app-split';
import { accessChip, approvalInboxBtn, backdrop, blankWorkspaceChip, el, phone, planChip, settingsBack, state, stopBtn, subagentsBtn } from './app/context.js?v=20261117-app-split';
import { copyGitError, renderDialog, renderLightbox, startConfirmAction } from './app/dialogs.js?v=20261117-app-split';
import { loadSubagentCatalog, openApprovalInbox, openSessionsPage, openSubagentSheet, renderDrawer, renderSessions } from './app/drawer.js?v=20261117-app-split';
import { AppCommands, AppEvents, handle, on } from './app/events.js?v=20261117-app-split';
import { openFilesPane, reconnectWorkPanes, resetWorkPanes } from './app/files.js?v=20261117-app-split';
import { createBranch, currentQuick, gitAction, gitBusyLabel, loadBranches, loadCommitFiles, maybeConfirm, refreshGit, runGitPrimary, switchBranch } from './app/git.js?v=20261117-app-split';
import { renderHeader, syncApprovalInboxButton, syncSubagentButton } from './app/header.js?v=20261117-app-split';
import { updateQueueItem } from './app/log-rows.js?v=20261117-app-split';
import { loadOlderMessages, renderApproval, renderLog } from './app/log.js?v=20261117-app-split';
import { scheduleNativeSnapshot } from './app/native.js?v=20261117-app-split';
import { navigation, navigationBusy, scheduleNavigation } from './app/navigation.js?v=20261117-app-split';
import { browseDirectory, chooseNewSessionWorkspace, clearSessionView, createBrowsedWorkspace, createWorkspaceSession, openDirectoryBrowse, retryCreatedSession, startFolderCreate, startNewSessionChooser, startWorkspaceRename, submitFolderCreate, submitWorkspaceRename, updateNewSession } from './app/new-session.js?v=20261117-app-split';
import { openPicker, renderSheet } from './app/pickers.js?v=20261117-app-split';
import { closeScan, initScanButton } from './app/scan.js?v=20261117-app-split';
import { handleBotsDevicesChanged, openWorkspacePane, renderScreen, setDrawerOpen } from './app/screens.js?v=20261117-app-split';
import { call, pullCurrentHistory, readVisibleResult, refreshHostCatalog, refreshProjections, renderBlankHero } from './app/session.js?v=20261117-app-split';
// @ts-expect-error -- browser cache-busting query string
import { installPresetModeUi } from './app/preset-mode.js?v=20270101-preset-mode';
// @ts-expect-error -- browser cache-busting query string
import { installSessionPanel } from './app/session-panel.js?v=20261216-session';
import { answerLegacyApproval, cancelRun, createSession, forkSession, loadHistoryPage, moveSession, openHistorySheet, respondToPendingApproval, respondToPendingQuestion, runHostCommand, runSessionConfirm, sendPrompt, startSessionConfirm, startSessionRename, submitSessionRename, unarchiveFromHistory } from './app/session-actions.js?v=20261117-app-split';
import { changeAgentMode, changeAgentModel, closeSettings, loadModelPane, openSettings, renderSettings, renderSettingsForSession } from './app/settings.js?v=20261117-app-split';
import { approvalActionButtons, closeGitLayer, sheetTrigger } from './app/sheets.js?v=20261117-app-split';
import { broadcastWhaleUiTheme, resetWhaleUiCards } from './app/whale-ui.js?v=20261117-app-split';
import { openChangesTab } from './app/work-panes.js?v=20261117-app-split';
// @ts-expect-error -- browser cache-busting query string
import { closeWorkspace, openWorkspace, renderWorkspace } from './app/workspace-panel.js?v=20261226-scheme-a';

// —— Layer 3 Composition Root: wire cross-layer event listeners & commands before boot —— //

function registerAppBus() {
  on(AppEvents.RENDER_SCREEN, () => renderScreen());
  on(AppEvents.RENDER_WORKSPACE, () => renderWorkspace());
  on(AppEvents.WORKSPACE_OPEN, openWorkspace);
  on(AppEvents.WORKSPACE_CLOSE, () => closeWorkspace());
  on(AppEvents.RENDER_SETTINGS, () => renderSettings());
  on(AppEvents.RENDER_SETTINGS_FOR_SESSION, () => renderSettingsForSession());
  on(AppEvents.RENDER_SHEET, () => renderSheet());
  on(AppEvents.RENDER_DIALOG, () => renderDialog());
  on(AppEvents.RENDER_LIGHTBOX, () => renderLightbox());
  on(AppEvents.RENDER_HEADER, () => renderHeader());
  on(AppEvents.HEADER_SYNC_APPROVAL_INBOX, () => syncApprovalInboxButton());
  on(AppEvents.RENDER_COMPOSER, renderComposer);
  on(AppEvents.RENDER_SLASH_POP, () => renderSlashPop());
  on(AppEvents.RENDER_LOG, renderLog);
  on(AppEvents.READ_VISIBLE_RESULT, readVisibleResult);
  on(AppEvents.RENDER_APPROVAL, () => renderApproval());
  on(AppEvents.RENDER_SESSIONS, () => renderSessions());
  on(AppEvents.RENDER_DRAWER, () => renderDrawer());
  on(AppEvents.RENDER_BLANK_HERO, renderBlankHero);
  on(AppEvents.RENDER_CLOUD_DOCK, () => renderCloudDock());
  on(AppEvents.RENDER_SAVED_COMPUTERS, () => renderSavedComputers());
  on(AppEvents.NAV_SCHEDULE, () => scheduleNavigation());
  on(AppEvents.NATIVE_SNAPSHOT, () => scheduleNativeSnapshot());
  on(AppEvents.WHALE_THEME, () => broadcastWhaleUiTheme());
  on(AppEvents.WHALE_RESET, () => resetWhaleUiCards());
  on(AppEvents.DRAWER_SET_OPEN, setDrawerOpen);
  on(AppEvents.HEADER_SYNC_SUBAGENT, syncSubagentButton);
  on(AppEvents.SCAN_CLOSE, () => closeScan());
  on(AppEvents.BOTS_STEP_BACK, stepBackBotsView);
  on(AppEvents.BOTS_CLOUD_DEVICES_CHANGED, handleBotsDevicesChanged);
  on(AppEvents.NEW_SESSION_UPDATE, updateNewSession);
  on(AppEvents.NEW_SESSION_START_CHOOSER, () => startNewSessionChooser());
  on(AppEvents.NEW_SESSION_CLEAR_VIEW, clearSessionView);
  on(AppEvents.NEW_SESSION_START_FOLDER_CREATE, () => startFolderCreate());
  on(AppEvents.NEW_SESSION_START_WORKSPACE_RENAME, startWorkspaceRename);
  on(AppEvents.COMPOSER_INSERT_MENTION, insertMention);
  on(AppEvents.DIALOG_CONFIRM_ACTION, startConfirmAction);
  on(AppEvents.DIALOG_COPY_GIT_ERROR, copyGitError);
  on(AppEvents.FILES_OPEN_PANE, openFilesPane);
  on(AppEvents.FILES_RESET_WORK_PANES, () => resetWorkPanes());
  on(AppEvents.WORK_RECONNECTED, () => reconnectWorkPanes(true));
  on(AppEvents.WORK_DISCONNECTED, () => reconnectWorkPanes(false));
  on(AppEvents.WORK_OPEN_CHANGES_TAB, () => openChangesTab());
  on(AppEvents.SETTINGS_OPEN, openSettings);
  on(AppEvents.SETTINGS_CLOSE, () => closeSettings());
  on(AppEvents.PICKER_OPEN, openPicker);
  on(AppEvents.SHEET_CLOSE_GIT_LAYER, closeGitLayer);
  on(AppEvents.CONNECT_CLEAR_APPROVAL, clearApproval);
  on(AppEvents.CONNECT_FORCE_LOGOUT, (/** @type {any} */ p = {}) => forceLogout(p.msg, p.opts));
  on(AppEvents.SESSION_START_CONFIRM, (/** @type {any} */ p) => startSessionConfirm(p.kind, p.row));
  on(AppEvents.SESSION_START_RENAME, startSessionRename);
  on(AppEvents.SESSION_OPEN_HISTORY, openHistorySheet);
  on(AppEvents.GIT_MAYBE_CONFIRM, (/** @type {any} */ p) => maybeConfirm(p.action, p.extra));

  handle(AppCommands.CONNECT_PAIR, connect);
  handle(AppCommands.CONNECT_CLOUD, connectCloud);
  handle(AppCommands.CONNECT_SAVED, connectSaved);
  handle(AppCommands.CONNECT_RESUME, resumeRemoteConnection);
  handle(AppCommands.CONNECT_RESYNC, runReconnectResync);
  handle(AppCommands.CONNECT_LOGOUT_CLOUD, logoutCloudAccount);
  handle(AppCommands.CONNECT_SWITCH_CLOUD_SPACE, switchCloudSpace);
  handle(AppCommands.CONNECT_CLOUD_BUNDLE_IMPORTED, onCloudBundleImported);
  handle(AppCommands.CONNECT_SHELL, shell);
  handle(AppCommands.CONNECT_DRAFT_STORE, () => draftStore);
  handle(AppCommands.SESSION_OPEN, openSession);
  handle(AppCommands.SESSION_CALL, call);
  handle(AppCommands.SESSION_SEND_PROMPT, sendPrompt);
  handle(AppCommands.SESSION_CANCEL_RUN, cancelRun);
  handle(AppCommands.SESSION_RUN_HOST_COMMAND, runHostCommand);
  handle(AppCommands.SESSION_ANSWER_LEGACY_APPROVAL, answerLegacyApproval);
  handle(AppCommands.SHEET_APPROVAL_BUTTONS, approvalActionButtons);
  handle(AppCommands.SESSION_RESPOND_APPROVAL, respondToPendingApproval);
  handle(AppCommands.SESSION_RESPOND_QUESTION, respondToPendingQuestion);
  handle(AppCommands.SESSION_PULL_HISTORY, pullCurrentHistory);
  handle(AppCommands.SESSION_REFRESH_CATALOG, refreshHostCatalog);
  handle(AppCommands.SESSION_REFRESH_PROJECTIONS, refreshProjections);
  handle(AppCommands.SESSION_FORK, forkSession);
  handle(AppCommands.SESSION_MOVE, moveSession);
  handle(AppCommands.SESSION_LOAD_HISTORY_PAGE, loadHistoryPage);
  handle(AppCommands.SESSION_UNARCHIVE, unarchiveFromHistory);
  handle(AppCommands.SESSION_RUN_CONFIRM, runSessionConfirm);
  handle(AppCommands.SESSION_SUBMIT_RENAME, submitSessionRename);
  handle(AppCommands.NEW_SESSION_CREATE_WORKSPACE, createWorkspaceSession);
  handle(AppCommands.NEW_SESSION_BROWSE_DIRECTORY, browseDirectory);
  handle(AppCommands.NEW_SESSION_CHOOSE_WORKSPACE, chooseNewSessionWorkspace);
  handle(AppCommands.NEW_SESSION_CREATE_BROWSED, createBrowsedWorkspace);
  handle(AppCommands.NEW_SESSION_RETRY_CREATED, retryCreatedSession);
  handle(AppCommands.NEW_SESSION_SUBMIT_FOLDER_CREATE, submitFolderCreate);
  handle(AppCommands.NEW_SESSION_SUBMIT_WORKSPACE_RENAME, submitWorkspaceRename);
  handle(AppCommands.DRAWER_LOAD_SUBAGENT_CATALOG, loadSubagentCatalog);
  handle(AppCommands.LOG_LOAD_OLDER, loadOlderMessages);
  handle(AppCommands.LOG_UPDATE_QUEUE_ITEM, updateQueueItem);
  handle(AppCommands.SETTINGS_CHANGE_MODE, changeAgentMode);
  handle(AppCommands.SETTINGS_CHANGE_MODEL, changeAgentModel);
  handle(AppCommands.SETTINGS_LOAD_MODEL_PANE, loadModelPane);
  handle(AppCommands.GIT_REFRESH, refreshGit);
  handle(AppCommands.GIT_CURRENT_QUICK, currentQuick);
  handle(AppCommands.GIT_ACTION, gitAction);
  handle(AppCommands.GIT_BUSY_LABEL, gitBusyLabel);
  handle(AppCommands.GIT_LOAD_BRANCHES, loadBranches);
  handle(AppCommands.GIT_RUN_PRIMARY, runGitPrimary);
  handle(AppCommands.GIT_SWITCH_BRANCH, switchBranch);
  handle(AppCommands.GIT_CREATE_BRANCH, createBranch);
  handle(AppCommands.GIT_LOAD_COMMIT_FILES, loadCommitFiles);
  handle(AppCommands.SHEETS_TRIGGER, sheetTrigger);
  handle(AppCommands.BOTS_OVERLAY_ELEMENT, getBotsOverlayElement);
  handle(AppCommands.BOTS_HAS_SUBVIEW, hasBotsSubView);
}

registerAppBus();
installSessionPanel();
installPresetModeUi();

for (const button of el('session-filters').querySelectorAll('button')) {
  button.addEventListener('click', () => {
    state.statusFilter = button.dataset.filter;
    renderDrawer();
  });
}

el('menu').addEventListener('click', () => {
  setDrawerOpen(!phone.hasAttribute('data-drawer'));
});

backdrop.addEventListener('click', () => setDrawerOpen(false));

el('drawer-close').addEventListener('click', () => setDrawerOpen(false));

el('drawer-add-workspace').addEventListener('click', () => {
  startNewSessionChooser();
  void openDirectoryBrowse();
});

el('drawer-filter-toggle')?.addEventListener('click', () => {
  state.drawerFilterOpen = !state.drawerFilterOpen;
  if (!state.drawerFilterOpen) {
    state.drawerFilterQuery = '';
    const input = /** @type {HTMLInputElement | null} */ (el('drawer-filter-input'));
    if (input) input.value = '';
  }
  renderDrawer();
  if (state.drawerFilterOpen) el('drawer-filter-input')?.focus();
});

el('drawer-sort-toggle')?.addEventListener('click', () => {
  state.drawerSortMenuOpen = !state.drawerSortMenuOpen;
  renderDrawer();
});

el('drawer-view-toggle')?.addEventListener('click', () => {
  state.sessionView = state.sessionView === 'flat' ? 'grouped' : 'flat';
  renderSessions();
});

el('drawer-sort-mode')?.addEventListener('click', () => {
  state.drawerSortMode = state.drawerSortMode === 'recent' ? 'manual' : 'recent';
  renderDrawer();
});

el('drawer-open-workspace')?.addEventListener('click', () => openWorkspacePane());

el('workspace-back')?.addEventListener('click', () => closeWorkspace());

el('new-session').addEventListener('click', () => {
  createSession().catch((error) => showBanner(error.message));
});

el('new-chat-top').addEventListener('click', () => {
  createSession().catch((error) => showBanner(error.message));
});

subagentsBtn.addEventListener('click', () => openSubagentSheet());

approvalInboxBtn?.addEventListener('click', () => openApprovalInbox());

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
  state.approvalInboxOpen = false;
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
  }).catch((error) => showBanner(error.message || '无法关闭计划，请重试。')).finally(() => {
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

if (window.location.origin === 'https://wisle-remote.invalid') {
  fetch('/account-connection', { cache: 'no-store' }).then(response => response.json())
    .then(device => connectSaved(device.serverId, device))
    .then(() => state.connected ? 'connected' : 'failed', () => 'failed')
    .then(status => fetch('/account-connection?status=' + status, { method: 'POST' }))
    .catch(() => showError('远程授权已结束，请重新连接'));
} else if (hasOfferFragment(window.location.hash)) {
  connect(window.location.href).catch((error) => showError(error.message || '配对链接无效，请重新扫描或粘贴桌面端生成的完整配对链接。'));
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
