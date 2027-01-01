import { sessionOwner } from '../ui/session-owner.js?v=20260906-interaction';
import { sessionTitle, isBlankSession } from '../conversation/title.js';
import { h } from '../ui/dom.js';
// @ts-expect-error -- query-stamped import for browser ESM cache busting
import { preserveFocusAcrossRender } from '../ui/surfaces.js?v=20261025-anchored-menus';
import { createStatusGlyph } from '../ui/status-indicator.js';
import { groupSessionRows, visibleSessionRows, isSubagentRow, parentSessionIdOf } from '../chisacode/directory.js?v=20261115-subagents';
import { workspaceDrawerSections } from '../host/catalog.js';
import { resolveCloudSourceBadge } from '../host/peer-provenance.js';
import { hostCall } from '../host/backend.js';
import { requestNotificationPermission } from '../ui/notifications.js';
import { operationError, showBanner } from './chrome.js?v=20261117-app-split';
import { drawerAccount, drawerAccountName, drawerAvatar, drawerDirectory, drawerStatus, el, navSessionsCount, search, sessionList, state } from './context.js?v=20261117-app-split';
import { AppCommands, AppEvents, emit, invoke } from './events.js?v=20261117-app-split';
import { scheduleNativeSnapshot } from './native.js?v=20261117-app-split';
import { navigationBusy, scheduleNavigation } from './navigation.js?v=20261117-app-split';
import { descNode, folderIcon, sourceBadgeNode } from './nodes.js?v=20261117-app-split';
import { clearExclusiveDialogs, isCloudViewer } from './selectors.js?v=20261117-app-split';

const openSession = (/** @type {any} */ sessionId = undefined, /** @type {any} */ opts = undefined) => invoke(AppCommands.SESSION_OPEN, sessionId, opts);
const runReconnectResync = () => invoke(AppCommands.CONNECT_RESYNC);
const renderDialog = () => emit(AppEvents.RENDER_DIALOG);
const syncSubagentButton = (/** @type {any} */ row = undefined) => emit(AppEvents.HEADER_SYNC_SUBAGENT, row);
const createWorkspaceSession = (/** @type {any} */ workspaceId = undefined, /** @type {any} */ extra = undefined) => invoke(AppCommands.NEW_SESSION_CREATE_WORKSPACE, workspaceId, extra);
const renderSheet = () => emit(AppEvents.RENDER_SHEET);
const renderScreen = () => emit(AppEvents.RENDER_SCREEN);
const setDrawerOpen = (/** @type {any} */ open = undefined) => emit(AppEvents.DRAWER_SET_OPEN, open);
const call = (/** @type {any[]} */ ...args) => invoke(AppCommands.SESSION_CALL, ...args);
const openHistorySheet = (/** @type {any} */ opts = undefined) => emit(AppEvents.SESSION_OPEN_HISTORY, opts);
const sheetTrigger = () => invoke(AppCommands.SHEETS_TRIGGER);

export function openSessionsPage() {
  if (navigationBusy()) return;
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
  clearExclusiveDialogs();
  renderSheet(); renderDialog();
  setDrawerOpen(false);
  state.sessionsOpen = true;
  renderSessions();
  renderScreen();
}

export function openSubagentSheet() {
  if (!state.sessionId || navigationBusy()) return;
  state.sessionMenu = '';
  state.workspaceMenu = '';
  state.pickerSheet = '';
  state.pickerPage = '';
  state.attachOpen = false;
  state.history = null;
  state.newSession = null;
  state.approvalInboxOpen = false;
  state.gitDialog = '';
  setDrawerOpen(false);
  state.subagentSheet = true;
  void loadSubagentCatalog(state.sessionId);
  renderSheet();
}

export function openApprovalInbox() {
  if (navigationBusy()) return;
  void requestNotificationPermission();
  state.sessionMenu = '';
  state.workspaceMenu = '';
  state.pickerSheet = '';
  state.pickerPage = '';
  state.attachOpen = false;
  state.history = null;
  state.newSession = null;
  state.subagentSheet = false;
  state.gitDialog = '';
  clearExclusiveDialogs();
  setDrawerOpen(false);
  state.approvalInboxOpen = !state.approvalInboxOpen;
  renderSheet();
  renderDialog();
}

