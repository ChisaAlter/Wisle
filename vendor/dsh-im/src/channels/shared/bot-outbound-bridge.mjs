/**
 * Shared Bot Outbound Bridge for `dsh-im`.
 *
 * Bridges Wisle Bots (`bot_reply` & `Needs You` cards) to active `dsh-im`
 * channel transports across all 9 IM channels, reusing Feishu Schema 2.0 cards,
 * DingTalk API, and Telegram Bot API where configured, and returning honest
 * delivery outcomes when a channel is disconnected or rejects delivery.
 */
import { createDingtalkApi } from '../dingtalk/dingtalk-api.mjs';
import { TelegramApi, validTelegramToken } from '../telegram/telegram-api.mjs';
import { getSharedActionTokenRegistry } from './action-tokens.mjs';

export const BOT_OUTBOUND_BRIDGE_SYMBOL = Symbol.for('whaleisle.dsh-im.bot-outbound-bridge');

export const SUPPORTED_IM_CHANNELS = Object.freeze([
  'feishu',
  'wecom',
  'dingtalk',
  'telegram',
  'discord',
  'slack',
  'qq',
  'weixin',
  'whatsapp',
]);

/**
 * Channel card capability registry:
 * - `interactive_card`: native interactive buttons (Feishu Schema 2.0, Slack Block Kit, Telegram inline keyboard, Discord Message Components)
 * - `command_fallback`: readable text + short signed action tokens (`/approve`, `/reject`, `/snooze`, `/answer`)
 */
export const IM_CHANNEL_CARD_CAPABILITIES = Object.freeze({
  feishu: Object.freeze({ mode: 'interactive_card', format: 'feishu-card-v2', label: 'Interactive Card' }),
  slack: Object.freeze({ mode: 'interactive_card', format: 'slack-block-kit', label: 'Interactive Card' }),
  telegram: Object.freeze({ mode: 'interactive_card', format: 'telegram-inline', label: 'Interactive Card' }),
  discord: Object.freeze({ mode: 'interactive_card', format: 'discord-components', label: 'Interactive Card' }),
  dingtalk: Object.freeze({ mode: 'command_fallback', format: 'dingtalk-markdown', label: 'Command Fallback' }),
  wecom: Object.freeze({ mode: 'command_fallback', format: 'command-fallback', label: 'Command Fallback' }),
  qq: Object.freeze({ mode: 'command_fallback', format: 'command-fallback', label: 'Command Fallback' }),
  weixin: Object.freeze({ mode: 'command_fallback', format: 'command-fallback', label: 'Command Fallback' }),
  whatsapp: Object.freeze({ mode: 'command_fallback', format: 'command-fallback', label: 'Command Fallback' }),
});

export function getChannelCardCapability(channel) {
  const norm = normalizeChannel(channel);
  return IM_CHANNEL_CARD_CAPABILITIES[norm] ?? IM_CHANNEL_CARD_CAPABILITIES.weixin;
}

const SUPPORTED_CHANNEL_SET = new Set(SUPPORTED_IM_CHANNELS);

function cleanStr(value) {
  return typeof value === 'string' && value.trim() ? value.trim() : '';
}

function normalizeChannel(channel) {
  const clean = cleanStr(channel).toLowerCase();
  return SUPPORTED_CHANNEL_SET.has(clean) ? clean : '';
}

function senderKey(channel, accountId) {
  const acct = cleanStr(accountId);
  return acct ? `${channel}:${acct}` : channel;
}

/**
 * Build a Feishu Schema 2.0 interactive card JSON string compatible with
 * `feishu-cards.mjs` and `im.message.create` (`msg_type: 'interactive'`).
 */
