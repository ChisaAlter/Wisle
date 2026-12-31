// Bot Conversation Header chrome (leading bot chip + Home/Side switch + new chat menu,
// header actions for Home/Chats/Files/Settings/Pause) and HOC frame wrapper for paused banner
// and first-run kickoff overlay.

import { createContext, useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { hasDefaultSideChatTitle, orderBotChats } from '../../shared/bot-sidebar-logic.js';
import {
  botsStore,
  botTargetUxState,
  resolveConversationAvatarStatus,
  useBotBySessionId,
  useBotsLocale,
  useBotsState,
} from '../store/bots-store';
import { RPC_METHODS, callBotRpc, type BotChatRow, type BotRecord } from '../store/rpc';
import { BotAvatar, type AvatarStatusKind } from './BotAvatar';
import { normalizeTargetKind, resolvePeerDeviceDisplayName } from './bot-host-display';
import { AccessibleMenu } from './Primitives';
import {
  IconAlertTriangle,
  IconCheck,
  IconChevronDown,
  IconHome,
  IconMessageSquare,
  IconPause,
  IconPlay,
  IconSettings,
} from './Icons';

export interface BotHeaderSlotProps {
  sessionId?: string;
  useSessions?: <T>(selector: (state: { byId?: Record<string, { presentation?: { owner?: string } }> }) => T) => T;
}

function resolveChatsForBot(chats: BotChatRow[] | undefined, bot: BotRecord): BotChatRow[] {
  const ordered = orderBotChats((chats ?? []).filter((chat) => !chat.closed)) as BotChatRow[];
  if (ordered.length > 0) {
    return ordered;
  }
  const homeSid = bot.chatSessionId ?? bot.homeSessionId;
  return homeSid ? [{ chatId: homeSid, sessionId: homeSid, origin: 'home', title: 'Main session' }] : [];
}

function isHomeChat(chat: BotChatRow, homeSessionId: string | null): boolean {
  return chat.origin === 'home' || chat.sessionId === homeSessionId;
}

function isActiveChat(chat: BotChatRow, sessionId: string | undefined): boolean {
  return Boolean(sessionId) && (chat.sessionId === sessionId || chat.chatId === sessionId);
}

export function BotSessionTabLeading({ sessionId }: BotHeaderSlotProps) {
  const bot = useBotBySessionId(sessionId);
  if (!bot) {
    return null;
  }
  return (
    <BotAvatar
      botId={bot.id}
      host={bot}
      avatar={bot.avatar}
      avatarColor={bot.avatarColor}
      name={bot.name}
      size={18}
      radius={5}
    />
  );
}

export function BotConversationLeading({ sessionId }: BotHeaderSlotProps) {
  const bot = useBotBySessionId(sessionId);
  const { locale, tr } = useBotsLocale();
  const chatTree = useBotsState((state) => (bot ? state.chatsByBot[bot.id] : undefined));
  const liveNeedsYou = useBotsState((state) => (bot ? (state.needsYou[bot.id] ?? bot.needsYouCount ?? 0) : 0));
  const remoteTargetHealth = useBotsState((state) => state.remoteTargetHealth);
  const [menuOpen, setMenuOpen] = useState(false);
  const [pillRevealed, setPillRevealed] = useState(false);
  const pillRef = useRef<HTMLButtonElement | null>(null);
  const [menuAnchor, setMenuAnchor] = useState<{ left: number; top: number } | null>(null);

  const allChats = useMemo(
    () => (bot ? resolveChatsForBot(chatTree?.chats, bot) : []),
    [bot, chatTree?.chats],
  );

  if (!bot) {
    return null;
  }

  const homeSessionId = bot.chatSessionId ?? bot.homeSessionId ?? allChats[0]?.sessionId ?? null;
  const activeChat = allChats.find((chat) => isActiveChat(chat, sessionId))
    ?? allChats.find((chat) => isHomeChat(chat, homeSessionId))
    ?? allChats[0];
  const chatLabel = (chat: BotChatRow) => (isHomeChat(chat, homeSessionId)
    ? tr('bots.chats.home', 'Home Chat')
    : (chat.title || (chat.origin === 'automation'
      ? tr('bots.chats.kindAutomation', 'Automation')
      : tr('bots.chats.kindSide', 'Side chat'))));
  const openChat = (chat: BotChatRow) => {
    if (isHomeChat(chat, homeSessionId)) {
      void botsStore.openBotHome(bot.id);
    } else {
      botsStore.openBotChat(bot.id, chat.sessionId);
    }
  };
  const activeIsHome = activeChat ? isHomeChat(activeChat, homeSessionId) : true;
  const defaultSide = !activeIsHome && activeChat && hasDefaultSideChatTitle(activeChat, bot.name);
  const activeLabel = defaultSide
    ? tr('bots.chats.kindSide', 'Side session')
    : activeChat ? chatLabel(activeChat) : tr('bots.chats.home', 'Home Chat');
  const pillTooltip = `${bot.name} · ${activeLabel}`;
  const kickoffStatusLabel = bot.kickoff?.status === 'failed'
    ? (bot.kickoff.failure === 'quota'
      ? tr('bots.firstScreen.titleQuota', 'Model quota reached')
      : bot.kickoff.failure === 'model'
        ? tr('bots.firstScreen.titleModel', 'Connect a model to continue')
        : tr('bots.firstScreen.titleFailed', 'First message incomplete'))
    : undefined;

  const targetUx = bot && normalizeTargetKind(bot) !== 'local'
    ? botTargetUxState(bot, remoteTargetHealth)
    : null;
  const activeUxKind = (
    targetUx?.kind === 'sleeping'
    || targetUx?.kind === 'warming'
    || targetUx?.kind === 'auth_expired'
    || targetUx?.kind === 'reconnecting'
  )
    ? targetUx.kind
    : null;
  const headerAvatarStatus: AvatarStatusKind | undefined = activeUxKind
    ?? resolveConversationAvatarStatus(bot, liveNeedsYou);

  return (
    <div
      className="dsh-bots-conv-lead"
      data-dsh-bots-conv-leading={bot.id}
      data-conversation-leading-title="true"
    >
      <div
        className="dsh-bots-pmenu-wrap"
        onPointerEnter={(event) => {
          if (event.pointerType !== 'touch') {
            setPillRevealed(true);
          }
        }}
        onPointerLeave={(event) => {
          if (event.pointerType !== 'touch') {
            setPillRevealed(false);
          }
        }}
      >
        <button
          ref={pillRef}
          type="button"
          className="dsh-bots-conv-pill"
          aria-label={pillTooltip}
          aria-haspopup="menu"
          aria-expanded={menuOpen}
          data-revealed={menuOpen || pillRevealed ? 'true' : 'false'}
          data-default-side={defaultSide || undefined}
          title={pillTooltip}
          onClick={() => {
            if (menuOpen) {
              setMenuOpen(false);
            } else {
              const rect = pillRef.current?.getBoundingClientRect();
              setMenuAnchor(rect ? { left: rect.left, top: rect.bottom + 6 } : { left: 16, top: 44 });
              setMenuOpen(true);
            }
          }}
        >
          <BotAvatar
            botId={bot.id}
            host={bot}
            avatar={bot.avatar}
            avatarColor={bot.avatarColor}
            name={bot.name}
            size={20}
            radius={5}
            status={headerAvatarStatus}
            statusLabel={!bot.usageLimit && !bot.paused && headerAvatarStatus === 'failed' ? kickoffStatusLabel : undefined}
            paused={bot.paused}
            usageLimit={Boolean(bot.usageLimit)}
          />
          {!activeIsHome && (
            <span className="dsh-bots-conv-pill-icon" aria-hidden="true">
              <IconMessageSquare size={14} />
            </span>
          )}
          <span className="dsh-bots-reveal-label">
            <span className="dsh-bots-reveal-clip">
              <span className="dsh-bots-reveal-text">
                <span className="dsh-bots-conv-pill-botname">{bot.name}</span>
                <span className="dsh-bots-conv-pill-dot" aria-hidden="true">·</span>
                <span className="dsh-bots-conv-pill-chatname">
                  {activeLabel}
                  {allChats.length > 1 ? ` (${allChats.length})` : ''}
                </span>
              </span>
            </span>
          </span>
          <span className="dsh-bots-conv-pill-arrow" aria-hidden="true">
            <IconChevronDown size={14} />
          </span>
        </button>

        {menuOpen && (
          <AccessibleMenu
            open={menuOpen}
            onClose={() => setMenuOpen(false)}
            ariaLabel={pillTooltip}
            triggerRef={pillRef}
            closeOnScroll
            className="dsh-bots-pmenu dsh-bots-pmenu-left"
            data-dsh-bots-popover="conv-chats"
            style={{
              position: 'fixed',
              left: menuAnchor?.left ?? 16,
              top: menuAnchor?.top ?? 44,
              minWidth: 220,
              maxWidth: 320,
            }}
          >
            {allChats.map((chat) => {
              const isHome = isHomeChat(chat, homeSessionId);
              const selected = isActiveChat(chat, sessionId) || (activeChat?.chatId === chat.chatId);
              const label = chatLabel(chat);
              return (
                <button
                  key={chat.chatId}
                  type="button"
                  className="dsh-bots-pmenu-item"
                  role="menuitemradio"
                  aria-checked={selected}
                  aria-selected={selected}
                  title={label}
                  onClick={() => {
                    setMenuOpen(false);
                    openChat(chat);
                  }}
                >
                  {isHome ? <IconHome size={13} /> : <IconMessageSquare size={13} />}
                  <span className="dsh-bots-pmenu-item-label">{label}</span>
                  {selected && <IconCheck size={13} className="dsh-bots-pmenu-check" />}
                </button>
              );
            })}
            <div className="dsh-bots-pmenu-sep" role="separator" />
            <button
              type="button"
              className="dsh-bots-pmenu-item"
              role="menuitem"
              onClick={() => {
                setMenuOpen(false);
                void botsStore.startSideChat(bot.id);
              }}
            >
              <IconMessageSquare size={13} />
              <span>{locale === 'zh-CN' ? '新建支线会话' : 'New side session'}</span>
            </button>
            <button
              type="button"
              className="dsh-bots-pmenu-item"
              role="menuitem"
              onClick={() => {
                setMenuOpen(false);
                void botsStore.resetBotHomeChat(bot.id);
              }}
            >
              <IconHome size={13} />
              <span>
                {locale === 'zh-CN' ? '新建主会话' : 'New main session'}
              </span>
            </button>
          </AccessibleMenu>
        )}
      </div>
    </div>
  );
}

export function BotConversationActions({ sessionId }: BotHeaderSlotProps) {
  const bot = useBotBySessionId(sessionId);
  const { locale, tr } = useBotsLocale();

  if (!bot) {
    return null;
  }

  const pauseLabel = bot.paused ? tr('bots.row.resume', 'Resume bot') : tr('bots.row.pause', 'Pause bot');
  const settingsLabel = locale === 'zh-CN' ? '队友设置' : 'Teammate settings';

  return (
    <div className="dsh-bots-conv-actions" data-dsh-bots-conv-actions={bot.id}>
      <span className="dsh-bots-conv-actions-sep" aria-hidden="true" />
      <div
        className="dsh-bots-conv-toolbar"
        data-pinned={bot.paused ? 'true' : 'false'}
      >
        <button
          type="button"
          className="dsh-bots-conv-toolbar-btn dsh-bots-conv-toolbar-icon-btn"
          title={pauseLabel}
          aria-label={pauseLabel}
          aria-pressed={Boolean(bot.paused)}
          data-dsh-bots-conv-action="pause"
          onClick={() => void botsStore.updateBot(bot.id, { paused: !bot.paused })}
        >
          {bot.paused ? <IconPlay size={16} /> : <IconPause size={16} />}
        </button>
        <button
          type="button"
          className="dsh-bots-conv-toolbar-btn dsh-bots-conv-toolbar-icon-btn"
          title={settingsLabel}
          aria-label={settingsLabel}
          data-dsh-bots-conv-action="settings"
          onClick={() => botsStore.openBotSettings(bot.id, { host: 'page' })}
        >
          <IconSettings size={16} />
        </button>
      </div>
    </div>
  );
}

export interface BotFirstScreenSurfaceValue {
  mode: 'dock' | 'overlay';
  collapsed: boolean;
  setCollapsed: (next: boolean | ((prev: boolean) => boolean)) => void;
}

export const BotFirstScreenSurfaceContext = createContext<BotFirstScreenSurfaceValue | null>(null);

export interface BotConversationFrameProps {
  children: ReactNode;
  sessionId?: string | null;
  renderFirstScreen?: (bot: BotRecord, onDismiss: () => void) => ReactNode;
  renderTaskDeck?: (bot: BotRecord, sessionId: string) => ReactNode;
}

function isEditableTarget(target: EventTarget | null): boolean {
  if (!target || typeof target !== 'object') {
    return false;
  }
  const el = target as HTMLElement;
  const tag = typeof el.tagName === 'string' ? el.tagName.toUpperCase() : '';
  if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') {
    return true;
  }
  return Boolean(el.isContentEditable || el.closest?.('[contenteditable="true"]'));
}

