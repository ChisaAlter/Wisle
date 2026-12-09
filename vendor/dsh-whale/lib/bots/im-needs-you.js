/**
 * IM Outbound Bridge resolution and Needs You card callback handling for `BotsRuntime`.
 */
import { botItemSnoozePresets } from '../../src/shared/bot-items.js';

const IM_OUTBOUND_BRIDGE_SYMBOL = Symbol.for('whaleisle.dsh-im.bot-outbound-bridge');
const IM_OUTBOUND_BRIDGE_LISTENERS_SYMBOL = Symbol.for('whaleisle.dsh-im.bot-outbound-bridge.listeners');

/** @param {any} ctx @param {string} key */
function readCtxService(ctx, key) {
  if (!ctx || typeof ctx !== 'object') return null;
  try {
    return typeof ctx.get === 'function' ? (ctx.get(key) ?? null) : (ctx[key] ?? null);
  } catch {
    return null;
  }
}

/** @param {{ explicitBridge?: any, ctx?: any }} [params] */
export function resolveRawImOutboundBridge({ explicitBridge = null, ctx = null } = {}) {
  return (
    explicitBridge
    ?? readCtxService(ctx, 'botOutboundBridge')
    ?? readCtxService(ctx, 'dshImOutboundBridge')
    ?? /** @type {Record<symbol, any>} */ (globalThis)[IM_OUTBOUND_BRIDGE_SYMBOL]
    ?? null
  );
}

/** @param {any} event */
function parseActionKind(event) {
  const action = String(event?.action ?? '').trim().toLowerCase();
  const kind = String(event?.kind ?? '').trim().toLowerCase();
  if (action === 'needs_you_approve' || kind === 'approve') return 'needs_you_approve';
  if (action === 'needs_you_snooze' || kind === 'snooze') return 'needs_you_snooze';
  if (action === 'needs_you_answer' || kind === 'answer') return 'needs_you_answer';
  if (action === 'plan_gate_approve' || kind === 'plan_approve') return 'plan_gate_approve';
  if (action === 'plan_gate_reject' || kind === 'plan_reject') return 'plan_gate_reject';
  return null;
}

const MAX_DEDUP_ENTRIES = 1_000;
/** @type {WeakMap<object, Map<string, any>>} */
const runtimeDedupCaches = new WeakMap();

/** @param {object} rt */
function getDedupCache(rt) {
  let cache = runtimeDedupCaches.get(rt);
  if (!cache) {
    cache = new Map();
    runtimeDedupCaches.set(rt, cache);
  }
  return cache;
}

/** @param {Map<string, any>} cache @param {string} key @param {any} value */
function recordDedupResult(cache, key, value) {
  cache.set(key, value);
  while (cache.size > MAX_DEDUP_ENTRIES) {
    const oldest = cache.keys().next().value;
    if (oldest === undefined) break;
    cache.delete(oldest);
  }
}

/** @param {string} action @param {any} event */
function buildDedupKey(action, event) {
  const msgId = String(event?.eventId ?? event?.messageId ?? '').trim();
  if (!msgId) return '';
  const target = String(event?.groupId ?? event?.itemUid ?? '').trim();
  const planMsgId = String(event?.planMessageId ?? event?.groupMessageId ?? '').trim();
  return `${action}:${msgId}:${target}:${planMsgId}`;
}

/** @param {any} rt @param {any} item @param {{ kind: 'owner', device: string }} actor */
function snoozeNeedsYouItem(rt, item, actor) {
  const now = Date.now();
  const presetAt = botItemSnoozePresets(now)?.[0]?.at;
  const until = Number.isInteger(presetAt) && presetAt > now ? presetAt : now + 3 * 60 * 60 * 1000;
  rt.itemsStore.ownerSnooze({ items: [{ uid: item.uid }], until }, actor, now);
  rt.eventBus?.emit({ botIds: [item.ownerBotId], kinds: ['items'] });
  return {
    ok: true,
    handled: true,
    action: 'needs_you_snooze',
    kind: 'snooze',
    itemUid: item.uid,
    status: item.status,
    snoozedUntil: until,
  };
}

/** @param {any} rt */
function triggerApproveOwedMail(rt) {
  const fn = rt.hasCustomWakeBot
    ? rt.mailReconciler?.reconcileOwedMail
    : rt.sessionRuntime?.sendOwedMail;
  if (typeof fn !== 'function') return;
  void Promise.resolve()
    .then(() => (rt.isClosed?.() ? null : fn()))
    .catch((error) => { rt.onError?.(error, { phase: 'im_needs_you_approve' }); });
}

