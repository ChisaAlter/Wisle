// Bot Connectors panel & settings subpage:
// Displays all 9 dsh-im channels (Feishu / Slack / Telegram / Discord / DingTalk / WeCom / QQ / Weixin / WhatsApp),
// schema v2 single-channel -> Bot or Group Room route bindings, card capability badges, per-channel /task toggles,
// docked Plan-Gate Card Preview, and local inbound Webhooks with full URL & HMAC-SHA256 status.

import { useCallback, useEffect, useMemo, useState } from 'react';
import {
  BOT_IM_CHANNELS,
  BOT_WEBHOOK_MAX_SKEW_SEC,
  BOT_WEBHOOK_RATE_LIMIT_PER_MIN,
} from '../../shared/bot-types.js';
import { botsStore, useBotsLocale, useBotsState } from '../store/bots-store';
import {
  RPC_METHODS,
  callBotRpc,
  getBotsApiBase,
  setConnectorChannelRoute,
  setConnectorChannelTaskEnabled,
  type BotRecord,
} from '../store/rpc';
import { BotChevron, BotDisclosure } from './BotDisclosure';
import {
  IconCopy,
  IconPlug,
  IconPlus,
  IconRefresh,
  IconShield,
  IconTrash,
} from './Icons';
import { SettingsSelect, Switch } from './Primitives';

export interface BotConnectorsTabProps {
  bot: BotRecord;
  embedded?: boolean;
}

type CardCapability = 'interactive_card' | 'command_fallback';
type RouteTargetKind = 'bot' | 'group';

interface RouteEntryState {
  targetKind: RouteTargetKind;
  botId: string | null;
  groupId: string | null;
  threadId: string | null;
  tasksEnabled: boolean;
}

interface ImChannelInfo {
  kind: string;
  configured: boolean;
  enabled: boolean;
  label: string;
  bound: boolean;
  targetKind: RouteTargetKind;
  routeTargetKind?: RouteTargetKind;
  routeBotId?: string | null;
  routeGroupId?: string | null;
  routeGroupName?: string | null;
  routeThreadId?: string | null;
  tasksEnabled: boolean;
  cardCapability: CardCapability;
}

interface WebhookInfo {
  id: string;
  name: string;
  enabled: boolean;
  path: string;
  url?: string;
  hasSecret: boolean;
  hmacRequired?: boolean;
  createdAt?: number | null;
}

interface ConnectorsPayload {
  botId?: string;
  imDefault?: boolean;
  imChannels?: Partial<ImChannelInfo>[];
  routes?: Record<string, string | null>;
  routeEntries?: Record<string, Partial<RouteEntryState>>;
  webhooks?: WebhookInfo[];
}

const CHANNEL_LABELS: Record<string, { zh: string; en: string }> = {
  feishu: { zh: '飞书 (Feishu)', en: 'Feishu' },
  wecom: { zh: '企业微信 (WeCom)', en: 'WeCom' },
  dingtalk: { zh: '钉钉 (DingTalk)', en: 'DingTalk' },
  telegram: { zh: 'Telegram', en: 'Telegram' },
  discord: { zh: 'Discord', en: 'Discord' },
  slack: { zh: 'Slack', en: 'Slack' },
  qq: { zh: 'QQ 频道 / 机器人', en: 'QQ' },
  weixin: { zh: '微信 (Weixin)', en: 'Weixin' },
  whatsapp: { zh: 'WhatsApp', en: 'WhatsApp' },
};

const INTERACTIVE_CARD_CHANNELS = new Set(['feishu', 'slack', 'telegram', 'discord']);

function defaultCapabilityForChannel(kind: string): CardCapability {
  return INTERACTIVE_CARD_CHANNELS.has(kind) ? 'interactive_card' : 'command_fallback';
}