/**
 * Extract direct-child catalog rows from `session.projections` values.
 * Returns null when the host does not expose `subagentCatalog` so the caller
 * can fall back to legacy `subagent.list` (including test/fake bridges).
 * @param {any} value
 * @returns {Array<object> | null}
 */
function catalogEntriesFromProjections(value) {
  const catalog = value?.values?.subagentCatalog;
  if (!Array.isArray(catalog)) return null;
  return catalog.filter((/** @type {any} */ entry) => Boolean(entry && typeof entry.id === 'string' && entry.id));
}

/**
 * Read direct-child subagent catalog rows from the parent's `subagentCatalog`
 * projection, falling back to legacy `subagent.list` only when the projection
 * is absent or unreadable. Legacy `subagent.list` maps to `/api/subagent/list`
 * on the host bridge, which returns 404 on current hosts that instead expose
 * the `subagentCatalog` projection via `session/projections`.
 * @param {string} parentSessionId
 * @returns {Promise<Array<object>>}
 */
async function fetchSubagentCatalogEntries(parentSessionId) {
  try {
    const result = await call('session.projections', { sessionId: parentSessionId });
    const value = result?.value !== undefined ? result.value : result;
    const fromProjections = catalogEntriesFromProjections(value);
    if (fromProjections !== null) return fromProjections;
  } catch {
    // Older hosts without session/projections fall through to subagent.list.
  }
  const result = await call('subagent.list', { parentSessionId });
  const value = result?.value !== undefined ? result.value : result;
  return Array.isArray(value?.entries) ? value.entries : [];
}

/**
 * The subagent catalog supplements loaded rows and decides whether the header
 * entry exists at all: children archived or missing from `session.list`
 * only appear here. Stale replies never land on a different session.
 */
export async function loadSubagentCatalog(parentSessionId) {
  if (!parentSessionId) return;
  const owner = sessionOwner(state);
  state.subagentCatalog = { sessionId: parentSessionId, loading: true, error: '', entries: [] };
  renderSheet();
  const keep = () => owner.owns()
    && state.sessionId === parentSessionId
    && state.subagentCatalog?.sessionId === parentSessionId;
  try {
    const entries = await fetchSubagentCatalogEntries(parentSessionId);
    if (!keep()) return;
    state.subagentCatalog = {
      sessionId: parentSessionId,
      loading: false,
      error: '',
      entries,
    };
  } catch (error) {
    if (!keep()) return;
    state.subagentCatalog = {
      sessionId: parentSessionId,
      loading: false,
      error: error?.message || (state.transport === 'cloud' ? '云端服务无响应' : '桌面端无响应'),
      entries: [],
    };
  }
  renderSheet();
  syncSubagentButton();
}

/** @param {string} sessionId */
function pendingLabel(sessionId) {
  if (!sessionId) return '';
  if (state.pendingApprovals.some((/** @type {any} */ item) => (item.sessionId || state.sessionId) === sessionId)) return '等待审批';
  return state.pendingQuestions.some((/** @type {any} */ item) => item.sessionId === sessionId) ? '等待回答' : '';
}

/** @param {any} entity @param {string} [fallbackId] @param {any} [parentWorkspace] */
function createSourceBadge(entity, fallbackId = '', parentWorkspace = null) {
  if (state.transport !== 'cloud') return null;
  const externalCloud = state.cloud?.serverMode === 'self-hosted';
  const merged = parentWorkspace && entity && !entity.shareSource && !entity.originMachineId
    ? {
      ...entity,
      shareSource: parentWorkspace.shareSource || '',
      originMachineId: parentWorkspace.originMachineId || '',
      originDeviceId: parentWorkspace.originDeviceId || '',
      originHostName: parentWorkspace.originHostName || '',
      originPlatform: parentWorkspace.originPlatform || '',
    }
    : entity;
  return sourceBadgeNode(
    resolveCloudSourceBadge(merged, { isCloud: true, devices: state.cloud?.devices, fallbackId }),
    { externalCloud },
  );
}

