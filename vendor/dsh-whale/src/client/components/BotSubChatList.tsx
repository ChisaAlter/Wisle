// Bot sub-chat rows (non-home side/automation/connector/worker chats, home-owned worker rows, and nested worker rows).
// Enhanced with active-chat rim flash feedback, hover '...' & context menu (Open / Stop / Delete),
// and live 1s worker elapsed clock with hover Stop control.

import { useEffect, useMemo, useState, type MouseEvent } from 'react';
import {
  CHAT_TREE_CAPS,
  botChatFoldKey,
  botOwnChatTree,
  chatFoldCounts,
  chatFoldSummary,
  orderBotChats,
} from '../../shared/bot-sidebar-logic.js';
import {
  SESSION_DRAG_TYPE,
  botsStore,
  useBotsLocale,
  useBotsState,
} from '../store/bots-store';
import { RPC_METHODS, callBotRpc, type BotChatRow, type BotRecord, type BotWorkerRow } from '../store/rpc';
import { botHostScopeOf } from '../store/peer-routing';
import { readOptionalService, useOptionalServicesVersion } from '../store/ctx-service';
import { getTaskDeckClientContext, useCachedExternalSnapshot, type SessionStatusEntryLike } from '../hooks/useBotTaskDeck';
import { ConfirmDialogShell } from './BotConfirmDialogs';
import { BotChevron, BotDisclosure } from './BotDisclosure';
import { AccessibleMenu, SplitRow } from './Primitives';
import { formatBotRelativeTime, stripMarkdownPreview } from './bot-ui-helpers';
import {
  IconAlertTriangle,
  IconExternalLink,
  IconGlobe,
  IconInfo,
  IconMessageSquare,
  IconMoreHorizontal,
  IconPlug,
  IconSpinner,
  IconStopSquare,
  IconTrash,
  IconWrench,
  IconX,
  IconZap,
} from './Icons';

export interface BotSubChatListProps {
  bot: BotRecord;
  now: number;
  hideSleepingWorkers: boolean;
}

type SidebarWorkerRow = BotWorkerRow & {
  dispatchId?: string;
  taskId?: string;
  createdAt?: number;
  closedAt?: number;
};

const FLASH_CHAT_PANE_EVENT = 'dsh-bots:flash-chat-pane';

function chatRowKey(chat: BotChatRow): string {
  return chat.sessionId || chat.chatId || (chat as { id?: string }).id || '';
}

function workerRowKey(worker: SidebarWorkerRow, fallback: string): string {
  return String(worker.id ?? worker.dispatchId ?? worker.sessionId ?? worker.workspaceId ?? fallback);
}

function workerStopWorkId(worker: SidebarWorkerRow): string | null {
  const workId = worker.id ?? worker.dispatchId ?? worker.sessionId ?? worker.workspaceId;
  return workId ? String(workId) : null;
}

function isWorkerActive(worker: BotWorkerRow): boolean {
  return worker.state === 'running' || worker.state === 'working' || worker.state === 'needs-you';
}

function formatElapsedDuration(startedAt: number | undefined, tickNow: number): string {
  if (typeof startedAt !== 'number' || !Number.isFinite(startedAt) || startedAt <= 0) {
    return '';
  }
  const sec = Math.max(0, Math.floor((tickNow - startedAt) / 1000));
  if (sec < 60) {
    return `${sec}s`;
  }
  const mins = Math.floor(sec / 60);
  const remSec = sec % 60;
  if (mins < 60) {
    return `${mins}m ${String(remSec).padStart(2, '0')}s`;
  }
  const hrs = Math.floor(mins / 60);
  const remMin = mins % 60;
  return `${hrs}h ${String(remMin).padStart(2, '0')}m`;
}

function formatSettledAgo(settledAt: number | undefined, tickNow: number, zh: boolean): string {
  if (typeof settledAt !== 'number' || !Number.isFinite(settledAt) || settledAt <= 0) {
    return '';
  }
  const sec = Math.max(0, Math.floor((tickNow - settledAt) / 1000));
  if (sec < 60) {
    return zh ? '刚刚' : 'just now';
  }
  const mins = Math.floor(sec / 60);
  if (mins < 60) {
    return zh ? `${mins} 分钟前` : `${mins}m ago`;
  }
  const hrs = Math.floor(mins / 60);
  if (hrs < 24) {
    return zh ? `${hrs} 小时前` : `${hrs}h ago`;
  }
  const days = Math.floor(hrs / 24);
  return zh ? `${days} 天前` : `${days}d ago`;
}