/** @param {any} rt @param {any} item @param {{ kind: 'owner', device: string }} actor @param {any} event */
function approveNeedsYouItem(rt, item, actor, event) {
  const reqId = event?.messageId ? `im-approve:${String(event.messageId)}` : undefined;
  if (item.status === 'needs_you') {
    if (item.questionEvent) {
      rt.itemsStore.ownerComment(
        item.uid,
        { text: 'Owner approved via IM card.', ...(reqId ? { requestId: reqId } : {}) },
        actor,
      );
    }
    const current = rt.itemsStore.get(item.uid);
    if (current?.status === 'needs_you') {
      rt.itemsStore.ownerStatus([item.uid], { status: 'working', note: 'Owner approved via IM card.' }, actor);
    }
  } else if (item.status === 'planned') {
    rt.itemsStore.ownerStatus([item.uid], { status: 'working', note: 'Owner approved via IM card.' }, actor);
  }
  const updated = rt.itemsStore.get(item.uid);
  rt.eventBus?.emit({ botIds: [item.ownerBotId], kinds: ['items'] });
  triggerApproveOwedMail(rt);
  return {
    ok: true,
    handled: true,
    action: 'needs_you_approve',
    kind: 'approve',
    itemUid: item.uid,
    status: updated?.status ?? 'working',
  };
}

/** @param {any} rt @param {any} item @param {{ kind: 'owner', device: string }} actor @param {any} event */
function answerNeedsYouItem(rt, item, actor, event) {
  const answerText = String(event?.answerText ?? event?.text ?? '').trim();
  if (!answerText) {
    return {
      ok: false,
      handled: true,
      code: 'invalid_argument',
      error: '请提供回答内容，例如：/answer <code> 你的回复',
    };
  }
  const reqId = event?.messageId ? `im-answer:${String(event.messageId)}` : undefined;
  rt.itemsStore.ownerComment(
    item.uid,
    { text: answerText, ...(reqId ? { requestId: reqId } : {}) },
    actor,
  );
  const current = rt.itemsStore.get(item.uid);
  if (current?.status === 'needs_you') {
    rt.itemsStore.ownerStatus([item.uid], { status: 'working', note: 'Owner answered via IM.' }, actor);
  }
  const updated = rt.itemsStore.get(item.uid);
  rt.eventBus?.emit({ botIds: [item.ownerBotId], kinds: ['items'] });
  triggerApproveOwedMail(rt);
  return {
    ok: true,
    handled: true,
    action: 'needs_you_answer',
    kind: 'answer',
    itemUid: item.uid,
    answerText,
    status: updated?.status ?? 'working',
  };
}

/** @param {any} event */
function parsePlanGateTarget(event) {
  return {
    groupId: String(event?.groupId ?? '').trim(),
    planMessageId: String(event?.planMessageId ?? event?.groupMessageId ?? '').trim(),
    threadId: String(event?.threadId ?? '').trim(),
  };
}

/** @param {any} event @param {any} origin */
function resolvePlanGateDeliveryTarget(event, origin) {
  const ev = event ?? {};
  const orig = origin ?? {};
  const channel = String(ev.channel ?? orig.channel ?? '').trim().toLowerCase();
  const targetId = String(ev.targetId ?? ev.chatId ?? orig.targetId ?? '').trim();
  if (!channel || !targetId) return null;
  const accountId = String(ev.accountId ?? orig.accountId ?? '').trim() || null;
  const replyTo = String(ev.replyTo ?? orig.replyTo ?? '').trim() || undefined;
  return { channel, accountId, targetId, replyTo };
}

/** @param {any} rt @param {any} event @param {{ groupId: string, planMessageId: string, summary: string }} params */
async function deliverPlanGateSummary(rt, event, { groupId, planMessageId, summary }) {
  if (!summary) return null;
  const origin = rt.imGroupBridge?.getPlanGateOrigin?.(groupId, planMessageId) ?? null;
  const target = resolvePlanGateDeliveryTarget(event, origin);
  if (!target) return null;

  const outbound = rt.imOutboundBridge?.current ?? resolveRawImOutboundBridge({ ctx: rt.ctx });
  if (!outbound || typeof outbound.deliverReply !== 'function') return null;

  return outbound.deliverReply({
    channel: target.channel,
    accountId: target.accountId,
    targetId: target.targetId,
    text: summary,
    ...(target.replyTo ? { replyTo: target.replyTo } : {}),
  }).catch((/** @type {any} */ err) => ({ ok: false, error: err?.message ?? String(err) }));
}

