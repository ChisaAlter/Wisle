/**
 * IM Group Room Bridge for `BotsRuntime`.
 *
 * Registers the process-level `botGroupBridge` (`Symbol.for('whaleisle.dsh-im.bot-group-bridge')`)
 * so `dsh-im` forwards inbound messages for group-bound routes to `groupsService.send`,
 * streams member replies and `@MemberName` handoff dividers back to IM, and sends
 * Coordinator Plan-Gate approval cards when a plan enters `awaiting_approval`.
 */
import { resolveRawImOutboundBridge } from './im-needs-you.js';

const BOT_GROUP_BRIDGE_SYMBOL = Symbol.for('whaleisle.dsh-im.bot-group-bridge');
const MAX_ORIGIN_ENTRIES = 500;

/** @param {unknown} value */
function cleanStr(value) {
  return typeof value === 'string' && value.trim() ? value.trim() : '';
}

/** @param {string} groupId @param {string} messageId */
export function planGateOriginKey(groupId, messageId) {
  return `${cleanStr(groupId)}:${cleanStr(messageId)}`;
}

/**
 * Format completed group turns (including `@MemberName` handoff turns) into
 * readable IM reply segments with handoff dividers.
 * @param {any} message
 * @returns {Array<{ botId: string, botName: string, text: string, isHandoff: boolean, depth: number }>}
 */
export function collectGroupReplySegments(message) {
  const turns = Array.isArray(message?.turns) ? message.turns : [];
  /** @type {Array<{ botId: string, botName: string, text: string, isHandoff: boolean, depth: number }>} */
  const segments = [];
  for (const turn of turns) {
    if (!turn || typeof turn !== 'object') continue;
    // Skip Phase 1 coordinator planning raw JSON turns when a planGate card will be sent.
    if (turn.phase === 'plan' && message?.planGate?.status === 'awaiting_approval') continue;
    const reply = cleanStr(turn.reply);
    if (!reply) continue;
    const isHandoff = Boolean(turn.handoffFromBotId || (Number(turn.handoffDepth) || 0) > 0);
    const botName = cleanStr(turn.botName) || cleanStr(turn.botId) || 'Bot';
    segments.push({
      botId: cleanStr(turn.botId),
      botName,
      text: reply,
      isHandoff,
      depth: Number(turn.handoffDepth) || 0,
    });
  }
  return segments;
}

/**
 * Format reply segments into a single or multi-part IM message stream with
 * clear handoff dividers.
 * @param {Array<{ botId: string, botName: string, text: string, isHandoff: boolean, depth: number }>} segments
 * @returns {string[]}
 */
export function formatGroupReplyMessages(segments) {
  return segments.map((seg) => (
    seg.isHandoff
      ? `——— ↳ @${seg.botName} ———\n${seg.text}`
      : `**${seg.botName}**:\n${seg.text}`
  ));
}

/**
 * Mount the process-level `botGroupBridge` for a `BotsRuntime` instance.
 * @param {{
 *   ctx?: any,
 *   explicitOutboundBridge?: any,
 *   getRuntime: () => any,
 * }} params
 */
