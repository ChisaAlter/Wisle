import assert from 'node:assert/strict';
import test from 'node:test';
import { createKickoffService } from '../lib/bots/session-kickoff.js';
import { buildRpcDispatchTable } from '../lib/bots/rpc-router.js';

function setup() {
  const settings = new Map();
  const bot = { id: 'owner', firstRun: true, chatSessionId: 'original' };
  const prompts = [];
  const models = [];
  const emitted = [];
  const controller = {
    prompt(req) { prompts.push(req); },
    selectModel(req) { models.push(req); },
  };
  const create = () => createKickoffService({
    controllerOf: () => controller,
    requireBot: () => bot,
    botsStore: {
      getBot: id => (id === bot.id ? bot : null),
      getSetting: key => settings.get(key),
      setSetting: (key, value) => settings.set(key, structuredClone(value)),
      deleteSetting: key => settings.delete(key),
    },
    eventBus: { emit(ev) { emitted.push(ev); } },
  });
  return { settings, bot, controller, create, prompts, models, emitted };
}

test('model setup retries only the failed opening message in the original home chat after restart', async () => {
  const { settings, bot, create, prompts, models } = setup();
  const original = create();
  await original.sendKickoff(bot, { note: '检查项目里的测试。' });
  const emit = (type, data, seq = 0) => original.observe(bot.id, bot.chatSessionId, { type, data, seq });
  emit('turn/start', { turn: 1 });
  emit('turn/end', { reason: { kind: 'completed' } });
  assert.equal(original.view(bot).status, 'running');
  emit('user/message', { source: { rpcId: prompts[0].requestId } }, 6);
  emit('turn/end', { turn: 1, reason: { kind: 'error', error: { code: 'MISSING_CREDENTIAL' } } });
  const restored = create();
  const state = restored.view(bot);
  assert.equal(state.failure, 'model');
  assert.equal(state.error, 'model');
  assert.equal(state.errorCode, 'MISSING_CREDENTIAL');
  assert.equal(state.sessionId, 'original');
  assert.match(state.prompt, /检查项目里的测试/);
  const retry = () => restored.retryKickoff(bot.id, {
    attemptId: state.attemptId, sessionId: bot.chatSessionId,
    model: { provider: 'isle', model: 'qa' },
  });
  const [first, stale] = await Promise.all([retry(), retry()]);
  assert.equal(first.queued, true);
  assert.equal(stale.deduplicated, true);
  assert.equal(models.length, 1);
  assert.equal(models[0].saveAsDefault, false);
  assert.equal(models[0].sessionId, 'original');
  assert.equal(prompts.length, 2);
  assert.equal(prompts[1].editMessageSeq, 6);
  assert.equal(prompts[1].sessionId, 'original');
  assert.deepEqual(prompts[1].content, prompts[0].content);
  assert.match(prompts[1].content[0].text, /检查项目里的测试/);
  restored.observe(bot.id, 'original', { type: 'turn/start', data: { turn: 2 } });
  restored.observe(bot.id, 'original', { type: 'user/message', data: { source: { rpcId: prompts[1].requestId } }, seq: 7 });
  restored.observe(bot.id, 'original', { type: 'turn/end', data: { turn: 2, reason: { kind: 'completed' } } });
  assert.equal(restored.view(bot).status, 'ready');
  assert.equal(settings.size, 0);
  assert.equal(create().view(bot), undefined);
});

test('a rejected prompt is retryable and cannot be sent into a replacement chat', async () => {
  const { bot, create, controller } = setup();
  controller.prompt = () => ({ ok: false, error: { code: 'NO_ADAPTER', message: 'Adapter missing for provider' } });
  const service = create();
  const res = await service.sendKickoff(bot);
  assert.equal(res.queued, false);
  assert.equal(res.ok, false);
  assert.equal(res.error, 'model');
  assert.equal(res.errorCode, 'NO_ADAPTER');
  assert.equal(res.errorMessage, 'Adapter missing for provider');
  assert.equal(res.kickoff.failure, 'model');
  assert.equal(service.view(bot).failure, 'model');
  bot.chatSessionId = 'different';
  assert.equal((await service.retryKickoff(bot.id)).error, 'kickoff_changed');
});