/** @param {any} row */
function createSessionMoreButton(row) {
  const more = document.createElement('button');
  more.type = 'button';
  more.className = 'session-more';
  if (row.sessionId) more.dataset.focusKey = `session:more:${row.sessionId}`;
  more.setAttribute('aria-label', '会话操作');
  more.textContent = '⋯';
  more.addEventListener('click', (event) => {
    event.stopPropagation();
    clearExclusiveDialogs();
    state.sessionMenu = row.sessionId;
    renderSheet();
    renderDialog();
  });
  return more;
}

/** @param {any} row @param {string} pending @param {boolean} unread @param {number} subagentCount */
function sessionMetaText(row, pending, unread, subagentCount) {
  return [
    pending,
    subagentCount > 0 ? `${subagentCount} 个子智能体` : '',
    row.running ? '运行中' : '',
    unread ? '未读' : '',
    row.searchSnippet || '',
  ].filter(Boolean).join(' · ');
}

function sessionRowNode(row, { subagentCount = 0, parentWorkspace = null } = {}) {
  const wrap = document.createElement('div');
  wrap.className = 'session-row';
  if (row.sessionId) wrap.dataset.sessionId = row.sessionId;
  const button = document.createElement('button');
  button.type = 'button';
  button.className = `session${row.sessionId === state.sessionId ? ' active' : ''}`;
  if (row.sessionId) button.dataset.focusKey = `session:open:${row.sessionId}`;
  const title = document.createElement('b');
  title.textContent = sessionTitle(row);
  const sourceBadge = createSourceBadge(row, row.sessionId, parentWorkspace);
  const pending = pendingLabel(row.sessionId);
  const unread = state.resultFeed.unread.has(row.sessionId);
  const status = pending ? 'wait' : row.running ? 'run' : unread ? 'unread' : '';
  const metaText = sessionMetaText(row, pending, unread, subagentCount);
  wrap.dataset.state = status;
  const dot = document.createElement('span');
  dot.className = 'session-state';
  dot.setAttribute('aria-hidden', 'true');
  if (status === 'run' || status === 'wait') {
    dot.append(createStatusGlyph(status, { className: 'session-state-glyph', size: 12 }));
  }
  if (sourceBadge) {
    const titleRow = document.createElement('span');
    titleRow.className = 'session-title-row';
    titleRow.append(title, sourceBadge);
    button.append(dot, titleRow);
  } else {
    button.append(dot, title);
  }
  if (metaText) {
    const meta = document.createElement('span');
    meta.className = 'session-meta';
    meta.textContent = metaText;
    button.append(meta);
  }
  button.setAttribute('aria-label', [sessionTitle(row), sourceBadge?.textContent || '', metaText].filter(Boolean).join(' · '));
  button.addEventListener('click', () => {
    if (row.archived) return;
    openSession(row.sessionId).catch((error) => showBanner(error.message));
  });
  wrap.append(button);
  if (!isCloudViewer() && (state.transport === 'chisacode' || state.transport === 'cloud')) {
    wrap.append(createSessionMoreButton(row));
  }
  return wrap;
}

function chevronIcon() {
  return h('svg', { width: '12', height: '12', viewBox: '0 0 12 12', fill: 'none', 'aria-hidden': 'true' },
    h('path', { d: 'M4.5 2.5 8 6l-3.5 3.5', stroke: 'currentColor', 'stroke-width': '1.5', 'stroke-linecap': 'round', 'stroke-linejoin': 'round' }));
}

