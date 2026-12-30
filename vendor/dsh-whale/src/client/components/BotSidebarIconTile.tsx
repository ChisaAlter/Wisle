// Compact icon-grid tiles for WhaleIsle bots and groups in sidebar "icons" display mode.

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
  botRowLineText,
  botWaitTimeFormat,
  resolveBotRowActivityLine,
} from '../../shared/bot-sidebar-logic.js';
import {
  BOT_DRAG_TYPE,
  SESSION_DRAG_TYPE,
  botsStore,
  botTargetUxState,
  resolveBotAvatarDotState,
  useBotsLocale,
  useBotsState,
} from '../store/bots-store';
import type { BotGroupRecord, BotRecord, TargetUxState } from '../store/rpc';
import { normalizeTargetKind } from './bot-host-display';
import { BotAvatar, BotGroupAvatar } from './BotAvatar';
import { GroupContextMenu } from './BotGroupSidebarCard';
import { BotHoverCard } from './BotHoverCard';
import {
  BotContextMenu,
  HighlightedSegments,
  type BotCardSearchMatch,
  type SearchTextSegment,
} from './BotSidebarCard';
import { IconBellOff, IconMoreHorizontal } from './Icons';

export interface BotSidebarIconTileProps {
  bot: BotRecord;
  now: number;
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

export function BotSidebarIconTile({
  bot,
  now,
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
}: BotSidebarIconTileProps) {
  const { locale, tr } = useBotsLocale();
  const zh = locale === 'zh-CN';
  const activeBotId = useBotsState((state) => state.activeBotId);
  const activeGroupId = useBotsState((state) => state.activeGroupId);
  const chatTree = useBotsState((state) => state.chatsByBot[bot.id]);
  const needsYouCount = useBotsState((state) => state.needsYou[bot.id] ?? bot.needsYouCount ?? 0);
  const startingSessionIds = useBotsState((state) => state.startingSessionIds);
  const remoteTargetHealth = useBotsState((state) => state.remoteTargetHealth);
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

  const tileRef = useRef<HTMLDivElement | null>(null);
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
      if (tileRef.current) {
        setHoverRect(tileRef.current.getBoundingClientRect());
      }
    }, 420);
  };

  const scheduleHoverClose = () => {
    clearHoverTimers();
    closeHoverTimer.current = window.setTimeout(() => {
      setHoverRect(null);
    }, 120);
  };

  const targetKind = normalizeTargetKind(bot);
  const isPrimaryCloud = targetKind === 'primary-cloud';
  const effectiveDisconnected = Boolean(bot.disconnected) && !isPrimaryCloud;

  const lineText = useMemo(() => {
    if (activeUxKind) {
      return activeUxLabel;
    }
    if (effectiveDisconnected && targetKind !== 'local') {
      return zh ? '离线' : 'Offline';
    }
    if (typeof bot.activityLine === 'string' && bot.activityLine.trim()) {
      return bot.activityLine;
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
    return botRowLineText(resolved, tr, waitFormatter) || bot.description || bot.purpose || '';
  }, [activeUxKind, activeUxLabel, bot, effectiveDisconnected, locale, needsYouCount, now, startingSessionIds, targetKind, tr, zh]);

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
    menuTriggerRef.current = primaryBtnRef.current ?? tileRef.current;
    setMenuPos({ x: event.clientX, y: event.clientY });
  };

  const handlePrimaryKeyDown = (event: ReactKeyboardEvent<HTMLButtonElement>) => {
    if (!manualSort || renaming || !event.altKey) {
      return;
    }
    if ((event.key === 'ArrowUp' || event.key === 'ArrowLeft') && canMoveUp && onMoveUp) {
      event.preventDefault();
      event.stopPropagation();
      onMoveUp();
    } else if ((event.key === 'ArrowDown' || event.key === 'ArrowRight') && canMoveDown && onMoveDown) {
      event.preventDefault();
      event.stopPropagation();
      onMoveDown();
    }
  };

  const isActive = activeBotId === bot.id && !activeGroupId;
  const homeChat = useMemo(
    () => (chatTree?.chats ?? []).find((chat) => chat.origin === 'home' && !chat.closed) ?? null,
    [chatTree?.chats],
  );
  const homeSessionId = bot.chatSessionId ?? bot.homeSessionId ?? homeChat?.sessionId ?? homeChat?.chatId ?? null;
  const baseAvatarStatus = resolveBotAvatarDotState(bot, needsYouCount);
  const avatarStatus = activeUxKind
    ? (activeUxKind === 'sleeping' && needsYouCount > 0 ? 'attention' : activeUxKind)
    : baseAvatarStatus;
  const tooltip = lineText ? `${bot.name} · ${lineText}` : bot.name;

  return (
    <div
      className="dsh-bots-icon-tile-wrap"
      data-dragging={dragging ? 'true' : 'false'}
      data-drop-position={dropPosition ?? undefined}
      onDragOver={(e) => onDragOverCard?.(bot.id, e)}
      onDrop={(e) => onDropCard?.(bot.id, e)}
    >
      <div
        ref={tileRef}
        className="dsh-bots-icon-tile"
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
        data-active={isActive ? 'true' : 'false'}
        data-unread={bot.unread ? 'true' : 'false'}
        data-dimmed={bot.paused || (effectiveDisconnected && !activeUxKind) ? 'true' : 'false'}
        data-menu-open={menuPos ? 'true' : 'false'}
        onContextMenu={handleContextMenu}
        onMouseEnter={scheduleHoverOpen}
        onMouseLeave={scheduleHoverClose}
      >
        {renaming ? (
          <div className="dsh-bots-icon-tile-primary">
            <span className="dsh-bots-icon-tile-avatar">
              <BotAvatar
                botId={bot.id}
                host={bot}
                avatar={bot.avatar}
                avatarColor={bot.avatarColor}
                name={bot.name}
                size={36}
                radius={10}
                status={avatarStatus}
                unread={bot.unread}
                paused={bot.paused}
                usageLimit={Boolean(bot.usageLimit)}
              />
            </span>
            <input
              type="text"
              className="dsh-bots-inline-rename dsh-bots-icon-tile-rename"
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
          </div>
        ) : (
          <button
            ref={primaryBtnRef}
            type="button"
            className="dsh-bots-icon-tile-primary"
            title={tooltip}
            aria-label={tooltip}
            aria-current={isActive ? 'page' : undefined}
            onClick={() => void botsStore.openBotHome(bot.id)}
            onKeyDown={handlePrimaryKeyDown}
          >
            <span className="dsh-bots-icon-tile-avatar">
              <BotAvatar
                botId={bot.id}
                host={bot}
                avatar={bot.avatar}
                avatarColor={bot.avatarColor}
                name={bot.name}
                size={36}
                radius={10}
                status={avatarStatus}
                unread={bot.unread}
                paused={bot.paused}
                usageLimit={Boolean(bot.usageLimit)}
              />
              {(bot.upNextCount ?? 0) > 0 && (
                <span
                  className="dsh-bots-icon-tile-badge"
                  aria-label={`${tr('bots.upNext.title', 'Up next')}: ${bot.upNextCount}`}
                >
                  {(bot.upNextCount ?? 0) > 9 ? '9+' : bot.upNextCount}
                </span>
              )}
              {bot.muted && (
                <span className="dsh-bots-icon-tile-muted" aria-label={tr('bots.row.muted', 'Muted')}>
                  <IconBellOff size={8} />
                </span>
              )}
            </span>
            <span className="dsh-bots-icon-tile-name">
              {searchMatch?.matchedBy === 'name' ? (
                <HighlightedSegments segments={searchMatch.nameSegments} />
              ) : (
                bot.name
              )}
            </span>
          </button>
        )}

        {!renaming && (
          <button
            ref={moreBtnRef}
            type="button"
            className="dsh-bots-icon-btn dsh-bots-icon-tile-more"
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
            <IconMoreHorizontal size={12} />
          </button>
        )}
      </div>

      {menuPos && (
        <BotContextMenu
          bot={bot}
          position={menuPos}
          triggerRef={menuTriggerRef}
          contextTriggerRef={tileRef}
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

export interface BotGroupSidebarIconTileProps {
  group: BotGroupRecord;
  botsById: Map<string, BotRecord>;
  nameSegments?: SearchTextSegment[] | null;
}

export function BotGroupSidebarIconTile({
  group,
  botsById,
  nameSegments,
}: BotGroupSidebarIconTileProps) {
  const { locale } = useBotsLocale();
  const zh = locale === 'zh-CN';
  const activeGroupId = useBotsState((state) => state.activeGroupId);

  const [renaming, setRenaming] = useState(false);
  const [renameText, setRenameText] = useState(group.name);
  const [menuPos, setMenuPos] = useState<{ x: number; y: number } | null>(null);
  const tileRef = useRef<HTMLDivElement | null>(null);
  const primaryBtnRef = useRef<HTMLButtonElement | null>(null);
  const moreBtnRef = useRef<HTMLButtonElement | null>(null);
  const menuTriggerRef = useRef<HTMLElement | null>(null);

  useEffect(() => {
    setRenameText(group.name);
  }, [group.name]);

  const memberBots = useMemo(
    () => (group.members ?? []).map((m) => botsById.get(m.botId)).filter(Boolean) as BotRecord[],
    [botsById, group.members],
  );

  const commitRename = () => {
    const trimmed = renameText.trim();
    setRenaming(false);
    if (trimmed && trimmed !== group.name) {
      void botsStore.updateGroup(group.id, { name: trimmed.slice(0, 64) });
    } else {
      setRenameText(group.name);
    }
  };

  const handleContextMenu = (event: MouseEvent<HTMLDivElement>) => {
    event.preventDefault();
    event.stopPropagation();
    menuTriggerRef.current = primaryBtnRef.current ?? tileRef.current;
    setMenuPos({ x: event.clientX, y: event.clientY });
  };

  const isActive = activeGroupId === group.id;
  const memberNames = memberBots.map((b) => b.name).join(', ');
  const tooltip = memberNames ? `${group.name} (${memberNames})` : group.name;

  return (
    <div className="dsh-bots-icon-tile-wrap">
      <div
        ref={tileRef}
        className="dsh-bots-icon-tile"
        data-active={isActive ? 'true' : 'false'}
        data-unread={group.unread ? 'true' : 'false'}
        data-menu-open={menuPos ? 'true' : 'false'}
        onContextMenu={handleContextMenu}
      >
        {renaming ? (
          <div className="dsh-bots-icon-tile-primary">
            <span className="dsh-bots-icon-tile-avatar">
              <BotGroupAvatar members={memberBots} size={36} unread={group.unread} />
            </span>
            <input
              type="text"
              className="dsh-bots-inline-rename dsh-bots-icon-tile-rename"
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
                  setRenameText(group.name);
                  setRenaming(false);
                }
              }}
            />
          </div>
        ) : (
          <button
            ref={primaryBtnRef}
            type="button"
            className="dsh-bots-icon-tile-primary"
            title={tooltip}
            aria-label={tooltip}
            aria-current={isActive ? 'page' : undefined}
            onClick={() => botsStore.openGroup(group.id)}
          >
            <span className="dsh-bots-icon-tile-avatar">
              <BotGroupAvatar members={memberBots} size={36} unread={group.unread} />
            </span>
            <span className="dsh-bots-icon-tile-name">
              {nameSegments ? (
                <HighlightedSegments segments={nameSegments} />
              ) : (
                group.name
              )}
            </span>
          </button>
        )}

        {!renaming && (
          <button
            ref={moreBtnRef}
            type="button"
            className="dsh-bots-icon-btn dsh-bots-icon-tile-more"
            aria-label={zh ? `${group.name} 更多操作` : `${group.name} actions`}
            aria-haspopup="menu"
            aria-expanded={Boolean(menuPos)}
            onClick={(e) => {
              e.stopPropagation();
              if (menuPos) {
                setMenuPos(null);
                return;
              }
              const rect = e.currentTarget.getBoundingClientRect();
              menuTriggerRef.current = e.currentTarget;
              setMenuPos({ x: rect.left, y: rect.bottom + 4 });
            }}
          >
            <IconMoreHorizontal size={12} />
          </button>
        )}
      </div>

      {menuPos && (
        <GroupContextMenu
          group={group}
          position={menuPos}
          triggerRef={menuTriggerRef}
          contextTriggerRef={tileRef}
          onClose={() => setMenuPos(null)}
          onStartRename={() => setRenaming(true)}
        />
      )}
    </div>
  );
}
