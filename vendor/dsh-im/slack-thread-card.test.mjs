import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { createBotOutboundBridge } from './src/channels/shared/bot-outbound-bridge.mjs';
import {
  SLACK_BLOCK_KIT_LIMITS,
  SlackApi,
  buildSlackCardBlocks,
  validateSlackBlocks,
} from './src/channels/slack/slack-api.mjs';
import { SlackHarnessBridge, isLeaveThreadCommand } from './src/channels/slack/slack-bridge.mjs';
import {
  SlackRuntime,
  normalizeSlackEvent,
  resolveSlackTarget,
} from './src/channels/slack/slack-runtime.mjs';
import { SlackStateStore, slackThreadKey } from './src/channels/slack/state-store.mjs';

const FAKE_BOT_TOKEN = ['xoxb', 'unit', '0000000000000000'].join('-');
const FAKE_APP_TOKEN = ['xapp', 'unit', '0000000000000000'].join('-');

function makeMockHarness(replies = []) {
  let seq = 0;
  return {
    async ensureRunning() {},
    async createSession() {
      seq += 1;
      return `sess-slack-${seq}`;
    },
    async sessionExists() {
      return true;
    },
    async ask(sessionId, text) {
      replies.push({ sessionId, text });
      return { text: `Echo: ${text}`, artifacts: [] };
    },
  };
}

function makeFakeSlackSocket() {
  const listeners = new Map();
  const sent = [];
  const socket = {
    readyState: 1,
    addEventListener(type, fn) {
      const list = listeners.get(type) ?? [];
      list.push(fn);
      listeners.set(type, list);
    },
    send(data) {
      sent.push(JSON.parse(String(data)));
    },
    close() {
      socket.readyState = 3;
      for (const fn of listeners.get('close') ?? []) fn({ code: 1000 });
    },
    emitMessage(packet) {
      const data = JSON.stringify(packet);
      for (const fn of listeners.get('message') ?? []) fn({ data });
    },
  };
  return { socket, sent };
}

test('SlackStateStore persists muted threads keyed by channelId + threadTs across reloads', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'slack-state-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const statePath = join(dir, 'state.json');

  assert.equal(slackThreadKey('C123', '1700.001'), 'C123:1700.001');
  assert.equal(slackThreadKey('C123:1700.001'), 'C123:1700.001');
  assert.equal(slackThreadKey('C123', ''), null);

  const store1 = await new SlackStateStore(statePath).load();
  await store1.setSession('group:C123:1700.001', 'sess-1');
  await store1.muteThread('C123', '1700.001', { reason: 'leave_thread', mutedAt: 123456 });
  assert.equal(store1.isThreadMuted('C123', '1700.001'), true);
  assert.equal(store1.isThreadMuted('C123', '1700.002'), false);
  assert.equal(store1.listMutedThreads().length, 1);

  // Reload from disk and verify both session and muted thread survived.
  const store2 = await new SlackStateStore(statePath).load();
  assert.equal(store2.sessionFor('group:C123:1700.001'), 'sess-1');
  assert.equal(store2.isThreadMuted('C123', '1700.001'), true);
  assert.equal(store2.snapshot().mutedThreads['C123:1700.001'].reason, 'leave_thread');

  const removed = await store2.unmuteThread('C123', '1700.001');
  assert.equal(removed, true);
  assert.equal(store2.isThreadMuted('C123', '1700.001'), false);

  const store3 = await new SlackStateStore(statePath).load();
  assert.equal(store3.isThreadMuted('C123', '1700.001'), false);
});