function workspaceHeadNode(workspace, { count = 0 } = {}) {
  const wrap = document.createElement('div');
  wrap.className = 'session-row workspace-head';
  if (workspace.workspaceId) wrap.dataset.workspaceId = workspace.workspaceId;
  const expanded = state.expandedWorkspaces[workspace.workspaceId] !== false;
  wrap.dataset.expanded = expanded ? 'true' : 'false';
  const expand = document.createElement('button');
  expand.type = 'button';
  expand.className = 'session workspace-toggle';
  expand.dataset.focusKey = `ws:toggle:${workspace.workspaceId || ''}`;
  expand.setAttribute('aria-expanded', expanded ? 'true' : 'false');
  expand.setAttribute('aria-label', `${expanded ? '折叠' : '展开'}工作区 ${workspace.title || workspace.path || ''}`.trim());
  const lead = document.createElement('span');
  lead.className = 'workspace-lead';
  const chevron = chevronIcon();
  chevron.classList.add('workspace-chevron');
  const folder = folderIcon();
  folder.classList.add('workspace-folder');
  lead.append(chevron, folder);
  const text = document.createElement('span');
  text.className = 'workspace-text';
  const title = document.createElement('b');
  title.textContent = workspace.title || workspace.path || workspace.workspaceId;
  const sourceBadge = createSourceBadge(workspace, workspace.workspaceId);
  const path = document.createElement('span');
  path.className = 'workspace-path';
  path.textContent = workspace.path || '通用对话';
  path.title = workspace.path || '通用对话';
  if (sourceBadge) {
    const titleRow = document.createElement('span');
    titleRow.className = 'workspace-title-row';
    titleRow.append(title, sourceBadge);
    text.append(titleRow, path);
  } else {
    text.append(title, path);
  }
  expand.append(lead, text);
  if (count > 0) {
    const badge = document.createElement('span');
    badge.className = 'workspace-count';
    badge.textContent = String(count);
    expand.append(badge);
  }
  expand.addEventListener('click', () => {
    state.expandedWorkspaces[workspace.workspaceId] = !expanded;
    renderSessions();
  });
  wrap.append(expand);
  if (isCloudViewer()) return wrap;
  const add = document.createElement('button');
  add.type = 'button';
  add.className = 'session-more';
  add.dataset.focusKey = `ws:new:${workspace.workspaceId || ''}`;
  add.setAttribute('aria-label', '在此工作区新建会话');
  add.textContent = '+';
  add.addEventListener('click', (event) => {
    event.stopPropagation();
    void createWorkspaceSession(workspace.workspaceId);
  });
  const more = document.createElement('button');
  more.type = 'button';
  more.className = 'session-more';
  more.dataset.focusKey = `ws:more:${workspace.workspaceId || ''}`;
  more.setAttribute('aria-label', '工作区操作');
  more.textContent = '⋯';
  more.addEventListener('click', (event) => {
    event.stopPropagation();
    clearExclusiveDialogs();
    state.workspaceMenu = workspace.workspaceId;
    renderSheet();
    renderDialog();
  });
  wrap.append(add, more);
  return wrap;
}

function drawerFootButton(label, { disabled = false, onClick, focusKey = '' }) {
  const button = document.createElement('button');
  button.type = 'button';
  button.className = 'session-list-action';
  button.disabled = disabled;
  if (focusKey) button.setAttribute('data-focus-key', focusKey);
  button.textContent = label;
  button.addEventListener('click', onClick);
  return button;
}

function appendGroupedRows(nodes, rows, { inWorkspace = false, parentWorkspace = null } = {}) {
  for (const group of groupSessionRows(rows)) {
    const rowNode = sessionRowNode(group.row, { subagentCount: group.subagentCount, parentWorkspace });
    if (inWorkspace) rowNode.classList.add('in-workspace');
    nodes.push(rowNode);
  }
}

/**
 * @param {any[]} nodes
 * @param {boolean} busy
 */
function appendSessionsError(nodes, busy) {
  if (!state.sessionsError) return;
  nodes.push(descNode(state.sessionsError, 'row-desc drawer-empty'));
  nodes.push(drawerFootButton('重试加载会话', { disabled: busy, focusKey: 'sessions:retry', onClick: () => runReconnectResync() }));
}