export function buildFeishuNeedsYouCard({ botId, item }) {
  const title = cleanStr(item?.title) || '需要你拍板';
  const summary = cleanStr(item?.summary ?? item?.description ?? item?.comment) || '有待你确认的事项。';
  const itemUid = cleanStr(item?.uid ?? item?.id);
  const expectedVersion = Number.isSafeInteger(item?.version) && item.version >= 0 ? item.version : undefined;
  const versionFields = expectedVersion !== undefined ? { expectedVersion } : {};
  const botLabel = cleanStr(item?.botName) || cleanStr(botId) || 'Wisle Bot';
  const lines = [
    `**来源 Bot**：${botLabel}`,
    summary,
    ...(item?.link ? [`[查看详情](${String(item.link)})`] : []),
  ];
  const elements = [
    { tag: 'markdown', content: lines.join('\n\n') },
    {
      tag: 'column_set',
      flex_mode: 'none',
      columns: [
        {
          tag: 'column',
          width: 'weighted',
          weight: 1,
          elements: [{
            tag: 'button',
            text: { tag: 'plain_text', content: '批准 / 处理' },
            type: 'primary',
            width: 'fill',
            behaviors: [{ type: 'callback', value: { action: 'needs_you_approve', botId, itemUid, ...versionFields } }],
          }],
        },
        {
          tag: 'column',
          width: 'weighted',
          weight: 1,
          elements: [{
            tag: 'button',
            text: { tag: 'plain_text', content: '稍后提醒' },
            type: 'default',
            width: 'fill',
            behaviors: [{ type: 'callback', value: { action: 'needs_you_snooze', botId, itemUid, ...versionFields } }],
          }],
        },
      ],
    },
  ];
  return JSON.stringify({
    schema: '2.0',
    header: {
      title: { tag: 'plain_text', content: `需要你拍板 · ${title}` },
      template: 'orange',
    },
    body: { elements },
  });
}

/**
 * Build a Feishu Schema 2.0 Coordinator Plan-Gate interactive card JSON string.
 */
export function buildFeishuPlanGateCard({ groupId, groupName, messageId, threadId = '', steps = [], summary = '' }) {
  const title = cleanStr(groupName) || cleanStr(groupId) || 'Group Room';
  const stepLines = (Array.isArray(steps) ? steps : []).map((step, idx) => {
    const botLabel = cleanStr(step?.botName) || cleanStr(step?.botId) || 'Bot';
    const task = cleanStr(step?.task) || '(未说明任务)';
    return `${idx + 1}. **${botLabel}** — ${task}`;
  });
  const bodyLines = [
    ...(cleanStr(summary) && stepLines.length === 0 ? [cleanStr(summary)] : []),
    ...stepLines,
  ];
  const contentMarkdown = bodyLines.length > 0 ? bodyLines.join('\n') : '等待你审批执行计划。';
  return JSON.stringify({
    schema: '2.0',
    header: {
      title: { tag: 'plain_text', content: `Coordinator Plan · ${title} (${stepLines.length} steps)` },
      template: 'blue',
    },
    body: {
      elements: [
        { tag: 'markdown', content: contentMarkdown },
        {
          tag: 'column_set',
          flex_mode: 'none',
          columns: [
            {
              tag: 'column',
              width: 'weighted',
              weight: 1,
              elements: [{
                tag: 'button',
                text: { tag: 'plain_text', content: 'Approve Plan' },
                type: 'primary',
                width: 'fill',
                behaviors: [{
                  type: 'callback',
                  value: { action: 'plan_gate_approve', groupId, planMessageId: messageId, threadId },
                }],
              }],
            },
            {
              tag: 'column',
              width: 'weighted',
              weight: 1,
              elements: [{
                tag: 'button',
                text: { tag: 'plain_text', content: 'Reject' },
                type: 'default',
                width: 'fill',
                behaviors: [{
                  type: 'callback',
                  value: { action: 'plan_gate_reject', groupId, planMessageId: messageId, threadId },
                }],
              }],
            },
          ],
        },
      ],
    },
  });
}

function buildCommandFallbackText(baseText, commands) {
  const lines = [baseText, '', ...commands.filter(Boolean)];
  return lines.join('\n').trim();
}

function issueNeedsYouTokens(registry, { botId, itemUid, channel, accountId, targetId, replyTo }) {
  if (!registry || typeof registry.issue !== 'function') return null;
  const base = { botId, itemUid, channel, accountId, targetId, replyTo };
  return {
    approve: registry.issue({ ...base, action: 'needs_you_approve' }),
    snooze: registry.issue({ ...base, action: 'needs_you_snooze' }),
    answer: registry.issue({ ...base, action: 'needs_you_answer' }),
  };
}

function issuePlanGateTokens(registry, { groupId, messageId, threadId, channel, accountId, targetId, replyTo }) {
  if (!registry || typeof registry.issue !== 'function') return null;
  const base = { groupId, planMessageId: messageId, threadId, channel, accountId, targetId, replyTo };
  return {
    approve: registry.issue({ ...base, action: 'plan_gate_approve' }),
    reject: registry.issue({ ...base, action: 'plan_gate_reject' }),
  };
}

