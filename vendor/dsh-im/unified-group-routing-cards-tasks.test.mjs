import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import {
  resolveImBotRoute,
  resolveImChannelTaskEnabled,
  currentWhaleSessionResolution,
} from './src/channels/shared/whale-session.mjs';
import {
  IM_CHANNEL_CARD_CAPABILITIES,
  getChannelCardCapability,
  buildNeedsYouCardPayload,
  buildPlanGateCardPayload,
  createBotOutboundBridge,
  setActiveBotOutboundBridge,
} from './src/channels/shared/bot-outbound-bridge.mjs';
import {
  createActionTokenRegistry,
  getSharedActionTokenRegistry,
  parseActionCommand,
} from './src/channels/shared/action-tokens.mjs';
import {
  createBotGroupBridge,
  setActiveBotGroupBridge,
  getActiveBotGroupBridge,
} from './src/channels/shared/bot-group-bridge.mjs';
import {
  createSharedWhaleTaskAdapter,
  parseTaskControlCommand,
  TASK_ATTACHMENT_MAX_BYTES,
} from './src/channels/shared/whale-task-adapter.mjs';
import { TextHarnessBridge } from './src/channels/shared/text-harness-bridge.mjs';
import { buildSlackCardBlocks } from './src/channels/slack/slack-api.mjs';

function makeTempHome() {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'wisle-im-v2-test-'));
  fs.mkdirSync(path.join(home, 'data', 'bots', '_meta'), { recursive: true });
  return home;
}

test('schema v1 and v2 im-routes.json resolution preserves v1 compatibility and supports group routes', () => {
  const home = makeTempHome();
  const routesPath = path.join(home, 'data', 'bots', '_meta', 'im-routes.json');

  // Legacy v1 format (object with botId + sessionId)
  fs.writeFileSync(
    routesPath,
    JSON.stringify({
      version: 1,
      routes: {
        slack: { botId: 'bot-beta', botName: 'Beta', sessionId: 'sess-beta', updatedAt: 1000 },
      },
    }),
    'utf8',
  );

  const v1Slack = resolveImBotRoute({ channel: 'slack', home });
  assert.equal(v1Slack.targetKind, 'bot');
  assert.equal(v1Slack.botId, 'bot-beta');
  assert.equal(v1Slack.sessionId, 'sess-beta');
  assert.equal(v1Slack.tasksEnabled, true);

  // Schema v2 with group room route + per-channel tasksEnabled=false
  fs.writeFileSync(
    routesPath,
    JSON.stringify({
      version: 2,
      routes: {
        feishu: {
          targetKind: 'group',
          groupId: 'grp-release',
          groupName: 'Release Squad',
          threadId: 'thr-1',
          tasksEnabled: true,
        },
        dingtalk: {
          targetKind: 'bot',
          botId: 'bot-ops',
          botName: 'Ops Bot',
          sessionId: 'sess-ops',
          tasksEnabled: false,
        },
      },
    }),
    'utf8',
  );

  const v2Feishu = resolveImBotRoute({ channel: 'feishu', home });
  assert.equal(v2Feishu.targetKind, 'group');
  assert.equal(v2Feishu.groupId, 'grp-release');
  assert.equal(v2Feishu.groupName, 'Release Squad');
  assert.equal(v2Feishu.threadId, 'thr-1');
  assert.equal(v2Feishu.tasksEnabled, true);

  assert.equal(resolveImChannelTaskEnabled({ channel: 'feishu', home }), true);
  assert.equal(resolveImChannelTaskEnabled({ channel: 'dingtalk', home }), false);
  assert.equal(resolveImChannelTaskEnabled({ channel: 'telegram', home }), true);

  // currentWhaleSessionResolution returns targetKind: 'group' for group-bound channel
  const groupRes = currentWhaleSessionResolution('whale-girl', { channel: 'feishu', home });
  assert.equal(groupRes.targetKind, 'group');
  assert.equal(groupRes.groupId, 'grp-release');
  assert.equal(groupRes.threadId, 'thr-1');

  // Unbound channel with resident whale settings falls back cleanly
  fs.mkdirSync(path.join(home, 'data', 'whale'), { recursive: true });
  fs.writeFileSync(
    path.join(home, 'data', 'whale', 'settings.json'),
    JSON.stringify({ sessionId: 'resident-whale-sess', imDefault: true }),
    'utf8',
  );
  const fallbackRes = currentWhaleSessionResolution('whale-girl', {
    channel: 'whatsapp',
    home,
    whaleAssistantEnabled: true,
  });
  assert.equal(fallbackRes.sessionId, 'resident-whale-sess');
  assert.notEqual(fallbackRes.targetKind, 'group');

  fs.rmSync(home, { recursive: true, force: true });
});