function triggerChatPaneRimFlash(botId: string, sessionId: string): void {
  if (typeof window === 'undefined' || typeof document === 'undefined') {
    return;
  }
  window.dispatchEvent(new CustomEvent(FLASH_CHAT_PANE_EVENT, {
    detail: { botId, sessionId },
  }));
  const selectors = [
    `[data-session-id="${CSS.escape(sessionId)}"]`,
    '.dsh-bots-conv-frame',
    '[data-dsh-chat-pane]',
    'main',
  ];
  for (const selector of selectors) {
    const target = document.querySelector<HTMLElement>(selector);
    if (target) {
      target.classList.remove('dsh-bots-pane-rim-flash');
      // Force reflow so rapid re-clicks re-trigger the rim flash.
      void target.offsetWidth;
      target.classList.add('dsh-bots-pane-rim-flash');
      window.setTimeout(() => {
        target.classList.remove('dsh-bots-pane-rim-flash');
      }, 720);
      break;
    }
  }
}

const WORKER_STATE_LABELS: Record<string, { zh: string; en: string }> = {
  running: { zh: '运行中', en: 'Running' },
  working: { zh: '运行中', en: 'Running' },
  'needs-you': { zh: '需要你决定', en: 'Needs you' },
  failed: { zh: '失败', en: 'Failed' },
  unreachable: { zh: '已中断', en: 'Interrupted' },
  done: { zh: '已完成', en: 'Done' },
  preparing: { zh: '等待接收', en: 'Pending' },
  queued: { zh: '等待接收', en: 'Pending' },
  parked: { zh: '等待重连', en: 'Reconnecting' },
  verifying: { zh: '验证中', en: 'Verifying' },
  sleeping: { zh: '休眠', en: 'Sleeping' },
};

function workerStateLabel(state: string | undefined, zh: boolean): string {
  const entry = WORKER_STATE_LABELS[String(state ?? '')];
  if (!entry) return zh ? '后台任务' : 'Worker';
  return zh ? entry.zh : entry.en;
}

/**
 * Single-shape-per-state glyph for worker rows. Icons differentiate by shape
 * (spinner / triangle / cross / plug / clock), never by color alone; colors
 * reuse the existing Wisle state variables through the data-state CSS.
 */
function WorkerStateGlyph({ state, size = 13 }: { state?: string; size?: number }) {
  switch (state) {
    case 'needs-you':
      return <IconAlertTriangle size={size} />;
    case 'failed':
      return <IconX size={size} />;
    case 'unreachable':
      return <IconPlug size={size} />;
    case 'running':
    case 'working':
    case 'verifying':
    case 'preparing':
    case 'queued':
    case 'parked':
      return <IconSpinner size={size} />;
    case 'sleeping':
      return <IconClock size={size} />;
    default:
      return null;
  }
}

function ChatOriginIcon({ origin }: { origin: string }) {
  if (origin === 'automation') {
    return <IconZap size={14} />;
  }
  if (origin === 'work') {
    return <IconWrench size={14} />;
  }
  if (origin === 'side') {
    return <IconMessageSquare size={14} />;
  }
  return <IconGlobe size={14} />;
}

function ChatLiveBadge({ live }: { live?: BotChatRow['live'] }) {
  if (!live || live === 'idle') {
    return null;
  }
  if (live === 'replying') {
    return (
      <span className="dsh-bots-subrow-badge" data-live="replying">
        <IconSpinner size={8} strokeWidth={2.5} />
      </span>
    );
  }
  const tone = live === 'needs-you' || live === 'usage-limit' ? 'attention' : 'working';
  return <span className="dsh-bots-subrow-badge" data-live={tone} />;
}

/**
 * Reactive map of sessionId -> live status, shared with the task deck. Used to
 * attribute delegated approvals (registered on the PARENT session scope) back
 * to the requesting worker child session through `requester.sessionId`.
 */
function useSessionStatusMap(): ReadonlyMap<string, SessionStatusEntryLike> | undefined {
  useOptionalServicesVersion();
  const ctx = getTaskDeckClientContext();
  const source = readOptionalService<{ getSnapshot?: () => ReadonlyMap<string, SessionStatusEntryLike>; subscribe?: (l: () => void) => () => void }>(
    ctx,
    'uiSession.sessionStatus',
  );
  return useCachedExternalSnapshot(source);
}

/** Sessions (parent or child) whose pendingInteraction requests approval for `childSessionId`. */
function approvalPendingForChild(
  statusMap: ReadonlyMap<string, SessionStatusEntryLike> | undefined,
  childSessionId: string | null | undefined,
  parentSessionId: string | null | undefined,
): boolean {
  if (!statusMap || !childSessionId) return false;
  const own = statusMap.get(childSessionId)?.pendingInteraction;
  if (own) return true;
  if (!parentSessionId) return false;
  const parentPending = statusMap.get(parentSessionId)?.pendingInteraction;
  return parentPending?.requester?.sessionId === childSessionId;
}

