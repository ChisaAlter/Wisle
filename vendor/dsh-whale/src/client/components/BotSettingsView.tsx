// Dual-host BotSettingsView (host="panel" inline in right sidebar | host="page" max-width 680px centered).
// Supports breadcrumb navigation + Esc step-back with subpage leave guard,
// restores root scroll position & originating trigger row focus on return,
// Ctrl+V image paste avatar with 8s undo bar, overview card with inline rename, core toggles,
// all 12 drill-down subpages, and destructive delete.

import { useCallback, useEffect, useRef, useState, type ClipboardEvent } from 'react';
import { isImeComposing } from './bot-ui-helpers';
import {
  DEFAULT_BOT_AVATAR_COLOR,
  TRANSPARENT_BOT_AVATAR_COLOR,
  normalizeBotAvatarColor,
} from '../../shared/bot-avatar-color.js';
import { BOT_ITEMS_STALE_CHOICES, DEFAULT_BOT_NOTIFICATIONS } from '../../shared/bot-types.js';
import {
  botsStore,
  useBotById,
  useBotsLocale,
  useBotsState,
} from '../store/bots-store';
import {
  RPC_METHODS,
  callBotRpc,
  invalidateUploadedAvatarCache,
  type BotRecord,
} from '../store/rpc';
import {
  AvatarPickerPopover,
  cropImageFileToPng512,
  type AvatarPickerValue,
  type CroppedAvatarImage,
} from './AvatarPicker';
import { BotAvatar } from './BotAvatar';
import { BotChevron, BotDisclosure } from './BotDisclosure';
import {
  BotAgentSubpage,
  BotComputerSubpage,
  BotLookAroundSubpage,
  BotPermissionsSubpage,
  BotProjectBindingRow,
  BotSoulSubpage,
  type BotSettingsLeaveGuard,
} from './BotSettingsSubpagesA';
import {
  BotConnectorsSubpage,
  BotMemorySubpage,
  BotSharingSubpage,
  BotSkillsSubpage,
  BotToolsSubpage,
  BotWhoCanAskSubpage,
} from './BotSettingsSubpagesB';
import {
  BotBudgetSubpage,
  BotInspectorSubpage,
} from './BotSettingsSubpagesD';
import {
  IconBot,
  IconBrain,
  IconChevronLeft,
  IconChevronRight,
  IconClock,
  IconEdit,
  IconEye,
  IconFileText,
  IconFolder,
  IconGlobe,
  IconPlug,
  IconShare,
  IconShield,
  IconSparkles,
  IconTrash,
  IconUndo,
  IconUsers,
  IconWrench,
} from './Icons';
import { Button, InfoTip, SettingsGroup, SettingsRow, SettingsSelect, Switch } from './Primitives';

export interface BotSettingsViewProps {
  host: 'panel' | 'page';
  botId?: string | null;
  onClosePage?: () => void;
}

type SubpageId =
  | 'agent'
  | 'permissions'
  | 'computer'
  | 'look-around'
  | 'soul'
  | 'memory'
  | 'connectors'
  | 'who-can-ask'
  | 'tools'
  | 'skills'
  | 'sharing'
  | 'inspector'
  | 'budget';

const CORE_SUBPAGE_IDS: ReadonlySet<SubpageId> = new Set([
  'agent',
  'permissions',
  'computer',
  'soul',
  'memory',
  'connectors',
]);

