// app/bots-view.js — compact mobile "大肥鱼" overview, Needs You quick-reply
// (inline chips + 5s undo toast + quick reassign), Access approval, and Group chat
// (threads, new thread, room/thread rename, local hide/reopen, create group)
// riding E2EE `dshBots.rpc`.
import { hostCall } from '../host/backend.js';
import { h } from '../ui/dom.js';
// @ts-expect-error -- query-stamped sibling import required by mobile/web/app-structure.test.js
import { tabListNode } from './nodes.js?v=20261117-app-split';

export const MOBILE_BOTS_RPC_ALLOWLIST = Object.freeze([
  'bots.list', 'bots.items.list', 'bots.items.detail', 'bots.items.ownerComment',
  'bots.items.ownerStatus', 'bots.items.ownerSnooze', 'bots.items.ownerReassign', 'bots.items.owner.reassign',
  'bots.access.list', 'bots.access.decide', 'bots.groups.list', 'bots.groups.create',
  'bots.groups.messages', 'bots.groups.send', 'bots.groups.approvePlan', 'bots.groups.newThread',
  'bots.groups.rename', 'bots.budget.get', 'bots.budget.usage', 'bots.decisions.read',
]);

const ALLOW_SET = new Set(MOBILE_BOTS_RPC_ALLOWLIST);
const BOTS_TABS = [['digest', '战报'], ['needs_you', '拍板'], ['access', '审批'], ['groups', '群聊']];
const CLOSED_THREADS_STORAGE_KEY = 'dsh-bots.mobile.closedThreads';
const UNDO_COUNTDOWN_SECONDS = 5;

/** Normalize access decisions to the canonical protocol (`granted` | `declined`). @param {unknown} decision */
export function normalizeMobileAccessDecision(decision) {
  const raw = String(decision || '').trim().toLowerCase();
  return (raw === 'granted' || raw === 'approve' || raw === 'approved') ? 'granted' : 'declined';
}

/** Invoke a whitelisted `bots.*` method over E2EE `dshBots.rpc`. */
export async function callBotsRpc(/** @type {any} */ client, /** @type {string} */ method, /** @type {Record<string, unknown>} */ params = {}) {
  const name = String(method || '').trim();
  if (!ALLOW_SET.has(name)) throw new Error(`不允许的移动端大肥鱼方法：${name || '(empty)'}`);
  return hostCall(client, 'dshBots.rpc', { method: name, params });
}

function pickStr(/** @type {any} */ record, /** @type {string[]} */ keys, fallback = '') {
  if (!record || typeof record !== 'object') return fallback;
  for (const key of keys) {
    const value = record[key];
    if (typeof value === 'string' && value.trim()) return value.trim();
  }
  return fallback;
}

/** Normalize bots list payload returned by `bots.list`. @param {any} raw */
export function normalizeBotsList(raw) {
  const list = Array.isArray(raw) ? raw : (Array.isArray(raw?.bots) ? raw.bots : []);
  return list.map((/** @type {any} */ bot) => ({
    id: pickStr(bot, ['id', 'botId']),
    name: pickStr(bot, ['name', 'displayName', 'id'], '未命名队友'),
    status: pickStr(bot, ['status']) || pickStr(bot?.kickoff, ['status'], 'ready'),
    needsYou: Number.isFinite(Number(bot?.needsYouCount ?? bot?.needsYou)) ? Number(bot?.needsYouCount ?? bot?.needsYou) : 0,
    role: pickStr(bot, ['role', 'tagline']),
  })).filter((/** @type {any} */ bot) => Boolean(bot.id));
}

function mapQuestionOptions(/** @type {any} */ rawOpts, recommendedIdx = -1) {
  return (Array.isArray(rawOpts) ? rawOpts : []).map((/** @type {any} */ opt, /** @type {number} */ idx) => ({
    label: pickStr(opt, ['label', 'title', 'text'], String(opt ?? '')),
    detail: pickStr(opt, ['detail', 'description']),
    recommended: recommendedIdx === idx || opt?.recommended === true,
  })).filter((/** @type {any} */ opt) => Boolean(opt.label));
}

/** Normalize structured Ask questions attached to a Work Item across raw SQLite/view shapes. @param {any} item */
export function normalizeItemQuestions(item) {
  const rawAsk = item?.ask ?? item?.question?.data?.ask ?? item?.question?.ask ?? null;
  if (rawAsk && Array.isArray(rawAsk.questions) && rawAsk.questions.length > 0) {
    return rawAsk.questions.map((/** @type {any} */ q, /** @type {number} */ idx) => ({
      prompt: pickStr(q, ['prompt', 'question'], `问题 ${idx + 1}`),
      multi: q?.multi === true,
      options: mapQuestionOptions(q?.options, q?.recommended),
    })).filter((/** @type {any} */ q) => q.options.length > 0);
  }
  const decisions = item?.question?.decisions;
  if (!Array.isArray(decisions) || !decisions.length) return [];
  return decisions.map((/** @type {any} */ dec, /** @type {number} */ idx) => ({
    prompt: pickStr(dec, ['question', 'prompt'], `问题 ${idx + 1}`),
    multi: dec?.multi === true,
    options: mapQuestionOptions(Array.isArray(dec?.replies) ? dec.replies : dec?.options),
  })).filter((/** @type {any} */ q) => q.options.length > 0);
}

/** Extract normalized work items array from `bots.items.list`. @param {any} raw */
export function normalizeBotItems(raw) {
  const rows = Array.isArray(raw) ? raw : (Array.isArray(raw?.items) ? raw.items : []);
  return rows.map((/** @type {any} */ item) => ({
    uid: pickStr(item, ['uid', 'id']),
    botId: pickStr(item, ['ownerBotId', 'botId']),
    assigneeKind: pickStr(item, ['assigneeKind', 'assignee_kind'], 'bot'),
    title: pickStr(item, ['title', 'summary'], '未命名事项'),
    status: pickStr(item, ['status'], 'open'),
    summary: pickStr(item, ['summary', 'note']),
    waitNote: pickStr(item, ['waitNote', 'wait_note']),
    waitUntil: Number(item?.waitUntil ?? item?.wait_until ?? 0) || null,
    questionEventId: item?.question?.eventId ?? item?.questionEventId ?? item?.question?.id ?? item?.question_event ?? null,
    questions: normalizeItemQuestions(item),
    updatedAt: Number(item?.updatedAt ?? item?.createdAt ?? 0),
  })).filter((/** @type {any} */ item) => Boolean(item.uid));
}

