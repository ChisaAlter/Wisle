// Bot Connectors panel & settings subpage:
// Displays all 9 dsh-im channels (Feishu / Slack / Telegram / Discord / DingTalk / WeCom / QQ / Weixin / WhatsApp),
// schema v2 single-channel -> Bot or Group Room route bindings, card capability badges, per-channel /task toggles,
// docked Plan-Gate Card Preview, and local inbound Webhooks with full URL & HMAC-SHA256 status.

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  extractCreatedWebhookSecret,
  formatConnectorError,
  reconcileConnectorsLoad,
  reduceWebhookDeleteConfirm,
  shouldClearRevealedSecret,
} from '../../shared/bot-connectors-state.js';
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
import { ConfirmDialogShell } from './BotConfirmDialogs';
import { BotChevron, BotDisclosure } from './BotDisclosure';
import {
  IconAlertTriangle,
  IconCopy,
  IconPlug,
  IconPlus,
  IconRefresh,
  IconShield,
  IconTrash,
} from './Icons';
import { InfoTip, SettingsSelect, Switch } from './Primitives';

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

interface RevealedWebhookSecret {
  webhookId: string;
  name: string;
  secret: string;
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
  feishu: { zh: '飞书', en: 'Feishu' },
  wecom: { zh: '企业微信', en: 'WeCom' },
  dingtalk: { zh: '钉钉', en: 'DingTalk' },
  telegram: { zh: 'Telegram', en: 'Telegram' },
  discord: { zh: 'Discord', en: 'Discord' },
  slack: { zh: 'Slack', en: 'Slack' },
  qq: { zh: 'QQ 频道 / 机器人', en: 'QQ' },
  weixin: { zh: '微信', en: 'WeChat' },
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
  const [loadError, setLoadError] = useState<string | null>(null);
  const [webhooksError, setWebhooksError] = useState<string | null>(null);
  const [addingHook, setAddingHook] = useState(false);
  const [hookName, setHookName] = useState('');
  const [hookSecret, setHookSecret] = useState('');
  const [revealedSecret, setRevealedSecret] = useState<RevealedWebhookSecret | null>(null);
  const [pendingDeleteHook, setPendingDeleteHook] = useState<WebhookInfo | null>(null);
  const [hmacGuideOpen, setHmacGuideOpen] = useState(false);
  const loadSeqRef = useRef(0);

  useEffect(() => {
    setData(null);
    setWebhooks([]);
    setRouteEntries({});
    setLoadError(null);
    setWebhooksError(null);
    setAddingHook(false);
    setHookName('');
    setHookSecret('');
    setRevealedSecret((cur) => (shouldClearRevealedSecret(cur, { type: 'bot-switch' }) ? null : cur));
    setPendingDeleteHook((cur) => reduceWebhookDeleteConfirm(cur, { type: 'bot-switch' }).pending);
    return () => {
      loadSeqRef.current += 1;
      setRevealedSecret(null);
    };
  }, [bot.id]);

