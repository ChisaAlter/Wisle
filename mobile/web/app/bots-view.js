// app/bots-view.js — compact mobile "大肥鱼" overview, Needs You quick-reply
// (inline chips + 5s undo toast + quick reassign), Access approval, and Group chat
// (threads, new thread, room/thread rename, local hide/reopen, create group)
// riding E2EE or Wisle Cloud `dshBots.rpc` + live `dshBots.events`.
import { createBotsBridge, normalizeGroupThreads, buildBotsDigest, buildQuickAnswerPayload } from '../host/bots-bridge.js';
import { isPeerOfflineError, resolveCloudSourceBadge } from '../host/peer-provenance.js';
import { syncBotsOfflinePeerState } from '../host/offline-peer.js';
export { MOBILE_BOTS_RPC_ALLOWLIST, normalizeMobileAccessDecision, callBotsRpc, normalizeBotsList,
  normalizeItemQuestions, normalizeBotItems, normalizeAccessRequests, normalizeBotGroups,
  buildBotsDigest, createBotsBridge, buildQuickAnswerPayload } from '../host/bots-bridge.js';
import { h } from '../ui/dom.js';
import { infoTipNode } from '../ui/info-tip.js';
// @ts-expect-error -- query-stamped import for browser ESM cache busting
import { preserveFocusAcrossRender } from '../ui/surfaces.js?v=20261025-anchored-menus';
// @ts-expect-error -- query-stamped sibling import required by mobile/web/app-structure.test.js
import { sourceBadgeNode as renderSourceBadge, tabListNode } from './nodes.js?v=20261117-app-split';

const BOTS_TABS = [['digest', '概览'], ['needs_you', '待处理'], ['access', '审批'], ['groups', '群聊']];
const CLOSED_THREADS_STORAGE_KEY = 'dsh-bots.mobile.closedThreads';
const UNDO_COUNTDOWN_SECONDS = 5;

function readClosedThreadsFromStorage(/** @type {string} */ storageKey) {
  try {
    const raw = typeof globalThis.localStorage !== 'undefined' ? globalThis.localStorage.getItem(storageKey) : null;
    const parsed = raw ? JSON.parse(raw) : null;
    return Array.isArray(parsed) ? parsed.filter((v) => typeof v === 'string' && v) : [];
  } catch {
    return [];
  }
}

function writeClosedThreadsToStorage(/** @type {string} */ storageKey, /** @type {string[]} */ keys) {
  try {
    if (typeof globalThis.localStorage !== 'undefined') globalThis.localStorage.setItem(storageKey, JSON.stringify(keys));
  } catch { /* Ignore storage quota or headless test environments. */ }
}

/** Ensure `state.botsView` holds consistent UI state. @param {any} state */
export function ensureBotsState(state) {
  const client = state.chisacode?.client || state.cloud?.client;
  // Switching cloud Spaces does not replace the active client.
  const spaceId = state.cloud?.spaceId || '';
  if (!state.botsView || state.botsView.client !== client || state.botsView.spaceId !== spaceId) {
    clearPendingUndoTimer(state.botsView);
    stopBotsEventsSubscription(state.botsView);
    const storageKey = spaceId
      ? CLOSED_THREADS_STORAGE_KEY + ':' + JSON.stringify([state.cloud.accountKey, spaceId])
      : CLOSED_THREADS_STORAGE_KEY;
    state.botsView = { client, spaceId, storageKey, closedThreadKeys: readClosedThreadsFromStorage(storageKey) };
  }
  const defaults = {
    tab: 'digest', loading: false, busy: false, error: '', bots: [], items: [], access: [], groups: [], budget: null,
    budgetBotId: '', budgetError: '', digest: buildBotsDigest(), selectedItemUid: '', itemDetail: null, itemDecisions: [], selectedGroupId: '', selectedThreadId: '',
    groupMessages: [], reviewDrafts: {}, replyDrafts: {}, groupDrafts: {}, quickPicks: {}, reassignOpenUid: '', pendingUndo: null,
    createGroupOpen: false, createGroupName: '', createGroupBotIds: [], newThreadTitle: '', renamingKind: '', renameDraft: '',
    showClosedThreads: false, unavailable: false, offlinePeerBanner: null, heldGroup: null, heldItem: null,
  };
  for (const [key, val] of Object.entries(defaults)) if (state.botsView[key] === undefined) state.botsView[key] = val;
  return state.botsView;
}

function clearPendingUndoTimer(/** @type {any} */ view) {
  if (view?.pendingUndo?.timerId) clearInterval(view.pendingUndo.timerId);
  if (view) view.pendingUndo = null;
}

function stopBotsEventsSubscription(/** @type {any} */ view) {
  if (!view) return;
  if (view.eventsRefreshTimer) {
    clearTimeout(view.eventsRefreshTimer);
    view.eventsRefreshTimer = null;
  }
  if (typeof view.eventsUnsub === 'function') {
    try { view.eventsUnsub(); } catch { /* ignore */ }
    view.eventsUnsub = null;
  }
}

function sourceBadgeNode(/** @type {any} */ entity, /** @type {any} */ state) {
  if (!state?.cloud) return null;
  return renderSourceBadge(resolveCloudSourceBadge(entity, { isCloud: true, devices: state.cloud.devices }));
}

export function hasBotsSubView(/** @type {any} */ state) {
  return Boolean(state?.botsView && (state.botsView.selectedItemUid || state.botsView.selectedGroupId));
}

/** Step back from item detail / group room before closing overlay. @param {any} state */
export function stepBackBotsView(state) {
  const view = ensureBotsState(state);
  clearPendingUndoTimer(view);
  if (view.selectedItemUid) { Object.assign(view, { selectedItemUid: '', heldItem: null, offlinePeerBanner: null, error: '', itemDetail: null, itemDecisions: [] }); return true; }
  if (view.selectedGroupId) { Object.assign(view, { selectedGroupId: '', heldGroup: null, offlinePeerBanner: null, error: '', selectedThreadId: '', groupMessages: [], renamingKind: '', renameDraft: '' }); return true; }
  state.botsOpen = false;
  return false;
}

export function getBotsOverlayElement(/** @type {HTMLElement | null} */ phone) {
  return phone ? phone.querySelector('[data-bots-overlay="true"]') : null;
}

function cardSection(/** @type {string} */ title, /** @type {string | Node | null} */ desc, /** @type {any[]} */ ...children) {
  const nodeDesc = desc && typeof desc === 'object' ? /** @type {Node} */ (desc) : null;
  const titleNode = title ? h('h3', { class: 'set-section-title' }, nodeDesc ? h('span', { class: 'set-section-title-row' }, h('span', { class: 'set-section-title-text' }, title), nodeDesc) : title) : null;
  return h('section', { class: 'set-section' }, h('div', { class: 'set-section-head' }, titleNode, typeof desc === 'string' && desc ? h('p', { class: 'set-section-desc' }, desc) : null), ...children);
}

function infoRow(/** @type {string} */ title, /** @type {string} */ desc, /** @type {Node | null} */ trailing = null, /** @type {Node | null} */ badge = null) {
  const titleNode = badge
    ? h('div', { class: 'hair-title hair-title-row' }, h('span', { class: 'hair-title-text' }, title), badge)
    : h('div', { class: 'hair-title' }, title);
  return h('div', { class: 'hair' }, h('div', { class: 'grow' }, titleNode, desc ? h('p', { class: 'row-desc' }, desc) : null), trailing);
}

