import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { createConnectorsService } from '../lib/bots/connectors-service.js';
import { bindImGroupBridge, formatGroupReplyMessages } from '../lib/bots/im-group-bridge.js';
import { handleImNeedsYouAction } from '../lib/bots/im-needs-you.js';

function makeTempHome() {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'wisle-whale-v2-test-'));
  fs.mkdirSync(path.join(home, 'data', 'bots', '_meta'), { recursive: true });
  return home;
}

test('connectors-service reads v1 im-routes.json, writes v2 group routes, and exposes capability & tasksEnabled', () => {
  const dshHome = makeTempHome();
  const routesPath = path.join(dshHome, 'data', 'bots', '_meta', 'im-routes.json');

  // Seed legacy v1 routes file
  fs.writeFileSync(
    routesPath,
    JSON.stringify({
      version: 1,
      routes: {
        feishu: { botId: 'bot-1', botName: 'Whale', updatedAt: 1000 },
      },
    }),
    'utf8',
  );

  const mockStore = {
    getBot: (id) => (id === 'bot-1' ? { id: 'bot-1', name: 'Whale', imDefault: true, webhooks: [] } : null),
    listBots: () => [{ id: 'bot-1', name: 'Whale', imDefault: true, webhooks: [] }],
    updateBot: (id, patch) => ({ id, name: 'Whale', ...patch }),
  };
  const mockGroupsStore = {
    getGroup: (id) => (id === 'grp-release' ? { id: 'grp-release', name: 'Release Squad', members: [] } : null),
    listGroups: () => [{ id: 'grp-release', name: 'Release Squad', members: [] }],
  };

  const svc = createConnectorsService({
    dshHome,
    botsStore: mockStore,
    groupsStore: mockGroupsStore,
    eventBus: { emit: () => {} },
  });

  // Read v1 seamlessly
  const before = svc.listConnectors('bot-1');
  const feishuBefore = before.imChannels.find((c) => c.kind === 'feishu');
  assert.equal(feishuBefore.targetKind, 'bot');
  assert.equal(feishuBefore.routeBotId, 'bot-1');
  assert.equal(feishuBefore.cardCapability, 'interactive_card');
  assert.equal(feishuBefore.tasksEnabled, true);

  const dingtalkBefore = before.imChannels.find((c) => c.kind === 'dingtalk');
  assert.equal(dingtalkBefore.cardCapability, 'command_fallback');

  // Bind Feishu to Group Room (schema v2)
  svc.setChannelBotRoute({
    channel: 'feishu',
    targetKind: 'group',
    groupId: 'grp-release',
    threadId: 'thr-1',
    tasksEnabled: true,
  });

  // Toggle DingTalk /task off
  svc.setChannelTaskEnabled({ channel: 'dingtalk', enabled: false });

  const persisted = JSON.parse(fs.readFileSync(routesPath, 'utf8'));
  assert.equal(persisted.version, 2);
  assert.equal(persisted.routes.feishu.targetKind, 'group');
  assert.equal(persisted.routes.feishu.groupId, 'grp-release');
  assert.equal(persisted.routes.feishu.threadId, 'thr-1');
  assert.equal(persisted.channelSettings.dingtalk.tasksEnabled, false);

  const after = svc.listConnectors('bot-1');
  const feishuAfter = after.imChannels.find((c) => c.kind === 'feishu');
  assert.equal(feishuAfter.targetKind, 'group');
  assert.equal(feishuAfter.routeGroupId, 'grp-release');
  assert.equal(feishuAfter.routeGroupName, 'Release Squad');
  assert.equal(after.imChannels.find((c) => c.kind === 'dingtalk').tasksEnabled, false);

  fs.rmSync(dshHome, { recursive: true, force: true });
});