function buildWebhookDisplayUrl(hook: WebhookInfo): string {
  if (hook.url) {
    return hook.url;
  }
  const base = getBotsApiBase();
  const origin = base || (typeof window !== 'undefined' && window.location?.origin && window.location.origin !== 'null'
    ? window.location.origin
    : '');
  const pathStr = hook.path || `/dsh-bots/webhooks/${hook.id}`;
  return origin && pathStr.startsWith('/') ? `${origin}${pathStr}` : pathStr;
}

export function BotConnectorsTab({ bot, embedded = false }: BotConnectorsTabProps) {
  const { locale } = useBotsLocale();
  const zh = locale === 'zh-CN';
  const allBots = useBotsState((state) => state.bots);
  const allGroups = useBotsState((state) => state.groups);
  const [data, setData] = useState<ConnectorsPayload | null>(null);
  const [webhooks, setWebhooks] = useState<WebhookInfo[]>([]);
  const [routeEntries, setRouteEntries] = useState<Record<string, RouteEntryState>>({});
  const [previewChannelKind, setPreviewChannelKind] = useState<string>('feishu');
  const [loading, setLoading] = useState(false);
  const [saving, setSaving] = useState(false);
  const [addingHook, setAddingHook] = useState(false);
  const [hookName, setHookName] = useState('');
  const [hookSecret, setHookSecret] = useState('');
  const [hmacGuideOpen, setHmacGuideOpen] = useState(false);

  const load = useCallback(async () => {
    setLoading(true);
    try {
      const [connRes, hookRes] = await Promise.allSettled([
        callBotRpc<ConnectorsPayload>('bots.connectors.list', { botId: bot.id }),
        callBotRpc<WebhookInfo[] | { webhooks?: WebhookInfo[] }>(RPC_METHODS.CONNECTORS_WEBHOOK_LIST, { botId: bot.id }),
      ]);
      if (connRes.status === 'fulfilled' && connRes.value && typeof connRes.value === 'object') {
        const payload = connRes.value;
        setData(payload);
        const nextEntries: Record<string, RouteEntryState> = {};

        for (const kind of BOT_IM_CHANNELS) {
          const legacyBotId = payload.routes && typeof payload.routes[kind] === 'string' && payload.routes[kind]
            ? payload.routes[kind]
            : null;
          const entry = payload.routeEntries?.[kind];
          const chInfo = (payload.imChannels ?? []).find((c) => c?.kind === kind);
          const groupId = chInfo?.routeGroupId || entry?.groupId || null;
          const targetKind: RouteTargetKind = (chInfo?.targetKind === 'group' || entry?.targetKind === 'group' || Boolean(groupId))
            ? 'group'
            : 'bot';
          const botId = targetKind === 'bot'
            ? (chInfo?.routeBotId || entry?.botId || legacyBotId || (chInfo?.bound ? bot.id : null))
            : null;
          nextEntries[kind] = {
            targetKind,
            botId,
            groupId: targetKind === 'group' ? groupId : null,
            threadId: chInfo?.routeThreadId || entry?.threadId || null,
            tasksEnabled: chInfo?.tasksEnabled !== undefined
              ? Boolean(chInfo.tasksEnabled)
              : (entry?.tasksEnabled !== undefined ? Boolean(entry.tasksEnabled) : true),
          };
        }
        setRouteEntries(nextEntries);
        if (hookRes.status !== 'fulfilled') {
          setWebhooks(Array.isArray(payload.webhooks) ? payload.webhooks : []);
        }
      }
      if (hookRes.status === 'fulfilled') {
        const val = hookRes.value;
        const list = Array.isArray(val) ? val : (Array.isArray(val?.webhooks) ? val.webhooks : []);
        if (list.length > 0 || connRes.status !== 'fulfilled' || !(connRes.value?.webhooks?.length)) {
          setWebhooks(list);
        } else if (connRes.status === 'fulfilled' && Array.isArray(connRes.value?.webhooks)) {
          setWebhooks(connRes.value.webhooks);
        }
      }
    } catch (err) {
      botsStore.pushToast({
        message: err instanceof Error ? err.message : String(err),
        tone: 'error',
      });
    } finally {
      setLoading(false);
    }
  }, [bot.id]);

  useEffect(() => {
    void load();
  }, [load]);

  const channels = useMemo<ImChannelInfo[]>(() => {
    const byKind = new Map<string, Partial<ImChannelInfo>>();
    for (const ch of data?.imChannels ?? []) {
      if (ch && typeof ch.kind === 'string') {
        byKind.set(ch.kind, ch);
      }
    }
    const groupNameById = new Map(allGroups.map((g) => [g.id, g.name]));
    return BOT_IM_CHANNELS.map((kind) => {
      const existing = byKind.get(kind);
      const local = routeEntries[kind];
      const labelMeta = CHANNEL_LABELS[kind] ?? { zh: kind, en: kind };
      const targetKind: RouteTargetKind = local?.targetKind
        ?? (existing?.targetKind === 'group' ? 'group' : 'bot');
      const routeBotId = targetKind === 'bot'
        ? (local?.botId ?? existing?.routeBotId ?? (existing?.bound ? bot.id : null))
        : null;
      const routeGroupId = targetKind === 'group'
        ? (local?.groupId ?? existing?.routeGroupId ?? null)
        : null;
      const cardCapability: CardCapability = existing?.cardCapability === 'interactive_card' || existing?.cardCapability === 'command_fallback'
        ? existing.cardCapability
        : defaultCapabilityForChannel(kind);
      const tasksEnabled = local?.tasksEnabled !== undefined
        ? local.tasksEnabled
        : (existing?.tasksEnabled !== undefined ? Boolean(existing.tasksEnabled) : true);
      return {
        kind,
        configured: Boolean(existing?.configured),
        enabled: Boolean(existing?.enabled),
        label: zh ? labelMeta.zh : (existing?.label || labelMeta.en),
        bound: targetKind === 'bot' ? (routeBotId === bot.id || Boolean(existing?.bound)) : false,
        targetKind,
        routeBotId: routeBotId || null,
        routeGroupId: routeGroupId || null,
        routeGroupName: routeGroupId ? (groupNameById.get(routeGroupId) ?? existing?.routeGroupName ?? routeGroupId) : null,
        routeThreadId: local?.threadId ?? existing?.routeThreadId ?? null,
        tasksEnabled,
        cardCapability,
      };
    });
  }, [allGroups, bot.id, data?.imChannels, routeEntries, zh]);

  const previewChannel = useMemo(() => {
    return channels.find((c) => c.kind === previewChannelKind)
      ?? channels.find((c) => c.targetKind === 'group')
      ?? channels[0];
  }, [channels, previewChannelKind]);

  const updatePatch = async (patch: Record<string, unknown>) => {
    setSaving(true);
    try {
      const next = await callBotRpc<ConnectorsPayload>('bots.connectors.update', {
        botId: bot.id,
        ...patch,
      });
      if (next && typeof next === 'object') {
        setData(next);
        if (Array.isArray(next.webhooks)) {
          setWebhooks(next.webhooks);
        }
      }
    } catch (err) {
      botsStore.pushToast({
        message: err instanceof Error ? err.message : String(err),
        tone: 'error',
      });
    } finally {
      setSaving(false);
    }
  };

  const handleSwitchTargetKind = async (channel: string, nextKind: RouteTargetKind) => {
    setPreviewChannelKind(channel);
    const current = routeEntries[channel] ?? {
      targetKind: 'bot',
      botId: null,
      groupId: null,
      threadId: null,
      tasksEnabled: true,
    };
    if (current.targetKind === nextKind) return;

    const prev = routeEntries;
    const defaultGroupId = nextKind === 'group' ? (current.groupId || allGroups[0]?.id || null) : null;
    const defaultBotId = nextKind === 'bot' ? (current.botId || bot.id || null) : null;

    setRouteEntries((cur) => ({
      ...cur,
      [channel]: {
        ...current,
        targetKind: nextKind,
        botId: defaultBotId,
        groupId: defaultGroupId,
      },
    }));

    if (nextKind === 'group' && !defaultGroupId) {
      return;
    }

    setSaving(true);
    try {
      await setConnectorChannelRoute({
        channel,
        targetKind: nextKind,
        botId: defaultBotId,
        groupId: defaultGroupId,
        tasksEnabled: current.tasksEnabled,
      });
      void load();
    } catch (err) {
      setRouteEntries(prev);
      botsStore.pushToast({
        message: err instanceof Error ? err.message : String(err),
        tone: 'error',
      });
    } finally {
      setSaving(false);
    }
  };

  const handleSetRouteTarget = async (channel: string, targetKind: RouteTargetKind, nextTargetId: string) => {
    setPreviewChannelKind(channel);
    const current = routeEntries[channel] ?? {
      targetKind,
      botId: null,
      groupId: null,
      threadId: null,
      tasksEnabled: true,
    };
    const prev = routeEntries;
    const nextEntry: RouteEntryState = targetKind === 'group'
      ? {
          ...current,
          targetKind: nextTargetId ? 'group' : 'bot',
          botId: null,
          groupId: nextTargetId || null,
        }
      : {
          ...current,
          targetKind: 'bot',
          botId: nextTargetId || null,
          groupId: null,
        };

    setRouteEntries((cur) => ({ ...cur, [channel]: nextEntry }));
    setSaving(true);
    try {
      await setConnectorChannelRoute({
        channel,
        targetKind: nextEntry.targetKind,
        botId: nextEntry.botId,
        groupId: nextEntry.groupId,
        tasksEnabled: nextEntry.tasksEnabled,
      });
      void load();
    } catch (err) {
      setRouteEntries(prev);
      botsStore.pushToast({
        message: err instanceof Error ? err.message : String(err),
        tone: 'error',
      });
    } finally {
      setSaving(false);
    }
  };

  const handleToggleTasksEnabled = async (channel: string, enabled: boolean) => {
    setPreviewChannelKind(channel);
    const prev = routeEntries;
    setRouteEntries((cur) => {
      const existing = cur[channel] ?? {
        targetKind: 'bot',
        botId: null,
        groupId: null,
        threadId: null,
        tasksEnabled: true,
      };
      return {
        ...cur,
        [channel]: { ...existing, tasksEnabled: enabled },
      };
    });
    setSaving(true);
    try {
      await setConnectorChannelTaskEnabled({ channel, enabled });
      void load();
    } catch (err) {
      setRouteEntries(prev);
      botsStore.pushToast({
        message: err instanceof Error ? err.message : String(err),
        tone: 'error',
      });
    } finally {
      setSaving(false);
    }
  };

  const handleAddWebhook = async () => {
    const trimmed = hookName.trim();
    if (!trimmed) {
      return;
    }
    setSaving(true);
    try {
      await callBotRpc(RPC_METHODS.CONNECTORS_WEBHOOK_CREATE, {
        botId: bot.id,
        name: trimmed,
        ...(hookSecret.trim() ? { secret: hookSecret.trim() } : {}),
      });
      setHookName('');
      setHookSecret('');
      setAddingHook(false);
      await load();
    } catch {
      const nextHooks = [
        ...webhooks.map((w) => ({ id: w.id, name: w.name, enabled: w.enabled, createdAt: w.createdAt })),
        { name: trimmed, enabled: true, ...(hookSecret.trim() ? { secret: hookSecret.trim() } : {}) },
      ];
      await updatePatch({ webhooks: nextHooks });
      setHookName('');
      setHookSecret('');
      setAddingHook(false);
    } finally {
      setSaving(false);
    }
  };

  const handleRemoveWebhook = async (id: string) => {
    setSaving(true);
    try {
      await callBotRpc(RPC_METHODS.CONNECTORS_WEBHOOK_DELETE, { botId: bot.id, webhookId: id, id });
      await load();
    } catch {
      const nextHooks = webhooks
        .filter((w) => w.id !== id)
        .map((w) => ({ id: w.id, name: w.name, enabled: w.enabled, createdAt: w.createdAt }));
      await updatePatch({ webhooks: nextHooks });
    } finally {
      setSaving(false);
    }
  };

  const handleToggleWebhook = async (id: string, enabled: boolean) => {
    const nextHooks = webhooks.map((w) => ({
      id: w.id,
      name: w.name,
      enabled: w.id === id ? enabled : w.enabled,
      createdAt: w.createdAt,
    }));
    await updatePatch({ webhooks: nextHooks });
  };

  const previewIsInteractive = previewChannel?.cardCapability === 'interactive_card';

  const content = (
    <div className="dsh-bots-connectors-layout" data-dsh-bots-connectors={bot.id}>
      <div className="dsh-bots-connectors-main">
        <div className="dsh-bots-psection">
          <div className="dsh-bots-section-head">
            <span className="dsh-bots-section-title">
              <IconPlug size={13} />
              <span>{zh ? `IM 渠道路由 (${channels.length} 渠道)` : `IM Channels (${channels.length})`}</span>
            </span>
            <button
              type="button"
              className="dsh-bots-pbtn dsh-bots-pbtn-xs dsh-bots-pbtn-icon"
              onClick={() => void load()}
              title={zh ? '刷新状态' : 'Refresh'}
            >
              <IconRefresh size={12} />
            </button>
          </div>

          <div className="dsh-bots-settings-row">
            <div style={{ flex: 1, minWidth: 0 }}>
              <div style={{ fontWeight: 500, fontSize: 13 }}>
                {zh ? '作为默认 IM 接待队友' : 'Default IM routing bot'}
              </div>
              <div className="dsh-bots-muted">
                {zh
                  ? '未单独绑定 Bot 或群聊室路由的渠道消息将自动回退到此队友；通道凭据请在「设置 › 远程 › 消息渠道」配置。'
                  : 'Unassigned IM messages fall back to this bot. Configure channel credentials in Settings › Remote › Channels.'}
              </div>
            </div>
            <Switch
              checked={Boolean(data?.imDefault)}
              label={zh ? '设为全局 IM 默认入口队友' : 'Global IM default bot'}
              disabled={saving || loading}
              onChange={() => void updatePatch({ imDefault: !data?.imDefault })}
            />
          </div>

          <div className="dsh-bots-pcard" style={{ padding: 0, overflow: 'hidden' }}>
            {channels.map((ch) => {
              const isGroup = ch.targetKind === 'group';
              const isInteractive = ch.cardCapability === 'interactive_card';
              const selectOptions = isGroup
                ? [
                    { id: '', label: zh ? '选择群聊室...' : 'Select Group Room...' },
                    ...allGroups.map((group) => {
                      const isCoordinator = typeof group.replyMode === 'object'
                        ? group.replyMode?.kind === 'coordinator'
                        : group.replyMode === 'coordinator';
                      return {
                        id: group.id,
                        label: isCoordinator
                          ? `${group.name} (${zh ? '群聊 · Plan-Gate' : 'Group · Plan-Gate'})`
                          : `${group.name} (${zh ? '群聊' : 'Group'})`,
                      };
                    }),
                  ]
                : [
                    { id: '', label: zh ? '默认回退' : 'Default fallback' },
                    ...allBots.map((candidate) => ({ id: candidate.id, label: candidate.name })),
                  ];
              return (
                <div
                  key={ch.kind}
                  className="dsh-bots-channel-row"
                  data-dsh-bots-channel={ch.kind}
                  data-dsh-bots-channel-target-kind={ch.targetKind}
                  data-dsh-bots-channel-capability={ch.cardCapability}
                  onClick={() => setPreviewChannelKind(ch.kind)}
                >
                  <div className="dsh-bots-channel-meta">
                    <span style={{ fontWeight: 500 }}>{ch.label}</span>
                    <span className={`dsh-bots-badge ${ch.configured ? 'dsh-bots-badge-success' : ''}`}>
                      {ch.configured ? (zh ? '已配置' : 'Configured') : (zh ? '未配置' : 'Not configured')}
                    </span>
                  </div>

                  <div className="dsh-bots-channel-controls">
                    <div
                      className="dsh-bots-segmented"
                      role="group"
                      aria-label={zh ? `${ch.label} 路由目标类型` : `${ch.label} route target type`}
                    >
                      <button
                        type="button"
                        className={`dsh-bots-segmented-btn ${!isGroup ? 'is-active' : ''}`}
                        aria-pressed={!isGroup}
                        disabled={saving}
                        onClick={(e) => {
                          e.stopPropagation();
                          void handleSwitchTargetKind(ch.kind, 'bot');
                        }}
                      >
                        {zh ? 'Bot' : 'Bot'}
                      </button>
                      <button
                        type="button"
                        className={`dsh-bots-segmented-btn ${isGroup ? 'is-active' : ''}`}
                        aria-pressed={isGroup}
                        disabled={saving || allGroups.length === 0}
                        title={allGroups.length === 0 ? (zh ? '请先创建群聊室' : 'Create a Group Room first') : undefined}
                        onClick={(e) => {
                          e.stopPropagation();
                          void handleSwitchTargetKind(ch.kind, 'group');
                        }}
                      >
                        {zh ? '群聊室' : 'Group Room'}
                      </button>
                    </div>

                    <SettingsSelect
                      data-dsh-bots-channel-route={ch.kind}
                      aria-label={zh ? `${ch.label} 路由目标` : `${ch.label} route target`}
                      variant="inline"
                      size="sm"
                      align="end"
                      fallbackClassName="dsh-bots-pselect dsh-bots-route-select"
                      value={isGroup ? (ch.routeGroupId ?? '') : (ch.routeBotId ?? '')}
                      disabled={saving}
                      options={selectOptions}
                      onChange={(next) => void handleSetRouteTarget(ch.kind, ch.targetKind, next)}
                    />

                    <span className={`dsh-bots-badge ${isInteractive ? 'dsh-bots-badge-accent' : ''}`}>
                      {isInteractive
                        ? (zh ? '交互卡片' : 'Interactive Card')
                        : (zh ? '指令回退' : 'Command Fallback')}
                    </span>

                    <div
                      className="dsh-bots-task-toggle"
                      data-dsh-bots-channel-tasks={ch.kind}
                      onClick={(e) => e.stopPropagation()}
                    >
                      <span>/task</span>
                      <Switch
                        checked={ch.tasksEnabled}
                        label={zh ? `${ch.label} 启用 /task 后台任务` : `Enable /task background runs for ${ch.label}`}
                        disabled={saving}
                        onChange={() => void handleToggleTasksEnabled(ch.kind, !ch.tasksEnabled)}
                      />
                    </div>
                  </div>
                </div>
              );
            })}
          </div>
        </div>

        <div className="dsh-bots-psection">
          <div className="dsh-bots-section-head">
            <span className="dsh-bots-section-title">
              <IconShield size={13} />
              <span>{zh ? '本地入站 Webhooks (HMAC)' : 'Local Webhooks (HMAC)'}</span>
            </span>
            <button
              type="button"
              className="dsh-bots-pbtn dsh-bots-pbtn-xs"
              onClick={() => setAddingHook((prev) => !prev)}
            >
              <IconPlus size={11} />
              <span>{zh ? '新增 Webhook' : 'Add webhook'}</span>
            </button>
          </div>

          <div className="dsh-bots-pcard">
            <button
              type="button"
              className="dsh-bots-item-group-btn"
              onClick={() => setHmacGuideOpen((prev) => !prev)}
            >
              <BotChevron open={hmacGuideOpen} size={12} />
              <span>{zh ? 'HMAC-SHA256 验签与防重放说明' : 'HMAC-SHA256 signing & replay policy'}</span>
              <span className="dsh-bots-badge dsh-bots-badge-accent">
                ±{BOT_WEBHOOK_MAX_SKEW_SEC}s · {BOT_WEBHOOK_RATE_LIMIT_PER_MIN}/min
              </span>
            </button>
            <BotDisclosure open={hmacGuideOpen}>
              <div className="dsh-bots-muted" style={{ marginTop: 4, lineHeight: '19px' }}>
                {zh
                  ? '入站请求须携带 x-whale-timestamp（±300s 时间窗）、x-whale-signature（HMAC-SHA256(secret, ts + "." + rawBody)）与 x-whale-event-id（24 小时幂等去重）。'
                  : 'Inbound requests require x-whale-timestamp (±300s), x-whale-signature (HMAC-SHA256 of ts + "." + rawBody), and x-whale-event-id for 24h idempotency.'}
              </div>
            </BotDisclosure>
          </div>

          {addingHook && (
            <div className="dsh-bots-pcard">
              <input
                type="text"
                className="dsh-bots-pinput"
                placeholder={zh ? 'Webhook 名称（如 CI 报警）' : 'Webhook name'}
                value={hookName}
                onChange={(e) => setHookName(e.target.value)}
              />
              <input
                type="password"
                className="dsh-bots-pinput"
                placeholder={zh ? 'HMAC 签名密钥 Secret（留空将自动生成）' : 'HMAC secret (auto-generated if blank)'}
                value={hookSecret}
                onChange={(e) => setHookSecret(e.target.value)}
              />
              <div style={{ display: 'flex', justifyContent: 'flex-end', gap: 6 }}>
                <button type="button" className="dsh-bots-pbtn dsh-bots-pbtn-xs" onClick={() => setAddingHook(false)}>
                  {zh ? '取消' : 'Cancel'}
                </button>
                <button
                  type="button"
                  className="dsh-bots-pbtn dsh-bots-pbtn-xs dsh-bots-pbtn-primary"
                  disabled={!hookName.trim() || saving}
                  onClick={() => void handleAddWebhook()}
                >
                  {zh ? '创建' : 'Create'}
                </button>
              </div>
            </div>
          )}

          {webhooks.length === 0 ? (
            <div className="dsh-bots-empty">
              {zh ? '尚未配置本地 Webhook。创建后可接收签名外部事件触发机器人处理。' : 'No local webhooks configured yet.'}
            </div>
          ) : (
            webhooks.map((hook) => {
              const fullUrl = buildWebhookDisplayUrl(hook);
              return (
                <div key={hook.id} className="dsh-bots-pcard" data-dsh-bots-webhook={hook.id}>
                  <div className="dsh-bots-row">
                    <div className="dsh-bots-row-left" style={{ flexWrap: 'wrap' }}>
                      <span style={{ fontWeight: 600 }}>{hook.name}</span>
                      <span className={`dsh-bots-badge ${hook.hasSecret ? 'dsh-bots-badge-success' : 'dsh-bots-badge-warn'}`}>
                        <IconShield size={10} />
                        <span>{hook.hasSecret ? (zh ? 'HMAC 已签名' : 'HMAC signed') : (zh ? '未设密钥' : 'No secret')}</span>
                      </span>
                    </div>
                    <div style={{ display: 'inline-flex', alignItems: 'center', gap: 6 }}>
                      <Switch
                        checked={hook.enabled}
                        label={hook.name}
                        onChange={() => void handleToggleWebhook(hook.id, !hook.enabled)}
                      />
                      <button
                        type="button"
                        className="dsh-bots-pbtn dsh-bots-pbtn-xs dsh-bots-pbtn-icon"
                        title={zh ? '复制 Webhook URL' : 'Copy webhook URL'}
                        onClick={() => {
                          void botsStore.copyToClipboard(fullUrl).then((ok) => {
                            botsStore.pushToast({
                              message: ok ? (zh ? '已复制 Webhook URL' : 'Copied webhook URL') : (zh ? '复制失败' : 'Copy failed'),
                              tone: ok ? 'success' : 'error',
                            });
                          });
                        }}
                      >
                        <IconCopy size={12} />
                      </button>
                      <button
                        type="button"
                        className="dsh-bots-pbtn dsh-bots-pbtn-xs dsh-bots-pbtn-icon dsh-bots-pbtn-danger"
                        title={zh ? '删除' : 'Delete'}
                        onClick={() => void handleRemoveWebhook(hook.id)}
                      >
                        <IconTrash size={12} />
                      </button>
                    </div>
                  </div>
                  <div className="dsh-bots-muted dsh-bots-tsv-mono" style={{ wordBreak: 'break-all' }}>
                    POST {fullUrl}
                  </div>
                </div>
              );
            })
          )}
        </div>
      </div>

      {previewChannel && (
        <aside
          className="dsh-bots-plangate-preview"
          data-dsh-bots-plangate-preview={previewChannel.kind}
          aria-label={zh ? 'Plan-Gate 卡片预览' : 'Plan-Gate Card Preview'}
        >
          <div className="dsh-bots-plangate-preview-head">
            <span>{zh ? 'Plan-Gate 卡片预览' : 'Plan-Gate Card Preview'}</span>
            <span className={`dsh-bots-badge ${previewIsInteractive ? 'dsh-bots-badge-accent' : ''}`}>
              {previewChannel.label}
            </span>
          </div>
          <div className="dsh-bots-plangate-preview-body">
            <div className="dsh-bots-plangate-card">
              <div className="dsh-bots-plangate-card-title">
                {zh ? 'Coordinator 计划：发布 v2.4' : 'Coordinator Plan: Release v2.4'}
              </div>
              <ol className="dsh-bots-plangate-steps">
                <li className="dsh-bots-plangate-step">
                  <span className="dsh-bots-plangate-step-num">1.</span>
                  <span>
                    <strong className="dsh-bots-group-mention">@Research</strong>{' '}
                    {zh ? '核对变更日志与发布说明' : 'Verify changelog and release notes'}
                  </span>
                </li>
                <li className="dsh-bots-plangate-step">
                  <span className="dsh-bots-plangate-step-num">2.</span>
                  <span>
                    <strong className="dsh-bots-group-mention">@Coder</strong>{' '}
                    {zh ? '运行集成测试套件' : 'Run integration test suite'}
                  </span>
                </li>
                <li className="dsh-bots-plangate-step">
                  <span className="dsh-bots-plangate-step-num">3.</span>
                  <span>
                    <strong className="dsh-bots-group-mention">@Ops</strong>{' '}
                    {zh ? '暂存发布产物（DAG 深度 ≤ 6）' : 'Stage release artifacts (DAG depth <= 6)'}
                  </span>
                </li>
              </ol>

              {previewIsInteractive ? (
                <>
                  <div className="dsh-bots-plangate-actions">
                    <button type="button" className="dsh-bots-pbtn dsh-bots-pbtn-primary" disabled>
                      {zh ? '批准计划' : 'Approve Plan'}
                    </button>
                    <button type="button" className="dsh-bots-pbtn" disabled>
                      {zh ? '拒绝' : 'Reject'}
                    </button>
                  </div>
                  <p className="dsh-bots-plangate-feedback">
                    {zh
                      ? `在 ${previewChannel.label} 点击「批准计划」后，Phase 2 执行摘要将自动回传至原会话（幂等去重）。`
                      : `Clicking Approve Plan in ${previewChannel.label} executes Phase 2 and posts the summary back to the originating chat (idempotent).`}
                  </p>
                </>
              ) : (
                <>
                  <div className="dsh-bots-wait-banner dsh-bots-tsv-mono">
                    <div>/approve A9K2-7Q</div>
                    <div>/reject A9K2-7Q</div>
                  </div>
                  <p className="dsh-bots-plangate-feedback">
                    {zh
                      ? `${previewChannel.label} 使用签名短指令回退：仅原配对单主人发送的短码才可触发计划执行。`
                      : `${previewChannel.label} uses signed short command tokens: only the paired single owner can approve or reject.`}
                  </p>
                </>
              )}
            </div>
          </div>
        </aside>
      )}
    </div>
  );

  return embedded ? content : <div className="dsh-bots-panel-scroll">{content}</div>;
}