test('Slack Block Kit builder validates structured cards and safely degrades invalid/over-limit cards to plain text', async () => {
  // 1. Valid structured card converts to header + section + fields + actions + context blocks
  const built = buildSlackCardBlocks({
    title: '发版审批',
    body: '准备发布 *v2.4.0* 到生产环境',
    fields: [
      { label: '发起人', value: 'Captain' },
      { label: '分支', value: 'release/v2.4' },
    ],
    actions: [
      { label: '查看 PR', url: 'https://github.com/org/repo/pull/42', style: 'primary' },
      { label: '详情', actionId: 'open_detail', value: 'item-42' },
    ],
    footer: 'Wisle Bots',
    fallbackText: '发版审批：准备发布 v2.4.0',
  });
  assert.equal(built.ok, true);
  assert.equal(built.blocks.length, 5);
  assert.equal(built.blocks[0].type, 'header');
  assert.equal(built.blocks[1].type, 'section');
  assert.equal(built.blocks[2].fields.length, 2);
  assert.equal(built.blocks[3].type, 'actions');
  assert.equal(built.blocks[3].elements[0].url, 'https://github.com/org/repo/pull/42');
  assert.equal(built.blocks[4].type, 'context');
  assert.equal(built.text, '发版审批：准备发布 v2.4.0');

  // 2. Over-limit blocks (>50), oversized header (>150), too many fields (>10), or unsafe URL degrade cleanly
  const tooManyBlocks = Array.from({ length: SLACK_BLOCK_KIT_LIMITS.maxBlocks + 1 }, () => ({ type: 'divider' }));
  const overLimit = buildSlackCardBlocks({ blocks: tooManyBlocks, fallbackText: '超限回退文本' });
  assert.equal(overLimit.ok, false);
  assert.equal(overLimit.blocks, null);
  assert.equal(overLimit.text, '超限回退文本');

  const unsafeUrl = buildSlackCardBlocks({
    title: '安全检查',
    actions: [{ label: '危险链接', url: 'javascript:alert(1)' }],
  });
  assert.equal(unsafeUrl.ok, false);
  assert.match(unsafeUrl.text, /安全检查/);

  const tooManyFields = buildSlackCardBlocks({
    title: '字段超限',
    fields: Array.from({ length: 11 }, (_, i) => ({ label: `K${i}`, value: `V${i}` })),
  });
  assert.equal(tooManyFields.ok, false);
  assert.match(tooManyFields.text, /字段超限/);

  assert.equal(validateSlackBlocks([{ type: 'unsupported_block' }]).ok, false);

  // 3. SlackApi.postCard sends blocks when valid, degrades locally on invalid cards, and falls back on Slack invalid_blocks API error
  const requests = [];
  let apiMode = 'ok';
  const api = new SlackApi({
    botToken: FAKE_BOT_TOKEN,
    fetchImpl: async (url, init) => {
      const body = JSON.parse(init.body);
      requests.push({ url: String(url), body });
      if (apiMode === 'invalid_blocks' && body.blocks) {
        return new Response(JSON.stringify({ ok: false, error: 'invalid_blocks' }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      }
      return new Response(JSON.stringify({ ok: true, ts: `1700.${requests.length}` }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    },
  });

  const validRes = await api.postCard({
    channelId: 'C12345',
    threadTs: '1700.001',
    card: { title: '日报', body: '一切正常' },
  });
  assert.equal(validRes.degraded, false);
  assert.equal(requests[0].body.blocks[0].type, 'header');
  assert.equal(requests[0].body.thread_ts, '1700.001');

  const localDegradedRes = await api.postCard({
    channelId: 'C12345',
    threadTs: '1700.001',
    card: { title: 'A'.repeat(160), body: '降级正文' },
  });
  assert.equal(localDegradedRes.degraded, true);
  assert.equal(requests[1].body.blocks, undefined);
  assert.match(requests[1].body.text, /降级正文/);

  apiMode = 'invalid_blocks';
  const apiDegradedRes = await api.postCard({
    channelId: 'C12345',
    threadTs: '1700.001',
    card: { title: '服务端拒绝块', body: '安全降级为纯文本' },
  });
  assert.equal(apiDegradedRes.degraded, true);
  assert.equal(apiDegradedRes.degradeReason, 'invalid_blocks');
  assert.equal(requests.at(-1).body.blocks, undefined);
  assert.match(requests.at(-1).body.text, /安全降级为纯文本/);
});

test('SlackHarnessBridge mutes thread on user leave request or leaveThread, ignores non-@bot messages, and unmutes on explicit @bot mention', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'slack-bridge-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const state = await new SlackStateStore(join(dir, 'state.json')).load();
  const sent = [];
  const askLog = [];
  const harness = makeMockHarness(askLog);

  const bridge = new SlackHarnessBridge({
    bot: {
      async sendText(target, text) {
        sent.push({ target, text });
        return { providerMessageIds: [`ts-${sent.length}`] };
      },
      async sendCard(target, card, opts) {
        sent.push({ target, card, opts });
        return { providerMessageIds: [`ts-card-${sent.length}`] };
      },
    },
    harness,
    state,
    logger: { info: () => {}, warn: () => {}, error: () => {}, debug: () => {} },
  });

  assert.equal(isLeaveThreadCommand('/leave'), true);
  assert.equal(isLeaveThreadCommand('退出线程'), true);
  assert.equal(isLeaveThreadCommand('please leave the file alone'), false);

  // 1. Initial @bot mention establishes session in thread C999:1700.100
  const m1 = normalizeSlackEvent({
    event_id: 'Ev-1',
    team_id: 'T1',
    event: {
      type: 'app_mention',
      channel: 'C999',
      user: 'U_OWNER',
      ts: '1700.100',
      text: '<@U_BOT> 开始巡检',
    },
  }, 'U_BOT');
  await bridge.accept(m1);
  await bridge.waitForIdle();
  assert.equal(askLog.length, 1);
  assert.equal(state.sessionFor('group:C999:1700.100') !== null, true);

  // 2. Non-@bot follow-up in active unmuted thread is accepted
  const m2 = normalizeSlackEvent({
    event_id: 'Ev-2',
    team_id: 'T1',
    event: {
      type: 'message',
      channel_type: 'channel',
      channel: 'C999',
      user: 'U_OWNER',
      thread_ts: '1700.100',
      ts: '1700.101',
      text: '顺便看下测试',
    },
  }, 'U_BOT');
  await bridge.accept(m2);
  await bridge.waitForIdle();
  assert.equal(askLog.length, 2);

  // 3. User requests bot to leave the thread -> muted & persisted, not sent to Harness LLM
  const m3 = normalizeSlackEvent({
    event_id: 'Ev-3',
    team_id: 'T1',
    event: {
      type: 'message',
      channel_type: 'channel',
      channel: 'C999',
      user: 'U_OWNER',
      thread_ts: '1700.100',
      ts: '1700.102',
      text: '退出线程',
    },
  }, 'U_BOT');
  await bridge.accept(m3);
  await bridge.waitForIdle();
  assert.equal(askLog.length, 2);
  assert.equal(state.isThreadMuted('C999', '1700.100'), true);
  assert.match(sent.at(-1).text, /已退出当前线程/);

  // 4. Subsequent non-@bot message in muted thread is ignored completely
  const sentCountBefore = sent.length;
  const m4 = normalizeSlackEvent({
    event_id: 'Ev-4',
    team_id: 'T1',
    event: {
      type: 'message',
      channel_type: 'channel',
      channel: 'C999',
      user: 'U_OWNER',
      thread_ts: '1700.100',
      ts: '1700.103',
      text: '这条普通讨论不应该触发回复',
    },
  }, 'U_BOT');
  await bridge.accept(m4);
  await bridge.waitForIdle();
  assert.equal(askLog.length, 2);
  assert.equal(sent.length, sentCountBefore);

  // 5. Explicit @bot recall unmutes the thread and resumes replies
  const m5 = normalizeSlackEvent({
    event_id: 'Ev-5',
    team_id: 'T1',
    event: {
      type: 'app_mention',
      channel: 'C999',
      user: 'U_OWNER',
      thread_ts: '1700.100',
      ts: '1700.104',
      text: '<@U_BOT> 回来继续总结',
    },
  }, 'U_BOT');
  await bridge.accept(m5);
  await bridge.waitForIdle();
  assert.equal(state.isThreadMuted('C999', '1700.100'), false);
  assert.equal(askLog.length, 3);
  assert.match(askLog[2].text, /回来继续总结/);

  // 6. Subsequent non-@bot follow-up works again now that thread is unmuted
  const m6 = normalizeSlackEvent({
    event_id: 'Ev-6',
    team_id: 'T1',
    event: {
      type: 'message',
      channel_type: 'channel',
      channel: 'C999',
      user: 'U_OWNER',
      thread_ts: '1700.100',
      ts: '1700.105',
      text: '补充一条',
    },
  }, 'U_BOT');
  await bridge.accept(m6);
  await bridge.waitForIdle();
  assert.equal(askLog.length, 4);
});

test('SlackRuntime outbound bridge supports card delivery + leaveThread muting and bot_reply forwards payload fields', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'slack-rt-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const state = await new SlackStateStore(join(dir, 'state.json')).load();
  const outboundBridge = createBotOutboundBridge(null, { logger: { warn: () => {} } });
  const posted = [];
  const { socket } = makeFakeSlackSocket();

  assert.deepEqual(resolveSlackTarget({ targetId: 'C555:1700.888' }), {
    channelId: 'C555',
    threadTs: '1700.888',
  });

  const runtime = new SlackRuntime({
    config: { botId: 'slack_bot_1', platformId: 'T1:U_BOT' },
    botToken: FAKE_BOT_TOKEN,
    appToken: FAKE_APP_TOKEN,
    harness: makeMockHarness(),
    state,
    outboundBridge,
    createApi: () => ({
      authTest: async () => ({ team_id: 'T1', user_id: 'U_BOT' }),
      openConnection: async () => ({ url: 'wss://slack.example/socket' }),
      postMessage: async (req) => {
        posted.push({ kind: 'message', ...req });
        return { ok: true, ts: '1700.900' };
      },
      postCard: async (req) => {
        posted.push({ kind: 'card', ...req });
        return { ok: true, ts: '1700.901', degraded: false };
      },
    }),
    createWebSocket: () => {
      queueMicrotask(() => socket.emitMessage({ type: 'hello', connection_info: { app_id: 'A1' } }));
      return socket;
    },
  });

  await runtime.start();
  t.after(() => runtime.stop());

  // Outbound card delivery via botOutboundBridge.deliverReply
  const cardRes = await outboundBridge.deliverReply({
    botId: 'slack_bot_1',
    channel: 'slack',
    accountId: 'slack_bot_1',
    targetId: 'C555',
    replyTo: '1700.777',
    text: '部署报告',
    card: { title: '部署完成', body: '生产环境 healthy' },
  });
  assert.equal(cardRes.ok, true);
  assert.equal(cardRes.delivered, true);
  assert.equal(posted[0].kind, 'card');
  assert.equal(posted[0].channelId, 'C555');
  assert.equal(posted[0].threadTs, '1700.777');

  // Outbound leaveThread: true via botOutboundBridge.deliverReply (with text + pure leaveThread)
  assert.equal(state.isThreadMuted('C555', '1700.778'), false);
  const leaveWithTextRes = await outboundBridge.deliverReply({
    botId: 'slack_bot_1',
    channel: 'slack',
    accountId: 'slack_bot_1',
    targetId: 'C555:1700.778',
    text: '先退出本线程，有需要请 @我',
    card: { title: '会话结束', body: '已退出' },
    leaveThread: true,
  });
  assert.equal(leaveWithTextRes.ok, true);
  assert.equal(leaveWithTextRes.delivered, true);
  assert.equal(leaveWithTextRes.providerResult?.mutedThread, true);
  assert.equal(state.isThreadMuted('C555', '1700.778'), true);

  const postedBeforePureLeave = posted.length;
  assert.equal(state.isThreadMuted('C555', '1700.779'), false);
  const pureLeaveRes = await outboundBridge.deliverReply({
    botId: 'slack_bot_1',
    channel: 'slack',
    accountId: 'slack_bot_1',
    targetId: 'C555:1700.779',
    leaveThread: true,
  });
  assert.equal(pureLeaveRes.ok, true);
  assert.equal(pureLeaveRes.delivered, true);
  assert.equal(pureLeaveRes.providerResult?.mutedThread, true);
  assert.equal(state.isThreadMuted('C555', '1700.779'), true);
  assert.equal(posted.length, postedBeforePureLeave);

  // Verify SlackRuntime registered sender handles leaveThread: true directly
  let registeredSender = null;
  const directBridge = {
    registerSender(_channel, sender) {
      registeredSender = sender;
      return () => { registeredSender = null; };
    },
  };
  const rt2 = new SlackRuntime({
    config: { botId: 'slack_bot_2', platformId: 'T1:U_BOT' },
    botToken: FAKE_BOT_TOKEN,
    appToken: FAKE_APP_TOKEN,
    harness: makeMockHarness(),
    state,
    outboundBridge: directBridge,
    createApi: () => ({
      authTest: async () => ({ team_id: 'T1', user_id: 'U_BOT' }),
      openConnection: async () => ({ url: 'wss://slack.example/socket' }),
      postMessage: async (req) => {
        posted.push({ kind: 'message', ...req });
        return { ok: true, ts: '1700.903' };
      },
      postCard: async (req) => {
        posted.push({ kind: 'card', ...req });
        return { ok: true, ts: '1700.904', degraded: false };
      },
    }),
    createWebSocket: () => {
      const fake = makeFakeSlackSocket();
      queueMicrotask(() => fake.socket.emitMessage({ type: 'hello', connection_info: { app_id: 'A1' } }));
      return fake.socket;
    },
  });
  await rt2.start();
  t.after(() => rt2.stop());
  const leaveRes = await registeredSender.sendText({
    targetId: 'C888',
    replyTo: '1700.555',
    text: '任务已交接，先退出本线程',
    leaveThread: true,
  });
  assert.equal(leaveRes.mutedThread, true);
  assert.equal(state.isThreadMuted('C888', '1700.555'), true);

  // Verify bot-tools-reply.js forwards leaveThread and card & summarizes them in confirm details
  const { executeBotReply, formatReplyConfirmDetails } = await import('../dsh-whale/lib/bots/bot-tools-reply.js');
  const summary = formatReplyConfirmDetails({
    text: '结束处理',
    choices: [],
    files: [],
    react: null,
    card: { title: '工单汇总' },
    leaveThread: true,
  });
  assert.match(summary, /\[card: 工单汇总\]/);
  assert.match(summary, /\[leaveThread\]/);

  const capturedBridge = [];
  const bridgeReply = await executeBotReply(
    {},
    { bot: { id: 'b1', name: 'SlackBot' }, sessionId: 's1', chat: { externalSource: 'slack', externalId: 'C555:1700.777' } },
    { leaveThread: true, card: { title: '总结卡片', body: '全部完成' } },
    { text: '已退出', choices: [], files: [], react: null },
    'slack',
    {
      imOutboundBridge: {
        async sendText(msg) {
          capturedBridge.push(msg);
          // Forward directly to SlackRuntime registered sender simulation
          return { ok: true, delivered: true, channel: 'slack', messageId: '1700.902' };
        },
      },
    },
    () => null,
  );
  assert.equal(bridgeReply.ok, true);
  assert.equal(capturedBridge[0].leaveThread, true);
  assert.deepEqual(capturedBridge[0].card, { title: '总结卡片', body: '全部完成' });

  // Also test SlackRuntime registered sender directly with leaveThread: true
  await runtime.muteThread('C555', '1700.777', { reason: 'leave_thread' });
  assert.equal(runtime.isThreadMuted('C555', '1700.777'), true);
});
