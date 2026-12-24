// The paired host or cloud federation gateway owns work item, budget and group state. Keep event and submission identities across the wire.
import { hostCall, unwrapHost } from './backend.js';
import { extractEntityProvenance, isPeerOfflineError } from './peer-provenance.js';

export const MOBILE_BOTS_RPC_ALLOWLIST = Object.freeze([
  'bots.list', 'bots.items.owner.list', 'bots.items.owner.review', 'bots.items.list', 'bots.items.detail', 'bots.items.ownerComment',
  'bots.items.ownerStatus', 'bots.items.ownerSnooze', 'bots.items.ownerReassign', 'bots.items.owner.reassign',
  'bots.access.list', 'bots.access.decide', 'bots.groups.list', 'bots.groups.create',
  'bots.groups.messages', 'bots.groups.send', 'bots.groups.approvePlan', 'bots.groups.newThread',
  'bots.groups.rename', 'bots.budget.get', 'bots.budget.usage', 'bots.decisions.read',
]);

const ALLOW_SET = new Set(MOBILE_BOTS_RPC_ALLOWLIST);
/** Normalize access decisions to the canonical protocol (`granted` | `declined`). @param {unknown} decision */
export function normalizeMobileAccessDecision(decision) {
  const raw = String(decision || '').trim().toLowerCase();
  return (raw === 'granted' || raw === 'approve' || raw === 'approved') ? 'granted' : 'declined';
}

/** Invoke a whitelisted `bots.*` method over E2EE or Wisle Cloud `dshBots.rpc`. */
export async function callBotsRpc(/** @type {any} */ client, /** @type {string} */ method, /** @type {Record<string, unknown>} */ params = {}) {
  const name = String(method || '').trim();
  if (!ALLOW_SET.has(name)) throw new Error('移动端不支持此大肥鱼操作');
  if (typeof client?.dshBotsRpc === 'function') {
    return unwrapHost(await client.dshBotsRpc(name, params));
  }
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
  return list.map((/** @type {any} */ bot) => {
    const id = pickStr(bot, ['id', 'botId']);
    return {
      id,
      name: pickStr(bot, ['name', 'displayName', 'id'], '未命名队友'),
      status: pickStr(bot, ['status']) || pickStr(bot?.kickoff, ['status'], 'ready'),
      needsYou: Number.isFinite(Number(bot?.needsYouCount ?? bot?.needsYou)) ? Number(bot?.needsYouCount ?? bot?.needsYou) : 0,
      role: pickStr(bot, ['role', 'tagline']),
      hostKind: pickStr(bot, ['hostKind']),
      ...extractEntityProvenance(bot, id),
    };
  }).filter((/** @type {any} */ bot) => Boolean(bot.id));
}

function mapQuestionOptions(/** @type {any} */ rawOpts, recommendedIdx = -1) {
  return (Array.isArray(rawOpts) ? rawOpts : []).map((/** @type {any} */ opt, /** @type {number} */ idx) => ({
    label: pickStr(opt, ['label', 'title', 'text'], String(opt ?? '')),
    detail: pickStr(opt, ['detail', 'description']),
    recommended: recommendedIdx >= 0 ? recommendedIdx === idx : opt?.recommended === true,
  })).filter((/** @type {any} */ opt) => Boolean(opt.label));
}

