/** Same-process Feishu capabilities: delegates to shared whale-task-adapter with Feishu SDK delivery. */
import crypto from 'node:crypto';
import { resolveLegacyOwnerCandidates } from '../../../../src/channels/shared/single-owner-gate.mjs';
import { extractInboundMessage } from '../../../../src/channels/feishu/message-utils.mjs';
import { createSharedWhaleTaskAdapter } from '../../../../src/channels/shared/whale-task-adapter.mjs';

const hash = (value) => crypto.createHash('sha256').update(JSON.stringify(value)).digest('hex');

export function createFeishuTaskBinding(ctx, { botId, botConfig, workspaces, configStore, accessGate = null }) {
  const incarnation = hash([botId, botConfig.appId, botConfig.createdAt, botConfig.connectedAt]);
  const isSingleOwner = (actor, current) => {
    if (typeof actor !== 'string' || !actor.trim() || actor.trim() === '*') return false;
    if (accessGate && typeof accessGate.isOwner === 'function') {
      return accessGate.isOwner(actor);
    }
    const legacy = resolveLegacyOwnerCandidates('feishu', current);
    return Boolean(legacy.singleCandidate && legacy.singleCandidate === actor);
  };

  return {
    attach({ client, signal, allowedSenderOpenIds }) {
      const adapter = createSharedWhaleTaskAdapter(ctx, {
        channel: 'feishu',
        channelLabel: '飞书',
        botId,
        incarnation,
        signal,
        accessGate,
        isChannelActive: () => {
          const current = configStore.list().find((row) => row.id === botId);
          if (
            !current
            || hash([botId, current.appId, current.createdAt, current.connectedAt]) !== incarnation
            || !workspaces.has(botId)
            || current.deletionPending
          ) {
            return false;
          }
          return true;
        },
        isSingleOwner: (actor) => {
          const current = configStore.list().find((row) => row.id === botId);
          if (!isSingleOwner(actor, current)) return false;
          if (!accessGate && allowedSenderOpenIds && !allowedSenderOpenIds.has(actor)) return false;
          return true;
        },
        resolvePreset: () => workspaces.agentPresetFor(botId),
        sendGuarded: async (route, effectId, text) => {
          // uuid gives the provider a stable deduplication key for this effect.
          const response = await client.im.message.create({
            params: { receive_id_type: 'chat_id' },
            data: {
              receive_id: route.chatId,
              msg_type: 'text',
              content: JSON.stringify({ text }),
              uuid: hash(effectId).slice(0, 48),
            },
          });
          if (response?.code !== 0) {
            const error = new Error(`飞书拒绝投递 (${response?.code ?? 'invalid-response'})`);
            error.knownUnsent = Number.isInteger(response?.code);
            error.retryable = response?.code === 99991400;
            throw error;
          }
          const messageId = response?.data?.message_id;
          if (!messageId) return { outcome: 'unknown', providerMessageIds: [] };
          return { outcome: 'sent', providerMessageIds: [messageId] };
        },
        resolveReferencedMessage: async ({ rawEvent, route, actor }) => {
          if (!rawEvent?.message?.parent_id) return null;
          const referenced = await client.im.message.get({ path: { message_id: rawEvent.message.parent_id } });
          const item = referenced?.data?.items?.[0];
          const referencedSender = item?.sender?.id;
          if (
            referenced?.code !== 0
            || !item
            || item.chat_id !== route.chatId
            || referencedSender !== actor
            || item.msg_type !== 'file'
          ) {
            throw new Error('引用资料必须是此用户在原会话发送的文件。');
          }
          return extractInboundMessage(
            { message: { message_id: item.message_id, message_type: item.msg_type, content: item.body?.content } },
            client,
          );
        },
      });

      return {
        handle: (event, message, harness) => adapter.handle({
          actor: event?.sender?.sender_id?.open_id,
          chatId: event?.message?.chat_id,
          messageId: event?.message?.message_id,
          message,
          harness,
          rawEvent: event,
        }),
        command: (event, message) => adapter.command({
          actor: event?.sender?.sender_id?.open_id,
          chatId: event?.message?.chat_id,
          messageId: event?.message?.message_id,
          message,
        }),
        close: () => adapter.close(),
      };
    },
  };
}