test('im-group-bridge formats @MemberName handoffs and emits Plan-Gate cards on awaiting_approval', async () => {
  const formatted = formatGroupReplyMessages([
    { botId: 'b1', botName: 'Research', text: 'Verified changelog.', isHandoff: false, depth: 0 },
    { botId: 'b2', botName: 'Coder', text: 'Integration tests passed.', isHandoff: true, depth: 1 },
  ]);
  assert.equal(formatted.length, 2);
  assert.match(formatted[0], /\*\*Research\*\*/);
  assert.match(formatted[1], /↳ @Coder/);

  const sentPlanCards = [];
  const deliveredTexts = [];

  const mockRuntime = {
    groupsService: {
      send: async ({ groupId, threadId, text }) => ({
        ok: true,
        message: {
          id: 'plan-msg-77',
          groupId,
          threadId,
          turns: [
            { botId: 'b1', botName: 'Research', reply: `Checked: ${text}`, handoffDepth: 0 },
            { botId: 'b2', botName: 'Coder', reply: 'Tests green.', handoffFromBotId: 'b1', handoffDepth: 1 },
          ],
          planGate: {
            status: 'awaiting_approval',
            planText: '2 steps queued.',
            steps: [
              { id: 's1', task: 'Verify changelog', botName: 'Research' },
              { id: 's2', task: 'Run tests', botName: 'Coder' },
            ],
          },
        },
      }),
    },
    groupsStore: {
      getGroup: () => ({ id: 'grp-1', name: 'Release Squad', threads: [{ id: 'thr-1' }] }),
    },
  };

  const mockOutbound = {
    deliverReply: async (opts) => {
      deliveredTexts.push(opts);
      return { ok: true };
    },
    sendPlanGateCard: async (payload) => {
      sentPlanCards.push(payload);
      return { ok: true };
    },
  };

  const handle = bindImGroupBridge({
    explicitOutboundBridge: mockOutbound,
    getRuntime: () => mockRuntime,
  });
  try {
    const res = await handle.bridge.handleInboundMessage({
      channel: 'slack',
      targetId: 'C12345',
      accountId: 'default',
      groupId: 'grp-1',
      threadId: 'thr-1',
      text: 'Ship v2.4',
      authorName: 'Owner',
    });
    assert.equal(res.ok, true);
    assert.equal(deliveredTexts.length, 2);
    assert.match(deliveredTexts[1].text, /↳ @Coder/);
    assert.equal(sentPlanCards.length, 1);
    assert.equal(sentPlanCards[0].channel, 'slack');
    assert.equal(sentPlanCards[0].targetId, 'C12345');
    assert.equal(sentPlanCards[0].messageId, 'plan-msg-77');
    assert.equal(sentPlanCards[0].steps.length, 2);

    const origin = handle.bridge.getPlanGateOrigin('grp-1', 'plan-msg-77');
    assert.equal(origin.channel, 'slack');
    assert.equal(origin.targetId, 'C12345');
  } finally {
    handle.dispose();
  }
});

