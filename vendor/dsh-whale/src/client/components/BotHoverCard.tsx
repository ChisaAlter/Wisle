// Hover preview card for sidebar bot cards (56px avatar, SOUL summary, recent activity, needs-you items).

import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import {
  botsStore,
  botTargetUxState,
  resolveBotAvatarDotState,
  useBotsLocale,
  useBotsState,
} from '../store/bots-store';
import {
  RPC_METHODS,
  callBotRpc,
  type BotActivitySnapshot,
  type BotRecord,
} from '../store/rpc';
import { BotAvatar } from './BotAvatar';
import { normalizeTargetKind, resolveBotSourceBadge, resolveBotTargetRef } from './bot-host-display';
import { IconArrowRight, IconHome } from './Icons';
import {
  BOT_CLOSE_POPOVERS_EVENT,
  formatBotRelativeTime,
  stripMarkdownPreview,
} from './bot-ui-helpers';

export interface BotHoverCardProps {
  bot: BotRecord;
  anchorRect: DOMRect;
  now: number;
  statusLine: string;
  onMouseEnter: () => void;
  onMouseLeave: () => void;
  onClose: () => void;
}

const activityCache = new Map<string, { at: number; data: BotActivitySnapshot }>();
const CACHE_TTL_MS = 10_000;