test('capability registry renders native cards for Feishu/Slack/Telegram/Discord and signed command tokens for fallback channels', async () => {
  const interactiveChannels = ['feishu', 'slack', 'telegram', 'discord'];
  const fallbackChannels = ['dingtalk', 'wecom', 'qq', 'weixin', 'whatsapp'];

  for (const ch of interactiveChannels) {
    assert.equal(getChannelCardCapability(ch).mode, 'interactive_card');
    assert.equal(IM_CHANNEL_CARD_CAPABILITIES[ch].mode, 'interactive_card');
  }
  for (const ch of fallbackChannels) {
    assert.equal(getChannelCardCapability(ch).mode, 'command_fallback');
    assert.equal(IM_CHANNEL_CARD_CAPABILITIES[ch].mode, 'command_fallback');
  }

  const planOpts = {
    groupId: 'grp-1',
    groupName: 'Release Squad',
    messageId: 'plan-msg-42',
    threadId: 'thr-1',
    summary: '3 steps planned across Research, Coder, and Ops.',
    steps: [
      { task: 'Verify changelog', botName: 'Research' },
      { task: 'Run integration tests', botName: 'Coder' },
      { task: 'Stage release artifacts', botName: 'Ops' },
    ],
    targetId: 'chat-99',
  };

  // Feishu Schema 2.0
  const feishuBuilt = buildPlanGateCardPayload({ ...planOpts, channel: 'feishu' });
  assert.equal(feishuBuilt.card.format, 'feishu-card-v2');
  const feishuJson = typeof feishuBuilt.card.content === 'string'
    ? JSON.parse(feishuBuilt.card.content)
    : feishuBuilt.card.content;
  assert.equal(feishuJson.schema, '2.0');
  assert.ok(Array.isArray(feishuJson.body.elements));

  // Slack Block Kit (validated via buildSlackCardBlocks)
  const slackBuilt = buildPlanGateCardPayload({ ...planOpts, channel: 'slack' });
  assert.equal(slackBuilt.card.format, 'slack-block-kit');
  assert.ok(Array.isArray(slackBuilt.card.blocks));
  const validated = buildSlackCardBlocks(slackBuilt.card);
  assert.equal(validated.ok, true);
  assert.ok(validated.blocks.length >= 2);
  assert.ok(validated.blocks.some((b) => b.type === 'actions'));

  // Telegram inline_keyboard
  const tgBuilt = buildPlanGateCardPayload({ ...planOpts, channel: 'telegram' });
  assert.equal(tgBuilt.card.format, 'telegram-inline');
  assert.ok(Array.isArray(tgBuilt.card.replyMarkup?.inline_keyboard));
  const tgButtons = tgBuilt.card.replyMarkup.inline_keyboard.flat();
  assert.equal(tgButtons.length, 2);
  assert.equal(tgButtons[0].callback_data, 'plan_gate:approve:grp-1:plan-msg-42');

  // Discord Message Components
  const discordBuilt = buildPlanGateCardPayload({ ...planOpts, channel: 'discord' });
  assert.equal(discordBuilt.card.format, 'discord-components');
  assert.ok(Array.isArray(discordBuilt.card.components));
  assert.equal(discordBuilt.card.components[0].type, 1);
  assert.equal(discordBuilt.card.components[0].components.length, 2);

  // Command fallback channels emit signed /approve and /reject tokens
  for (const ch of fallbackChannels) {
    const fbPlan = buildPlanGateCardPayload({ ...planOpts, channel: ch });
    assert.ok(
      fbPlan.card.format === 'command-fallback' || (ch === 'dingtalk' && fbPlan.card.format === 'dingtalk-markdown'),
      `unexpected format ${fbPlan.card.format} for ${ch}`,
    );
    assert.ok(fbPlan.card.tokens?.approve);
    assert.ok(fbPlan.card.tokens?.reject);
    assert.match(fbPlan.text, new RegExp(`/approve ${fbPlan.card.tokens.approve}`));
    assert.match(fbPlan.text, new RegExp(`/reject ${fbPlan.card.tokens.reject}`));

    const fbNeeds = buildNeedsYouCardPayload({
      channel: ch,
      botId: 'bot-1',
      item: { uid: 'item-7', title: 'Confirm deployment window', summary: 'Staging or prod?' },
      targetId: 'chat-99',
    });
    assert.ok(
      fbNeeds.card.format === 'command-fallback' || (ch === 'dingtalk' && fbNeeds.card.format === 'dingtalk-markdown'),
      `unexpected format ${fbNeeds.card.format} for ${ch}`,
    );
    assert.ok(fbNeeds.card.tokens?.answer);
    assert.ok(fbNeeds.card.tokens?.snooze);
    assert.match(fbNeeds.text, new RegExp(`/answer ${fbNeeds.card.tokens.answer}`));
    assert.match(fbNeeds.text, new RegExp(`/snooze ${fbNeeds.card.tokens.snooze}`));
  }

  // Verify createBotOutboundBridge.sendPlanGateCard & sendNeedsYouCard dispatch through registered sender
  const sent = [];
  const bridge = createBotOutboundBridge(null, { actionTokenRegistry: createActionTokenRegistry() });
  const unregister = bridge.registerSender('telegram', {
    sendText: async (opts) => {
      sent.push({ kind: 'text', opts });
      return { ok: true };
    },
    sendCard: async (opts) => {
      sent.push({ kind: 'card', opts });
      return { ok: true };
    },
  });
  try {
    const res1 = await bridge.sendPlanGateCard({ ...planOpts, channel: 'telegram' });
    assert.equal(res1.ok, true);
    assert.equal(sent.length, 1);
    assert.equal(sent[0].kind, 'card');

    const res2 = await bridge.sendNeedsYouCard({
      channel: 'telegram',
      targetId: 'chat-99',
      botId: 'bot-1',
      item: { uid: 'item-8', title: 'Need confirmation' },
    });
    assert.equal(res2.ok, true);
    assert.equal(sent.length, 2);
  } finally {
    unregister();
  }
});

