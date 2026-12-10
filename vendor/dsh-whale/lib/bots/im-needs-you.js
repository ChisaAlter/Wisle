/**
 * IM Outbound Bridge resolution and Needs You card callback handling for `BotsRuntime`.
 */
import fs from 'node:fs';
import path from 'node:path';
import { botItemSnoozePresets } from '../../src/shared/bot-items.js';

const IM_OUTBOUND_BRIDGE_SYMBOL = Symbol.for('whaleisle.dsh-im.bot-outbound-bridge');
const IM_OUTBOUND_BRIDGE_LISTENERS_SYMBOL = Symbol.for('whaleisle.dsh-im.bot-outbound-bridge.listeners');
const SUPPORTED_IM_CHANNELS = new Set([
  'feishu',
  'wecom',
  'dingtalk',
  'telegram',
  'discord',
  'slack',
  'qq',
  'weixin',
  'whatsapp',
]);
const PRIVATE_CHAT_TYPES = new Set(['private', 'p2p', 'dm']);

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
function parseNeedsYouKind(event) {
  if (event?.kind === 'approve' || event?.action === 'needs_you_approve') return 'approve';
  if (event?.kind === 'snooze' || event?.action === 'needs_you_snooze') return 'snooze';
  return null;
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

/** @param {unknown} value */
function cleanNonEmpty(value) {
  return typeof value === 'string' && value.trim() ? value.trim() : '';
}

/** @param {string} channel @param {unknown} value */
function canonicalSenderIdForChannel(channel, value) {
  const cleaned = cleanNonEmpty(value);
  if (!cleaned) return '';
  if (cleaned === '*') return '*';
  if (channel === 'whatsapp') {
    const stripped = cleaned.toLowerCase().replace(/^\+/, '');
    const atIndex = stripped.indexOf('@');
    const local = atIndex >= 0 ? stripped.slice(0, atIndex) : stripped;
    const colonIndex = local.indexOf(':');
    return (colonIndex >= 0 ? local.slice(0, colonIndex) : local) || stripped;
  }
  return cleaned;
}

/** @param {string} filePath */
function readJsonFileSafe(filePath) {
  try {
    const raw = fs.readFileSync(filePath, 'utf8');
    const parsed = JSON.parse(raw);
    return { exists: true, error: false, data: parsed && typeof parsed === 'object' ? parsed : null };
  } catch (error) {
    const code = /** @type {any} */ (error)?.code;
    if (code === 'ENOENT') return { exists: false, error: false, data: null };
    return { exists: true, error: true, data: null };
  }
}

/** @param {Record<string, any>} doc @param {string} accountId */
function findLegacyChannelBotConfig(doc, accountId) {
  if (!doc || typeof doc !== 'object') return null;
  if (Array.isArray(doc.bots)) {
    return doc.bots.find((/** @type {any} */ b) => cleanNonEmpty(b?.id ?? b?.botId) === accountId) ?? null;
  }
  if (Array.isArray(doc.accounts)) {
    return doc.accounts.find((/** @type {any} */ a) => cleanNonEmpty(a?.id ?? a?.accountId ?? a?.botId) === accountId) ?? null;
  }
  const topId = cleanNonEmpty(doc.id ?? doc.botId ?? doc.accountId);
  return !topId || topId === accountId ? doc : null;
}

/** @type {Record<string, (config: Record<string, any>) => { raw: unknown[], hadWildcard: boolean }>} */
const LEGACY_OWNER_COLLECTORS = {
  feishu: (config) => ({
    raw: Array.isArray(config.ownerOpenIds) ? [...config.ownerOpenIds] : (config.ownerOpenId ? [config.ownerOpenId] : []),
    hadWildcard: false,
  }),
  weixin: (config) => ({ raw: [config.ownerUserId], hadWildcard: false }),
  qq: (config) => ({ raw: [config.ownerUserOpenid], hadWildcard: false }),
  dingtalk: (config) => {
    const list = Array.isArray(config.approvedSenders) ? config.approvedSenders : [];
    return {
      raw: list.map((/** @type {any} */ entry) => (typeof entry === 'string' ? entry : entry?.staffId)),
      hadWildcard: false,
    };
  },
  telegram: (config) => {
    const mode = cleanNonEmpty(config.accessMode) || 'compatible';
    if (mode === 'private-allowlist' && Array.isArray(config.allowedUsers)) {
      return { raw: config.allowedUsers.map(String), hadWildcard: false };
    }
    return { raw: [], hadWildcard: mode === 'compatible' };
  },
  whatsapp: (config) => {
    const mode = cleanNonEmpty(config.accessMode) || 'self-only';
    if (mode === 'open') return { raw: [], hadWildcard: true };
    if (mode === 'self-only') return { raw: [config.accountJid], hadWildcard: false };
    if (mode === 'private-allowlist' && Array.isArray(config.allowedNumbers)) {
      return { raw: [...config.allowedNumbers], hadWildcard: false };
    }
    return { raw: [], hadWildcard: false };
  },
};

/** @param {string} channel @param {Record<string, any>} config */
function collectLegacyRawOwners(channel, config) {
  const collector = LEGACY_OWNER_COLLECTORS[channel];
  if (collector) return collector(config);
  const raw = Array.isArray(config.allowedSenders)
    ? [...config.allowedSenders]
    : (config.ownerUserId ? [config.ownerUserId] : []);
  return { raw, hadWildcard: false };
}

/** @param {string} channel @param {Record<string, any> | null} botConfig */
function resolveSoleLegacyOwner(channel, botConfig) {
  if (!botConfig || typeof botConfig !== 'object') return null;
  const collected = collectLegacyRawOwners(channel, botConfig);
  if (collected.hadWildcard) return null;
  /** @type {Set<string>} */
  const unique = new Set();
  for (const entry of collected.raw) {
    const comparable = canonicalSenderIdForChannel(channel, entry);
    if (!comparable) continue;
    if (comparable === '*') return null;
    unique.add(comparable);
  }
  return unique.size === 1 ? [...unique][0] : null;
}

/** @param {(params: Record<string, any>) => any} verifier @param {{ channel: string, accountId: string, canonicalSenderId: string }} identity @param {any} event */
function runCustomOwnerVerifier(verifier, identity, event) {
  const res = verifier({
    channel: identity.channel,
    accountId: identity.accountId,
    operatorId: identity.canonicalSenderId,
    canonicalSenderId: identity.canonicalSenderId,
    botId: cleanNonEmpty(event?.botId) || null,
    itemUid: cleanNonEmpty(event?.itemUid) || null,
    chatId: cleanNonEmpty(event?.chatId) || null,
    event,
  });
  if (typeof res === 'boolean') {
    return { decided: true, ok: res, reason: res ? '' : 'IM owner verifier rejected this sender.' };
  }
  const ok = Boolean(res?.ok === true || (res?.authorized === true && res?.role === 'owner'));
  const reason = ok ? '' : (cleanNonEmpty(res?.reason) || 'IM owner verifier rejected this sender.');
  return { decided: true, ok, reason };
}

/** @param {any} lookup @param {{ channel: string, accountId: string, canonicalSenderId: string }} identity @param {any} event */
function runMemberLookupVerifier(lookup, identity, event) {
  const verdict = lookup.lookup({
    channel: identity.channel,
    accountId: identity.accountId,
    canonicalSenderId: identity.canonicalSenderId,
    verifiedByInbound: event?.verifiedOwner !== false,
  });
  const ok = Boolean(verdict?.authorized === true && verdict?.role === 'owner');
  const reason = ok ? '' : (cleanNonEmpty(verdict?.reason) || 'Only the paired owner may adjudicate Needs You items.');
  return { decided: true, ok, reason };
}

/** @param {any} rt @param {{ channel: string, accountId: string, canonicalSenderId: string }} identity @param {any} event */
function verifyExplicitOwnerHook(rt, identity, event) {
  if (typeof rt?.verifyImOwner === 'function') {
    return runCustomOwnerVerifier(rt.verifyImOwner, identity, event);
  }
  if (typeof rt?.authorizedMemberLookup?.lookup === 'function') {
    return runMemberLookupVerifier(rt.authorizedMemberLookup, identity, event);
  }
  const liveGate = rt?.singleOwnerGate ?? readCtxService(rt?.ctx, 'singleOwnerGate');
  if (typeof liveGate?.isOwner === 'function') {
    const ok = liveGate.isOwner({
      channel: identity.channel,
      botId: identity.accountId,
      senderId: identity.canonicalSenderId,
    }) === true;
    return { decided: true, ok, reason: ok ? '' : 'Single-owner access gate rejected this sender.' };
  }
  return { decided: false, ok: false, reason: '' };
}

/** @param {string} dshHome @param {{ channel: string, accountId: string, canonicalSenderId: string }} identity */
function verifyPersistedSingleOwner(dshHome, identity) {
  if (!dshHome) {
    return { ok: false, reason: 'Needs You callback cannot verify owner without a configured dshHome.' };
  }
  const senderComparable = canonicalSenderIdForChannel(identity.channel, identity.canonicalSenderId);
  const accessPath = path.join(dshHome, 'integrations', 'dsh-im', 'single-owner-access.json');
  const accessDoc = readJsonFileSafe(accessPath);
  if (accessDoc.error) {
    return { ok: false, reason: 'Single-owner access store is unreadable; rejecting Needs You callback.' };
  }
  const botKey = `${identity.channel}:${identity.accountId}`;
  const record = accessDoc.data?.bots?.[botKey];
  if (record && typeof record === 'object') {
    if (record.revoked === true) {
      return { ok: false, reason: 'Owner pairing for this IM account has been revoked.' };
    }
    const storedOwnerId = canonicalSenderIdForChannel(identity.channel, record.owner?.platformUserId);
    if (storedOwnerId) {
      if (storedOwnerId !== '*' && storedOwnerId === senderComparable) {
        return { ok: true, reason: '' };
      }
      return { ok: false, reason: 'Sender does not match the paired owner for this IM account.' };
    }
  }
  const channelConfigPath = path.join(dshHome, 'integrations', `dsh-${identity.channel}`, 'config.json');
  const channelDoc = readJsonFileSafe(channelConfigPath);
  if (!channelDoc.exists || channelDoc.error || !channelDoc.data) {
    return { ok: false, reason: 'No paired owner found for this IM account.' };
  }
  const botConfig = findLegacyChannelBotConfig(channelDoc.data, identity.accountId);
  const soleOwner = resolveSoleLegacyOwner(identity.channel, botConfig);
  if (soleOwner && soleOwner === senderComparable) {
    return { ok: true, reason: '' };
  }
  return { ok: false, reason: 'Sender is not a verified paired owner for this IM account.' };
}

/** @param {any} event */
function hasDisallowedActorMetadata(event) {
  if (event?.verifiedOwner === false) return true;
  for (const rawRole of [event?.role, event?.senderRole, event?.actor?.kind]) {
    const role = cleanNonEmpty(rawRole).toLowerCase();
    if (role && role !== 'owner') return true;
  }
  const chatType = cleanNonEmpty(event?.chatType).toLowerCase();
  return Boolean(chatType && !PRIVATE_CHAT_TYPES.has(chatType));
}

/**
 * Verify that an IM Needs You callback comes from the verified paired Owner of
 * an explicit `(channel, accountId, canonicalSenderId)` — never forging owner
 * privilege blindly from `event.channel`.
 * @param {any} rt
 * @param {any} event
 * @returns {{ ok: true, actor: { kind: 'owner', device: string } } | { ok: false, code: string, error: string }}
 */
function verifyNeedsYouOwnerActor(rt, event) {
  const channel = cleanNonEmpty(event?.channel).toLowerCase();
  const accountId = cleanNonEmpty(event?.accountId);
  const canonicalSenderId = cleanNonEmpty(event?.canonicalSenderId ?? event?.operatorId);
  if (!SUPPORTED_IM_CHANNELS.has(channel) || !accountId || accountId === '*' || !canonicalSenderId || canonicalSenderId === '*') {
    return {
      ok: false,
      code: 'unauthorized_actor',
      error: 'Needs You callback requires a valid IM channel, accountId, and non-wildcard operatorId.',
    };
  }
  if (hasDisallowedActorMetadata(event)) {
    return {
      ok: false,
      code: 'unauthorized_actor',
      error: 'Needs You callback rejected: unverified, non-owner, or group-chat actor.',
    };
  }
  const identity = { channel, accountId, canonicalSenderId };
  const explicit = verifyExplicitOwnerHook(rt, identity, event);
  const verdict = explicit.decided
    ? explicit
    : verifyPersistedSingleOwner(cleanNonEmpty(rt?.dshHome), identity);
  if (!verdict.ok) {
    return {
      ok: false,
      code: 'unauthorized_actor',
      error: verdict.reason || 'Only the verified paired owner may adjudicate Needs You items.',
    };
  }
  return {
    ok: true,
    actor: {
      kind: 'owner',
      device: `verified-im:${channel}:${accountId}`,
    },
  };
}

/** @param {any} item @param {any} event */
function validateNeedsYouTargetItem(item, event) {
  if (!item) {
    return { ok: false, handled: true, code: 'not_found', error: '未找到对应的工作事项，可能已被移除。' };
  }
  const eventBotId = cleanNonEmpty(event?.botId);
  if (eventBotId && item.ownerBotId && eventBotId !== item.ownerBotId) {
    return { ok: false, handled: true, code: 'bot_mismatch', error: '该卡片所属机器人与工作事项归属不一致。' };
  }
  if (item.status === 'done' || item.status === 'canceled') {
    return { ok: false, handled: true, code: 'item_closed', error: `该事项当前已处于 ${item.status} 状态，无需重复操作。` };
  }
  const expectedVersion = event?.expectedVersion ?? event?.expectedRevision ?? event?.version;
  if (Number.isInteger(expectedVersion) && Number.isInteger(item.version) && expectedVersion !== item.version) {
    return { ok: false, handled: true, code: 'stale_version', error: `该事项已更新至版本 ${item.version}，旧卡片操作已过期。` };
  }
  return null;
}

/**
 * Execute an IM `needs_you_approve` / `needs_you_snooze` callback against `BotsRuntime`.
 * @param {any} rt
 * @param {any} event
 */
export function handleImNeedsYouAction(rt, event) {
  if (!rt || rt.isClosed?.()) return { handled: false };
  const kind = parseNeedsYouKind(event);
  const itemUid = cleanNonEmpty(event?.itemUid);
  if (!kind || !itemUid) {
    return { ok: false, handled: false, code: 'invalid_argument', error: 'itemUid and valid action are required.' };
  }
  const auth = verifyNeedsYouOwnerActor(rt, event);
  if (!auth.ok) {
    return { ok: false, handled: true, code: auth.code, error: auth.error };
  }
  const item = rt.itemsStore?.get?.(itemUid);
  const itemError = validateNeedsYouTargetItem(item, event);
  if (itemError) return itemError;
  return kind === 'snooze'
    ? snoozeNeedsYouItem(rt, item, auth.actor)
    : approveNeedsYouItem(rt, item, auth.actor, event);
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
