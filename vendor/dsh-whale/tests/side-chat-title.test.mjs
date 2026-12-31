import assert from 'node:assert/strict';
import test from 'node:test';
import { openBotsDatabase } from '../lib/bots/db.js';
import { buildSideChatSpec } from '../lib/bots/session-work.js';
import { hasDefaultSideChatTitle } from '../src/shared/bot-sidebar-logic.js';

test('only unchanged generated side titles can omit the teammate prefix', (t) => {
  const db = openBotsDatabase(':memory:');
  t.after(() => db.close());
  const bot = db.bots.insertBot({ id: 'bot-1', folder: 'cloud', name: '小云' });
  const title = '小云 · 支线会话';
  const start = (options) => {
    const spec = buildSideChatSpec(bot, () => '/workspace', options, 100, {
      ownerChat: 'chat', defaultPreset: 'default',
    });
    db.bots.upsertChat(spec.chatRecord);
    return db.bots.getChat(spec.sessionId);
  };
  const generated = start({});
  assert.equal(generated.title, title);
  assert.equal(hasDefaultSideChatTitle(generated, bot.name), true);
  assert.equal(hasDefaultSideChatTitle(generated, '新名称'), false);
  assert.equal(hasDefaultSideChatTitle({ ...generated, title: '小云 · 季度复盘' }, bot.name), false);
  assert.equal(hasDefaultSideChatTitle({ origin: 'side', title }, bot.name), false);
  for (const explicit of [title, '小云 · 季度复盘', '支线会话']) {
    const chat = start({ title: explicit, defaultSideTitle: true });
    assert.equal(chat.title, explicit);
    assert.equal(hasDefaultSideChatTitle(chat, bot.name), false);
  }
  assert.equal(hasDefaultSideChatTitle(start({ origin: 'automation' }), bot.name), false);
  assert.equal(hasDefaultSideChatTitle(start({ kind: 'worker' }), bot.name), false);
});
