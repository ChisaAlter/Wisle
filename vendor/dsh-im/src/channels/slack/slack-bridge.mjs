import { t } from '../shared/i18n.mjs';
import { TextHarnessBridge, createTextBridgeStatus } from '../shared/text-harness-bridge.mjs';
import {
  buildSlackCardBlocks,
  formatSlackCardFallbackText,
  validateSlackBlocks,
} from './slack-api.mjs';
import { slackThreadKey } from './state-store.mjs';

export const SLACK_DESCRIPTOR = Object.freeze({
  key: 'slack',
  label: 'Slack',
  connectionLabel: ' Socket Mode 长连接',
  reactions: Object.freeze({
    processing: 'eyes',
    success: 'white_check_mark',
    error: 'x',
  }),
});

const LEAVE_THREAD_PATTERN = /^(?:\/(?:leave|mute)(?:\s+(?:thread|this\s+thread))?|leave(?:\s+this)?\s+thread|mute(?:\s+this)?\s+thread|stop\s+replying(?:\s+here)?|退下|退出(?:本?(?:线程|话题|讨论))?|离开(?:本?(?:线程|话题))?|静音(?:本?(?:线程|话题))?|别回了|不用回了|先退出吧|你可以退出了)[。！!.]*$/iu;

export function isLeaveThreadCommand(text) {
  return typeof text === 'string' && LEAVE_THREAD_PATTERN.test(text.trim());
}

function cleanText(value) {
  return typeof value === 'string' ? value.trim() : '';
}

function resolveThreadCoords(message) {
  let channelId = cleanText(message?.replyTarget?.channelId ?? message?.reactionTarget?.channelId ?? '');
  let threadTs = cleanText(message?.replyTarget?.threadTs ?? message?.threadTs ?? '');
  const convId = cleanText(message?.conversationId ?? '');
  if ((!channelId || !threadTs) && convId.includes(':')) {
    const idx = convId.indexOf(':');
    if (!channelId) channelId = cleanText(convId.slice(0, idx));
    if (!threadTs) threadTs = cleanText(convId.slice(idx + 1));
  }
  return { channelId, threadTs };
}

function createGateWrapper(realGate, cachedDecisions) {
  if (!realGate || typeof realGate.evaluateInbound !== 'function') return realGate;
  return new Proxy(realGate, {
    get(target, prop) {
      if (prop === 'evaluateInbound') {
        return async (params) => {
          const cacheKey = `${String(params?.senderId ?? '')}:${String(params?.chatType ?? '')}`;
          const queue = cachedDecisions.get(cacheKey);
          if (queue && queue.length > 0) {
            const cached = queue.shift();
            if (queue.length === 0) cachedDecisions.delete(cacheKey);
            return cached;
          }
          return target.evaluateInbound(params);
        };
      }
      const value = Reflect.get(target, prop, target);
      return typeof value === 'function' ? value.bind(target) : value;
    },
  });
}

export class SlackHarnessBridge extends TextHarnessBridge {
  #slackState;
  #slackBot;
  #slackStatus;
  #slackLogger;
  #rawAccessGate;
  #cachedGateDecisions = new Map();
  #localMutedThreads = new Set();
  #seenMessageTs = new Set();
  #localTasks = new Set();

  constructor(options) {
    const status = options.status ?? createTextBridgeStatus();
    const rawGate = options.accessGate ?? options.harness?.accessGate ?? null;
    const cachedDecisions = new Map();
    const wrappedGate = createGateWrapper(rawGate, cachedDecisions);
    super({
      descriptor: SLACK_DESCRIPTOR,
      ...options,
      status,
      ...(wrappedGate ? { accessGate: wrappedGate } : {}),
    });
    this.#slackState = options.state;
    this.#slackBot = options.bot;
    this.#slackStatus = status;
    this.#slackLogger = options.logger ?? console;
    this.#rawAccessGate = rawGate;
    this.#cachedGateDecisions = cachedDecisions;
  }