export function BotHoverCard({
  bot,
  anchorRect,
  now,
  statusLine,
  onMouseEnter,
  onMouseLeave,
  onClose,
}: BotHoverCardProps) {
  const { locale, tr } = useBotsLocale();
  const liveNeedsYou = useBotsState((state) => state.needsYou[bot.id] ?? bot.needsYouCount ?? 0);
  const allBots = useBotsState((state) => state.bots);
  const cloudDevices = useBotsState((state) => state.cloudDevices);
  const remoteTargetHealth = useBotsState((state) => state.remoteTargetHealth);
  const sourceBadge = resolveBotSourceBadge(bot, allBots, cloudDevices, locale);
  const targetRef = resolveBotTargetRef(bot);
  const targetUx = normalizeTargetKind(bot) !== 'local'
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
  const skipActivityFetch = (
    targetRef.kind !== 'local' && !targetRef.targetKey
  ) || Boolean(activeUxKind);
  const cardRef = useRef<HTMLDivElement | null>(null);
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;

  const [snapshot, setSnapshot] = useState<BotActivitySnapshot | null>(() => {
    const cached = activityCache.get(bot.id);
    return cached && Date.now() - cached.at < CACHE_TTL_MS ? cached.data : null;
  });
  const [loading, setLoading] = useState<boolean>(() => !skipActivityFetch && !activityCache.has(bot.id));

  useEffect(() => {
    const cached = activityCache.get(bot.id);
    if (cached && Date.now() - cached.at < CACHE_TTL_MS) {
      setSnapshot(cached.data);
      setLoading(false);
      return undefined;
    }
    if (skipActivityFetch) {
      setLoading(false);
      return undefined;
    }
    setLoading(true);
    const controller = new AbortController();
    void callBotRpc<BotActivitySnapshot>(
      RPC_METHODS.ACTIVITY,
      { botId: bot.id },
      {
        signal: controller.signal,
        botId: bot.id,
        targetKey: targetRef.targetKey ?? null,
        hostKind: targetRef.kind,
        spaceId: targetRef.spaceId ?? null,
      },
    )
      .then((data) => {
        if (!controller.signal.aborted && data) {
          activityCache.set(bot.id, { at: Date.now(), data });
          setSnapshot(data);
        }
      })
      .catch((err) => {
        if (!controller.signal.aborted) {
          console.warn(`[dsh-bots] Failed to load hover activity for ${bot.id}`, err);
        }
      })
      .finally(() => {
        if (!controller.signal.aborted) {
          setLoading(false);
        }
      });
    return () => controller.abort();
  }, [bot.id, skipActivityFetch, targetRef.kind, targetRef.spaceId, targetRef.targetKey]);

  // Dismiss immediately on outside clicks, scroll, Escape, window blur, modal open, or global close bus.
  useEffect(() => {
    if (typeof document === 'undefined' || typeof window === 'undefined') {
      return undefined;
    }
    if (document.querySelector('[aria-modal="true"]')) {
      onCloseRef.current();
      return undefined;
    }
    const dismiss = () => onCloseRef.current();
    const handlePointerDown = (event: Event) => {
      const target = event.target as Node | null;
      if (target && cardRef.current?.contains(target)) {
        return;
      }
      onCloseRef.current();
    };
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        onCloseRef.current();
      }
    };
    const handleVisibility = () => {
      if (document.hidden) {
        onCloseRef.current();
      }
    };
    window.addEventListener(BOT_CLOSE_POPOVERS_EVENT, dismiss);
    window.addEventListener('scroll', dismiss, true);
    window.addEventListener('blur', dismiss);
    window.addEventListener('resize', dismiss);
    document.addEventListener('pointerdown', handlePointerDown, true);
    document.addEventListener('mousedown', handlePointerDown, true);
    document.addEventListener('keydown', handleKeyDown, true);
    document.addEventListener('visibilitychange', handleVisibility);
    return () => {
      window.removeEventListener(BOT_CLOSE_POPOVERS_EVENT, dismiss);
      window.removeEventListener('scroll', dismiss, true);
      window.removeEventListener('blur', dismiss);
      window.removeEventListener('resize', dismiss);
      document.removeEventListener('pointerdown', handlePointerDown, true);
      document.removeEventListener('mousedown', handlePointerDown, true);
      document.removeEventListener('keydown', handleKeyDown, true);
      document.removeEventListener('visibilitychange', handleVisibility);
    };
  }, []);

  // Clamp rendered hover card dynamically against viewport bounds after content loads.
  useLayoutEffect(() => {
    if (typeof window === 'undefined') return;
    const el = cardRef.current;
    if (!el) return;
    const rect = el.getBoundingClientRect();
    if (!rect.width && !rect.height) return;
    const pad = 12;
    let nextLeft = anchorRect.right + 10;
    if (nextLeft + rect.width > window.innerWidth - pad) {
      nextLeft = Math.max(pad, window.innerWidth - pad - rect.width);
    }
    let nextTop = anchorRect.top - 6;
    if (nextTop + rect.height > window.innerHeight - pad) {
      nextTop = Math.max(pad, window.innerHeight - pad - rect.height);
    }
    if (nextTop < pad) nextTop = pad;
    el.style.left = `${Math.round(nextLeft)}px`;
    el.style.top = `${Math.round(nextTop)}px`;
  }, [anchorRect, snapshot, loading]);

  if (typeof document === 'undefined') {
    return null;
  }

  const cardWidth = 288;
  const approxHeight = 220;
  const initialLeft = Math.min(anchorRect.right + 10, window.innerWidth - cardWidth - 12);
  const initialTop = Math.max(12, Math.min(anchorRect.top - 6, window.innerHeight - approxHeight - 12));

  const needsYouItems = (snapshot?.needsYou ?? snapshot?.items?.filter((item) => item.status === 'needs_you') ?? []).slice(0, 3);
  const recentLines = (snapshot?.recent ?? []).slice(0, 3);
  const cleanStatusLine = stripMarkdownPreview(statusLine, 120);
  const cleanPurpose = stripMarkdownPreview(bot.purpose ?? bot.description ?? '', 140);

  return createPortal(
    <div
      ref={cardRef}
      className="dsh-bots-hovercard"
      style={{ left: initialLeft, top: initialTop }}
      onMouseEnter={onMouseEnter}
      onMouseLeave={onMouseLeave}
    >
      <div style={{ display: 'flex', gap: 12, alignItems: 'flex-start' }}>
        <BotAvatar
          botId={bot.id}
          host={bot}
          avatar={bot.avatar}
          avatarColor={bot.avatarColor}
          name={bot.name}
          size={56}
          radius={12}
          status={activeUxKind ? (activeUxKind === 'sleeping' && liveNeedsYou > 0 ? 'attention' : activeUxKind) : resolveBotAvatarDotState(bot, liveNeedsYou)}
          unread={bot.unread}
          paused={bot.paused}
          usageLimit={Boolean(bot.usageLimit)}
        />
        <div style={{ flex: '1 1 auto', minWidth: 0 }}>
          <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8 }}>
            <div style={{ display: 'flex', alignItems: 'center', gap: 6, minWidth: 0, flex: '1 1 auto' }}>
              <div
                style={{
                  fontSize: 14,
                  lineHeight: '22px',
                  fontWeight: 600,
                  overflow: 'hidden',
                  textOverflow: 'ellipsis',
                  whiteSpace: 'nowrap',
                }}
              >
                {bot.name}
              </div>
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
            <button
              type="button"
              className="dsh-bots-btn"
              data-size="sm"
              onClick={() => {
                void botsStore.openBotHome(bot.id);
                onClose();
              }}
            >
              <IconHome size={13} />
              <span>{locale === 'zh-CN' ? '打开' : 'Open'}</span>
            </button>
          </div>
          {cleanStatusLine && (
            <div
              style={{
                fontSize: 12,
                lineHeight: '18px',
                color: 'var(--dsw-alias-label-secondary)',
                marginTop: 2,
                display: '-webkit-box',
                WebkitLineClamp: 2,
                WebkitBoxOrient: 'vertical',
                overflow: 'hidden',
              }}
            >
              {cleanStatusLine}
            </div>
          )}
          {cleanPurpose && (
            <div
              style={{
                fontSize: 12,
                lineHeight: '18px',
                color: 'var(--dsw-alias-label-tertiary)',
                marginTop: 4,
                display: '-webkit-box',
                WebkitLineClamp: 2,
                WebkitBoxOrient: 'vertical',
                overflow: 'hidden',
              }}
            >
              {cleanPurpose}
            </div>
          )}
        </div>
      </div>

      {loading && !snapshot && (
        <div
          className="dsh-bots-skeleton-list"
          aria-busy="true"
          style={{ marginTop: 12, paddingTop: 10, borderTop: '0.5px solid var(--dsw-alias-border-l1)' }}
        >
          <div className="dsh-bots-skeleton-bar dsh-bots-skeleton-bar-lg" />
          <div className="dsh-bots-skeleton-bar dsh-bots-skeleton-bar-sm" />
        </div>
      )}

      {needsYouItems.length > 0 && (
        <div style={{ marginTop: 12, paddingTop: 10, borderTop: '0.5px solid var(--dsw-alias-border-l1)' }}>
          <div style={{ fontSize: 12, lineHeight: '18px', fontWeight: 600, color: 'var(--dsw-alias-state-warn-label)', marginBottom: 6 }}>
            {tr('bots.items.needsYou', 'Needs you')} ({needsYouItems.length})
          </div>
          <div style={{ display: 'flex', flexDirection: 'column', gap: 4 }}>
            {needsYouItems.map((item) => (
              <div
                key={item.id}
                style={{
                  display: 'flex',
                  alignItems: 'center',
                  justifyContent: 'space-between',
                  gap: 8,
                  fontSize: 12,
                  lineHeight: '18px',
                }}
              >
                <span style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                  {stripMarkdownPreview(item.title, 80)}
                </span>
                <button
                  type="button"
                  className="dsh-bots-link-btn"
                  style={{ display: 'inline-flex', alignItems: 'center', gap: 2, flexShrink: 0, fontSize: 12 }}
                  onClick={() => {
                    botsStore.setRightPanelItemId(item.id);
                    void botsStore.openBotHome(bot.id).finally(() => {
                      if (botsStore.getState().activeBotId === bot.id) {
                        botsStore.openTaskDeck(bot.id, { open: true });
                      }
                    });
                    onClose();
                  }}
                >
                  <span>{locale === 'zh-CN' ? '查看' : 'View'}</span>
                  <IconArrowRight size={12} />
                </button>
              </div>
            ))}
          </div>
        </div>
      )}

      {recentLines.length > 0 && (
        <div style={{ marginTop: 12, paddingTop: 10, borderTop: '0.5px solid var(--dsw-alias-border-l1)' }}>
          <div style={{ fontSize: 12, lineHeight: '18px', fontWeight: 600, color: 'var(--dsw-alias-label-tertiary)', marginBottom: 4 }}>
            {tr('bots.activity.tab', 'Activity')}
          </div>
          <div style={{ display: 'flex', flexDirection: 'column', gap: 4 }}>
            {recentLines.map((line, index) => {
              const cleaned = stripMarkdownPreview(line.text, 96);
              return (
                <div
                  key={line.id ?? `${bot.id}-act-${index}`}
                  style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8, fontSize: 12, lineHeight: '18px' }}
                >
                  <span
                    style={{
                      color: 'var(--dsw-alias-label-secondary)',
                      overflow: 'hidden',
                      textOverflow: 'ellipsis',
                      whiteSpace: 'nowrap',
                    }}
                  >
                    {line.place ? `${line.place} · ${cleaned}` : cleaned}
                  </span>
                  {line.at ? (
                    <span style={{ color: 'var(--dsw-alias-label-tertiary)', fontSize: 11, lineHeight: '14px', flexShrink: 0 }}>
                      {formatBotRelativeTime(line.at, now, locale)}
                    </span>
                  ) : null}
                </div>
              );
            })}
          </div>
        </div>
      )}
    </div>,
    document.body,
  );
}