const SUBPAGE_META: Array<{ id: SubpageId; zh: string; en: string; infoZh?: string; infoEn?: string }> = [
  { id: 'agent', zh: '智能体和模型', en: 'Agent & model' },
  { id: 'permissions', zh: '权限', en: 'Permissions' },
  { id: 'computer', zh: '电脑与文件夹', en: 'Computer and folder' },
  { id: 'soul', zh: '人设与指令', en: 'Persona & instructions' },
  { id: 'memory', zh: '记忆与笔记', en: 'Memory & notes' },
  {
    id: 'connectors',
    zh: '渠道连接',
    en: 'Channel connections',
    infoZh: '配置该队友的外部消息入口：\n• 设置飞书、企业微信、钉钉、微信、Telegram、Slack 等 IM 渠道的路由与 /task 后台任务开关。\n• 创建并管理带 HMAC 签名的本地 Webhook，接收外部系统推送。',
    infoEn: 'Configure external message channels for this teammate:\n• Set up IM routing and /task background toggles for Feishu, WeCom, DingTalk, WeChat, Telegram, Slack, and more.\n• Create and manage HMAC-signed local webhooks for inbound events.',
  },
  { id: 'look-around', zh: '定期巡视', en: 'Look around' },
  { id: 'who-can-ask', zh: '谁可以提问', en: 'Who can ask' },
  { id: 'tools', zh: '扩展工具', en: 'Tools' },
  { id: 'skills', zh: '技能', en: 'Skills' },
  { id: 'sharing', zh: '分享与导入', en: 'Sharing' },
  { id: 'budget', zh: '预算与低峰策略', en: 'Budget & off-peak' },
  { id: 'inspector', zh: '指令与工具概览', en: 'Instructions & tools' },
];

const CORE_SUBPAGES = SUBPAGE_META.filter((item) => CORE_SUBPAGE_IDS.has(item.id));
const ADVANCED_SUBPAGES = SUBPAGE_META.filter((item) => !CORE_SUBPAGE_IDS.has(item.id));

function renderSubpageIcon(id: SubpageId) {
  switch (id) {
    case 'agent': return <IconBot size={14} />;
    case 'permissions': return <IconShield size={14} />;
    case 'computer': return <IconFolder size={14} />;
    case 'look-around': return <IconSparkles size={14} />;
    case 'soul': return <IconFileText size={14} />;
    case 'memory': return <IconBrain size={14} />;
    case 'connectors': return <IconPlug size={14} />;
    case 'who-can-ask': return <IconUsers size={14} />;
    case 'tools': return <IconWrench size={14} />;
    case 'skills': return <IconGlobe size={14} />;
    case 'sharing': return <IconShare size={14} />;
    case 'inspector': return <IconEye size={14} />;
    case 'budget': return <IconClock size={14} />;
  }
}

function renderSubpageBody(
  page: SubpageId,
  bot: BotRecord,
  onRegisterLeaveGuard: (guard: BotSettingsLeaveGuard | null) => void,
) {
  switch (page) {
    case 'agent': return <BotAgentSubpage bot={bot} />;
    case 'permissions': return <BotPermissionsSubpage bot={bot} />;
    case 'computer': return <BotComputerSubpage bot={bot} />;
    case 'look-around': return <BotLookAroundSubpage bot={bot} />;
    case 'soul': return <BotSoulSubpage bot={bot} onRegisterLeaveGuard={onRegisterLeaveGuard} />;
    case 'memory': return <BotMemorySubpage bot={bot} />;
    case 'connectors': return <BotConnectorsSubpage bot={bot} />;
    case 'who-can-ask': return <BotWhoCanAskSubpage bot={bot} />;
    case 'tools': return <BotToolsSubpage bot={bot} />;
    case 'skills': return <BotSkillsSubpage bot={bot} />;
    case 'sharing': return <BotSharingSubpage bot={bot} />;
    case 'inspector': return <BotInspectorSubpage bot={bot} />;
    case 'budget': return <BotBudgetSubpage bot={bot} />;
  }
}

function resolvePasteTargetElement(target: EventTarget | null): HTMLElement | null {
  if (!target || typeof target !== 'object') {
    return null;
  }
  if ('tagName' in target && typeof (target as { tagName?: unknown }).tagName === 'string') {
    return target as HTMLElement;
  }
  if ('parentElement' in target) {
    const parent = (target as { parentElement?: unknown }).parentElement;
    if (parent && typeof parent === 'object' && 'tagName' in parent && typeof (parent as { tagName?: unknown }).tagName === 'string') {
      return parent as HTMLElement;
    }
  }
  return null;
}