const NEEDS_YOU_RENDERERS = Object.freeze({
  feishu: ({ botId, item, itemUid, text, versionFields = {} }) => ({
    text,
    card: {
      kind: 'needs_you',
      format: 'feishu-card-v2',
      msgType: 'interactive',
      content: buildFeishuNeedsYouCard({ botId, item }),
      itemUid,
      ...versionFields,
    },
  }),
  slack: ({ botId, itemUid, title, summary, botLabel, text, versionFields = {} }) => ({
    text,
    card: {
      kind: 'needs_you',
      format: 'slack-block-kit',
      title: `需要你拍板 · ${title}`,
      itemUid,
      ...versionFields,
      fallbackText: text,
      blocks: [
        { type: 'header', text: { type: 'plain_text', text: `需要你拍板 · ${title}`, emoji: true } },
        { type: 'section', text: { type: 'mrkdwn', text: `*来源 Bot*：${botLabel}\n${summary}` } },
        {
          type: 'actions',
          elements: [
            {
              type: 'button',
              text: { type: 'plain_text', text: '批准 / 处理', emoji: true },
              style: 'primary',
              action_id: 'needs_you_approve',
              value: JSON.stringify({ action: 'needs_you_approve', botId, itemUid, ...versionFields }),
            },
            {
              type: 'button',
              text: { type: 'plain_text', text: '稍后提醒', emoji: true },
              action_id: 'needs_you_snooze',
              value: JSON.stringify({ action: 'needs_you_snooze', botId, itemUid, ...versionFields }),
            },
          ],
        },
      ],
    },
  }),
  telegram: ({ itemUid, text, versionFields = {} }) => {
    const inlineKeyboard = [[
      { text: '批准 / 处理', callback_data: `needs_you:approve:${itemUid}` },
      { text: '稍后提醒', callback_data: `needs_you:snooze:${itemUid}` },
    ]];
    return {
      text,
      card: {
        kind: 'needs_you',
        format: 'telegram-inline',
        itemUid,
        ...versionFields,
        inlineKeyboard,
        replyMarkup: { inline_keyboard: inlineKeyboard },
      },
    };
  },
  discord: ({ itemUid, text, versionFields = {} }) => ({
    text,
    card: {
      kind: 'needs_you',
      format: 'discord-components',
      itemUid,
      ...versionFields,
      components: [{
        type: 1,
        components: [
          { type: 2, style: 3, label: '批准 / 处理', custom_id: `needs_you:approve:${itemUid}` },
          { type: 2, style: 2, label: '稍后提醒', custom_id: `needs_you:snooze:${itemUid}` },
        ],
      }],
    },
  }),
  command_fallback: ({ botId, itemUid, title, summary, botLabel, text, channel, tokens, versionFields = {} }) => {
    const commandLines = tokens
      ? [
          `回复以下命令处理：`,
          `/approve ${tokens.approve} — 批准并处理`,
          `/snooze ${tokens.snooze} — 稍后提醒`,
          `/answer ${tokens.answer} <内容> — 附言回答`,
        ]
      : [];
    const fullText = commandLines.length > 0 ? buildCommandFallbackText(text, commandLines) : text;
    if (channel === 'dingtalk') {
      const mdLines = [
        `### 需要你拍板 · ${title}`,
        '',
        `- 来源：${botLabel}`,
        `- 说明：${summary}`,
        ...(commandLines.length > 0 ? ['', ...commandLines] : []),
      ];
      return {
        text: fullText,
        card: {
          kind: 'needs_you',
          format: 'dingtalk-markdown',
          title: `需要你拍板 · ${title}`,
          markdown: mdLines.join('\n'),
          itemUid,
          ...versionFields,
          ...(tokens ? { tokens } : {}),
        },
      };
    }
    return {
      text: fullText,
      card: {
        kind: 'needs_you',
        format: 'command-fallback',
        title: `需要你拍板 · ${title}`,
        summary,
        botId,
        itemUid,
        ...versionFields,
        ...(tokens ? { tokens } : {}),
      },
    };
  },
});

