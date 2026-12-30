// Sidebar bot card with 36px mascot avatar, 11-tier activity line, inline rename,
// 8-item context menu, hover preview card, drag reorder, and expandable sub-chat tree.

import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type DragEvent,
  type KeyboardEvent as ReactKeyboardEvent,
  type MouseEvent,
} from 'react';
import {
  botChatFoldKey,
  botFoldLiveStatus,
  botHasSubChats,
  botOwnChatTree,
  botRowLineText,
  botWaitTimeFormat,
  chatFoldCounts,
  countLiveBotWorkspaces,
  resolveBotRowActivityLine,
} from '../../shared/bot-sidebar-logic.js';
import {
  BOT_DRAG_TYPE,
  SESSION_DRAG_TYPE,
  botsStore,
  botAutomationState,
  botTargetUxState,
  getSharedCloudV2SwitchController,
  useBotSwitchIssue,
  isBotHostSwitchAvailable,
  resolveBotAvatarDotState,
  useBotsLocale,
  useBotsState,
} from '../store/bots-store';
import type { BotChatRow, BotRecord, TargetUxState } from '../store/rpc';
import {
  botHostScopeOf,
  formatPlatformLabel,
  isCloudSandboxOrTargetBot,
  isDeviceSharedBot,
  normalizeTargetKind,
  resolveBotTargetRef,
  resolvePeerDeviceDisplayName,
} from './bot-host-display';
import { BotAvatar } from './BotAvatar';
import { BotChevron, BotDisclosure } from './BotDisclosure';
import { BotHoverCard } from './BotHoverCard';
import { BotSubChatList } from './BotSubChatList';
import { AccessibleMenu, SplitRow } from './Primitives';
import {
  BOT_CLOSE_POPOVERS_EVENT,
  formatBotRelativeTime,
  isImeComposing,
  stripMarkdownPreview,
} from './bot-ui-helpers';
import {
  IconBell,
  IconBellOff,
  IconChevronDown,
  IconChevronUp,
  IconCloud,
  IconCopy,
  IconEdit,
  IconEye,
  IconEyeOff,
  IconLaptop,
  IconMoreHorizontal,
  IconPause,
  IconPlay,
  IconSettings,
  IconShield,
  IconTrash,
} from './Icons';

export interface SearchTextSegment {
  text: string;
  marked: boolean;
}

export interface BotCardSearchMatch {
  matchedBy: 'name' | 'purpose';
  nameSegments: SearchTextSegment[];
  purpose?: { segments: SearchTextSegment[] } | null;
}

export interface BotSidebarCardProps {
  bot: BotRecord;
  now: number;
  collapsed: boolean;
  hideSleepingWorkers: boolean;
  manualSort: boolean;
  canMoveUp?: boolean;
  canMoveDown?: boolean;
  onMoveUp?: () => void;
  onMoveDown?: () => void;
  searchMatch?: BotCardSearchMatch | null;
  dragging?: boolean;
  dropPosition?: 'before' | 'after' | null;
  onDragStart?: (botId: string) => void;
  onDragOverCard?: (botId: string, event: DragEvent<HTMLDivElement>) => void;
  onDropCard?: (botId: string, event: DragEvent<HTMLDivElement>) => void;
  onDragEnd?: () => void;
}

export function HighlightedSegments({ segments }: { segments: SearchTextSegment[] }) {
  return (
    <>
      {segments.map((seg, idx) =>
        seg.marked ? (
          <mark key={idx} className="dsh-bots-mark">{seg.text}</mark>
        ) : (
          <span key={idx}>{seg.text}</span>
        ),
      )}
    </>
  );
}