  const load = useCallback(async () => {
    const seq = ++loadSeqRef.current;
    setLoading(true);
    try {
      const [connRes, hookRes] = await Promise.allSettled([
        callBotRpc<ConnectorsPayload>('bots.connectors.list', { botId: bot.id }),
        callBotRpc<WebhookInfo[] | { webhooks?: WebhookInfo[] }>(RPC_METHODS.CONNECTORS_WEBHOOK_LIST, { botId: bot.id }),
      ]);
      if (seq !== loadSeqRef.current) {
        return;
      }
      const next = reconcileConnectorsLoad(connRes, hookRes, bot.id);
      if (next.hasData && next.data) {
        const payload = next.data as ConnectorsPayload;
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
      }
      if (next.webhooks !== null) {
        setWebhooks(next.webhooks as WebhookInfo[]);
      }
      setLoadError(next.loadError);
      setWebhooksError(next.webhooksError);
      for (const message of next.toastMessages) {
        botsStore.pushToast({ message, tone: 'error' });
      }
    } finally {
      if (seq === loadSeqRef.current) {
        setLoading(false);
      }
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
      const created = await callBotRpc<{ webhook?: WebhookInfo; secret?: string }>(
        RPC_METHODS.CONNECTORS_WEBHOOK_CREATE,
        {
          botId: bot.id,
          name: trimmed,
          ...(hookSecret.trim() ? { secret: hookSecret.trim() } : {}),
        },
      );
      const extracted = extractCreatedWebhookSecret(created, trimmed);
      if (extracted) {
        setRevealedSecret(extracted);
      }
      setHookName('');
      setHookSecret('');
      setAddingHook(false);
      await load();
    } catch (err) {
      botsStore.pushToast({
        message: formatConnectorError(err, zh ? '无法创建 Webhook，请检查连接后重试。' : 'Couldn’t create the webhook. Check the connection and try again.'),
        tone: 'error',
      });
    } finally {
      setSaving(false);
    }
  };

  const handleRemoveWebhook = async (id: string) => {
    setSaving(true);
    try {
      await callBotRpc(RPC_METHODS.CONNECTORS_WEBHOOK_DELETE, { botId: bot.id, webhookId: id, id });
      setPendingDeleteHook(null);
      setRevealedSecret((cur) => (shouldClearRevealedSecret(cur, { type: 'webhook-deleted', webhookId: id }) ? null : cur));
      await load();
    } catch (err) {
      botsStore.pushToast({
        message: formatConnectorError(err, zh ? '无法删除 Webhook，请稍后重试。' : 'Couldn’t delete the webhook. Try again later.'),
        tone: 'error',
      });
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
              <span>{zh ? `IM 渠道（${channels.length}）` : `IM channels (${channels.length})`}</span>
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

          {loadError && (
            <div className="dsh-bots-pcard dsh-bots-pcard-warn" role="alert" data-dsh-bots-connectors-error="channels">
              <div className="dsh-bots-row">
                <div className="dsh-bots-row-left" style={{ fontWeight: 600 }}>
                  <IconAlertTriangle size={14} className="dsh-bots-text-warn" />
                  <span>{zh ? '加载 IM 渠道失败' : 'Couldn’t load IM channels'}</span>
                </div>
                <button
                  type="button"
                  className="dsh-bots-pbtn dsh-bots-pbtn-xs"
                  disabled={loading}
                  onClick={() => void load()}
                >
                  <IconRefresh size={11} />
                  <span>{zh ? '重试' : 'Retry'}</span>
                </button>
              </div>
              <div className="dsh-bots-muted">{loadError}</div>
            </div>
          )}

          {(data !== null || !loadError) && (
            <>
              <div className="dsh-bots-settings-row">
                <div style={{ flex: 1, minWidth: 0 }}>
                  <div style={{ display: 'inline-flex', alignItems: 'center', gap: 4, fontWeight: 500, fontSize: 13 }}>
                    <span>{zh ? '默认 IM 接待队友' : 'Default IM teammate'}</span>
                    <InfoTip
                      subject={zh ? '默认 IM 接待队友' : 'Default IM teammate'}
                      content={zh
                        ? '开启后，未单独指定接收队友或群聊的 IM 渠道消息会默认转交此队友。\n• 关闭后，未指定路由的消息不再自动转交此队友。\n• 各消息渠道的连接与凭据请在「设置 › 远程 › 消息渠道」中配置。'
                        : 'When turned on, messages from IM channels without a specific teammate or group route fall back to this teammate.\n• When turned off, unassigned IM messages no longer route here automatically.\n• Configure channel connections and credentials in Settings › Remote › Channels.'}
                    />
                  </div>
                </div>
                <Switch
                  checked={Boolean(data?.imDefault)}
                  label={zh ? '设为全局 IM 默认接待队友' : 'Set as global IM default teammate'}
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
                        { id: '', label: zh ? '选择群聊…' : 'Select group chat…' },
                        ...allGroups.map((group) => {
                          const isCoordinator = typeof group.replyMode === 'object'
                            ? group.replyMode?.kind === 'coordinator'
                            : group.replyMode === 'coordinator';
                          return {
                            id: group.id,
                            label: isCoordinator
                              ? (zh ? `${group.name}（群聊 · 计划审批）` : `${group.name} (Group · Plan approval)`)
                              : (zh ? `${group.name}（群聊）` : `${group.name} (Group)`),
                          };
                        }),
                      ]
                    : [
                        { id: '', label: zh ? '默认接收' : 'Default recipient' },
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
                          aria-label={zh ? `${ch.label} 目标类型` : `${ch.label} target type`}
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
                            {zh ? '队友' : 'Teammate'}
                          </button>
                          <button
                            type="button"
                            className={`dsh-bots-segmented-btn ${isGroup ? 'is-active' : ''}`}
                            aria-pressed={isGroup}
                            disabled={saving || allGroups.length === 0}
                            title={allGroups.length === 0 ? (zh ? '请先创建群聊' : 'Create a group chat first') : undefined}
                            onClick={(e) => {
                              e.stopPropagation();
                              void handleSwitchTargetKind(ch.kind, 'group');
                            }}
                          >
                            {zh ? '群聊' : 'Group chat'}
                          </button>
                        </div>

                        <SettingsSelect
                          data-dsh-bots-channel-route={ch.kind}
                          aria-label={zh ? `${ch.label} 目标` : `${ch.label} target`}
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
                            ? (zh ? '交互卡片' : 'Interactive card')
                            : (zh ? '指令方式' : 'Command mode')}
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
            </>
          )}
        </div>

        <div className="dsh-bots-psection">
          <div className="dsh-bots-section-head">
            <span className="dsh-bots-section-title">
              <IconShield size={13} />
              <span>{zh ? '本地 Webhook' : 'Local webhooks'}</span>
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
              <span>{zh ? '请求签名说明' : 'Request signing guide'}</span>
              <span className="dsh-bots-badge dsh-bots-badge-accent">
                ±{BOT_WEBHOOK_MAX_SKEW_SEC}s · {BOT_WEBHOOK_RATE_LIMIT_PER_MIN}/min
              </span>
            </button>
            <BotDisclosure open={hmacGuideOpen}>
              <div className="dsh-bots-muted" style={{ marginTop: 4, lineHeight: '19px' }}>
                {zh
                  ? '入站请求须携带 x-whale-timestamp（±300 秒时间窗）、x-whale-signature（HMAC-SHA256(secret, ts + "." + rawBody)）与 x-whale-event-id（24 小时内自动去重）。'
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
                placeholder={zh ? 'HMAC 签名密钥（留空将自动生成）' : 'HMAC secret (auto-generated if blank)'}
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

          {revealedSecret && (
            <div
              className="dsh-bots-pcard dsh-bots-pcard-warn"
              role="status"
              data-dsh-bots-webhook-secret={revealedSecret.webhookId || 'created'}
            >
              <div className="dsh-bots-row-left" style={{ fontWeight: 600 }}>
                <IconAlertTriangle size={14} className="dsh-bots-text-warn" />
                <span>
                  {zh
                    ? `请保存「${revealedSecret.name}」的 HMAC 密钥`
                    : `Save HMAC secret for ${revealedSecret.name}`}
                </span>
              </div>
              <div className="dsh-bots-muted">
                {zh
                  ? '此密钥仅显示一次，关闭后无法再看，请立即保存。'
                  : 'Shown once only and can’t be viewed again after closing. Save it now.'}
              </div>
              <div
                className="dsh-bots-tsv-mono"
                style={{
                  padding: '7px 10px',
                  borderRadius: 'var(--dsw-radius-sm)',
                  border: '0.5px solid var(--dsw-alias-border-l1)',
                  background: 'var(--dsw-alias-bg-layer-1)',
                  wordBreak: 'break-all',
                  userSelect: 'all',
                  fontSize: 12,
                  lineHeight: '18px',
                }}
              >
                {revealedSecret.secret}
              </div>
              <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' }}>
                <button
                  type="button"
                  className="dsh-bots-pbtn dsh-bots-pbtn-xs dsh-bots-pbtn-primary"
                  onClick={() => {
                    void botsStore.copyToClipboard(revealedSecret.secret).then((ok) => {
                      botsStore.pushToast({
                        message: ok
                          ? (zh ? '已复制 Webhook 密钥' : 'Copied webhook secret')
                          : (zh ? '复制失败，请手动复制。' : 'Couldn’t copy. Copy it manually.'),
                        tone: ok ? 'success' : 'error',
                      });
                    });
                  }}
                >
                  <IconCopy size={12} />
                  <span>{zh ? '复制密钥' : 'Copy secret'}</span>
                </button>
                <button
                  type="button"
                  className="dsh-bots-pbtn dsh-bots-pbtn-xs"
                  onClick={() => setRevealedSecret((cur) => (shouldClearRevealedSecret(cur, { type: 'dismiss' }) ? null : cur))}
                >
                  {zh ? '关闭' : 'Dismiss'}
                </button>
              </div>
            </div>
          )}

          {webhooksError && (
            <div className="dsh-bots-pcard dsh-bots-pcard-warn" role="alert" data-dsh-bots-connectors-error="webhooks">
              <div className="dsh-bots-row">
                <div className="dsh-bots-row-left" style={{ fontWeight: 600 }}>
                  <IconAlertTriangle size={14} className="dsh-bots-text-warn" />
                  <span>{zh ? '加载 Webhook 列表失败' : 'Couldn’t load webhooks'}</span>
                </div>
                <button
                  type="button"
                  className="dsh-bots-pbtn dsh-bots-pbtn-xs"
                  disabled={loading}
                  onClick={() => void load()}
                >
                  <IconRefresh size={11} />
                  <span>{zh ? '重试' : 'Retry'}</span>
                </button>
              </div>
              <div className="dsh-bots-muted">{webhooksError}</div>
            </div>
          )}

          {webhooks.length === 0 ? (
            !webhooksError ? (
              <div className="dsh-bots-empty">
                {zh ? '暂无本地 Webhook。' : 'No local webhooks configured.'}
              </div>
            ) : null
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
                        <span>{hook.hasSecret ? (zh ? '已设密钥' : 'Secret set') : (zh ? '未设密钥' : 'No secret')}</span>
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
                              message: ok ? (zh ? '已复制 Webhook URL' : 'Copied webhook URL') : (zh ? '复制失败，请手动复制。' : 'Couldn’t copy. Copy it manually.'),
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
                        onClick={() => setPendingDeleteHook((cur) => reduceWebhookDeleteConfirm(cur, { type: 'request', hook }).pending)}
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
          aria-label={zh ? '计划审批卡片预览' : 'Plan approval card preview'}
        >
          <div className="dsh-bots-plangate-preview-head">
            <span>{zh ? '计划审批卡片预览' : 'Plan approval card preview'}</span>
            <span className={`dsh-bots-badge ${previewIsInteractive ? 'dsh-bots-badge-accent' : ''}`}>
              {previewChannel.label}
            </span>
          </div>
          <div className="dsh-bots-plangate-preview-body">
            <div className="dsh-bots-plangate-card">
              <div className="dsh-bots-plangate-card-title">
                {zh ? '协调计划：发布 v2.4' : 'Coordinated plan: Release v2.4'}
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
                    {zh ? '暂存发布产物' : 'Stage release artifacts'}
                  </span>
                </li>
              </ol>

              {previewIsInteractive ? (
                <>
                  <div className="dsh-bots-plangate-actions">
                    <button type="button" className="dsh-bots-pbtn dsh-bots-pbtn-primary" disabled>
                      {zh ? '批准计划' : 'Approve plan'}
                    </button>
                    <button type="button" className="dsh-bots-pbtn" disabled>
                      {zh ? '拒绝' : 'Reject'}
                    </button>
                  </div>
                  <p className="dsh-bots-plangate-feedback">
                    {zh
                      ? `在 ${previewChannel.label} 点击批准后，执行摘要自动回传原会话，重复点击无效。`
                      : `Approving in ${previewChannel.label} posts the summary back to the chat. Duplicate clicks are ignored.`}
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
                      ? `${previewChannel.label} 仅支持短指令审批，且只有已配对的授权用户可触发执行。`
                      : `${previewChannel.label} uses short command approval; only the paired authorized user can trigger execution.`}
                  </p>
                </>
              )}
            </div>
          </div>
        </aside>
      )}

      <ConfirmDialogShell
        open={Boolean(pendingDeleteHook)}
        danger
        busy={saving}
        title={pendingDeleteHook
          ? (zh ? `删除 Webhook「${pendingDeleteHook.name}」？` : `Delete webhook "${pendingDeleteHook.name}"?`)
          : ''}
        description={zh
          ? '使用该 Webhook 的请求将立即失败，此操作无法撤销。'
          : 'Requests using this webhook will immediately fail. This can’t be undone.'}
        confirmLabel={zh ? '删除 Webhook' : 'Delete webhook'}
        onCancel={() => {
          if (!saving) {
            setPendingDeleteHook((cur) => reduceWebhookDeleteConfirm(cur, { type: 'cancel' }).pending);
          }
        }}
        onConfirm={() => {
          const { executeDeleteId } = reduceWebhookDeleteConfirm(pendingDeleteHook, { type: 'confirm' });
          if (executeDeleteId) {
            void handleRemoveWebhook(executeDeleteId);
          }
        }}
      />
    </div>
  );

  return embedded ? content : <div className="dsh-bots-panel-scroll">{content}</div>;
}