/** Extract normalized access requests from `bots.access.list`. @param {any} raw */
export function normalizeAccessRequests(raw) {
  const rows = Array.isArray(raw) ? raw : (Array.isArray(raw?.requests) ? raw.requests : (Array.isArray(raw?.items) ? raw.items : []));
  return rows.map((/** @type {any} */ req) => ({
    id: pickStr(req, ['id', 'requestId']),
    botId: pickStr(req, ['botId']),
    channel: pickStr(req, ['channel'], 'im'),
    sender: pickStr(req, ['senderName', 'senderId'], '外部访客'),
    note: pickStr(req, ['note', 'reason']),
    status: pickStr(req, ['status'], 'pending'),
  })).filter((/** @type {any} */ req) => Boolean(req.id));
}

function normalizeGroupThreads(/** @type {any} */ rawThreads) {
  const threads = [];
  const seen = new Set();
  for (const thread of Array.isArray(rawThreads) ? rawThreads : []) {
    if (!thread || typeof thread !== 'object') continue;
    const id = typeof thread.id === 'string' ? thread.id.trim() : '';
    if (seen.has(id)) continue;
    seen.add(id);
    threads.push({ id, title: pickStr(thread, ['title', 'name']) || null, createdAt: Number(thread.createdAt ?? 0) });
  }
  if (!seen.has('')) threads.unshift({ id: '', title: null, createdAt: 0 });
  return threads;
}

/** Extract normalized multi-bot groups from `bots.groups.list`. @param {any} raw */
export function normalizeBotGroups(raw) {
  const rows = Array.isArray(raw) ? raw : (Array.isArray(raw?.groups) ? raw.groups : []);
  return rows.map((/** @type {any} */ group) => {
    const plan = group?.pendingPlan;
    const rawIds = Array.isArray(group?.botIds) ? group.botIds
      : (Array.isArray(group?.memberBotIds) ? group.memberBotIds
        : (Array.isArray(group?.members) ? group.members.map((/** @type {any} */ m) => pickStr(m, ['botId', 'id'])) : []));
    const botIds = rawIds.map(String).filter(Boolean);
    const members = botIds.length || Number(group?.memberCount ?? 0);
    return {
      id: pickStr(group, ['id', 'groupId']),
      name: pickStr(group, ['name', 'title'], '未命名群聊'),
      botIds,
      memberCount: Number.isFinite(members) ? members : 0,
      threads: normalizeGroupThreads(group?.threads),
      awaitingApproval: Boolean(group?.awaitingApproval || plan),
      pendingPlanId: pickStr(plan, ['id']) || pickStr(group, ['pendingPlanId']),
      pendingPlanSummary: pickStr(plan, ['summary']) || pickStr(group, ['pendingPlanSummary']),
    };
  }).filter((/** @type {any} */ group) => Boolean(group.id));
}

/** Build the 3-section mobile Digest report model (`needsYou`, `progress`, `fleet`). */
export function buildBotsDigest(/** @type {any} */ snapshot = {}) {
  const bots = Array.isArray(snapshot.bots) ? snapshot.bots : [];
  const items = Array.isArray(snapshot.items) ? snapshot.items : [];
  const access = Array.isArray(snapshot.access) ? snapshot.access : [];
  const groups = Array.isArray(snapshot.groups) ? snapshot.groups : [];
  const needsYouItems = items.filter((/** @type {any} */ item) => item.status === 'needs_you');
  const pendingAccess = access.filter((/** @type {any} */ req) => req.status === 'pending');
  const activeStatuses = new Set(['in_progress', 'open', 'working', 'planned', 'waiting']);
  const doneItems = items.filter((/** @type {any} */ item) => item.status === 'done');
  const usage = snapshot.budget && typeof snapshot.budget === 'object' ? snapshot.budget : null;
  const costUsd = Number(usage?.costUsd ?? usage?.totalCostUsd ?? 0);
  const limitUsd = Number(usage?.dailyLimitUsd ?? usage?.limitUsd ?? 0);
  return {
    needsYou: { count: needsYouItems.length + pendingAccess.length, items: needsYouItems, pendingAccess },
    progress: { readyBots: bots.filter((/** @type {any} */ b) => b.status !== 'error').length, totalBots: bots.length, activeCount: items.filter((/** @type {any} */ i) => activeStatuses.has(i.status)).length, doneCount: doneItems.length, recentDone: doneItems.slice(0, 3) },
    fleet: { groupCount: groups.length, pendingPlanCount: groups.filter((/** @type {any} */ g) => g.awaitingApproval).length, costUsd: Number.isFinite(costUsd) ? Number(costUsd.toFixed(4)) : 0, dailyLimitUsd: Number.isFinite(limitUsd) && limitUsd > 0 ? limitUsd : null, offPeak: usage?.isOffPeak === true },
  };
}

