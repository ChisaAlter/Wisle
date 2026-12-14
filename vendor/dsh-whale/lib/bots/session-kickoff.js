import crypto from 'node:crypto';
import { BOT_CREATED_KICKOFF, botTemplateKickoff } from '../../src/shared/index.js';
import { resolveBotLaunchRoute } from './launch-route.js';

const MODEL_ERRORS = new Set([
  'MISSING_CREDENTIAL', 'INVALID_CREDENTIAL', 'NO_CREDENTIAL_STORE', 'AUTH',
  'ACCOUNT_SIGN_IN_REQUIRED', 'ACCOUNT_TOKEN_INVALID', 'NO_ADAPTER', 'MODEL_UNSUPPORTED',
  'UNKNOWN_MODEL', 'UNSUPPORTED_REASONING_EFFORT', 'session/model-unavailable',
  'session/provider-credentials-unavailable', 'default-model-unavailable',
]);
const STEPS = Object.freeze(['create', 'start', 'first-message', 'done']);

/** @param {any} failure */
function failureKind(failure) {
  if (MODEL_ERRORS.has(failure?.code)) return 'model';
  if (failure?.code === 'session/agent-busy') return 'busy';
  if (failure?.code === 'session-controller-unavailable') return 'service';
  return 'request';
}

/** @param {string} id */
const pendingKey = id => `pendingKickoff:${id}`;

/** The first turn belongs to the provisioned home chat, never to a freshly opened one.
 * @param {{ botsStore: any, eventBus: any, controllerOf: () => any, requireBot: (id: string) => any }} deps
 */
export function createKickoffService({ botsStore, eventBus, controllerOf, requireBot }) {
  /** @type {Map<string, any>} */
  const attempts = new Map();

  /** @param {any} bot */
  function current(bot) {
    const entry = attempts.get(bot.id) ?? (bot.firstRun && botsStore.getSetting(pendingKey(bot.id)));
    return entry && (!entry.sessionId || entry.sessionId === bot.chatSessionId) ? entry : null;
  }

  /** @param {any} bot */
  function view(bot) {
    const entry = current(bot);
    if (!entry) return undefined;
    const { status, step, startedAt, updatedAt, failure, attemptId } = entry;
    return {
      status, step, steps: STEPS, startedAt, updatedAt, attemptId,
      ...(failure ? { failure, error: failure } : {}),
    };
  }

  /** @param {string} botId */
  function clear(botId) {
    attempts.delete(botId);
    botsStore.deleteSetting(pendingKey(botId));
  }

  /** @param {string} botId @param {any} entry @param {string | null} failure */
  function finish(botId, entry, failure) {
    if (attempts.get(botId) !== entry || entry.status !== 'running') return;
    entry.status = failure ? 'failed' : 'ready';
    entry.step = failure ? entry.step : 'done';
    entry.failure = failure;
    entry.updatedAt = Date.now();
    if (failure) botsStore.setSetting(pendingKey(botId), entry);
    else botsStore.deleteSetting(pendingKey(botId));
    eventBus.emit({ botIds: [botId], kinds: ['bot', 'status'] });
  }

  /** @param {any} bot @param {string} prompt @param {any} [previous] @param {any} [model] */
  async function submit(bot, prompt, previous, model) {
    const sessionId = bot.chatSessionId;
    const attemptId = `bot-kickoff-${crypto.randomUUID()}`;
    const entry = {
      step: 'start', status: 'running', prompt, sessionId, attemptId,
      messageSeq: previous?.messageSeq, startedAt: previous?.startedAt ?? Date.now(), updatedAt: Date.now(),
    };
    attempts.set(bot.id, entry);
    const controller = controllerOf();
    if (!sessionId || typeof controller?.prompt !== 'function') {
      finish(bot.id, entry, 'service');
      return { ok: false, sessionId, queued: false, error: 'session-controller-unavailable' };
    }
    try {
      if (model) {
        const route = resolveBotLaunchRoute(model);
        if (!route || !controller.selectModel) throw Object.assign(new Error('Model unavailable'), { code: 'session/model-unavailable' });
        await controller.selectModel({ sessionId, ...route, saveAsDefault: false }, new AbortController().signal);
      }
      if (attempts.get(bot.id) !== entry || requireBot(bot.id).chatSessionId !== sessionId) {
        return { ok: false, error: 'kickoff_changed' };
      }
      entry.step = 'first-message';
      eventBus.emit({ botIds: [bot.id], kinds: ['bot', 'status'] });
      // Model setup failures are not eligible for DSH's empty continuation. Replace only
      // the failed opening message; DSH refuses the edit if another user turn intervened.
      const answer = await controller.prompt({
        requestId: attemptId, sessionId, mode: 'queue', content: [{ type: 'text', text: prompt }],
        ...(Number.isSafeInteger(entry.messageSeq) ? { editMessageSeq: entry.messageSeq } : {}),
      }, new AbortController().signal);
      if (answer?.ok === false) {
        const failure = failureKind(answer.error ?? answer);
        finish(bot.id, entry, failure);
        return { ok: false, sessionId, queued: false, error: failure };
      }
      return { ok: true, sessionId, queued: true };
    } catch (error) {
      const failure = failureKind(error);
      finish(bot.id, entry, failure);
      return { ok: false, sessionId, queued: false, error: failure };
    }
  }

  /** @param {any} bot @param {{template?: any, note?: string | null, locale?: string}} [options] */
  function sendKickoff(bot, { template, note, locale } = {}) {
    const prompt = template ? botTemplateKickoff(template, locale)
      : (note ? `${BOT_CREATED_KICKOFF} ${note}` : BOT_CREATED_KICKOFF);
    return submit(bot, prompt);
  }

  /** @param {string} botId @param {{sessionId?: string, attemptId?: string, model?: any}} [options] */
  async function retryKickoff(botId, { sessionId, attemptId, model } = {}) {
    const bot = requireBot(botId);
    const entry = current(bot);
    if (!entry || !bot.firstRun || (sessionId && sessionId !== bot.chatSessionId)) return { ok: false, error: 'kickoff_changed' };
    if (entry.status !== 'failed' || (attemptId && entry.attemptId !== attemptId)) {
      return { ok: true, sessionId: bot.chatSessionId, queued: false, deduplicated: true };
    }
    return submit(bot, entry.prompt, entry, model);
  }

  /** @param {string} botId @param {string} sid @param {any} event */
  function observe(botId, sid, event) {
    const entry = attempts.get(botId);
    if (!entry || entry.status !== 'running' || entry.sessionId !== sid) return;
    const data = event.data;
    if (event.type === 'turn/start') entry.turn = data.turn;
    if (event.type === 'user/message' && data.source?.rpcId === entry.attemptId) {
      entry.messageSeq = event.seq;
      entry.admitted = true;
      entry.admittedTurn = entry.turn;
    }
    if (event.type !== 'turn/end' || !entry.admitted || (data.turn != null && entry.admittedTurn !== data.turn)) return;
    const reason = data.reason;
    if (reason?.kind === 'completed') finish(botId, entry, null);
    else if (reason?.kind === 'error') finish(botId, entry, failureKind(reason.error ?? reason));
    else finish(botId, entry, 'interrupted');
  }

  return { sendKickoff, retryKickoff, observe, view, clear };
}
