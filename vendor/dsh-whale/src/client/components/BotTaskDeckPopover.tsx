// Floating Right Task Deck Toggle & Popover (`<aside aria-label="...">`, NEVER `role="dialog"`):
// - Unmounts cleanly on close via Harness `usePresence`.
// - Drag-resizable left / bottom / bottom-left handles using setPointerCapture + pointercancel + lostpointercapture,
//   localStorage persistence, double-click reset, window.resize re-clamping, and auto-fill CSS grid.
// - Live CSS max-height ceiling tied to `.dsh-bots-conv-frame` (`100%`) & `--dsh-composer-height`.
// - Outside-click & Esc dismissal strictly guarded by modal layer presence (`isElementBehindModal`).
// - Header `[ⓘ]` swaps to Teammate Overview (Pause/Resume, Memory count, Authorized Workspaces + attach, Today's Usage)
//   and `[⚙]` opens full-page `BotSettingsView host="page"`.

import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
  type PointerEvent as ReactPointerEvent,
} from 'react';
import * as UiPrimitives from '@deepseek-ai/dsh-client-ui-primitives';
import { normalizeBotWritableDirs } from '../../shared/bot-types.js';
import { formatLocalizedStandingTitle } from '../../shared/standing-labels.js';
import {
  botsStore,
  useBotById,
  useBotBySessionId,
  useBotsLocale,
  useBotsState,
} from '../store/bots-store';
import {
  RPC_METHODS,
  callBotRpc,
  getBotBudgetUsage,
  listBotProjects,
  updateBotWritableDirs,
  type BotBudgetUsageSummary,
  type BotProjectOption,
  type BotRecord,
} from '../store/rpc';
import {
  isElementBehindModal,
  taskDeckPanelElementId,
  taskDeckToggleElementId,
  useBotTaskDeck,
  useTaskDeckOpenState,
  type RunningTaskCard,
  type StandingTaskCard,
  type TaskDeckCtxLike,
} from '../hooks/useBotTaskDeck';
import { BotAvatar } from './BotAvatar';
import {
  NewStandingTaskCard,
  RecentTaskCardView,
  RunningTaskCardView,
  StandingTaskCardView,
  type WorkspaceChoice,
} from './BotTaskDeckCards';
import { BotTaskDetailModal } from './BotTaskDetailModal';
import { BotTaskDeckDeliverables } from './BotTaskDeckDeliverables';
import {
  IconAlertTriangle,
  IconBrain,
  IconChevronDown,
  IconChevronRight,
  IconClock,
  IconFileText,
  IconFolder,
  IconGauge,
  IconPause,
  IconPlay,
  IconPlus,
  IconRefresh,
  IconSettings,
  IconSpinner,
  IconX,
} from './Icons';

const GEOMETRY_STORAGE_KEY = 'dsh-whale.taskDeck.geometry.v1';
const DEFAULT_DECK_WIDTH = 492;
const MIN_DECK_WIDTH_IDEAL = 276;
const MIN_DECK_HEIGHT = 220;
const CONTAINER_EDGE_PAD = 16;

interface DeckGeometry {
  readonly width: number;
  readonly height: number | null;
}

function readStoredGeometry(): DeckGeometry {
  if (typeof window === 'undefined' || !window.localStorage) {
    return { width: DEFAULT_DECK_WIDTH, height: null };
  }
  try {
    const raw = window.localStorage.getItem(GEOMETRY_STORAGE_KEY);
    if (!raw) return { width: DEFAULT_DECK_WIDTH, height: null };
    const parsed = JSON.parse(raw) as { width?: unknown; height?: unknown };
    const width = typeof parsed.width === 'number' && Number.isFinite(parsed.width) && parsed.width > 0
      ? Math.round(parsed.width)
      : DEFAULT_DECK_WIDTH;
    const height = typeof parsed.height === 'number' && Number.isFinite(parsed.height) && parsed.height >= MIN_DECK_HEIGHT
      ? Math.round(parsed.height)
      : null;
    return { width, height };
  } catch {
    return { width: DEFAULT_DECK_WIDTH, height: null };
  }
}

function writeStoredGeometry(geo: DeckGeometry): void {
  if (typeof window === 'undefined' || !window.localStorage) return;
  try {
    window.localStorage.setItem(GEOMETRY_STORAGE_KEY, JSON.stringify(geo));
  } catch {
    // Ignore storage quota / privacy mode errors.
  }
}

function clampWidth(rawWidth: number, containerWidth: number): number {
  const safeContainer = Math.max(200, containerWidth || (typeof window !== 'undefined' ? window.innerWidth : 960));
  const minW = Math.min(MIN_DECK_WIDTH_IDEAL, Math.max(200, safeContainer - CONTAINER_EDGE_PAD));
  const maxW = Math.max(minW, safeContainer - CONTAINER_EDGE_PAD);
  return Math.round(Math.min(maxW, Math.max(minW, rawWidth)));
}

function clampHeight(rawHeight: number | null, maxCeiling: number): number | null {
  if (rawHeight === null) return null;
  const ceiling = Math.max(MIN_DECK_HEIGHT, maxCeiling);
  return Math.round(Math.min(ceiling, Math.max(MIN_DECK_HEIGHT, rawHeight)));
}

