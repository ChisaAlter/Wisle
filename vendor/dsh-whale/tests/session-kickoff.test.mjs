import assert from 'node:assert/strict';
import test from 'node:test';
import { createKickoffService } from '../lib/bots/session-kickoff.js';

function setup() {
  const settings = new Map();
  const bot = { id: 'owner', firstRun: true, chatSessionId: 'original' };
  const prompts = [];
  const models = [];
  const controller = {
    prompt(req) { prompts.push(req); },
    selectModel(req) { models.push(req); },
  };
  const create = () => createKickoffService({
    controllerOf: () => controller,
    requireBot: () => bot,
    botsStore: {
      getSetting: key => settings.get(key),
      setSetting: (key, value) => settings.set(key, structuredClone(value)),
      deleteSetting: key => settings.delete(key),
    },
    eventBus: { emit() {} },
  });
  return { settings, bot, controller, create, prompts, models };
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
  assert.equal(state.prompt, undefined);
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
  controller.prompt = () => ({ ok: false, error: { code: 'NO_ADAPTER' } });
  const service = create();
  assert.equal((await service.sendKickoff(bot)).queued, false);
  assert.equal(service.view(bot).failure, 'model');
  bot.chatSessionId = 'different';
  assert.equal((await service.retryKickoff(bot.id)).error, 'kickoff_changed');
});
