/**
 * Linearized outbound delivery claim & outcome reconciliation for `dsh-im`.
 *
 * Wraps `DeliveryLedger.claimSend` / `completeSend` (either the desktop SQLite
 * ledger or the built-in local ledger) around `deliverReply` transport calls.
 *
 * Critical safety invariant:
 * - An empty `messageId` on a channel without idempotency/reconcile support is
 *   NEVER treated as a retryable failure — it is recorded as `'unknown'` and
 *   hard-suppresses all future blind resends for `(decisionId, channel, revision)`.
 */
import crypto from 'node:crypto';
import { createDingtalkApi } from '../dingtalk/dingtalk-api.mjs';
import { TelegramApi, validTelegramToken } from '../telegram/telegram-api.mjs';

export const SUPPRESSED_UNKNOWN_NO_BLIND_RESEND = 'delivery_status_unknown_no_blind_resend';

function cleanStr(value) {
  return typeof value === 'string' && value.trim() ? value.trim() : '';
}

export function extractMessageId(providerResult) {
  if (!providerResult || typeof providerResult !== 'object') return null;
  const candidate = providerResult.messageId
    ?? providerResult.message_id
    ?? providerResult.id
    ?? providerResult.data?.message_id
    ?? providerResult.data?.messageId
    ?? null;
  return cleanStr(candidate) || null;
}

export function hasChannelIdempotencyOrReconcile({ sender = null, hasIdempotencyOrReconcile = undefined } = {}) {
  if (typeof hasIdempotencyOrReconcile === 'boolean') return hasIdempotencyOrReconcile;
  if (sender && typeof sender === 'object') {
    if (typeof sender.hasIdempotencyOrReconcile === 'boolean') return sender.hasIdempotencyOrReconcile;
    if (
      sender.supportsIdempotency === true
      || sender.supportsReconcile === true
      || typeof sender.reconcileMessage === 'function'
    ) {
      return true;
    }
  }
  return false;
}

/**
 * Reconcile a transport delivery outcome into a ledger status and retry verdict.
 */
export function reconcileDeliveryOutcome({
  delivered = false,
  messageId = null,
  hasIdempotencyOrReconcile = false,
  definitelyNotSent = false,
} = {}) {
  const cleanId = cleanStr(messageId) || null;
  const canReconcile = hasIdempotencyOrReconcile === true;
  if (delivered === true && cleanId) {
    return { status: 'sent', messageId: cleanId, retryable: false, noBlindResend: false };
  }
  if (delivered === true && canReconcile) {
    return { status: 'sent', messageId: null, retryable: false, noBlindResend: false };
  }
  if (delivered === true) {
    return {
      status: 'unknown',
      messageId: null,
      retryable: false,
      noBlindResend: true,
      suppressedReason: SUPPRESSED_UNKNOWN_NO_BLIND_RESEND,
    };
  }
  if (definitelyNotSent === true || canReconcile) {
    return { status: 'failed', messageId: null, retryable: true, noBlindResend: false };
  }
  return {
    status: 'unknown',
    messageId: null,
    retryable: false,
    noBlindResend: true,
    suppressedReason: SUPPRESSED_UNKNOWN_NO_BLIND_RESEND,
  };
}

/**
 * Standalone in-memory DeliveryLedger matching the exact contract of
 * `src/main/approval-monitor/delivery-ledger.js` for `dsh-im` usage.
 */
