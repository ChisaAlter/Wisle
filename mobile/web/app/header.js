import { gitPillLabel as gitPillText } from '../git/quick.js';
import { isSubagentRow, directSubagentRows } from '../chisacode/directory.js?v=20261115-subagents';
import { sessionTitle } from '../conversation/title.js';
import { resolveCloudSourceBadge } from '../host/peer-provenance.js';
import { approvalInboxBtn, approvalInboxCount, blankWorkspaceChip, chatTitle, composer, gitPill, gitPillCount, gitPillLabel, hostLine, phone, sendBtn, state, stopBtn, store, subagentsBtn, subagentsCount, topbarGitSep, topbarSourceBadge, topbarStatusDot } from './context.js?v=20261117-app-split';
import { composerOffline, updateDocumentTitle } from './chrome.js?v=20261117-app-split';
import { AppEvents, emit } from './events.js?v=20261117-app-split';
import { scheduleNativeSnapshot } from './native.js?v=20261117-app-split';
import { currentRow, isCloudViewer } from './selectors.js?v=20261117-app-split';

const renderSheet = () => emit(AppEvents.RENDER_SHEET);

function syncRunning() {
  state.running = !state.offlinePeerBanner && currentRow()?.running === true;
  sendBtn.classList.remove('hidden');
  sendBtn.setAttribute('aria-label', state.running ? '加入队列' : '发送消息');
  stopBtn.classList.toggle('hidden', !state.running);
  // Border beam on the composer capsule while the agent is thinking/streaming
  // (desktop InputBar `cardBeam`).
  composer.classList.toggle('is-running', state.running);
}

/** @param {any} row */
function cloudHeaderHostInfo(row) {
  const badge = row || state.sessionId
    ? resolveCloudSourceBadge(row, { isCloud: true, devices: state.cloud?.devices, fallbackId: state.sessionId })
    : null;
  if (badge?.kind === 'live-peer') return { label: badge.label, title: badge.tooltip };
  const spaceName = state.cloud?.spaceName || '';
  const label = badge ? (spaceName ? `云端 · ${spaceName}` : '云端') : (spaceName || '云端空间');
  return { label, title: badge?.tooltip || label };
}

/** @param {any} row */
function headerHostInfo(row) {
  if (state.transport === 'cloud') return cloudHeaderHostInfo(row);
  const direct = row?.workspaceTitle || row?.cwd || '';
  if (direct) return { label: direct, title: direct };
  const chip = blankWorkspaceChip?.textContent?.trim();
  if (chip && chip !== '工作区') return { label: chip, title: chip };
  const first = state.workspaces?.items?.find((item) => item?.title)?.title || '';
  const label = first || '已连接';
  return { label, title: label };
}

function syncTopbarStatusDot() {
  if (!topbarStatusDot) return;
  if (composerOffline() || !state.connected || state.connPhase === 'offline') {
    topbarStatusDot.dataset.status = 'offline';
  } else if (state.offlinePeerBanner || state.timelineLoading || state.running || state.connPhase === 'reconnecting') {
    topbarStatusDot.dataset.status = 'loading';
  } else {
    topbarStatusDot.dataset.status = 'online';
  }
}

/** @param {any} row */
function syncTopbarSourceBadge(row) {
  let badgeLabel = '';
  if (state.transport === 'cloud' && (row || state.sessionId)) {
    const badge = resolveCloudSourceBadge(row, { isCloud: true, devices: state.cloud?.devices, fallbackId: state.sessionId });
    badgeLabel = badge?.label || '';
    if (topbarSourceBadge) {
      topbarSourceBadge.textContent = badgeLabel;
      topbarSourceBadge.title = badge?.tooltip || badgeLabel;
      topbarSourceBadge.classList.toggle('hidden', !badgeLabel);
    }
  } else if (topbarSourceBadge) {
    topbarSourceBadge.textContent = '';
    topbarSourceBadge.classList.add('hidden');
  }
  return badgeLabel;
}