/** Create a high-level mobile Bots RPC bridge over a paired daemon client. @param {any} client */
export function createBotsBridge(client) {
  const safeRead = async (/** @type {string} */ method, /** @type {Record<string, unknown>} */ params = {}) => {
    try { return await callBotsRpc(client, method, params); } catch { return null; }
  };
  return {
    async loadOverview() {
      const [botsRaw, itemsRaw, accessRaw, groupsRaw, budgetRaw] = await Promise.all([
        callBotsRpc(client, 'bots.list', {}),
        safeRead('bots.items.list', { includeClosed: true }),
        safeRead('bots.access.list', {}),
        safeRead('bots.groups.list', {}),
        safeRead('bots.budget.usage', {}),
      ]);
      const bots = normalizeBotsList(botsRaw);
      const items = normalizeBotItems(itemsRaw);
      const access = normalizeAccessRequests(accessRaw);
      const groups = normalizeBotGroups(groupsRaw);
      const budget = budgetRaw && typeof budgetRaw === 'object' ? budgetRaw : null;
      return { bots, items, access, groups, budget, digest: buildBotsDigest({ bots, items, access, groups, budget }) };
    },
    async loadItemDetail(/** @type {string} */ uid) {
      const [detail, decisions] = await Promise.all([
        callBotsRpc(client, 'bots.items.detail', { uid }),
        safeRead('bots.decisions.read', { itemUid: uid }),
      ]);
      return { detail, decisions: Array.isArray(decisions?.rows) ? decisions.rows : [] };
    },
    replyItem: (/** @type {string} */ uid, /** @type {string} */ text) => callBotsRpc(client, 'bots.items.ownerComment', { uid, text: String(text || '').trim() }),
    answerItem(/** @type {string} */ uid, /** @type {any} */ opts = {}) {
      const { text = '', questionEventId = null, decisions = null, requestId = null } = opts || {};
      return callBotsRpc(client, 'bots.items.ownerComment', {
        uid,
        text: String(text || '').trim(),
        ...(questionEventId !== null && questionEventId !== undefined ? { questionEventId, answers: questionEventId } : {}),
        ...(Array.isArray(decisions) ? { decisions } : {}),
        ...(requestId ? { requestId } : {}),
      });
    },
    reassignItem(/** @type {string} */ uid, /** @type {any} */ opts = {}) {
      const { toBotId = null, assigneeKind = null, reason = '' } = opts || {};
      const cleanBotId = typeof toBotId === 'string' && toBotId.trim() ? toBotId.trim() : null;
      const kind = (assigneeKind === 'owner' || assigneeKind === 'bot') ? assigneeKind : (cleanBotId ? 'bot' : 'owner');
      return callBotsRpc(client, 'bots.items.ownerReassign', { uid, toBotId: kind === 'owner' ? null : cleanBotId, assigneeKind: kind, ...(reason ? { reason: String(reason).trim() } : {}) });
    },
    updateItemStatus: (/** @type {string} */ uid, /** @type {string} */ status, note = '') => callBotsRpc(client, 'bots.items.ownerStatus', { uid, status, ...(note ? { note } : {}) }),
    snoozeItem: (/** @type {string} */ uid, /** @type {number | null} */ until) => callBotsRpc(client, 'bots.items.ownerSnooze', { items: [uid], until }),
    decideAccess: (/** @type {string} */ requestId, /** @type {unknown} */ decision) => callBotsRpc(client, 'bots.access.decide', { id: requestId, requestId, decision: normalizeMobileAccessDecision(decision) }),
    createGroup(/** @type {any} */ opts = {}) {
      const { name = '', botIds = [], replyMode = null } = opts || {};
      const cleanName = String(name || '').trim();
      const cleanBotIds = Array.isArray(botIds) ? botIds.map(String).filter(Boolean) : [];
      return callBotsRpc(client, 'bots.groups.create', { ...(cleanName ? { name: cleanName } : {}), botIds: cleanBotIds, ...(replyMode ? { replyMode } : {}) });
    },
    loadGroupMessages(/** @type {string} */ groupId, /** @type {any} */ options = {}) {
      const threadId = typeof options?.threadId === 'string' ? options.threadId.trim() : '';
      return callBotsRpc(client, 'bots.groups.messages', { groupId, ...(threadId ? { threadId } : {}), ...(Number.isInteger(options?.limit) ? { limit: options.limit } : {}) });
    },
    sendGroupMessage: (/** @type {string} */ groupId, /** @type {string} */ text, /** @type {any} */ options = {}) => callBotsRpc(client, 'bots.groups.send', { groupId, text: String(text || '').trim(), ...(typeof options?.threadId === 'string' && options.threadId.trim() ? { threadId: options.threadId.trim() } : {}) }),
    createGroupThread(/** @type {string} */ groupId, /** @type {any} */ opts = {}) {
      const { title = '', threadId = undefined } = opts || {};
      return callBotsRpc(client, 'bots.groups.newThread', { groupId, ...(String(title || '').trim() ? { title: String(title).trim() } : {}), ...(threadId ? { threadId } : {}) });
    },
    renameGroup(/** @type {any} */ opts = {}) {
      const { groupId, name, threadId, threadTitle } = opts || {};
      return callBotsRpc(client, 'bots.groups.rename', {
        groupId,
        ...(name !== undefined ? { name: String(name).trim() } : {}),
        ...(threadId !== undefined ? { threadId: String(threadId) } : {}),
        ...(threadTitle !== undefined ? { threadTitle: String(threadTitle).trim() } : {}),
      });
    },
    approveGroupPlan: (/** @type {string} */ groupId, /** @type {string} */ planId, approved = true) => callBotsRpc(client, 'bots.groups.approvePlan', { groupId, planId, approved }),
    getBudget: (/** @type {string} */ botId) => callBotsRpc(client, 'bots.budget.get', { botId }),
  };
}

function readClosedThreadsFromStorage() {
  try {
    const raw = typeof globalThis.localStorage !== 'undefined' ? globalThis.localStorage.getItem(CLOSED_THREADS_STORAGE_KEY) : null;
    const parsed = raw ? JSON.parse(raw) : null;
    return Array.isArray(parsed) ? parsed.filter((v) => typeof v === 'string' && v) : [];
  } catch {
    return [];
  }
}

function writeClosedThreadsToStorage(/** @type {string[]} */ keys) {
  try {
    if (typeof globalThis.localStorage !== 'undefined') globalThis.localStorage.setItem(CLOSED_THREADS_STORAGE_KEY, JSON.stringify(keys));
  } catch { /* Ignore storage quota or headless test environments. */ }
}

/** Ensure `state.botsView` holds consistent UI state. @param {any} state */
export function ensureBotsState(state) {
  if (!state.botsView || typeof state.botsView !== 'object') state.botsView = {};
  const defaults = {
    tab: 'digest', loading: false, busy: false, error: '', bots: [], items: [], access: [], groups: [], budget: null,
    digest: buildBotsDigest(), selectedItemUid: '', itemDetail: null, itemDecisions: [], selectedGroupId: '', selectedThreadId: '',
    groupMessages: [], replyDrafts: {}, groupDraft: '', quickPicks: {}, reassignOpenUid: '', pendingUndo: null,
    createGroupOpen: false, createGroupName: '', createGroupBotIds: [], newThreadTitle: '', renamingKind: '', renameDraft: '',
    showClosedThreads: false, closedThreadKeys: readClosedThreadsFromStorage(),
  };
  for (const [key, val] of Object.entries(defaults)) if (state.botsView[key] === undefined) state.botsView[key] = val;
  return state.botsView;
}

function clearPendingUndoTimer(/** @type {any} */ view) {
  if (view?.pendingUndo?.timerId) clearInterval(view.pendingUndo.timerId);
  if (view) view.pendingUndo = null;
}

export function hasBotsSubView(/** @type {any} */ state) {
  return Boolean(state?.botsView && (state.botsView.selectedItemUid || state.botsView.selectedGroupId));
}