const PLAN_GATE_RENDERERS = Object.freeze({
  feishu: ({ groupId, groupName, messageId, threadId, steps, summary, text }) => ({
    text,
    card: {
      kind: 'plan_gate',
      format: 'feishu-card-v2',
      msgType: 'interactive',
      content: buildFeishuPlanGateCard({ groupId, groupName, messageId, threadId, steps, summary }),
      groupId,
      planMessageId: messageId,
      threadId,
    },
  }),
  slack: ({ groupId, groupName, messageId, threadId, steps, stepLines, text }) => ({
    text,
    card: {
      kind: 'plan_gate',
      format: 'slack-block-kit',
      title: `Coordinator Plan · ${steps.length} steps`,
      groupId,
      planMessageId: messageId,
      threadId,
      fallbackText: text,
      blocks: [
        { type: 'header', text: { type: 'plain_text', text: `Coordinator Plan · ${steps.length} steps`, emoji: true } },
        {
          type: 'context',
          elements: [{ type: 'mrkdwn', text: `Group Room: *${groupName}*` }],
        },
        {
          type: 'section',
          text: {
            type: 'mrkdwn',
            text: stepLines.length > 0 ? stepLines.join('\n') : 'Awaiting approval to execute plan.',
          },
        },
        {
          type: 'actions',
          elements: [
            {
              type: 'button',
              text: { type: 'plain_text', text: 'Approve Plan', emoji: true },
              style: 'primary',
              action_id: 'plan_gate_approve',
              value: JSON.stringify({ action: 'plan_gate_approve', groupId, planMessageId: messageId, threadId }),
            },
            {
              type: 'button',
              text: { type: 'plain_text', text: 'Reject', emoji: true },
              style: 'danger',
              action_id: 'plan_gate_reject',
              value: JSON.stringify({ action: 'plan_gate_reject', groupId, planMessageId: messageId, threadId }),
            },
          ],
        },
      ],
    },
  }),
  telegram: ({ groupId, messageId, threadId, text }) => {
    const inlineKeyboard = [[
      { text: 'Approve Plan', callback_data: `plan_gate:approve:${groupId}:${messageId}` },
      { text: 'Reject', callback_data: `plan_gate:reject:${groupId}:${messageId}` },
    ]];
    return {
      text,
      card: {
        kind: 'plan_gate',
        format: 'telegram-inline',
        groupId,
        planMessageId: messageId,
        threadId,
        inlineKeyboard,
        replyMarkup: { inline_keyboard: inlineKeyboard },
      },
    };
  },
  discord: ({ groupId, messageId, threadId, text }) => ({
    text,
    card: {
      kind: 'plan_gate',
      format: 'discord-components',
      groupId,
      planMessageId: messageId,
      threadId,
      components: [{
        type: 1,
        components: [
          { type: 2, style: 3, label: 'Approve Plan', custom_id: `plan_gate:approve:${groupId}:${messageId}` },
          { type: 2, style: 4, label: 'Reject', custom_id: `plan_gate:reject:${groupId}:${messageId}` },
        ],
      }],
    },
  }),
  command_fallback: ({ groupId, groupName, messageId, threadId, steps, stepLines, text, channel, tokens }) => {
    const commandLines = tokens
      ? [
          `回复以下命令审批：`,
          `/approve ${tokens.approve} — 批准并执行计划`,
          `/reject ${tokens.reject} — 拒绝计划`,
        ]
      : [];
    const fullText = commandLines.length > 0 ? buildCommandFallbackText(text, commandLines) : text;
    if (channel === 'dingtalk') {
      const mdLines = [
        `### Coordinator Plan · ${groupName} (${steps.length} steps)`,
        '',
        ...stepLines,
        ...(commandLines.length > 0 ? ['', ...commandLines] : []),
      ];
      return {
        text: fullText,
        card: {
          kind: 'plan_gate',
          format: 'dingtalk-markdown',
          title: `Coordinator Plan · ${groupName}`,
          markdown: mdLines.join('\n'),
          groupId,
          planMessageId: messageId,
          threadId,
          ...(tokens ? { tokens } : {}),
        },
      };
    }
    return {
      text: fullText,
      card: {
        kind: 'plan_gate',
        format: 'command-fallback',
        title: `Coordinator Plan · ${groupName}`,
        groupId,
        planMessageId: messageId,
        threadId,
        stepsCount: steps.length,
        ...(tokens ? { tokens } : {}),
      },
    };
  },
});

/**
 * Build a channel-specific `Needs You` payload + readable plain-text fallback
 * via the channel capability registry.
 */