test('handleImNeedsYouAction executes plan_gate_approve idempotently and delivers Phase 2 summary back to IM', async () => {
  const approveCalls = [];
  const sentTexts = [];
  const itemComments = [];
  let rejectedUpdated = false;

  const mockRuntime = {
    verifyImOwner: ({ canonicalSenderId }) => canonicalSenderId === 'ou_owner',
    botsStore: {
      getBot: (id) => (id === 'bot-1' ? { id: 'bot-1', name: 'Whale', paused: false } : null),
      listBots: () => [{ id: 'bot-1', name: 'Whale', paused: false, imDefault: true }],
    },
    connectorsService: {
      listChannelBotRoutes: () => ({
        routes: {
          'dingtalk:default': { botId: 'bot-1', enabled: true },
        },
      }),
    },
    groupsService: {
      approveGroupPlan: async ({ groupId, messageId, threadId }) => {
        approveCalls.push({ groupId, messageId, threadId });
        return {
          ok: true,
          planGate: { status: 'completed' },
          summary: 'Phase 2 completed: changelog verified and tests passed.',
        };
      },
    },
    groupsStore: {
      getGroup: () => ({ id: 'grp-1', name: 'Release Squad', threads: [{ id: 'thr-1' }] }),
      readMessages: () => ({
        messages: [
          { id: 'plan-msg-78', planGate: { status: 'awaiting_approval' } },
        ],
      }),
      updateMessage: (_id, updater) => {
        const next = updater({ id: 'plan-msg-78', planGate: { status: 'awaiting_approval' } });
        rejectedUpdated = next.planGate.status === 'rejected';
        return next;
      },
    },
    imGroupBridge: {
      getPlanGateOrigin: () => ({ channel: 'feishu', targetId: 'oc_123', accountId: 'default' }),
    },
    imOutboundBridge: {
      current: {
        deliverReply: async (opts) => {
          sentTexts.push(opts);
          return { ok: true };
        },
      },
    },
    itemsStore: {
      get: (uid) => ({ uid, ownerBotId: 'bot-1', title: 'Confirm target', status: 'needs_you' }),
      ownerComment: (uid, comment, actor) => {
        itemComments.push({ uid, comment, actor });
      },
      ownerStatus: () => {},
    },
  };

  // Unverified / non-owner plan_gate_approve fails closed before dedup cache
  const denied = await handleImNeedsYouAction(mockRuntime, {
    action: 'plan_gate_approve',
    groupId: 'grp-1',
    threadId: 'thr-1',
    planMessageId: 'plan-msg-77',
    channel: 'feishu',
    accountId: 'default',
    operatorId: 'ou_imposter',
    chatType: 'p2p',
    verifiedOwner: true,
    targetId: 'oc_123',
    messageId: 'cb-msg-100',
  });
  assert.equal(denied.ok, false);
  assert.equal(denied.code, 'unauthorized_actor');
  assert.equal(approveCalls.length, 0);

  // First plan_gate_approve callback by verified owner
  const first = await handleImNeedsYouAction(mockRuntime, {
    action: 'plan_gate_approve',
    groupId: 'grp-1',
    threadId: 'thr-1',
    planMessageId: 'plan-msg-77',
    channel: 'feishu',
    accountId: 'default',
    operatorId: 'ou_owner',
    chatType: 'p2p',
    verifiedOwner: true,
    targetId: 'oc_123',
    messageId: 'cb-msg-100',
  });
  assert.equal(first.ok, true);
  assert.equal(approveCalls.length, 1);
  assert.equal(approveCalls[0].messageId, 'plan-msg-77');
  assert.equal(sentTexts.length, 1);
  assert.match(sentTexts[0].text, /Phase 2 completed/);

  // Duplicate callback with same messageId is ignored idempotently
  const dup = await handleImNeedsYouAction(mockRuntime, {
    action: 'plan_gate_approve',
    groupId: 'grp-1',
    threadId: 'thr-1',
    planMessageId: 'plan-msg-77',
    channel: 'feishu',
    accountId: 'default',
    operatorId: 'ou_owner',
    chatType: 'p2p',
    verifiedOwner: true,
    targetId: 'oc_123',
    messageId: 'cb-msg-100',
  });
  assert.equal(dup.ok, true);
  assert.equal(dup.deduplicated, true);
  assert.equal(approveCalls.length, 1);
  assert.equal(sentTexts.length, 1);

  // plan_gate_reject callback with a fresh messageId
  const rej = await handleImNeedsYouAction(mockRuntime, {
    action: 'plan_gate_reject',
    groupId: 'grp-1',
    threadId: 'thr-1',
    planMessageId: 'plan-msg-78',
    channel: 'feishu',
    accountId: 'default',
    operatorId: 'ou_owner',
    chatType: 'p2p',
    verifiedOwner: true,
    targetId: 'oc_123',
    messageId: 'cb-msg-101',
  });
  assert.equal(rej.ok, true);
  assert.equal(rej.status, 'rejected');
  assert.equal(rejectedUpdated, true);

  // needs_you_answer records answer text for verified owner
  const ans = await handleImNeedsYouAction(mockRuntime, {
    action: 'needs_you_answer',
    botId: 'bot-1',
    itemUid: 'item-1',
    answerText: 'Deploy to staging first',
    channel: 'dingtalk',
    accountId: 'default',
    operatorId: 'ou_owner',
    chatType: 'private',
    verifiedOwner: true,
    targetId: 'cid-9',
    messageId: 'cb-msg-102',
  });
  assert.equal(ans.ok, true);
  assert.equal(itemComments.length, 1);
  assert.match(itemComments[0].comment.text, /Deploy to staging first/);
});