/** Step back from item detail / group room before closing overlay. @param {any} state */
export function stepBackBotsView(state) {
  const view = ensureBotsState(state);
  clearPendingUndoTimer(view);
  if (view.selectedItemUid) { Object.assign(view, { selectedItemUid: '', itemDetail: null, itemDecisions: [] }); return true; }
  if (view.selectedGroupId) { Object.assign(view, { selectedGroupId: '', selectedThreadId: '', groupMessages: [], renamingKind: '', renameDraft: '' }); return true; }
  state.botsOpen = false;
  return false;
}

export function getBotsOverlayElement(/** @type {HTMLElement | null} */ phone) {
  return phone ? phone.querySelector('[data-bots-overlay="true"]') : null;
}

/** Build combined answer text & decisions payload from picked option indices. */
export function buildQuickAnswerPayload(/** @type {any} */ item, /** @type {Record<number, number[]>} */ picksMap) {
  const questions = Array.isArray(item?.questions) ? item.questions : [];
  /** @type {string[]} */
  const lines = [];
  const decisions = questions.map((/** @type {any} */ q, /** @type {number} */ idx) => {
    const picks = Array.isArray(picksMap?.[idx]) ? [...picksMap[idx]].sort((a, b) => a - b) : [];
    const labels = picks.map((/** @type {number} */ optIdx) => q.options?.[optIdx]?.label).filter((/** @type {unknown} */ label) => typeof label === 'string' && label);
    if (labels.length > 0) lines.push(questions.length > 1 ? `${q.prompt} → ${labels.join('、')}` : labels.join('、'));
    return { picks };
  });
  const choiceKey = decisions.map((/** @type {any} */ d, /** @type {number} */ i) => `${i}:${d.picks.join(',')}`).join('|');
  const qPart = item?.questionEventId !== undefined && item?.questionEventId !== null ? String(item.questionEventId) : 'none';
  return { text: lines.join('\n').trim(), decisions, questionEventId: item?.questionEventId ?? null, requestId: `ask:${item?.uid || 'item'}:${qPart}:${choiceKey}`.slice(0, 128) };
}

function cardSection(/** @type {string} */ title, /** @type {string} */ desc, /** @type {any[]} */ ...children) {
  return h('section', { class: 'set-section' },
    h('div', { class: 'set-section-head' }, title ? h('h3', { class: 'set-section-title' }, title) : null, desc ? h('p', { class: 'set-section-desc' }, desc) : null),
    ...children);
}

function infoRow(/** @type {string} */ title, /** @type {string} */ desc, /** @type {Node | null} */ trailing = null) {
  return h('div', { class: 'hair' }, h('div', { class: 'grow' }, h('div', { class: 'hair-title' }, title), desc ? h('p', { class: 'row-desc' }, desc) : null), trailing);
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

function renderDigestTab(/** @type {any} */ view, /** @type {(tab: string) => void} */ switchTab) {
  const digest = view.digest || buildBotsDigest(view);
  const budgetText = digest.fleet.dailyLimitUsd ? `$${digest.fleet.costUsd} / $${digest.fleet.dailyLimitUsd}` : `$${digest.fleet.costUsd}`;
  const digestGroup = h('div', { class: 'group' },
    infoRow('1. 需你拍板', `${digest.needsYou.items.length} 条事项待回复 · ${digest.needsYou.pendingAccess.length} 条访问审批`,
      actionButton('去处理', 'ghost-btn', () => switchTab(digest.needsYou.items.length ? 'needs_you' : 'access'))),
    infoRow('2. 舰队进展', `${digest.progress.readyBots}/${digest.progress.totalBots} 队友就绪 · ${digest.progress.activeCount} 进行中 · ${digest.progress.doneCount} 已完成`,
      badgeValue(`${digest.progress.doneCount} 完成`)),
    infoRow('3. 群聊与费用', `${digest.fleet.groupCount} 个群聊${digest.fleet.pendingPlanCount ? `（${digest.fleet.pendingPlanCount} 个计划待批）` : ''} · 今日 ${budgetText}`,
      actionButton('看群聊', 'ghost-btn', () => switchTab('groups'))));
  const botRows = view.bots.length
    ? view.bots.map((/** @type {any} */ bot) => infoRow(bot.name, bot.role || bot.status, badgeValue(bot.needsYou > 0 ? `${bot.needsYou} 待拍板` : bot.status)))
    : [h('p', { class: 'row-desc' }, '暂未创建大肥鱼队友，可在电脑端开启或创建。')];
  return [
    cardSection('三段式战报 Digest', '概览需拍板事项、当前进展与预算群聊。', digestGroup),
    cardSection('队友状态', '', h('div', { class: 'group' }, ...botRows)),
  ];
}

function renderItemQuickChips(/** @type {any} */ view, /** @type {any} */ item, /** @type {any} */ handlers) {
  const questions = Array.isArray(item?.questions) ? item.questions : [];
  if (questions.length === 0) return null;
  const picksMap = view.quickPicks[item.uid] || {};
  const needsExplicitSubmit = questions.length > 1 || questions.some((/** @type {any} */ q) => q.multi);
  const hasAnyPick = questions.some((/** @type {any} */ _q, /** @type {number} */ idx) => (picksMap[idx]?.length || 0) > 0);
  const qBlocks = questions.map((/** @type {any} */ q, /** @type {number} */ qIdx) => {
    const picked = Array.isArray(picksMap[qIdx]) ? picksMap[qIdx] : [];
    const chipButtons = q.options.map((/** @type {any} */ opt, /** @type {number} */ optIdx) => {
      const selected = picked.includes(optIdx);
      return actionButton(opt.recommended ? `★ ${opt.label}` : opt.label, selected ? 'chip selector-chip' : 'chip',
        () => handlers.onSelectOption(item, qIdx, optIdx), view.busy,
        { dataset: { quickOption: `${item.uid}:${qIdx}:${optIdx}`, selected: selected ? 'true' : 'false' }, 'aria-pressed': String(selected) });
    });
    return h('div', { class: 'hair', dataset: { quickQuestion: `${item.uid}:${qIdx}` } },
      h('div', { class: 'grow' },
        h('div', { class: 'hair-title' }, q.multi ? `${q.prompt}（多选）` : q.prompt),
        h('div', { class: 'action-row' }, ...chipButtons)));
  });
  if (needsExplicitSubmit && hasAnyPick) {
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
        h('b', null, `将在 ${undo.remainingSec}s 后提交：${undo.text}`),
        h('div', { class: 'toast-actions' },
          actionButton('立即提交', 'ghost-btn', handlers.onCommitNow, view.busy, { dataset: { undoSubmit: 'true' } }),
          actionButton('撤销', 'ghost-btn', handlers.onCancelUndo, false, { dataset: { undoCancel: 'true' } })))));
}