test('action-tokens signs, verifies, enforces single-use, and parses /approve /reject /snooze /answer', () => {
  const registry = createActionTokenRegistry();
  const code = registry.issue({
    action: 'plan_gate_approve',
    channel: 'dingtalk',
    targetId: 'cid-1',
    groupId: 'grp-1',
    threadId: 'thr-1',
    planMessageId: 'plan-msg-1',
  });
  assert.equal(typeof code, 'string');
  assert.ok(code.length >= 6);

  const parsed = parseActionCommand(`/approve ${code}`);
  assert.deepEqual(parsed, { verb: 'approve', code: code.toUpperCase(), text: '' });

  const answerParsed = parseActionCommand(`/answer ${code} Ship it at 18:00`);
  assert.deepEqual(answerParsed, { verb: 'answer', code: code.toUpperCase(), text: 'Ship it at 18:00' });

  // First verification succeeds and consumes token
  const first = registry.verify({ code, verb: 'approve', channel: 'dingtalk', targetId: 'cid-1', consume: true });
  assert.equal(first.ok, true);
  assert.equal(first.duplicate, false);
  assert.equal(first.record.groupId, 'grp-1');

  // Replay is flagged as duplicate (idempotent)
  const replay = registry.verify({ code, verb: 'approve', channel: 'dingtalk', targetId: 'cid-1', consume: true });
  assert.equal(replay.ok, true);
  assert.equal(replay.duplicate, true);

  // Wrong channel fails
  const code2 = registry.issue({
    action: 'plan_gate_reject',
    channel: 'wecom',
    targetId: 'cid-2',
    groupId: 'grp-1',
  });
  const wrongChannel = registry.verify({ code: code2, verb: 'reject', channel: 'qq', targetId: 'cid-2', consume: true });
  assert.equal(wrongChannel.ok, false);
  assert.equal(wrongChannel.code, 'channel_mismatch');
});