/** Normalize structured Ask questions attached to a Work Item across raw SQLite/view shapes. @param {any} item */
export function normalizeItemQuestions(item) {
  const rawAsk = item?.question?.data?.ask ?? item?.ask ?? item?.question?.ask ?? null;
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

function itemQuestion(/** @type {any} */ item) {
  const { question, questionEvent, questionEventId, question_event } = item;
  const data = question?.data;
  return {
    questionEventId: question?.eventId ?? questionEventId ?? question?.id ?? questionEvent ?? question_event ?? null,
    summary: (data?.ask ? pickStr(data.ask, ['context']) : pickStr(data, ['text'])) || pickStr(item, ['summary', 'note', 'description']),
    questions: normalizeItemQuestions(item),
  };
}

/** Normalize the hydrated owner rows, including question and review evidence. @param {any} raw */
export function normalizeBotItems(raw) {
  const rows = Array.isArray(raw) ? raw : (Array.isArray(raw?.items) ? raw.items : []);
  return rows.map((/** @type {any} */ item) => {
    const uid = pickStr(item, ['uid', 'id']);
    return {
      uid,
      botId: pickStr(item, ['ownerBotId', 'botId']),
      assigneeKind: pickStr(item, ['assigneeKind', 'assignee_kind'], 'bot'),
      title: pickStr(item, ['title', 'summary'], '未命名事项'),
      status: pickStr(item, ['status'], 'open'),
      ...itemQuestion(item),
      activeReview: item?.activeReview ?? null,
      isSnoozed: item?.isSnoozed ?? Number(item?.snoozedUntil) > Date.now(),
      waitNote: pickStr(item, ['waitNote', 'wait_note']),
      waitUntil: Number(item?.waitUntil ?? item?.wait_until ?? 0) || null,
      updatedAt: Number(item?.updatedAt ?? item?.createdAt ?? 0),
      hostKind: pickStr(item, ['hostKind']),
      ...extractEntityProvenance(item, uid),
    };
  }).filter((/** @type {any} */ item) => Boolean(item.uid));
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

export function normalizeGroupThreads(/** @type {any} */ rawThreads) {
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
    const pendingPlans = Array.isArray(group?.pendingPlans) ? group.pendingPlans : null;
    const rawIds = Array.isArray(group?.botIds) ? group.botIds
      : (Array.isArray(group?.memberBotIds) ? group.memberBotIds
        : (Array.isArray(group?.members) ? group.members.map((/** @type {any} */ m) => pickStr(m, ['botId', 'id'])) : []));
    const botIds = rawIds.map(String).filter(Boolean);
    const members = botIds.length || Number(group?.memberCount ?? 0);
    const id = pickStr(group, ['id', 'groupId']);
    return {
      id,
      name: pickStr(group, ['name', 'title'], '未命名群聊'),
      botIds,
      memberCount: Number.isFinite(members) ? members : 0,
      threads: normalizeGroupThreads(group?.threads),
      awaitingApproval: pendingPlans ? pendingPlans.length > 0 : Boolean(group?.awaitingApproval || group?.pendingPlan),
      pendingPlans: pendingPlans ?? [],
      hostKind: pickStr(group, ['hostKind']),
      ...extractEntityProvenance(group, id),
    };
  }).filter((/** @type {any} */ group) => Boolean(group.id));
}

function itemProgress(/** @type {any[]} */ bots, /** @type {any[]} */ items, /** @type {any} */ counts) {
  const doneItems = items.filter(item => item.status === 'done');
  const activeCount = counts ? (counts.working ?? 0) + (counts.planned ?? 0)
    : items.filter(item => ['in_progress', 'open', 'working', 'planned'].includes(item.status)).length;
  const waitingCount = counts?.waiting ?? items.filter(item => item.status === 'waiting').length;
  return {
    readyBots: bots.filter(b => b.status !== 'error').length, totalBots: bots.length,
    activeCount, waitingCount, doneCount: counts?.done ?? doneItems.length, recentDone: doneItems.slice(0, 3),
  };
}

function usageSummary(/** @type {any} */ budget) {
  const usage = budget?.today ?? budget;
  const cost = usage?.costUsd ?? usage?.totalCostUsd;
  const known = usage?.costKnown !== false && !(usage?.unknownCostEvents > 0) && Number.isFinite(cost);
  const limit = budget?.budget?.dailyLimitUsd ?? budget?.dailyLimitUsd ?? budget?.limitUsd;
  return { costUsd: known ? cost : null, dailyLimitUsd: Number.isFinite(limit) && limit >= 0 ? limit : null, offPeak: budget?.isOffPeak === true };
}

