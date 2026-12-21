'use strict';

const { rpc } = require('../workspace-rpc');
const { constantTimeEqual } = require('../../shared/secret');
const { sanitizeIconUrl } = require('./state');
const { createDesktopEscalationScheduler, prepareCoordinatorSettle } = require('./delivery-ledger');
const { createSharedLoopbackMux, getSharedLoopbackMux } = require('./shared-mux');

const MAX_COMMAND_CHARS = 4000;
const MAX_PLAN_SUMMARY_CHARS = 600;
const DEFAULT_RECONCILE_DELAY_MS = 200;

/** @type {Set<(eventId: string, settlement?: Record<string, any>) => void>} */
const remoteSettlementHandlers = new Set();

/**
 * Notify all active main-process approval wire clients that a remote peer settled an
 * approval via `$events/result`, dismissing duplicate local popups and cancelling 15s IM escalation.
 * @param {string} eventId
 * @param {{ action?: string, actionId?: string, actorUserId?: string, machineId?: string, source?: string }} [settlement]
 * @returns {boolean}
 */
function notifyRemoteApprovalSettled(eventId, settlement = {}) {
  const cleanId = nonEmptyString(eventId);
  if (!cleanId) return false;
  let notified = false;
  for (const handler of [...remoteSettlementHandlers]) {
    try {
      handler(cleanId, settlement);
      notified = true;
    } catch {
      /* isolate handler errors */
    }
  }
  return notified;
}

/**
 * @typedef {import('./state').ApprovalAction} ApprovalAction
 * @typedef {import('./state').LocalizedText} LocalizedText
 * @typedef {import('./state').PendingApprovalItem} PendingApprovalItem
 *
 * @typedef {
 *   | { kind: 'tool-approval', eventId: string }
 *   | { kind: 'permission-approval', eventId: string, questionId: string, approveOption: string, rejectOption: string, alwaysOption: string | null }
 *   | { kind: 'plan-review', eventId: string, questionId: string, approveOption: string }
 * } WireSettlementRecipe
 *
 * @typedef {{ item: PendingApprovalItem, recipe: WireSettlementRecipe }} NormalizedApproval
 */