export function bindImGroupBridge({ ctx = null, explicitOutboundBridge = null, getRuntime }) {
  /** @type {Map<string, { channel: string, accountId: string | null, targetId: string, replyTo?: string, threadId: string, createdAt: number }>} */
  const planGateOrigins = new Map();

  /** @param {string} key @param {any} origin */
  function rememberPlanGateOrigin(key, origin) {
    if (!key || !origin) return;
    planGateOrigins.set(key, {
      channel: cleanStr(origin.channel).toLowerCase(),
      accountId: cleanStr(origin.accountId) || null,
      targetId: cleanStr(origin.targetId || origin.chatId),
      ...(cleanStr(origin.replyTo) ? { replyTo: cleanStr(origin.replyTo) } : {}),
      threadId: cleanStr(origin.threadId),
      createdAt: Date.now(),
    });
    while (planGateOrigins.size > MAX_ORIGIN_ENTRIES) {
      const oldest = planGateOrigins.keys().next().value;
      if (oldest === undefined) break;
      planGateOrigins.delete(oldest);
    }
  }

  /** @param {string} groupId @param {string} messageId */
  function getPlanGateOrigin(groupId, messageId) {
    return planGateOrigins.get(planGateOriginKey(groupId, messageId)) ?? null;
  }

  /**
   * Forward an inbound IM message for a group-bound route into `groupsService.send`,
   * deliver member replies / handoff dividers, and emit a Coordinator Plan-Gate card
   * when `planGate.status === 'awaiting_approval'`.
   * @param {Record<string, any>} payload
   */
  async function handleInboundMessage(payload = {}) {
    const rt = getRuntime();
    if (!rt || rt.isClosed?.()) {
      return { ok: false, handled: false, code: 'runtime_unavailable', error: 'Bots runtime is unavailable.' };
    }
    const groupId = cleanStr(payload.groupId);
    const channel = cleanStr(payload.channel).toLowerCase();
    const accountId = cleanStr(payload.accountId) || null;
    const targetId = cleanStr(payload.targetId || payload.chatId);
    const threadId = cleanStr(payload.threadId);
    const text = cleanStr(payload.text);
    const images = Array.isArray(payload.images) ? payload.images : [];
    const authorName = cleanStr(payload.authorName) || 'Owner';
    const messageId = cleanStr(payload.messageId) || undefined;
    const replyTo = cleanStr(payload.replyTo) || undefined;

    if (!groupId || (!text && images.length === 0)) {
      return { ok: false, handled: false, code: 'invalid_argument', error: 'groupId and message text/images are required.' };
    }

    const sendRes = await rt.groupsService.send({
      groupId,
      threadId,
      text,
      images,
      authorName,
      ...(messageId ? { messageId } : {}),
      waitForReplies: true,
    });

    const group = rt.groupsStore?.getGroup?.(groupId) ?? null;
    const groupName = cleanStr(group?.name) || groupId;
    const msg = sendRes?.message ?? null;
    const outbound = resolveRawImOutboundBridge({ explicitBridge: explicitOutboundBridge, ctx });

    const deliverTextFn = typeof payload.deliverText === 'function'
      ? payload.deliverText
      : (outbound && typeof outbound.deliverReply === 'function' && channel && targetId
          ? (chunk) => outbound.deliverReply({ channel, accountId, targetId, text: chunk, replyTo })
          : null);

    // 1. Stream/deliver member replies & handoff dividers.
    const segments = collectGroupReplySegments(msg);
    const formattedReplies = formatGroupReplyMessages(segments);
    const deliveredReplies = [];
    for (const replyText of formattedReplies) {
      if (deliverTextFn) {
        const res = await deliverTextFn(replyText);
        deliveredReplies.push({ text: replyText, result: res ?? null });
      } else {
        deliveredReplies.push({ text: replyText, result: null });
      }
    }

    // 2. If Coordinator Plan-Gate entered awaiting_approval, send the Plan-Gate card.
    let planGateCardResult = null;
    if (msg?.planGate?.status === 'awaiting_approval') {
      const originKey = planGateOriginKey(groupId, msg.id);
      rememberPlanGateOrigin(originKey, { channel, accountId, targetId, replyTo, threadId });

      const planPayload = {
        groupId,
        groupName,
        messageId: msg.id,
        threadId: msg.threadId ?? threadId,
        steps: Array.isArray(msg.planGate.steps) ? msg.planGate.steps : [],
        summary: cleanStr(msg.planGate.planText) || '',
        channel,
        accountId,
        targetId,
        replyTo,
      };

      if (outbound && typeof outbound.sendPlanGateCard === 'function' && channel && targetId) {
        planGateCardResult = await outbound.sendPlanGateCard(planPayload);
      } else if (typeof payload.deliverCard === 'function' && outbound && typeof outbound.buildPlanGateCardPayload === 'function') {
        const built = outbound.buildPlanGateCardPayload(planPayload);
        planGateCardResult = await payload.deliverCard(built);
      } else if (deliverTextFn) {
        const stepLines = planPayload.steps.map((/** @type {any} */ s, /** @type {number} */ i) => `${i + 1}. ${s.botName || s.botId}: ${s.task}`);
        const fallbackText = [`[Coordinator Plan · ${groupName}]`, ...stepLines].join('\n');
        planGateCardResult = await deliverTextFn(fallbackText);
      }
    }

    return {
      ok: true,
      handled: true,
      groupId,
      groupName,
      messageId: msg?.id ?? null,
      deduplicated: Boolean(sendRes?.deduplicated),
      replies: formattedReplies,
      deliveredReplies,
      planGateStatus: msg?.planGate?.status ?? null,
      planGateCardResult,
    };
  }

  const bridge = Object.freeze({
    handleInboundMessage,
    rememberPlanGateOrigin,
    getPlanGateOrigin,
  });

  const store = /** @type {Record<symbol, any>} */ (globalThis);
  const previous = store[BOT_GROUP_BRIDGE_SYMBOL] ?? null;
  store[BOT_GROUP_BRIDGE_SYMBOL] = bridge;
  if (ctx && typeof ctx === 'object') {
    try {
      if (typeof ctx.provide === 'function') ctx.provide('botGroupBridge', bridge);
      else if (typeof ctx.set === 'function') ctx.set('botGroupBridge', bridge);
      else ctx.botGroupBridge = bridge;
    } catch {
      // Cordis proxy may disallow undeclared properties; global symbol still holds bridge.
    }
  }

  return {
    bridge,
    dispose() {
      if (store[BOT_GROUP_BRIDGE_SYMBOL] === bridge) {
        if (previous) store[BOT_GROUP_BRIDGE_SYMBOL] = previous;
        else delete store[BOT_GROUP_BRIDGE_SYMBOL];
      }
      planGateOrigins.clear();
    },
  };
}
