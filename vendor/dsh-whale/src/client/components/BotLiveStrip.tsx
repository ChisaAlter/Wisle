// BotLiveStrip (empty-collapsing single-line bar for `conversation.input.dock`)
// and BotPendingJumpPill (mounts outside `.composerDockSlot` when scrolled up
// with pending approvals or worktree reviews).

import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
} from 'react';
import { createPortal } from 'react-dom';
import {
  botsStore,
  useBotById,
  useBotBySessionId,
  useBotsLocale,
  useBotsState,
} from '../store/bots-store';
import { listBotProjects, type BotProjectOption, type BotRecord } from '../store/rpc';
import {
  isElementBehindModal,
  useBotTaskDeck,
  useTaskDeckOpenState,
  type TaskDeckCtxLike,
} from '../hooks/useBotTaskDeck';
import {
  IconAlertTriangle,
  IconCheck,
  IconChevronDown,
  IconChevronUp,
  IconFolder,
  IconSettings,
} from './Icons';

function resolveBotAndSession(
  explicitBotId: string | undefined,
  explicitSessionId: string | undefined,
  botFromId: BotRecord | null,
  botFromSession: BotRecord | null,
  activeBotId: string | null,
  activeSessionId: string | null,
  bots: readonly BotRecord[],
): { bot: BotRecord | null; sessionId: string } {
  const bot = botFromId
    ?? botFromSession
    ?? (explicitBotId ? bots.find((b) => b.id === explicitBotId) ?? null : null)
    ?? (!explicitSessionId && activeBotId ? bots.find((b) => b.id === activeBotId) ?? null : null);
  const sessionId = explicitSessionId
    || bot?.chatSessionId
    || bot?.homeSessionId
    || activeSessionId
    || '';
  return { bot, sessionId };
}

function basenameOf(rawPath: string | null | undefined): string {
  if (!rawPath || typeof rawPath !== 'string') return '';
  const clean = rawPath.replace(/[/\\]+$/u, '');
  const parts = clean.split(/[/\\]/u);
  return parts[parts.length - 1] || clean;
}

// ---- BotLiveStrip (`conversation.input.dock`) ----

export interface BotLiveStripProps {
  readonly sessionId?: string;
  readonly botId?: string;
  readonly ctx?: TaskDeckCtxLike | null;
}