export function buildNeedsYouCardPayload({
  botId,
  item,
  channel,
  accountId = null,
  targetId = null,
  replyTo = null,
  actionTokenRegistry = getSharedActionTokenRegistry(),
}) {
  const normChannel = normalizeChannel(channel) || 'feishu';
  const capability = getChannelCardCapability(normChannel);
  const title = cleanStr(item?.title) || '需要你拍板';
  const summary = cleanStr(item?.summary ?? item?.description ?? item?.comment) || '有待你确认的事项。';
  const itemUid = cleanStr(item?.uid ?? item?.id);
  const expectedVersion = Number.isSafeInteger(item?.version) && item.version >= 0 ? item.version : undefined;
  const versionFields = expectedVersion !== undefined ? { expectedVersion } : {};
  const botLabel = cleanStr(item?.botName) || cleanStr(botId) || 'Wisle Bot';
  const text = [`[需要你拍板] ${title}`, `来源：${botLabel}`, summary, item?.link ? `链接：${item.link}` : '']
    .filter(Boolean)
    .join('\n');

  const rendererKey = capability.mode === 'interactive_card' ? normChannel : 'command_fallback';
  const tokens = rendererKey === 'command_fallback'
    ? issueNeedsYouTokens(actionTokenRegistry, { botId, itemUid, channel: normChannel, accountId, targetId, replyTo })
    : null;
  const renderer = NEEDS_YOU_RENDERERS[rendererKey] ?? NEEDS_YOU_RENDERERS.command_fallback;
  return renderer({ botId, item, itemUid, title, summary, botLabel, text, channel: normChannel, tokens, versionFields });
}

/**
 * Build a channel-specific Coordinator `Plan-Gate` payload + readable plain-text fallback
 * via the channel capability registry.
 */
export function buildPlanGateCardPayload({
  groupId,
  groupName = '',
  messageId,
  threadId = '',
  steps = [],
  summary = '',
  channel,
  accountId = null,
  targetId = null,
  replyTo = null,
  actionTokenRegistry = getSharedActionTokenRegistry(),
}) {
  const normChannel = normalizeChannel(channel) || 'feishu';
  const capability = getChannelCardCapability(normChannel);
  const cleanGroupId = cleanStr(groupId);
  const cleanGroupName = cleanStr(groupName) || cleanGroupId || 'Group Room';
  const cleanMessageId = cleanStr(messageId);
  const cleanThreadId = cleanStr(threadId);
  const normalizedSteps = Array.isArray(steps) ? steps : [];
  const stepLines = normalizedSteps.map((step, idx) => {
    const botLabel = cleanStr(step?.botName) || cleanStr(step?.botId) || 'Bot';
    const task = cleanStr(step?.task) || '(未说明任务)';
    return `${idx + 1}. ${botLabel} — ${task}`;
  });
  const text = [
    `[Coordinator Plan · ${cleanGroupName} · ${normalizedSteps.length} steps]`,
    ...(stepLines.length > 0 ? stepLines : [cleanStr(summary) || '等待你审批执行计划。']),
  ].join('\n');

  const rendererKey = capability.mode === 'interactive_card' ? normChannel : 'command_fallback';
  const tokens = rendererKey === 'command_fallback'
    ? issuePlanGateTokens(actionTokenRegistry, {
        groupId: cleanGroupId,
        messageId: cleanMessageId,
        threadId: cleanThreadId,
        channel: normChannel,
        accountId,
        targetId,
        replyTo,
      })
    : null;
  const renderer = PLAN_GATE_RENDERERS[rendererKey] ?? PLAN_GATE_RENDERERS.command_fallback;
  return renderer({
    groupId: cleanGroupId,
    groupName: cleanGroupName,
    messageId: cleanMessageId,
    threadId: cleanThreadId,
    steps: normalizedSteps,
    stepLines,
    summary: cleanStr(summary),
    text,
    channel: normChannel,
    tokens,
  });
}

async function invokeRegisteredSender(sender, payload) {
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
  });
}

function attachBridgeToContext(ctx, bridge) {
  if (!ctx || typeof ctx !== 'object') return;
  try {
    if (typeof ctx.provide === 'function') {
      ctx.provide('botOutboundBridge', bridge);
    } else if (typeof ctx.set === 'function') {
      ctx.set('botOutboundBridge', bridge);
    } else {
      ctx.botOutboundBridge = bridge;
    }
  } catch {
    // Cordis proxy may disallow undeclared service properties; global symbol still holds the bridge.
  }
}

const BOT_OUTBOUND_BRIDGE_LISTENERS_SYMBOL = Symbol.for('whaleisle.dsh-im.bot-outbound-bridge.listeners');

function getBridgeListeners() {
  let listeners = globalThis[BOT_OUTBOUND_BRIDGE_LISTENERS_SYMBOL];
  if (!(listeners instanceof Set)) {
    listeners = new Set();
    globalThis[BOT_OUTBOUND_BRIDGE_LISTENERS_SYMBOL] = listeners;
  }
  return listeners;
}