/** Build the 3-section mobile Digest report model (`needsYou`, `progress`, `fleet`). */
export function buildBotsDigest(/** @type {any} */ snapshot = {}) {
  const bots = Array.isArray(snapshot.bots) ? snapshot.bots : [];
  const items = Array.isArray(snapshot.items) ? snapshot.items : [];
  const access = Array.isArray(snapshot.access) ? snapshot.access : [];
  const groups = Array.isArray(snapshot.groups) ? snapshot.groups : [];
  const needsYouItems = items.filter((/** @type {any} */ item) => !item.isSnoozed && ['needs_you', 'review'].includes(item.status));
  const pendingAccess = access.filter((/** @type {any} */ req) => req.status === 'pending');
  const questions = snapshot.pending?.needs_you ?? needsYouItems.filter((/** @type {any} */ item) => item.status === 'needs_you').length;
  const reviews = snapshot.pending?.review ?? needsYouItems.filter((/** @type {any} */ item) => item.status === 'review').length;
  const pendingPlanCount = groups.reduce((/** @type {number} */ n, /** @type {any} */ g) => n + (g.pendingPlans?.length || Number(g.awaitingApproval || false)), 0);
  return {
    needsYou: { count: questions + reviews + pendingAccess.length, questions, reviews, items: needsYouItems, pendingAccess },
    progress: itemProgress(bots, items, snapshot.counts),
    fleet: { groupCount: groups.length, pendingPlanCount, ...usageSummary(snapshot.budget) },
  };
}

/** @param {any} client @param {string} botId */
async function readUsage(client, botId) {
  if (!botId) return { budget: null, budgetError: '' };
  try {
    const budget = await callBotsRpc(client, 'bots.budget.usage', { botId, days: 1 });
    if (!budget || (budget.botId && budget.botId !== botId)) throw new Error('无法读取该队友的用量记录，请刷新后重试。');
    return { budget, budgetError: '' };
  } catch (error) {
    return { budget: null, budgetError: isPeerOfflineError(error) ? '源设备已离线' : (error instanceof Error ? error.message : '读取失败，请重试。') };
  }
}

/** Create a high-level mobile Bots RPC bridge over a paired daemon client. @param {any} client */
export function createBotsBridge(client) {
  const readItems = (/** @type {any} */ cursor = null) => callBotsRpc(client, 'bots.items.owner.list', {
    includeClosed: true, attentionFirst: true, ...(cursor ? { cursor } : {}),
  });
  return {
    async loadOverview(selectedBotId = '') {
      const [botsRaw, rows, accessRaw, groupsRaw] = await Promise.all([
        callBotsRpc(client, 'bots.list'), readItems(),
        callBotsRpc(client, 'bots.access.list').catch(() => null), callBotsRpc(client, 'bots.groups.list').catch(() => null),
      ]);
      const bots = normalizeBotsList(botsRaw);
      const budgetBotId = bots.find((/** @type {any} */ b) => b.id === selectedBotId)?.id ?? bots[0]?.id ?? '';
      const snapshot = {
        bots, items: normalizeBotItems(rows), access: normalizeAccessRequests(accessRaw), groups: normalizeBotGroups(groupsRaw),
        accessUnavailable: accessRaw == null, groupsUnavailable: groupsRaw == null,
        counts: rows?.counts, pending: rows?.pending, nextCursor: rows?.nextCursor,
        budgetBotId, ...await readUsage(client, budgetBotId),
      };
      return { ...snapshot, digest: buildBotsDigest(snapshot) };
    },
    async loadUsage(/** @type {string} */ botId) {
      return { budgetBotId: botId, ...await readUsage(client, botId) };
    },
    async loadMoreItems(/** @type {any} */ cursor) {
      const result = await readItems(cursor);
      return { items: normalizeBotItems(result), nextCursor: result.nextCursor };
    },
    async loadItemDetail(/** @type {string} */ uid) {
      const detail = await callBotsRpc(client, 'bots.items.detail', { uid });
      const botId = detail?.item?.ownerBotId;
      if (!botId || detail.item.uid !== uid) throw new Error('未找到该事项的负责队友，请刷新列表。');
      const decisions = await callBotsRpc(client, 'bots.decisions.read', { botId, itemUid: uid });
      const rows = Array.isArray(decisions) ? decisions : decisions?.rows;
      if (!Array.isArray(rows)) throw new Error('决策记录读取失败，请重试。');
      return { detail, decisions: rows };
    },
    reviewItem: (/** @type {any} */ item, /** @type {string} */ action, reason = '') => callBotsRpc(client, 'bots.items.owner.review', {
      uid: item.uid, reviewUid: item.activeReview.reviewUid, action, ...(reason ? { reason } : {}),
    }),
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
      return callBotsRpc(client, 'bots.groups.messages', { groupId, ...(threadId ? { threadId } : {}), ...(Number.isInteger(options?.limit) ? { limit: options.limit } : {}),
        ...(Number.isInteger(options?.beforeSequence) ? { beforeSequence: options.beforeSequence } : {}) });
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
    async approveGroupPlan(/** @type {string} */ groupId, /** @type {any} */ message) {
      const { id: messageId, planGate, threadId } = message ?? {};
      const planRevision = planGate?.planRevision;
      if (!messageId || planGate?.status !== 'awaiting_approval' || !Number.isInteger(planRevision) || planRevision < 1) {
        throw new Error('没有找到待批准的计划，请刷新群聊。');
      }
      return callBotsRpc(client, 'bots.groups.approvePlan', { groupId, messageId, planRevision, ...(threadId ? { threadId } : {}) });
    },
    getBudget: (/** @type {string} */ botId) => callBotsRpc(client, 'bots.budget.get', { botId }),
  };
}