/** @param {any} rt @param {any} event @param {{ kind: 'owner', device: string }} actor */
async function handlePlanGateApprove(rt, event, actor) {
  const { groupId, planMessageId, threadId } = parsePlanGateTarget(event);
  if (!groupId || !planMessageId) {
    return { ok: false, handled: false, code: 'invalid_argument', error: 'groupId and planMessageId are required.' };
  }
  if (!rt.groupsService || typeof rt.groupsService.approveGroupPlan !== 'function') {
    return { ok: false, handled: true, code: 'groups_unavailable', error: 'Group service is unavailable.' };
  }
  const approved = await rt.groupsService.approveGroupPlan({
    groupId,
    messageId: planMessageId,
    ...(threadId ? { threadId } : {}),
  });
  const summary = String(approved?.summary ?? approved?.planGate?.summary ?? '').trim();
  const summaryDelivery = await deliverPlanGateSummary(rt, event, { groupId, planMessageId, summary });
  return {
    ok: true,
    handled: true,
    action: 'plan_gate_approve',
    kind: 'plan_approve',
    groupId,
    planMessageId,
    status: approved?.planGate?.status ?? 'completed',
    summary,
    actor,
    summaryDelivery,
  };
}

/** @param {any} rt @param {any} group @param {string} groupId @param {string} planMessageId @param {string} threadId */
function findGroupPlanMessage(rt, group, groupId, planMessageId, threadId) {
  const threadIds = threadId ? [threadId] : (group.threads ?? [{ id: '' }]).map((/** @type {any} */ t) => String(t.id ?? ''));
  for (const tid of threadIds) {
    const res = rt.groupsStore.readMessages(groupId, { threadId: tid, limit: 200 });
    const found = res.messages.find((/** @type {any} */ m) => m.id === planMessageId);
    if (found) return found;
  }
  return null;
}

/** @param {any} rt @param {any} event @param {{ kind: 'owner', device: string }} actor */
function handlePlanGateReject(rt, event, actor) {
  const { groupId, planMessageId, threadId } = parsePlanGateTarget(event);
  if (!groupId || !planMessageId) {
    return { ok: false, handled: false, code: 'invalid_argument', error: 'groupId and planMessageId are required.' };
  }
  const group = rt.groupsStore?.getGroup?.(groupId);
  if (!group) {
    return { ok: false, handled: true, code: 'not_found', error: `未找到群组：${groupId}` };
  }
  const found = findGroupPlanMessage(rt, group, groupId, planMessageId, threadId);
  if (!found) {
    return { ok: false, handled: true, code: 'not_found', error: `未找到对应的计划消息：${planMessageId}` };
  }
  if (found.planGate?.status !== 'awaiting_approval') {
    return {
      ok: false,
      handled: true,
      code: 'invalid_state',
      error: `当前计划状态为 ${found.planGate?.status ?? 'unknown'}，无需重复拒绝。`,
    };
  }
  const now = Date.now();
  rt.groupsStore.updateMessage(planMessageId, (/** @type {any} */ msg) => ({
    ...msg,
    planGate: {
      ...(msg.planGate ?? {}),
      status: 'rejected',
      rejectedAt: now,
      rejectedBy: actor.device,
      updatedAt: now,
    },
  }));
  rt.eventBus?.emit({ kinds: ['groups'] });
  return {
    ok: true,
    handled: true,
    action: 'plan_gate_reject',
    kind: 'plan_reject',
    groupId,
    planMessageId,
    status: 'rejected',
  };
}

/** @param {any} rt @param {string} action @param {any} event @param {{ kind: 'owner', device: string }} actor @param {Map<string, any>} dedupCache @param {string} dedupKey */
async function executePlanGateAction(rt, action, event, actor, dedupCache, dedupKey) {
  const { groupId, planMessageId } = parsePlanGateTarget(event);
  if (dedupKey) {
    // Reserve key synchronously before awaiting approveGroupPlan so concurrent duplicates are ignored.
    recordDedupResult(dedupCache, dedupKey, {
      ok: true,
      handled: true,
      action,
      deduplicated: true,
      groupId,
      planMessageId,
      status: action === 'plan_gate_approve' ? 'executing' : 'rejected',
    });
  }
  try {
    const outcome = action === 'plan_gate_approve'
      ? await handlePlanGateApprove(rt, event, actor)
      : handlePlanGateReject(rt, event, actor);
    if (dedupKey) {
      if (outcome?.ok) recordDedupResult(dedupCache, dedupKey, outcome);
      else dedupCache.delete(dedupKey);
    }
    return outcome;
  } catch (error) {
    if (dedupKey) dedupCache.delete(dedupKey);
    throw error;
  }
}