  isThreadMuted(channelId, threadTs) {
    const key = slackThreadKey(channelId, threadTs);
    if (!key) return false;
    if (typeof this.#slackState?.isThreadMuted === 'function') {
      return Boolean(this.#slackState.isThreadMuted(channelId, threadTs));
    }
    return this.#localMutedThreads.has(key);
  }

  async muteThread(channelId, threadTs, meta = {}) {
    const key = slackThreadKey(channelId, threadTs);
    if (!key) return null;
    if (typeof this.#slackState?.muteThread === 'function') {
      return this.#slackState.muteThread(channelId, threadTs, meta);
    }
    this.#localMutedThreads.add(key);
    return { key, channelId, threadTs, mutedAt: Date.now(), reason: meta?.reason ?? 'leave_thread' };
  }

  async unmuteThread(channelId, threadTs) {
    const key = slackThreadKey(channelId, threadTs);
    if (!key) return false;
    if (typeof this.#slackState?.unmuteThread === 'function') {
      return this.#slackState.unmuteThread(channelId, threadTs);
    }
    return this.#localMutedThreads.delete(key);
  }

  async sendCard(target, card, { text = '', fallbackText = '', leaveThread = false, signal } = {}) {
    const built = buildSlackCardBlocks(card, fallbackText || text);
    let result;
    if (typeof this.#slackBot.sendCard === 'function') {
      result = await this.#slackBot.sendCard(target, card, {
        text,
        fallbackText: built.text,
        signal,
      });
    } else {
      result = await this.#slackBot.sendText(target, built.text);
    }
    const { channelId, threadTs } = resolveThreadCoords({ replyTarget: target });
    let mutedThread = false;
    if (leaveThread && channelId && threadTs) {
      await this.muteThread(channelId, threadTs, { reason: 'leave_thread' });
      mutedThread = true;
    }
    return {
      ...(result && typeof result === 'object' ? result : {}),
      degraded: result?.degraded ?? !built.ok,
      ...(!built.ok && !result?.degradeReason ? { degradeReason: built.reason } : {}),
      ...(mutedThread ? { mutedThread: true, channelId, threadTs } : {}),
    };
  }

  async leaveThread(target, { text = '', card = null, signal } = {}) {
    const { channelId, threadTs } = resolveThreadCoords({ replyTarget: target });
    if (card) {
      return this.sendCard(target, card, { text, leaveThread: true, signal });
    }
    let result = null;
    if (cleanText(text)) {
      result = await this.#slackBot.sendText(target, text);
    }
    if (channelId && threadTs) {
      await this.muteThread(channelId, threadTs, { reason: 'leave_thread' });
    }
    return {
      ...(result && typeof result === 'object' ? result : {}),
      mutedThread: Boolean(channelId && threadTs),
      channelId,
      threadTs,
    };
  }

  #rememberMessageTs(tsKey) {
    if (!tsKey) return;
    this.#seenMessageTs.add(tsKey);
    if (this.#seenMessageTs.size > 1_000) {
      const oldest = this.#seenMessageTs.values().next().value;
      if (oldest !== undefined) this.#seenMessageTs.delete(oldest);
    }
  }

  async #evaluateGateOnce(message, { consume = false } = {}) {
    if (!this.#rawAccessGate || typeof this.#rawAccessGate.evaluateInbound !== 'function') {
      return { allowed: true, enforced: false };
    }
    const chatType = message.kind === 'direct' ? 'private' : 'group';
    const decision = await this.#rawAccessGate.evaluateInbound({
      senderId: cleanText(message.senderId),
      senderAlternateIds: message.senderAlternateId ? [message.senderAlternateId] : [],
      displayName: message.senderName ?? message.displayName,
      chatType,
      harness: undefined,
    });
    if (!consume && decision.allowed) {
      const cacheKey = `${cleanText(message.senderId)}:${chatType}`;
      const list = this.#cachedGateDecisions.get(cacheKey) ?? [];
      list.push(decision);
      this.#cachedGateDecisions.set(cacheKey, list);
    }
    return decision;
  }

  accept(message) {
    if (!message || typeof message !== 'object') return super.accept(message);
    const messageId = cleanText(message.messageId);
    const senderId = cleanText(message.senderId);
    const conversationId = cleanText(message.conversationId);
    if (!messageId || !senderId || !conversationId || message.senderIsBot === true) {
      return super.accept(message);
    }
    if (this.#slackState?.hasSeen?.(messageId)) {
      return Promise.resolve();
    }

    const msgTsChannel = cleanText(message.reactionTarget?.channelId ?? message.replyTarget?.channelId ?? '');
    const msgTs = cleanText(message.reactionTarget?.messageTs ?? '');
    const tsKey = msgTsChannel && msgTs ? `${msgTsChannel}:${msgTs}` : '';
    if (tsKey && this.#seenMessageTs.has(tsKey)) {
      return Promise.resolve();
    }

    const kind = message.kind === 'group' ? 'group' : 'direct';
    const { channelId, threadTs } = resolveThreadCoords(message);
    const isThreadScoped = Boolean(channelId && threadTs && (kind === 'group' || message.inThread));
    const hasExplicitMention = message.explicitMention !== undefined
      ? message.explicitMention === true
      : (kind === 'group' && message.addressed === true);
    const muted = isThreadScoped && this.isThreadMuted(channelId, threadTs);

    if (muted && !hasExplicitMention) {
      const task = (async () => {
        if (tsKey) this.#rememberMessageTs(tsKey);
        await this.#slackState?.markSeen?.(messageId).catch(() => undefined);
        this.#slackStatus.messagesRejected += 1;
        this.#slackStatus.lastRejectedAt = new Date().toISOString();
      })();
      this.#localTasks.add(task);
      void task.finally(() => this.#localTasks.delete(task));
      return task;
    }

    if (message.leaveThread === true && channelId && threadTs) {
      const task = (async () => {
        if (tsKey) this.#rememberMessageTs(tsKey);
        await this.muteThread(channelId, threadTs, { reason: 'leave_thread' });
      })();
      this.#localTasks.add(task);
      void task.finally(() => this.#localTasks.delete(task));
    }

    const convKey = `${kind}:${conversationId}`;
    const hasActiveSession = Boolean(this.#slackState?.sessionFor?.(convKey));
    const effectiveAddressed = kind === 'direct'
      ? true
      : (hasExplicitMention || (!muted && isThreadScoped && hasActiveSession));
    const normalizedMessage = {
      ...message,
      kind,
      conversationId,
      addressed: effectiveAddressed,
      ...(kind === 'group' && !hasExplicitMention && effectiveAddressed
        ? { requiresMention: false }
        : {}),
    };

    if (isThreadScoped && effectiveAddressed && isLeaveThreadCommand(normalizedMessage.content)) {
      const task = (async () => {
        if (tsKey) this.#rememberMessageTs(tsKey);
        const decision = await this.#evaluateGateOnce(normalizedMessage, { consume: true });
        if (!decision.allowed) {
          await this.#slackState?.markSeen?.(messageId).catch(() => undefined);
          this.#slackStatus.messagesRejected += 1;
          this.#slackStatus.lastRejectedAt = new Date().toISOString();
          if (decision.replyText && normalizedMessage.replyTarget) {
            await this.#slackBot.sendText(normalizedMessage.replyTarget, decision.replyText).catch(() => undefined);
          }
          return;
        }
        await this.#slackState?.markSeen?.(messageId).catch(() => undefined);
        this.#slackStatus.messagesReceived += 1;
        this.#slackStatus.lastMessageAt = new Date().toISOString();
        await this.muteThread(channelId, threadTs, { reason: 'user_request' });
        if (normalizedMessage.replyTarget) {
          await this.#slackBot.sendText(
            normalizedMessage.replyTarget,
            t('已退出当前话题。需要我再次参与时，请在该话题中 @我。'),
          );
          this.#slackStatus.messagesReplied += 1;
          this.#slackStatus.lastReplyAt = new Date().toISOString();
        }
      })().catch((error) => {
        if (tsKey) this.#seenMessageTs.delete(tsKey);
        this.#slackLogger.warn?.('[dsh-im:slack] leaveThread handling failed:', error);
      });
      this.#localTasks.add(task);
      void task.finally(() => this.#localTasks.delete(task));
      return task;
    }

    if (muted && hasExplicitMention) {
      const task = (async () => {
        if (tsKey) this.#rememberMessageTs(tsKey);
        const decision = await this.#evaluateGateOnce(normalizedMessage, { consume: false });
        if (!decision.allowed) {
          await this.#slackState?.markSeen?.(messageId).catch(() => undefined);
          this.#slackStatus.messagesRejected += 1;
          this.#slackStatus.lastRejectedAt = new Date().toISOString();
          if (decision.replyText && normalizedMessage.replyTarget) {
            await this.#slackBot.sendText(normalizedMessage.replyTarget, decision.replyText).catch(() => undefined);
          }
          return;
        }
        await this.unmuteThread(channelId, threadTs);
        return super.accept(normalizedMessage);
      })().catch((error) => {
        if (tsKey) this.#seenMessageTs.delete(tsKey);
        throw error;
      });
      this.#localTasks.add(task);
      void task.finally(() => this.#localTasks.delete(task));
      return task;
    }

    if (tsKey) this.#rememberMessageTs(tsKey);
    return super.accept(normalizedMessage);
  }

  async waitForIdle() {
    await Promise.allSettled([
      super.waitForIdle(),
      ...this.#localTasks,
    ]);
  }
}

export {
  buildSlackCardBlocks,
  createTextBridgeStatus as createSlackBridgeStatus,
  formatSlackCardFallbackText,
  validateSlackBlocks,
};