/** @param {any} status */
function formatGitMeta(status) {
  if (status.refName == null) return '';
  const summary = [];
  if (status.hasWorkingTreeChanges) summary.push('•');
  if (status.aheadCount > 0) summary.push(`↑${status.aheadCount}`);
  if (status.behindCount > 0) summary.push(`↓${status.behindCount}`);
  return summary.join(' ');
}

function syncTopbarGitSummary() {
  const showGit = Boolean(state.cwd) && !state.gitAuthError && store.gitTitle &&
    (state.gitStatus.refName != null || (!isCloudViewer() && state.gitStatus.isRepo === false));
  const gitBranchText = showGit ? gitPillText(state.gitStatus, state.gitAuthError) : '';
  const gitMetaText = showGit ? formatGitMeta(state.gitStatus) : '';
  topbarGitSep?.classList.toggle('hidden', !gitBranchText);
  gitPillLabel?.classList.toggle('hidden', !gitBranchText);
  gitPillCount?.classList.toggle('hidden', !gitMetaText);
  if (gitPillLabel) gitPillLabel.textContent = gitBranchText;
  if (gitPillCount) gitPillCount.textContent = gitMetaText;
  return { gitBranchText, gitMetaText };
}

export function renderHeader() {
  const row = currentRow();
  updateDocumentTitle();
  const titleText = row ? sessionTitle(row) : (state.cloud?.spaceName || '新会话');
  chatTitle.textContent = titleText;
  chatTitle.classList.remove('hidden');

  const hostInfo = headerHostInfo(row);
  hostLine.textContent = hostInfo.label;
  hostLine.title = hostInfo.title;
  phone.dataset.sessionId = row?.sessionId || '';
  document.getElementById('session-details')?.classList.toggle('hidden', !state.sessionId);

  syncTopbarStatusDot();
  const badgeLabel = syncTopbarSourceBadge(row);
  const { gitBranchText, gitMetaText } = syncTopbarGitSummary();

  if (gitPill) {
    const parts = [titleText, badgeLabel || hostInfo.label, gitBranchText, gitMetaText].filter(Boolean);
    gitPill.setAttribute('aria-label', `${parts.join(' · ')}，打开工作区与 Git`);
  }

  syncSubagentButton(row);
  syncApprovalInboxButton();
  syncRunning();
  scheduleNativeSnapshot();
}

export function syncApprovalInboxButton() {
  if (!approvalInboxBtn || !approvalInboxCount) return;
  const total = state.pendingApprovals.length + state.pendingQuestions.length;
  approvalInboxBtn.classList.toggle('hidden', total === 0);
  const label = state.pendingQuestions.length ? '待处理请求' : '待处理审批';
  approvalInboxBtn.setAttribute('aria-label', total > 0 ? `${label}（${total} 项）` : label);
  approvalInboxBtn.setAttribute('aria-expanded', String(Boolean(state.approvalInboxOpen)));
  approvalInboxCount.textContent = String(total);
}

/**
 * The header「子智能体」entry mirrors the desktop title-bar lineage menu:
 * visible only while the open conversation owns direct subagents, or is
 * itself a subagent (where the same sheet offers「返回父会话」).
 */
export function syncSubagentButton(row = currentRow()) {
  if (!subagentsBtn) return;
  const catalog = state.subagentCatalog?.sessionId === state.sessionId ? state.subagentCatalog : null;
  const liveCount = state.sessionId ? directSubagentRows(state.sessions, state.sessionId).length : 0;
  const catalogCount = catalog?.entries.length ?? 0;
  const totalCount = Math.max(liveCount, catalogCount);
  const visible = Boolean(row && state.sessionId)
    && (isSubagentRow(row) || totalCount > 0);
  subagentsBtn.classList.toggle('hidden', !visible);
  if (subagentsCount) {
    subagentsCount.textContent = String(totalCount);
    subagentsCount.classList.toggle('hidden', totalCount <= 0);
  }
  subagentsBtn.setAttribute('aria-label', totalCount > 0 ? `子智能体（${totalCount} 个）` : '子智能体');
  if (!visible && state.subagentSheet && catalog?.loading !== true) {
    state.subagentSheet = false;
    renderSheet();
  }
}
