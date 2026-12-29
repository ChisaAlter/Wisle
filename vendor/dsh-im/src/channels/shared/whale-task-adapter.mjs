/**
 * Channel-agnostic `/task` background task adapter for all 9 `dsh-im` channels.
 *
 * Enforces:
 * - Single-owner authorization and original-route checks before admission and delivery
 * - Per-channel `/task` enablement toggle in `im-routes.json`
 * - Strict 100KB per-file attachment staging under `$DSH_HOME/data/whale-task-inbound`
 * - Zero credential, arbitrary local path, or full MEMORY leakage
 * - Guarded delivery through `whaleTasks.registerChannel` with atomic `admit()`
 */
import crypto from 'node:crypto';
import path from 'node:path';
import {
  currentWhaleSessionResolution,
  resolveImChannelTaskEnabled,
  sharedWhaleSessionId,
} from './whale-session.mjs';
import { stageInboundFiles } from './inbound-file.mjs';

export const TASK_ATTACHMENT_MAX_BYTES = 100_000;

const hash = (value) => crypto.createHash('sha256').update(JSON.stringify(value)).digest('hex');

function cleanStr(value) {
  return typeof value === 'string' && value.trim() ? value.trim() : '';
}

/**
 * Parse natural or JSON `/task` control commands (`list`, `status`, `stop`, `resume`).
 * @param {string} rawText
 */
export function parseTaskControlCommand(rawText) {
  const body = String(rawText ?? '').slice('/task'.length).trim();
  if (!body) return null;
  if (body.startsWith('{')) {
    try {
      const parsed = JSON.parse(body);
      return parsed && typeof parsed === 'object' ? { json: true, command: parsed } : null;
    } catch {
      return null;
    }
  }
  if (/^(?:list|列表)$/iu.test(body)) return { json: false, command: { action: 'list' } };
  const match = /^(status|stop|resume|查询|查看|停止|取消|继续|恢复)\s+(\S+)$/iu.exec(body);
  if (!match) return null;
  const verb = match[1].toLowerCase();
  const action = ['stop', '停止', '取消'].includes(verb)
    ? 'stop'
    : (['resume', '继续', '恢复'].includes(verb) ? 'resume' : 'status');
  return { json: false, command: { action, taskId: match[2] } };
}

/**
 * Create a shared channel-agnostic `/task` adapter bound to a specific IM channel & account.
 *
 * @param {any} ctx
 * @param {{
 *   channel: string,
 *   channelLabel?: string,
 *   botId: string,
 *   incarnation: string,
 *   signal?: AbortSignal,
 *   accessGate?: any,
 *   isChannelActive: () => boolean,
 *   isSingleOwner: (actor: string) => boolean,
 *   resolvePreset?: () => string | null | undefined,
 *   sendGuarded: (route: any, effectId: string, text: string) => Promise<{ outcome: string, providerMessageIds?: string[] }>,
 *   resolveReferencedMessage?: (input: { rawEvent: any, route: any, actor: string, message: any }) => Promise<any>,
 *   home?: string,
 *   maxAttachmentBytes?: number,
 * }} options
 */