function badgeValue(/** @type {string} */ text) { return h('span', { class: 'hair-value' }, text); }

function actionButton(/** @type {string} */ label, /** @type {string} */ cls, /** @type {() => void} */ onClick, disabled = false, /** @type {Record<string, any>} */ extraAttrs = {}) {
  const btn = /** @type {HTMLButtonElement} */ (h('button', { type: 'button', class: cls, ...extraAttrs }, label));
  btn.disabled = disabled;
  btn.addEventListener('click', onClick);
  return btn;
}

function textInput(/** @type {string} */ placeholder, /** @type {string} */ value, /** @type {(val: string) => void} */ onInput, /** @type {Record<string, string> | undefined} */ dataset = undefined) {
  const el = /** @type {HTMLInputElement} */ (h('input', { class: 'paste', type: 'text', placeholder, value: value || '', ...(dataset ? { dataset } : {}) }));
  el.addEventListener('input', () => onInput(el.value));
  return el;
}

function renderDigestTab(/** @type {any} */ view, /** @type {any} */ actions, /** @type {any} */ state) {
  const { needsYou, progress, fleet } = view.digest;
  const accessText = view.accessUnavailable ? '审批读取失败，请刷新。' : `${needsYou.pendingAccess.length} 条审批`;
  const groupText = view.groupsUnavailable ? '群聊读取失败，请刷新。' : `${fleet.groupCount} 个群聊 · ${fleet.pendingPlanCount} 个计划待批`;
  const digestGroup = h('div', { class: 'group' },
    infoRow('待你处理', `${needsYou.questions} 条待确认 · ${needsYou.reviews} 条待验收 · ${accessText}`,
      actionButton('去处理', 'ghost-btn', () => actions.switchTab(needsYou.items.length ? 'needs_you' : 'access'))),
    infoRow('工作进展', `${progress.activeCount} 进行中 · ${progress.waitingCount} 等待中 · ${progress.doneCount} 已完成`),
    infoRow('群聊', groupText, actionButton('查看群聊', 'ghost-btn', () => actions.switchTab('groups'))));
  if (view.budgetError) console.warn('[mobile/web/app/bots-view.js] usage load failed', view.budgetError);
  const budgetText = view.budgetError ? '用量读取失败，请刷新后重试。'
    : fleet.costUsd === null ? '费用尚未计量' : '$' + fleet.costUsd.toFixed(4) + (fleet.dailyLimitUsd === null ? '' : ' / $' + fleet.dailyLimitUsd);
  const botRows = view.bots.length
    ? view.bots.map((/** @type {any} */ bot) => {
      const selected = view.budgetBotId === bot.id;
      return infoRow(bot.name, [bot.role, bot.needsYou > 0 ? `${bot.needsYou} 待处理` : '', selected ? budgetText : ''].filter(Boolean).join(' · '),
        actionButton('查看用量', 'ghost-btn', () => actions.onUsage(bot.id), view.busy || view.loading, { 'aria-pressed': String(selected) }),
        sourceBadgeNode(bot, state));
    })
    : [h('p', { class: 'row-desc' }, '暂无大肥鱼队友，可在云端或桌面端创建。')];
  return [cardSection('今日概览', '', digestGroup), cardSection('队友用量', infoTipNode('队友用量', '展示各大肥鱼队友当日的费用与日预算上限，按 UTC 日期统计（UTC 时间比北京时间晚 8 小时）。点按「查看用量」可查看该队友当前统计；尚未产生计费时显示「费用尚未计量」。'), h('div', { class: 'group' }, ...botRows))];
}

function renderItemQuickChips(/** @type {any} */ view, /** @type {any} */ item, /** @type {any} */ handlers) {
  const questions = Array.isArray(item?.questions) ? item.questions : [];
  if (questions.length === 0) return null;
  const picksMap = view.quickPicks[item.uid] || {};
  const needsExplicitSubmit = questions.length > 1 || questions.some((/** @type {any} */ q) => q.multi);
  const allPicked = questions.every((/** @type {any} */ _q, /** @type {number} */ idx) => (picksMap[idx]?.length || 0) > 0);
  const qBlocks = questions.map((/** @type {any} */ q, /** @type {number} */ qIdx) => {
    const picked = Array.isArray(picksMap[qIdx]) ? picksMap[qIdx] : [];
    const chipButtons = q.options.map((/** @type {any} */ opt, /** @type {number} */ optIdx) => ({ opt, optIdx }))
      .sort((/** @type {any} */ a, /** @type {any} */ b) => Number(b.opt.recommended) - Number(a.opt.recommended))
      .map((/** @type {any} */ { opt, optIdx }) => {
      const selected = picked.includes(optIdx);
      const label = [opt.recommended ? '推荐：' + opt.label : opt.label, opt.detail].filter(Boolean).join(' · ');
      return actionButton(label, selected ? 'chip selector-chip' : 'chip',
        () => handlers.onSelectOption(item, qIdx, optIdx), view.busy,
        { dataset: { quickOption: `${item.uid}:${qIdx}:${optIdx}`, selected: selected ? 'true' : 'false' }, 'aria-pressed': String(selected) });
    });
    return h('div', { class: 'hair', dataset: { quickQuestion: `${item.uid}:${qIdx}` } },
      h('div', { class: 'grow' },
        h('div', { class: 'hair-title' }, q.multi ? `${q.prompt}（多选）` : q.prompt),
        h('div', { class: 'action-row' }, ...chipButtons)));
  });
  if (needsExplicitSubmit && allPicked) {
    qBlocks.push(h('div', { class: 'action-row' },
      actionButton('提交所选回答', 'primary-btn', () => handlers.onSubmitQuickAnswer(item), view.busy, { dataset: { quickSubmit: item.uid } })));
  }
  return h('div', { class: 'group', dataset: { quickAskGroup: item.uid } }, ...qBlocks);
}

function renderUndoCountdownToast(/** @type {any} */ view, /** @type {any} */ handlers) {
  const undo = view.pendingUndo;
  if (!undo) return null;
  return h('div', { class: 'toast-layer', dataset: { botsUndoToast: 'true' } },
    h('div', { class: 'toast', role: 'status' },
      h('div', { class: 'toast-main' },
        h('b', null, `将在 ${undo.remainingSec} 秒后提交：${undo.text}`),
        h('div', { class: 'toast-actions' },
          actionButton('立即提交', 'ghost-btn', handlers.onCommitNow, view.busy, { dataset: { undoSubmit: 'true' } }),
          actionButton('撤销', 'ghost-btn', handlers.onCancelUndo, false, { dataset: { undoCancel: 'true' } })))));
}

const decisionLabels = new Map([
  ['execute', '执行'], ['verify', '验证'], ['reassign', '转派'], ['needs_you', '待确认'],
  ['completed', '已完成'], ['verified', '已验证'], ['failed', '失败'], ['owner', '我'],
]);

