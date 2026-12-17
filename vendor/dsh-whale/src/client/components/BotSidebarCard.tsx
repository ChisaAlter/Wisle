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
  botsStore,
  formatRelativeTime,
  useBotsLocale,
  useBotsState,
} from '../store/bots-store';
import type { BotChatRow, BotRecord } from '../store/rpc';
import { BotAvatar } from './BotAvatar';
import { BotChevron, BotDisclosure } from './BotDisclosure';
import { BotHoverCard } from './BotHoverCard';
import { BotSubChatList } from './BotSubChatList';
import { AccessibleMenu, SplitRow } from './Primitives';
import {
  IconBell,
  IconBellOff,
  IconChevronDown,
  IconChevronUp,
  IconCopy,
  IconEdit,
  IconEye,
  IconEyeOff,
  IconMoreHorizontal,
  IconPause,
  IconPlay,
  IconSettings,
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

function HighlightedSegments({ segments }: { segments: SearchTextSegment[] }) {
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

  if (typeof document === 'undefined') {
    return null;
  }

  const left = Math.max(8, Math.min(position.x, window.innerWidth - 210));
  const top = Math.max(8, Math.min(position.y, window.innerHeight - (manualSort ? 340 : 280)));
  const hasUnreadSignal = Boolean(bot.unread) || bot.dotState === 'failed' || (bot.upNextCount ?? 0) > 0;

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
                  message: zh ? '已复制队友路径' : 'Copied bot path',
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
  const chatTree = useBotsState((state) => state.chatsByBot[bot.id]);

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

  const scheduleHoverOpen = () => {
    if (renaming || menuPos) {
      return;
    }
    clearHoverTimers();
    openHoverTimer.current = window.setTimeout(() => {
      if (cardRef.current) {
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

  const { lineText, lineTone } = useMemo(() => {
    if (kickoffFailedTitle && !bot.paused && !bot.disconnected && needsYouCount === 0) {
      return { lineText: kickoffFailedTitle, lineTone: 'error' as const };
    }
    if (typeof bot.activityLine === 'string' && bot.activityLine.trim()) {
      const tone = needsYouCount > 0 || bot.dotState === 'permission'
        ? 'attention'
        : bot.dotState === 'working'
          ? 'working'
          : bot.dotState === 'failed'
            ? 'error'
            : 'default';
      return { lineText: bot.activityLine, lineTone: tone };
    }
    const resolved = bot.activityLine && typeof bot.activityLine === 'object'
      ? bot.activityLine
      : resolveBotRowActivityLine({
        disconnected: bot.disconnected,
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
    const text = botRowLineText(resolved, tr, waitFormatter) || bot.description || bot.purpose || '';
    const kind = resolved?.kind ?? '';
    const tone = kind === 'needYouElsewhere' || kind === 'usageLimit' || needsYouCount > 0
      ? 'attention'
      : kind === 'workingElsewhere' || kind === 'replying' || kind === 'reading'
        ? 'working'
        : 'default';
    return { lineText: text, lineTone: tone };
  }, [bot, kickoffFailedTitle, locale, needsYouCount, now, startingSessionIds, tr]);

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
      const foldKey = botChatFoldKey('local', bot.id, chatKey);
      const folded = chatFolds[foldKey] ? chatFolds[foldKey] === 'folded' : !chatFoldCounts(chat);
      if (!folded && workers.some((w) => w.sessionId === activeSessionId)) {
        return true;
      }
    }
    return false;
  }, [activeSessionId, bot.id, chatFolds, hideSleepingWorkers, isHomeSession, ownedChatTree, showExpandedTree]);

  const parentActive = isActive && !hasActiveVisibleChild;
  const hasActiveChild = isActive && hasActiveVisibleChild;
  const timeText = formatRelativeTime(bot.lastActiveAt ?? bot.updatedAt ?? bot.createdAt, now, locale);
  const avatarStatus = needsYouCount > 0 ? 'attention' : (bot.dotState ?? undefined);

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
        draggable={manualSort && !renaming}
        onDragStart={() => onDragStart?.(bot.id)}
        onDragEnd={onDragEnd}
        data-active={parentActive ? 'true' : 'false'}
        data-has-active-child={hasActiveChild ? 'true' : 'false'}
        data-unread={bot.unread ? 'true' : 'false'}
        data-dimmed={bot.paused || bot.disconnected ? 'true' : 'false'}
        data-menu-open={menuPos ? 'true' : 'false'}
        primaryRef={primaryBtnRef}
        primaryInteractive={!renaming}
        primaryAriaCurrent={parentActive ? 'page' : undefined}
        onPrimaryClick={() => {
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
                      botsStore.setRightPanelTab('home', bot.id);
                    }
                  });
                }}
              >
                {bot.upNextCount}
              </button>
            )}
            {manualSort && (
              <span className="dsh-bots-card-reorder-group">
                <button
                  type="button"
                  className="dsh-bots-icon-btn dsh-bots-icon-btn-sm"
                  data-dsh-bots-reorder="up"
                  disabled={!canMoveUp}
                  aria-label={zh ? `将 ${bot.name} 上移` : `Move ${bot.name} up`}
                  title={zh ? '上移（Alt+↑）' : 'Move up (Alt+Up)'}
                  onClick={(e) => {
                    e.stopPropagation();
                    onMoveUp?.();
                  }}
                >
                  <IconChevronUp size={12} />
                </button>
                <button
                  type="button"
                  className="dsh-bots-icon-btn dsh-bots-icon-btn-sm"
                  data-dsh-bots-reorder="down"
                  disabled={!canMoveDown}
                  aria-label={zh ? `将 ${bot.name} 下移` : `Move ${bot.name} down`}
                  title={zh ? '下移（Alt+↓）' : 'Move down (Alt+Down)'}
                  onClick={(e) => {
                    e.stopPropagation();
                    onMoveDown?.();
                  }}
                >
                  <IconChevronDown size={12} />
                </button>
              </span>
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
                aria-label={collapsed ? 'Expand chats' : 'Collapse chats'}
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
                  if (e.key === 'Enter') {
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
