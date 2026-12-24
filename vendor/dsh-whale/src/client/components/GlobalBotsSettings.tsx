// Global settings section for Whale Bots (Settings -> 鲸鱼娘 / Whale Bots).
// Exposes sidebar enablement, new-Home confirmation preference, hide bot-created workspaces,
// Desktop Pet bound bot selector, Desktop Pet Voice interaction toggle,
// and quick navigation into any bot's settings page.

import { useEffect, useState } from 'react';
import { botsStore, useBotsLocale, useBotsState } from '../store/bots-store';
import { BotAvatar } from './BotAvatar';
import { resolveBotSourceBadge } from './bot-host-display';
import { IconChevronRight, IconPlus } from './Icons';
import { Button, InfoTip, SettingsGroup, SettingsRow, SettingsSelect, Switch } from './Primitives';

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
          info={zh
            ? '开启后，在左侧边栏显示「大肥鱼队友」分组，并在会话菜单中提供移交给队友的入口。关闭后仅隐藏入口，不会删除已创建的队友、会话或记忆数据。'
            : 'When enabled, shows the Whale Bots section in the sidebar and adds the hand-off action to session menus. Turning this off only hides these entry points; your teammates, sessions, and memories are kept.'}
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
          info={zh
            ? '开启后，为队友新建或重置主会话前会先弹出确认框，防止误操作；关闭后将直接开启新的空白主会话，不再询问。也可在确认框中勾选不再提示以自动关闭此开关。'
            : 'When enabled, asks for confirmation before starting or resetting a teammate’s main session. Turning this off opens a fresh main session immediately; you can also disable this from the confirmation dialog.'}
          control={(
            <Switch
              checked={!skipNewHomeChatConfirm}
              label={tr('settings.bots.askNewHomeChat', 'Ask before a new Home Chat')}
              onChange={(next) => void botsStore.updateGlobalSettings({ skipNewHomeChatConfirm: !next })}
            />
          )}
        />

        <SettingsRow
          title={zh ? '隐藏队友工作区' : 'Hide teammate workspaces'}
          info={zh
            ? '开启后，由队友自动创建的工作区不会重复出现在左侧「工作区」列表中，仅保留在对应队友项下。关闭后，这些工作区会同时显示在工作区列表中。'
            : 'When enabled, workspaces created by teammates are hidden from the main Workspaces list and shown only under their teammate. Turning this off shows them in both places.'}
          control={(
            <Switch
              checked={hideBotCreatedWorkspaces}
              label={zh ? '隐藏队友工作区' : 'Hide teammate workspaces'}
              onChange={(next) => void botsStore.updateGlobalSettings({ hideBotCreatedWorkspaces: next })}
            />
          )}
        />
      </SettingsGroup>

      <SettingsGroup title={zh ? '桌宠联动' : 'Desktop pet'}>
        <SettingsRow
          title={zh ? '桌宠连接队友' : 'Desktop pet teammate'}
          info={zh
            ? '选择桌面宠物对话与提醒要连接的队友主会话。设为「默认（首位队友）」时，将自动连接列表中的第一位队友。'
            : 'Choose which teammate’s main session handles desktop pet chats and alerts. When set to Default (first teammate), the first teammate in your list is used automatically.'}
          control={(
            <SettingsSelect
              aria-label={zh ? '桌宠连接队友' : 'Desktop pet teammate'}
              variant="inline"
              size="sm"
              align="end"
              fallbackClassName="dsh-bots-pselect dsh-bots-global-select"
              value={petBotId ?? ''}
              options={[
                { id: '', label: zh ? '默认（首位队友）' : 'Default (first teammate)' },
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
            info={zh
              ? '开启后，可通过麦克风与桌面宠物进行低延迟语音对话，并支持随时打断当前回复。需要本机具备可用的麦克风和语音服务；关闭后切换为文字气泡交互。'
              : 'When enabled, lets you talk with the desktop pet in low-latency voice and interrupt replies anytime. Requires an available microphone and voice service; turning this off uses text bubbles instead.'}
            description={voiceUnavailable
              ? (zh
                ? '未检测到语音服务或麦克风，当前使用文字气泡。'
                : 'No voice service or microphone; using text mode.')
              : undefined}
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
            {zh ? '还没有创建大肥鱼队友，点击右上角「新建队友」开始。' : 'No teammates yet. Create one to get started.'}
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