export function renderSessions() {
  const query = state.query.trim();
  // Blank rows may enter state.sessions live via host/session-added; the
  // desktop reuses blank as New Session, so the drawer hides them until a
  // title or first turn lands (LIST-006).
  const rows = state.sessions.filter((row) => !row.archived && !isBlankSession(row));
  /** @type {any[]} */
  const nodes = [];
  sessionList.classList.toggle('surface-busy', state.searchLoading);
  sessionList.setAttribute('aria-busy', String(state.searchLoading));
  // On the full-screen sessions page each group's rows live inside one card;
  // the group head stays outside on the canvas.
  const cardOfRows = (rowNodes) => {
    const card = document.createElement('div');
    card.className = 'card list-card';
    card.append(...rowNodes);
    return card;
  };
  const collectRows = (rows, options) => {
    const sink = [];
    appendGroupedRows(sink, rows, options);
    return sink;
  };
  if (query) {
    const hits = Array.isArray(state.searchHits) ? state.searchHits : [];
    if (!state.searchLoading && !hits.length) {
      nodes.push(descNode('没有匹配的会话'));
    } else if (!state.searchLoading) {
      nodes.push(cardOfRows(hits.map((hit) => sessionRowNode(hit))));
      if (state.searchHasMore) {
        nodes.push(descNode('还有更多结果，请改用更精确的词'));
      }
    }
  } else if (state.sessionView === 'grouped') {
    const { sections, ungrouped } = workspaceDrawerSections(rows, state.workspaces);
    for (const section of sections) {
      const group = document.createElement('div');
      group.className = 'ws-group';
      group.append(workspaceHeadNode(section.workspace, { count: visibleSessionRows(section.rows).length }));
      if (state.expandedWorkspaces[section.workspace.workspaceId] !== false) {
        group.append(cardOfRows(collectRows(section.rows, { inWorkspace: true, parentWorkspace: section.workspace })));
      }
      nodes.push(group);
    }
    if (ungrouped.length) {
      const group = document.createElement('div');
      group.className = 'ws-group';
      if (sections.length) group.append(descNode('通用对话', 'row-desc session-section-label'));
      group.append(cardOfRows(collectRows(ungrouped)));
      nodes.push(group);
    }
  } else if (rows.length) {
    nodes.push(cardOfRows(collectRows(rows)));
  }
  if (!query) appendSessionsError(nodes, state.catalogBusy === true);
  if ((state.transport === 'chisacode' || state.transport === 'cloud') && !query) {
    nodes.push(drawerFootButton(
      state.sessionView === 'grouped' ? '平铺列表' : '按工作区分组',
      {
        focusKey: 'sessions:view-toggle',
        onClick: () => {
          state.sessionView = state.sessionView === 'grouped' ? 'flat' : 'grouped';
          renderSessions();
        },
      },
    ));
    nodes.push(drawerFootButton('已归档会话', { focusKey: 'sessions:archived', onClick: () => openHistorySheet() }));
  }
  preserveFocusAcrossRender(
    sessionList,
    () => { sessionList.replaceChildren(...nodes); },
    { scrollTarget: sessionList, fallbackElement: () => el('sessions-title') },
  );
  renderDrawer(rows);
  syncSubagentButton();
  scheduleNativeSnapshot();
}

/** @param {any} row */
function rowUpdatedAt(row) {
  return Number(row?.updatedAtMs ?? row?.updatedAt ?? row?.lastActivityAtMs ?? 0) || 0;
}

/** @param {any[]} rows */
function sortDrawerRows(rows) {
  if (state.drawerSortMode !== 'recent') return rows;
  return [...rows].sort((a, b) => rowUpdatedAt(b) - rowUpdatedAt(a));
}

/** @param {any[]} rows @param {string} query */
function filterDrawerRowsInline(rows, query) {
  const q = query.trim().toLowerCase();
  if (!q) return rows;
  return rows.filter((row) => {
    const title = sessionTitle(row).toLowerCase();
    const ws = String(row.workspaceTitle || row.cwd || '').toLowerCase();
    return title.includes(q) || ws.includes(q);
  });
}

/** @param {any[]} rows */
function drawerSections(rows) {
  const filter = state.statusFilter || 'all';
  for (const button of el('session-filters')?.querySelectorAll('button') || []) {
    button.setAttribute('aria-pressed', String(button.dataset.filter === filter));
  }
  const inlineFiltered = filterDrawerRowsInline(rows, state.drawerFilterQuery || '');
  const sorted = sortDrawerRows(inlineFiltered);
  if (state.sessionView === 'flat') {
    const matched = filter === 'all' ? sorted : sorted.filter((row) => {
      if (filter === 'waiting') return Boolean(pendingLabel(row.sessionId));
      if (filter === 'running') return row.running;
      return state.resultFeed.unread.has(row.sessionId);
    });
    return { sections: [], ungrouped: matched, filter, workspaceCount: (state.workspaces?.items || []).length };
  }
  if (filter === 'all') {
    const grouped = workspaceDrawerSections(sorted, state.workspaces);
    const hasQuery = Boolean((state.drawerFilterQuery || '').trim());
    const visibleSections = hasQuery
      ? grouped.sections.filter((/** @type {any} */ s) => s.rows.length > 0 || String(s.workspace.title || s.workspace.path || '').toLowerCase().includes(state.drawerFilterQuery.trim().toLowerCase()))
      : grouped.sections;
    return { sections: visibleSections, ungrouped: grouped.ungrouped, filter, workspaceCount: visibleSections.length };
  }
  const ungrouped = sorted.filter((row) => {
    if (filter === 'waiting') return Boolean(pendingLabel(row.sessionId));
    if (filter === 'running') return row.running;
    return state.resultFeed.unread.has(row.sessionId);
  });
  return { sections: [], ungrouped, filter, workspaceCount: (state.workspaces?.items || []).length };
}