function isEditablePasteTarget(target: EventTarget | null): boolean {
  const el = resolvePasteTargetElement(target);
  if (!el) {
    return false;
  }
  const tag = el.tagName.toUpperCase();
  if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') {
    return true;
  }
  if (el.isContentEditable) {
    return true;
  }
  const editableHost = typeof el.closest === 'function' ? el.closest('[contenteditable]') : null;
  if (editableHost) {
    const attr = editableHost.getAttribute('contenteditable');
    return attr !== null && attr.toLowerCase() !== 'false';
  }
  return false;
}

export function BotSettingsView({ host, botId: propBotId, onClosePage }: BotSettingsViewProps) {
  const { locale, tr } = useBotsLocale();
  const zh = locale === 'zh-CN';
  const route = useBotsState((state) => state.settingsRoute);
  const bots = useBotsState((state) => state.bots);
  const petBotId = useBotsState((state) => state.petBotId);
  const resolvedBotId = propBotId ?? route?.botId ?? bots[0]?.id ?? null;
  const bot = useBotById(resolvedBotId);

  const [subpage, setSubpage] = useState<SubpageId | null>((route?.page as SubpageId | null) ?? null);
  const [advancedOpen, setAdvancedOpen] = useState<boolean>(() => {
    const initial = route?.page as SubpageId | null | undefined;
    return Boolean(initial && !CORE_SUBPAGE_IDS.has(initial));
  });
  const [renaming, setRenaming] = useState(false);
  const [nameDraft, setNameDraft] = useState('');
  const [pickerRect, setPickerRect] = useState<DOMRect | null>(null);
  const [undoAvatar, setUndoAvatar] = useState<{ avatar: string | null; avatarColor: string | null } | null>(null);
  const avatarBtnRef = useRef<HTMLButtonElement | null>(null);
  const scrollContainerRef = useRef<HTMLDivElement | null>(null);
  const undoTimerRef = useRef<number | null>(null);
  const leaveGuardRef = useRef<BotSettingsLeaveGuard | null>(null);
  const savedRootScrollRef = useRef<number>(0);
  const returnFocusSubpageRef = useRef<SubpageId | null>(null);
  const prevSubpageRef = useRef<SubpageId | null>(subpage);

  const registerLeaveGuard = useCallback((guard: BotSettingsLeaveGuard | null) => {
    leaveGuardRef.current = guard;
  }, []);

  useEffect(() => {
    const nextPage = (route?.page as SubpageId | null) ?? null;
    setSubpage(nextPage);
    if (nextPage && !CORE_SUBPAGE_IDS.has(nextPage)) {
      setAdvancedOpen(true);
    }
  }, [route?.page, resolvedBotId]);

  useEffect(() => () => {
    if (undoTimerRef.current !== null) {
      window.clearTimeout(undoTimerRef.current);
    }
  }, []);

  // Restore saved root scroll position and originating trigger row focus when returning from a subpage.
  useEffect(() => {
    const prev = prevSubpageRef.current;
    prevSubpageRef.current = subpage;
    if (prev !== null && subpage === null) {
      const targetRowId = returnFocusSubpageRef.current ?? prev;
      const targetScrollTop = savedRootScrollRef.current;
      returnFocusSubpageRef.current = null;
      window.requestAnimationFrame(() => {
        if (scrollContainerRef.current) {
          scrollContainerRef.current.scrollTop = targetScrollTop;
        }
        const rowBtn = scrollContainerRef.current?.querySelector<HTMLButtonElement>(
          `[data-settings-subpage-row="${targetRowId}"]`,
        );
        rowBtn?.focus({ preventScroll: true });
      });
    } else if (prev === null && subpage !== null && scrollContainerRef.current) {
      scrollContainerRef.current.scrollTop = 0;
    }
  }, [subpage]);

  const openSubpage = useCallback((target: SubpageId) => {
    if (!CORE_SUBPAGE_IDS.has(target)) {
      setAdvancedOpen(true);
    }
    if (scrollContainerRef.current) {
      savedRootScrollRef.current = scrollContainerRef.current.scrollTop;
    }
    returnFocusSubpageRef.current = target;
    setSubpage(target);
  }, []);

  const navigateWithGuard = useCallback(async (action: () => void) => {
    if (leaveGuardRef.current) {
      const ok = await leaveGuardRef.current();
      if (!ok) {
        return;
      }
    }
    action();
  }, []);

  // Step back on Escape: subpage -> overview (guarded) -> close panel/page
  useEffect(() => {
    const handleEsc = (event: KeyboardEvent) => {
      if (event.key !== 'Escape' || event.defaultPrevented || event.repeat || isImeComposing(event)) {
        return;
      }
      const tag = (event.target as HTMLElement | null)?.tagName;
      if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') {
        return;
      }
      event.preventDefault();
      if (subpage) {
        void navigateWithGuard(() => setSubpage(null));
      } else if (host === 'panel') {
        botsStore.closeBotSettings();
      } else {
        botsStore.closeBotSettings();
        onClosePage?.();
      }
    };
    window.addEventListener('keydown', handleEsc);
    return () => window.removeEventListener('keydown', handleEsc);
  }, [host, navigateWithGuard, onClosePage, subpage]);

  // Ctrl+V direct image paste scoped to non-editable targets inside the root profile view
  const handlePaste = useCallback((event: ClipboardEvent<HTMLDivElement>) => {
    if (!bot || subpage !== null || event.defaultPrevented || isEditablePasteTarget(event.target)) {
      return;
    }
    const items = event.clipboardData?.items;
    if (!items) {
      return;
    }
    for (const item of Array.from(items)) {
      if (!item.type.startsWith('image/')) {
        continue;
      }
      const file = item.getAsFile();
      if (!file) {
        continue;
      }
      event.preventDefault();
      const snapshot = { avatar: bot.avatar ?? null, avatarColor: bot.avatarColor ?? null };
      void cropImageFileToPng512(file)
        .then(async (cropped) => {
          await callBotRpc(RPC_METHODS.AVATAR_UPLOAD, { botId: bot.id, base64Png: cropped.base64Png });
          if (!normalizeBotAvatarColor(bot.avatarColor) && cropped.edgeColor === TRANSPARENT_BOT_AVATAR_COLOR) {
            await botsStore.updateBot(bot.id, { avatarColor: TRANSPARENT_BOT_AVATAR_COLOR });
          }
          invalidateUploadedAvatarCache(bot.id);
          await botsStore.refresh();
          setUndoAvatar(snapshot);
          if (undoTimerRef.current !== null) {
            window.clearTimeout(undoTimerRef.current);
          }
          undoTimerRef.current = window.setTimeout(() => {
            setUndoAvatar(null);
            undoTimerRef.current = null;
          }, 8000);
        })
        .catch((err) => {
          botsStore.pushToast({ message: err instanceof Error ? err.message : String(err), tone: 'error' });
        });
      break;
    }
  }, [bot, subpage]);

  if (!bot) {
    return (
      <div className={host === 'page' ? 'dsh-bots-settings-page' : 'dsh-bots-settings-panel'}>
        <div className="dsh-bots-empty" style={{ margin: 20 }}>
          {zh ? '未找到目标大肥鱼队友。' : 'Bot not found.'}
        </div>
      </div>
    );
  }

  const currentMeta = subpage ? SUBPAGE_META.find((m) => m.id === subpage) : null;
  const notif = { ...DEFAULT_BOT_NOTIFICATIONS, ...(bot.notifications ?? {}) };
  const staleChoice = (bot as BotRecord & { itemsStale?: number | 'never' }).itemsStale ?? 5;
  const isPetBound = petBotId === bot.id;

  const commitRename = async () => {
    const trimmed = nameDraft.trim();
    setRenaming(false);
    if (trimmed && trimmed !== bot.name) {
      await botsStore.updateBot(bot.id, { name: trimmed });
    }
  };

  const handleUploadCommit = async (image: CroppedAvatarImage): Promise<string | undefined> => {
    const res = await callBotRpc<{ avatar?: string }>(RPC_METHODS.AVATAR_UPLOAD, { botId: bot.id, base64Png: image.base64Png });
    invalidateUploadedAvatarCache(bot.id);
    await botsStore.refresh();
    return typeof res?.avatar === 'string' && res.avatar.startsWith('upload:') ? res.avatar : undefined;
  };

  const breadcrumb = (
    <div className="dsh-bots-settings-crumb">
      <button
        type="button"
        className="dsh-bots-settings-crumb-link"
        onClick={() => {
          if (subpage) {
            void navigateWithGuard(() => setSubpage(null));
          } else {
            botsStore.closeBotSettings();
            if (host === 'page') {
              onClosePage?.();
            }
          }
        }}
      >
        <span style={{ display: 'inline-flex', alignItems: 'center', gap: 3, maxWidth: '100%' }}>
          <IconChevronLeft size={13} />
          <span className="dsh-bots-ellipsis" title={bot.name}>{bot.name}</span>
        </span>
      </button>
      <span>/</span>
      <button
        type="button"
        className={`dsh-bots-settings-crumb-link ${!subpage ? 'dsh-bots-settings-crumb-current' : ''}`.trim()}
        onClick={() => {
          if (subpage) {
            void navigateWithGuard(() => setSubpage(null));
          }
        }}
      >
        {tr('bots.panel.settings.title', 'Settings')}
      </button>
      {currentMeta && (
        <>
          <span>/</span>
          <span className="dsh-bots-settings-crumb-current">{zh ? currentMeta.zh : currentMeta.en}</span>
        </>
      )}
    </div>
  );

  const runtimeLabel = !bot.agent || bot.agent === 'deepseek-harness'
    ? tr('bots.runtime.local', zh ? 'Wisle 内核' : 'Wisle Core')
    : bot.agent;

  const innerContent = (
    <>
      {undoAvatar && (
        <div className="dsh-bots-undo-bar">
          <span>{zh ? '已更新头像（8 秒内可撤销）' : 'Avatar updated (undo within 8s)'}</span>
          <button
            type="button"
            className="dsh-bots-undo-btn"
            onClick={async () => {
              const prev = undoAvatar;
              setUndoAvatar(null);
              await botsStore.updateBot(bot.id, { avatar: prev.avatar, avatarColor: prev.avatarColor });
            }}
          >
            <IconUndo size={11} />
            <span>{zh ? '撤销' : 'Undo'}</span>
          </button>
        </div>
      )}

      {subpage ? (
        renderSubpageBody(subpage, bot, registerLeaveGuard)
      ) : (
        <>
          {/* Hero profile card */}
          <div className="dsh-bots-settings-hero">
            <button
              ref={avatarBtnRef}
              type="button"
              className="dsh-bots-panel-avatar-trigger"
              aria-haspopup="dialog"
              aria-expanded={Boolean(pickerRect)}
              title={zh
                ? `点击或 ${typeof navigator !== 'undefined' && /Mac|iPhone|iPad|iPod/i.test(navigator.platform || navigator.userAgent || '') ? '⌘V' : 'Ctrl+V'} 粘贴图片更换头像`
                : 'Click or paste image to change avatar'}
              onClick={() => {
                const rect = avatarBtnRef.current?.getBoundingClientRect() ?? null;
                setPickerRect((prev) => (prev ? null : rect));
              }}
            >
              <BotAvatar
                botId={bot.id}
                avatar={bot.avatar}
                avatarColor={bot.avatarColor}
                name={bot.name}
                size={40}
                radius={10}
                paused={bot.paused}
              />
            </button>

            <div style={{ flex: 1, minWidth: 0 }}>
              {renaming ? (
                <input
                  type="text"
                  autoFocus
                  maxLength={64}
                  className="dsh-bots-pinput"
                  value={nameDraft}
                  onChange={(e) => setNameDraft(e.target.value)}
                  onBlur={() => void commitRename()}
                  onKeyDown={(e) => {
                    if (isImeComposing(e)) return;
                    if (e.key === 'Enter') {
                      void commitRename();
                    } else if (e.key === 'Escape') {
                      setRenaming(false);
                    }
                  }}
                />
              ) : (
                <div className="dsh-bots-name-row">
                  <span className="dsh-bots-ellipsis" title={bot.name} style={{ fontSize: 15, lineHeight: '22px', fontWeight: 600 }}>{bot.name}</span>
                  <button
                    type="button"
                    className="dsh-bots-pbtn dsh-bots-pbtn-xs dsh-bots-pbtn-icon"
                    title={tr('bots.row.rename', 'Rename')}
                    onClick={() => {
                      setNameDraft(bot.name);
                      setRenaming(true);
                    }}
                  >
                    <IconEdit size={12} />
                  </button>
                </div>
              )}
              <div className="dsh-bots-muted">
                {`${runtimeLabel} · ${bot.paused ? tr('bots.row.paused', 'Paused') : (zh ? '已启用' : 'Active')} · ${bot.hostName || (zh ? '本机' : 'Local')}`}
              </div>
            </div>

            <Button
              variant="outline"
              size="sm"
              shape="pill"
              onClick={() => botsStore.openModal({ kind: 'share', mode: 'export', botId: bot.id })}
            >
              <IconShare size={12} />
              <span>{zh ? '分享…' : 'Share…'}</span>
            </Button>
          </div>

          {/* Core inline toggles */}
          <SettingsGroup title={zh ? '基础与状态' : 'General'}>
            <SettingsRow
              title={zh ? '启用队友' : 'Enable teammate'}
              info={zh
                ? '开启后，此队友可正常响应消息并按计划运行定期巡视等后台任务。\n• 关闭后，会暂停响应新消息与所有定时任务，但保留该队友的人设、记忆、技能和历史会话等全部本地数据，随时可重新开启。'
                : 'When turned on, this teammate responds to messages and runs scheduled tasks such as periodic sweeps.\n• When turned off, responses and scheduled tasks pause, while persona, memory, skills, and session history remain intact and can be resumed anytime.'}
              control={(
                <Switch
                  checked={!bot.paused}
                  label={zh ? '已启用' : 'Active'}
                  onChange={() => void botsStore.updateBot(bot.id, { paused: !bot.paused })}
                />
              )}
            />

            <SettingsRow
              title={zh ? '连接桌宠' : 'Connect to desktop pet'}
              info={zh
                ? '开启后，桌面宠物的快捷会话和提醒会交由此队友处理（同一时间仅支持连接一位队友，开启会自动切换至此队友）。\n• 关闭后，解除桌面宠物与此队友的连接。'
                : 'When turned on, desktop pet quick chat and alerts are handled by this teammate (only one teammate can be connected at a time; turning this on switches the pet here).\n• When turned off, the desktop pet is disconnected from this teammate.'}
              control={(
                <Switch
                  checked={isPetBound}
                  label={zh ? '连接桌宠' : 'Connect to desktop pet'}
                  onChange={() => void botsStore.updateGlobalSettings({ petBotId: isPetBound ? null : bot.id })}
                />
              )}
            />

            <BotProjectBindingRow bot={bot} />

            <SettingsRow
              title={zh ? '工作项超时阈值' : 'Stale item threshold'}
              info={zh
                ? '设置工作项连续无进展超过多少天后标记为超时，同时适用于「已计划」和「进行中」的工作项。\n• 选择「永不」将关闭超时标记。'
                : 'Set how many days of inactivity before an item is marked stale. Applies to both planned and in-progress items.\n• Choose Never to disable stale markers.'}
              control={(
                <SettingsSelect
                  aria-label={zh ? '工作项超时阈值' : 'Stale item threshold'}
                  variant="inline"
                  size="sm"
                  align="end"
                  value={String(staleChoice)}
                  options={BOT_ITEMS_STALE_CHOICES.map((ch) => ({
                    id: String(ch),
                    label: ch === 'never' ? (zh ? '永不' : 'Never') : (zh ? `${ch} 天` : `${ch} days`),
                  }))}
                  onChange={(next) => {
                    const val = next === 'never' ? 'never' : Number(next);
                    void botsStore.updateBot(bot.id, { itemsStale: val } as Partial<BotRecord>);
                  }}
                />
              )}
            />
          </SettingsGroup>

          <SettingsGroup title={tr('settings.bots.notifications.title', 'Notifications')}>
            <SettingsRow
              title={tr('settings.bots.notifications.muteAll', 'Mute notifications')}
              info={tr('settings.bots.notifications.muteAllDescInfo', 'When enabled, desktop notifications from this teammate and its background tasks are silenced. Unread markers and pending alerts still appear in the app.')}
              control={(
                <Switch
                  checked={Boolean(bot.muted)}
                  label={tr('settings.bots.notifications.muteAll', 'Mute notifications')}
                  onChange={() => void botsStore.setBotMuted(bot.id, !bot.muted)}
                />
              )}
            />
            {([
              ['needsPermission', tr('settings.bots.notifications.needsPermission', 'Needs permission')],
              ['taskComplete', tr('settings.bots.notifications.taskComplete', 'Task complete')],
              ['couldNotFinish', tr('settings.bots.notifications.couldNotFinish', 'Could not finish')],
            ] as const).map(([key, label]) => (
              <SettingsRow
                key={key}
                title={label}
                control={(
                  <Switch
                    checked={Boolean(notif[key])}
                    label={label}
                    onChange={() => void botsStore.updateBot(bot.id, {
                      notifications: { ...notif, [key]: !notif[key] },
                    })}
                  />
                )}
              />
            ))}
          </SettingsGroup>

          {/* Core drill-down subpages always visible; advanced subpages collapsed by default */}
          <SettingsGroup title={zh ? '常用设置' : 'Core settings'}>
            {CORE_SUBPAGES.map((item) => (
              <div key={item.id} style={{ display: 'flex', alignItems: 'center', gap: 4 }}>
                <button
                  type="button"
                  data-settings-subpage-row={item.id}
                  className="dsh-bots-settings-nav-row"
                  style={{ flex: 1, minWidth: 0 }}
                  onClick={() => openSubpage(item.id)}
                >
                  <div className="dsh-bots-row-left" style={{ gap: 9 }}>
                    {renderSubpageIcon(item.id)}
                    <div style={{ minWidth: 0 }}>
                      <div style={{ fontWeight: 500 }}>{zh ? item.zh : item.en}</div>
                    </div>
                  </div>
                  <IconChevronRight size={14} style={{ opacity: 0.6 }} />
                </button>
                {item.infoZh || item.infoEn ? (
                  <InfoTip
                    subject={zh ? item.zh : item.en}
                    content={zh ? item.infoZh : item.infoEn}
                  />
                ) : null}
              </div>
            ))}
          </SettingsGroup>

          <SettingsGroup>
            <button
              type="button"
              data-dsh-bots-advanced-settings-toggle=""
              className="dsh-bots-settings-nav-row"
              aria-expanded={advancedOpen}
              onClick={() => setAdvancedOpen((prev) => !prev)}
            >
              <div className="dsh-bots-row-left" style={{ gap: 9 }}>
                <BotChevron open={advancedOpen} size={14} />
                <div style={{ minWidth: 0 }}>
                  <div style={{ fontWeight: 500 }}>
                    {zh ? `高级设置（${ADVANCED_SUBPAGES.length}）` : `Advanced settings (${ADVANCED_SUBPAGES.length})`}
                  </div>
                </div>
              </div>
            </button>
            <BotDisclosure open={advancedOpen}>
              <div className="dsh-bots-settings-advanced-list">
                {ADVANCED_SUBPAGES.map((item) => (
                  <div key={item.id} style={{ display: 'flex', alignItems: 'center', gap: 4 }}>
                    <button
                      type="button"
                      data-settings-subpage-row={item.id}
                      className="dsh-bots-settings-nav-row"
                      style={{ flex: 1, minWidth: 0 }}
                      onClick={() => openSubpage(item.id)}
                    >
                      <div className="dsh-bots-row-left" style={{ gap: 9 }}>
                        {renderSubpageIcon(item.id)}
                        <div style={{ minWidth: 0 }}>
                          <div style={{ fontWeight: 500 }}>{zh ? item.zh : item.en}</div>
                        </div>
                      </div>
                      <IconChevronRight size={14} style={{ opacity: 0.6 }} />
                    </button>
                    {item.infoZh || item.infoEn ? (
                      <InfoTip
                        subject={zh ? item.zh : item.en}
                        content={zh ? item.infoZh : item.infoEn}
                      />
                    ) : null}
                  </div>
                ))}
              </div>
            </BotDisclosure>
          </SettingsGroup>

          <button
            type="button"
            className="dsh-bots-pbtn dsh-bots-pbtn-danger"
            style={{ alignSelf: 'flex-start', marginTop: 4 }}
            onClick={() => botsStore.openModal({ kind: 'confirm-delete-bot', botId: bot.id })}
          >
            <IconTrash size={13} />
            <span>{tr('bots.row.delete', 'Delete bot')}</span>
          </button>
        </>
      )}

      <AvatarPickerPopover
        open={Boolean(pickerRect)}
        anchorRect={pickerRect}
        triggerRef={avatarBtnRef}
        onClose={() => setPickerRect(null)}
        botId={bot.id}
        hasExplicitColor={Boolean(normalizeBotAvatarColor(bot.avatarColor))}
        value={{
          avatar: bot.avatar || 'mascot:W1',
          avatarColor: normalizeBotAvatarColor(bot.avatarColor) ?? DEFAULT_BOT_AVATAR_COLOR,
        }}
        onChange={(next: AvatarPickerValue) => {
          const persisted = normalizeBotAvatarColor(bot.avatarColor);
          if (next.avatar === 'upload:pending') {
            if (next.avatarColor !== persisted) {
              void botsStore.updateBot(bot.id, { avatarColor: next.avatarColor });
            }
            return;
          }
          void botsStore.updateBot(bot.id, { avatar: next.avatar, avatarColor: next.avatarColor });
        }}
        onUploadCommit={handleUploadCommit}
      />
    </>
  );

  if (host === 'page') {
    return (
      <div
        ref={scrollContainerRef}
        className="dsh-bots-settings-page"
        data-dsh-bots-settings-host="page"
        tabIndex={-1}
        onPaste={handlePaste}
      >
        <div className="dsh-bots-settings-page-inner">
          {breadcrumb}
          {innerContent}
        </div>
      </div>
    );
  }

  return (
    <div
      className="dsh-bots-settings-panel"
      data-dsh-bots-settings-host="panel"
      tabIndex={-1}
      onPaste={handlePaste}
    >
      {breadcrumb}
      <div ref={scrollContainerRef} className="dsh-bots-settings-body">{innerContent}</div>
    </div>
  );
}
