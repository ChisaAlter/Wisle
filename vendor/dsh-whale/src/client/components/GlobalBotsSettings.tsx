// Global settings section for Whale Bots (Settings -> 鲸鱼娘 / Whale Bots).
// Exposes sidebar enablement, new-Home confirmation preference, hide bot-created workspaces,
// Desktop Pet bound bot selector, Desktop Pet Voice interaction toggle,
// and quick navigation into any bot's settings page.

import { useEffect, useState } from 'react';
import { botsStore, useBotsLocale, useBotsState } from '../store/bots-store';
import { BotAvatar } from './BotAvatar';
import { resolveBotSourceBadge } from './bot-host-display';
import { IconChevronRight, IconPlus } from './Icons';
import { Button, SettingsGroup, SettingsRow, SettingsSelect, Switch } from './Primitives';

export interface GlobalBotsSettingsProps {
  closeSettings?: () => void;
}

export function GlobalBotsSettings({ closeSettings }: GlobalBotsSettingsProps) {
  const { locale, tr } = useBotsLocale();
  const zh = locale === 'zh-CN';
  const botsEnabled = useBotsState((state) => state.botsEnabled);
  const skipNewHomeChatConfirm = useBotsState((state) => state.skipNewHomeChatConfirm);
  const hideBotCreatedWorkspaces = useBotsState((state) => state.hideBotCreatedWorkspaces);
  const petBotId = useBotsState((state) => state.petBotId);
  const bots = useBotsState((state) => state.bots);
  const cloudDevices = useBotsState((state) => state.cloudDevices);
  const voiceState = useBotsState((state) => state.voiceState);
  const [voiceBusy, setVoiceBusy] = useState(false);

  useEffect(() => {
    void botsStore.refreshVoiceState();
  }, []);

  const voiceEnabled = Boolean(voiceState?.enabled);
  const voiceUnavailable = voiceState?.reason === 'voice_unavailable' || voiceState?.state === 'unavailable';

  const handleToggleVoice = async () => {
    if (voiceBusy) return;
    setVoiceBusy(true);
    try {
      const next = await botsStore.toggleVoice(!voiceEnabled);
      if (next.ok === false || next.reason === 'voice_unavailable') {
        botsStore.pushToast({
          message: next.message || (zh ? '当前环境未检测到可用语音设备，已保持文字气泡模式' : 'Voice device unavailable; staying in text bubble mode'),
          tone: 'info',
        });
      }
    } catch (err) {
      botsStore.pushToast({
        message: err instanceof Error ? err.message : String(err),
        tone: 'error',
      });
    } finally {
      setVoiceBusy(false);
    }
  };

  return (
    <div className="dsh-bots-global-settings" data-dsh-bots-global-settings="">
      <SettingsGroup title={zh ? '队友入口与行为' : 'Teammate behavior'}>
        <SettingsRow
          title={tr('settings.bots.enable', 'Enable bots')}
          description={zh
            ? '侧栏显示「大肥鱼队友」分组；关闭仅隐藏入口，保留数据。'
            : 'Show Whale Bots in sidebar; turning off keeps all data.'}
          control={(
            <Switch
              checked={botsEnabled}
              label={tr('settings.bots.enable', 'Enable bots')}
              onChange={(next) => void botsStore.updateGlobalSettings({ botsEnabled: next })}
            />
          )}
        />

        <SettingsRow
          title={tr('settings.bots.askNewHomeChat', 'Ask before a new Home Chat')}
          description={zh
            ? '重置主对话前弹出确认。'
            : 'Confirm before starting a fresh Home Chat.'}
          control={(
            <Switch
              checked={!skipNewHomeChatConfirm}
              label={tr('settings.bots.askNewHomeChat', 'Ask before a new Home Chat')}
              onChange={(next) => void botsStore.updateGlobalSettings({ skipNewHomeChatConfirm: !next })}
            />
          )}
        />

        <SettingsRow
          title={zh ? '隐藏队友创建的工作区' : 'Hide bot-created workspaces'}
          description={zh
            ? '队友工作区仅显示在队友项下，不在工作区列表重复展示。'
            : 'Keep bot workspaces nested under their teammate.'}
          control={(
            <Switch
              checked={hideBotCreatedWorkspaces}
              label={zh ? '隐藏队友创建的工作区' : 'Hide bot-created workspaces'}
              onChange={(next) => void botsStore.updateGlobalSettings({ hideBotCreatedWorkspaces: next })}
            />
          )}
        />
      </SettingsGroup>

      <SettingsGroup title={zh ? '桌宠联动' : 'Desktop pet'}>
        <SettingsRow
          title={zh ? '桌宠绑定队友' : 'Desktop pet bound bot'}
          description={zh
            ? '桌宠对话与提醒连接所选队友主对话。'
            : 'Connect desktop pet chat and alerts to this teammate.'}
          control={(
            <SettingsSelect
              aria-label={zh ? '桌宠绑定队友' : 'Desktop pet bound bot'}
              variant="inline"
              size="sm"
              align="end"
              fallbackClassName="dsh-bots-pselect dsh-bots-global-select"
              value={petBotId ?? ''}
              options={[
                { id: '', label: zh ? '默认（首位队友）' : 'Default (first bot)' },
                ...bots.map((b) => ({ id: b.id, label: b.name })),
              ]}
              onChange={(next) => void botsStore.updateGlobalSettings({ petBotId: next || null })}
            />
          )}
        />

        <div data-dsh-bots-voice-row="">
          <SettingsRow
            title={zh ? '桌宠语音交互' : 'Desktop pet voice'}
            badge={voiceState?.state && voiceState.state !== 'unavailable' ? (
              <span className="dsh-bots-badge">{voiceState.state}</span>
            ) : undefined}
            description={voiceUnavailable
              ? (zh
                ? '未检测到语音服务或麦克风，当前使用文字气泡。'
                : 'No voice service or microphone; using text mode.')
              : (zh
                ? '低延迟语音对话，支持随时打断当前回复。'
                : 'Low-latency voice chat with instant interruption.')}
            control={(
              <Switch
                checked={voiceEnabled}
                label={zh ? '桌宠语音交互' : 'Desktop pet voice interaction'}
                disabled={voiceBusy}
                dataVoiceSwitch
                onChange={() => void handleToggleVoice()}
              />
            )}
          />
        </div>
      </SettingsGroup>

      <SettingsGroup
        title={zh ? `全部大肥鱼队友（${bots.length}）` : `All whale bots (${bots.length})`}
        action={(
          <Button
            variant="outline"
            size="sm"
            shape="pill"
            onClick={() => {
              botsStore.openModal({ kind: 'new-bot' });
            }}
          >
            <IconPlus size={12} />
            <span>{tr('bots.section.newBot', 'New bot')}</span>
          </Button>
        )}
      >
        {bots.length === 0 ? (
          <div className="dsh-bots-ui-empty">
            {zh ? '还没有创建大肥鱼队友，点击右上角「新建队友」开始。' : 'No bots yet. Create one to get started.'}
          </div>
        ) : (
          bots.map((bot) => {
            const sourceBadge = resolveBotSourceBadge(bot, bots, cloudDevices, locale);
            return (
              <button
                key={bot.id}
                type="button"
                className="dsh-bots-settings-nav-row"
                onClick={() => {
                  closeSettings?.();
                  botsStore.openBotSettings(bot.id, { host: 'page' });
                }}
              >
                <div className="dsh-bots-row-left">
                  <BotAvatar
                    botId={bot.id}
                    host={bot}
                    avatar={bot.avatar}
                    avatarColor={bot.avatarColor}
                    name={bot.name}
                    size={28}
                    radius={8}
                    paused={bot.paused}
                  />
                  <div className="dsh-bots-global-bot-meta">
                    <div className="dsh-bots-global-bot-head">
                      <div className="dsh-bots-global-bot-name">{bot.name}</div>
                      {sourceBadge && (
                        <span
                          className="dsh-bots-source-badge"
                          data-source-kind={sourceBadge.kind}
                          title={sourceBadge.tooltip}
                        >
                          <span className="dsh-bots-source-badge-text">{sourceBadge.label}</span>
                        </span>
                      )}
                    </div>
                    <div className="dsh-bots-muted dsh-bots-ellipsis">
                      {bot.description || (bot.paused ? tr('bots.row.paused', 'Paused') : (zh ? '已启用' : 'Active'))}
                    </div>
                  </div>
                </div>
                <IconChevronRight size={14} className="dsh-bots-global-chevron" />
              </button>
            );
          })
        )}
      </SettingsGroup>
    </div>
  );
}