// Same one-line label as desktop botItemQuestionLine; each answer must occupy exactly one line.
function questionLine(/** @type {string} */ text) {
  const first = String(text ?? '').split('\n').find((line) => line.trim().length > 0) ?? '';
  return first
    .trim()
    .replace(/^(#{1,6}|>|[-*+]|\d+[.)])\s+/, '')
    .replace(/!?\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/(\*\*|__)(.+?)\1/g, '$2')
    .replace(/(^|[^\w*])[*_]([^*_\s][^*_]*?)[*_](?=[^\w*]|$)/g, '$1$2')
    .replace(/`([^`]*)`/g, '$1')
    .trim();
}

/** Build combined answer text & decisions payload from picked option indices. */
export function buildQuickAnswerPayload(/** @type {any} */ item, /** @type {Record<number, number[]>} */ picksMap) {
  const questions = Array.isArray(item?.questions) ? item.questions : [];
  /** @type {string[]} */
  const lines = [];
  const decisions = questions.map((/** @type {any} */ q, /** @type {number} */ idx) => {
    const picks = Array.isArray(picksMap?.[idx]) ? [...picksMap[idx]].sort((a, b) => a - b) : [];
    const labels = picks.map((/** @type {number} */ optIdx) => q.options?.[optIdx]?.label).filter((/** @type {unknown} */ label) => typeof label === 'string' && label);
    if (labels.length > 0) lines.push(questions.length > 1 ? `${questionLine(q.prompt)} → ${labels.join('、')}` : labels.join('、'));
    return { picks };
  });
  const choiceKey = decisions.map((/** @type {any} */ d, /** @type {number} */ i) => `${i}:${d.picks.join(',')}`).join('|');
  const qPart = item?.questionEventId !== undefined && item?.questionEventId !== null ? String(item.questionEventId) : 'none';
  const key = `ask:${item?.uid || 'item'}:${qPart}:`;
  let requestId = key + choiceKey;
  // Match desktop bot-quick-ask.ts for large multi-choice replies.
  if (requestId.length > 128) {
    let hash = 0x811c9dc5;
    for (const ch of choiceKey) hash = Math.imul(hash ^ ch.charCodeAt(0), 0x01000193);
    requestId = (key + (hash >>> 0).toString(16).padStart(8, '0')).slice(0, 128);
  }
  return { text: lines.join('\n').trim(), decisions, questionEventId: item?.questionEventId ?? null, requestId };
}