export function BotLiveStrip({ sessionId, botId, ctx }: BotLiveStripProps) {
  const { locale } = useBotsLocale();
  const zh = locale === 'zh-CN';
  const botFromId = useBotById(botId);
  const botFromSession = useBotBySessionId(sessionId);
  const activeBotId = useBotsState((state) => state.activeBotId);
  const activeSessionId = useBotsState((state) => state.activeSessionId);
  const bots = useBotsState((state) => state.bots);

  const resolved = resolveBotAndSession(
    botId,
    sessionId,
    botFromId,
    botFromSession,
    activeBotId,
    activeSessionId,
    bots,
  );
  const bot = resolved.bot;
  const effectiveBotId = bot?.id ?? '';
  const effectiveSessionId = resolved.sessionId;

  const { open: deckOpen, toggle: toggleDeck } = useTaskDeckOpenState(effectiveSessionId);
  const { snapshot, actions } = useBotTaskDeck(ctx, effectiveBotId, effectiveSessionId);

  // Pending approvals for delegated subagents are answered in the OWNING BOT's
  // home conversation, never inside the child session: when this strip renders
  // inside a worker (child) session, the 待审批 pill's jump target is the chat
  // that owns the worker row (the bot home conversation).
  const ownerChatSessionId = useBotsState((state) => {
    const tree = effectiveBotId ? state.chatsByBot?.[effectiveBotId] : null;
    if (!tree || !Array.isArray(tree.chats) || !effectiveSessionId) return null;
    for (const chat of tree.chats) {
      for (const pool of [chat.running, chat.finished]) {
        if (!Array.isArray(pool)) continue;
        if (pool.some((w) => w && w.sessionId === effectiveSessionId)) {
          return chat.sessionId || null;
        }
      }
    }
    return null;
  });

  const [projects, setProjects] = useState<BotProjectOption[]>([]);
  const [menuOpen, setMenuOpen] = useState(false);
  const [switchingId, setSwitchingId] = useState<string | null>(null);
  const [menuPos, setMenuPos] = useState<{ left: number; top: number; minWidth: number } | null>(null);

  const triggerRef = useRef<HTMLButtonElement | null>(null);
  const menuRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    if (!effectiveBotId) return undefined;
    let cancelled = false;
    void listBotProjects()
      .then((list) => {
        if (!cancelled) setProjects(list);
      })
      .catch(() => {
        // Non-fatal.
      });
    return () => { cancelled = true; };
  }, [effectiveBotId]);

  const computeAnchorPosition = useCallback(() => {
    const trigger = triggerRef.current;
    if (!trigger || typeof window === 'undefined') return;
    const rect = trigger.getBoundingClientRect();
    const pad = 8;
    const menuEl = menuRef.current;
    const measuredH = menuEl?.getBoundingClientRect().height || 180;
    const measuredW = Math.max(220, menuEl?.getBoundingClientRect().width || 240);
    // Prefer opening upward above the composer dock pill; flip below only if insufficient space above
    let top = rect.top - measuredH - 6;
    if (top < pad) {
      top = Math.min(window.innerHeight - measuredH - pad, rect.bottom + 6);
    }
    top = Math.max(pad, top);
    let left = rect.left;
    if (left + measuredW > window.innerWidth - pad) {
      left = Math.max(pad, window.innerWidth - pad - measuredW);
    }
    setMenuPos({
      left: Math.round(left),
      top: Math.round(top),
      minWidth: Math.max(220, Math.round(rect.width)),
    });
  }, []);

  useLayoutEffect(() => {
    if (!menuOpen) return;
    computeAnchorPosition();
  }, [menuOpen, projects.length, computeAnchorPosition]);

  // Dismiss body-portaled dropdown on outside pointer, Escape, scroll, or resize (always resets aria-expanded)
  useEffect(() => {
    if (!menuOpen || typeof document === 'undefined' || typeof window === 'undefined') return undefined;

    const handlePointerDown = (event: PointerEvent) => {
      const target = event.target as Node | null;
      if (!target) return;
      if (menuRef.current?.contains(target)) return;
      if (triggerRef.current?.contains(target)) return;
      setMenuOpen(false);
    };

    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key !== 'Escape' || event.defaultPrevented) return;
      if (isElementBehindModal(menuRef.current)) return;
      event.preventDefault();
      event.stopPropagation();
      setMenuOpen(false);
      triggerRef.current?.focus();
    };

    const handleViewportChange = () => {
      setMenuOpen(false);
    };

    document.addEventListener('pointerdown', handlePointerDown);
    document.addEventListener('keydown', handleKeyDown, true);
    window.addEventListener('resize', handleViewportChange);
    window.addEventListener('scroll', handleViewportChange, true);
    return () => {
      document.removeEventListener('pointerdown', handlePointerDown);
      document.removeEventListener('keydown', handleKeyDown, true);
      window.removeEventListener('resize', handleViewportChange);
      window.removeEventListener('scroll', handleViewportChange, true);
    };
  }, [menuOpen]);

  const currentProject = useMemo(
    () => (bot?.projectId ? projects.find((p) => p.id === bot.projectId) ?? null : null),
    [bot?.projectId, projects],
  );

  const handleSelectWorkspace = async (project: BotProjectOption | null) => {
    if (!bot || switchingId !== null) return;
    const nextId = project?.id ?? null;
    if ((bot.projectId ?? null) === nextId) {
      setMenuOpen(false);
      return;
    }
    setSwitchingId(nextId ?? '__none__');
    try {
      await botsStore.updateBot(bot.id, { projectId: nextId });
      botsStore.pushToast({
        message: project
          ? (zh ? `已切换默认工作区：${project.title || basenameOf(project.path)}` : `Switched workspace: ${project.title || basenameOf(project.path)}`)
          : (zh ? '已清除默认工作区绑定' : 'Cleared default workspace'),
        tone: 'success',
      });
      setMenuOpen(false);
    } catch (err) {
      botsStore.pushToast({ message: err instanceof Error ? err.message : String(err), tone: 'error' });
    } finally {
      setSwitchingId(null);
    }
  };

  if (!bot || !effectiveSessionId) {
    return null;
  }

  const showWorkspacePill = Boolean(currentProject || projects.length > 0);
  const showRunningPill = snapshot.runningCount > 0 || snapshot.waitingApprovalCount > 0 || snapshot.reviewReadyCount > 0;

  // Empty-collapsing: render nothing when neither workspace switcher nor live activity is present
  if (!showWorkspacePill && !showRunningPill) {
    return null;
  }

  const workspaceLabel = currentProject
    ? (currentProject.title || basenameOf(currentProject.path) || currentProject.id)
    : (zh ? '选择工作区' : 'Workspace');

  const activityLabel = snapshot.waitingApprovalCount > 0
    ? (zh ? `${snapshot.waitingApprovalCount} 项待审批` : `${snapshot.waitingApprovalCount} needs approval`)
    : snapshot.reviewReadyCount > 0
      ? (zh ? `${snapshot.reviewReadyCount} 项待审阅` : `${snapshot.reviewReadyCount} ready to review`)
      : (zh ? `${snapshot.runningCount} 项运行中` : `${snapshot.runningCount} running`);

  const portalStyle: CSSProperties = menuPos
    ? { position: 'fixed', left: menuPos.left, top: menuPos.top, minWidth: menuPos.minWidth }
    : { position: 'fixed', left: -9999, top: -9999, minWidth: 220 };

  return (
    <div className="dsh-td-live-strip" data-bot-live-strip={bot.id}>
      {showWorkspacePill && (
        <button
          ref={triggerRef}
          type="button"
          className="dsh-td-strip-pill"
          data-bot-workspace-switcher="true"
          aria-haspopup="menu"
          aria-expanded={menuOpen}
          title={currentProject?.path || workspaceLabel}
          onClick={() => setMenuOpen((prev) => !prev)}
        >
          <IconFolder size={13} />
          <span className="dsh-td-ellipsis">{workspaceLabel}</span>
          <IconChevronDown size={12} />
        </button>
      )}

      {showRunningPill && (
        <button
          type="button"
          className={`dsh-td-strip-pill${
            snapshot.waitingApprovalCount > 0
              ? ' dsh-td-strip-pill-warn'
              : snapshot.reviewReadyCount > 0
                ? ' dsh-td-strip-pill-accent'
                : ' dsh-td-strip-pill-running'
          }`}
          data-bot-live-strip-deck-trigger="true"
          aria-expanded={deckOpen}
          title={snapshot.waitingApprovalCount > 0
            ? (zh ? '跳转到大肥鱼对话里的审批卡' : 'Jump to the approval card in the bot conversation')
            : (zh ? '切换任务面板' : 'Toggle task deck')}
          onClick={() => {
            if (snapshot.waitingApprovalCount > 0) {
              // The 待审批 pill is THE jump entry to the approval card: from
              // the bot conversation it scrolls in place; from a child session
              // it first opens the owning bot chat, then scrolls the card
              // into view.
              const targetSid = ownerChatSessionId ?? effectiveSessionId;
              if (targetSid && targetSid !== effectiveSessionId) {
                botsStore.openBotChat(effectiveBotId, targetSid);
              }
              actions.jumpToChatAnchor({ sessionId: targetSid, focusApproval: true });
              return;
            }
            toggleDeck();
          }}
        >
          <span
            className={`dsh-td-dot ${
              snapshot.waitingApprovalCount > 0
                ? 'dsh-td-dot-warn'
                : snapshot.reviewReadyCount > 0
                  ? 'dsh-td-dot-accent'
                  : 'dsh-td-dot-running'
            }`}
            aria-hidden="true"
          />
          <span className="dsh-td-ellipsis">{activityLabel}</span>
        </button>
      )}

      {menuOpen && typeof document !== 'undefined' && createPortal(
        <div
          ref={menuRef}
          role="menu"
          aria-label={zh ? '切换默认工作区' : 'Switch default workspace'}
          className="dsh-td-ws-dropdown"
          data-dsh-bots-popover="workspace-switcher"
          style={portalStyle}
        >
          <div className="dsh-td-ws-dropdown-head">
            {zh ? '默认工作区' : 'Default workspace'}
          </div>
          {projects.map((project) => {
            const selected = bot.projectId === project.id;
            const label = project.title || basenameOf(project.path) || project.id;
            return (
              <button
                key={project.id}
                type="button"
                role="menuitemradio"
                aria-checked={selected}
                disabled={switchingId !== null}
                className={`dsh-td-ws-dropdown-item${selected ? ' dsh-td-ws-dropdown-item-selected' : ''}`}
                title={project.path || label}
                onClick={() => void handleSelectWorkspace(project)}
              >
                <IconFolder size={13} />
                <span className="dsh-td-ws-dropdown-copy">
                  <span className="dsh-td-ellipsis">{label}</span>
                  {project.path && (
                    <span className="dsh-td-ws-dropdown-path dsh-td-ellipsis">{project.path}</span>
                  )}
                </span>
                {selected && <IconCheck size={13} />}
              </button>
            );
          })}
          {bot.projectId && (
            <button
              type="button"
              role="menuitem"
              disabled={switchingId !== null}
              className="dsh-td-ws-dropdown-item"
              onClick={() => void handleSelectWorkspace(null)}
            >
              <span className="dsh-td-ellipsis">{zh ? '取消默认绑定' : 'Clear default'}</span>
            </button>
          )}
          <div className="dsh-td-ws-dropdown-sep" role="separator" />
          <button
            type="button"
            role="menuitem"
            className="dsh-td-ws-dropdown-item"
            onClick={() => {
              setMenuOpen(false);
              botsStore.openBotSettings(bot.id, { host: 'page', page: 'workspaces' });
            }}
          >
            <IconSettings size={13} />
            <span className="dsh-td-ellipsis">{zh ? '管理工作区…' : 'Manage workspaces…'}</span>
          </button>
        </div>,
        document.body,
      )}
    </div>
  );
}

