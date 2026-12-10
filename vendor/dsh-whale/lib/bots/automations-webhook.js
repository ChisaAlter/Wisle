/**
 * Inbound webhook target resolution and single-SQLite-transaction ingestion
 * helpers for `automations-service.js`.
 */
import crypto from 'node:crypto';
import { matchesWebhookContains } from './connectors-service.js';
import { automationMatchesWebhookContains, findWebhookRuleMeta } from './automations-recovery.js';

/**
 * Resolve webhook-level `contains` filtering and matching enabled automations.
 * @param {{
 *   botsStore: any,
 *   workStore: any,
 *   automationId?: string | null,
 *   botId?: string | null,
 *   webhookId?: string | null,
 *   contains?: string | string[] | null,
 *   rawBody?: string | Buffer | null,
 *   payload?: any,
 * }} params
 */
export function resolveWebhookDispatchPlan({
  botsStore,
  workStore,
  automationId = null,
  botId = null,
  webhookId = null,
  contains = undefined,
  rawBody = null,
  payload = null,
}) {
  const webhookMeta = findWebhookRuleMeta(botsStore, botId, webhookId);
  const effectiveWebhookContains = contains !== undefined ? contains : webhookMeta?.contains;
  if (effectiveWebhookContains !== undefined && effectiveWebhookContains !== null) {
    if (!matchesWebhookContains({ contains: effectiveWebhookContains, rawBody, payload })) {
      return { webhookFiltered: true, targets: /** @type {any[]} */ ([]), filteredCount: 0 };
    }
  }
  const candidates = automationId
    ? [workStore.getAutomation(automationId)].filter((a) => a && a.enabled)
    : workStore.listAutomations({ botId, enabledOnly: true }).filter((/** @type {any} */ auto) => (
      Array.isArray(auto.triggers) && auto.triggers.some((/** @type {any} */ t) => (
        t.kind === 'webhook' && (!t.webhookId || !webhookId || t.webhookId === webhookId)
      ))
    ));
  let filteredCount = 0;
  /** @type {any[]} */
  const targets = [];
  for (const auto of candidates) {
    if (!automationMatchesWebhookContains(auto, webhookId, rawBody, payload)) {
      filteredCount += 1;
      continue;
    }
    const bot = botsStore.getBot(auto.botId);
    if (!bot || bot.paused) continue;
    targets.push(auto);
  }
  return { webhookFiltered: false, targets, filteredCount };
}

/** @param {string | null | undefined} payloadSha256 @param {string | Buffer | null | undefined} rawBody @param {any} payload */
function resolvePayloadDigest(payloadSha256, rawBody, payload) {
  if (typeof payloadSha256 === 'string' && payloadSha256.trim()) {
    return payloadSha256.trim();
  }
  const rawBuf = rawBody !== null && rawBody !== undefined
    ? (Buffer.isBuffer(rawBody) ? rawBody : Buffer.from(String(rawBody), 'utf8'))
    : Buffer.from(JSON.stringify(payload ?? {}), 'utf8');
  return crypto.createHash('sha256').update(rawBuf).digest('hex');
}

/** @param {any[]} targets @param {number | undefined} slotAt @param {number} now @param {(n: number) => number} nextUniqueSlotAt */
function buildWebhookClaimSpecs(targets, slotAt, now, nextUniqueSlotAt) {
  const hasExplicitSlot = typeof slotAt === 'number' && Number.isFinite(slotAt);
  return targets.map((auto) => ({
    automationId: auto.id,
    botId: auto.botId,
    slotAt: hasExplicitSlot ? Math.trunc(slotAt) : nextUniqueSlotAt(now),
    autoSlot: !hasExplicitSlot,
    runId: `run-${crypto.randomUUID().slice(0, 12)}`,
    coalescedCount: 1,
  }));
}

/** @param {any} txRes @param {{ webhookId: any, eventId: any, botId: string, webhookFiltered: boolean }} meta */
function buildEarlyWebhookOutcome(txRes, meta) {
  if (txRes.conflict) {
    return {
      ok: false,
      status: 409,
      conflict: true,
      duplicate: false,
      code: txRes.code ?? 'payload_conflict',
      webhookId: meta.webhookId,
      eventId: meta.eventId,
      expectedPayloadSha256: txRes.expectedPayloadSha256,
      receivedPayloadSha256: txRes.receivedPayloadSha256,
      event: txRes.event,
      error: `Webhook eventId ${String(meta.eventId)} already ingested with a different payload digest`,
    };
  }
  if (txRes.duplicate) {
    return {
      ok: true,
      status: 200,
      duplicate: true,
      deduplicated: true,
      conflict: false,
      webhookId: meta.webhookId,
      eventId: meta.eventId,
      botId: meta.botId,
      event: txRes.event,
      matched: 0,
      dispatches: [],
    };
  }
  if (meta.webhookFiltered) {
    return {
      ok: true,
      status: 200,
      duplicate: false,
      conflict: false,
      webhookId: meta.webhookId,
      eventId: meta.eventId,
      botId: meta.botId,
      event: txRes.event,
      matched: 0,
      dispatches: [],
      filtered: true,
      reason: 'contains_mismatch',
    };
  }
  return null;
}