export function setActiveBotOutboundBridge(bridge) {
  if (bridge) {
    globalThis[BOT_OUTBOUND_BRIDGE_SYMBOL] = bridge;
  } else {
    delete globalThis[BOT_OUTBOUND_BRIDGE_SYMBOL];
  }
  const active = bridge ?? null;
  for (const listener of [...getBridgeListeners()]) {
    if (typeof listener !== 'function') continue;
    try {
      listener(active);
    } catch {
      // Best-effort notification for host-level action subscribers.
    }
  }
  return active;
}

export function getActiveBotOutboundBridge(ctx = null) {
  if (ctx && typeof ctx === 'object') {
    try {
      if (typeof ctx.get === 'function') {
        const fromCtx = ctx.get('botOutboundBridge');
        if (fromCtx) return fromCtx;
      } else if (ctx.botOutboundBridge) {
        return ctx.botOutboundBridge;
      }
    } catch {
      // Ignore undeclared Cordis service lookup and fall back to shared process bridge.
    }
  }
  return globalThis[BOT_OUTBOUND_BRIDGE_SYMBOL] ?? null;
}

/**
 * Create the shared outbound bridge for WhaleIsle Bots -> `dsh-im` channels.
 * @param {any} [ctx]
 * @param {{ senders?: Record<string, any>, logger?: any, dshHome?: string }} [options]
 */