test('RATE_LIMIT 429 weekly_credit_limit classifies as quota with retryAfterMs and JSON summary extraction', async () => {
  const { bot, create, prompts, models } = setup();
  const service = create();
  await service.sendKickoff(bot, { note: '扫描过时与存在漏洞的依赖包' });
  const raw429 = '429: {"code":"weekly_credit_limit","message":"openKodo: You\'ve used 100% of your 7-day allowance. It refills at Dec 23, 01:10 UTC (in about 6 days). (HTTP 429, weekly_credit_limit)","type":"rate_limit_error"}';
  service.observe(bot.id, bot.chatSessionId, { type: 'turn/start', data: { turn: 1 } });
  service.observe(bot.id, bot.chatSessionId, { type: 'user/message', seq: 9, data: { source: { rpcId: prompts[0].requestId } } });
  service.observe(bot.id, bot.chatSessionId, {
    type: 'turn/end',
    data: {
      turn: 1,
      reason: {
        kind: 'error',
        error: { code: 'RATE_LIMIT', message: raw429, providerRetryAfterMs: 510333000 },
      },
    },
  });

  const restored = create().view(bot);
  assert.equal(restored.status, 'failed');
  assert.equal(restored.failure, 'quota');
  assert.equal(restored.error, 'quota');
  assert.equal(restored.errorCode, 'RATE_LIMIT');
  assert.equal(restored.retryAfterMs, 510333000);
  assert.match(restored.errorMessage, /^openKodo: You've used 100% of your 7-day allowance/);
  assert.ok(restored.errorMessage.length <= 240);
  assert.match(restored.errorDetail, /weekly_credit_limit/);

  // Retry from quota failure can switch model and edit original messageSeq
  const retryRes = await create().retryKickoff(bot.id, {
    attemptId: restored.attemptId,
    sessionId: bot.chatSessionId,
    model: { provider: 'qwen', model: 'qwen4' },
  });
  assert.equal(retryRes.ok, true);
  assert.equal(retryRes.queued, true);
  assert.equal(models.length, 1);
  assert.deepEqual(models[0], { sessionId: 'original', provider: 'qwen', model: 'qwen4', saveAsDefault: false });
  assert.equal(prompts[1].editMessageSeq, 9);
});

test('extended model errors map to model and secrets are redacted from errorMessage and errorDetail', async () => {
  const codes = [
    'CLIENT_UPGRADE_REQUIRED',
    'INVALID_CONFIG',
    'INVALID_MODEL_INFO',
    'INVALID_MODEL_REASONING',
    'UNSUPPORTED_OPTION',
    'UNSUPPORTED_CONTENT',
  ];
  for (const code of codes) {
    const { bot, create, controller } = setup();
    controller.prompt = () => {
      throw Object.assign(
        new Error(`Upstream rejected with Authorization: Bearer secret_token_12345678 and sk-proj-abcdef1234567890 api_key=my_live_key_999`),
        { code },
      );
    };
    const service = create();
    const res = await service.sendKickoff(bot);
    assert.equal(res.ok, false);
    assert.equal(res.error, 'model', `code ${code} should classify as model`);
    assert.equal(res.errorCode, code);
    assert.doesNotMatch(res.errorMessage, /secret_token_12345678|sk-proj-abcdef1234567890|my_live_key_999/);
    assert.doesNotMatch(res.errorDetail, /secret_token_12345678|sk-proj-abcdef1234567890|my_live_key_999/);
    assert.match(res.errorMessage, /\[REDACTED\]/);
  }
});

test('pre-admit turn/end error or blocked settles to failed without eating historical or foreign turns', async () => {
  const { bot, create, prompts } = setup();
  const service = create();

  // Historical turn before dispatch must not fail a later kickoff
  service.observe(bot.id, bot.chatSessionId, { type: 'turn/start', data: { turn: 1 } });
  await service.sendKickoff(bot);
  service.observe(bot.id, bot.chatSessionId, {
    type: 'turn/end',
    data: { turn: 1, reason: { kind: 'error', error: { code: 'TRANSPORT', message: 'old turn' } } },
  });
  assert.equal(service.view(bot).status, 'running');

  // Foreign user turn after dispatch must not fail our kickoff
  service.observe(bot.id, bot.chatSessionId, { type: 'turn/start', data: { turn: 2 } });
  service.observe(bot.id, bot.chatSessionId, { type: 'user/message', seq: 11, data: { source: { kind: 'user', rpcId: 'other-rpc' } } });
  service.observe(bot.id, bot.chatSessionId, {
    type: 'turn/end',
    data: { turn: 2, reason: { kind: 'error', error: { code: 'TRANSPORT', message: 'foreign turn' } } },
  });
  assert.equal(service.view(bot).status, 'running');

  // Our turn fails in preStep/prepareCall before user/message is logged -> must settle to failed
  service.observe(bot.id, bot.chatSessionId, { type: 'turn/start', data: { turn: 3 } });
  service.observe(bot.id, bot.chatSessionId, {
    type: 'turn/end',
    data: { turn: 3, reason: { kind: 'error', error: { code: 'INVALID_CREDENTIAL', message: 'API key invalid' } } },
  });
  const failed = service.view(bot);
  assert.equal(failed.status, 'failed');
  assert.equal(failed.failure, 'model');
  assert.equal(failed.errorCode, 'INVALID_CREDENTIAL');
  assert.equal(failed.errorMessage, 'API key invalid');

  // Retry succeeds and blocked pre-admit settles as interrupted
  await service.retryKickoff(bot.id, { attemptId: failed.attemptId });
  assert.equal(prompts.length, 2);
  service.observe(bot.id, bot.chatSessionId, { type: 'turn/start', data: { turn: 4 } });
  service.observe(bot.id, bot.chatSessionId, { type: 'turn/end', data: { turn: 4, reason: { kind: 'blocked' } } });
  const blocked = service.view(bot);
  assert.equal(blocked.status, 'failed');
  assert.equal(blocked.failure, 'interrupted');
  assert.equal(blocked.errorCode, 'BLOCKED');
});

test('max-tokens or incomplete with assistant output resolves as ready instead of false interrupted', async () => {
  const { bot, create, prompts, settings } = setup();
  const service = create();
  await service.sendKickoff(bot);
  service.observe(bot.id, bot.chatSessionId, { type: 'turn/start', data: { turn: 1 } });
  service.observe(bot.id, bot.chatSessionId, { type: 'user/message', seq: 2, data: { source: { rpcId: prompts[0].requestId } } });
  service.observe(bot.id, bot.chatSessionId, {
    type: 'assistant/message',
    data: { turn: 1, message: { content: [{ type: 'text', text: '你好！我已经准备好协助升级依赖。' }] } },
  });
  service.observe(bot.id, bot.chatSessionId, { type: 'turn/end', data: { turn: 1, reason: { kind: 'max-tokens' } } });
  assert.equal(service.view(bot).status, 'ready');
  assert.equal(service.view(bot).step, 'done');
  assert.equal(settings.size, 0);
});

test('firstRun=false and subsequent completed Home Chat turn automatically clear stale failed kickoff', async () => {
  const { bot, create, prompts, settings } = setup();
  const s1 = create();
  await s1.sendKickoff(bot);
  s1.observe(bot.id, bot.chatSessionId, { type: 'turn/start', data: { turn: 1 } });
  s1.observe(bot.id, bot.chatSessionId, { type: 'user/message', seq: 2, data: { source: { rpcId: prompts[0].requestId } } });
  s1.observe(bot.id, bot.chatSessionId, {
    type: 'turn/end',
    data: { turn: 1, reason: { kind: 'error', error: { code: 'TRANSPORT', message: 'Connection error.' } } },
  });
  assert.equal(settings.size, 1);
  assert.equal(s1.view(bot).failure, 'request');

  // 1. firstRun=false clears both memory and SQLite and returns null
  bot.firstRun = false;
  assert.equal(s1.view(bot), null);
  assert.equal(settings.size, 0);

  // 2. Subsequent completed turn on Home Chat clears failed kickoff
  bot.firstRun = true;
  const s2 = create();
  await s2.sendKickoff(bot);
  s2.observe(bot.id, bot.chatSessionId, { type: 'turn/start', data: { turn: 2 } });
  s2.observe(bot.id, bot.chatSessionId, { type: 'user/message', seq: 5, data: { source: { rpcId: prompts[1].requestId } } });
  s2.observe(bot.id, bot.chatSessionId, {
    type: 'turn/end',
    data: { turn: 2, reason: { kind: 'error', error: { code: 'TRANSPORT', message: 'Connection error.' } } },
  });
  assert.equal(s2.view(bot).status, 'failed');
  assert.equal(settings.size, 1);
  s2.observe(bot.id, bot.chatSessionId, { type: 'turn/end', data: { turn: 3, reason: { kind: 'completed' } } });
  assert.equal(s2.view(bot), undefined);
  assert.equal(settings.size, 0);
});

test('kickoff_changed after async selectModel leaves no zombie running entry', async () => {
  const { bot, create, controller, settings } = setup();
  let resolveSelect;
  controller.selectModel = () => new Promise((r) => { resolveSelect = r; });
  const service = create();
  await service.sendKickoff(bot);
  service.observe(bot.id, bot.chatSessionId, { type: 'turn/start', data: { turn: 1 } });
  service.observe(bot.id, bot.chatSessionId, { type: 'turn/end', data: { turn: 1, reason: { kind: 'error', error: { code: 'RATE_LIMIT', message: '429' } } } });
  const failed = service.view(bot);
  assert.equal(failed.failure, 'quota');

  const pendingRetry = service.retryKickoff(bot.id, {
    attemptId: failed.attemptId,
    sessionId: 'original',
    model: { provider: 'qwen', model: 'qwen4' },
  });
  // Home chat resets while selectModel is in flight
  bot.chatSessionId = 'replaced-session';
  resolveSelect();
  const res = await pendingRetry;
  assert.equal(res.ok, false);
  assert.equal(res.error, 'kickoff_changed');
  assert.equal(service.view(bot), undefined);
  assert.equal(settings.size, 0);
});

test('retry propagates EDIT_STALE as busy and bots.kickoff.dismiss clears persisted failure', async () => {
  const { bot, create, controller, settings, emitted } = setup();
  const service = create();
  await service.sendKickoff(bot);
  service.observe(bot.id, bot.chatSessionId, { type: 'turn/start', data: { turn: 1 } });
  service.observe(bot.id, bot.chatSessionId, {
    type: 'turn/end',
    data: { turn: 1, reason: { kind: 'error', error: { code: 'TRANSPORT', message: 'Connection error.' } } },
  });
  const firstFail = service.view(bot);

  controller.prompt = () => {
    throw Object.assign(new Error('the edited message is no longer the latest user turn'), {
      code: 'session/agent-busy',
      data: { reason: 'EDIT_STALE' },
    });
  };
  const retryRes = await service.retryKickoff(bot.id, { attemptId: firstFail.attemptId });
  assert.equal(retryRes.ok, false);
  assert.equal(retryRes.error, 'busy');
  assert.equal(retryRes.errorCode, 'EDIT_STALE');
  assert.match(retryRes.errorMessage, /no longer the latest user turn/);
  assert.equal(retryRes.kickoff.failure, 'busy');

  // Wire through RPC router table for bots.kickoff.dismiss
  const table = buildRpcDispatchTable({
    sessionRuntime: service,
    itemsStore: { createHostItemAdapter: () => ({}) },
    workStore: {},
  });
  const ignored = table['bots.kickoff.dismiss']({ botId: bot.id, attemptId: 'wrong-attempt' });
  assert.equal(ignored.ok, true);
  assert.equal(ignored.dismissed, false);
  assert.equal(settings.size, 1);

  emitted.length = 0;
  const dismissed = table['bots.kickoff.dismiss']({ botId: bot.id, attemptId: retryRes.kickoff.attemptId });
  assert.equal(dismissed.ok, true);
  assert.equal(dismissed.dismissed, true);
  assert.equal(service.view(bot), undefined);
  assert.equal(settings.size, 0);
  assert.equal(emitted.length, 1);
});

test('legacy persisted pendingKickoff record restores cleanly with null error details', () => {
  const { bot, create, settings } = setup();
  settings.set(`pendingKickoff:${bot.id}`, {
    step: 'first-message',
    status: 'failed',
    prompt: 'legacy kickoff prompt',
    sessionId: 'original',
    attemptId: 'bot-kickoff-legacy',
    startedAt: 1000,
    updatedAt: 2000,
    failure: 'request',
  });
  const state = create().view(bot);
  assert.equal(state.status, 'failed');
  assert.equal(state.failure, 'request');
  assert.equal(state.error, 'request');
  assert.equal(state.errorCode, null);
  assert.equal(state.errorMessage, null);
  assert.equal(state.errorDetail, null);
  assert.equal(state.retryAfterMs, null);
  assert.equal(state.prompt, 'legacy kickoff prompt');
  assert.equal(state.sessionId, 'original');
});