function renderNeedsYouTab(/** @type {any} */ view, /** @type {any} */ actions) {
  const needs = (view.items || []).filter((/** @type {any} */ item) => item.status === 'needs_you');
  if (view.selectedItemUid) {
    const item = (view.items || []).find((/** @type {any} */ row) => row.uid === view.selectedItemUid);
    const trailRows = (view.itemDecisions || []).length
      ? view.itemDecisions.map((/** @type {any} */ row) => infoRow(`${row.phase || 'decision'} · ${row.decision || ''}`,
        [row.actor, row.notes || row.evidence].filter(Boolean).join(' · '), badgeValue(String(row.ts || '').slice(11, 16))))
      : [h('p', { class: 'row-desc' }, '暂无决策轨记录。')];
    return [cardSection(item?.title || view.selectedItemUid, item?.summary || '事项详情', h('div', { class: 'group' }, ...trailRows))];
  }
  if (!needs.length) return [h('p', { class: 'notice' }, '当前没有需要你拍板的事项。')];
  const botNameMap = new Map((view.bots || []).map((/** @type {any} */ b) => [b.id, b.name]));
  return needs.map((/** @type {any} */ item) => {
    const ownerLabel = item.assigneeKind === 'owner' ? '当前负责：我本人'
      : (botNameMap.get(item.botId) ? `负责：${botNameMap.get(item.botId)}` : '');
    const desc = [ownerLabel, item.summary || '等待主人拍板'].filter(Boolean).join(' · ');
    const input = textInput('输入拍板意见并回复…', view.replyDrafts[item.uid], (/** @type {string} */ val) => { view.replyDrafts[item.uid] = val; });
    const rowActions = h('div', { class: 'action-row' },
      actionButton('回复', 'primary-btn', () => actions.onReply(item.uid, input.value), view.busy),
      actionButton('转派', 'ghost-btn', () => actions.onToggleReassign(item.uid), view.busy, { dataset: { reassignToggle: item.uid } }),
      actionButton('完成', 'ghost-btn', () => actions.onDone(item.uid), view.busy),
      actionButton('延后1h', 'ghost-btn', () => actions.onSnooze(item.uid), view.busy),
      actionButton('决策轨', 'ghost-btn', () => actions.onOpenDetail(item.uid), view.busy));
    let reassignPicker = null;
    if (view.reassignOpenUid === item.uid) {
      const targetButtons = [
        actionButton('我本人', 'chip selector-chip', () => actions.onReassign(item.uid, null), view.busy, { dataset: { reassignTarget: `${item.uid}:owner` } }),
        ...(view.bots || []).filter((/** @type {any} */ b) => b.id !== item.botId).map((/** @type {any} */ b) => actionButton(
          b.name, 'chip', () => actions.onReassign(item.uid, b.id), view.busy, { dataset: { reassignTarget: `${item.uid}:${b.id}` } })),
      ];
      reassignPicker = h('div', { class: 'hair', dataset: { reassignPanel: item.uid } },
        h('div', { class: 'grow' }, h('div', { class: 'hair-title' }, '快捷转派给'), h('div', { class: 'action-row' }, ...targetButtons)));
    }
    return cardSection(item.title, desc, renderItemQuickChips(view, item, actions), h('div', { class: 'group' }, input, rowActions, reassignPicker));
  });
}

function renderAccessTab(/** @type {any} */ view, /** @type {(id: string, d: 'granted' | 'declined') => void} */ onDecide) {
  const pending = (view.access || []).filter((/** @type {any} */ req) => req.status === 'pending');
  if (!pending.length) return [h('p', { class: 'notice' }, '当前没有待处理的访问审批。')];
  return pending.map((/** @type {any} */ req) => cardSection(`${req.sender} · ${req.channel}`, req.note || '请求接入大肥鱼对话',
    h('div', { class: 'group' }, h('div', { class: 'action-row' },
      actionButton('批准', 'primary-btn', () => onDecide(req.id, 'granted'), view.busy),
      actionButton('拒绝', 'danger-btn', () => onDecide(req.id, 'declined'), view.busy)))));
}

function threadDisplayTitle(/** @type {any} */ thread) {
  return thread.title || (thread.id === '' ? '主话题' : `线程 ${thread.id.slice(0, 6)}`);
}

function renderGroupRenameBox(/** @type {any} */ view, /** @type {string} */ groupId, /** @type {any} */ actions) {
  if (view.renamingKind !== 'room' && view.renamingKind !== 'thread') return null;
  const placeholder = view.renamingKind === 'room' ? '输入新的鱼群名称…' : '输入新的线程名称…';
  const renameInput = textInput(placeholder, view.renameDraft, (/** @type {string} */ val) => { view.renameDraft = val; }, { renameInput: 'true' });
  return h('div', { class: 'group', dataset: { renameForm: view.renamingKind } }, renameInput,
    h('div', { class: 'action-row' },
      actionButton('保存名称', 'primary-btn', () => actions.onSubmitRename(groupId), view.busy, { dataset: { renameSubmit: 'true' } }),
      actionButton('取消', 'ghost-btn', actions.onCancelRename, false)));
}

function renderGroupThreadControls(/** @type {any} */ view, /** @type {any} */ ctx, /** @type {any} */ actions) {
  const { group, openThreads, closedThreads, currentThread, activeThreadId } = ctx;
  const threadChips = openThreads.map((/** @type {any} */ t) => actionButton(
    threadDisplayTitle(t), t.id === activeThreadId ? 'chip selector-chip' : 'chip',
    () => actions.onSwitchThread(view.selectedGroupId, t.id), view.busy,
    { dataset: { threadChip: t.id }, 'aria-pressed': String(t.id === activeThreadId) }));
  const newThreadInput = textInput('新线程名称（可选）…', view.newThreadTitle, (/** @type {string} */ val) => { view.newThreadTitle = val; }, { newThreadInput: 'true' });
  const renameRoomBtn = actionButton('重命名群', 'ghost-btn', () => actions.onStartRename('room', group?.name || ''), view.busy, { dataset: { renameRoomBtn: 'true' } });
  const renameThreadBtn = actionButton('重命名线程', 'ghost-btn', () => actions.onStartRename('thread', currentThread?.title || ''), view.busy, { dataset: { renameThreadBtn: 'true' } });
  const hideThreadBtn = actionButton('隐藏线程', 'ghost-btn', () => actions.onHideThread(view.selectedGroupId, activeThreadId), view.busy, { dataset: { hideThreadBtn: 'true' } });
  const toggleClosedBtn = closedThreads.length > 0
    ? actionButton(`已隐藏 (${closedThreads.length})`, 'ghost-btn', actions.onToggleClosedThreads, false, { dataset: { toggleClosedThreads: 'true' } })
    : null;
  return h('div', { class: 'group' },
    h('div', { class: 'hair' }, h('div', { class: 'grow' }, h('div', { class: 'hair-title' }, '话题线程'), h('div', { class: 'action-row' }, ...threadChips))),
    h('div', { class: 'hair' }, newThreadInput, actionButton('新建线程', 'ghost-btn', () => actions.onCreateThread(view.selectedGroupId, newThreadInput.value), view.busy, { dataset: { newThreadSubmit: 'true' } })),
    h('div', { class: 'action-row' }, renameRoomBtn, renameThreadBtn, hideThreadBtn, toggleClosedBtn));
}