function useSafePresence(open: boolean): { mounted: boolean; state: 'open' | 'closed' } {
  const nativeHook = (UiPrimitives as Record<string, unknown>).usePresence as
    | ((isOpen: boolean) => { mounted: boolean; state: 'open' | 'closed' })
    | undefined;
  if (typeof nativeHook === 'function') {
    return nativeHook(open);
  }
  return { mounted: open, state: open ? 'open' : 'closed' };
}

function IconInfoGlyph({ size = 15 }: { size?: number }) {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth={1.75}
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
      style={{ flexShrink: 0, display: 'block' }}
    >
      <circle cx="12" cy="12" r="9" />
      <path d="M12 16v-4" />
      <path d="M12 8h.01" />
    </svg>
  );
}

function IconTaskDeckGlyph({ size = 15 }: { size?: number }) {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth={1.75}
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
      style={{ flexShrink: 0, display: 'block' }}
    >
      <rect x="3" y="4" width="7" height="7" rx="1.5" />
      <rect x="14" y="4" width="7" height="7" rx="1.5" />
      <rect x="3" y="14" width="7" height="6" rx="1.5" />
      <rect x="14" y="14" width="7" height="6" rx="1.5" />
    </svg>
  );
}

function resolveEffectiveBotAndSession(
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

// ---- Header Trigger Button: BotTaskDeckToggle ----

export interface BotTaskDeckToggleProps {
  readonly sessionId?: string;
  readonly botId?: string;
  readonly ctx?: TaskDeckCtxLike | null;
}

export function BotTaskDeckToggle({ sessionId, botId, ctx }: BotTaskDeckToggleProps) {
  const { locale } = useBotsLocale();
  const zh = locale === 'zh-CN';
  const botFromId = useBotById(botId);
  const botFromSession = useBotBySessionId(sessionId);
  const activeBotId = useBotsState((state) => state.activeBotId);
  const activeSessionId = useBotsState((state) => state.activeSessionId);
  const bots = useBotsState((state) => state.bots);

  const resolved = resolveEffectiveBotAndSession(
    botId,
    sessionId,
    botFromId,
    botFromSession,
    activeBotId,
    activeSessionId,
    bots,
  );
  const effectiveBotId = resolved.bot?.id ?? '';
  const effectiveSessionId = resolved.sessionId;

  const { open, toggle } = useTaskDeckOpenState(effectiveSessionId);
  const { snapshot } = useBotTaskDeck(ctx, effectiveBotId, effectiveSessionId);

  if (!resolved.bot || !effectiveSessionId) {
    return null;
  }

  const hasAttention = snapshot.attentionCount > 0;
  const hasRunning = snapshot.runningCount > 0;
  const badgeCount = snapshot.runningCount + snapshot.attentionCount;
  const ariaLabel = hasAttention
    ? (zh ? `任务面板（${snapshot.attentionCount} 项待处理）` : `Task Deck (${snapshot.attentionCount} needs attention)`)
    : hasRunning
      ? (zh ? `任务面板（${snapshot.runningCount} 项运行中）` : `Task Deck (${snapshot.runningCount} running)`)
      : (zh ? '打开任务面板' : 'Toggle task deck');

  return (
    <button
      type="button"
      id={taskDeckToggleElementId(effectiveSessionId)}
      className="dsh-td-toggle-btn"
      data-bot-task-deck-toggle="true"
      data-dsh-bots-conv-action="task-deck"
      data-active={open ? 'true' : undefined}
      data-running={hasRunning ? 'true' : undefined}
      data-attention={hasAttention ? 'true' : undefined}
      aria-expanded={open}
      aria-controls={open ? taskDeckPanelElementId(effectiveSessionId) : undefined}
      aria-label={ariaLabel}
      title={ariaLabel}
      onClick={toggle}
    >
      <IconTaskDeckGlyph size={16} />
      <span className="dsh-td-toggle-label">{zh ? '任务' : 'Tasks'}</span>
      {(hasAttention || hasRunning) && (
        <span
          className={`dsh-td-toggle-dot${hasAttention ? ' dsh-td-toggle-dot-warn' : ' dsh-td-toggle-dot-running'}`}
          aria-hidden="true"
        />
      )}
      {badgeCount > 0 && (
        <span className="dsh-td-toggle-count">{badgeCount > 99 ? '99+' : badgeCount}</span>
      )}
    </button>
  );
}

// ---- Teammate Overview Subview (toggled by `[ⓘ]`) ----

interface DesktopShellPickerWindow {
  shell?: {
    pickWorkspaceDirectory?: (options?: Record<string, unknown>) => Promise<string | null | undefined>;
  };
}

function getDirectoryPicker(): ((options?: Record<string, unknown>) => Promise<string | null | undefined>) | null {
  if (typeof window === 'undefined') return null;
  const fn = (window as unknown as DesktopShellPickerWindow).shell?.pickWorkspaceDirectory;
  return typeof fn === 'function' ? fn : null;
}

function parseMemoryCount(raw: unknown): number {
  if (!raw) return 0;
  if (typeof raw === 'number' && Number.isFinite(raw)) return raw;
  if (Array.isArray(raw)) return raw.length;
  if (typeof raw === 'object') {
    const rec = raw as Record<string, unknown>;
    if (typeof rec.count === 'number') return rec.count;
    if (Array.isArray(rec.entries)) return rec.entries.length;
    if (Array.isArray(rec.items)) return rec.items.length;
    if (typeof rec.content === 'string') {
      return rec.content
        .split('\n')
        .map((line) => line.trim())
        .filter((line) => line.startsWith('- ') || line.startsWith('* ') || line.startsWith('## ')).length;
    }
  }
  return 0;
}

function TeammateOverviewBody({
  bot,
  projects,
  onOpenSettingsPage,
}: {
  bot: BotRecord;
  projects: readonly BotProjectOption[];
  onOpenSettingsPage: (page?: string | null) => void;
}) {
  const { locale } = useBotsLocale();
  const zh = locale === 'zh-CN';
  const [memoryCount, setMemoryCount] = useState<number | null>(null);
  const [usage, setUsage] = useState<BotBudgetUsageSummary | null>(null);
  const [loadingMeta, setLoadingMeta] = useState(true);
  const [pauseBusy, setPauseBusy] = useState(false);
  const [attachBusy, setAttachBusy] = useState(false);

  useEffect(() => {
    let cancelled = false;
    setLoadingMeta(true);
    Promise.allSettled([
      callBotRpc<unknown>(RPC_METHODS.MEMORY_READ, { botId: bot.id }),
      getBotBudgetUsage(bot.id),
    ])
      .then(([memRes, usageRes]) => {
        if (cancelled) return;
        if (memRes.status === 'fulfilled') setMemoryCount(parseMemoryCount(memRes.value));
        if (usageRes.status === 'fulfilled') setUsage(usageRes.value);
      })
      .finally(() => {
        if (!cancelled) setLoadingMeta(false);
      });
    return () => { cancelled = true; };
  }, [bot.id]);

  const boundProject = projects.find((p) => p.id === bot.projectId) ?? null;
  const writableDirs = normalizeBotWritableDirs(bot.writableDirs);
  const picker = getDirectoryPicker();

  const handleTogglePause = async () => {
    if (pauseBusy) return;
    setPauseBusy(true);
    try {
      await botsStore.updateBot(bot.id, { paused: !bot.paused });
    } catch (err) {
      botsStore.pushToast({ message: err instanceof Error ? err.message : String(err), tone: 'error' });
    } finally {
      setPauseBusy(false);
    }
  };

  const handleAttachDir = async () => {
    if (attachBusy) return;
    if (!picker) {
      onOpenSettingsPage('workspaces');
      return;
    }
    setAttachBusy(true);
    try {
      const picked = await picker({ title: zh ? '添加授权文件夹' : 'Authorize folder' });
      if (typeof picked === 'string' && picked.trim()) {
        const clean = picked.trim();
        if (!writableDirs.includes(clean)) {
          const updated = await updateBotWritableDirs(bot.id, [...writableDirs, clean]);
          botsStore.applyBotPatchLocal(bot.id, {
            ...(updated && typeof updated === 'object' ? updated : {}),
            writableDirs: Array.isArray(updated?.writableDirs)
              ? normalizeBotWritableDirs(updated.writableDirs)
              : [...writableDirs, clean],
          });
          botsStore.pushToast({ message: zh ? '已添加授权文件夹' : 'Authorized folder added', tone: 'success' });
        }
      }
    } catch (err) {
      botsStore.pushToast({ message: err instanceof Error ? err.message : String(err), tone: 'error' });
    } finally {
      setAttachBusy(false);
    }
  };

  const usdSpent = typeof usage?.costUsd === 'number' && Number.isFinite(usage.costUsd) ? usage.costUsd : null;
  const dailyLimit = typeof usage?.budget?.dailyLimitUsd === 'number' && Number.isFinite(usage.budget.dailyLimitUsd)
    ? usage.budget.dailyLimitUsd
    : null;
  const totalTokensToday = typeof usage?.totalTokens === 'number' && Number.isFinite(usage.totalTokens)
    ? usage.totalTokens
    : null;

  return (
    <div className="dsh-td-overview" data-task-deck-overview={bot.id}>
      <div className="dsh-td-overview-identity">
        <BotAvatar
          botId={bot.id}
          host={bot}
          avatar={bot.avatar}
          avatarColor={bot.avatarColor}
          name={bot.name}
          size={36}
          radius={9}
          paused={bot.paused}
        />
        <div className="dsh-td-overview-id-text">
          <div className="dsh-td-overview-name" title={bot.name}>{bot.name}</div>
          <div className="dsh-td-muted-text">
            {bot.paused
              ? (zh ? '已暂停自动响应与定时任务' : 'Paused (auto-runs and schedules suspended)')
              : (zh ? '已就绪' : 'Ready')}
          </div>
        </div>
        <button
          type="button"
          className="dsh-td-btn dsh-td-btn-sm"
          disabled={pauseBusy}
          aria-busy={pauseBusy || undefined}
          onClick={() => void handleTogglePause()}
        >
          {pauseBusy ? <IconSpinner size={12} /> : bot.paused ? <IconPlay size={11} /> : <IconPause size={11} />}
          <span>{bot.paused ? (zh ? '恢复' : 'Resume') : (zh ? '暂停' : 'Pause')}</span>
        </button>
      </div>

      <div className="dsh-td-overview-grid">
        <div className="dsh-td-overview-stat">
          <div className="dsh-td-overview-stat-head">
            <IconBrain size={13} />
            <span>{zh ? '长期记忆' : 'Memory'}</span>
          </div>
          <div className="dsh-td-overview-stat-val">
            {loadingMeta && memoryCount === null
              ? '—'
              : (zh ? `${memoryCount ?? 0} 条` : `${memoryCount ?? 0} entries`)}
          </div>
          <button
            type="button"
            className="dsh-td-link-btn"
            onClick={() => onOpenSettingsPage('memory')}
          >
            {zh ? '管理记忆 →' : 'Manage →'}
          </button>
        </div>

        <div className="dsh-td-overview-stat">
          <div className="dsh-td-overview-stat-head">
            <IconGauge size={13} />
            <span>{zh ? '今日用量' : "Today's usage"}</span>
          </div>
          <div className="dsh-td-overview-stat-val">
            {loadingMeta && !usage
              ? '—'
              : usdSpent !== null
                ? `$${usdSpent.toFixed(2)}${dailyLimit ? ` / $${dailyLimit.toFixed(2)}` : ''}`
                : totalTokensToday !== null && totalTokensToday > 0
                  ? `${totalTokensToday >= 1_000 ? `${Math.round(totalTokensToday / 100) / 10}k` : totalTokensToday} tok`
                  : '$0.00'}
          </div>
          <button
            type="button"
            className="dsh-td-link-btn"
            onClick={() => onOpenSettingsPage('budget')}
          >
            {zh ? '预算设置 →' : 'Budget →'}
          </button>
        </div>
      </div>

      <div className="dsh-td-overview-block">
        <div className="dsh-td-section-head">
          <span className="dsh-td-section-label">
            <IconFolder size={12} />
            <span>{zh ? '已授权工作区' : 'Authorized workspaces'}</span>
          </span>
          <button
            type="button"
            className="dsh-td-link-btn"
            disabled={attachBusy}
            onClick={() => void handleAttachDir()}
          >
            <IconPlus size={11} />
            <span>{zh ? '添加文件夹' : 'Attach'}</span>
          </button>
        </div>

        <ul className="dsh-td-ws-list">
          {boundProject ? (
            <li className="dsh-td-ws-item" title={boundProject.path ?? boundProject.title}>
              <IconFolder size={12} />
              <span className="dsh-td-ellipsis">{boundProject.title || boundProject.path}</span>
              <span className="dsh-td-chip">{zh ? '主工作区' : 'Primary'}</span>
            </li>
          ) : (
            <li className="dsh-td-empty-note">
              {zh ? '尚未绑定主工作区' : 'No primary workspace bound'}
            </li>
          )}
          {writableDirs.map((dir) => (
            <li key={dir} className="dsh-td-ws-item" title={dir}>
              <IconFolder size={12} />
              <span className="dsh-td-ellipsis">{dir}</span>
              <span className="dsh-td-chip">{zh ? '可写文件夹' : 'Writable'}</span>
            </li>
          ))}
        </ul>
      </div>
    </div>
  );
}

// ---- Main Floating Popover: BotTaskDeckPopover ----

export interface BotTaskDeckPopoverProps {
  readonly sessionId?: string;
  readonly botId?: string;
  readonly ctx?: TaskDeckCtxLike | null;
}

type ResizeEdge = 'left' | 'bottom' | 'bottom-left';

export function BotTaskDeckPopover({ sessionId, botId, ctx }: BotTaskDeckPopoverProps) {
  const { locale } = useBotsLocale();
  const zh = locale === 'zh-CN';
  const botFromId = useBotById(botId);
  const botFromSession = useBotBySessionId(sessionId);
  const activeBotId = useBotsState((state) => state.activeBotId);
  const activeSessionId = useBotsState((state) => state.activeSessionId);
  const bots = useBotsState((state) => state.bots);

  const resolved = resolveEffectiveBotAndSession(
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

  const { open, close } = useTaskDeckOpenState(effectiveSessionId);
  const presence = useSafePresence(open);
  const { snapshot, actions, openDetail, closeDetail, detailTarget, refresh } = useBotTaskDeck(
    ctx,
    effectiveBotId,
    effectiveSessionId,
  );

  const asideRef = useRef<HTMLElement | null>(null);
  const [view, setView] = useState<'tasks' | 'deliverables' | 'overview'>('tasks');
  const [recentCollapsed, setRecentCollapsed] = useState(false);
  const [projects, setProjects] = useState<BotProjectOption[]>([]);
  const [busyStandingIds, setBusyStandingIds] = useState<Record<string, 'toggle' | 'run' | null>>({});
  const [stoppingTaskIds, setStoppingTaskIds] = useState<Record<string, boolean>>({});
  const [geometry, setGeometry] = useState<DeckGeometry>(() => readStoredGeometry());
  const [draggingEdge, setDraggingEdge] = useState<ResizeEdge | null>(null);
  const geometryRef = useRef(geometry);
  geometryRef.current = geometry;

  const dragSessionRef = useRef<{
    pointerId: number;
    edge: ResizeEdge;
    startX: number;
    startY: number;
    startWidth: number;
    startHeight: number;
    handleEl: HTMLElement;
  } | null>(null);

  // Reset view back to tasks whenever deck closes
  useEffect(() => {
    if (!open) setView('tasks');
  }, [open]);

  // Load known workspaces lazily when deck opens (for `+ 新建常驻` and Overview)
  useEffect(() => {
    if (!open || !effectiveBotId) return undefined;
    let cancelled = false;
    void listBotProjects()
      .then((list) => {
        if (!cancelled) setProjects(list);
      })
      .catch(() => {
        // Non-fatal: workspaces list stays empty.
      });
    return () => { cancelled = true; };
  }, [open, effectiveBotId]);

  const measureContainerBounds = useCallback((): { width: number; maxHeight: number } => {
    const aside = asideRef.current;
    const host = (aside?.offsetParent as HTMLElement | null) ?? aside?.parentElement ?? null;
    const width = host?.clientWidth || (typeof window !== 'undefined' ? window.innerWidth : 960);
    const hostHeight = host?.clientHeight || (typeof window !== 'undefined' ? window.innerHeight : 760);
    let composerHeight = 152;
    if (host && typeof window !== 'undefined' && typeof window.getComputedStyle === 'function') {
      const rawVar = host.style.getPropertyValue('--dsh-composer-height')
        || window.getComputedStyle(host).getPropertyValue('--dsh-composer-height');
      const parsed = Number.parseFloat(rawVar);
      if (Number.isFinite(parsed) && parsed > 0) {
        composerHeight = parsed;
      }
    }
    const maxHeight = Math.max(MIN_DECK_HEIGHT, hostHeight - Math.round(composerHeight) - 24);
    return { width, maxHeight };
  }, []);

  // Re-clamp deck geometry on mount & window.resize
  const reclampGeometry = useCallback(() => {
    const { width: containerW, maxHeight } = measureContainerBounds();
    setGeometry((prev) => {
      const nextW = clampWidth(prev.width, containerW);
      const nextH = clampHeight(prev.height, maxHeight);
      if (nextW === prev.width && nextH === prev.height) return prev;
      return { width: nextW, height: nextH };
    });
  }, [measureContainerBounds]);

  useLayoutEffect(() => {
    if (!presence.mounted) return;
    reclampGeometry();
  }, [presence.mounted, reclampGeometry]);

  useEffect(() => {
    if (!presence.mounted || typeof window === 'undefined') return undefined;
    window.addEventListener('resize', reclampGeometry);
    return () => window.removeEventListener('resize', reclampGeometry);
  }, [presence.mounted, reclampGeometry]);

  // Outside-click & Esc dismissal strictly guarded by modal presence (`isElementBehindModal` + `detailTarget`)
  useEffect(() => {
    if (!open || typeof document === 'undefined') return undefined;

    const isInsideInteractiveSurface = (target: EventTarget | null): boolean => {
      if (!target || typeof target !== 'object' || !('nodeType' in target)) return false;
      const node = target as Node;
      if (asideRef.current?.contains(node)) return true;
      const el = node.nodeType === 1 ? (node as Element) : node.parentElement;
      if (!el) return false;
      if (el.closest('[data-bot-task-deck-toggle="true"]')) return true;
      if (el.closest('[data-bot-live-strip-deck-trigger="true"]')) return true;
      if (el.closest('[role="menu"], [data-dsh-bots-popover], [data-dsh-toast-stack], [data-dsh-bots-toast-host]')) {
        return true;
      }
      return false;
    };

    const handlePointerDown = (event: PointerEvent) => {
      if (dragSessionRef.current) return;
      if (detailTarget !== null || isElementBehindModal(asideRef.current)) return;
      if (isInsideInteractiveSurface(event.target)) return;
      close();
    };

    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key !== 'Escape' || event.defaultPrevented) return;
      if (detailTarget !== null || isElementBehindModal(asideRef.current)) return;
      event.preventDefault();
      const focusWasInside = Boolean(document.activeElement && asideRef.current?.contains(document.activeElement));
      close();
      if (focusWasInside && effectiveSessionId) {
        const toggleEl = document.getElementById(taskDeckToggleElementId(effectiveSessionId));
        if (toggleEl && typeof toggleEl.focus === 'function') {
          toggleEl.focus();
        }
      }
    };

    document.addEventListener('pointerdown', handlePointerDown);
    document.addEventListener('keydown', handleKeyDown);
    return () => {
      document.removeEventListener('pointerdown', handlePointerDown);
      document.removeEventListener('keydown', handleKeyDown);
    };
  }, [open, close, detailTarget, effectiveSessionId]);

  // Pointer-capture drag resize handlers (`setPointerCapture` / `pointercancel` / `lostpointercapture`)
  const endResize = useCallback((commit: boolean) => {
    const active = dragSessionRef.current;
    if (!active) return;
    dragSessionRef.current = null;
    try {
      if (active.handleEl.hasPointerCapture?.(active.pointerId)) {
        active.handleEl.releasePointerCapture(active.pointerId);
      }
    } catch {
      // Capture may already be released.
    }
    setDraggingEdge(null);
    if (commit) {
      writeStoredGeometry(geometryRef.current);
    }
  }, []);

  const handleResizePointerDown = useCallback(
    (edge: ResizeEdge) => (event: ReactPointerEvent<HTMLDivElement>) => {
      if (event.button !== 0) return;
      const aside = asideRef.current;
      if (!aside) return;
      event.preventDefault();
      event.stopPropagation();
      const rect = aside.getBoundingClientRect();
      const handleEl = event.currentTarget;
      try {
        handleEl.setPointerCapture?.(event.pointerId);
      } catch {
        // Synthetic test events may lack active pointer capture.
      }
      dragSessionRef.current = {
        pointerId: event.pointerId,
        edge,
        startX: event.clientX,
        startY: event.clientY,
        startWidth: Math.round(rect.width) || geometryRef.current.width,
        startHeight: Math.round(rect.height) || MIN_DECK_HEIGHT,
        handleEl,
      };
      setDraggingEdge(edge);
    },
    [],
  );

  const handleResizePointerMove = useCallback(
    (event: ReactPointerEvent<HTMLDivElement>) => {
      const drag = dragSessionRef.current;
      if (!drag || drag.pointerId !== event.pointerId) return;
      event.preventDefault();
      const { width: containerW, maxHeight } = measureContainerBounds();
      const dx = drag.startX - event.clientX; // dragging left widens a right-anchored panel
      const dy = event.clientY - drag.startY; // dragging down increases height
      setGeometry((prev) => {
        const nextWidth = (drag.edge === 'left' || drag.edge === 'bottom-left')
          ? clampWidth(drag.startWidth + dx, containerW)
          : prev.width;
        const nextHeight = (drag.edge === 'bottom' || drag.edge === 'bottom-left')
          ? clampHeight(drag.startHeight + dy, maxHeight)
          : prev.height;
        if (nextWidth === prev.width && nextHeight === prev.height) return prev;
        return { width: nextWidth, height: nextHeight };
      });
    },
    [measureContainerBounds],
  );

  const handleResizePointerUp = useCallback(
    (event: ReactPointerEvent<HTMLDivElement>) => {
      if (!dragSessionRef.current || dragSessionRef.current.pointerId !== event.pointerId) return;
      endResize(true);
    },
    [endResize],
  );

  const handleResizeCancelOrLost = useCallback(
    (event: ReactPointerEvent<HTMLDivElement>) => {
      if (!dragSessionRef.current || dragSessionRef.current.pointerId !== event.pointerId) return;
      endResize(true);
    },
    [endResize],
  );

  const handleResetGeometry = useCallback(() => {
    const { width: containerW } = measureContainerBounds();
    const reset: DeckGeometry = { width: clampWidth(DEFAULT_DECK_WIDTH, containerW), height: null };
    setGeometry(reset);
    writeStoredGeometry(reset);
  }, [measureContainerBounds]);

  const workspaceChoices = useMemo<WorkspaceChoice[]>(() => {
    const list: WorkspaceChoice[] = [];
    const seen = new Set<string>();
    for (const p of projects) {
      if (!p?.id || seen.has(p.id)) continue;
      seen.add(p.id);
      list.push({ id: p.id, label: p.title || p.path || p.id, path: p.path ?? undefined });
    }
    return list;
  }, [projects]);

  const handleOpenRunningDetail = useCallback(
    (task: RunningTaskCard) => {
      openDetail({
        kind: 'task',
        taskId: task.id,
        botId: effectiveBotId,
        sessionId: task.parentSessionId ?? effectiveSessionId,
        initialCard: task,
      });
    },
    [effectiveBotId, effectiveSessionId, openDetail],
  );

  const handleOpenStandingDetail = useCallback(
    (card: StandingTaskCard) => {
      openDetail({
        kind: 'standing',
        cardId: card.id,
        botId: effectiveBotId,
        initialCard: card,
      });
    },
    [effectiveBotId, openDetail],
  );

  const handleStopTaskCard = useCallback(
    async (task: RunningTaskCard) => {
      if (stoppingTaskIds[task.id]) return;
      setStoppingTaskIds((prev) => ({ ...prev, [task.id]: true }));
      try {
        await actions.stopTask(task.id, {
          dispatchId: task.dispatchId,
          childSessionId: task.childSessionId,
        });
        botsStore.pushToast({ message: zh ? `已停止任务：${task.title}` : `Stopped: ${task.title}`, tone: 'info' });
      } catch (err) {
        botsStore.pushToast({ message: err instanceof Error ? err.message : String(err), tone: 'error' });
      } finally {
        setStoppingTaskIds((prev) => ({ ...prev, [task.id]: false }));
      }
    },
    [actions, stoppingTaskIds, zh],
  );

  const handleJumpApproval = useCallback(
    (task: RunningTaskCard) => {
      close();
      actions.jumpToChatAnchor({
        callId: task.callId,
        sessionId: task.parentSessionId ?? effectiveSessionId,
        focusApproval: true,
      });
    },
    [actions, close, effectiveSessionId],
  );

  const handleJumpReview = useCallback(
    (task: RunningTaskCard) => {
      openDetail({
        kind: 'task',
        taskId: task.id,
        botId: effectiveBotId,
        sessionId: task.parentSessionId ?? effectiveSessionId,
        initialCard: task,
      });
    },
    [effectiveBotId, effectiveSessionId, openDetail],
  );

  const handleToggleStanding = useCallback(
    async (card: StandingTaskCard, next: boolean) => {
      setBusyStandingIds((prev) => ({ ...prev, [card.id]: 'toggle' }));
      try {
        await actions.toggleStanding(card, next);
      } catch (err) {
        botsStore.pushToast({ message: err instanceof Error ? err.message : String(err), tone: 'error' });
      } finally {
        setBusyStandingIds((prev) => ({ ...prev, [card.id]: null }));
      }
    },
    [actions],
  );

  const handleRunStandingNow = useCallback(
    async (card: StandingTaskCard) => {
      setBusyStandingIds((prev) => ({ ...prev, [card.id]: 'run' }));
      try {
        await actions.runStandingNow(card);
        const displayTitle = formatLocalizedStandingTitle(card, locale);
        botsStore.pushToast({
          message: zh ? `已立即运行：${displayTitle}` : `Started: ${displayTitle}`,
          tone: 'success',
        });
      } catch (err) {
        botsStore.pushToast({ message: err instanceof Error ? err.message : String(err), tone: 'error' });
      } finally {
        setBusyStandingIds((prev) => ({ ...prev, [card.id]: null }));
      }
    },
    [actions, locale, zh],
  );

  const handleOpenSettingsPage = useCallback(
    (page?: string | null) => {
      if (!effectiveBotId) return;
      close();
      botsStore.openBotSettings(effectiveBotId, { host: 'page', page: page ?? null });
    },
    [close, effectiveBotId],
  );

  if (!bot || !effectiveSessionId) {
    return null;
  }

  const deckStyle: CSSProperties = {
    width: `${geometry.width}px`,
    ...(geometry.height !== null ? { height: `${geometry.height}px` } : {}),
  };

  return (
    <>
      {presence.mounted && (
        <aside
          ref={asideRef}
          id={taskDeckPanelElementId(effectiveSessionId)}
          aria-label={zh ? '任务面板' : 'Task deck'}
          className={`dsh-td-deck${draggingEdge ? ' dsh-td-deck-resizing' : ''}`}
          data-bot-task-deck="true"
          data-bot-id={bot.id}
          data-state={presence.state}
          style={deckStyle}
        >
          {/* Resize handles: left edge (ew-resize), bottom edge (ns-resize), bottom-left corner (nesw-resize) */}
          <div
            className="dsh-td-resize-handle dsh-td-resize-left"
            data-resize-edge="left"
            title={zh ? '拖动调整宽度（双击重置）' : 'Drag to resize width (double-click to reset)'}
            onPointerDown={handleResizePointerDown('left')}
            onPointerMove={handleResizePointerMove}
            onPointerUp={handleResizePointerUp}
            onPointerCancel={handleResizeCancelOrLost}
            onLostPointerCapture={handleResizeCancelOrLost}
            onDoubleClick={handleResetGeometry}
          />
          <div
            className="dsh-td-resize-handle dsh-td-resize-bottom"
            data-resize-edge="bottom"
            title={zh ? '拖动调整高度（双击重置）' : 'Drag to resize height (double-click to reset)'}
            onPointerDown={handleResizePointerDown('bottom')}
            onPointerMove={handleResizePointerMove}
            onPointerUp={handleResizePointerUp}
            onPointerCancel={handleResizeCancelOrLost}
            onLostPointerCapture={handleResizeCancelOrLost}
            onDoubleClick={handleResetGeometry}
          />
          <div
            className="dsh-td-resize-handle dsh-td-resize-corner"
            data-resize-edge="bottom-left"
            title={zh ? '拖动调整尺寸（双击重置）' : 'Drag to resize (double-click to reset)'}
            onPointerDown={handleResizePointerDown('bottom-left')}
            onPointerMove={handleResizePointerMove}
            onPointerUp={handleResizePointerUp}
            onPointerCancel={handleResizeCancelOrLost}
            onLostPointerCapture={handleResizeCancelOrLost}
            onDoubleClick={handleResetGeometry}
          />

          <header className="dsh-td-deck-header">
            <div className="dsh-td-deck-title-group">
              <span className="dsh-td-deck-title">
                {view === 'overview'
                  ? (zh ? '队友概览' : 'Teammate overview')
                  : view === 'deliverables'
                    ? (zh ? '交付产物' : 'Deliverables')
                    : (zh ? '任务面板' : 'Task deck')}
              </span>
              {view === 'tasks' && (snapshot.runningCount > 0 || snapshot.attentionCount > 0) && (
                <span className="dsh-td-deck-subtitle">
                  {snapshot.attentionCount > 0
                    ? (zh ? `${snapshot.attentionCount} 待处理` : `${snapshot.attentionCount} attention`)
                    : (zh ? `${snapshot.runningCount} 进行中` : `${snapshot.runningCount} active`)}
                </span>
              )}
            </div>

            <div className="dsh-td-deck-header-actions">
              <button
                type="button"
                className="dsh-td-icon-btn"
                aria-pressed={view === 'deliverables'}
                aria-label={view === 'deliverables' ? (zh ? '返回任务列表' : 'Back to tasks') : (zh ? '交付产物' : 'Deliverables')}
                title={view === 'deliverables' ? (zh ? '返回任务列表' : 'Back to tasks') : (zh ? '查看最终交付与过程证据' : 'View deliverables and evidence')}
                data-task-deck-action="deliverables"
                onClick={() => setView((prev) => (prev === 'deliverables' ? 'tasks' : 'deliverables'))}
              >
                <IconFileText size={15} />
              </button>
              <button
                type="button"
                className="dsh-td-icon-btn"
                aria-pressed={view === 'overview'}
                aria-label={view === 'overview' ? (zh ? '返回任务列表' : 'Back to tasks') : (zh ? '队友概览' : 'Teammate overview')}
                title={view === 'overview' ? (zh ? '返回任务列表' : 'Back to tasks') : (zh ? '队友概览' : 'Teammate overview')}
                data-task-deck-action="overview"
                onClick={() => setView((prev) => (prev === 'overview' ? 'tasks' : 'overview'))}
              >
                <IconInfoGlyph size={15} />
              </button>
              <button
                type="button"
                className="dsh-td-icon-btn"
                aria-label={zh ? '队友设置' : 'Teammate settings'}
                title={zh ? '打开完整队友设置' : 'Open teammate settings'}
                data-task-deck-action="settings"
                onClick={() => handleOpenSettingsPage(null)}
              >
                <IconSettings size={15} />
              </button>
              <button
                type="button"
                className="dsh-td-icon-btn"
                aria-label={zh ? '关闭任务面板' : 'Close task deck'}
                title={zh ? '关闭' : 'Close'}
                data-task-deck-action="close"
                onClick={close}
              >
                <IconX size={15} />
              </button>
            </div>
          </header>

          <div className="dsh-td-deck-scroll">
            {view === 'overview' ? (
              <TeammateOverviewBody
                bot={bot}
                projects={projects}
                onOpenSettingsPage={handleOpenSettingsPage}
              />
            ) : view === 'deliverables' ? (
              <BotTaskDeckDeliverables
                botId={effectiveBotId}
                running={snapshot.running}
                recent={snapshot.recent}
                onOpenTaskDetail={handleOpenRunningDetail}
              />
            ) : (
              <div className="dsh-td-deck-sections">
                {snapshot.running.length > 0 && (
                  <section className="dsh-td-section" data-task-deck-section="running">
                    <div className="dsh-td-section-head">
                      <span className="dsh-td-section-label">
                        <span className="dsh-td-dot dsh-td-dot-running" aria-hidden="true" />
                        <span>{zh ? '进行中' : 'Running'}</span>
                        <span className="dsh-td-section-count">{snapshot.running.length}</span>
                      </span>
                    </div>
                    <div className="dsh-td-card-grid">
                      {snapshot.running.map((task) => (
                        <RunningTaskCardView
                          key={task.id}
                          task={task}
                          stopping={Boolean(stoppingTaskIds[task.id])}
                          onOpenDetail={handleOpenRunningDetail}
                          onStop={(t) => void handleStopTaskCard(t)}
                          onJumpApproval={handleJumpApproval}
                          onJumpReview={handleJumpReview}
                        />
                      ))}
                    </div>
                  </section>
                )}

                <section className="dsh-td-section" data-task-deck-section="standing">
                  <div className="dsh-td-section-head">
                    <span className="dsh-td-section-label">
                      <IconClock size={12} />
                      <span>{zh ? '常驻任务' : 'Standing'}</span>
                      {snapshot.standing.length > 0 && (
                        <span className="dsh-td-section-count">{snapshot.standing.length}</span>
                      )}
                    </span>
                    {snapshot.standingLoading && (
                      <IconSpinner size={12} />
                    )}
                  </div>

                  {snapshot.standingError && (
                    <div className="dsh-td-inline-error" role="alert">
                      <IconAlertTriangle size={13} />
                      <span>{snapshot.standingError}</span>
                      <button type="button" className="dsh-td-link-btn" onClick={() => void refresh()}>
                        <IconRefresh size={11} />
                        <span>{zh ? '重试' : 'Retry'}</span>
                      </button>
                    </div>
                  )}

                  <div className="dsh-td-card-grid">
                    {snapshot.standing.map((card) => (
                      <StandingTaskCardView
                        key={card.id}
                        card={card}
                        busyToggle={busyStandingIds[card.id] === 'toggle'}
                        busyRun={busyStandingIds[card.id] === 'run'}
                        onOpenDetail={handleOpenStandingDetail}
                        onToggle={(c, next) => void handleToggleStanding(c, next)}
                        onRunNow={(c) => void handleRunStandingNow(c)}
                      />
                    ))}
                    <NewStandingTaskCard
                      botId={bot.id}
                      workspaces={workspaceChoices}
                      onCreate={actions.createStanding}
                    />
                  </div>
                </section>

                {snapshot.recent.length > 0 && (
                  <section className="dsh-td-section" data-task-deck-section="recent">
                    <div className="dsh-td-section-head">
                      <button
                        type="button"
                        className="dsh-td-section-collapse-btn"
                        aria-expanded={!recentCollapsed}
                        onClick={() => setRecentCollapsed((prev) => !prev)}
                      >
                        {recentCollapsed ? <IconChevronRight size={12} /> : <IconChevronDown size={12} />}
                        <span>{zh ? '最近完成' : 'Recent'}</span>
                        <span className="dsh-td-section-count">{snapshot.recent.length}</span>
                      </button>
                    </div>
                    {!recentCollapsed && (
                      <div className="dsh-td-card-grid">
                        {snapshot.recent.map((task) => (
                          <RecentTaskCardView
                            key={task.id}
                            task={task}
                            onOpenDetail={handleOpenRunningDetail}
                            onJumpReview={handleJumpReview}
                          />
                        ))}
                      </div>
                    )}
                  </section>
                )}
              </div>
            )}
          </div>
        </aside>
      )}

      <BotTaskDetailModal
        target={detailTarget}
        actions={actions}
        onClose={closeDetail}
        onCloseDeck={close}
        onOpenTarget={openDetail}
      />
    </>
  );
}