// ---- BotPendingJumpPill (mounted outside `.composerDockSlot`, above composer when scrolled up) ----

export interface BotPendingJumpPillProps {
  readonly sessionId?: string;
  readonly botId?: string;
  readonly ctx?: TaskDeckCtxLike | null;
  readonly scrolledUp?: boolean;
}

const SCROLLED_UP_THRESHOLD_PX = 120;

export function BotPendingJumpPill({
  sessionId,
  botId,
  ctx,
  scrolledUp: explicitScrolledUp,
}: BotPendingJumpPillProps) {
  const { locale } = useBotsLocale();
  const zh = locale === 'zh-CN';
  const botFromId = useBotById(botId);
  const botFromSession = useBotBySessionId(sessionId);
  const activeBotId = useBotsState((state) => state.activeBotId);
  const activeSessionId = useBotsState((state) => state.activeSessionId);
  const bots = useBotsState((state) => state.bots);

  const resolved = resolveBotAndSession(
    botId,
    sessionId,
    botFromId,
    botFromSession,
    activeBotId,
    activeSessionId,
    bots,
  );
  const bot = resolved.bot;
  const effectiveBotId = bot?.id ?? '';
  const effectiveSessionId = resolved.sessionId;

  const { snapshot, actions } = useBotTaskDeck(ctx, effectiveBotId, effectiveSessionId);
  const anchorRef = useRef<HTMLDivElement | null>(null);
  const [detectedScrolledUp, setDetectedScrolledUp] = useState(false);

  const hasPending = snapshot.waitingApprovalCount > 0 || snapshot.reviewReadyCount > 0;

  // Pending items for delegated subagents are handled in the OWNING BOT's
  // conversation, never inside the child session: when this pill renders in a
  // worker (child) session, the jump target is the bot's home chat. The bot's
  // own chat keeps the in-place jump. (Hook order: this selector must run
  // before the early return below.)
  const parentChatSessionId = useBotsState((state) => {
    const tree = effectiveBotId ? state.chatsByBot?.[effectiveBotId] : null;
    if (!tree || !Array.isArray(tree.chats) || !effectiveSessionId) return null;
    for (const chat of tree.chats) {
      for (const pool of [chat.running, chat.finished]) {
        if (!Array.isArray(pool)) continue;
        if (pool.some((w) => w && w.sessionId === effectiveSessionId)) {
          return chat.sessionId || null;
        }
      }
    }
    return null;
  });


  useEffect(() => {
    if (typeof explicitScrolledUp === 'boolean' || !hasPending || typeof document === 'undefined') {
      setDetectedScrolledUp(false);
      return undefined;
    }
    const frame = anchorRef.current?.closest('.dsh-bots-conv-frame') ?? document;
    const scroller = frame.querySelector<HTMLElement>('[data-conversation-scroll]');
    if (!scroller) return undefined;

    const update = () => {
      const distanceFromBottom = scroller.scrollHeight - scroller.scrollTop - scroller.clientHeight;
      setDetectedScrolledUp(distanceFromBottom >= SCROLLED_UP_THRESHOLD_PX);
    };

    update();
    scroller.addEventListener('scroll', update, { passive: true });
    return () => scroller.removeEventListener('scroll', update);
  }, [explicitScrolledUp, hasPending]);

  if (!bot || !effectiveSessionId || !hasPending) {
    return null;
  }

  const isScrolledUp = typeof explicitScrolledUp === 'boolean' ? explicitScrolledUp : detectedScrolledUp;
  const isApproval = snapshot.waitingApprovalCount > 0;
  const inWorkerSession = Boolean(parentChatSessionId) && parentChatSessionId !== effectiveSessionId;
  const jumpSessionId = inWorkerSession ? parentChatSessionId : effectiveSessionId;
  const label = isApproval
    ? (zh ? `${snapshot.waitingApprovalCount} 项待审批 · 跳转` : `${snapshot.waitingApprovalCount} pending approval · Jump`)
    : (zh ? `${snapshot.reviewReadyCount} 项改动待审阅 · 跳转` : `${snapshot.reviewReadyCount} ready to review · Jump`);

  return (
    <div ref={anchorRef} className="dsh-td-jump-layer" data-bot-pending-jump-layer={bot.id}>
      {isScrolledUp && (
        <button
          type="button"
          className={`dsh-td-jump-pill${isApproval ? ' dsh-td-jump-pill-warn' : ' dsh-td-jump-pill-accent'}`}
          data-bot-pending-jump-pill="true"
          onClick={() => {
            if (inWorkerSession && jumpSessionId) {
              botsStore.openBotChat(effectiveBotId, jumpSessionId);
            }
            actions.jumpToChatAnchor({
              sessionId: jumpSessionId,
              focusApproval: isApproval,
              focusReview: !isApproval,
            });
          }}
        >
          {isApproval ? <IconAlertTriangle size={13} /> : <IconChevronUp size={13} />}
          <span>{label}</span>
        </button>
      )}
    </div>
  );
}