function renderGroupMessageStream(/** @type {any} */ view, /** @type {any} */ group) {
  const rawMsgs = Array.isArray(view.groupMessages) ? view.groupMessages : [];
  const visibleMsgs = rawMsgs.filter((/** @type {any} */ m) => !(m?.quietWake === true && !String(m?.text || m?.content || '').trim()));
  const msgNodes = visibleMsgs.length
    ? visibleMsgs.slice(-20).map((/** @type {any} */ m) => infoRow(String(m?.senderName || m?.author?.name || m?.author || m?.role || '成员'), String(m?.text || m?.content || ''), Number(m?.durationMs) > 0 ? badgeValue(`${Math.max(1, Math.round(Number(m.durationMs) / 1000))}s`) : null))
    : [h('p', { class: 'row-desc' }, '暂无群聊消息。')];
  return cardSection(group?.name || '群聊消息', '', h('div', { class: 'group' }, ...msgNodes));
}

function renderGroupRoom(/** @type {any} */ view, /** @type {any} */ actions) {
  const group = (view.groups || []).find((/** @type {any} */ g) => g.id === view.selectedGroupId);
  const closedSet = new Set(Array.isArray(view.closedThreadKeys) ? view.closedThreadKeys : []);
  const allThreads = normalizeGroupThreads(group?.threads);
  const openThreads = allThreads.filter((/** @type {any} */ t) => !closedSet.has(`${view.selectedGroupId}:${t.id}`));
  const closedThreads = allThreads.filter((/** @type {any} */ t) => closedSet.has(`${view.selectedGroupId}:${t.id}`));
  const currentThread = allThreads.find((/** @type {any} */ t) => t.id === (view.selectedThreadId || '')) ?? openThreads[0] ?? allThreads[0];
  const activeThreadId = currentThread ? currentThread.id : '';
  const renameBox = renderGroupRenameBox(view, view.selectedGroupId, actions);
  const msgInput = textInput('发消息到群聊…', view.groupDraft, (/** @type {string} */ val) => { view.groupDraft = val; });

  const nodes = [renderGroupThreadControls(view, { group, openThreads, closedThreads, currentThread, activeThreadId }, actions)];
  if (renameBox) nodes.push(renameBox);
  if (closedThreads.length > 0 && view.showClosedThreads) {
    nodes.push(cardSection('已关闭 / 隐藏线程', '仅在本地隐藏，随时可重新打开继续对话。', h('div', { class: 'group' }, ...closedThreads.map((/** @type {any} */ t) => infoRow(threadDisplayTitle(t), '已本地隐藏', actionButton('重开', 'ghost-btn', () => actions.onReopenThread(view.selectedGroupId, t.id), view.busy, { dataset: { reopenThread: t.id } }))))));
  }
  if (group?.awaitingApproval) {
    nodes.push(cardSection('待批准协调计划', group.pendingPlanSummary || '协调者已产出执行计划，批准后开始并行执行。', actionButton('批准计划', 'primary-btn', () => actions.onApprovePlan(group.id, group.pendingPlanId), view.busy)));
  }
  nodes.push(renderGroupMessageStream(view, group));
  nodes.push(h('div', { class: 'group' }, msgInput, actionButton('发送', 'primary-btn', () => actions.onSend(view.selectedGroupId, msgInput.value, activeThreadId), view.busy)));
  return nodes;
}

function renderGroupsTab(/** @type {any} */ view, /** @type {any} */ actions) {
  if (view.selectedGroupId) return renderGroupRoom(view, actions);
  const nodes = [h('div', { class: 'action-row' }, actionButton(view.createGroupOpen ? '收起表单' : '新建鱼群', 'primary-btn', actions.onToggleCreateGroup, view.busy, { dataset: { newGroupToggle: 'true' } }))];
  if (view.createGroupOpen) {
    const nameInput = textInput('输入鱼群名称（可选，留空自动命名）…', view.createGroupName, (/** @type {string} */ val) => { view.createGroupName = val; }, { createGroupName: 'true' });
    const pickedSet = new Set(Array.isArray(view.createGroupBotIds) ? view.createGroupBotIds : []);
    const botChips = (view.bots || []).map((/** @type {any} */ bot) => actionButton(bot.name, pickedSet.has(bot.id) ? 'chip selector-chip' : 'chip', () => actions.onToggleCreateBot(bot.id), view.busy, { dataset: { createGroupBot: bot.id }, 'aria-pressed': String(pickedSet.has(bot.id)) }));
    nodes.push(cardSection('新建鱼群', '选择至少 2 位大肥鱼成员开启多鱼协作群聊。',
      h('div', { class: 'group', dataset: { createGroupForm: 'true' } }, nameInput,
        h('div', { class: 'hair' }, h('div', { class: 'grow' }, h('div', { class: 'hair-title' }, `选择成员（已选 ${pickedSet.size} 位）`), botChips.length > 0 ? h('div', { class: 'action-row' }, ...botChips) : h('p', { class: 'row-desc' }, '暂无可用大肥鱼队友。'))),
        h('div', { class: 'action-row' }, actionButton('创建鱼群', 'primary-btn', actions.onCreateGroup, view.busy || pickedSet.size < 2, { dataset: { createGroupSubmit: 'true' } }), actionButton('取消', 'ghost-btn', actions.onToggleCreateGroup, false)))));
  }
  if (!view.groups.length) { nodes.push(h('p', { class: 'notice' }, '还没有多 Bot 群聊。')); return nodes; }
  const rows = view.groups.map((/** @type {any} */ group) => infoRow(group.name, `${group.memberCount} 位成员${group.awaitingApproval ? ' · 待批准计划' : ''}`, actionButton('进入', 'ghost-btn', () => actions.onOpenGroup(group.id))));
  nodes.push(cardSection('多 Bot 群聊', '查看群消息、切换/新建话题线程或批准协调计划。', h('div', { class: 'group' }, ...rows)));
  return nodes;
}