function BotChatWorkerRows({
  bot,
  botId,
  keyPrefix,
  running: rawRunning,
  finished: rawFinished,
  hideSleepingWorkers,
  flat = false,
  activeBotId,
  activeSessionId,
  openMenuKey,
  stoppingKey,
  onOpenSession,
  onStopWorker,
  onToggleWorkerMenu,
  onOpenWorkerContextMenu,
}: {
  bot: BotRecord;
  botId: string;
  keyPrefix: string;
  running: SidebarWorkerRow[];
  finished: SidebarWorkerRow[];
  hideSleepingWorkers: boolean;
  flat?: boolean;
  activeBotId: string | null;
  activeSessionId: string | null;
  openMenuKey: string | null;
  stoppingKey: string | null;
  onOpenSession: (sessionId: string, isActive: boolean) => void;
  onStopWorker: (worker: SidebarWorkerRow, key: string) => Promise<void>;
  onToggleWorkerMenu: (
    worker: SidebarWorkerRow,
    key: string,
    label: string,
    isActive: boolean,
    canStop: boolean,
    triggerEl: HTMLElement,
  ) => void;
  onOpenWorkerContextMenu: (
    worker: SidebarWorkerRow,
    key: string,
    label: string,
    isActive: boolean,
    canStop: boolean,
    x: number,
    y: number,
    contextTriggerEl: HTMLElement | null,
  ) => void;
}) {
  const { locale, tr } = useBotsLocale();
  const zh = locale === 'zh-CN';
  const [extraShown, setExtraShown] = useState(0);
  const statusMap = useSessionStatusMap();

  const running = useMemo(
    () => rawRunning.filter((w) => !hideSleepingWorkers || w.state !== 'sleeping'),
    [rawRunning, hideSleepingWorkers],
  );
  const finished = useMemo(
    () => rawFinished.filter((w) => !hideSleepingWorkers || w.state !== 'sleeping'),
    [rawFinished, hideSleepingWorkers],
  );

  const hasActiveWorker = useMemo(() => running.some(isWorkerActive), [running]);
  const [tickNow, setTickNow] = useState(() => Date.now());

  // Tick every 1 second only while at least one worker is actively running.
  useEffect(() => {
    if (!hasActiveWorker) {
      return undefined;
    }
    setTickNow(Date.now());
    const id = window.setInterval(() => setTickNow(Date.now()), 1000);
    return () => window.clearInterval(id);
  }, [hasActiveWorker]);

  const runningLimit = CHAT_TREE_CAPS.runningShown + extraShown;
  const finishedLimit = CHAT_TREE_CAPS.finishedShown + extraShown;
  const shownRunning = running.slice(0, runningLimit);
  const shownFinished = finished.slice(0, finishedLimit);
  const remaining = Math.max(0, running.length - shownRunning.length)
    + Math.max(0, finished.length - shownFinished.length);

  if (shownRunning.length === 0 && shownFinished.length === 0) {
    return null;
  }

  return (
    <div className="dsh-bots-worker-list" data-root-workers={flat ? 'true' : undefined}>
      {[...shownRunning, ...shownFinished].map((worker, idx) => {
        const key = workerRowKey(worker, `${keyPrefix}-w-${idx}`);
        const menuKey = `worker:${key}`;
        const name = worker.title ?? worker.label ?? worker.statusText ?? (zh ? '后台任务' : 'Worker');
        const label = name;
        const active = isWorkerActive(worker);
        const stoppableState = active || worker.state === 'needs-you' || worker.state === 'parked' || worker.state === 'verifying';
        const settledAgo = worker.state === 'done'
          ? formatSettledAgo(worker.settledAt ?? worker.closedAt ?? worker.updatedAt, tickNow, zh)
          : '';
        const canStop = stoppableState && Boolean(workerStopWorkId(worker));
        const targetSession = worker.sessionId ?? null;
        const hasMenu = Boolean(targetSession) || canStop;
        const isRowActive = activeBotId === botId && Boolean(activeSessionId) && worker.sessionId === activeSessionId;
        const menuOpen = openMenuKey === menuKey;
        const waitingApproval = approvalPendingForChild(
          statusMap,
          worker.sessionId ?? null,
          worker.parentSessionId ?? null,
        );
        const effectiveState = waitingApproval && isWorkerActive(worker) ? 'needs-you' : worker.state;
        // The glyph is the same needs-you triangle, but a delegated approval
        // waiting on the user is not a worker decision: title it 待审批.
        const stateName = waitingApproval && isWorkerActive(worker)
          ? (zh ? '待审批' : 'Needs approval')
          : workerStateLabel(worker.state, zh);

        return (
          <SplitRow
            key={key}
            className="dsh-bots-worker-row"
            data-active={isRowActive ? 'true' : 'false'}
            data-active-worker={active ? 'true' : 'false'}
            data-menu-open={menuOpen ? 'true' : 'false'}
            draggable={Boolean(targetSession)}
            onDragStart={targetSession ? (e) => {
              e.stopPropagation();
              const dragSessionId = botsStore.prepareSessionDrag(bot, targetSession, 'dsh-bots:worker', label);
              if (!dragSessionId || !e.dataTransfer) return;
              e.dataTransfer.effectAllowed = 'copy';
              e.dataTransfer.setData(SESSION_DRAG_TYPE, dragSessionId);
            } : undefined}
            primaryDisabled={!targetSession}
            primaryAriaCurrent={isRowActive ? 'page' : undefined}
            primaryTitle={worker.statusText || worker.taskId || label}
            onPrimaryClick={(e) => {
              e.stopPropagation();
              if (!targetSession) return;
              if (waitingApproval) {
                // Handling belongs in the bot conversation: open the parent
                // session and scroll to the approval card there, never the
                // child session.
                const parentSid = worker.parentSessionId;
                if (parentSid) {
                  onOpenSession(parentSid, activeSessionId === parentSid);
                  if (typeof document !== 'undefined') {
                    const scrollToApproval = () => {
                      const el = document.querySelector(
                        '[data-approval-key], [data-approval-card], [data-dsh-approval]',
                      );
                      if (el && typeof el.scrollIntoView === 'function') {
                        el.scrollIntoView({ behavior: 'smooth', block: 'center' });
                      }
                    };
                    if (typeof window !== 'undefined') window.setTimeout(scrollToApproval, 120);
                  }
                  return;
                }
              }
              onOpenSession(targetSession, isRowActive);
            }}
            onContextMenu={hasMenu ? (e) => {
              e.preventDefault();
              e.stopPropagation();
              onOpenWorkerContextMenu(worker, menuKey, label, isRowActive, canStop, e.clientX, e.clientY, e.currentTarget);
            } : undefined}
            title={`${label} · ${stateName}`}
            trailing={(
              <span className="dsh-bots-worker-tail">
                <span className="dsh-bots-worker-hover-actions" aria-hidden="false">
                  {canStop && (
                    <button
                      type="button"
                      className="dsh-bots-icon-btn dsh-bots-icon-btn-sm"
                      disabled={stoppingKey === key}
                      aria-label={zh ? `停止 ${label}` : `Stop ${label}`}
                      title={zh ? '停止运行' : 'Stop worker'}
                      onClick={(e) => {
                        e.stopPropagation();
                        void onStopWorker(worker, key);
                      }}
                    >
                      <IconStopSquare size={12} />
                    </button>
                  )}
                  {hasMenu && (
                    <button
                      type="button"
                      className="dsh-bots-icon-btn dsh-bots-icon-btn-sm dsh-bots-subrow-more-btn"
                      aria-label={zh ? '更多子智能体操作' : 'Worker actions'}
                      aria-haspopup="menu"
                      aria-expanded={menuOpen}
                      onClick={(e) => {
                        e.stopPropagation();
                        onToggleWorkerMenu(worker, menuKey, label, isRowActive, canStop, e.currentTarget);
                      }}
                    >
                      <IconMoreHorizontal size={13} />
                    </button>
                  )}
                </span>
                <span
                  className="dsh-bots-worker-slot"
                  data-state={effectiveState}
                  role="img"
                  aria-label={stateName}
                  title={stateName}
                >
                  {effectiveState === 'done'
                    ? (settledAgo ? <span className="dsh-bots-worker-settled">{settledAgo}</span> : null)
                    : <WorkerStateGlyph state={effectiveState} />}
                </span>
              </span>
            )}
          >
            <span className="dsh-bots-subrow-title">{label}</span>
          </SplitRow>
        );
      })}
      {remaining > 0 ? (
        <button
          type="button"
          className="dsh-bots-worker-more"
          onClick={(e) => {
            e.stopPropagation();
            setExtraShown((prev) => prev + CHAT_TREE_CAPS.step);
          }}
        >
          {tr('bots.chats.showMoreWorkers', 'Show {{count}} more workers', {
            count: Math.min(remaining, CHAT_TREE_CAPS.step),
          })}
        </button>
      ) : extraShown > 0 ? (
        <button
          type="button"
          className="dsh-bots-worker-more"
          onClick={(e) => {
            e.stopPropagation();
            setExtraShown(0);
          }}
        >
          {tr('bots.chats.collapseWorkers', 'Collapse')}
        </button>
      ) : null}
    </div>
  );
}

