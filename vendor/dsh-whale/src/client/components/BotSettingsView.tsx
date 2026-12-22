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
import { Button, SettingsGroup, SettingsRow, SettingsSelect, Switch } from './Primitives';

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

const SUBPAGE_META: Array<{ id: SubpageId; zh: string; en: string; descZh: string; descEn: string }> = [
  { id: 'agent', zh: '智能体和模型', en: 'Agent & model', descZh: '模型、推理强度与编码执行器', descEn: 'Model, effort & coding worker' },
  { id: 'permissions', zh: '权限', en: 'Permissions', descZh: '工具与文件写入权限', descEn: 'Tool & write permissions' },
  { id: 'computer', zh: '电脑与目录', en: 'Computer', descZh: '运行主机、数据目录与可写目录', descEn: 'Host, data & writable folders' },
  { id: 'look-around', zh: '定期巡视', en: 'Look around', descZh: '巡视周期与关注重点', descEn: 'Cadence & focus' },
  { id: 'soul', zh: '人设与灵魂', en: 'Identity & soul', descZh: '角色设定与行为准则', descEn: 'Role & guidelines' },
  { id: 'memory', zh: '记忆与笔记', en: 'Memory & notes', descZh: '长期笔记与记忆检索', descEn: 'Notes & memory search' },
  { id: 'connectors', zh: '连接器', en: 'Connectors', descZh: 'IM 渠道与本地 Webhook', descEn: 'IM channels & webhooks' },
  { id: 'who-can-ask', zh: '谁可以提问', en: 'Who can ask', descZh: '白名单与访问审批', descEn: 'Allowlist & approvals' },
  { id: 'tools', zh: '扩展工具', en: 'Tools', descZh: '专属外部工具连接', descEn: 'Dedicated external tools' },
  { id: 'skills', zh: '技能', en: 'Skills', descZh: '工作区技能目录', descEn: 'Workspace skill folders' },
  { id: 'sharing', zh: '分享与导入', en: 'Sharing', descZh: '脱敏导出与包导入', descEn: 'Export & import packages' },
  { id: 'inspector', zh: '指令与工具概览', en: 'Instructions & tools', descZh: '生效指令、工具与版本对比', descEn: 'Active instructions, tools & diffs' },
  { id: 'budget', zh: '费用预算与峰谷策略', en: 'Budget & off-peak', descZh: '日限额、自动挂起与峰谷调度', descEn: 'Daily limits & off-peak runs' },
];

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
    setSubpage((route?.page as SubpageId | null) ?? null);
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
        <span style={{ display: 'inline-flex', alignItems: 'center', gap: 3 }}>
          <IconChevronLeft size={13} />
          <span>{bot.name}</span>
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
          <span>{zh ? '已粘贴更新头像（8 秒内可撤销）' : 'Avatar updated from clipboard'}</span>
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
                <div style={{ display: 'inline-flex', alignItems: 'center', gap: 6 }}>
                  <span style={{ fontSize: 15, lineHeight: '22px', fontWeight: 600 }}>{bot.name}</span>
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
              title={zh ? '已启用' : 'Active'}
              description={zh ? '关闭后暂停响应与定时任务，保留数据。' : 'Pause responses and automations; keep data.'}
              control={(
                <Switch
                  checked={!bot.paused}
                  label={zh ? '已启用' : 'Active'}
                  onChange={() => void botsStore.updateBot(bot.id, { paused: !bot.paused })}
                />
              )}
            />

            <SettingsRow
              title={zh ? '绑定桌宠' : 'Bind to desktop pet'}
              description={zh ? '桌宠对话与提醒指向此队友。' : 'Connect desktop pet chat and alerts to this teammate.'}
              control={(
                <Switch
                  checked={isPetBound}
                  label={zh ? '绑定桌宠' : 'Bind to desktop pet'}
                  onChange={() => void botsStore.updateGlobalSettings({ petBotId: isPetBound ? null : bot.id })}
                />
              )}
            />

            <BotProjectBindingRow bot={bot} />

            <SettingsRow
              title={zh ? '陈旧工作项阈值' : 'Stale items threshold'}
              description={zh ? '已计划与进行中工作项共用。' : 'Applies to planned and active items.'}
              control={(
                <SettingsSelect
                  aria-label={zh ? '陈旧工作项阈值' : 'Stale items threshold'}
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
              description={tr('settings.bots.notifications.muteAllDesc', 'Silence desktop notifications for this teammate and its workers.')}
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

          {/* All drill-down subpage rows grouped into one clean Settings card */}
          <SettingsGroup title={zh ? '能力与高级设置' : 'Capabilities & settings'}>
            {SUBPAGE_META.map((item) => (
              <button
                key={item.id}
                type="button"
                data-settings-subpage-row={item.id}
                className="dsh-bots-settings-nav-row"
                onClick={() => openSubpage(item.id)}
              >
                <div className="dsh-bots-row-left" style={{ gap: 9 }}>
                  {renderSubpageIcon(item.id)}
                  <div style={{ minWidth: 0 }}>
                    <div style={{ fontWeight: 500 }}>{zh ? item.zh : item.en}</div>
                    <div className="dsh-bots-muted">{zh ? item.descZh : item.descEn}</div>
                  </div>
                </div>
                <IconChevronRight size={14} style={{ opacity: 0.6 }} />
              </button>
            ))}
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