function decisionRow(/** @type {any} */ row, /** @type {Map<string, string>} */ botNames) {
  const title = [row.phase, row.decision].filter(Boolean).map(code => decisionLabels.get(code) || code).join(' · ');
  const actor = botNames.get(row.actor?.replace(/^bot:/, '')) || decisionLabels.get(row.actor) || row.actor;
  const desc = [[actor, row.notes].filter(Boolean).join(' · '), row.evidence].filter(Boolean).join('\n');
  const date = new Date(row.ts);
  const time = Number.isNaN(date.getTime()) ? '' : date.toLocaleString('zh-CN', { month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit' });
  return infoRow(title || '决策', desc, time ? badgeValue(time) : null);
}

function renderNeedsYouTab(/** @type {any} */ view, /** @type {any} */ actions) {
  const needs = view.digest.needsYou.items;
  const botNameMap = new Map((view.bots || []).map((/** @type {any} */ b) => [b.id, b.name]));
  if (view.selectedItemUid) {
    const item = (view.items || []).find((/** @type {any} */ row) => row.uid === view.selectedItemUid) || (view.heldItem?.uid === view.selectedItemUid ? view.heldItem : null);
    if (!view.itemDetail) return [h('p', { class: 'notice' }, view.busy ? '正在读取决策记录…' : (view.offlinePeerBanner ? '源设备离线，暂无法读取决策记录。' : '请刷新后重试。'))];
    const trailRows = (view.itemDecisions || []).length
      ? view.itemDecisions.map((/** @type {any} */ row) => decisionRow(row, botNameMap))
      : [h('p', { class: 'row-desc' }, '暂无决策记录。')];
    return [cardSection(item?.title || view.selectedItemUid, item?.summary || '事项详情', h('div', { class: 'group' }, ...trailRows))];
  }
  if (!needs.length) return [h('p', { class: 'notice' }, '当前没有待确认事项。')];
  const sections = needs.map((/** @type {any} */ item) => {
    const ownerLabel = item.assigneeKind === 'owner' ? '负责：我'
      : (botNameMap.get(item.botId) ? `负责：${botNameMap.get(item.botId)}` : '');
    if (item.status === 'review') return renderReviewItem(view, item, ownerLabel, actions);
    const desc = [ownerLabel, item.summary || '等待你确认'].filter(Boolean).join(' · ');
    const draftKey = item.uid + ':' + item.questionEventId;
    const input = textInput('输入处理意见并回复…', view.replyDrafts[draftKey], (/** @type {string} */ val) => { view.replyDrafts[draftKey] = val; }, { focusKey: 'reply:' + draftKey });
    const rowActions = h('div', { class: 'action-row' },
      actionButton('回复', 'primary-btn', () => actions.onReply(item, draftKey, input.value), view.busy),
      actionButton('转派', 'ghost-btn', () => actions.onToggleReassign(item.uid), view.busy, { dataset: { reassignToggle: item.uid } }),
      actionButton('延后 1 小时', 'ghost-btn', () => actions.onSnooze(item.uid), view.busy),
      actionButton('决策记录', 'ghost-btn', () => actions.onOpenDetail(item.uid), view.busy));
    let reassignPicker = null;
    if (view.reassignOpenUid === item.uid) {
      const targetButtons = [
        actionButton('我本人', 'chip selector-chip', () => actions.onReassign(item.uid, null), view.busy, { dataset: { reassignTarget: `${item.uid}:owner` } }),
        ...(view.bots || []).filter((/** @type {any} */ b) => b.id !== item.botId).map((/** @type {any} */ b) => actionButton(
          b.name, 'chip', () => actions.onReassign(item.uid, b.id), view.busy, { dataset: { reassignTarget: `${item.uid}:${b.id}` } })),
      ];
      reassignPicker = h('div', { class: 'hair', dataset: { reassignPanel: item.uid } },
        h('div', { class: 'grow' }, h('div', { class: 'hair-title' }, '转派给'), h('div', { class: 'action-row' }, ...targetButtons)));
    }
    return cardSection(item.title, desc, renderItemQuickChips(view, item, actions), h('div', { class: 'group' }, input, rowActions, reassignPicker));
  });
  if (view.nextCursor && needs.length < view.digest.needsYou.questions + view.digest.needsYou.reviews) {
    sections.push(actionButton('加载更多待处理事项', 'ghost-btn', actions.onMore, view.busy));
  }
  return sections;
}

function renderReviewItem(/** @type {any} */ view, /** @type {any} */ item, /** @type {string} */ ownerLabel, /** @type {any} */ actions) {
  const review = item.activeReview;
  const label = [ownerLabel, '待验收'].filter(Boolean).join(' · ');
  if (!review?.reviewUid) return cardSection(item.title, label, infoRow('暂未收到交付内容', '请刷新或在电脑上查看。'));
  const id = review.reviewUid;
  const report = review.kind === 'report';
  const published = review.phase === 'publishing';
  const reason = textInput('退回时请填写需要补充的内容', view.reviewDrafts[id], (/** @type {string} */ val) => { view.reviewDrafts[id] = val; }, { focusKey: 'review:' + id });
  return cardSection(item.title, label, h('div', { class: 'group' },
    infoRow(report ? '交付报告' : '代码改动', review.summary || '未附交付说明'),
    !report ? infoRow(published ? '正在合入' : '需在桌面端批准合并', review.candidateOid?.slice(0, 8) || '') : null,
    published ? null : reason,
    h('div', { class: 'action-row' },
      report && !published ? actionButton('接受报告', 'primary-btn', () => actions.onReview(item, 'accept'), view.busy, { dataset: { acceptReport: id } }) : null,
      published ? null : actionButton('退回补充', 'ghost-btn', () => actions.onReview(item, 'return', reason.value.trim()), view.busy, { dataset: { returnReview: id } }),
      actionButton('决策记录', 'ghost-btn', () => actions.onOpenDetail(item.uid), view.busy))));
}

function renderAccessTab(/** @type {any} */ view, /** @type {(id: string, d: 'granted' | 'declined') => void} */ onDecide) {
  if (view.accessUnavailable) return [h('p', { class: 'error' }, '访问审批读取失败，请刷新。')];
  const pending = (view.access || []).filter((/** @type {any} */ req) => req.status === 'pending');
  if (!pending.length) return [h('p', { class: 'notice' }, '暂无待处理审批')];
  return pending.map((/** @type {any} */ req) => cardSection(`${req.sender} · ${req.channel}`, req.note || '请求加入大肥鱼会话',
    h('div', { class: 'group' }, h('div', { class: 'action-row' },
      actionButton('批准', 'primary-btn', () => onDecide(req.id, 'granted'), view.busy),
      actionButton('拒绝', 'danger-btn', () => onDecide(req.id, 'declined'), view.busy)))));
}

function threadDisplayTitle(/** @type {any} */ thread) {
  return thread.title || (thread.id === '' ? '主话题' : '未命名话题');
}

function renderGroupRenameBox(/** @type {any} */ view, /** @type {string} */ groupId, /** @type {any} */ actions) {
  if (view.renamingKind !== 'room' && view.renamingKind !== 'thread') return null;
  const placeholder = view.renamingKind === 'room' ? '输入新的群聊名称…' : '输入新的话题名称…';
  const renameInput = textInput(placeholder, view.renameDraft, (/** @type {string} */ val) => { view.renameDraft = val; }, { renameInput: 'true' });
  return h('div', { class: 'group', dataset: { renameForm: view.renamingKind } }, renameInput,
    h('div', { class: 'action-row' },
      actionButton('保存名称', 'primary-btn', () => actions.onSubmitRename(groupId), view.busy, { dataset: { renameSubmit: 'true' } }),
      actionButton('取消', 'ghost-btn', actions.onCancelRename, false)));
}

function renderGroupThreadControls(/** @type {any} */ view, /** @type {any} */ ctx, /** @type {any} */ actions) {
  const { group, openThreads, closedThreads, currentThread, activeThreadId } = ctx;
  const locked = view.busy || Boolean(view.offlinePeerBanner);
  const threadChips = openThreads.map((/** @type {any} */ t) => actionButton(
    threadDisplayTitle(t), t.id === activeThreadId ? 'chip selector-chip' : 'chip',
    () => actions.onSwitchThread(view.selectedGroupId, t.id), locked,
    { dataset: { threadChip: t.id }, 'aria-pressed': String(t.id === activeThreadId) }));
  const newThreadInput = textInput('新话题名称（可选）…', view.newThreadTitle, (/** @type {string} */ val) => { view.newThreadTitle = val; }, { newThreadInput: 'true' });
  newThreadInput.disabled = Boolean(view.offlinePeerBanner);
  const renameRoomBtn = actionButton('重命名群聊', 'ghost-btn', () => actions.onStartRename('room', group?.name || ''), locked, { dataset: { renameRoomBtn: 'true' } });
  const renameThreadBtn = actionButton('重命名话题', 'ghost-btn', () => actions.onStartRename('thread', currentThread?.title || ''), locked, { dataset: { renameThreadBtn: 'true' } });
  const hideThreadBtn = actionButton('隐藏话题', 'ghost-btn', () => actions.onHideThread(view.selectedGroupId, activeThreadId), locked, { dataset: { hideThreadBtn: 'true' } });
  const toggleClosedBtn = closedThreads.length > 0
    ? actionButton(`已隐藏（${closedThreads.length}）`, 'ghost-btn', actions.onToggleClosedThreads, false, { dataset: { toggleClosedThreads: 'true' } })
    : null;
  return h('div', { class: 'group' },
    h('div', { class: 'hair' }, h('div', { class: 'grow' }, h('div', { class: 'hair-title' }, '话题'), h('div', { class: 'action-row' }, ...threadChips))),
    h('div', { class: 'hair' }, newThreadInput, actionButton('新建话题', 'ghost-btn', () => actions.onCreateThread(view.selectedGroupId, newThreadInput.value), locked, { dataset: { newThreadSubmit: 'true' } })),
    h('div', { class: 'action-row' }, renameRoomBtn, renameThreadBtn, hideThreadBtn, toggleClosedBtn));
}

function groupAuthorLabel(/** @type {any} */ message, /** @type {any[]} */ bots) {
  const author = message.author;
  const label = [message.senderName, message.authorName, author?.name, author].find(name => typeof name === 'string' && name.trim());
  if (label) return label;
  if (author?.kind === 'owner') return '我';
  if (author?.kind === 'bot') return bots.find(bot => bot.id === (author.id ?? author.botId))?.name || '队友';
  return typeof message.role === 'string' ? message.role : '成员';
}

function renderGroupMessageStream(/** @type {any} */ view, /** @type {any} */ group) {
  const rawMsgs = Array.isArray(view.groupMessages) ? view.groupMessages : [];
  const visibleMsgs = rawMsgs.filter((/** @type {any} */ m) => !(m?.quietWake === true && !String(m?.text || m?.content || '').trim()));
  const msgNodes = visibleMsgs.length
    ? visibleMsgs.slice(-20).map((/** @type {any} */ m) => infoRow(groupAuthorLabel(m, view.bots), String(m?.text || m?.content || ''), Number(m?.durationMs) > 0 ? badgeValue(`${Math.max(1, Math.round(Number(m.durationMs) / 1000))}s`) : null))
    : [h('p', { class: 'row-desc' }, '暂无群聊消息。')];
  return cardSection(group?.name || '群聊消息', '', h('div', { class: 'group' }, ...msgNodes));
}

const planStateLabels = new Map([
  ['planning', '规划中'], ['awaiting_approval', '待批准'], ['executing', '执行中'],
  ['completed', '已完成'], ['blocked', '受阻'], ['failed', '执行失败'], ['stopped', '已停止'],
]);

function renderGroupPlans(/** @type {any} */ view, /** @type {any} */ group, /** @type {any} */ actions) {
  const messages = view.groupMessages.filter((/** @type {any} */ m) => m.planGate && (m.threadId ?? '') === view.selectedThreadId);
  const plans = messages.filter((/** @type {any} */ m) => m.planGate.status === 'awaiting_approval');
  const latest = messages.at(-1);
  if (latest && !plans.includes(latest)) plans.push(latest);
  return plans.map((/** @type {any} */ message) => {
    const gate = message.planGate;
    const pending = gate.status === 'awaiting_approval';
    const valid = message.id && Number.isInteger(gate.planRevision) && gate.planRevision > 0;
    const steps = Array.isArray(gate.steps) ? gate.steps : [];
    const title = '协调计划 · ' + (planStateLabels.get(gate.status) || '未知状态');
    const desc = [message.text, gate.error || gate.summary, !steps.length ? gate.planText : ''].filter(Boolean).join(' · ');
    return cardSection(title, desc, h('div', { class: 'group' },
      ...steps.map((/** @type {any} */ step) => infoRow(step.task || step.title || step.stepId,
        [view.bots.find((/** @type {any} */ bot) => bot.id === step.botId)?.name || step.botName, step.error || step.result?.error].filter(Boolean).join(' · '))),
      pending && !valid ? infoRow('计划版本不完整', '请刷新群聊。') : null,
      pending && valid ? h('div', { class: 'action-row' }, actionButton('批准计划 · 第 ' + gate.planRevision + ' 版', 'primary-btn',
        () => actions.onApprovePlan(group.id, message), view.busy || view.loading || Boolean(view.offlinePeerBanner), { dataset: { approveMessage: message.id } })) : null));
  });
}

function renderGroupRoom(/** @type {any} */ view, /** @type {any} */ actions) {
  const group = (view.groups || []).find((/** @type {any} */ g) => g.id === view.selectedGroupId)
    || (view.heldGroup?.id === view.selectedGroupId ? view.heldGroup : null);
  const peerOffline = Boolean(view.offlinePeerBanner);
  const closedSet = new Set(Array.isArray(view.closedThreadKeys) ? view.closedThreadKeys : []);
  const allThreads = normalizeGroupThreads(group?.threads);
  const openThreads = allThreads.filter((/** @type {any} */ t) => !closedSet.has(`${view.selectedGroupId}:${t.id}`));
  const closedThreads = allThreads.filter((/** @type {any} */ t) => closedSet.has(`${view.selectedGroupId}:${t.id}`));
  const currentThread = allThreads.find((/** @type {any} */ t) => t.id === (view.selectedThreadId || '')) ?? openThreads[0] ?? allThreads[0];
  const activeThreadId = currentThread ? currentThread.id : '';
  const renameBox = renderGroupRenameBox(view, view.selectedGroupId, actions);
  const draftKey = JSON.stringify([view.selectedGroupId, activeThreadId]);
  const msgInput = textInput(peerOffline ? '源设备已离线，上线后可继续发送…' : '发消息到群聊…', view.groupDrafts[draftKey], (/** @type {string} */ val) => { view.groupDrafts[draftKey] = val; }, { focusKey: 'message:' + draftKey });
  msgInput.disabled = peerOffline;

  const nodes = [renderGroupThreadControls(view, { group, openThreads, closedThreads, currentThread, activeThreadId }, actions)];
  if (renameBox && !peerOffline) nodes.push(renameBox);
  if (closedThreads.length > 0 && view.showClosedThreads) {
    nodes.push(cardSection('已隐藏话题', infoTipNode('已隐藏话题', '隐藏话题只作用于当前设备，不会删除群聊记录，也不会影响其他设备上的显示。点按「重新打开」可随时恢复到话题列表。'), h('div', { class: 'group' }, ...closedThreads.map((/** @type {any} */ t) => infoRow(threadDisplayTitle(t), '已隐藏', actionButton('重新打开', 'ghost-btn', () => actions.onReopenThread(view.selectedGroupId, t.id), view.busy || peerOffline, { dataset: { reopenThread: t.id } }))))));
  }
  if (group) nodes.push(...renderGroupPlans(view, group, actions));
  nodes.push(renderGroupMessageStream(view, group));
  nodes.push(h('div', { class: 'group' }, msgInput, actionButton('发送', 'primary-btn', () => actions.onSend(view.selectedGroupId, msgInput.value, activeThreadId), view.busy || peerOffline)));
  return nodes;
}

function renderGroupsTab(/** @type {any} */ view, /** @type {any} */ actions, /** @type {any} */ state) {
  if (view.groupsUnavailable) return [h('p', { class: 'error' }, '群聊读取失败，请刷新。')];
  if (view.selectedGroupId) return renderGroupRoom(view, actions);
  const nodes = [h('div', { class: 'action-row' }, actionButton(view.createGroupOpen ? '收起表单' : '新建群聊', 'primary-btn', actions.onToggleCreateGroup, view.busy, { dataset: { newGroupToggle: 'true' } }))];
  if (view.createGroupOpen) {
    const nameInput = textInput('输入群聊名称（可选，留空自动命名）…', view.createGroupName, (/** @type {string} */ val) => { view.createGroupName = val; }, { createGroupName: 'true' });
    const pickedSet = new Set(Array.isArray(view.createGroupBotIds) ? view.createGroupBotIds : []);
    const botChips = (view.bots || []).map((/** @type {any} */ bot) => actionButton(bot.name, pickedSet.has(bot.id) ? 'chip selector-chip' : 'chip', () => actions.onToggleCreateBot(bot.id), view.busy, { dataset: { createGroupBot: bot.id }, 'aria-pressed': String(pickedSet.has(bot.id)) }));
    nodes.push(cardSection('新建群聊', '至少选择 2 位队友',
      h('div', { class: 'group', dataset: { createGroupForm: 'true' } }, nameInput,
        h('div', { class: 'hair' }, h('div', { class: 'grow' }, h('div', { class: 'hair-title' }, `选择成员（已选 ${pickedSet.size} 位）`), botChips.length > 0 ? h('div', { class: 'action-row' }, ...botChips) : h('p', { class: 'row-desc' }, '暂无可用大肥鱼队友。'))),
        h('div', { class: 'action-row' }, actionButton('创建群聊', 'primary-btn', actions.onCreateGroup, view.busy || pickedSet.size < 2, { dataset: { createGroupSubmit: 'true' } }), actionButton('取消', 'ghost-btn', actions.onToggleCreateGroup, false)))));
  }
  if (!view.groups.length) { nodes.push(h('p', { class: 'notice' }, '还没有大肥鱼群聊。')); return nodes; }
  const rows = view.groups.flatMap((/** @type {any} */ group) => [
    infoRow(group.name, group.memberCount + ' 位成员', actionButton('进入', 'ghost-btn', () => actions.onOpenGroup(group.id), view.busy), sourceBadgeNode(group, state)),
    ...group.pendingPlans.map((/** @type {any} */ plan) => {
      const thread = group.threads.find((/** @type {any} */ t) => t.id === plan.threadId);
      const label = thread ? threadDisplayTitle(thread) : '群话题';
      return infoRow(label + ' · 计划待批', '消息 #' + plan.sequence + ' · 第 ' + plan.planRevision + ' 版',
        actionButton('查看计划', 'ghost-btn', () => actions.onOpenGroup(group.id, plan), view.busy, { dataset: { openPlan: plan.messageId } }));
    }),
  ]);
  nodes.push(cardSection('大肥鱼群聊', '', h('div', { class: 'group' }, ...rows)));
  return nodes;
}

/** Mount/update the elevated Scheme A card entry for opening the compact Bots view. */
export function syncBotsDrawerEntry(/** @type {{ drawer: HTMLElement | null, state: any, onOpen: () => void }} */ { drawer, state, onOpen }) {
  const slot = drawer?.querySelector('#drawer-bots-slot') || drawer?.querySelector('.drawer-nav');
  if (!slot) return;
  let btn = /** @type {HTMLButtonElement | null} */ (slot.querySelector('[data-nav-bots="true"]'));
  if (!btn) {
    btn = /** @type {HTMLButtonElement} */ (h('button', { type: 'button', class: 'drawer-bots-card', dataset: { navBots: 'true' } },
      h('svg', { class: 'drawer-bots-icon', width: '14', height: '14', viewBox: '0 0 16 16', fill: 'none', 'aria-hidden': 'true' },
        h('path', { d: 'M8 1.5 9.6 6.1 14.2 7.7 9.6 9.3 8 13.9 6.4 9.3 1.8 7.7 6.4 6.1 8 1.5Z', stroke: 'currentColor', 'stroke-width': '1.5', 'stroke-linejoin': 'round' })),
      h('span', { class: 'drawer-bots-label' }, '大肥鱼'),
      h('span', { class: 'drawer-bots-badge hidden', dataset: { navBotsCount: 'true' } }, ''),
      h('svg', { class: 'drawer-bots-chev', width: '12', height: '12', viewBox: '0 0 16 16', fill: 'none', 'aria-hidden': 'true' },
        h('path', { d: 'm6 4 4 4-4 4', stroke: 'currentColor', 'stroke-width': '1.5', 'stroke-linecap': 'round', 'stroke-linejoin': 'round' }))));
    btn.addEventListener('click', onOpen); slot.append(btn);
  }
  btn.classList[state.cloud?.role === 'viewer' ? 'add' : 'remove']('hidden');
  const countEl = btn.querySelector('[data-nav-bots-count="true"]');
  const n = ensureBotsState(state).digest?.needsYou?.count || 0;
  if (countEl) { countEl.textContent = n > 0 ? String(n) : ''; countEl.classList[n > 0 ? 'remove' : 'add']('hidden'); }
}

function buildBotsTabBody(/** @type {any} */ view, /** @type {() => void} */ rerender, /** @type {(fn: (bridge: any) => Promise<any>, refresh?: boolean | 'always') => Promise<void>} */ runAction, /** @type {any} */ state) {
  if (view.loading && !view.bots.length && !view.selectedGroupId && !view.selectedItemUid) return [h('p', { class: 'notice', role: 'status' }, '正在读取队友和事项…')];
  if (view.error && !view.bots.length && !view.selectedGroupId && !view.selectedItemUid) return [];
  if (view.tab === 'digest') return renderDigestTab(view, {
    switchTab: (/** @type {string} */ nextTab) => { view.tab = nextTab; rerender(); },
    onUsage: (/** @type {string} */ botId) => {
      void runAction(async (bridge) => {
        Object.assign(view, await bridge.loadUsage(botId));
        view.digest = buildBotsDigest(view);
      }, false);
    },
  }, state);
  if (view.tab === 'access') return renderAccessTab(view, (id, decision) => { void runAction((bridge) => bridge.decideAccess(id, decision)); });
  if (view.tab === 'needs_you') {
    const commitQuickPayload = (/** @type {string} */ itemUid, /** @type {any} */ payload) => {
      clearPendingUndoTimer(view);
      void runAction(async (bridge) => { await bridge.answerItem(itemUid, payload); delete view.quickPicks[itemUid]; });
    };
    const scheduleUndoSubmit = (/** @type {any} */ item, /** @type {any} */ picksMap) => {
      const payload = buildQuickAnswerPayload(item, picksMap);
      if (!payload.text) return;
      clearPendingUndoTimer(view);
      const undoState = { itemUid: item.uid, payload, text: payload.text, remainingSec: UNDO_COUNTDOWN_SECONDS, timerId: /** @type {any} */ (null) };
      const timerId = setInterval(() => {
        if (view.pendingUndo !== undoState) { clearInterval(timerId); return; }
        undoState.remainingSec -= 1;
        if (undoState.remainingSec <= 0) { clearInterval(timerId); commitQuickPayload(undoState.itemUid, undoState.payload); }
        else rerender();
      }, 1_000);
      timerId?.unref?.();
      undoState.timerId = timerId;
      view.pendingUndo = undoState;
      rerender();
    };
    return renderNeedsYouTab(view, {
      onOpenDetail: (/** @type {string} */ uid) => {
        const matched = (view.items || []).find((/** @type {any} */ row) => row.uid === uid) || null;
        Object.assign(view, { selectedItemUid: uid, heldItem: matched, offlinePeerBanner: null, itemDetail: null, itemDecisions: [] });
        void runAction(async (bridge) => {
          const detail = await bridge.loadItemDetail(uid);
          if (view.selectedItemUid === uid) Object.assign(view, { itemDetail: detail.detail, itemDecisions: detail.decisions, offlinePeerBanner: null });
        }, false);
      },
      onReply: (/** @type {any} */ item, /** @type {string} */ key, /** @type {string} */ text) => {
        if (!text.trim()) return;
        clearPendingUndoTimer(view);
        void runAction(async (bridge) => {
          await bridge.answerItem(item.uid, { text, questionEventId: item.questionEventId });
          delete view.replyDrafts[key];
        });
      },
      onReview: (/** @type {any} */ item, /** @type {string} */ action, reason = '') => {
        if (action === 'return' && !reason) { view.error = '请填写需要补充的内容。'; rerender(); return; }
        void runAction(async (bridge) => {
          await bridge.reviewItem(item, action, reason);
          delete view.reviewDrafts[item.activeReview.reviewUid];
        });
      },
      onMore: () => { void runAction(async (bridge) => {
        const page = await bridge.loadMoreItems(view.nextCursor);
        view.items = [...new Map([...view.items, ...page.items].map(item => [item.uid, item])).values()];
        view.nextCursor = page.nextCursor;
        view.digest = buildBotsDigest(view);
      }, false); },
      onSnooze: (/** @type {string} */ uid) => { void runAction((bridge) => bridge.snoozeItem(uid, Date.now() + 3600_000)); },
      onToggleReassign: (/** @type {string} */ uid) => { view.reassignOpenUid = view.reassignOpenUid === uid ? '' : uid; rerender(); },
      onReassign: (/** @type {string} */ uid, /** @type {string | null} */ targetBotId) => {
        void runAction(async (bridge) => {
          await bridge.reassignItem(uid, { toBotId: targetBotId, assigneeKind: targetBotId ? 'bot' : 'owner' });
          view.reassignOpenUid = '';
        });
      },
      onSelectOption: (/** @type {any} */ item, /** @type {number} */ qIdx, /** @type {number} */ optIdx) => {
        const question = item.questions?.[qIdx];
        if (!question) return;
        const picks = { ...(view.quickPicks[item.uid] || {}) };
        const prev = Array.isArray(picks[qIdx]) ? picks[qIdx] : [];
        if (question.multi) {
          picks[qIdx] = prev.includes(optIdx) ? prev.filter((/** @type {number} */ i) => i !== optIdx) : [...prev, optIdx].sort((a, b) => a - b);
          view.quickPicks[item.uid] = picks;
          rerender();
          return;
        }
        picks[qIdx] = [optIdx];
        view.quickPicks[item.uid] = picks;
        const allAnswered = (item.questions || []).every((/** @type {any} */ _q, /** @type {number} */ i) => (picks[i]?.length || 0) > 0);
        if (allAnswered && item.questions.length === 1) scheduleUndoSubmit(item, picks);
        else rerender();
      },
      onSubmitQuickAnswer: (/** @type {any} */ item) => scheduleUndoSubmit(item, view.quickPicks[item.uid] || {}),
    });
  }
  const openThread = (/** @type {string} */ groupId, threadId = '', /** @type {any} */ plan = null) => {
    const matched = (view.groups || []).find((/** @type {any} */ g) => g.id === groupId) || (view.heldGroup?.id === groupId ? view.heldGroup : null);
    Object.assign(view, { selectedGroupId: groupId, heldGroup: matched, offlinePeerBanner: null, selectedThreadId: threadId, selectedPlan: plan,
      groupMessages: [], renamingKind: '', renameDraft: '' });
    void runAction((bridge) => readCurrentThread(view, bridge), false);
  };
  return renderGroupsTab(view, {
    onOpenGroup: (/** @type {string} */ groupId, /** @type {any} */ plan) => openThread(groupId, plan?.threadId ?? '', plan),
    onToggleCreateGroup: () => { view.createGroupOpen = !view.createGroupOpen; if (!view.createGroupOpen) Object.assign(view, { createGroupName: '', createGroupBotIds: [] }); rerender(); },
    onToggleCreateBot: (/** @type {string} */ botId) => { const cur = Array.isArray(view.createGroupBotIds) ? view.createGroupBotIds : []; view.createGroupBotIds = cur.includes(botId) ? cur.filter((/** @type {string} */ id) => id !== botId) : [...cur, botId]; rerender(); },
    onCreateGroup: () => {
      const picked = Array.isArray(view.createGroupBotIds) ? view.createGroupBotIds : [];
      if (picked.length < 2) return;
      void runAction(async (bridge) => { await bridge.createGroup({ name: view.createGroupName, botIds: picked }); Object.assign(view, { createGroupOpen: false, createGroupName: '', createGroupBotIds: [] }); });
    },
    onSwitchThread: openThread,
    onCreateThread: (/** @type {string} */ groupId, /** @type {string} */ title) => {
      void runAction(async (bridge) => {
        const res = await bridge.createGroupThread(groupId, { title });
        view.newThreadTitle = '';
        if (typeof res?.thread?.id === 'string') view.selectedThreadId = res.thread.id;
        view.selectedPlan = null;
        view.groupMessages = [];
      });
    },
    onStartRename: (/** @type {string} */ kind, /** @type {string} */ initialValue) => { Object.assign(view, { renamingKind: kind, renameDraft: initialValue || '' }); rerender(); },
    onSubmitRename: (/** @type {string} */ groupId) => {
      const draft = String(view.renameDraft || '').trim();
      if (!draft) return;
      const kind = view.renamingKind;
      const threadId = view.selectedThreadId || '';
      void runAction(async (bridge) => {
        await bridge.renameGroup(kind === 'thread' ? { groupId, threadId, threadTitle: draft } : { groupId, name: draft });
        Object.assign(view, { renamingKind: '', renameDraft: '' });
      });
    },
    onCancelRename: () => { Object.assign(view, { renamingKind: '', renameDraft: '' }); rerender(); },
    onHideThread: (/** @type {string} */ groupId, /** @type {string} */ threadId) => {
      const key = `${groupId}:${threadId}`;
      const existing = Array.isArray(view.closedThreadKeys) ? view.closedThreadKeys : [];
      if (!existing.includes(key)) { view.closedThreadKeys = [...existing, key]; writeClosedThreadsToStorage(view.storageKey, view.closedThreadKeys); }
      const closedSet = new Set(view.closedThreadKeys);
      const nextOpen = normalizeGroupThreads((view.groups || []).find((/** @type {any} */ g) => g.id === groupId)?.threads).find((/** @type {any} */ t) => !closedSet.has(`${groupId}:${t.id}`));
      openThread(groupId, nextOpen?.id ?? '');
    },
    onToggleClosedThreads: () => { view.showClosedThreads = !view.showClosedThreads; rerender(); },
    onReopenThread: (/** @type {string} */ groupId, /** @type {string} */ threadId) => {
      const key = `${groupId}:${threadId}`;
      view.closedThreadKeys = (view.closedThreadKeys || []).filter((/** @type {string} */ k) => k !== key);
      writeClosedThreadsToStorage(view.storageKey, view.closedThreadKeys);
      openThread(groupId, threadId);
    },
    onSend: (/** @type {string} */ groupId, /** @type {string} */ text, /** @type {string} */ threadId) => {
      if (!view.offlinePeerBanner && String(text || '').trim()) void runAction(async (bridge) => {
        await bridge.sendGroupMessage(groupId, text, { threadId });
        delete view.groupDrafts[JSON.stringify([groupId, threadId])];
        view.selectedPlan = null;
      });
    },
    onApprovePlan: (/** @type {string} */ groupId, /** @type {any} */ message) => {
      void runAction(async (bridge) => {
        // Claiming and executing are separate. A failed turn may already have consumed the approval.
        view.groupMessages = [];
        await bridge.approveGroupPlan(groupId, message);
      }, 'always');
    },
  }, state);
}

async function readCurrentThread(/** @type {any} */ view, /** @type {any} */ bridge) {
  const { selectedGroupId: groupId, selectedThreadId: threadId, selectedPlan: plan } = view;
  const res = await bridge.loadGroupMessages(groupId, { threadId, ...(plan ? { beforeSequence: plan.sequence + 1, limit: 1 } : {}) });
  if (view.selectedGroupId !== groupId || view.selectedThreadId !== threadId || view.selectedPlan !== plan) return;
  const rows = Array.isArray(res?.messages) ? res.messages : (Array.isArray(res) ? res : []);
  if (plan && (rows[0]?.id !== plan.messageId || (rows[0]?.threadId ?? '') !== threadId || rows[0]?.planGate?.planRevision !== plan.planRevision)) {
    view.groupMessages = [];
    throw new Error('待批准的计划已变更，请返回群聊列表刷新。');
  }
  view.groupMessages = rows;
}

function applyOverview(/** @type {any} */ view, /** @type {any} */ snapshot) {
  const prevGroup = (view.groups || []).find((/** @type {any} */ g) => g.id === view.selectedGroupId) || view.heldGroup;
  const prevItem = (view.items || []).find((/** @type {any} */ r) => r.uid === view.selectedItemUid) || view.heldItem;
  const byUid = new Map(snapshot.items.map((/** @type {any} */ row) => [row.uid, row]));
  for (const previous of view.items) {
    const current = byUid.get(previous.uid);
    if (current?.questionEventId !== previous.questionEventId || current?.status !== 'needs_you') {
      delete view.quickPicks[previous.uid];
      if (view.pendingUndo?.itemUid === previous.uid) clearPendingUndoTimer(view);
    }
  }
  Object.assign(view, snapshot);
  if (view.selectedGroupId && prevGroup && !(view.groups || []).some((/** @type {any} */ g) => g.id === view.selectedGroupId)) view.heldGroup = prevGroup;
  if (view.selectedItemUid && prevItem && !(view.items || []).some((/** @type {any} */ r) => r.uid === view.selectedItemUid)) view.heldItem = prevItem;
}

function applyBotsRpcError(/** @type {any} */ state, /** @type {any} */ view, /** @type {unknown} */ error, /** @type {string} */ fallback, checkUnavailable = false) {
  if (syncBotsOfflinePeerState(state, { error }).activeOffline) { view.error = ''; return; }
  view.error = isPeerOfflineError(error) ? '源设备已离线，上线后自动恢复' : (error instanceof Error ? error.message : fallback);
  if (checkUnavailable) view.unavailable = Boolean(state.cloud && /dshBots.*(?:404|not found|not allowed)|未启用大肥鱼|不支持此操作/i.test(view.error));
}

/** @param {any} state @param {any} view */
function ownsSpace(state, view) {
  return view === state.botsView && view.client === (state.chisacode?.client || state.cloud?.client)
    && view.spaceId === (state.cloud?.spaceId || '') && state.cloud?.role !== 'viewer';
}

/** Guard each call, including the second request of a multi-step action.
 * @param {any} state @param {any} view */
function scopedBridge(state, view) {
  if (!view.client || !ownsSpace(state, view)) return null;
  const scopedClient = {
    hostRpc(/** @type {string} */ method, /** @type {any} */ payload) {
      if (!ownsSpace(state, view)) throw new Error('云端空间已切换，请刷新后重试。');
      return view.client.hostRpc(method, payload);
    },
    ...(typeof view.client.dshBotsRpc === 'function'
      ? {
        dshBotsRpc(/** @type {string} */ method, /** @type {any} */ params) {
          if (!ownsSpace(state, view)) throw new Error('云端空间已切换，请刷新后重试。');
          return view.client.dshBotsRpc(method, params);
        },
      }
      : {}),
  };
  return createBotsBridge(scopedClient);
}

/** @param {BotsSurface} surface @param {any} view */
function ensureBotsEventsSubscription(surface, view) {
  if (view.eventsUnsub || typeof view.client?.subscribeBotsEvents !== 'function') return;
  view.eventsUnsub = view.client.subscribeBotsEvents(() => {
    if (!surface.state.botsOpen || !ownsSpace(surface.state, view) || view.busy) return;
    if (view.eventsRefreshTimer) return;
    view.eventsRefreshTimer = setTimeout(() => {
      view.eventsRefreshTimer = null;
      if (surface.state.botsOpen && ownsSpace(surface.state, view) && !view.busy) {
        void refreshBotsOverview(surface);
      }
    }, 350);
    view.eventsRefreshTimer?.unref?.();
  });
}

/** @typedef {{ phone: HTMLElement | null, state: any, onBack: () => void, onConnections?: () => void }} BotsSurface */
/** Refresh the overview snapshot from the paired host. */
export async function refreshBotsOverview(/** @type {BotsSurface} */ surface) {
  const { state } = surface;
  const view = ensureBotsState(state);
  const bridge = scopedBridge(state, view);
  if (!bridge) {
    view.error = state.cloud ? '只读成员不能处理队友的工作。' : '请先通过端到端加密连接到桌面端。';
    renderBotsOverlay({ ...surface, visible: state.botsOpen === true });
    return;
  }
  view.loading = true;
  view.unavailable = false;
  view.error = '';
  renderBotsOverlay({ ...surface, visible: state.botsOpen === true });
  try {
    const snapshot = await bridge.loadOverview(view.budgetBotId);
    if (!ownsSpace(state, view)) return;
    applyOverview(view, snapshot);
    if (view.selectedGroupId) { await readCurrentThread(view, bridge); view.offlinePeerBanner = null; }
    if (view.selectedItemUid) {
      const uid = view.selectedItemUid;
      const detail = await bridge.loadItemDetail(uid);
      if (uid === view.selectedItemUid) Object.assign(view, { itemDetail: detail.detail, itemDecisions: detail.decisions, offlinePeerBanner: null });
    }
    view.loading = false;
  } catch (error) {
    if (!ownsSpace(state, view)) return;
    view.loading = false;
    applyBotsRpcError(state, view, error, '无法加载大肥鱼数据，请刷新后重试。', true);
  }
  renderBotsOverlay({ ...surface, visible: state.botsOpen === true });
}

/** Render and wire the compact mobile "大肥鱼" overlay inside `phone`. */
export function renderBotsOverlay(/** @type {BotsSurface & { visible: boolean }} */ surface) {
  const { phone, state, visible, onBack, onConnections } = surface;
  if (!phone) return;
  const view = ensureBotsState(state);
  let overlay = /** @type {HTMLElement | null} */ (getBotsOverlayElement(phone));
  if (!visible) {
    clearPendingUndoTimer(view);
    stopBotsEventsSubscription(view);
    if (overlay) overlay.classList.add('hidden');
    return;
  }
  ensureBotsEventsSubscription(surface, view);
  if (!overlay) {
    overlay = /** @type {HTMLElement} */ (h('section', {
      class: 'sessions-page', role: 'dialog', 'aria-modal': 'true', 'aria-label': '大肥鱼', dataset: { botsOverlay: 'true' },
    }));
    phone.append(overlay);
  }
  overlay.classList.remove('hidden');

  const rerender = () => renderBotsOverlay({ ...surface, visible: state.botsOpen === true });
  const runAction = async (/** @type {(bridge: any) => Promise<any>} */ fn, /** @type {boolean | 'always'} */ refresh = true) => {
    const bridge = scopedBridge(state, view);
    if (!bridge || view.busy || view.unavailable) return;
    view.busy = true;
    view.error = '';
    rerender();
    try {
      await fn(bridge);
      if (refresh && ownsSpace(state, view)) await refreshBotsOverview(surface);
    } catch (error) {
      if (refresh === 'always' && ownsSpace(state, view)) await refreshBotsOverview(surface);
      applyBotsRpcError(state, view, error, '操作失败，请重试');
    } finally {
      view.busy = false;
      rerender();
    }
  };

  const backBtn = actionButton('', 'icon-btn', onBack, false, { 'aria-label': '返回', dataset: { focusKey: 'bots:back' } });
  const backIcon = phone.querySelector('#sessions-back svg');
  if (backIcon) backBtn.append(backIcon.cloneNode(true));
  const refreshBtn = actionButton(view.loading ? '…' : '刷新', 'ghost-btn', () => { void refreshBotsOverview(surface); }, view.loading || view.busy);
  refreshBtn.dataset.focusKey = 'bots:refresh';
  const head = h('div', { class: 'set-head' }, backBtn, h('h2', { tabindex: '-1' }, '大肥鱼'), refreshBtn);
  if (view.unavailable) {
    const content = h('div', { class: 'options surface-content' },
      cardSection('当前工作区未提供大肥鱼服务', '当前云端服务不支持大肥鱼，请更换服务器或切换到已配对电脑。'),
      onConnections ? actionButton('打开连接详情', 'ghost-btn', onConnections) : null);
    overlay.replaceChildren(head, content);
    return;
  }
  const tabBar = tabListNode({
    tabs: BOTS_TABS.map(([id, label]) => ({ id, label, idAttr: `bots-tab-${id}`, controls: 'bots-tabpanel', focusKey: `bots:tab:${id}` })),
    activeId: view.tab,
    label: '大肥鱼视图',
    className: 'tiles',
    tabClassName: 'tile',
    onSelect: (/** @type {string} */ id) => {
      Object.assign(view, { tab: id, selectedItemUid: '', heldItem: null, selectedGroupId: '', heldGroup: null, selectedThreadId: '', renamingKind: '', renameDraft: '', offlinePeerBanner: null, error: '' });
      rerender();
    },
  });

  const offlineBanner = view.offlinePeerBanner
    ? [h('p', { class: 'conn-banner bots-offline-banner', role: 'status', dataset: { phase: 'peer-offline', botsOfflineBanner: 'true' } },
      h('span', { class: 'conn-banner-text' }, view.offlinePeerBanner.message))]
    : [];
  const bodyNodes = [...offlineBanner, ...(!view.offlinePeerBanner && view.error ? [h('p', { class: 'error' }, view.error)] : []), ...buildBotsTabBody(view, rerender, runAction, state)];
  const panel = h('div', {
    id: 'bots-tabpanel',
    role: 'tabpanel',
    'aria-labelledby': `bots-tab-${view.tab}`,
    style: 'display:flex;flex-direction:column;gap:24px',
  }, ...bodyNodes);
  const undoToast = renderUndoCountdownToast(view, {
    onCommitNow: () => {
      const undo = view.pendingUndo;
      if (!undo) return;
      clearPendingUndoTimer(view);
      void runAction(async (/** @type {any} */ bridge) => { await bridge.answerItem(undo.itemUid, undo.payload); delete view.quickPicks[undo.itemUid]; });
    },
    onCancelUndo: () => { clearPendingUndoTimer(view); rerender(); },
  });
  const content = h('div', { class: 'options surface-content' }, tabBar, panel);
  preserveFocusAcrossRender(
    overlay,
    () => {
      overlay.replaceChildren(...(undoToast ? [head, content, undoToast] : [head, content]));
    },
    {
      scrollSelector: '.surface-content',
      fallbackKey: `bots:tab:${view.tab}`,
      fallbackElement: backBtn,
    },
  );
}