const FOREGROUND_OVERLAY_SELECTOR = [
  '[role="dialog"][aria-modal="true"]:not([aria-hidden="true"])',
  '[role="alertdialog"][aria-modal="true"]:not([aria-hidden="true"])',
  '.dsh-bots-pmenu',
  '.dsh-bots-modal',
  '.dsh-bots-popover',
  '[role="menu"]:not([aria-hidden="true"])',
  '[role="listbox"]:not([aria-hidden="true"])',
].join(', ');

function hasForegroundOverlayOpen(): boolean {
  if (typeof document === 'undefined') {
    return false;
  }
  return Boolean(document.querySelector(FOREGROUND_OVERLAY_SELECTOR));
}

export function BotConversationFrame({
  children,
  sessionId,
  renderFirstScreen,
  renderTaskDeck,
}: BotConversationFrameProps) {
  const { locale, tr } = useBotsLocale();
  const zh = locale === 'zh-CN';
  const activeBotId = useBotsState((state) => state.activeBotId);
  const activeSessionId = useBotsState((state) => state.activeSessionId);
  const bots = useBotsState((state) => state.bots);
  const cloudDevices = useBotsState((state) => state.cloudDevices);
  const remoteTargetHealth = useBotsState((state) => state.remoteTargetHealth);
  const offlineActiveBotBanner = useBotsState((state) => state.offlineActiveBotBanner);
  const effectiveSessionId = sessionId !== undefined ? sessionId : activeSessionId;
  const bot = useBotsState((state) => {
    if (sessionId !== undefined) {
      return sessionId ? state.sessionToBotIndex.get(sessionId) ?? null : null;
    }
    if (activeBotId) {
      return state.bots.find((entry) => entry.id === activeBotId) ?? null;
    }
    return activeSessionId ? state.sessionToBotIndex.get(activeSessionId) ?? null : null;
  });

  const frameRef = useRef<HTMLDivElement | null>(null);
  const [dismissedKeys, setDismissedKeys] = useState<Record<string, boolean>>({});
  const [collapsedKeys, setCollapsedKeys] = useState<Record<string, boolean>>({});

  // Mirror live composer CSS vars published on `[data-conversation-scroll]` onto
  // `.dsh-bots-conv-frame` so floating Task Deck and Pending Jump Pill inherit them
  // (never mirror `--dsh-conversation-viewport-height`, which excludes `.dsh-bots-first-dock`).
  useEffect(() => {
    const frame = frameRef.current;
    if (!bot || !frame) {
      return undefined;
    }
    const VAR_NAMES = ['--dsh-composer-height', '--dsh-composer-live-height'] as const;
    let scrollerObserver: MutationObserver | null = null;
    let observedScroller: HTMLElement | null = null;

    const syncVars = (scroller: HTMLElement | null) => {
      if (!scroller) return;
      for (const name of VAR_NAMES) {
        const value = scroller.style.getPropertyValue(name);
        if (value === frame.style.getPropertyValue(name)) continue;
        if (value) frame.style.setProperty(name, value);
        else frame.style.removeProperty(name);
      }
    };

    const bindScroller = () => {
      const next = frame.querySelector<HTMLElement>('[data-conversation-scroll]');
      if (next === observedScroller) {
        syncVars(next);
        return;
      }
      scrollerObserver?.disconnect();
      scrollerObserver = null;
      observedScroller = next;
      syncVars(next);
      if (next && typeof MutationObserver !== 'undefined') {
        scrollerObserver = new MutationObserver(() => syncVars(next));
        scrollerObserver.observe(next, { attributes: true, attributeFilter: ['style'] });
      }
    };

    bindScroller();
    let treeObserver: MutationObserver | null = null;
    if (typeof MutationObserver !== 'undefined') {
      treeObserver = new MutationObserver(() => {
        if (observedScroller && observedScroller.isConnected) return;
        bindScroller();
      });
      treeObserver.observe(frame, { childList: true, subtree: true });
    }
    return () => {
      treeObserver?.disconnect();
      scrollerObserver?.disconnect();
      for (const name of VAR_NAMES) {
        frame.style.removeProperty(name);
      }
    };
  }, [bot?.id, effectiveSessionId]);

  const kickoff = bot?.kickoff ?? null;
  const hasActiveKickoff = Boolean(kickoff && kickoff.status && kickoff.status !== 'ready');
  const isFirstRun = Boolean(bot && (bot as BotRecord & { firstRun?: boolean }).firstRun && hasActiveKickoff);
  const isHome = Boolean(bot) && effectiveSessionId === (bot?.chatSessionId ?? bot?.homeSessionId);
  const kickoffKey = bot && hasActiveKickoff
    ? `${bot.id}:${kickoff?.attemptId ?? kickoff?.updatedAt ?? ''}`
    : null;
  const showFirstScreen = Boolean(
    bot && isHome && isFirstRun && kickoffKey && !dismissedKeys[kickoffKey] && renderFirstScreen,
  );
  const isFailed = kickoff?.status === 'failed';
  const isCollapsed = Boolean(kickoffKey && collapsedKeys[kickoffKey]);
  const isDocked = isFailed || isCollapsed;

  const setCollapsed = useCallback(
    (next: boolean | ((prev: boolean) => boolean)) => {
      if (!kickoffKey) {
        return;
      }
      setCollapsedKeys((prev) => {
        const cur = Boolean(prev[kickoffKey]);
        const value = typeof next === 'function' ? next(cur) : next;
        if (value === cur) {
          return prev;
        }
        return { ...prev, [kickoffKey]: value };
      });
    },
    [kickoffKey],
  );

  const handleDismiss = useCallback(() => {
    if (!bot || !kickoffKey) {
      return;
    }
    setDismissedKeys((prev) => ({ ...prev, [kickoffKey]: true }));
    if (kickoff?.status === 'failed') {
      void callBotRpc(RPC_METHODS.KICKOFF_DISMISS, {
        botId: bot.id,
        ...(kickoff.attemptId ? { attemptId: kickoff.attemptId } : {}),
      })
        .then(() => botsStore.refresh())
        .catch(() => {});
    }
  }, [bot, kickoff?.attemptId, kickoff?.status, kickoffKey]);

  useEffect(() => {
    if (!showFirstScreen) {
      return undefined;
    }
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key !== 'Escape' || event.defaultPrevented) {
        return;
      }
      if (hasForegroundOverlayOpen()) {
        return;
      }
      if (isDocked && isEditableTarget(event.target)) {
        return;
      }
      handleDismiss();
    };
    document.addEventListener('keydown', handleKeyDown);
    return () => document.removeEventListener('keydown', handleKeyDown);
  }, [handleDismiss, isDocked, showFirstScreen]);

  const surfaceValue = useMemo<BotFirstScreenSurfaceValue>(
    () => ({
      mode: isDocked ? 'dock' : 'overlay',
      collapsed: isCollapsed,
      setCollapsed,
    }),
    [isCollapsed, isDocked, setCollapsed],
  );

  if (!bot) {
    const showOfflinePeerBanner = Boolean(
      offlineActiveBotBanner
      && (
        (effectiveSessionId && offlineActiveBotBanner.sessionId === effectiveSessionId)
        || (!effectiveSessionId && activeBotId === offlineActiveBotBanner.botId)
      ),
    );
    if (!showOfflinePeerBanner || !offlineActiveBotBanner) {
      return <>{children}</>;
    }
    const offlineBot = bots.find((entry) => entry.id === offlineActiveBotBanner.botId) ?? null;
    const offlineDeviceName = resolvePeerDeviceDisplayName(
      {
        id: offlineActiveBotBanner.botId,
        activeHostKind: offlineBot ? normalizeTargetKind(offlineBot) : 'peer-device',
        shareSource: offlineBot?.shareSource ?? 'live-peer',
        originMachineId: offlineActiveBotBanner.originMachineId,
        originHostName: offlineActiveBotBanner.originHostName,
      },
      bots,
      cloudDevices,
    ) || offlineActiveBotBanner.originHostName || (zh ? '其他设备' : 'Other device');
    const bannerMessage = tr(
      'bots.offline.banner',
      zh
        ? `设备 ${offlineDeviceName} 已离线，重新上线后会自动恢复连接。`
        : `Device ${offlineDeviceName} is offline. The connection will restore automatically when back online.`,
      { device: offlineDeviceName },
    );
    return (
      <div
        className="dsh-bots-conv-frame"
        data-dsh-bots-conv-frame={offlineActiveBotBanner.botId}
        data-dsh-bot-rightbar="none"
      >
        <div
          className="dsh-bots-offline-banner dsh-bots-offline-banner-inline"
          role="status"
          data-dsh-bots-offline-banner="true"
        >
          <div className="dsh-bots-offline-banner-body">
            <IconAlertTriangle size={14} style={{ flexShrink: 0 }} />
            <span className="dsh-bots-offline-banner-text">{bannerMessage}</span>
          </div>
        </div>
        {children}
      </div>
    );
  }

  const showPausedBanner = Boolean(bot.paused);
  const targetUx = normalizeTargetKind(bot) === 'primary-cloud'
    ? botTargetUxState(bot, remoteTargetHealth)
    : null;
  const targetStateBarKind = (
    targetUx?.kind === 'sleeping'
    || targetUx?.kind === 'warming'
    || targetUx?.kind === 'auth_expired'
  )
    ? targetUx.kind
    : null;
  const targetStateLabel = targetStateBarKind
    ? (zh
      ? targetUx?.label || (targetStateBarKind === 'sleeping' ? '休眠中' : targetStateBarKind === 'warming' ? '启动中' : '需重新登录')
      : (targetStateBarKind === 'sleeping' ? 'Sleeping' : targetStateBarKind === 'warming' ? 'Starting' : 'Sign in again'))
    : '';
  const resolvedBotSessionId = effectiveSessionId || bot.chatSessionId || bot.homeSessionId || '';
  const taskDeckNode = renderTaskDeck ? renderTaskDeck(bot, resolvedBotSessionId) : null;

  if (!showPausedBanner && !targetStateBarKind && !showFirstScreen && !taskDeckNode) {
    return <>{children}</>;
  }

  const firstScreenNode = showFirstScreen && renderFirstScreen ? (
    <BotFirstScreenSurfaceContext.Provider value={surfaceValue}>
      {renderFirstScreen(bot, handleDismiss)}
    </BotFirstScreenSurfaceContext.Provider>
  ) : null;

  return (
    <div
      ref={frameRef}
      className="dsh-bots-conv-frame"
      data-dsh-bots-conv-frame={bot.id}
      data-dsh-bot-rightbar="none"
    >
      {targetStateBarKind && (
        <div
          className="dsh-bots-offline-banner dsh-bots-offline-banner-inline"
          role="status"
          data-dsh-bots-target-state={targetStateBarKind}
          style={{ padding: '6px 12px' }}
        >
          <div className="dsh-bots-offline-banner-body">
            <span
              aria-hidden="true"
              className={targetStateBarKind === 'warming' ? 'dsh-bots-pulse' : undefined}
              style={{
                width: 6,
                height: 6,
                borderRadius: 999,
                flexShrink: 0,
                background: targetStateBarKind === 'auth_expired'
                  ? 'var(--dsw-alias-state-warn-primary)'
                  : 'var(--dsw-alias-state-idle-primary)',
              }}
            />
            <span className="dsh-bots-offline-banner-text">{targetStateLabel}</span>
          </div>
        </div>
      )}
      {showPausedBanner && (
        <div className="dsh-bots-paused-banner" role="status">
          <div className="dsh-bots-paused-banner-left">
            <IconAlertTriangle size={14} />
            <span>
              {tr('bots.paused.banner', 'Paused. Nothing runs for you until you turn it back on.')}
            </span>
          </div>
          <button
            type="button"
            className="dsh-bots-pbtn dsh-bots-pbtn-xs"
            onClick={() => void botsStore.updateBot(bot.id, { paused: false })}
          >
            <IconPlay size={11} />
            <span>{tr('bots.paused.resumeAction', 'Resume')}</span>
          </button>
        </div>
      )}
      {firstScreenNode && isDocked && (
        <div
          className="dsh-bots-first-dock"
          data-dsh-bots-first-surface="dock"
          data-collapsed={isCollapsed ? 'true' : 'false'}
        >
          {firstScreenNode}
        </div>
      )}
      {children}
      {taskDeckNode}
      {firstScreenNode && !isDocked && (
        <div className="dsh-bots-first-overlay" data-dsh-bots-first-surface="overlay">
          {firstScreenNode}
        </div>
      )}
    </div>
  );
}