export function createLocalDeliveryLedger({ nowImpl = Date.now } = {}) {
  let nextFencingToken = 1;
  /** @type {Map<string, any>} */
  const claimsById = new Map();
  /** @type {Map<string, any[]>} */
  const claimsByKey = new Map();

  function keyOf(decisionId, channel, revision) {
    return `${decisionId}\0${String(channel).toLowerCase()}\0${revision}`;
  }

  function claimSend({ decisionId, channel, targetUserId, revision, now = nowImpl() }) {
    const cleanDecision = cleanStr(decisionId);
    const cleanChannel = cleanStr(channel).toLowerCase();
    const cleanTarget = cleanStr(targetUserId);
    if (!cleanDecision || !cleanChannel || !cleanTarget || !Number.isSafeInteger(revision) || revision < 1) {
      throw new TypeError('claimSend requires decisionId, channel, targetUserId, and positive integer revision');
    }
    const key = keyOf(cleanDecision, cleanChannel, revision);
    const prior = claimsByKey.get(key) || [];
    if (prior.some((c) => c.status === 'unknown')) {
      return { allowed: false, suppressedReason: SUPPRESSED_UNKNOWN_NO_BLIND_RESEND };
    }
    if (prior.some((c) => c.status === 'sent')) {
      return { allowed: false, suppressedReason: 'already_sent' };
    }
    if (prior.some((c) => c.status === 'claimed')) {
      return { allowed: false, suppressedReason: 'delivery_in_flight' };
    }
    const fencingToken = nextFencingToken++;
    const claimId = `claim-${fencingToken}-${crypto.randomUUID().slice(0, 8)}`;
    const record = {
      claimId,
      decisionId: cleanDecision,
      channel: cleanChannel,
      targetUserId: cleanTarget,
      revision,
      fencingToken,
      status: 'claimed',
      messageId: null,
      hasIdempotencyOrReconcile: false,
      errorCode: null,
      errorMessage: null,
      createdAt: now,
      updatedAt: now,
    };
    claimsById.set(claimId, record);
    prior.push(record);
    claimsByKey.set(key, prior);
    return {
      allowed: true,
      claimId,
      fencingToken,
      decisionId: cleanDecision,
      channel: cleanChannel,
      targetUserId: cleanTarget,
      revision,
    };
  }

  function completeSend(claimId, fencingToken, outcome = {}) {
    const record = claimsById.get(claimId);
    if (!record) return { ok: false, code: 'claim_not_found' };
    if (record.fencingToken !== fencingToken) {
      return { ok: false, code: 'fencing_token_mismatch', expectedFencingToken: record.fencingToken };
    }
    if (record.status !== 'claimed') {
      return { ok: false, code: 'claim_already_completed', status: record.status };
    }
    const resolved = reconcileDeliveryOutcome(outcome);
    record.status = resolved.status;
    record.messageId = resolved.messageId;
    record.hasIdempotencyOrReconcile = outcome?.hasIdempotencyOrReconcile === true;
    record.errorCode = cleanStr(outcome?.errorCode) || null;
    record.errorMessage = cleanStr(outcome?.errorMessage) || null;
    record.updatedAt = typeof outcome?.now === 'number' ? outcome.now : nowImpl();
    return {
      ok: true,
      claimId,
      fencingToken,
      status: record.status,
      messageId: record.messageId,
      noBlindResend: record.status === 'unknown',
      claim: { ...record },
    };
  }

  return {
    claimSend,
    completeSend,
    getClaim: (claimId) => (claimsById.has(claimId) ? { ...claimsById.get(claimId) } : null),
    listClaims: ({ decisionId } = {}) => [...claimsById.values()]
      .filter((c) => !decisionId || c.decisionId === decisionId)
      .map((c) => ({ ...c })),
  };
}

export async function invokeRegisteredSender(sender, payload) {
  if (typeof sender === 'function') {
    return sender(payload);
  }
  if (sender && typeof sender === 'object') {
    if (payload.card && typeof sender.sendCard === 'function') {
      return sender.sendCard(payload);
    }
    if (typeof sender.deliverReply === 'function') {
      return sender.deliverReply(payload);
    }
    if (typeof sender.sendText === 'function') {
      return sender.sendText(payload);
    }
    if (typeof sender.sendMessage === 'function') {
      return sender.sendMessage(payload);
    }
    if (payload.channel === 'dingtalk' && sender.clientId && sender.clientSecret && sender.sessionWebhook) {
      const api = createDingtalkApi({ fetchImpl: sender.fetchImpl });
      const text = payload.card?.markdown || payload.text;
      return api.sendText({
        clientId: sender.clientId,
        clientSecret: sender.clientSecret,
        sessionWebhook: sender.sessionWebhook,
        text,
        signal: payload.signal,
      });
    }
    if (payload.channel === 'telegram' && validTelegramToken(sender.token)) {
      const api = new TelegramApi({ token: sender.token, fetchImpl: sender.fetchImpl });
      return api.sendMessage({
        chatId: payload.targetId,
        text: payload.text,
        replyToMessageId: payload.replyTo,
        signal: payload.signal,
      });
    }
  }
  throw Object.assign(new Error(`Invalid outbound sender registered for ${payload.channel}`), {
    code: 'invalid_sender',
    definitelyNotSent: true,
  });
}

export function validateDeliveryRequest({ normChannel, rawChannel, targetId, text, card, leaveThread, found, accountId, senderKeyStr }) {
  if (!normChannel) {
    return {
      ok: false,
      delivered: false,
      code: 'unsupported_channel',
      channel: cleanStr(rawChannel) || null,
      targetId: cleanStr(targetId) || null,
      error: `Unsupported IM channel: ${String(rawChannel ?? '')}`,
    };
  }
  const normTarget = cleanStr(targetId);
  if (!normTarget) {
    return {
      ok: false,
      delivered: false,
      code: 'missing_target',
      channel: normChannel,
      targetId: null,
      error: 'targetId is required for IM delivery',
    };
  }
  const cleanText = typeof text === 'string' ? text.trim() : '';
  if (!cleanText && !card && !leaveThread) {
    return {
      ok: false,
      delivered: false,
      code: 'empty_message',
      channel: normChannel,
      targetId: normTarget,
      error: 'Reply text or card payload is required',
    };
  }
  if (!found) {
    return {
      ok: false,
      delivered: false,
      code: 'channel_not_connected',
      channel: normChannel,
      accountId: cleanStr(accountId) || null,
      targetId: normTarget,
      error: `No active outbound sender registered for ${senderKeyStr}`,
    };
  }
  return null;
}