/** @param {any} rt @param {string} action @param {any} event @param {{ kind: 'owner', device: string }} actor @param {Map<string, any>} dedupCache @param {string} dedupKey */
function executeNeedsYouItemAction(rt, action, event, actor, dedupCache, dedupKey) {
  const itemUid = String(event?.itemUid ?? '').trim();
  if (!itemUid) {
    return { ok: false, handled: false, code: 'invalid_argument', error: 'itemUid and valid action are required.' };
  }
  const item = rt.itemsStore?.get?.(itemUid);
  if (!item) {
    return { ok: false, handled: true, code: 'not_found', error: '未找到对应的工作事项，可能已被移除。' };
  }
  if (item.status === 'done' || item.status === 'canceled') {
    return { ok: false, handled: true, code: 'item_closed', error: `该事项当前已处于 ${item.status} 状态，无需重复操作。` };
  }
  let outcome;
  if (action === 'needs_you_snooze') outcome = snoozeNeedsYouItem(rt, item, actor);
  else if (action === 'needs_you_answer') outcome = answerNeedsYouItem(rt, item, actor, event);
  else outcome = approveNeedsYouItem(rt, item, actor, event);
  if (dedupKey && outcome?.ok) {
    recordDedupResult(dedupCache, dedupKey, outcome);
  }
  return outcome;
}

/**
 * Execute an IM `needs_you_approve` / `needs_you_snooze` / `needs_you_answer` /
 * `plan_gate_approve` / `plan_gate_reject` callback against `BotsRuntime`
 * with idempotent message-ID deduplication.
 * @param {any} rt
 * @param {any} event
 */
export async function handleImNeedsYouAction(rt, event) {
  if (!rt || rt.isClosed?.()) return { handled: false };
  const action = parseActionKind(event);
  if (!action) {
    return { ok: false, handled: false, code: 'invalid_argument', error: 'Valid action is required.' };
  }

  const dedupCache = getDedupCache(rt);
  const dedupKey = buildDedupKey(action, event);
  if (dedupKey && dedupCache.has(dedupKey)) {
    return { ...dedupCache.get(dedupKey), deduplicated: true };
  }

  /** @type {{ kind: 'owner', device: string }} */
  const actor = { kind: 'owner', device: event?.channel ? `im:${String(event.channel)}` : 'im' };

  if (action === 'plan_gate_approve' || action === 'plan_gate_reject') {
    return executePlanGateAction(rt, action, event, actor, dedupCache, dedupKey);
  }
  return executeNeedsYouItemAction(rt, action, event, actor, dedupCache, dedupKey);
}

/** @returns {Set<(bridge: any) => void>} */
function ensureBridgeListeners() {
  const store = /** @type {Record<symbol, any>} */ (globalThis);
  let listeners = store[IM_OUTBOUND_BRIDGE_LISTENERS_SYMBOL];
  if (!(listeners instanceof Set)) {
    listeners = new Set();
    store[IM_OUTBOUND_BRIDGE_LISTENERS_SYMBOL] = listeners;
  }
  return listeners;
}

/**
 * Register a Needs You callback handler on the active `dsh-im` outbound bridge
 * (and track late bridge activation in host mode) with symmetric cleanup.
 * @param {{ ctx?: any, explicitBridge?: any, getRuntime: () => any }} params
 */
export function bindImNeedsYouActionHandler({ ctx = null, explicitBridge = null, getRuntime }) {
  /** @type {any} */
  let boundBridge = null;
  /** @type {(() => void) | null} */
  let disposeCurrent = null;
  let disposed = false;
  const handler = async (/** @type {any} */ event) => handleImNeedsYouAction(getRuntime(), event);

  /** @param {any} bridge */
  const attachTo = (bridge) => {
    if (disposed || bridge === boundBridge) return;
    try { disposeCurrent?.(); } catch { /* Best-effort cleanup. */ }
    disposeCurrent = null;
    boundBridge = bridge ?? null;
    if (typeof boundBridge?.registerActionHandler === 'function') {
      disposeCurrent = boundBridge.registerActionHandler(handler);
    }
  };

  attachTo(resolveRawImOutboundBridge({ explicitBridge, ctx }));

  /** @type {((bridge: any) => void) | null} */
  let listener = null;
  if (!explicitBridge) {
    listener = (nextBridge) => {
      attachTo(nextBridge ?? resolveRawImOutboundBridge({ explicitBridge: null, ctx }));
    };
    ensureBridgeListeners().add(listener);
  }

  return () => {
    disposed = true;
    if (listener) {
      ensureBridgeListeners().delete(listener);
      listener = null;
    }
    try { disposeCurrent?.(); } catch { /* Best-effort cleanup. */ }
    disposeCurrent = null;
    boundBridge = null;
  };
}
