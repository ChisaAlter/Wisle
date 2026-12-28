// app/workspace-panel.js — First-class #workspace-page overlay decoupled from #settings.
// @ts-expect-error -- browser cache-busting query string
import { gitStatusLine } from '../ui/settings-hub.js?v=20261028-mobile';
// @ts-expect-error -- query-stamped import for browser ESM cache busting
import { preserveFocusAcrossRender } from '../ui/surfaces.js?v=20261025-anchored-menus';
// @ts-expect-error -- browser cache-busting query string
import { clearButtonBusy } from '../ui/button-busy.js?v=20261021-button-feedback';
// @ts-expect-error -- browser cache-busting query string
import { openAutomationPane, renderAutomationInto } from './automation.js?v=20261209-terminal-auto';
// @ts-expect-error -- browser cache-busting query string
import { surfaceBusy } from './chrome.js?v=20261117-app-split';
// @ts-expect-error -- browser cache-busting query string
import { state, workspaceBody, workspacePage, workspaceTitle } from './context.js?v=20261117-app-split';
// @ts-expect-error -- browser cache-busting query string
import { AppEvents, emit } from './events.js?v=20261117-app-split';
// @ts-expect-error -- browser cache-busting query string
import { openFilesPane, renderFilesInto } from './files.js?v=20261117-app-split';
// @ts-expect-error -- browser cache-busting query string
import { gitCapsuleNode, refreshGit } from './git.js?v=20261117-app-split';
// @ts-expect-error -- browser cache-busting query string
import { navigationBusy, scheduleNavigation } from './navigation.js?v=20261117-app-split';
// @ts-expect-error -- browser cache-busting query string
import { descNode, tabListNode } from './nodes.js?v=20261117-app-split';
// @ts-expect-error -- browser cache-busting query string
import { clearExclusiveDialogs, currentRow, isCloudViewer } from './selectors.js?v=20261117-app-split';
// @ts-expect-error -- browser cache-busting query string
import { detachTerminalView, openTerminalTab, renderTerminalInto } from './terminal.js?v=20261209-terminal-auto';
// @ts-expect-error -- browser cache-busting query string
import { openChangesTab, renderDiffInto } from './work-panes.js?v=20261117-app-split';

const renderDialog = () => emit(AppEvents.RENDER_DIALOG);
const renderScreen = () => emit(AppEvents.RENDER_SCREEN);
const renderSheet = () => emit(AppEvents.RENDER_SHEET);
const setDrawerOpen = (/** @type {any} */ open = undefined) => emit(AppEvents.DRAWER_SET_OPEN, open);

const workspaceScroll = new Map();

/**
 * Load the active workspace tab's data from the paired Host.
 * @param {string} tab
 */
function activateWorkspaceTab(tab) {
  if (tab === 'files') openFilesPane();
  else if (tab === 'terminal') openTerminalTab();
  else if (tab === 'automation') openAutomationPane();
  else openChangesTab();
}

/**
 * Open the dedicated first-class Workspace overlay (#workspace-page).
 * @param {string} [tab]
 */
export function openWorkspace(tab) {
  if (navigationBusy()) return;
  if (tab) state.wsTab = tab;
  state.pickerSheet = '';
  state.pickerPage = '';
  state.attachOpen = false;
  state.newSession = null;
  state.history = null;
  state.sessionMenu = '';
  state.workspaceMenu = '';
  state.subagentSheet = false;
  state.approvalInboxOpen = false;
  state.gitDialog = '';
  state.settingsOpen = false;
  state.settingsPane = '';
  state.settingsParentPane = '';
  state.sessionsOpen = false;
  state.botsOpen = false;
  clearExclusiveDialogs();
  setDrawerOpen(false);
  renderSheet();
  renderDialog();
  state.workspaceOpen = true;
  refreshGit();
  activateWorkspaceTab(state.wsTab || 'changes');
  renderWorkspace();
  renderScreen();
}