export function createBotOutboundBridge(ctx = null, options = {}) {
  /** @type {Map<string, any>} */
  const senders = new Map();
  /** @type {Set<Function>} */
  const actionHandlers = new Set();
  const logger = options.logger ?? (typeof ctx?.logger === 'function' ? ctx.logger('dsh-im:bot-outbound') : console);

  if (options.senders && typeof options.senders === 'object') {
    for (const [key, handler] of Object.entries(options.senders)) {
      if (handler) senders.set(String(key).toLowerCase(), handler);
    }
  }
  if (typeof options.actionHandler === 'function') {
    actionHandlers.add(options.actionHandler);
  }

  function registerSender(channel, sender, { accountId = null } = {}) {
    const normChannel = normalizeChannel(channel);
    if (!normChannel) {
      throw Object.assign(new Error(`Unsupported IM channel: ${String(channel)}`), { code: 'unsupported_channel' });
    }
    if (!sender) {
      throw Object.assign(new Error('Outbound sender handler is required'), { code: 'invalid_argument' });
    }
    const key = senderKey(normChannel, accountId);
    senders.set(key, sender);
    return () => {
      if (senders.get(key) === sender) senders.delete(key);
    };
  }

  function unregisterSender(channel, { accountId = null } = {}) {
    const normChannel = normalizeChannel(channel);
    if (!normChannel) return false;
    return senders.delete(senderKey(normChannel, accountId));
  }

  function resolveSender(channel, accountId) {
    const normAccount = cleanStr(accountId);
    if (normAccount) {
      const exact = senders.get(senderKey(channel, normAccount));
      if (exact) return { key: senderKey(channel, normAccount), sender: exact };
    }
    const byChannel = senders.get(channel);
    if (byChannel) return { key: channel, sender: byChannel };
    if (!normAccount) {
      const prefix = `${channel}:`;
      for (const [key, sender] of senders) {
        if (key.startsWith(prefix) && sender) return { key, sender };
      }
    }
    return null;
  }

  function registerActionHandler(handler) {
    if (typeof handler !== 'function') {
      throw Object.assign(new Error('Needs You action handler must be a function'), { code: 'invalid_argument' });
    }
    actionHandlers.add(handler);
    return () => {
      actionHandlers.delete(handler);
    };
  }

  function normalizeNeedsYouAction(action) {
    const raw = cleanStr(action).toLowerCase();
    if (raw === 'needs_you_approve' || raw === 'approve') return 'needs_you_approve';
    if (raw === 'needs_you_snooze' || raw === 'snooze') return 'needs_you_snooze';
    if (raw === 'needs_you_answer' || raw === 'answer') return 'needs_you_answer';
    if (raw === 'plan_gate_approve' || raw === 'plan_approve') return 'plan_gate_approve';
    if (raw === 'plan_gate_reject' || raw === 'plan_reject') return 'plan_gate_reject';
    return null;
  }

  async function dispatchNeedsYouAction({
    action,
    botId = null,
    itemUid = null,
    groupId = null,
    planMessageId = null,
    groupMessageId = null,
    threadId = '',
    answerText = null,
    text = null,
    channel = null,
    accountId = null,
    operatorId = null,
    canonicalSenderId = null,
    chatId = null,
    targetId = null,
    replyTo = null,
    chatType = null,
    messageId = null,
    eventId = null,
    verifiedOwner = undefined,
    role = null,
    senderRole = null,
    actor = null,
    expectedVersion = undefined,
    expectedRevision = undefined,
    version = undefined,
  } = {}) {
    const normAction = normalizeNeedsYouAction(action);
    if (!normAction) {
      return {
        ok: false,
        handled: false,
        code: 'unsupported_action',
        error: `Unsupported card action: ${String(action ?? '')}`,
      };
    }
    const isPlanGate = normAction === 'plan_gate_approve' || normAction === 'plan_gate_reject';
    const normItemUid = cleanStr(itemUid);
    const normGroupId = cleanStr(groupId);
    const normPlanMessageId = cleanStr(planMessageId || groupMessageId);
    if (!isPlanGate && !normItemUid) {
      return {
        ok: false,
        handled: false,
        code: 'missing_item_uid',
        action: normAction,
        error: 'itemUid is required for Needs You callback action',
      };
    }
    if (isPlanGate && (!normGroupId || !normPlanMessageId)) {
      return {
        ok: false,
        handled: false,
        code: 'missing_plan_target',
        action: normAction,
        error: 'groupId and planMessageId are required for Plan-Gate callback action',
      };
    }
    const kindMap = {
      needs_you_approve: 'approve',
      needs_you_snooze: 'snooze',
      needs_you_answer: 'answer',
      plan_gate_approve: 'plan_approve',
      plan_gate_reject: 'plan_reject',
    };
    const normOperatorId = cleanStr(operatorId) || null;
    const normCanonicalSenderId = cleanStr(canonicalSenderId) || normOperatorId;
    const rawExpectedVersion = expectedVersion !== undefined
      ? expectedVersion
      : (expectedRevision !== undefined ? expectedRevision : version);
    const normActor = actor && typeof actor === 'object'
      ? { kind: cleanStr(actor.kind).toLowerCase() || null }
      : null;
    const event = {
      action: normAction,
      kind: kindMap[normAction],
      botId: cleanStr(botId) || null,
      itemUid: normItemUid || null,
      groupId: normGroupId || null,
      planMessageId: normPlanMessageId || null,
      threadId: cleanStr(threadId),
      ...(cleanStr(answerText ?? text) ? { answerText: cleanStr(answerText ?? text) } : {}),
      channel: normalizeChannel(channel) || cleanStr(channel) || null,
      accountId: cleanStr(accountId) || null,
      operatorId: normOperatorId,
      canonicalSenderId: normCanonicalSenderId,
      chatId: cleanStr(chatId) || null,
      targetId: cleanStr(targetId || chatId) || null,
      replyTo: cleanStr(replyTo) || null,
      chatType: cleanStr(chatType).toLowerCase() || null,
      messageId: cleanStr(messageId) || null,
      eventId: cleanStr(eventId) || null,
      verifiedOwner: typeof verifiedOwner === 'boolean' ? verifiedOwner : undefined,
      role: cleanStr(role).toLowerCase() || null,
      senderRole: cleanStr(senderRole).toLowerCase() || null,
      actor: normActor,
      ...(rawExpectedVersion !== undefined ? { expectedVersion: rawExpectedVersion } : {}),
    };
    const handlers = [...actionHandlers].reverse();
    for (const handler of handlers) {
      try {
        const result = await handler(event);
        if (result === undefined || result === null || result?.handled === false) continue;
        return {
          ok: result?.ok !== false,
          handled: true,
          ...event,
          ...(typeof result === 'object' ? result : {}),
        };
      } catch (error) {
        logger?.warn?.(`[dsh-im:bot-outbound] Needs You action handler failed (${normAction}):`, error?.message ?? error);
        return {
          ok: false,
          handled: true,
          ...event,
          code: cleanStr(error?.code) || 'action_failed',
          error: error?.message || String(error),
        };
      }
    }
    return {
      ok: false,
      handled: false,
      ...event,
      code: 'no_action_handler',
      error: 'No Needs You action handler registered',
    };
  }

  async function deliverReply({
    botId = null,
    channel,
    accountId = null,
    targetId,
    text = '',
    card = null,
    leaveThread = false,
    replyTo = undefined,
    signal = undefined,
  } = {}) {
    const normChannel = normalizeChannel(channel);
    if (!normChannel) {
      return {
        ok: false,
        delivered: false,
        code: 'unsupported_channel',
        channel: cleanStr(channel) || null,
        targetId: cleanStr(targetId) || null,
        error: `Unsupported IM channel: ${String(channel ?? '')}`,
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
    const shouldLeaveThread = Boolean(leaveThread);
    if (!cleanText && !card && !shouldLeaveThread) {
      return {
        ok: false,
        delivered: false,
        code: 'empty_message',
        channel: normChannel,
        targetId: normTarget,
        error: 'Reply text or card payload is required',
      };
    }

    const found = resolveSender(normChannel, accountId);
    if (!found) {
      return {
        ok: false,
        delivered: false,
        code: 'channel_not_connected',
        channel: normChannel,
        accountId: cleanStr(accountId) || null,
        targetId: normTarget,
        error: `No active outbound sender registered for ${senderKey(normChannel, accountId)}`,
      };
    }

    const payload = {
      botId: cleanStr(botId) || null,
      channel: normChannel,
      accountId: cleanStr(accountId) || null,
      targetId: normTarget,
      text: cleanText,
      ...(card ? { card } : {}),
      ...(shouldLeaveThread ? { leaveThread: true } : {}),
      ...(replyTo !== undefined ? { replyTo } : {}),
      ...(signal ? { signal } : {}),
    };

    try {
      const providerResult = await invokeRegisteredSender(found.sender, payload);
      return {
        ok: true,
        delivered: true,
        channel: normChannel,
        accountId: payload.accountId,
        targetId: normTarget,
        senderKey: found.key,
        messageId: cleanStr(providerResult?.messageId ?? providerResult?.message_id ?? providerResult?.id) || null,
        providerResult: providerResult ?? null,
      };
    } catch (error) {
      logger?.warn?.(`[dsh-im:bot-outbound] delivery failed on ${found.key}:`, error?.message ?? error);
      return {
        ok: false,
        delivered: false,
        code: cleanStr(error?.code) || 'delivery_failed',
        channel: normChannel,
        accountId: payload.accountId,
        targetId: normTarget,
        senderKey: found.key,
        error: error?.message || String(error),
      };
    }
  }

  const actionTokenRegistry = options.actionTokenRegistry ?? getSharedActionTokenRegistry();

  async function sendNeedsYouCard({
    botId,
    item,
    channel,
    accountId = null,
    targetId,
    replyTo = undefined,
    signal = undefined,
  } = {}) {
    const built = buildNeedsYouCardPayload({
      botId,
      item,
      channel,
      accountId,
      targetId,
      replyTo,
      actionTokenRegistry,
    });
    const res = await deliverReply({
      botId,
      channel,
      accountId,
      targetId,
      text: built.text,
      card: built.card,
      replyTo,
      signal,
    });
    return {
      ...res,
      cardKind: 'needs_you',
      itemUid: built.card.itemUid || null,
      ...(built.card.tokens ? { tokens: built.card.tokens } : {}),
    };
  }

  async function sendPlanGateCard({
    groupId,
    groupName = '',
    messageId,
    threadId = '',
    steps = [],
    summary = '',
    channel,
    accountId = null,
    targetId,
    replyTo = undefined,
    signal = undefined,
  } = {}) {
    const built = buildPlanGateCardPayload({
      groupId,
      groupName,
      messageId,
      threadId,
      steps,
      summary,
      channel,
      accountId,
      targetId,
      replyTo,
      actionTokenRegistry,
    });
    const res = await deliverReply({
      channel,
      accountId,
      targetId,
      text: built.text,
      card: built.card,
      replyTo,
      signal,
    });
    return {
      ...res,
      cardKind: 'plan_gate',
      groupId: built.card.groupId || null,
      planMessageId: built.card.planMessageId || null,
      ...(built.card.tokens ? { tokens: built.card.tokens } : {}),
    };
  }

  const bridge = Object.freeze({
    deliverReply,
    sendNeedsYouCard,
    sendPlanGateCard,
    registerSender,
    unregisterSender,
    registerActionHandler,
    dispatchNeedsYouAction,
    listSenders: () => [...senders.keys()],
    hasSender: (channel, accountId = null) => Boolean(resolveSender(normalizeChannel(channel), accountId)),
    buildNeedsYouCardPayload,
    buildPlanGateCardPayload,
    getChannelCardCapability,
    actionTokenRegistry,
  });

  attachBridgeToContext(ctx, bridge);
  return bridge;
}