export function createSharedWhaleTaskAdapter(ctx, options) {
  const channel = cleanStr(options?.channel).toLowerCase();
  const channelLabel = cleanStr(options?.channelLabel) || channel;
  const botId = cleanStr(options?.botId);
  const incarnation = cleanStr(options?.incarnation);
  const signal = options?.signal;
  const accessGate = options?.accessGate ?? null;
  const isChannelActive = typeof options?.isChannelActive === 'function' ? options.isChannelActive : () => true;
  const isSingleOwner = typeof options?.isSingleOwner === 'function' ? options.isSingleOwner : () => false;
  const resolvePreset = typeof options?.resolvePreset === 'function' ? options.resolvePreset : () => null;
  const sendGuarded = options?.sendGuarded;
  const resolveReferencedMessage = typeof options?.resolveReferencedMessage === 'function'
    ? options.resolveReferencedMessage
    : null;
  const maxAttachmentBytes = Number.isFinite(options?.maxAttachmentBytes) && options.maxAttachmentBytes > 0
    ? Number(options.maxAttachmentBytes)
    : TASK_ATTACHMENT_MAX_BYTES;
  const resolveHome = () => (options?.home !== undefined ? options.home : process.env.DSH_HOME);
  const channelKey = `${channel}:${botId}`;

  let service = null;
  let dispose = null;
  let disposeGateSync = null;

  const currentRouteStatus = (route) => {
    if (!route || route.channel !== channel || route.botId !== botId || route.incarnation !== incarnation) {
      return 'revoked';
    }
    if (!isChannelActive()) return 'revoked';
    if (!isSingleOwner(route.actor)) return 'revoked';
    if (signal?.aborted) return 'offline';
    if (!resolveImChannelTaskEnabled({ home: resolveHome(), channel, accountId: botId })) {
      return 'revoked';
    }
    const preset = resolvePreset();
    if (preset && preset !== 'whale-girl' && preset !== 'dsh-bot') return 'revoked';
    try {
      service?.assertImRoute?.(route);
      const resolution = currentWhaleSessionResolution(preset ?? null, {
        home: resolveHome(),
        channel,
        accountId: botId,
      });
      if (!resolution.sessionId && resolution.targetKind !== 'group') return 'revoked';
    } catch {
      return 'revoked';
    }
    return 'ready';
  };

  const routeStatus = async (route) => {
    const syncStatus = currentRouteStatus(route);
    if (syncStatus !== 'ready') return syncStatus;
    const preset = resolvePreset();
    const session = await sharedWhaleSessionId(
      { agentPresetSettings: async () => ({ agentPreset: preset }) },
      { home: resolveHome(), channel, accountId: botId },
    );
    const resolution = currentWhaleSessionResolution(preset ?? null, {
      home: resolveHome(),
      channel,
      accountId: botId,
    });
    if (!session && resolution.targetKind !== 'group') return 'revoked';
    return currentRouteStatus(route);
  };

  const channelTransport = {
    status: routeStatus,
    async send(route, effectId, text, admit) {
      if (typeof admit !== 'function' || await routeStatus(route) !== 'ready') {
        throw Object.assign(new Error(`原 ${channelLabel} 渠道不可用，请重新连接渠道后重试。`), { knownUnsent: true });
      }
      // No await between final authorization and the provider dispatch.
      service?.assertImRoute?.(route);
      if (currentRouteStatus(route) !== 'ready') {
        throw Object.assign(new Error(`原 ${channelLabel} 渠道不可用，请重新连接渠道后重试。`), { knownUnsent: true });
      }
      admit();
      if (typeof sendGuarded !== 'function') {
        throw Object.assign(new Error(`渠道 ${channelLabel} 未配置后台任务发送方式，请检查渠道配置。`), { knownUnsent: true });
      }
      return sendGuarded(route, effectId, text);
    },
  };

  const syncPairedOwner = async (targetService) => {
    if (!targetService?.available || typeof targetService.setOwner !== 'function') return;
    const status = typeof accessGate?.gate?.publicStatus === 'function'
      ? accessGate.gate.publicStatus({ channel, botId })
      : null;
    if (!status?.owner) return;
    const currentOwnerId = typeof accessGate?.getOwnerPlatformUserId === 'function'
      ? accessGate.getOwnerPlatformUserId()
      : null;
    if (currentOwnerId && targetService.store?.owners?.get?.(channelKey)?.actor !== currentOwnerId) {
      await targetService.setOwner(channel === 'feishu' ? botId : channelKey, currentOwnerId).catch(() => undefined);
    }
  };

  const connect = () => {
    const current = typeof ctx?.get === 'function' ? ctx.get('whaleTasks') : ctx?.whaleTasks;
    if (current?.available && current !== service) {
      dispose?.();
      disposeGateSync?.();
      service = current;
      dispose = current.registerChannel(channelKey, channelTransport);
      void syncPairedOwner(current);
      if (typeof accessGate?.gate?.onOwnerChange === 'function') {
        disposeGateSync = accessGate.gate.onOwnerChange(async (change) => {
          if (change?.channel !== channel || change?.botId !== botId) return;
          const ownerKey = channel === 'feishu' ? botId : channelKey;
          if (change.action === 'approve' && change.platformUserId && typeof current.setOwner === 'function') {
            await current.setOwner(ownerKey, change.platformUserId);
          } else if (change.action === 'revoke' && typeof current.revokeOwner === 'function') {
            await current.revokeOwner(ownerKey);
          }
        });
      }
    }
  };

  connect();
  const off = typeof ctx?.on === 'function'
    ? ctx.on('internal/service', (name) => { if (name === 'whaleTasks') connect(); })
    : null;
  const readyOff = typeof ctx?.on === 'function' ? ctx.on('whale-tasks/ready', connect) : null;
  const close = () => {
    dispose?.();
    disposeGateSync?.();
    off?.();
    readyOff?.();
  };
  signal?.addEventListener?.('abort', close, { once: true });

  async function ensureOwnerSynced(actor) {
    if (accessGate && typeof accessGate.isOwner === 'function' && accessGate.isOwner(actor)) {
      const ownerKey = channel === 'feishu' ? botId : channelKey;
      const existingOwner = service.store?.owners?.get?.(channelKey) ?? service.store?.owners?.get?.(ownerKey);
      if (existingOwner?.actor !== actor && typeof service.setOwner === 'function') {
        await service.setOwner(ownerKey, actor);
      }
    }
  }

  function lookupOwnerRecord() {
    return service?.store?.owners?.get?.(channelKey)
      ?? (channel === 'feishu' ? service?.store?.owners?.get?.(`feishu:${botId}`) : null);
  }

  /**
   * Handle `/task <goal>` or `/task { ... }` background task submission.
   * @param {{ actor: string, chatId: string, messageId: string, message: any, harness: any, rawEvent?: any }} input
   */
  async function handle({ actor, chatId, messageId, message, harness, rawEvent = null }) {
    connect();
    const text = String(message?.content ?? '').trim();
    if (!/^\/task(?:\s|$)/u.test(text)) return null;
    if (!resolveImChannelTaskEnabled({ home: resolveHome(), channel, accountId: botId })) {
      return `当前 ${channelLabel} 渠道已关闭后台 /task 功能，请在桌面端设置开启。`;
    }
    if (!service?.available) return '后台任务服务不可用，未接收任务。请稍后重试。';
    if (!actor || !isSingleOwner(actor)) {
      return '当前用户不能提交后台任务。';
    }
    const resolvedSession = await sharedWhaleSessionId(harness, {
      home: resolveHome(),
      channel,
      accountId: botId,
    });
    const syncResolution = currentWhaleSessionResolution(resolvePreset() ?? null, {
      home: resolveHome(),
      channel,
      accountId: botId,
    });
    if (!resolvedSession && syncResolution.targetKind !== 'group') {
      return '当前机器人未关联共享会话，未接收任务。请在桌面端检查机器人设置。';
    }
    await ensureOwnerSynced(actor);
    const route = { channel, botId, incarnation, actor, chatId, messageId };
    if (await routeStatus(route) !== 'ready') return '当前消息渠道已失效，未接收任务。请重新连接渠道后重试。';
    const owner = lookupOwnerRecord();
    if (!owner || owner.actor !== actor) {
      return '请先在桌面端「设置 › 远程 › 消息渠道」完成当前机器人的授权用户配对。';
    }
    let staged;
    try {
      const rawBody = text.slice('/task'.length).trim();
      let command;
      if (rawBody.startsWith('{')) {
        command = JSON.parse(rawBody);
      } else {
        if (!rawBody) return '请写明要整理的目标，例如：/task 帮我整理这份会议纪要的行动项';
        command = { goal: rawBody, natural: true };
      }
      const eventId = `${channel}-${hash([botId, incarnation, messageId])}`;
      const prior = service.store.tasks.get(
        `task-${crypto.createHash('sha256').update(JSON.stringify([eventId])).digest('hex').slice(0, 32)}`,
      );
      if (prior) return `此消息已提交任务，无需重复提交。`;
      const home = resolveHome();
      let inputMessage = message;
      if (!message?.files?.length && resolveReferencedMessage) {
        const referenced = await resolveReferencedMessage({ rawEvent, route, actor, message });
        if (referenced) inputMessage = referenced;
      }
      inputMessage = {
        ...inputMessage,
        files: (inputMessage?.files ?? []).map((file) => ({
          ...file,
          load: async ({ signal: fileSignal } = {}) => {
            const value = await file.load({ signal: fileSignal, maxBytes: maxAttachmentBytes });
            if ((value?.length ?? 0) > maxAttachmentBytes) {
              throw new Error('附件超过单文件 100 KB 限制。');
            }
            return value;
          },
        })),
      };
      staged = await stageInboundFiles(inputMessage, {
        workspace: path.join(home, 'data', 'whale-task-inbound'),
        signal,
      });
      if (!staged?.files?.length) {
        return '请回复或附带文本文件并发送 /task 目标说明（不支持读取本地路径）。';
      }
      const selected = command.natural
        ? staged.files.map((file) => file.name)
        : command.files;
      if (!Array.isArray(selected) || !selected.length) {
        return '请指定本条消息附带的文件名。';
      }
      const files = selected.map((name) => {
        const file = staged.files.find((f) => f.name === name);
        if (!file) throw new Error('指定的文件不在本条消息的附件中。');
        return path.join(home, 'data', 'whale-task-inbound', file.path);
      });
      const normalizedCommand = command.natural
        ? { goal: command.goal, files }
        : { ...command, files };
      const origin = {
        eventId,
        kind: 'im',
        rpcId: eventId,
        messageId: `im-${hash(eventId)}`,
        sessionId: service.scope.get().sessionId,
        actor,
        route,
        files,
        text: `/task ${JSON.stringify(normalizedCommand)}`,
      };
      await service.recordInbound(origin, text);
      const task = await service.accept(origin);
      service.schedule(task.id);
      return `已接收任务 ${task.id}，正在后台整理，完成后将回到本${channelLabel}会话。\n可发送 /task status ${task.id} 查看进度，或 /task stop ${task.id} 停止。`;
    } catch {
      return `未能接收后台任务，请稍后重试。`;
    } finally {
      await staged?.cleanup();
    }
  }

  /**
   * Handle `/task list|status|stop|resume` control commands.
   * @param {{ actor: string, chatId: string, messageId: string, message: any }} input
   */
  async function command({ actor, chatId, messageId, message }) {
    connect();
    const text = String(message?.content ?? '').trim();
    const parsed = /^\/task(?:\s|$)/u.test(text) ? parseTaskControlCommand(text) : null;
    if (!parsed?.command?.action) return null;
    const cmd = parsed.command;
    if (
      parsed.json
      && (!['status', 'stop', 'resume'].includes(cmd.action)
        || Object.keys(cmd).some((key) => !['action', 'taskId'].includes(key)))
    ) {
      return '仅支持 status、stop、resume 操作，不接受模型或资料修改。';
    }
    if (!service?.available || !actor) return '后台任务服务不可用，请稍后重试。';
    await ensureOwnerSynced(actor);
    if (cmd.action === 'list') {
      if (!isSingleOwner(actor)) return '当前用户不能查询后台任务。';
      const own = service.list()
        .filter((task) => task.origin?.actor === actor
          && task.origin?.route?.channel === channel
          && task.origin?.route?.botId === botId
          && task.origin?.route?.incarnation === incarnation)
        .slice(0, 10);
      if (!own.length) return '当前会话暂无后台资料整理任务。';
      return own.map((task) => `- ${task.id} [${task.state}] ${task.goal}`).join('\n');
    }
    let sendingStatus = false;
    try {
      const task = service.store.get(cmd.taskId);
      const route = task.origin.route;
      const validate = () => {
        if (
          task.origin.actor !== actor
          || route?.channel !== channel
          || route?.botId !== botId
          || route?.chatId !== chatId
          || route?.incarnation !== incarnation
          || !isSingleOwner(actor)
          || currentRouteStatus(route) !== 'ready'
        ) {
          throw new Error('任务授权或原会话已失效，请在桌面端查看。');
        }
      };
      validate();
      if (await routeStatus(route) !== 'ready') throw new Error('当前渠道不可用，无法继续后台任务。请重新连接渠道后重试。');
      validate();
      const eventId = `${channel}-control-${hash([botId, incarnation, messageId])}`;
      const control = service.grantControl(task.id, cmd.action, { actor, eventId, messageId }, validate);
      if (cmd.action === 'stop') {
        await service.stop(task.id, 'user', control);
        return `已停止 ${task.id}，历史保留。`;
      }
      if (cmd.action === 'resume') {
        await service.resume(task.id, control);
        return `已恢复任务 ${task.id}。`;
      }
      // Task data never enters the ordinary bridge sender: it uses the same guarded boundary.
      sendingStatus = true;
      const receipt = await channelTransport.send(
        route,
        eventId,
        JSON.stringify(service.view(task)),
        () => service.assertControl(task.id, 'status', control),
      );
      return { taskReplySent: receipt.outcome === 'sent' };
    } catch (error) {
      if (sendingStatus && error?.knownUnsent !== true) {
        return '任务查询发送结果未确认，请先检查原会话或在桌面查看。';
      }
      return '后台任务授权或原会话不可用，请在桌面查看；未返回任务内容。';
    }
  }

  return {
    channel: channelTransport,
    handle,
    command,
    routeStatus,
    currentRouteStatus,
    close,
  };
}