/**
 * Execute an outbound IM delivery with optional DeliveryLedger linearization
 * and safe outcome reconciliation (empty `messageId` without reconcile -> `unknown`,
 * never triggering blind retry loops).
 */
export async function executeClaimedDelivery({
  ledger = null,
  decisionId = null,
  revision = 1,
  targetUserId = null,
  channel,
  accountId = null,
  targetId,
  payload,
  found,
  hasIdempotencyOrReconcile = undefined,
  logger = console,
}) {
  const cleanDecisionId = cleanStr(decisionId);
  const useLedger = Boolean(ledger && cleanDecisionId);
  const normRevision = Number.isSafeInteger(revision) && revision >= 1 ? revision : 1;
  const normTargetUserId = cleanStr(targetUserId) || targetId;
  const canReconcile = hasChannelIdempotencyOrReconcile({
    sender: found.sender,
    hasIdempotencyOrReconcile,
  });

  let claim = null;
  if (useLedger) {
    claim = await ledger.claimSend({
      decisionId: cleanDecisionId,
      channel,
      targetUserId: normTargetUserId,
      revision: normRevision,
    });
    if (!claim?.allowed) {
      const reason = cleanStr(claim?.suppressedReason) || 'delivery_suppressed';
      const isUnknown = reason === SUPPRESSED_UNKNOWN_NO_BLIND_RESEND;
      return {
        ok: false,
        delivered: false,
        suppressed: true,
        code: reason,
        suppressedReason: reason,
        deliveryStatus: isUnknown ? 'unknown' : 'suppressed',
        retryable: false,
        noBlindResend: isUnknown,
        channel,
        accountId,
        targetId,
        decisionId: cleanDecisionId,
        revision: normRevision,
      };
    }
  }

  const sendPayload = claim
    ? { ...payload, claimId: claim.claimId, fencingToken: claim.fencingToken }
    : payload;

  try {
    const providerResult = await invokeRegisteredSender(found.sender, sendPayload);
    const messageId = extractMessageId(providerResult);
    let completion = null;
    if (claim) {
      completion = await ledger.completeSend(claim.claimId, claim.fencingToken, {
        delivered: true,
        messageId,
        hasIdempotencyOrReconcile: canReconcile,
      });
    }
    const reconciled = reconcileDeliveryOutcome({
      delivered: true,
      messageId,
      hasIdempotencyOrReconcile: canReconcile,
    });
    const deliveryStatus = completion?.status ?? reconciled.status;
    return {
      ok: true,
      delivered: true,
      channel,
      accountId,
      targetId,
      senderKey: found.key,
      messageId,
      deliveryStatus,
      retryable: false,
      noBlindResend: deliveryStatus === 'unknown',
      ...(claim ? { claimId: claim.claimId, fencingToken: claim.fencingToken } : {}),
      providerResult: providerResult ?? null,
    };
  } catch (error) {
    logger?.warn?.(`[dsh-im:bot-outbound] delivery failed on ${found.key}:`, error?.message ?? error);
    const definitelyNotSent = error?.definitelyNotSent === true || error?.code === 'invalid_sender';
    let completion = null;
    if (claim) {
      completion = await ledger.completeSend(claim.claimId, claim.fencingToken, {
        delivered: false,
        messageId: null,
        hasIdempotencyOrReconcile: canReconcile,
        definitelyNotSent,
        errorCode: cleanStr(error?.code) || 'delivery_failed',
        errorMessage: error?.message || String(error),
      });
    }
    const reconciled = reconcileDeliveryOutcome({
      delivered: false,
      messageId: null,
      hasIdempotencyOrReconcile: canReconcile,
      definitelyNotSent,
    });
    const deliveryStatus = completion?.status ?? reconciled.status;
    return {
      ok: false,
      delivered: false,
      code: cleanStr(error?.code) || (deliveryStatus === 'unknown' ? 'delivery_status_unknown' : 'delivery_failed'),
      deliveryStatus,
      retryable: deliveryStatus === 'failed',
      noBlindResend: deliveryStatus === 'unknown',
      ...(claim ? { claimId: claim.claimId, fencingToken: claim.fencingToken } : {}),
      channel,
      accountId,
      targetId,
      senderKey: found.key,
      error: error?.message || String(error),
    };
  }
}
