import { gitPillLabel as gitPillText } from '../git/quick.js';
import { isSubagentRow, directSubagentRows } from '../chisacode/directory.js?v=20261115-subagents';
import { sessionTitle } from '../conversation/title.js';
import { resolveCloudSourceBadge } from '../host/peer-provenance.js';
import { updateDocumentTitle } from './chrome.js?v=20261117-app-split';
import { approvalInboxBtn, approvalInboxCount, blankWorkspaceChip, chatTitle, composer, gitPill, gitPillCount, gitPillLabel, hostLine, phone, sendBtn, state, stopBtn, store, subagentsBtn } from './context.js?v=20261117-app-split';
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

export function renderHeader() {
  const row = currentRow();
  updateDocumentTitle();
  chatTitle.textContent = row ? sessionTitle(row) : (state.cloud?.spaceName || '新会话');
  const hostInfo = headerHostInfo(row);
  hostLine.textContent = hostInfo.label;
  hostLine.title = hostInfo.title;
  phone.dataset.sessionId = row?.sessionId || '';
  document.getElementById('session-details')?.classList.toggle('hidden', !state.sessionId);
  const showPill = Boolean(state.cwd) && !state.gitAuthError && store.gitTitle &&
    (state.gitStatus.refName != null || (!isCloudViewer() && state.gitStatus.isRepo === false));
  gitPill.classList.toggle('hidden', !showPill);
  if (!showPill && state.gitDialog === 'menu') { state.gitDialog = ''; renderSheet(); }
  // The center slot is either the Git pill or the session title, never both.
  chatTitle.classList.toggle('hidden', showPill);
  if (showPill) {
    const hasRef = state.gitStatus.refName != null;
    gitPillLabel.textContent = gitPillText(state.gitStatus, state.gitAuthError);
    gitPillCount.textContent = hasRef && state.gitStatus.aheadCount > 0 ? `↑${state.gitStatus.aheadCount}` : '';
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
  const visible = Boolean(row && state.sessionId)
    && (isSubagentRow(row)
      || directSubagentRows(state.sessions, state.sessionId).length > 0
      || (catalog?.entries.length ?? 0) > 0);
  subagentsBtn.classList.toggle('hidden', !visible);
  if (!visible && state.subagentSheet && catalog?.loading !== true) {
    state.subagentSheet = false;
    renderSheet();
  }
}