/** @param {any[]} claims @param {(id: string, opts: Record<string, any>) => Promise<any>} runNow @param {{ now: number, webhookId: any, eventId: any, payload: any }} ctx */
async function dispatchClaimedWebhookTargets(claims, runNow, ctx) {
  const dispatches = [];
  for (const entry of claims) {
    if (!entry.claimed) {
      dispatches.push({
        ok: true,
        deduplicated: true,
        alreadyClaimed: true,
        claimId: entry.claim.claimId,
        claim: entry.claim,
        automationId: entry.automationId,
      });
      continue;
    }
    dispatches.push(await runNow(entry.automationId, {
      now: ctx.now,
      triggerKind: 'webhook',
      preClaimed: entry.claim,
      runId: entry.runId ?? undefined,
      triggerContext: { webhookId: ctx.webhookId, eventId: ctx.eventId, payload: ctx.payload },
    }));
  }
  return dispatches;
}

/** @param {Record<string, any>} params @param {() => number} nowFn */
function normalizeIngestWebhookParams(params, nowFn) {
  const now = typeof params.now === 'number' && Number.isFinite(params.now) ? params.now : nowFn();
  const signatureTs = typeof params.signatureTs === 'number' && Number.isFinite(params.signatureTs)
    ? Math.trunc(params.signatureTs)
    : Math.floor(now / 1000);
  return {
    now,
    signatureTs,
    automationId: params.automationId ?? null,
    botId: params.botId ?? null,
    webhookId: params.webhookId ?? null,
    eventId: params.eventId ?? null,
    payloadSha256: params.payloadSha256,
    contains: params.contains,
    rawBody: params.rawBody ?? null,
    payload: params.payload ?? null,
    slotAt: params.slotAt,
  };
}

/**
 * Atomically deduplicate `(webhookId, eventId, payloadSha256)` and create
 * durable `automation_claims` in ONE SQLite `BEGIN IMMEDIATE` transaction,
 * returning HTTP 409 conflict semantics on same-eventId digest mismatch.
 * @param {{
 *   botsStore: any,
 *   workStore: any,
 *   nextUniqueSlotAt: (now: number) => number,
 *   runNow: (id: string, opts: Record<string, any>) => Promise<any>,
 *   nowFn: () => number,
 * }} deps
 * @param {Record<string, any>} params
 */
export async function ingestWebhookEvent(deps, params) {
  const { botsStore, workStore, nextUniqueSlotAt, runNow, nowFn } = deps;
  if (typeof workStore.ingestWebhookEventAtomic !== 'function') {
    throw Object.assign(
      new Error('Durable workStore.ingestWebhookEventAtomic is required for webhook ingestion'),
      { code: 'durable_webhook_store_unavailable' },
    );
  }
  const input = normalizeIngestWebhookParams(params, nowFn);
  const plan = resolveWebhookDispatchPlan({ botsStore, workStore, ...input });
  const effectiveBotId = input.botId || plan.targets[0]?.botId || '';
  const digest = resolvePayloadDigest(input.payloadSha256, input.rawBody, input.payload);
  const claimSpecs = plan.webhookFiltered
    ? []
    : buildWebhookClaimSpecs(plan.targets, input.slotAt, input.now, nextUniqueSlotAt);

  const txRes = workStore.ingestWebhookEventAtomic({
    botId: effectiveBotId,
    webhookId: input.webhookId,
    eventId: input.eventId,
    signatureTs: input.signatureTs,
    payloadSha256: digest,
    automationId: input.automationId ?? plan.targets[0]?.id ?? null,
    status: claimSpecs.length > 0 ? 'dispatched' : 'accepted',
    claims: claimSpecs,
  }, input.now);

  const early = buildEarlyWebhookOutcome(txRes, {
    webhookId: input.webhookId,
    eventId: input.eventId,
    botId: effectiveBotId,
    webhookFiltered: plan.webhookFiltered,
  });
  if (early) return early;

  const dispatches = await dispatchClaimedWebhookTargets(txRes.claims, runNow, {
    now: input.now,
    webhookId: input.webhookId,
    eventId: input.eventId,
    payload: input.payload,
  });
  return {
    ok: true,
    status: 200,
    duplicate: false,
    conflict: false,
    webhookId: input.webhookId,
    eventId: input.eventId,
    botId: effectiveBotId,
    event: txRes.event,
    matched: plan.targets.length,
    dispatches,
    ...(plan.filteredCount > 0 ? { filteredCount: plan.filteredCount } : {}),
  };
}