export function BotContextMenu({
  bot,
  position,
  triggerRef,
  contextTriggerRef,
  manualSort = false,
  canMoveUp = false,
  canMoveDown = false,
  onMoveUp,
  onMoveDown,
  onClose,
  onStartRename,
}: {
  bot: BotRecord;
  position: { x: number; y: number };
  triggerRef?: { current: HTMLElement | null };
  contextTriggerRef?: { current: HTMLElement | null };
  manualSort?: boolean;
  canMoveUp?: boolean;
  canMoveDown?: boolean;
  onMoveUp?: () => void;
  onMoveDown?: () => void;
  onClose: () => void;
  onStartRename?: () => void;
}) {
  const { locale, tr } = useBotsLocale();
  const zh = locale === 'zh-CN';
  const switchProgress = useBotsState((state) => state.switchingBotIds[bot.id] ?? null);
  const allBots = useBotsState((state) => state.bots);
  const cloudDevices = useBotsState((state) => state.cloudDevices);
  const targetKind = normalizeTargetKind(bot);
  const isDeviceShared = isDeviceSharedBot(bot);
  const isCloudBot = isCloudSandboxOrTargetBot(bot);
  const canSwitchHost = !isDeviceShared && isBotHostSwitchAvailable();
  const peerDeviceName = isDeviceShared
    ? resolvePeerDeviceDisplayName(bot, allBots, cloudDevices) || (zh ? '其他设备' : 'Peer device')
    : '';
  const peerPlatform = isDeviceShared ? formatPlatformLabel(bot.originPlatform) : '';

  if (typeof document === 'undefined') {
    return null;
  }

  const left = Math.max(8, Math.min(position.x, window.innerWidth - 210));
  const top = Math.max(8, Math.min(position.y, window.innerHeight - (manualSort ? 376 : 316)));
  const hasUnreadSignal = Boolean(bot.unread) || bot.dotState === 'failed' || (bot.upNextCount ?? 0) > 0;
  const switchTargetKind: 'local' | 'primary-cloud' = isCloudBot ? 'local' : 'primary-cloud';
  const switchLabel = switchProgress?.state === 'confirming'
    ? (zh ? '正在确认切换结果…' : 'Confirming switch…')
    : switchProgress?.state === 'switching'
      ? (zh ? '正在切换运行环境…' : 'Switching host…')
      : targetKind !== 'local'
        ? (zh ? '移至本机' : 'Move to local')
        : (zh ? '移至云端' : 'Move to cloud');

  return (
    <AccessibleMenu
      open
      onClose={onClose}
      ariaLabel={zh ? `${bot.name} 操作菜单` : `${bot.name} actions`}
      triggerRef={triggerRef}
      contextTriggerRef={contextTriggerRef ?? triggerRef}
      style={{ left, top }}
    >
      <button
        type="button"
        role="menuitem"
        className="dsh-bots-menu-item"
        onClick={() => {
          onClose();
          if (onStartRename) {
            onStartRename();
          } else {
            botsStore.setSectionCollapsed(false);
            botsStore.openBotSettings(bot.id, { host: 'page' });
          }
        }}
      >
        <IconEdit size={14} />
        <span>{tr('bots.row.rename', 'Rename')}</span>
      </button>
      <button
        type="button"
        role="menuitem"
        className="dsh-bots-menu-item"
        onClick={() => {
          onClose();
          botsStore.openBotSettings(bot.id, { host: 'page' });
        }}
      >
        <IconSettings size={14} />
        <span>{tr('bots.row.settings', 'Bot settings…')}</span>
      </button>
      <button
        type="button"
        role="menuitem"
        className="dsh-bots-menu-item"
        onClick={() => {
          onClose();
          void botsStore.updateBot(bot.id, { paused: !bot.paused });
        }}
      >
        {bot.paused ? <IconPlay size={14} /> : <IconPause size={14} />}
        <span>{bot.paused ? tr('bots.row.resume', 'Resume bot') : tr('bots.row.pause', 'Pause bot')}</span>
      </button>
      <button
        type="button"
        role="menuitem"
        className="dsh-bots-menu-item"
        onClick={() => {
          onClose();
          void botsStore.setBotMuted(bot.id, !bot.muted);
        }}
      >
        {bot.muted ? <IconBell size={14} /> : <IconBellOff size={14} />}
        <span>{bot.muted ? tr('bots.row.unmute', 'Unmute notifications') : tr('bots.row.mute', 'Mute notifications')}</span>
      </button>
      {isDeviceShared && (
        <div
          className="dsh-bots-menu-info"
          data-bot-source-info="true"
          title={peerPlatform ? `${peerDeviceName} · ${peerPlatform}` : peerDeviceName}
        >
          <div className="dsh-bots-menu-info-title">
            <IconCloud size={13} />
            <span className="dsh-bots-ellipsis">
              {tr('bots.row.sourceDevice', zh ? `来源设备：${peerDeviceName}` : `Source device: ${peerDeviceName}`, { device: peerDeviceName })}
              {peerPlatform ? ` · ${peerPlatform}` : ''}
            </span>
          </div>
          <div className="dsh-bots-menu-info-hint">
            {tr('bots.row.peerManageHint', zh ? '仅可在来源设备切换运行位置或移除' : 'Switch run location or remove only on the source device')}
          </div>
        </div>
      )}
      {canSwitchHost && (
        <button
          type="button"
          role="menuitem"
          className="dsh-bots-menu-item"
          data-bot-action="switch-host"
          data-target-kind={switchTargetKind}
          disabled={Boolean(switchProgress)}
          aria-busy={Boolean(switchProgress) || undefined}
          onClick={(e) => {
            const rect = e.currentTarget.getBoundingClientRect();
            onClose();
            const v2Bridge = getSharedCloudV2SwitchController();
            if (v2Bridge?.openTargetMenu) {
              const opened = v2Bridge.openTargetMenu({
                entityKind: 'bot',
                entityId: bot.id,
                displayName: bot.name,
                currentTarget: resolveBotTargetRef(bot),
                botAutomationState: botAutomationState(bot),
                anchorRect: {
                  left: rect.left,
                  top: rect.top,
                  right: rect.right,
                  bottom: rect.bottom,
                  width: rect.width,
                  height: rect.height,
                },
              });
              if (opened) return;
            }
            void botsStore.requestBotTargetSwitch(bot.id, { kind: switchTargetKind });
          }}
        >
          {isCloudBot ? <IconLaptop size={14} /> : <IconCloud size={14} />}
          <span>{switchLabel}</span>
        </button>
      )}
      {manualSort && (
        <>
          <div className="dsh-bots-menu-sep" role="separator" />
          <button
            type="button"
            role="menuitem"
            className="dsh-bots-menu-item"
            disabled={!canMoveUp}
            onClick={() => {
              onClose();
              onMoveUp?.();
            }}
          >
            <IconChevronUp size={14} />
            <span>{tr('bots.row.moveUp', zh ? '上移' : 'Move up')}</span>
          </button>
          <button
            type="button"
            role="menuitem"
            className="dsh-bots-menu-item"
            disabled={!canMoveDown}
            onClick={() => {
              onClose();
              onMoveDown?.();
            }}
          >
            <IconChevronDown size={14} />
            <span>{tr('bots.row.moveDown', zh ? '下移' : 'Move down')}</span>
          </button>
        </>
      )}
      <div className="dsh-bots-menu-sep" role="separator" />
      <button
        type="button"
        role="menuitem"
        className="dsh-bots-menu-item"
        disabled={!bot.homePath}
        onClick={() => {
          onClose();
          if (bot.homePath) {
            void botsStore.copyToClipboard(bot.homePath).then((ok) => {
              if (ok) {
                botsStore.pushToast({
                  message: zh ? '已复制队友路径' : 'Copied teammate path',
                  tone: 'success',
                }, 2500);
              }
            });
          }
        }}
      >
        <IconCopy size={14} />
        <span>{tr('bots.row.copyPath', 'Copy Path')}</span>
      </button>
      <button
        type="button"
        role="menuitem"
        className="dsh-bots-menu-item"
        onClick={() => {
          onClose();
          const targetSessionId = hasUnreadSignal ? null : (bot.chatSessionId ?? bot.homeSessionId ?? null);
          void botsStore.markChatSeen(bot.id, targetSessionId, hasUnreadSignal);
          if (hasUnreadSignal && (bot.upNextCount ?? 0) > 0) {
            void botsStore.markUpNextSeen(bot.id);
          }
        }}
      >
        {hasUnreadSignal ? <IconEye size={14} /> : <IconEyeOff size={14} />}
        <span>{hasUnreadSignal ? tr('bots.row.markRead', 'Mark Read') : tr('bots.row.markUnread', 'Mark Unread')}</span>
      </button>
      {!isDeviceShared && (
        <>
          <div className="dsh-bots-menu-sep" role="separator" />
          <button
            type="button"
            role="menuitem"
            className="dsh-bots-menu-item"
            data-danger="true"
            onClick={() => {
              onClose();
              botsStore.openModal({ kind: 'confirm-delete-bot', botId: bot.id });
            }}
          >
            <IconTrash size={14} />
            <span>{tr('bots.row.delete', 'Delete bot')}</span>
          </button>
        </>
      )}
    </AccessibleMenu>
  );
}