function syncDrawerToolbar() {
  const filterToggle = el('drawer-filter-toggle');
  const filterBox = el('drawer-inline-filter');
  const fulltextLabel = el('drawer-fulltext-label');
  const filterOpen = Boolean(state.drawerFilterOpen);
  filterToggle?.setAttribute('aria-expanded', String(filterOpen));
  filterBox?.classList.toggle('hidden', !filterOpen);
  if (fulltextLabel) {
    const q = (state.drawerFilterQuery || '').trim();
    fulltextLabel.textContent = q
      ? (state.transport === 'cloud' ? `在云端全文搜索「${q}」` : `在桌面端全文搜索「${q}」`)
      : '全文搜索会话…';
  }
  const sortToggle = el('drawer-sort-toggle');
  const viewBar = el('drawer-view-bar');
  const viewBtn = el('drawer-view-toggle');
  const sortBtn = el('drawer-sort-mode');
  const sortOpen = Boolean(state.drawerSortMenuOpen);
  sortToggle?.setAttribute('aria-expanded', String(sortOpen));
  viewBar?.classList.toggle('hidden', !sortOpen);
  if (viewBtn) {
    const grouped = state.sessionView !== 'flat';
    viewBtn.textContent = grouped ? '分组' : '平铺';
    viewBtn.setAttribute('aria-pressed', String(grouped));
  }
  if (sortBtn) {
    const recent = state.drawerSortMode === 'recent';
    sortBtn.textContent = recent ? '最近更新' : '默认顺序';
    sortBtn.setAttribute('aria-pressed', String(recent));
  }
}

/** @param {boolean} viewer @param {string} filter */
function drawerEmptyLabel(viewer, filter) {
  if (filter !== 'all') return '当前没有符合条件的会话。';
  return viewer ? '当前工作区暂无可查看的会话。' : '还没有会话，选择工作区或开始新会话。';
}

/** The sidebar mirrors the desktop workspace tree and keeps every row action. */
export function renderDrawer(visibleRows) {
  const rows = Array.isArray(visibleRows)
    ? visibleRows
    : state.sessions.filter((row) => !row.archived && !isBlankSession(row));
  const viewer = isCloudViewer();
  for (const id of ['new-chat-top', 'new-session', 'drawer-add-workspace', 'sessions-new']) {
    el(id).classList.toggle('hidden', viewer);
  }
  navSessionsCount.textContent = String(visibleSessionRows(rows).length);
  const host = (state.hostName || '我的电脑').trim() || '我的电脑';
  drawerAvatar.textContent = host.charAt(0);
  drawerAccountName.textContent = host;
  drawerAccount.title = `${host} · 连接详情`;
  drawerStatus.replaceChildren();
  const busy = state.catalogBusy === true;
  drawerDirectory.classList.toggle('surface-busy', busy);
  drawerDirectory.setAttribute('aria-busy', String(busy));
  /** @type {any[]} */
  const nodes = [];
  const { sections, ungrouped, filter, workspaceCount } = drawerSections(rows);
  const wsHeading = el('drawer-ws-heading');
  if (wsHeading) wsHeading.textContent = `工作区 · ${workspaceCount}`;
  syncDrawerToolbar();
  for (const section of sections) {
    const group = document.createElement('div');
    group.className = 'drawer-workspace';
    group.append(workspaceHeadNode(section.workspace, { count: visibleSessionRows(section.rows).length }));
    if (state.expandedWorkspaces[section.workspace.workspaceId] !== false) {
      const children = [];
      appendGroupedRows(children, section.rows, { inWorkspace: true, parentWorkspace: section.workspace });
      if (children.length) group.append(...children);
      else group.append(descNode('暂无会话', 'row-desc drawer-empty'));
    }
    nodes.push(group);
  }
  if (ungrouped.length) {
    if (filter === 'all') nodes.push(descNode('通用对话', 'row-desc session-section-label'));
    appendGroupedRows(nodes, ungrouped);
  }
  if (!busy && !sections.length && !ungrouped.length && !state.sessionsError) {
    nodes.push(descNode(drawerEmptyLabel(viewer, filter), 'row-desc drawer-empty'));
  }
  appendSessionsError(nodes, busy);
  if (state.transport === 'chisacode' || state.transport === 'cloud') {
    nodes.push(drawerFootButton('已归档会话', { focusKey: 'drawer:archived', onClick: () => openHistorySheet() }));
  }
  preserveFocusAcrossRender(
    drawerDirectory,
    () => { drawerDirectory.replaceChildren(...nodes); },
    { scrollTarget: drawerDirectory, fallbackElement: () => el('drawer')?.querySelector('h2') || null },
  );
  if (state.sessionMenu || state.workspaceMenu) {
    const trigger = sheetTrigger();
    if (trigger) scheduleNavigation();
    else { state.sessionMenu = ''; state.workspaceMenu = ''; renderSheet(); }
  }
}

