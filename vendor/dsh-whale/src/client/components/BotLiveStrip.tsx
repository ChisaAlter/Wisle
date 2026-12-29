// BotLiveStrip (empty-collapsing single-line bar for `conversation.input.dock`)
// and BotPendingJumpPill (mounts outside `.composerDockSlot` when scrolled up
// with pending approvals or worktree reviews).

import {
  useEffect,
  useRef,
  useState,
} from 'react';
import {
  botsStore,
  useBotById,
  useBotBySessionId,
  useBotsLocale,
  useBotsState,
} from '../store/bots-store';
import type { BotRecord } from '../store/rpc';
import {
  useBotTaskDeck,
  useTaskDeckOpenState,
  type TaskDeckCtxLike,
} from '../hooks/useBotTaskDeck';
import {
  IconAlertTriangle,
  IconChevronUp,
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

  if (!bot || !effectiveSessionId) {
    return null;
  }

  const showRunningPill = snapshot.runningCount > 0 || snapshot.waitingApprovalCount > 0 || snapshot.reviewReadyCount > 0;

  // Empty-collapsing: render nothing when no live activity is present
  if (!showRunningPill) {
    return null;
  }

  const activityLabel = snapshot.waitingApprovalCount > 0
    ? (zh ? `${snapshot.waitingApprovalCount} 项待审批` : `${snapshot.waitingApprovalCount} needs approval`)
    : snapshot.reviewReadyCount > 0
      ? (zh ? `${snapshot.reviewReadyCount} 项待审阅` : `${snapshot.reviewReadyCount} ready to review`)
      : (zh ? `${snapshot.runningCount} 项运行中` : `${snapshot.runningCount} running`);

  return (
    <div className="dsh-td-live-strip" data-bot-live-strip={bot.id}>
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