/** Mount/update the drawer navigation button for opening the compact Bots view. */
export function syncBotsDrawerEntry(/** @type {{ drawer: HTMLElement | null, state: any, onOpen: () => void }} */ { drawer, state, onOpen }) {
  if (!drawer) return;
  const nav = drawer.querySelector('.drawer-nav');
  if (!nav) return;
  let btn = /** @type {HTMLButtonElement | null} */ (nav.querySelector('[data-nav-bots="true"]'));
  if (!btn) {
    btn = /** @type {HTMLButtonElement} */ (h('button', { type: 'button', class: 'drawer-nav-row', dataset: { navBots: 'true' } },
      h('span', { class: 'nav-label' }, '大肥鱼'), h('span', { class: 'nav-count', dataset: { navBotsCount: 'true' } }, '')));
    btn.addEventListener('click', onOpen);
    nav.append(btn);
  }
  const countEl = btn.querySelector('[data-nav-bots-count="true"]');
  const pendingCount = ensureBotsState(state).digest?.needsYou?.count || 0;
  if (countEl) countEl.textContent = pendingCount > 0 ? String(pendingCount) : '';
}

function buildBotsTabBody(/** @type {any} */ view, /** @type {() => void} */ rerender, /** @type {(fn: (bridge: any) => Promise<any>) => Promise<void>} */ runAction) {
  if (view.tab === 'digest') return renderDigestTab(view, (nextTab) => { view.tab = nextTab; rerender(); });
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
        view.selectedItemUid = uid;
        void runAction(async (bridge) => {
          const detail = await bridge.loadItemDetail(uid);
          view.itemDetail = detail.detail;
          view.itemDecisions = detail.decisions;
        });
      },
      onReply: (/** @type {string} */ uid, /** @type {string} */ text) => { if (String(text || '').trim()) void runAction(async (bridge) => { await bridge.replyItem(uid, text); view.replyDrafts[uid] = ''; }); },
      onDone: (/** @type {string} */ uid) => { void runAction((bridge) => bridge.updateItemStatus(uid, 'done')); },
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
        if (allAnswered) scheduleUndoSubmit(item, picks);
        else rerender();
      },
      onSubmitQuickAnswer: (/** @type {any} */ item) => scheduleUndoSubmit(item, view.quickPicks[item.uid] || {}),
    });
  }
  const loadMsgs = async (/** @type {any} */ bridge, /** @type {string} */ groupId, threadId = '') => {
    const res = await bridge.loadGroupMessages(groupId, threadId ? { threadId } : {});
    view.groupMessages = Array.isArray(res?.messages) ? res.messages : (Array.isArray(res) ? res : []);
  };
  return renderGroupsTab(view, {
    onOpenGroup: (/** @type {string} */ groupId) => { Object.assign(view, { selectedGroupId: groupId, selectedThreadId: '', renamingKind: '', renameDraft: '' }); void runAction((bridge) => loadMsgs(bridge, groupId)); },
    onToggleCreateGroup: () => { view.createGroupOpen = !view.createGroupOpen; if (!view.createGroupOpen) Object.assign(view, { createGroupName: '', createGroupBotIds: [] }); rerender(); },
    onToggleCreateBot: (/** @type {string} */ botId) => { const cur = Array.isArray(view.createGroupBotIds) ? view.createGroupBotIds : []; view.createGroupBotIds = cur.includes(botId) ? cur.filter((/** @type {string} */ id) => id !== botId) : [...cur, botId]; rerender(); },
    onCreateGroup: () => {
      const picked = Array.isArray(view.createGroupBotIds) ? view.createGroupBotIds : [];
      if (picked.length < 2) return;
      void runAction(async (bridge) => { await bridge.createGroup({ name: view.createGroupName, botIds: picked }); Object.assign(view, { createGroupOpen: false, createGroupName: '', createGroupBotIds: [] }); });
    },
    onSwitchThread: (/** @type {string} */ groupId, /** @type {string} */ threadId) => { Object.assign(view, { selectedThreadId: threadId, renamingKind: '', renameDraft: '' }); void runAction((bridge) => loadMsgs(bridge, groupId, threadId)); },
    onCreateThread: (/** @type {string} */ groupId, /** @type {string} */ title) => {
      void runAction(async (bridge) => {
        const res = await bridge.createGroupThread(groupId, { title });
        view.newThreadTitle = '';
        if (typeof res?.thread?.id === 'string') view.selectedThreadId = res.thread.id;
        await loadMsgs(bridge, groupId, view.selectedThreadId);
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
      if (!existing.includes(key)) { view.closedThreadKeys = [...existing, key]; writeClosedThreadsToStorage(view.closedThreadKeys); }
      const closedSet = new Set(view.closedThreadKeys);
      const nextOpen = normalizeGroupThreads((view.groups || []).find((/** @type {any} */ g) => g.id === groupId)?.threads).find((/** @type {any} */ t) => !closedSet.has(`${groupId}:${t.id}`));
      view.selectedThreadId = nextOpen ? nextOpen.id : '';
      rerender();
    },
    onToggleClosedThreads: () => { view.showClosedThreads = !view.showClosedThreads; rerender(); },
    onReopenThread: (/** @type {string} */ groupId, /** @type {string} */ threadId) => {
      const key = `${groupId}:${threadId}`;
      view.closedThreadKeys = (view.closedThreadKeys || []).filter((/** @type {string} */ k) => k !== key);
      writeClosedThreadsToStorage(view.closedThreadKeys);
      view.selectedThreadId = threadId;
      void runAction((bridge) => loadMsgs(bridge, groupId, threadId));
    },
    onSend: (/** @type {string} */ groupId, /** @type {string} */ text, /** @type {string} */ threadId) => {
      if (String(text || '').trim()) void runAction(async (bridge) => { await bridge.sendGroupMessage(groupId, text, { threadId }); view.groupDraft = ''; await loadMsgs(bridge, groupId, threadId); });
    },
    onApprovePlan: (/** @type {string} */ groupId, /** @type {string} */ planId) => { void runAction((bridge) => bridge.approveGroupPlan(groupId, planId, true)); },
  });
}

/** Refresh the overview snapshot from the paired host. */
export async function refreshBotsOverview(/** @type {{ phone: HTMLElement | null, state: any, onBack: () => void }} */ { phone, state, onBack }) {
  const view = ensureBotsState(state);
  const activeClient = state.chisacode?.client || state.cloud?.client;
  const bridge = activeClient ? createBotsBridge(activeClient) : null;
  if (!bridge) {
    view.error = '请先通过端到端加密连接到电脑端。';
    renderBotsOverlay({ phone, state, visible: state.botsOpen === true, onBack });
    return;
  }
  view.loading = true;
  view.error = '';
  renderBotsOverlay({ phone, state, visible: state.botsOpen === true, onBack });
  try {
    Object.assign(view, await bridge.loadOverview(), { loading: false, error: '' });
  } catch (error) {
    view.loading = false;
    view.error = error instanceof Error ? error.message : '加载大肥鱼数据失败';
  }
  renderBotsOverlay({ phone, state, visible: state.botsOpen === true, onBack });
}

/** Render and wire the compact mobile "大肥鱼" overlay inside `phone`. @param {HTMLElement} overlay */
function captureBotsFocus(overlay) {
  const doc = overlay.ownerDocument || document;
  const active = /** @type {HTMLElement | null} */ (doc.activeElement);
  const prevScroll = overlay.querySelector('.surface-content')?.scrollTop || 0;
  if (!active || !overlay.contains(active)) return { wasFocused: false, prevScroll };
  const editing = active.tagName === 'INPUT' || active.tagName === 'TEXTAREA';
  const input = /** @type {HTMLInputElement} */ (active);
  return {
    wasFocused: true, prevScroll, focusKey: active.getAttribute('data-focus-key') || '',
    focusLabel: active.getAttribute('aria-label'), focusText: active.textContent || '', editing,
    placeholder: editing ? active.getAttribute('placeholder') : null,
    selection: editing ? [input.selectionStart, input.selectionEnd] : null,
  };
}

/** @param {HTMLElement} overlay @param {ReturnType<typeof captureBotsFocus>} saved @param {string} activeTab @param {HTMLButtonElement} fallbackBtn */
function restoreBotsFocus(overlay, saved, activeTab, fallbackBtn) {
  if (!saved.wasFocused) return;
  const buttons = /** @type {HTMLButtonElement[]} */ ([...overlay.querySelectorAll('button,[tabindex]')]);
  const byKey = (/** @type {string} */ k) => buttons.find((n) => n.getAttribute('data-focus-key') === k && !n.disabled);
  const next = (saved.focusKey ? byKey(saved.focusKey) : null)
    || (saved.editing ? /** @type {HTMLInputElement | undefined} */ ([...overlay.querySelectorAll('input,textarea')].find((n) => n.getAttribute('placeholder') === saved.placeholder)) : null)
    || buttons.find((n) => !n.disabled && n.getAttribute('aria-label') === saved.focusLabel && n.textContent === saved.focusText)
    || byKey(`bots:tab:${activeTab}`)
    || fallbackBtn;
  if (!next || (/** @type {any} */ (next)).disabled || next.closest?.('[inert]')) return;
  next.focus({ preventScroll: true });
  if (saved.editing && saved.selection && saved.selection[0] !== null && typeof (/** @type {any} */ (next)).setSelectionRange === 'function') {
    (/** @type {HTMLInputElement} */ (next)).setSelectionRange(saved.selection[0], saved.selection[1]);
  }
}

export function renderBotsOverlay(/** @type {{ phone: HTMLElement | null, state: any, visible: boolean, onBack: () => void }} */ { phone, state, visible, onBack }) {
  if (!phone) return;
  const view = ensureBotsState(state);
  let overlay = /** @type {HTMLElement | null} */ (getBotsOverlayElement(phone));
  if (!visible) {
    clearPendingUndoTimer(view);
    if (overlay) overlay.classList.add('hidden');
    return;
  }
  if (!overlay) {
    overlay = /** @type {HTMLElement} */ (h('section', {
      class: 'sessions-page', role: 'dialog', 'aria-modal': 'true', 'aria-label': '大肥鱼', dataset: { botsOverlay: 'true' },
    }));
    phone.append(overlay);
  }
  overlay.classList.remove('hidden');

  const rerender = () => renderBotsOverlay({ phone, state, visible: state.botsOpen === true, onBack });
  const runAction = async (/** @type {(bridge: any) => Promise<any>} */ fn) => {
    const activeClient = state.chisacode?.client || state.cloud?.client;
    const bridge = activeClient ? createBotsBridge(activeClient) : null;
    if (!bridge || view.busy) return;
    view.busy = true;
    view.error = '';
    rerender();
    try {
      await fn(bridge);
      await refreshBotsOverview({ phone, state, onBack });
    } catch (error) {
      view.error = error instanceof Error ? error.message : '操作失败';
    } finally {
      view.busy = false;
      rerender();
    }
  };

  const backBtn = actionButton('‹', 'icon-btn', onBack);
  backBtn.setAttribute('aria-label', '返回');
  backBtn.dataset.focusKey = 'bots:back';
  const refreshBtn = actionButton(view.loading ? '…' : '刷新', 'ghost-btn', () => { void refreshBotsOverview({ phone, state, onBack }); }, view.loading);
  refreshBtn.dataset.focusKey = 'bots:refresh';
  const head = h('div', { class: 'set-head' }, backBtn, h('h2', null, '大肥鱼'), refreshBtn);
  const tabBar = tabListNode({
    tabs: BOTS_TABS.map(([id, label]) => ({ id, label, idAttr: `bots-tab-${id}`, controls: 'bots-tabpanel', focusKey: `bots:tab:${id}` })),
    activeId: view.tab,
    label: '大肥鱼视图',
    className: 'tiles',
    tabClassName: 'tile',
    onSelect: (/** @type {string} */ id) => {
      Object.assign(view, { tab: id, selectedItemUid: '', selectedGroupId: '', selectedThreadId: '', renamingKind: '', renameDraft: '' });
      rerender();
    },
  });

  const bodyNodes = [...(view.error ? [h('p', { class: 'error' }, view.error)] : []), ...buildBotsTabBody(view, rerender, runAction)];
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
  const savedFocus = captureBotsFocus(overlay);
  const content = h('div', { class: 'options surface-content' }, tabBar, panel);
  overlay.replaceChildren(...(undoToast ? [head, content, undoToast] : [head, content]));
  content.scrollTop = savedFocus.prevScroll;
  restoreBotsFocus(overlay, savedFocus, view.tab, backBtn);
}