type RowMenuState =
  | {
      kind: 'chat';
      key: string;
      chat: BotChatRow;
      isActive: boolean;
      x: number;
      y: number;
      triggerEl: HTMLElement | null;
      contextTriggerEl: HTMLElement | null;
    }
  | {
      kind: 'worker';
      key: string;
      worker: SidebarWorkerRow;
      label: string;
      isActive: boolean;
      canStop: boolean;
      x: number;
      y: number;
      triggerEl: HTMLElement | null;
      contextTriggerEl: HTMLElement | null;
    };

export function BotSubChatList({ bot, now, hideSleepingWorkers }: BotSubChatListProps) {
  const { locale, tr } = useBotsLocale();
  const zh = locale === 'zh-CN';
  const rawTree = useBotsState((state) => state.chatsByBot[bot.id]);
  const activeSessionId = useBotsState((state) => state.activeSessionId);
  const activeBotId = useBotsState((state) => state.activeBotId);
  const chatFolds = useBotsState((state) => state.chatFolds);

  const [menuState, setMenuState] = useState<RowMenuState | null>(null);
  const [deletingChatId, setDeletingChatId] = useState<string | null>(null);
  const [stoppingKey, setStoppingKey] = useState<string | null>(null);

  const { homeRunning, homeFinished, subChats } = useMemo(() => {
    const owned = rawTree ? (botOwnChatTree(rawTree) as { chats: BotChatRow[] }) : null;
    const openChats = (owned?.chats ?? []).filter((chat) => !chat.closed);
    const homeChats = openChats.filter((chat) => chat.origin === 'home');
    const nonHome = openChats.filter((chat) => chat.origin !== 'home');
    return {
      homeRunning: homeChats.flatMap((chat) => (chat.running ?? []) as SidebarWorkerRow[]),
      homeFinished: homeChats.flatMap((chat) => (chat.finished ?? []) as SidebarWorkerRow[]),
      subChats: orderBotChats(nonHome) as BotChatRow[],
    };
  }, [rawTree]);

  const hasVisibleHomeWorkers = useMemo(() => {
    const hasRunning = homeRunning.some((w) => !hideSleepingWorkers || w.state !== 'sleeping');
    const hasFinished = homeFinished.some((w) => !hideSleepingWorkers || w.state !== 'sleeping');
    return hasRunning || hasFinished;
  }, [hideSleepingWorkers, homeFinished, homeRunning]);

  const openSession = (sessionId: string, isActive: boolean) => {
    if (!sessionId) {
      return;
    }
    if (isActive) {
      triggerChatPaneRimFlash(bot.id, sessionId);
      return;
    }
    botsStore.openBotChat(bot.id, sessionId);
  };

  const openChatRow = (chat: BotChatRow, isActive: boolean) => {
    openSession(chatRowKey(chat), isActive);
  };

  const [pendingDelete, setPendingDelete] = useState<{
    sessionId: string;
    lockKey: string;
    chatId?: string;
    title: string;
  } | null>(null);

  const deleteChatSession = async (sessionId: string, lockKey: string, chatId?: string) => {
    setMenuState(null);
    if (!sessionId || deletingChatId === lockKey) {
      return;
    }
    setDeletingChatId(lockKey);
    try {
      await callBotRpc(RPC_METHODS.CHAT_DELETE, {
        botId: bot.id,
        sessionId,
        ...(chatId ? { chatId } : {}),
      });
      setPendingDelete(null);
      botsStore.pushToast({
        message: zh ? '已删除该会话' : 'Session deleted',
        tone: 'info',
      });
      void botsStore.refreshBotChatTree(bot.id);
      void botsStore.refresh();
    } catch (err) {
      botsStore.pushToast({
        message: err instanceof Error ? err.message : String(err),
        tone: 'error',
      });
    } finally {
      setDeletingChatId(null);
    }
  };

  const handleStopWorker = async (worker: SidebarWorkerRow, key: string) => {
    const workId = workerStopWorkId(worker);
    if (!workId || stoppingKey === key) {
      return;
    }
    setStoppingKey(key);
    try {
      await callBotRpc(RPC_METHODS.WORK_STOP, {
        botId: bot.id,
        workId,
        ...(worker.sessionId ? { sessionId: worker.sessionId } : {}),
      });
      botsStore.pushToast({
        message: zh ? '已发送停止指令' : 'Stop requested for worker',
        tone: 'info',
      });
      void botsStore.refreshBotChatTree(bot.id);
      void botsStore.refresh();
    } catch (err) {
      botsStore.pushToast({
        message: err instanceof Error ? err.message : String(err),
        tone: 'error',
      });
    } finally {
      setStoppingKey(null);
    }
  };

  const clampMenuPos = (x: number, y: number) => ({
    x: Math.max(8, Math.min(x, window.innerWidth - 188)),
    y: Math.max(8, Math.min(y, window.innerHeight - 148)),
  });

  const openChatMenuAt = (
    chat: BotChatRow,
    isActive: boolean,
    x: number,
    y: number,
    triggerEl: HTMLElement | null = null,
    contextTriggerEl: HTMLElement | null = null,
  ) => {
    const key = chatRowKey(chat);
    const pos = clampMenuPos(x, y);
    setMenuState({ kind: 'chat', key, chat, isActive, ...pos, triggerEl, contextTriggerEl });
  };

  const openWorkerMenuAt = (
    worker: SidebarWorkerRow,
    key: string,
    label: string,
    isActive: boolean,
    canStop: boolean,
    x: number,
    y: number,
    triggerEl: HTMLElement | null = null,
    contextTriggerEl: HTMLElement | null = null,
  ) => {
    const pos = clampMenuPos(x, y);
    setMenuState({ kind: 'worker', key, worker, label, isActive, canStop, ...pos, triggerEl, contextTriggerEl });
  };

  if (!hasVisibleHomeWorkers && subChats.length === 0) {
    return null;
  }

  return (
    <div className="dsh-bots-sublist" data-paused={bot.paused ? 'true' : 'false'}>
      {hasVisibleHomeWorkers && (
        <BotChatWorkerRows
          bot={bot}
          botId={bot.id}
          keyPrefix={`home:${bot.id}`}
          running={homeRunning}
          finished={homeFinished}
          hideSleepingWorkers={hideSleepingWorkers}
          flat
          activeBotId={activeBotId}
          activeSessionId={activeSessionId}
          openMenuKey={menuState?.kind === 'worker' ? menuState.key : null}
          stoppingKey={stoppingKey}
          onOpenSession={openSession}
          onStopWorker={handleStopWorker}
          onToggleWorkerMenu={(worker, key, label, isActive, canStop, triggerEl) => {
            if (menuState?.kind === 'worker' && menuState.key === key) {
              setMenuState(null);
            } else {
              const rect = triggerEl.getBoundingClientRect();
              openWorkerMenuAt(worker, key, label, isActive, canStop, rect.left, rect.bottom + 4, triggerEl);
            }
          }}
          onOpenWorkerContextMenu={(worker, key, label, isActive, canStop, x, y, contextTriggerEl) => {
            openWorkerMenuAt(worker, key, label, isActive, canStop, x, y, null, contextTriggerEl);
          }}
        />
      )}

      {subChats.map((chat) => {
        const chatKey = chatRowKey(chat);
        const label = stripMarkdownPreview(
          chat.title || (chat.origin === 'automation'
            ? tr('bots.chats.kindAutomation', 'Automation')
            : tr('bots.chats.kindSide', 'Side chat')),
          100,
        );
        const foldKey = botChatFoldKey(botHostScopeOf(bot), bot.id, chatKey);
        const foldCounts = chatFoldCounts(chat) as { waiting: number; running: number } | null;
        const hasWorkers = (chat.running?.length ?? 0) > 0 || (chat.finished?.length ?? 0) > 0;
        const folded = chatFolds[foldKey] ? chatFolds[foldKey] === 'folded' : !foldCounts;
        const isActive =
          activeBotId === bot.id
          && Boolean(activeSessionId)
          && (activeSessionId === chat.sessionId || activeSessionId === chat.chatId || activeSessionId === chatKey);
        const menuOpen = menuState?.kind === 'chat' && menuState.key === chatKey;
        const timeText = formatBotRelativeTime(chat.lastActiveAt, now, locale);
        const foldText = folded && foldCounts ? chatFoldSummary(tr, foldCounts) : '';
        const toggleWorkers = (e: MouseEvent) => {
          e.stopPropagation();
          botsStore.setChatFold(foldKey, folded ? 'open' : 'folded');
        };

        return (
          <div key={chatKey}>
            <SplitRow
              className="dsh-bots-subrow"
              data-active={isActive ? 'true' : 'false'}
              data-unread={chat.unread ? 'true' : 'false'}
              data-menu-open={menuOpen ? 'true' : 'false'}
              draggable={Boolean(chat.sessionId)}
              onDragStart={chat.sessionId ? (e) => {
                e.stopPropagation();
                const dragSessionId = botsStore.prepareSessionDrag(bot, chat.sessionId, 'dsh-bots:chat', label);
                if (!dragSessionId || !e.dataTransfer) return;
                e.dataTransfer.effectAllowed = 'copy';
                e.dataTransfer.setData(SESSION_DRAG_TYPE, dragSessionId);
              } : undefined}
              title={label}
              primaryTitle={label}
              primaryAriaCurrent={isActive ? 'page' : undefined}
              onPrimaryClick={(e) => {
                e.stopPropagation();
                openChatRow(chat, isActive);
              }}
              onContextMenu={(e) => {
                e.preventDefault();
                e.stopPropagation();
                openChatMenuAt(chat, isActive, e.clientX, e.clientY, null, e.currentTarget);
              }}
              trailing={(
                <>
                  <span className="dsh-bots-subrow-tail">
                    {foldText ? (
                      <button
                        type="button"
                        className="dsh-bots-subrow-fold-meta"
                        aria-expanded={!folded}
                        onClick={toggleWorkers}
                      >
                        {foldText}
                      </button>
                    ) : timeText ? (
                      <span className="dsh-bots-subrow-meta">{timeText}</span>
                    ) : null}

                    <button
                      type="button"
                      className="dsh-bots-icon-btn dsh-bots-icon-btn-sm dsh-bots-subrow-more-btn"
                      aria-label={zh ? '更多会话操作' : 'Session actions'}
                      aria-haspopup="menu"
                      aria-expanded={menuOpen}
                      onClick={(e) => {
                        e.stopPropagation();
                        const rect = e.currentTarget.getBoundingClientRect();
                        if (menuState?.kind === 'chat' && menuState.key === chatKey) {
                          setMenuState(null);
                        } else {
                          openChatMenuAt(chat, isActive, rect.left, rect.bottom + 4, e.currentTarget);
                        }
                      }}
                    >
                      <IconMoreHorizontal size={13} />
                    </button>
                  </span>

                  {hasWorkers && (
                    <button
                      type="button"
                      className="dsh-bots-icon-btn dsh-bots-icon-btn-sm"
                      aria-expanded={!folded}
                      onClick={toggleWorkers}
                      aria-label={folded ? (zh ? '展开后台任务' : 'Expand workers') : (zh ? '收起后台任务' : 'Collapse workers')}
                    >
                      <BotChevron open={!folded} size={12} />
                    </button>
                  )}
                </>
              )}
            >
              <span className="dsh-bots-subrow-icon">
                <ChatOriginIcon origin={chat.origin} />
                <ChatLiveBadge live={chat.live} />
              </span>
              <span className="dsh-bots-subrow-title">{label}</span>
            </SplitRow>
            <BotDisclosure open={hasWorkers && !folded} className="dsh-bots-workers-disclosure">
              <BotChatWorkerRows
                bot={bot}
                botId={bot.id}
                keyPrefix={chatKey}
                running={(chat.running ?? []) as SidebarWorkerRow[]}
                finished={(chat.finished ?? []) as SidebarWorkerRow[]}
                hideSleepingWorkers={hideSleepingWorkers}
                activeBotId={activeBotId}
                activeSessionId={activeSessionId}
                openMenuKey={menuState?.kind === 'worker' ? menuState.key : null}
                stoppingKey={stoppingKey}
                onOpenSession={openSession}
                onStopWorker={handleStopWorker}
                onToggleWorkerMenu={(worker, key, wLabel, wIsActive, canStop, triggerEl) => {
                  if (menuState?.kind === 'worker' && menuState.key === key) {
                    setMenuState(null);
                  } else {
                    const rect = triggerEl.getBoundingClientRect();
                    openWorkerMenuAt(worker, key, wLabel, wIsActive, canStop, rect.left, rect.bottom + 4, triggerEl);
                  }
                }}
                onOpenWorkerContextMenu={(worker, key, wLabel, wIsActive, canStop, x, y, contextTriggerEl) => {
                  openWorkerMenuAt(worker, key, wLabel, wIsActive, canStop, x, y, null, contextTriggerEl);
                }}
              />
            </BotDisclosure>
          </div>
        );
      })}

      {menuState && typeof document !== 'undefined' && (
        <AccessibleMenu
          open
          onClose={() => setMenuState(null)}
          ariaLabel={menuState.kind === 'chat' ? (zh ? '会话操作菜单' : 'Session actions') : (zh ? '子智能体操作菜单' : 'Worker actions')}
          triggerEl={menuState.triggerEl}
          contextTriggerEl={menuState.contextTriggerEl}
          className="dsh-bots-chat-row-menu"
          style={{ left: menuState.x, top: menuState.y, width: 176 }}
          onClick={(e) => e.stopPropagation()}
        >
          {menuState.kind === 'chat' ? (
            <>
              <button
                type="button"
                className="dsh-bots-menu-item"
                role="menuitem"
                onClick={() => {
                  const { chat, isActive } = menuState;
                  setMenuState(null);
                  openChatRow(chat, isActive);
                }}
              >
                <IconExternalLink size={13} />
                <span>{zh ? '打开会话' : 'Open session'}</span>
              </button>
              {menuState.chat.workState === 'running' && (menuState.chat.workId || menuState.chat.dispatchId) && (
                <button
                  type="button"
                  className="dsh-bots-menu-item"
                  role="menuitem"
                  disabled={stoppingKey === menuState.key}
                  onClick={() => {
                    const { chat, key } = menuState;
                    setMenuState(null);
                    void handleStopWorker({
                      id: chat.workId ?? chat.dispatchId,
                      dispatchId: chat.dispatchId,
                      sessionId: chat.sessionId,
                      title: chat.title,
                      state: 'running',
                    }, key);
                  }}
                >
                  <IconStopSquare size={13} />
                  <span>{zh ? '停止运行' : 'Stop worker'}</span>
                </button>
              )}
              <div className="dsh-bots-menu-sep" role="separator" />
              <button
                type="button"
                className="dsh-bots-menu-item dsh-bots-menu-item-danger"
                role="menuitem"
                disabled={deletingChatId === menuState.key}
                onClick={() => {
                  const target = menuState;
                  setMenuState(null);
                  setPendingDelete({
                    sessionId: target.key,
                    lockKey: target.key,
                    chatId: target.chat.chatId,
                    title: target.chat.title || (zh ? '支线会话' : 'Side session'),
                  });
                }}
              >
                <IconTrash size={13} />
                <span>{zh ? '删除会话' : 'Delete session'}</span>
              </button>
            </>
          ) : (
            <>
              {menuState.worker.sessionId && (
                <button
                  type="button"
                  className="dsh-bots-menu-item"
                  role="menuitem"
                  onClick={() => {
                    const sid = menuState.worker.sessionId!;
                    const { isActive } = menuState;
                    setMenuState(null);
                    openSession(sid, isActive);
                  }}
                >
                  <IconExternalLink size={13} />
                  <span>{zh ? '打开会话' : 'Open session'}</span>
                </button>
              )}
              {menuState.canStop && (
                <button
                  type="button"
                  className="dsh-bots-menu-item"
                  role="menuitem"
                  disabled={stoppingKey === menuState.key.replace(/^worker:/, '')}
                  onClick={() => {
                    const { worker, key } = menuState;
                    setMenuState(null);
                    void handleStopWorker(worker, key.replace(/^worker:/, ''));
                  }}
                >
                  <IconStopSquare size={13} />
                  <span>{zh ? '停止运行' : 'Stop worker'}</span>
                </button>
              )}
              {menuState.worker.sessionId && (
                <>
                  <div className="dsh-bots-menu-sep" role="separator" />
                  <button
                    type="button"
                    className="dsh-bots-menu-item dsh-bots-menu-item-danger"
                    role="menuitem"
                    disabled={deletingChatId === menuState.key}
                    onClick={() => {
                      const target = menuState;
                      setMenuState(null);
                      setPendingDelete({
                        sessionId: target.worker.sessionId!,
                        lockKey: target.key,
                        title: target.label || (zh ? '后台任务会话' : 'Worker session'),
                      });
                    }}
                  >
                    <IconTrash size={13} />
                    <span>{zh ? '删除会话' : 'Delete session'}</span>
                  </button>
                </>
              )}
            </>
          )}
        </AccessibleMenu>
      )}
      <ConfirmDialogShell
        open={Boolean(pendingDelete)}
        danger
        busy={Boolean(pendingDelete && deletingChatId === pendingDelete.lockKey)}
        title={pendingDelete
          ? (zh ? `删除会话「${pendingDelete.title}」？` : `Delete session "${pendingDelete.title}"?`)
          : ''}
        description={zh
          ? '将永久删除该会话记录，无法恢复；不影响队友主会话和长期记忆。'
          : 'Permanently deletes this session history and cannot be undone. The teammate’s main session and memory stay intact.'}
        confirmLabel={zh ? '删除会话' : 'Delete session'}
        onCancel={() => {
          if (!deletingChatId) {
            setPendingDelete(null);
          }
        }}
        onConfirm={() => {
          if (pendingDelete) {
            void deleteChatSession(pendingDelete.sessionId, pendingDelete.lockKey, pendingDelete.chatId);
          }
        }}
      />
    </div>
  );
}