test('TextHarnessBridge handles signed action commands (single-owner) and Group Room forwarding', async () => {
  const home = makeTempHome();
  fs.writeFileSync(
    path.join(home, 'data', 'bots', '_meta', 'im-routes.json'),
    JSON.stringify({
      version: 2,
      routes: {
        dingtalk: {
          targetKind: 'group',
          groupId: 'grp-ops',
          groupName: 'Ops Room',
          threadId: 'thr-ops',
          tasksEnabled: true,
        },
      },
    }),
    'utf8',
  );

  const prevHome = process.env.DSH_HOME;
  process.env.DSH_HOME = home;

  const replies = [];
  const handledActions = [];
  const groupForwards = [];

  const outbound = createBotOutboundBridge(null, { actionTokenRegistry: getSharedActionTokenRegistry() });
  const unregisterAction = outbound.registerActionHandler(async (payload) => {
    handledActions.push(payload);
    return { ok: true, handled: true, summary: 'Plan approved and Phase 2 started.' };
  });
  setActiveBotOutboundBridge(outbound);

  const groupBridge = createBotGroupBridge(null, {
    handleInboundMessage: async (req) => {
      groupForwards.push(req);
      if (typeof req.deliverText === 'function') {
        await req.deliverText('**Research**:\nChangelog verified.');
        await req.deliverText('——— ↳ @Coder ———\nAll tests green.');
      }
      return { ok: true, handled: true };
    },
  });
  setActiveBotGroupBridge(groupBridge);

  const seen = new Set();
  const mockHarness = {
    accessGate: {
      channel: 'dingtalk',
      botId: 'dt-bot-1',
      isSingleOwner: (actor) => actor === 'owner-1',
      evaluateInbound: async ({ senderId, chatType }) => ({
        allowed: true,
        speaker: {
          role: senderId === 'owner-1' ? 'owner' : 'guest',
          chat: chatType,
        },
      }),
    },
    agentPresetSettings: async () => ({ agentPreset: 'whale-girl' }),
  };

  const bridge = new TextHarnessBridge({
    descriptor: { key: 'dingtalk', label: 'DingTalk', replyDelivery: 'text' },
    bot: {
      sendText: async (_targetId, text) => {
        replies.push({ text });
        return { ok: true };
      },
    },
    harness: mockHarness,
    state: {
      hasSeen: (id) => seen.has(id),
      markSeen: async (id) => { seen.add(id); },
      sessionFor: () => null,
      bindingFor: () => null,
      setSession: () => {},
    },
  });

  try {
    const code = getSharedActionTokenRegistry().issue({
      action: 'plan_gate_approve',
      channel: 'dingtalk',
      targetId: 'chat-1',
      groupId: 'grp-ops',
      threadId: 'thr-ops',
      planMessageId: 'plan-msg-9',
    });

    // 1) Signed /approve command from non-owner is rejected
    await bridge.accept({
      conversationId: 'chat-1',
      replyTarget: 'chat-1',
      senderId: 'stranger-2',
      content: `/approve ${code}`,
      messageId: 'm-1',
      kind: 'direct',
    });
    await bridge.waitForIdle();
    assert.equal(handledActions.length, 0);
    assert.ok(replies.length >= 1);

    // 2) Signed /approve command from paired owner succeeds
    await bridge.accept({
      conversationId: 'chat-1',
      replyTarget: 'chat-1',
      senderId: 'owner-1',
      content: `/approve ${code}`,
      messageId: 'm-2',
      kind: 'direct',
    });
    await bridge.waitForIdle();
    assert.equal(handledActions.length, 1);
    assert.equal(handledActions[0].action, 'plan_gate_approve');
    assert.equal(handledActions[0].groupId, 'grp-ops');

    // 3) Regular message on group-bound route forwards to botGroupBridge
    await bridge.accept({
      conversationId: 'chat-1',
      replyTarget: 'chat-1',
      senderId: 'owner-1',
      content: 'Prepare release v2.4',
      messageId: 'm-3',
      kind: 'direct',
    });
    await bridge.waitForIdle();
    assert.equal(groupForwards.length, 1);
    assert.equal(groupForwards[0].groupId, 'grp-ops');
    assert.equal(groupForwards[0].text, 'Prepare release v2.4');
    assert.ok(replies.some((r) => r.text.includes('Changelog verified')));
    assert.ok(replies.some((r) => r.text.includes('@Coder')));
  } finally {
    unregisterAction();
    setActiveBotOutboundBridge(null);
    setActiveBotGroupBridge(null);
    assert.equal(getActiveBotGroupBridge(), null);
    if (prevHome === undefined) delete process.env.DSH_HOME;
    else process.env.DSH_HOME = prevHome;
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test('shared whale-task-adapter enforces 100KB attachment limit, single-owner guard, and per-channel tasksEnabled', async () => {
  const home = makeTempHome();
  fs.writeFileSync(
    path.join(home, 'data', 'bots', '_meta', 'im-routes.json'),
    JSON.stringify({
      version: 2,
      routes: {
        slack: { targetKind: 'bot', botId: 'bot-1', sessionId: 'sess-1', tasksEnabled: true },
        whatsapp: { targetKind: 'bot', botId: 'bot-1', sessionId: 'sess-1', tasksEnabled: false },
      },
    }),
    'utf8',
  );

  assert.equal(TASK_ATTACHMENT_MAX_BYTES, 100_000);
  assert.deepEqual(parseTaskControlCommand('/task list'), {
    json: false,
    command: { action: 'list' },
  });
  assert.deepEqual(parseTaskControlCommand('/task status t-9'), {
    json: false,
    command: { action: 'status', taskId: 't-9' },
  });
  assert.deepEqual(parseTaskControlCommand('/task stop t-9'), {
    json: false,
    command: { action: 'stop', taskId: 't-9' },
  });

  let admitted = 0;
  let dispatched = 0;
  const mockWhaleTasks = {
    available: true,
    assertImRoute: () => {},
    registerChannel: () => () => {},
    setOwner: async () => {},
    submitFromIm: async () => ({ taskId: 'task-1', status: 'queued' }),
    controlFromIm: async () => ({ ok: true, text: 'No running tasks.' }),
  };

  const mockCtx = {
    get: (name) => (name === 'whaleTasks' ? mockWhaleTasks : null),
  };

  const slackAdapter = createSharedWhaleTaskAdapter(mockCtx, {
    channel: 'slack',
    channelLabel: 'Slack',
    botId: 'slack-bot-1',
    incarnation: 'inc-1',
    home,
    isChannelActive: () => true,
    isSingleOwner: (actor) => actor === 'owner-1',
    resolvePreset: () => 'whale-girl',
    sendGuarded: async (_route, _effectId, _text) => {
      dispatched += 1;
      return { outcome: 'sent', providerMessageIds: ['ts-1'] };
    },
  });

  // Guarded transport admits and dispatches for valid owner + enabled channel
  const validRoute = { channel: 'slack', botId: 'slack-bot-1', incarnation: 'inc-1', actor: 'owner-1', targetId: 'C1' };
  const status = await slackAdapter.routeStatus(validRoute);
  assert.equal(status, 'ready');
  await slackAdapter.channel.send(validRoute, 'eff-1', 'Task done', () => {
    admitted += 1;
  });
  assert.equal(admitted, 1);
  assert.equal(dispatched, 1);

  // Non-owner is revoked
  const nonOwnerStatus = await slackAdapter.routeStatus({ ...validRoute, actor: 'stranger-2' });
  assert.equal(nonOwnerStatus, 'revoked');

  // Disabled channel (whatsapp tasksEnabled: false) is revoked
  const waAdapter = createSharedWhaleTaskAdapter(mockCtx, {
    channel: 'whatsapp',
    channelLabel: 'WhatsApp',
    botId: 'wa-bot-1',
    incarnation: 'inc-2',
    home,
    isChannelActive: () => true,
    isSingleOwner: () => true,
    resolvePreset: () => 'whale-girl',
    sendGuarded: async () => ({ outcome: 'sent' }),
  });
  const waStatus = await waAdapter.routeStatus({
    channel: 'whatsapp',
    botId: 'wa-bot-1',
    incarnation: 'inc-2',
    actor: 'owner-1',
    targetId: 'wa-1',
  });
  assert.equal(waStatus, 'revoked');

  fs.rmSync(home, { recursive: true, force: true });
});