export function BotSidebarCard({
  bot,
  now,
  collapsed,
  hideSleepingWorkers,
  manualSort,
  canMoveUp = false,
  canMoveDown = false,
  onMoveUp,
  onMoveDown,
  searchMatch,
  dragging,
  dropPosition,
  onDragStart,
  onDragOverCard,
  onDropCard,
  onDragEnd,
}: BotSidebarCardProps) {
  const { locale, tr } = useBotsLocale();
  const zh = locale === 'zh-CN';
  const activeBotId = useBotsState((state) => state.activeBotId);
  const activeGroupId = useBotsState((state) => state.activeGroupId);
  const activeSessionId = useBotsState((state) => state.activeSessionId);
  const chatFolds = useBotsState((state) => state.chatFolds);
  const needsYouCount = useBotsState((state) => state.needsYou[bot.id] ?? bot.needsYouCount ?? 0);
  const startingSessionIds = useBotsState((state) => state.startingSessionIds);
  const switchProgress = useBotsState((state) => state.switchingBotIds[bot.id] ?? null);
  const switchIssue = useBotSwitchIssue(bot.id);
  const chatTree = useBotsState((state) => state.chatsByBot[bot.id]);
  const remoteTargetHealth = useBotsState((state) => state.remoteTargetHealth);
  const hostScope = useMemo(() => botHostScopeOf(bot), [bot]);
  const targetUx = useMemo<TargetUxState | null>(
    () => (normalizeTargetKind(bot) !== 'local' ? botTargetUxState(bot, remoteTargetHealth) : null),
    [bot, remoteTargetHealth],
  );
  const activeUxKind = (
    targetUx?.kind === 'sleeping'
    || targetUx?.kind === 'warming'
    || targetUx?.kind === 'auth_expired'
    || targetUx?.kind === 'reconnecting'
  )
    ? targetUx.kind
    : null;
  const activeUxLabel = activeUxKind
    ? (zh
      ? targetUx?.label || (activeUxKind === 'sleeping' ? '休眠中' : activeUxKind === 'warming' ? '启动中' : activeUxKind === 'auth_expired' ? '需重新登录' : '网络重连中')
      : (activeUxKind === 'sleeping' ? 'Sleeping' : activeUxKind === 'warming' ? 'Starting' : activeUxKind === 'auth_expired' ? 'Sign in again' : 'Reconnecting'))
    : '';
  const isSwitching = Boolean(switchProgress) || bot.hostState === 'switching' || bot.hostState === 'confirming';
  const pendingDraftCount = bot.pendingDraftCount ?? 0;
  const pendingConflictCount = bot.pendingConflictCount ?? 0;
  const pendingReconcileOutboundCount = bot.pendingReconcileOutboundCount ?? 0;
  const isTakenOver = bot.hostState === 'taken_over';
  const isReconcilePending = bot.hostState === 'reconcile_pending'
    || pendingDraftCount > 0
    || pendingConflictCount > 0
    || pendingReconcileOutboundCount > 0;
  const reconcileStatusHint = useMemo(() => {
    if (!isTakenOver && !isReconcilePending) return null;
    if (pendingReconcileOutboundCount > 0) {
      return {
        text: zh
          ? `${pendingReconcileOutboundCount} 条外发待确认（已暂停重发）`
          : `${pendingReconcileOutboundCount} outbound sends pending (retry paused)`,
        tone: 'attention' as const,
      };
    }
    if (pendingDraftCount > 0 && pendingConflictCount > 0) {
      return {
        text: zh
          ? `${pendingDraftCount} 条草稿待同步 · ${pendingConflictCount} 处冲突`
          : `${pendingDraftCount} drafts to sync · ${pendingConflictCount} conflicts`,
        tone: 'attention' as const,
      };
    }
    if (pendingConflictCount > 0) {
      return {
        text: zh
          ? `${pendingConflictCount} 处内容冲突待解决`
          : `${pendingConflictCount} content conflicts to resolve`,
        tone: 'attention' as const,
      };
    }
    if (pendingDraftCount > 0) {
      return {
        text: zh
          ? `${pendingDraftCount} 条离线草稿待同步`
          : `${pendingDraftCount} offline draft(s) to sync`,
        tone: 'default' as const,
      };
    }
    if (isReconcilePending) {
      return {
        text: zh ? '离线改动待处理' : 'Offline changes pending resolution',
        tone: 'attention' as const,
      };
    }
    return {
      text: zh ? '离线后已由云端接管' : 'Taken over by cloud',
      tone: 'default' as const,
    };
  }, [isReconcilePending, isTakenOver, pendingConflictCount, pendingDraftCount, pendingReconcileOutboundCount, zh]);

  const cardRef = useRef<HTMLDivElement | null>(null);
  const primaryBtnRef = useRef<HTMLButtonElement | null>(null);
  const moreBtnRef = useRef<HTMLButtonElement | null>(null);
  const menuTriggerRef = useRef<HTMLElement | null>(null);
  const openHoverTimer = useRef<number | null>(null);
  const closeHoverTimer = useRef<number | null>(null);

  const [renaming, setRenaming] = useState(false);
  const [renameText, setRenameText] = useState(bot.name);
  const [menuPos, setMenuPos] = useState<{ x: number; y: number } | null>(null);
  const [hoverRect, setHoverRect] = useState<DOMRect | null>(null);

  useEffect(() => {
    setRenameText(bot.name);
  }, [bot.name]);

  const clearHoverTimers = useCallback(() => {
    if (openHoverTimer.current !== null) {
      window.clearTimeout(openHoverTimer.current);
      openHoverTimer.current = null;
    }
    if (closeHoverTimer.current !== null) {
      window.clearTimeout(closeHoverTimer.current);
      closeHoverTimer.current = null;
    }
  }, []);

  useEffect(() => clearHoverTimers, [clearHoverTimers]);

  useEffect(() => {
    if (typeof window === 'undefined') return undefined;
    const closeHover = () => {
      clearHoverTimers();
      setHoverRect(null);
    };
    window.addEventListener(BOT_CLOSE_POPOVERS_EVENT, closeHover);
    return () => window.removeEventListener(BOT_CLOSE_POPOVERS_EVENT, closeHover);
  }, [clearHoverTimers]);

  useEffect(() => {
    clearHoverTimers();
    setHoverRect(null);
  }, [activeBotId, activeGroupId, activeSessionId, clearHoverTimers]);

  const scheduleHoverOpen = () => {
    if (renaming || menuPos || (typeof document !== 'undefined' && document.querySelector('[aria-modal="true"]'))) {
      return;
    }
    clearHoverTimers();
    openHoverTimer.current = window.setTimeout(() => {
      if (cardRef.current && !(typeof document !== 'undefined' && document.querySelector('[aria-modal="true"]'))) {
        setHoverRect(cardRef.current.getBoundingClientRect());
      }
    }, 420);
  };

  const scheduleHoverClose = () => {
    clearHoverTimers();
    closeHoverTimer.current = window.setTimeout(() => {
      setHoverRect(null);
    }, 120);
  };

  const kickoffFailedTitle = bot.kickoff?.status === 'failed'
    ? (bot.kickoff.failure === 'quota'
      ? tr('bots.firstScreen.titleQuota', 'Model quota reached')
      : bot.kickoff.failure === 'model'
        ? tr('bots.firstScreen.titleModel', 'Connect a model to continue')
        : tr('bots.firstScreen.titleFailed', 'First message incomplete'))
    : undefined;

  const baseDotState = resolveBotAvatarDotState(bot, needsYouCount);
  const effectiveDotState = activeUxKind
    ? (activeUxKind === 'sleeping' && needsYouCount > 0 ? 'attention' : activeUxKind)
    : baseDotState;

  const targetKind = normalizeTargetKind(bot);
  const isPrimaryCloud = targetKind === 'primary-cloud';
  const effectiveDisconnected = Boolean(bot.disconnected) && !isPrimaryCloud;

  const { lineText, lineTone } = useMemo(() => {
    if (activeUxKind) {
      return {
        lineText: activeUxLabel,
        lineTone: targetUx?.tone === 'warn' ? 'attention' as const : 'default' as const,
      };
    }
    if (effectiveDisconnected && targetKind !== 'local') {
      // Bot avatar already carries the bottom-right cloud/origin badge; keep line 2 concise.
      return { lineText: zh ? '离线' : 'Offline', lineTone: 'default' as const };
    }
    if (kickoffFailedTitle && !bot.paused && !bot.disconnected && needsYouCount === 0) {
      return { lineText: kickoffFailedTitle, lineTone: 'error' as const };
    }
    if (
      reconcileStatusHint
      && !bot.paused
      && !bot.disconnected
      && needsYouCount === 0
      && effectiveDotState !== 'working'
      && effectiveDotState !== 'failed'
      && effectiveDotState !== 'permission'
      && effectiveDotState !== 'attention'
      && !(typeof bot.activityLine === 'string' && bot.activityLine.trim())
    ) {
      return { lineText: reconcileStatusHint.text, lineTone: reconcileStatusHint.tone };
    }
    if (typeof bot.activityLine === 'string' && bot.activityLine.trim()) {
      const tone = needsYouCount > 0 || effectiveDotState === 'permission' || effectiveDotState === 'attention'
        ? 'attention'
        : effectiveDotState === 'working'
          ? 'working'
          : effectiveDotState === 'failed'
            ? 'error'
            : 'default';
      return { lineText: stripMarkdownPreview(bot.activityLine, 120), lineTone: tone };
    }
    const objLine = bot.activityLine && typeof bot.activityLine === 'object' ? bot.activityLine : null;
    const staleNeedYouObj = Boolean(
      objLine?.kind === 'needYouElsewhere'
      && needsYouCount === 0
      && bot.chatDotState !== 'permission',
    );
    const shouldPromoteNeedYou = Boolean(
      needsYouCount > 0
      && objLine
      && !['disconnected', 'paused', 'usageLimit', 'needYouElsewhere'].includes(objLine.kind),
    );
    const resolved = objLine && !staleNeedYouObj && !shouldPromoteNeedYou
      ? (objLine.kind === 'needYouElsewhere' && needsYouCount > 0
        ? { ...objLine, count: needsYouCount }
        : objLine)
      : resolveBotRowActivityLine({
        disconnected: effectiveDisconnected,
        hostName: bot.hostName,
        paused: bot.paused,
        chatSessionId: bot.chatSessionId ?? bot.homeSessionId,
        chatPaneKey: bot.chatPaneKey,
        rows: bot.rows ?? [],
        links: bot.links ?? [],
        waits: bot.waits ?? [],
        workers: bot.workers,
        itemsNeedingYou: needsYouCount,
        usageLimit: bot.usageLimit,
        description: bot.description ?? bot.purpose ?? '',
        startingSessionIds: new Set(startingSessionIds),
        now,
      });
    const waitFormatter = (ts: number) =>
      new Intl.DateTimeFormat(locale, botWaitTimeFormat(ts, now) as Intl.DateTimeFormatOptions).format(new Date(ts));
    const text = stripMarkdownPreview(
      botRowLineText(resolved, tr, waitFormatter) || bot.description || bot.purpose || '',
      120,
    );
    const kind = resolved?.kind ?? '';
    const tone = kind === 'needYouElsewhere' || kind === 'usageLimit' || needsYouCount > 0
      ? 'attention'
      : kind === 'workingElsewhere' || kind === 'replying' || kind === 'reading'
        ? 'working'
        : 'default';
    return { lineText: text, lineTone: tone };
  }, [activeUxKind, activeUxLabel, bot, effectiveDisconnected, effectiveDotState, kickoffFailedTitle, locale, needsYouCount, now, reconcileStatusHint, startingSessionIds, targetKind, targetUx?.tone, tr, zh]);

  const foldSignal = useMemo(() => {
    if (!collapsed) {
      return null;
    }
    const statuses: string[] = [];
    for (const chat of chatTree?.chats ?? []) {
      for (const worker of chat.running ?? []) {
        if (worker.state === 'needs-you') {
          statuses.push('permission');
        } else if (worker.state === 'running' || worker.state === 'working') {
          statuses.push('working');
        } else if (worker.state === 'failed') {
          statuses.push('failed');
        }
      }
    }
    const counts = countLiveBotWorkspaces(statuses);
    if (bot.workers) {
      counts.permission += bot.workers.permission ?? 0;
      counts.working += bot.workers.working ?? 0;
      counts.failed += bot.workers.failed ?? 0;
    }
    return botFoldLiveStatus(counts) as 'permission' | 'working' | 'failed' | null;
  }, [bot.workers, chatTree?.chats, collapsed]);

  const commitRename = () => {
    const trimmed = renameText.trim();
    setRenaming(false);
    if (trimmed && trimmed !== bot.name) {
      void botsStore.updateBot(bot.id, { name: trimmed.slice(0, 64) });
    } else {
      setRenameText(bot.name);
    }
  };

  const handleContextMenu = (event: MouseEvent<HTMLDivElement>) => {
    event.preventDefault();
    event.stopPropagation();
    clearHoverTimers();
    setHoverRect(null);
    menuTriggerRef.current = primaryBtnRef.current ?? cardRef.current;
    setMenuPos({ x: event.clientX, y: event.clientY });
  };

  const handlePrimaryKeyDown = (event: ReactKeyboardEvent<HTMLButtonElement>) => {
    if (!manualSort || renaming || !event.altKey) {
      return;
    }
    if (event.key === 'ArrowUp' && canMoveUp && onMoveUp) {
      event.preventDefault();
      event.stopPropagation();
      onMoveUp();
    } else if (event.key === 'ArrowDown' && canMoveDown && onMoveDown) {
      event.preventDefault();
      event.stopPropagation();
      onMoveDown();
    }
  };

  const isActive = activeBotId === bot.id && !activeGroupId;
  const hasSubChats = useMemo(
    () => botHasSubChats(chatTree, hideSleepingWorkers),
    [chatTree, hideSleepingWorkers],
  );
  const showExpandedTree = hasSubChats && !collapsed;
  const ownedChatTree = useMemo(
    () => (chatTree ? (botOwnChatTree(chatTree) as { chats?: BotChatRow[] }) : null),
    [chatTree],
  );
  const homeChat = useMemo(
    () => (ownedChatTree?.chats ?? []).find((chat) => chat.origin === 'home' && !chat.closed) ?? null,
    [ownedChatTree],
  );
  const homeSessionId = bot.chatSessionId ?? bot.homeSessionId ?? homeChat?.sessionId ?? homeChat?.chatId ?? null;
  const isHomeSession = !activeSessionId || (homeSessionId !== null && activeSessionId === homeSessionId);
  const hasActiveVisibleChild = useMemo(() => {
    if (!showExpandedTree || !activeSessionId || isHomeSession) {
      return false;
    }
    const openChats = (ownedChatTree?.chats ?? []).filter((chat) => !chat.closed);
    for (const chat of openChats) {
      const chatKey = chat.sessionId || chat.chatId || (chat as { id?: string }).id || '';
      const isHome = chat.origin === 'home';
      if (!isHome && (chat.sessionId === activeSessionId || chat.chatId === activeSessionId)) {
        return true;
      }
      const workers = [...(chat.running ?? []), ...(chat.finished ?? [])].filter(
        (w) => !hideSleepingWorkers || w.state !== 'sleeping',
      );
      if (workers.length === 0) {
        continue;
      }
      if (isHome) {
        if (workers.some((w) => w.sessionId === activeSessionId)) {
          return true;
        }
        continue;
      }
      const foldKey = botChatFoldKey(hostScope, bot.id, chatKey);
      const folded = chatFolds[foldKey] ? chatFolds[foldKey] === 'folded' : !chatFoldCounts(chat);
      if (!folded && workers.some((w) => w.sessionId === activeSessionId)) {
        return true;
      }
    }
    return false;
  }, [activeSessionId, bot.id, chatFolds, hideSleepingWorkers, hostScope, isHomeSession, ownedChatTree, showExpandedTree]);

  const parentActive = isActive && !hasActiveVisibleChild;
  const hasActiveChild = isActive && hasActiveVisibleChild;
  const timeText = formatBotRelativeTime(bot.lastActiveAt ?? bot.updatedAt ?? bot.createdAt, now, locale);
  const avatarStatus = effectiveDotState;

  return (
    <div
      className="dsh-bots-card-wrap"
      data-dragging={dragging ? 'true' : 'false'}
      data-drop-position={dropPosition ?? undefined}
      onDragOver={(e) => onDragOverCard?.(bot.id, e)}
      onDrop={(e) => onDropCard?.(bot.id, e)}
    >
      <SplitRow
        ref={cardRef}
        className="dsh-bots-card"
        draggable={!renaming}
        onDragStart={(e) => {
          clearHoverTimers();
          setHoverRect(null);
          const dragSessionId = botsStore.prepareSessionDrag(bot, homeSessionId, 'dsh-bots:home');
          if (e.dataTransfer) {
            e.dataTransfer.effectAllowed = manualSort ? 'copyMove' : 'copy';
            if (dragSessionId) {
              e.dataTransfer.setData(SESSION_DRAG_TYPE, dragSessionId);
            } else {
              e.dataTransfer.setData(BOT_DRAG_TYPE, bot.id);
            }
            if (manualSort) {
              e.dataTransfer.setData('text/plain', dragSessionId ?? bot.id);
            }
          }
          if (manualSort) {
            onDragStart?.(bot.id);
          }
        }}
        onDragEnd={onDragEnd}
        data-active={parentActive ? 'true' : 'false'}
        data-has-active-child={hasActiveChild ? 'true' : 'false'}
        data-unread={bot.unread ? 'true' : 'false'}
        data-dimmed={bot.paused || (effectiveDisconnected && !activeUxKind) ? 'true' : 'false'}
        data-menu-open={menuPos ? 'true' : 'false'}
        primaryRef={primaryBtnRef}
        primaryInteractive={!renaming}
        primaryAriaCurrent={parentActive ? 'page' : undefined}
        onPrimaryClick={() => {
          clearHoverTimers();
          setHoverRect(null);
          if (!renaming) {
            void botsStore.openBotHome(bot.id);
          }
        }}
        onPrimaryKeyDown={handlePrimaryKeyDown}
        onContextMenu={handleContextMenu}
        onMouseEnter={scheduleHoverOpen}
        onMouseLeave={scheduleHoverClose}
        trailing={!renaming ? (
          <div className="dsh-bots-card-actions">
            {(bot.upNextCount ?? 0) > 0 && (
              <button
                type="button"
                className="dsh-bots-upnext-pill"
                title={tr('bots.upNext.title', 'Up next')}
                aria-label={`${tr('bots.upNext.title', 'Up next')}: ${bot.upNextCount}`}
                onClick={(e) => {
                  e.stopPropagation();
                  void botsStore.markUpNextSeen(bot.id);
                  void botsStore.openBotHome(bot.id).finally(() => {
                    if (botsStore.getState().activeBotId === bot.id) {
                      botsStore.openTaskDeck(bot.id, { open: true });
                    }
                  });
                }}
              >
                {bot.upNextCount}
              </button>
            )}
            <button
              ref={moreBtnRef}
              type="button"
              className="dsh-bots-icon-btn dsh-bots-icon-btn-sm dsh-bots-card-more-btn"
              aria-label={zh ? `${bot.name} 更多操作` : `${bot.name} actions`}
              aria-haspopup="menu"
              aria-expanded={Boolean(menuPos)}
              onClick={(e) => {
                e.stopPropagation();
                clearHoverTimers();
                setHoverRect(null);
                if (menuPos) {
                  setMenuPos(null);
                  return;
                }
                const rect = e.currentTarget.getBoundingClientRect();
                menuTriggerRef.current = e.currentTarget;
                setMenuPos({ x: rect.left, y: rect.bottom + 4 });
              }}
            >
              <IconMoreHorizontal size={13} />
            </button>
            {hasSubChats && (
              <button
                type="button"
                className="dsh-bots-card-fold-btn"
                data-collapsed={collapsed ? 'true' : 'false'}
                data-has-signal={foldSignal ? 'true' : 'false'}
                aria-expanded={!collapsed}
                aria-label={collapsed ? (zh ? '展开会话' : 'Expand sessions') : (zh ? '收起会话' : 'Collapse sessions')}
                onClick={(e) => {
                  e.stopPropagation();
                  botsStore.toggleBotCollapsed(bot.id);
                }}
              >
                <BotChevron open={!collapsed} size={14} />
                {foldSignal && (
                  <span className="dsh-bots-fold-dot" data-signal={foldSignal} />
                )}
              </button>
            )}
          </div>
        ) : undefined}
      >
        <BotAvatar
          botId={bot.id}
          host={bot}
          avatar={bot.avatar}
          avatarColor={bot.avatarColor}
          name={bot.name}
          size={28}
          radius={8}
          status={avatarStatus}
          statusLabel={!bot.usageLimit && !bot.paused && avatarStatus === 'failed' ? kickoffFailedTitle : undefined}
          unread={bot.unread}
          paused={bot.paused}
          usageLimit={Boolean(bot.usageLimit)}
        />

        <div className="dsh-bots-card-body">
          <div className="dsh-bots-card-top">
            {renaming ? (
              <input
                type="text"
                className="dsh-bots-inline-rename"
                value={renameText}
                maxLength={64}
                autoFocus
                onClick={(e) => e.stopPropagation()}
                onChange={(e) => setRenameText(e.target.value)}
                onBlur={commitRename}
                onKeyDown={(e) => {
                  if (e.key === 'Enter' && !isImeComposing(e)) {
                    e.preventDefault();
                    commitRename();
                  } else if (e.key === 'Escape') {
                    e.preventDefault();
                    setRenameText(bot.name);
                    setRenaming(false);
                  }
                }}
              />
            ) : (
              <span className="dsh-bots-card-name">
                {searchMatch?.matchedBy === 'name' ? (
                  <HighlightedSegments segments={searchMatch.nameSegments} />
                ) : (
                  bot.name
                )}
              </span>
            )}
            {!renaming && isSwitching && (
              <span
                className="dsh-bots-switch-dot dsh-bots-pulse"
                data-switch-state={switchProgress?.state ?? bot.hostState ?? 'switching'}
                title={
                  switchProgress?.state === 'confirming' || bot.hostState === 'confirming'
                    ? (zh ? '正在确认切换结果…' : 'Confirming switch result…')
                    : (zh ? '正在切换运行环境…' : 'Switching execution host…')
                }
                aria-label={
                  switchProgress?.state === 'confirming' || bot.hostState === 'confirming'
                    ? (zh ? '正在确认切换结果' : 'Confirming switch result')
                    : (zh ? '切换中' : 'Switching')
                }
              />
            )}
            {!renaming && !isSwitching && (isReconcilePending || isTakenOver) && reconcileStatusHint && (
              <span
                className="dsh-bots-reconcile-dot"
                data-reconcile-state={isReconcilePending ? 'reconcile_pending' : 'taken_over'}
                title={reconcileStatusHint.text}
                aria-label={reconcileStatusHint.text}
              />
            )}
            {!renaming && bot.muted && (
              <span
                className="dsh-bots-muted-badge"
                title={tr('bots.row.mutedTooltip', 'Notifications muted for this bot')}
                aria-label={tr('bots.row.muted', 'Muted')}
              >
                <IconBellOff size={11} />
              </span>
            )}
            {!renaming && timeText && (
              <span className="dsh-bots-card-time">{timeText}</span>
            )}
          </div>

          <div className="dsh-bots-card-sub">
            <span className="dsh-bots-card-line" data-tone={lineTone}>
              {searchMatch?.matchedBy === 'purpose' && searchMatch.purpose ? (
                <HighlightedSegments segments={searchMatch.purpose.segments} />
              ) : (
                lineText
              )}
            </span>
          </div>
        </div>
      </SplitRow>

      {switchIssue && activeSessionId !== homeSessionId && (
        <div className="dsh-bots-feedback" data-bot-switch-issue={bot.id} data-tone="error">
          <span role="alert">{switchIssue.text}</span>
          {switchIssue.retry && (
            <button className="dsh-bots-feedback-action" type="button" onClick={() => void switchIssue.retry?.()}>
              {zh ? '重试' : 'Retry'}
            </button>
          )}
          <button className="dsh-bots-feedback-action" type="button" onClick={switchIssue.dismiss}>
            {zh ? '关闭' : 'Dismiss'}
          </button>
        </div>
      )}

      <BotDisclosure open={showExpandedTree} className="dsh-bots-sublist-disclosure">
        <BotSubChatList
          bot={bot}
          now={now}
          hideSleepingWorkers={hideSleepingWorkers}
        />
      </BotDisclosure>

      {menuPos && (
        <BotContextMenu
          bot={bot}
          position={menuPos}
          triggerRef={menuTriggerRef}
          contextTriggerRef={cardRef}
          manualSort={manualSort}
          canMoveUp={canMoveUp}
          canMoveDown={canMoveDown}
          onMoveUp={onMoveUp}
          onMoveDown={onMoveDown}
          onClose={() => setMenuPos(null)}
          onStartRename={() => setRenaming(true)}
        />
      )}

      {hoverRect && !menuPos && !renaming && (
        <BotHoverCard
          bot={bot}
          anchorRect={hoverRect}
          now={now}
          statusLine={lineText}
          onMouseEnter={clearHoverTimers}
          onMouseLeave={scheduleHoverClose}
          onClose={() => setHoverRect(null)}
        />
      )}
    </div>
  );
}