/**
 * Convenience helper matching the previous `openWorkspaceTab(tab)` signature.
 * @param {string} tab
 */
export function openWorkspaceTab(tab) {
  openWorkspace(tab);
}

/** Close the Workspace overlay and cleanly detach any mounted PTY terminal view. */
export function closeWorkspace() {
  detachTerminalView();
  if (!state.workspaceOpen) return;
  state.workspaceOpen = false;
  renderScreen();
}

export function renderWorkspace() {
  scheduleNavigation();
  if (!state.workspaceOpen || !workspacePage || !workspaceBody) return;
  const tab = state.wsTab || 'changes';
  const savedScroll = workspaceScroll.get(tab) || 0;
  queueMicrotask(() => { workspaceBody.scrollTop = savedScroll; });

  const row = currentRow();
  if (workspaceTitle) {
    workspaceTitle.textContent = row?.workspaceTitle || '工作区';
  }

  preserveFocusAcrossRender(workspaceBody, () => {
    detachTerminalView();
    clearButtonBusy(workspaceBody);
    workspaceBody.replaceChildren();
    surfaceBusy(workspaceBody, false);

    if (state.sessionId && state.cwd) {
      const gitBlock = document.createElement('div');
      gitBlock.className = 'git-block';
      if (!state.gitAuthError && !isCloudViewer()) gitBlock.append(gitCapsuleNode());
      gitBlock.append(descNode(state.gitAuthError || gitStatusLine(state.gitStatus), 'row-desc git-status-line'));
      workspaceBody.append(gitBlock);
    }

    const tabs = tabListNode({
      tabs: [
        { id: 'changes', label: '更改', idAttr: 'ws-tab-changes', controls: 'ws-tabpanel', focusKey: 'ws:tab:changes' },
        { id: 'files', label: '文件', idAttr: 'ws-tab-files', controls: 'ws-tabpanel', focusKey: 'ws:tab:files' },
        { id: 'terminal', label: '终端', idAttr: 'ws-tab-terminal', controls: 'ws-tabpanel', focusKey: 'ws:tab:terminal' },
        { id: 'automation', label: '自动化', idAttr: 'ws-tab-automation', controls: 'ws-tabpanel', focusKey: 'ws:tab:automation' },
      ],
      activeId: tab,
      label: '工作区视图',
      className: 'ws-tabs',
      tabClassName: 'ws-tab',
      onSelect: (/** @type {string} */ id) => {
        state.wsTab = id;
        activateWorkspaceTab(id);
        renderWorkspace();
      },
    });
    workspaceBody.append(tabs);

    const panel = document.createElement('div');
    panel.id = 'ws-tabpanel';
    panel.setAttribute('role', 'tabpanel');
    const activeWsTabId = tab === 'files' || tab === 'terminal' || tab === 'automation'
      ? `ws-tab-${tab}`
      : 'ws-tab-changes';
    panel.setAttribute('aria-labelledby', activeWsTabId);
    panel.style.display = 'flex';
    panel.style.flexDirection = 'column';
    panel.style.gap = tab === 'changes' ? '12px' : '24px';

    if (tab === 'files') {
      renderFilesInto(panel);
    } else if (tab === 'terminal') {
      renderTerminalInto(panel);
    } else if (tab === 'automation') {
      renderAutomationInto(panel);
    } else if (state.transport === 'chisacode' || state.transport === 'cloud') {
      renderDiffInto(panel);
    } else {
      panel.append(descNode(state.gitStatus.hasWorkingTreeChanges
        ? '有未提交更改'
        : '暂无未提交更改'));
    }
    workspaceBody.append(panel);
  }, { scrollTarget: workspaceBody, fallbackElement: () => workspaceTitle });
}

workspaceBody?.addEventListener('scroll', () => {
  workspaceScroll.set(state.wsTab || 'changes', workspaceBody.scrollTop);
});