async function runSessionSearch(query) {
  const paired = state.chisacode || state.cloud;
  if (!paired || !query) {
    state.searchHits = null;
    state.searchHasMore = false;
    state.searchLoading = false;
    renderSessions();
    return;
  }
  state.searchLoading = true;
  renderSessions();
  try {
    const result = await hostCall(paired.client, 'session.search', { query, limit: 20 });
    if ((state.chisacode || state.cloud) !== paired || state.query.trim() !== query) return;
    const byId = new Map(state.sessions.map((row) => [row.sessionId, row]));
    const items = Array.isArray(result.items) ? result.items : [];
    state.searchHits = items.slice(0, 20)
      .map((item) => ({
        ...(byId.get(item.sessionId) || { sessionId: item.sessionId, projections: { values: {} } }),
        searchSnippet: item.snippet || '',
      }))
      .filter((hit) => !isSubagentRow(hit));
    state.searchHasMore = result.hasMore === true || items.length > 20;
    state.searchLoading = false;
    renderSessions();
  } catch (error) {
    if ((state.chisacode || state.cloud) !== paired) return;
    state.searchLoading = false;
    state.searchHits = [];
    state.searchHasMore = false;
    console.warn('[mobile/web/app/drawer.js] session search failed', error?.message || (state.transport === 'cloud' ? '云端服务无响应' : '桌面端无响应'));
    state.banner = '搜索失败，请稍后重试。';
    operationError(state.banner, () => runSessionSearch(state.query.trim()));
    renderSessions();
  }
}

// —— 会话操作（重命名 / 重新生成标题 / 归档 / 删除）与已归档历史 —— //

let searchTimer = 0;

search.addEventListener('input', () => {
  state.query = search.value;
  // Switch the drawer into search mode immediately so the full list never
  // shows (or gets re-painted by live frames) during the debounce window.
  state.searchLoading = Boolean(state.query.trim());
  if (!state.searchLoading) {
    state.searchHits = null;
    state.searchHasMore = false;
  }
  renderSessions();
  clearTimeout(searchTimer);
  searchTimer = setTimeout(() => {
    void runSessionSearch(state.query.trim());
  }, 200);
});

el('drawer-filter-input')?.addEventListener('input', (/** @type {Event} */ event) => {
  state.drawerFilterQuery = /** @type {HTMLInputElement} */ (event.target).value || '';
  renderDrawer();
});

el('drawer-fulltext-search')?.addEventListener('click', () => {
  const q = (state.drawerFilterQuery || '').trim();
  openSessionsPage();
  if (q) {
    search.value = q;
    state.query = q;
    state.searchLoading = true;
    renderSessions();
    void runSessionSearch(q);
  }
  search.focus();
});