/** @param {unknown} value @returns {value is Record<string, any>} */
function isRecord(value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

/** @param {unknown} value @returns {string} */
function nonEmptyString(value) {
  return typeof value === 'string' ? value.trim() : '';
}

/** @param {string} fallback @param {unknown} byLocale @returns {LocalizedText} */
function makeLocalizedText(fallback, byLocale) {
  /** @type {Record<string, string>} */
  const clean = {};
  let hasEntries = false;
  if (isRecord(byLocale)) {
    for (const [key, val] of Object.entries(byLocale)) {
      const text = nonEmptyString(val);
      if (text) {
        clean[key] = text;
        hasEntries = true;
      }
    }
  }
  const safeFallback = nonEmptyString(fallback) || clean.en || Object.values(clean)[0] || '';
  return hasEntries ? { fallback: safeFallback, byLocale: clean } : { fallback: safeFallback };
}

/** @param {string} fallback @param {unknown} byLocale @returns {LocalizedText | null} */
function optionalLocalizedText(fallback, byLocale) {
  return nonEmptyString(fallback) || isRecord(byLocale) ? makeLocalizedText(fallback, byLocale) : null;
}

/** @param {string} text @param {number} limit @returns {string} */
function truncateText(text, limit) {
  return text.length <= limit ? text : `${text.slice(0, Math.max(0, limit - 1)).trimEnd()}…`;
}

/** @param {string} toolName @param {unknown} rawArgs @returns {string | null} */
function extractCommandPreview(toolName, rawArgs) {
  if (rawArgs === undefined || rawArgs === null) return null;
  let parsed = rawArgs;
  if (typeof rawArgs === 'string') {
    const trimmed = rawArgs.trim();
    if (!trimmed) return null;
    try { parsed = JSON.parse(trimmed); } catch { return truncateText(trimmed, MAX_COMMAND_CHARS); }
  }
  if (typeof parsed === 'string') {
    const trimmed = parsed.trim();
    return trimmed ? truncateText(trimmed, MAX_COMMAND_CHARS) : null;
  }
  if (!isRecord(parsed)) return null;

  const keys = toolName === 'terminal_send'
    ? ['text', 'input', 'command', 'cmd']
    : ['command', 'cmd', 'script', 'text', 'path', 'file_path', 'url'];
  for (const key of keys) {
    const value = nonEmptyString(parsed[key]);
    if (value) return truncateText(value, MAX_COMMAND_CHARS);
  }
  if (Object.keys(parsed).length === 0) return null;
  try { return truncateText(JSON.stringify(parsed, null, 2), MAX_COMMAND_CHARS); } catch { return null; }
}

/** @param {string} line @returns {string} */
function stripMarkdownLine(line) {
  return line
    .replace(/^\s*#{1,6}\s+/, '')
    .replace(/^\s*[-*+]\s+/, '')
    .replace(/^\s*\d+\.\s+/, '')
    .replace(/\[([^\]]+)\]\([^)]+\)/g, '$1')
    .replace(/[`*_~]+/g, '')
    .trim();
}

/** @param {string} detail @returns {{ title: string, summary: string | null }} */
function extractPlanPreview(detail) {
  if (typeof detail !== 'string' || detail.trim() === '') return { title: '', summary: null };
  const lines = detail.split(/\r?\n/).map(stripMarkdownLine).filter(Boolean);
  if (lines.length === 0) return { title: '', summary: null };
  const [first, ...rest] = lines;
  return {
    title: first,
    summary: rest.length > 0 ? truncateText(rest.join('\n'), MAX_PLAN_SUMMARY_CHARS) : null,
  };
}

/** @param {unknown} raw @returns {{ requester: { sessionId: string, label: string } | null, call: Record<string, any> | null }} */
function extractRequester(raw) {
  if (!isRecord(raw)) return { requester: null, call: null };
  const call = isRecord(raw.call) ? raw.call : null;
  const sessionId = nonEmptyString(raw.sessionId);
  if (!sessionId) return { requester: null, call };
  return { requester: { sessionId, label: nonEmptyString(raw.label) || sessionId }, call };
}

/** @param {unknown} raw @param {string} origin @returns {{ name: string, icon?: string } | null} */
function extractSubject(raw, origin) {
  if (!isRecord(raw)) return null;
  const name = nonEmptyString(raw.name);
  if (!name) return null;
  const icon = sanitizeIconUrl(raw.icon, origin);
  return icon ? { name, icon } : { name };
}

const MAX_APPROVAL_DETAIL_FIELDS = 12;

/** @param {unknown} raw @returns {{ summary?: string, cwd?: string, fields?: Array<{ label: string, value: string }> } | null} */
function sanitizeApprovalDetails(raw) {
  if (!isRecord(raw)) return null;
  const summary = nonEmptyString(raw.summary);
  const cwd = nonEmptyString(raw.cwd);
  /** @type {Array<{ label: string, value: string }>} */
  const fields = [];
  if (Array.isArray(raw.fields)) {
    for (const entry of raw.fields) {
      if (fields.length >= MAX_APPROVAL_DETAIL_FIELDS) break;
      if (!isRecord(entry)) continue;
      const label = nonEmptyString(entry.label);
      const value = nonEmptyString(entry.value);
      if (label && value) {
        fields.push({ label: truncateText(label, 80), value: truncateText(value, MAX_COMMAND_CHARS) });
      }
    }
  }
  if (!summary && !cwd && fields.length === 0) return null;
  return {
    ...(summary ? { summary: truncateText(summary, MAX_COMMAND_CHARS) } : {}),
    ...(cwd ? { cwd: truncateText(cwd, MAX_COMMAND_CHARS) } : {}),
    ...(fields.length > 0 ? { fields } : {}),
  };
}

/** @param {{ summary?: string, cwd?: string, fields?: Array<{ label: string, value: string }> } | null} details @returns {string | null} */
function formatApprovalDetailsPreview(details) {
  if (!details) return null;
  /** @type {string[]} */
  const lines = [];
  if (details.summary) lines.push(details.summary);
  if (details.cwd) lines.push(`cwd: ${details.cwd}`);
  for (const field of details.fields ?? []) lines.push(`${field.label}: ${field.value}`);
  return lines.length > 0 ? truncateText(lines.join('\n'), MAX_COMMAND_CHARS) : null;
}

/** @param {Record<string, any>} frame @param {{ connectionEpoch: number, now: number }} ctx @returns {NormalizedApproval} */
function normalizeToolApproval(frame, ctx) {
  const req = isRecord(frame.request) ? frame.request : {};
  const eventId = String(frame.eventId);
  const { requester, call } = extractRequester(req.requester);
  const effectiveTool = nonEmptyString(req.toolName) || nonEmptyString(call?.name);
  const callId = req.callId !== undefined && req.callId !== null ? String(req.callId) : null;
  const details = sanitizeApprovalDetails(req.details);
  const callPreview = call ? extractCommandPreview(effectiveTool, call.arguments) : null;
  const commandPreview = callPreview || formatApprovalDetailsPreview(details);
  const reasonFallback = typeof req.reason === 'string' && req.reason.trim() ? req.reason : (details?.summary ?? '');
  const title = makeLocalizedText(
    effectiveTool || 'Tool approval',
    effectiveTool ? undefined : { zh: '工具执行审批', en: 'Tool approval' },
  );
  /** @type {PendingApprovalItem} */
  const item = {
    eventId,
    kind: 'tool-approval',
    sessionId: String(frame.agentId),
    sessionTitle: null,
    title,
    description: optionalLocalizedText(reasonFallback, req.displayReason),
    toolName: effectiveTool || null,
    callId,
    commandPreview,
    details,
    planSummary: null,
    subject: null,
    requester,
    approveLabel: null,
    capabilities: { allowOnce: true, allowAlways: false, reject: true, requestChanges: false },
    receivedAt: ctx.now,
    connectionEpoch: ctx.connectionEpoch,
  };
  return { item, recipe: { kind: 'tool-approval', eventId } };
}

/**
 * @param {Record<string, any>} frame
 * @param {Record<string, any>} question
 * @param {Record<string, any>} intent
 * @param {{ origin: string, connectionEpoch: number, now: number }} ctx
 * @returns {NormalizedApproval | null}
 */
function normalizePermissionApproval(frame, question, intent, ctx) {
  const questionId = nonEmptyString(question.id);
  const approveOption = typeof intent.approve === 'string' ? intent.approve : '';
  const rejectOption = typeof intent.reject === 'string' ? intent.reject : '';
  if (!questionId || !approveOption || !rejectOption) return null;

  const alwaysOption = typeof intent.always === 'string' && intent.always.length > 0 ? intent.always : null;
  const display = isRecord(intent.display) ? intent.display : null;
  const eventId = String(frame.eventId);
  /** @type {PendingApprovalItem} */
  const item = {
    eventId,
    kind: 'permission-approval',
    sessionId: String(frame.agentId),
    sessionTitle: null,
    title: makeLocalizedText(typeof question.question === 'string' ? question.question : '', display?.question),
    description: optionalLocalizedText(typeof question.detail === 'string' ? question.detail : '', display?.detail),
    toolName: null,
    callId: null,
    commandPreview: null,
    planSummary: null,
    subject: extractSubject(intent.subject, ctx.origin),
    requester: null,
    approveLabel: isRecord(display?.approve) ? makeLocalizedText(approveOption, display.approve) : null,
    capabilities: { allowOnce: true, allowAlways: Boolean(alwaysOption), reject: true, requestChanges: false },
    receivedAt: ctx.now,
    connectionEpoch: ctx.connectionEpoch,
  };
  return {
    item,
    recipe: { kind: 'permission-approval', eventId, questionId, approveOption, rejectOption, alwaysOption },
  };
}

/**
 * @param {Record<string, any>} frame
 * @param {Record<string, any>} question
 * @param {Record<string, any>} intent
 * @param {{ connectionEpoch: number, now: number }} ctx
 * @returns {NormalizedApproval | null}
 */
function normalizePlanReview(frame, question, intent, ctx) {
  const questionId = nonEmptyString(question.id);
  const approveOption = typeof intent.approve === 'string' ? intent.approve : '';
  if (!questionId || !approveOption) return null;
  if (Array.isArray(question.options)) {
    if (question.options.length > 2) return null;
    if (!question.options.some((opt) => isRecord(opt) && opt.label === approveOption)) return null;
  }

  const preview = extractPlanPreview(typeof question.detail === 'string' ? question.detail : '');
  const titleText = preview.title || nonEmptyString(question.question);
  const eventId = String(frame.eventId);
  /** @type {PendingApprovalItem} */
  const item = {
    eventId,
    kind: 'plan-review',
    sessionId: String(frame.agentId),
    sessionTitle: null,
    title: makeLocalizedText(titleText, titleText ? undefined : { zh: '执行计划待审阅', en: 'Plan review' }),
    description: null,
    toolName: null,
    callId: intent.callId !== undefined && intent.callId !== null ? String(intent.callId) : null,
    commandPreview: null,
    planSummary: preview.summary,
    subject: null,
    requester: null,
    approveLabel: null,
    capabilities: { allowOnce: true, allowAlways: false, reject: false, requestChanges: true },
    receivedAt: ctx.now,
    connectionEpoch: ctx.connectionEpoch,
  };
  return { item, recipe: { kind: 'plan-review', eventId, questionId, approveOption } };
}

/**
 * @param {Record<string, any>} frame
 * @param {{ origin: string, connectionEpoch: number, now: number }} ctx
 * @returns {NormalizedApproval | null}
 */
function normalizeUserQuestion(frame, ctx) {
  const req = isRecord(frame.request) ? frame.request : null;
  if (!req || !Array.isArray(req.questions) || req.questions.length !== 1) return null;
  const question = req.questions[0];
  if (!isRecord(question) || question.multiSelect === true) return null;
  const intent = isRecord(question.intent) ? question.intent : null;
  if (!intent) return null;
  if (intent.kind === 'approval') return normalizePermissionApproval(frame, question, intent, ctx);
  if (intent.kind === 'plan-review') return normalizePlanReview(frame, question, intent, ctx);
  return null;
}

/**
 * @param {unknown} frame
 * @param {{ origin?: string, connectionEpoch?: number, now?: number }} [ctx]
 * @returns {NormalizedApproval | null}
 */
function normalizeWaterfallFrame(frame, ctx = {}) {
  if (!isRecord(frame) || frame.type !== 'waterfall') return null;
  if (!nonEmptyString(frame.eventId) || !nonEmptyString(frame.agentId)) return null;
  const fullCtx = {
    origin: typeof ctx.origin === 'string' ? ctx.origin : '',
    connectionEpoch: typeof ctx.connectionEpoch === 'number' ? ctx.connectionEpoch : 0,
    now: typeof ctx.now === 'number' ? ctx.now : Date.now(),
  };
  if (frame.event === 'approval/request') return normalizeToolApproval(frame, fullCtx);
  if (frame.event === 'user-questions/request') return normalizeUserQuestion(frame, fullCtx);
  return null;
}

/** @param {WireSettlementRecipe} recipe @param {ApprovalAction} action @returns {Record<string, unknown>} */
function buildSettlementOutcome(recipe, action) {
  if (recipe.kind === 'tool-approval') {
    if (action === 'allow-once') return { kind: 'result', value: 'allowed-once' };
    if (action === 'reject') return { kind: 'result', value: 'rejected' };
    throw new Error(`Unsupported action ${action} for tool-approval`);
  }
  if (recipe.kind === 'permission-approval') {
    if (action === 'allow-once') {
      return { kind: 'result', value: { answers: [{ id: recipe.questionId, selected: [recipe.approveOption] }] } };
    }
    if (action === 'allow-always' && recipe.alwaysOption) {
      return { kind: 'result', value: { answers: [{ id: recipe.questionId, selected: [recipe.alwaysOption] }] } };
    }
    if (action === 'reject') {
      return { kind: 'result', value: { answers: [{ id: recipe.questionId, selected: [recipe.rejectOption] }] } };
    }
    throw new Error(`Unsupported action ${action} for permission-approval`);
  }
  if (recipe.kind === 'plan-review') {
    if (action === 'allow-once') {
      return { kind: 'result', value: { answers: [{ id: recipe.questionId, selected: [recipe.approveOption] }] } };
    }
    if (action === 'request-changes') {
      return {
        kind: 'rejected',
        error: { name: 'UserQuestionError', code: 'ASK_CANCELLED', message: 'the user cancelled ask_user_question' },
      };
    }
    throw new Error(`Unsupported action ${action} for plan-review`);
  }
  throw new Error('Unknown settlement recipe kind');
}

/** @param {unknown} values @returns {string | null} */
function extractTitleFromProjectionValues(values) {
  if (!isRecord(values)) return null;
  const meta = isRecord(values.sessionListMetadata) ? values.sessionListMetadata : null;
  const pres = meta && isRecord(meta.presentation) ? meta.presentation : null;
  for (const candidate of [pres?.title, values.title, meta?.title]) {
    const text = nonEmptyString(candidate);
    if (text) return text;
  }
  return null;
}

/** @param {unknown} page @param {string} callId @param {string} toolName @returns {string | null} */
function findCommandInSessionEvents(page, callId, toolName) {
  if (!isRecord(page) || !Array.isArray(page.records)) return null;
  for (let i = page.records.length - 1; i >= 0; i -= 1) {
    const record = page.records[i];
    const event = isRecord(record) && isRecord(record.event) ? record.event : null;
    if (!event || event.type !== 'tool/call' || !isRecord(event.data)) continue;
    if (String(event.data.callId) !== callId) continue;
    return extractCommandPreview(nonEmptyString(event.data.name) || toolName, event.data.arguments);
  }
  return null;
}

/**
 * @param {object} [options]
 * @param {(info: { clientId: string, connectionEpoch: number }) => void} [options.onReady]
 * @param {(activeEpoch: number) => void} [options.onReconcileEpoch]
 * @param {(item: PendingApprovalItem) => void} [options.onApprovalUpsert]
 * @param {(eventId: string) => void} [options.onApprovalCancel]
 * @param {(eventId: string, commandPreview: string) => void} [options.onCommandPreview]
 * @param {(titles: Record<string, string>, meta: { replace: boolean }) => void} [options.onSessionTitles]
 * @param {(message: string) => void} [options.log]
 * @param {any} [options.WebSocketImpl]
 * @param {ReturnType<typeof createSharedLoopbackMux>} [options.sharedMux]
 * @param {typeof rpc} [options.rpcImpl]
 * @param {typeof fetch} [options.fetchImpl]
 * @param {number} [options.reconcileDelayMs]
 * @param {() => number} [options.nowImpl]
 * @param {number} [options.settleTimeoutMs]
 * @param {import('./decision-coordinator').DecisionCoordinator} [options.decisionCoordinator]
 * @param {import('./delivery-ledger').DeliveryLedger} [options.deliveryLedger]
 * @param {() => boolean} [options.isDesktopFocused]
 * @param {number} [options.escalationDelayMs]
 * @param {(ctx: { decision: import('./decision-coordinator').DecisionRecord, claim: import('./delivery-ledger').ClaimSendAllowed, channel: string, targetUserId: string, revision: number }) => Promise<import('./delivery-ledger').CompleteSendOutcome> | import('./delivery-ledger').CompleteSendOutcome} [options.onImEscalate]
 * @param {string} [options.escalationChannel]
 * @param {string} [options.targetUserId]
 */
function createApprovalWireClient(options = {}) {
  const rpcImpl = options.rpcImpl || rpc;
  const baseFetch = options.fetchImpl || fetch;
  const reconcileDelayMs = options.reconcileDelayMs ?? DEFAULT_RECONCILE_DELAY_MS;
  const nowImpl = options.nowImpl || Date.now;
  const log = typeof options.log === 'function' ? options.log : () => {};
  const ownsMux = Boolean(!options.sharedMux && options.WebSocketImpl);
  const sharedMux = options.sharedMux
    || (options.WebSocketImpl
      ? createSharedLoopbackMux({ WebSocketImpl: options.WebSocketImpl, log })
      : getSharedLoopbackMux());
  const coordinator = options.decisionCoordinator || null;
  const defaultTargetUserId = options.targetUserId || 'desktop-owner';
  const defaultEscalationChannel = options.escalationChannel || 'feishu';
  const escalation = coordinator && options.deliveryLedger && typeof options.onImEscalate === 'function'
    ? createDesktopEscalationScheduler({
      coordinator,
      ledger: options.deliveryLedger,
      isDesktopFocused: options.isDesktopFocused,
      escalationDelayMs: options.escalationDelayMs,
      onEscalate: options.onImEscalate,
      defaultChannel: defaultEscalationChannel,
      defaultTargetUserId,
    })
    : null;

  /** @type {Map<string, WireSettlementRecipe & { connectionEpoch: number }>} */
  const recipes = new Map();
  /** @type {Map<string, AbortController>} */
  const enrichments = new Map();
  /** @type {Map<string, Promise<any>>} */
  const escalationPromises = new Map();
  /** @type {Set<string>} */
  const knownSessionTitles = new Set();
  /** @type {Set<string>} */
  const inflightTitleFetches = new Set();

  let generation = 0;
  let connectionEpoch = 0;
  let disposed = false;
  let activeOrigin = '';
  let activeCookie = '';
  let clientId = '';
  /** @type {(() => void) | null} */
  let unsubscribeEvents = null;
  /** @type {ReturnType<typeof setTimeout> | null} */
  let reconcileTimer = null;

  /** @param {string} eventId */
  function abortEnrichment(eventId) {
    const controller = enrichments.get(eventId);
    if (!controller) return;
    enrichments.delete(eventId);
    controller.abort();
  }

  function clearTimers() {
    if (reconcileTimer !== null) { clearTimeout(reconcileTimer); reconcileTimer = null; }
  }

  function unsubscribeSharedEvents() {
    if (unsubscribeEvents) {
      unsubscribeEvents();
      unsubscribeEvents = null;
    }
    clientId = '';
  }

  /** @param {string} origin @param {string} method @param {Record<string, unknown>} args @param {AbortSignal} [signal] */
  function callRpc(origin, method, args, signal) {
    /** @type {{ cookie?: string, signal?: AbortSignal }} */
    const rpcOptions = {};
    if (activeCookie) rpcOptions.cookie = activeCookie;
    if (signal) rpcOptions.signal = signal;
    return rpcImpl(origin, method, args, baseFetch, rpcOptions);
  }

  /** @param {PendingApprovalItem} item @param {number} gen */
  async function enrichToolCommand(item, gen) {
    if (!item.callId || !activeOrigin) return;
    abortEnrichment(item.eventId);
    const controller = new AbortController();
    enrichments.set(item.eventId, controller);
    try {
      const page = await callRpc(
        activeOrigin,
        'session/events',
        { request: { address: { kind: 'session', sessionId: item.sessionId }, maxMessages: 20 } },
        controller.signal,
      );
      if (gen !== generation || controller.signal.aborted || !recipes.has(item.eventId)) return;
      const preview = findCommandInSessionEvents(page, item.callId, item.toolName || '');
      if (preview) options.onCommandPreview?.(item.eventId, preview);
    } catch {
      return;
    } finally {
      if (enrichments.get(item.eventId) === controller) enrichments.delete(item.eventId);
    }
  }

  /** @param {string} sessionId @param {number} gen */
  async function fetchSessionTitle(sessionId, gen = generation) {
    if (!sessionId || !activeOrigin || knownSessionTitles.has(sessionId) || inflightTitleFetches.has(sessionId)) return;
    inflightTitleFetches.add(sessionId);
    try {
      const proj = await callRpc(activeOrigin, 'session/projections', { request: { sessionId } });
      if (gen !== generation || !isRecord(proj)) return;
      const title = extractTitleFromProjectionValues(proj.values);
      if (title) {
        knownSessionTitles.add(sessionId);
        options.onSessionTitles?.({ [sessionId]: title }, { replace: false });
      }
    } catch {
      return;
    } finally {
      inflightTitleFetches.delete(sessionId);
    }
  }

  /**
   * Register any of the four true-blocking decision kinds and schedule desktop-first
   * 15_000ms delayed IM escalation when a coordinator + delivery ledger are wired.
   * @param {import('./decision-coordinator').RegisterDecisionInput & { channel?: string, targetUserId?: string }} input
   */
  function registerBlockingDecision(input) {
    if (!coordinator) return null;
    const reg = coordinator.register(input);
    if (!escalation) return { ...reg, escalation: null };
    const scheduled = escalation.schedule({
      decisionId: reg.decision.decisionId,
      revision: reg.decision.revision,
      channel: input.channel || defaultEscalationChannel,
      targetUserId: input.targetUserId || defaultTargetUserId,
    });
    escalationPromises.set(reg.decision.decisionId, scheduled.promise);
    return { ...reg, escalation: scheduled };
  }

  /** @param {Record<string, any>} value @param {number} gen */
  function handleEventsItem(value, gen) {
    if (value.type === 'ready' && typeof value.clientId === 'string') {
      clientId = value.clientId;
      connectionEpoch += 1;
      const activeEpoch = connectionEpoch;
      options.onReady?.({ clientId, connectionEpoch: activeEpoch });
      if (reconcileTimer !== null) clearTimeout(reconcileTimer);
      reconcileTimer = setTimeout(() => {
        reconcileTimer = null;
        if (gen !== generation || disposed) return;
        for (const [id, recipe] of recipes.entries()) {
          if (recipe.connectionEpoch < activeEpoch) {
            recipes.delete(id);
            abortEnrichment(id);
          }
        }
        options.onReconcileEpoch?.(activeEpoch);
      }, reconcileDelayMs);
      reconcileTimer.unref?.();
      return;
    }
    if (value.type === 'waterfall') {
      const normalized = normalizeWaterfallFrame(value, { origin: activeOrigin, connectionEpoch, now: nowImpl() });
      // Non-approval user-questions stay silent — never reply `{ kind: 'next' }`.
      if (!normalized) return;
      const { item, recipe } = normalized;
      recipes.set(item.eventId, { ...recipe, connectionEpoch });
      options.onApprovalUpsert?.(item);
      registerBlockingDecision({
        decisionId: item.eventId,
        kind: item.kind,
        objectId: item.eventId,
        sessionId: item.sessionId,
        summary: item.title.fallback,
        payload: item,
        createdAt: item.receivedAt,
      });
      if (item.kind === 'tool-approval' && !item.commandPreview && item.callId) void enrichToolCommand(item, gen);
      if (!knownSessionTitles.has(item.sessionId)) void fetchSessionTitle(item.sessionId, gen);
      return;
    }
    if (value.type === 'cancel' && typeof value.eventId === 'string') {
      recipes.delete(value.eventId);
      abortEnrichment(value.eventId);
      escalation?.cancel(value.eventId);
      escalationPromises.delete(value.eventId);
      coordinator?.cancel(value.eventId);
      options.onApprovalCancel?.(value.eventId);
    }
  }

  /**
   * Immediately dismiss local approval popup and cancel pending 15s IM escalation
   * when a remote peer settles an approval via `$events/result`.
   * @param {string} eventId
   * @param {{ action?: string, actionId?: string, actorUserId?: string, machineId?: string, source?: string }} [settlement]
   */
  function notifyRemoteSettlement(eventId, settlement = {}) {
    const cleanId = nonEmptyString(eventId);
    if (!cleanId || disposed) return;
    recipes.delete(cleanId);
    abortEnrichment(cleanId);
    escalation?.cancel(cleanId);
    escalationPromises.delete(cleanId);
    if (coordinator) {
      const current = coordinator.get(cleanId);
      if (current && current.status === 'open') {
        const action = nonEmptyString(settlement?.action);
        if (action) {
          const actorUserId = nonEmptyString(settlement?.actorUserId) || defaultTargetUserId;
          const source = nonEmptyString(settlement?.source) || nonEmptyString(settlement?.machineId) || 'cloud-share';
          const actionId = nonEmptyString(settlement?.actionId) || `remote:${cleanId}:${current.revision}:${action}`;
          coordinator.act(cleanId, current.revision, action, actionId, {
            userId: actorUserId,
            channel: 'cloud-share',
            source,
          });
        } else {
          coordinator.cancel(cleanId);
        }
      }
    }
    options.onApprovalCancel?.(cleanId);
  }
  remoteSettlementHandlers.add(notifyRemoteSettlement);

  function resetConnectionState() {
    clearTimers();
    for (const controller of enrichments.values()) controller.abort();
    enrichments.clear();
    unsubscribeSharedEvents();
    recipes.clear();
    knownSessionTitles.clear();
    inflightTitleFetches.clear();
  }

  /** @param {string} origin @param {string} [cookie] */
  function connect(origin, cookie = '') {
    if (disposed) return;
    const nextOrigin = nonEmptyString(origin);
    const nextCookie = typeof cookie === 'string' ? cookie : '';
    if (!nextOrigin) { disconnect(); return; }
    if (nextOrigin === activeOrigin && constantTimeEqual(nextCookie, activeCookie) && unsubscribeEvents) return;
    generation += 1;
    const gen = generation;
    resetConnectionState();
    activeOrigin = nextOrigin;
    activeCookie = nextCookie;
    unsubscribeEvents = sharedMux.subscribeSharedStream('$events', {
      payload: { args: {} },
      onItem: (value) => {
        if (gen !== generation || disposed) return;
        handleEventsItem(value, gen);
      },
      onDisconnect: () => {
        if (gen !== generation || disposed) return;
        clientId = '';
        if (reconcileTimer !== null) { clearTimeout(reconcileTimer); reconcileTimer = null; }
      },
    });
    sharedMux.connect(nextOrigin, nextCookie);
  }

  function disconnect() {
    generation += 1;
    resetConnectionState();
    activeOrigin = '';
    activeCookie = '';
    if (ownsMux) sharedMux.disconnect();
  }

  function dispose() {
    disposed = true;
    remoteSettlementHandlers.delete(notifyRemoteSettlement);
    escalation?.dispose();
    escalationPromises.clear();
    disconnect();
    if (ownsMux) sharedMux.dispose();
  }

  const SETTLE_TIMEOUT_MS = typeof options.settleTimeoutMs === 'number' ? options.settleTimeoutMs : 15_000;

  /**
   * @param {string} eventId
   * @param {ApprovalAction} action
   * @param {{ expectedRevision?: number, actionId?: string, actor?: import('./decision-coordinator').DecisionActor | string }} [settleOpts]
   */
  async function settle(eventId, action, settleOpts = {}) {
    const recipe = recipes.get(eventId);
    if (!recipe) throw new Error('Approval request is no longer pending');
    if (!activeOrigin || !clientId) throw new Error('Approval stream is not connected');
    const outcome = buildSettlementOutcome(recipe, action);
    const guard = coordinator
      ? prepareCoordinatorSettle(coordinator, eventId, action, settleOpts, defaultTargetUserId)
      : { proceed: true, commit: null };
    if (!guard.proceed) {
      if (guard.cleanupRecipe) {
        recipes.delete(eventId);
        abortEnrichment(eventId);
      }
      return guard.result;
    }
    const controller = new AbortController();
    let timer = null;
    try {
      // Gateway parseRemoteEventResultPayload accepts strictly these three keys.
      await Promise.race([
        callRpc(activeOrigin, '$events/result', { clientId, eventId, outcome }, controller.signal),
        new Promise((_, reject) => {
          timer = setTimeout(() => {
            const timeoutError = Object.assign(
              new Error(`Approval settle timed out after ${SETTLE_TIMEOUT_MS}ms`),
              { code: 'ETIMEDOUT' },
            );
            controller.abort(timeoutError);
            reject(timeoutError);
          }, SETTLE_TIMEOUT_MS);
        }),
      ]);
    } finally {
      if (timer !== null) clearTimeout(timer);
    }
    recipes.delete(eventId);
    abortEnrichment(eventId);
    if (coordinator && guard.commit) {
      const actResult = coordinator.act(
        eventId,
        guard.commit.expectedRevision,
        action,
        guard.commit.actionId,
        guard.commit.actor,
      );
      return actResult.ok ? { ok: true, decision: actResult } : actResult;
    }
    return { ok: true };
  }

  return {
    connect,
    disconnect,
    dispose,
    settle,
    notifyRemoteSettlement,
    registerBlockingDecision,
    observeDesktopSeen: (/** @type {string} */ decisionId, /** @type {number} */ exactRevision, /** @type {string} */ userId = defaultTargetUserId) => (
      coordinator ? coordinator.observe({ userId, decisionId, exactRevision, state: 'seen' }) : null
    ),
    getEscalationPromise: (/** @type {string} */ decisionId) => escalationPromises.get(decisionId) || null,
    fetchSessionTitle: (/** @type {string} */ sessionId) => fetchSessionTitle(sessionId, generation),
    getSharedMux: () => sharedMux,
    getClientId: () => clientId,
    hasRecipe: (/** @type {string} */ eventId) => recipes.has(eventId),
  };
}

module.exports = {
  sanitizeIconUrl,
  normalizeWaterfallFrame,
  buildSettlementOutcome,
  createApprovalWireClient,
  createSharedLoopbackMux,
  getSharedLoopbackMux,
  notifyRemoteApprovalSettled,
};
