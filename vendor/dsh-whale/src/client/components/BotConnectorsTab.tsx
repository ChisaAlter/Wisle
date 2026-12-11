// Bot Connectors panel & settings subpage:
// Displays all 9 dsh-im channels (Feishu / WeCom / DingTalk / Telegram / Discord / Slack / QQ / Weixin / WhatsApp),
// single-channel -> target Bot route binding selectors, and local inbound Webhooks with full URL & HMAC-SHA256 status.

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
import { SettingsSelect, Switch } from './Primitives';

export interface BotConnectorsTabProps {
  bot: BotRecord;
  embedded?: boolean;
}

interface ImChannelInfo {
  kind: string;
  configured: boolean;
  enabled: boolean;
  label: string;
  bound: boolean;
  routeBotId?: string | null;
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
  imChannels?: ImChannelInfo[];
  routes?: Record<string, string | null>;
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
  const [data, setData] = useState<ConnectorsPayload | null>(null);
  const [webhooks, setWebhooks] = useState<WebhookInfo[]>([]);
  const [routesMap, setRoutesMap] = useState<Record<string, string>>({});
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
    setRoutesMap({});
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
      if (next.hasData) {
        setData(next.data as ConnectorsPayload);
        if (next.routesMap) {
          setRoutesMap(next.routesMap);
        }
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
    const byKind = new Map<string, ImChannelInfo>();
    for (const ch of data?.imChannels ?? []) {
      if (ch && typeof ch.kind === 'string') {
        byKind.set(ch.kind, ch);
      }
    }
    return BOT_IM_CHANNELS.map((kind) => {
      const existing = byKind.get(kind);
      const labelMeta = CHANNEL_LABELS[kind] ?? { zh: kind, en: kind };
      const routeBotId = routesMap[kind] ?? existing?.routeBotId ?? (existing?.bound ? bot.id : '');
      return {
        kind,
        configured: Boolean(existing?.configured),
        enabled: Boolean(existing?.enabled),
        label: zh ? labelMeta.zh : (existing?.label || labelMeta.en),
        bound: routeBotId === bot.id || Boolean(existing?.bound),
        routeBotId: routeBotId || null,
      };
    });
  }, [bot.id, data?.imChannels, routesMap, zh]);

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

  const handleSetRoute = async (channel: string, targetBotId: string) => {
    const prev = routesMap;
    setRoutesMap((cur) => {
      const next = { ...cur };
      if (targetBotId) next[channel] = targetBotId;
      else delete next[channel];
      return next;
    });
    setSaving(true);
    try {
      await setConnectorChannelRoute({ channel, botId: targetBotId || null });
      void load();
    } catch (err) {
      setRoutesMap(prev);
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
        message: formatConnectorError(err, zh ? '创建 Webhook 失败' : 'Failed to create webhook'),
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
        message: formatConnectorError(err, zh ? '删除 Webhook 失败' : 'Failed to delete webhook'),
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

  const content = (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 14 }} data-dsh-bots-connectors={bot.id}>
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

        {loadError && (
          <div className="dsh-bots-pcard dsh-bots-pcard-warn" role="alert" data-dsh-bots-connectors-error="channels">
            <div className="dsh-bots-row">
              <div className="dsh-bots-row-left" style={{ fontWeight: 600 }}>
                <IconAlertTriangle size={14} className="dsh-bots-text-warn" />
                <span>{zh ? '加载 IM 渠道失败' : 'Failed to load IM channels'}</span>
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
                <div style={{ fontWeight: 500, fontSize: 13 }}>
                  {zh ? '作为默认 IM 接待队友' : 'Default IM routing bot'}
                </div>
                <div className="dsh-bots-muted">
                  {zh ? '未单独绑定路由的渠道消息将自动回退到此队友。' : 'Unassigned IM messages fall back to this bot.'}
                </div>
              </div>
              <Switch
                checked={Boolean(data?.imDefault)}
                label={zh ? '设为全局 IM 默认入口队友' : 'Global IM default bot'}
                disabled={saving || loading}
                onChange={() => void updatePatch({ imDefault: !data?.imDefault })}
              />
            </div>

            {channels.map((ch) => (
              <div key={ch.kind} className="dsh-bots-settings-row" data-dsh-bots-channel={ch.kind}>
                <div style={{ flex: 1, minWidth: 0 }}>
                  <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' }}>
                    <span style={{ fontWeight: 500 }}>{ch.label}</span>
                    <span className={`dsh-bots-badge ${ch.configured ? 'dsh-bots-badge-success' : ''}`}>
                      {ch.configured ? (zh ? '已配置' : 'Configured') : (zh ? '未配置' : 'Not configured')}
                    </span>
                  </div>
                  <div className="dsh-bots-muted">
                    {ch.configured
                      ? (zh ? '选择此渠道消息路由到的目标队友' : 'Select target bot for inbound messages')
                      : (zh ? '请先在「设置 › 远程 › 消息渠道」完成通道凭据配置' : 'Configure channel credentials in Settings › Remote › Channels')}
                  </div>
                </div>
                <SettingsSelect
                  data-dsh-bots-channel-route={ch.kind}
                  aria-label={zh ? `${ch.label} 路由目标队友` : `${ch.label} route target bot`}
                  variant="inline"
                  size="sm"
                  align="end"
                  fallbackClassName="dsh-bots-pselect dsh-bots-route-select"
                  value={ch.routeBotId ?? ''}
                  disabled={saving}
                  options={[
                    { id: '', label: zh ? '默认回退' : 'Default fallback' },
                    ...allBots.map((candidate) => ({ id: candidate.id, label: candidate.name })),
                  ]}
                  onChange={(next) => void handleSetRoute(ch.kind, next)}
                />
              </div>
            ))}
          </>
        )}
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
                ? '此密钥仅展示一次，关闭后将无法再次查看，请立即复制保存。'
                : 'Shown once only. Store this signing secret now because it cannot be viewed again.'}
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
                        : (zh ? '复制失败' : 'Copy failed'),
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
                <span>{zh ? '加载 Webhook 列表失败' : 'Failed to load webhooks'}</span>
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
              {zh ? '尚未配置本地 Webhook。创建后可接收签名外部事件触发机器人处理。' : 'No local webhooks configured yet.'}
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

      <ConfirmDialogShell
        open={Boolean(pendingDeleteHook)}
        danger
        busy={saving}
        title={pendingDeleteHook
          ? (zh ? `删除 Webhook「${pendingDeleteHook.name}」？` : `Delete webhook "${pendingDeleteHook.name}"?`)
          : ''}
        description={zh
          ? '删除后，使用该 Webhook 的入站请求将立即失败，且无法撤销。'
          : 'Inbound requests using this webhook will immediately fail. This action cannot be undone.'}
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
