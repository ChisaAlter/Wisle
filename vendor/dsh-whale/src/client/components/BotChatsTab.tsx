// Right-panel Chats tab: split Chats/Workers search, '+ New chat', 'Adopt ordinary session as crew…' modal,
// adopted crew list with release action, full active & closed conversation tree with hover '⋯' &
// context menu (Open / Delete side chat), live 1s Worker elapsed timing + hover Stop + detail tooltip,
// skeleton loading, error retry & Show fewer.

import {
  useCallback,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
  type MouseEvent as ReactMouseEvent,
  type ReactNode,
} from 'react';
import { createPortal } from 'react-dom';
import { addressedBotWords } from '../../shared/bot-quiet-result.js';
import { CHAT_TREE_CAPS, orderBotChats } from '../../shared/bot-sidebar-logic.js';
import {
  botsStore,
  useBotsLocale,
  useBotsState,
  useNow,
} from '../store/bots-store';
import {
  RPC_METHODS,
  callBotRpc,
  type BotChatRow,
  type BotCrewAdoption,
  type BotRecord,
  type BotWorkerRow,
} from '../store/rpc';
import { CrewRulesChoice } from './CrewRulesChoice';
import { ConfirmDialogShell } from './BotConfirmDialogs';
import { BotChevron, BotDisclosure } from './BotDisclosure';
import { AccessibleMenu, ModalDialog, SettingsSelect, SplitRow } from './Primitives';
import { formatBotRelativeTime } from './bot-ui-helpers';
import {
  IconExternalLink,
  IconHome,
  IconMessageSquare,
  IconMoreHorizontal,
  IconPlus,
  IconRefresh,
  IconSearch,
  IconSpinner,
  IconStopSquare,
  IconTrash,
  IconUsers,
  IconWrench,
  IconX,
  IconZap,
} from './Icons';

export interface BotChatsTabProps {
  bot: BotRecord;
}

interface ExtendedWorkerRow extends BotWorkerRow {
  dispatchId?: string;
  taskId?: string;
  createdAt?: number;
  closedAt?: number;
  cwd?: string;
  workspacePath?: string;
  branch?: string;
  summary?: string;
  resultSummary?: string;
  chatTitle?: string;
  parentChatTitle?: string;
  parentSessionId?: string;
}

interface ChatContextMenuState {
  chat: BotChatRow;
  isHome: boolean;
  isRunning: boolean;
  x: number;
  y: number;
  triggerEl: HTMLElement | null;
  contextTriggerEl: HTMLElement | null;
}

interface WorkerTooltipState {
  key: string;
  tooltipId: string;
  worker: ExtendedWorkerRow;
  rect: DOMRect;
}

const INITIAL_CHATS_SHOWN = 8;
const INITIAL_WORKERS_CAP = CHAT_TREE_CAPS.runningShown + CHAT_TREE_CAPS.finishedShown;
const RPC_CHAT_DELETE = RPC_METHODS.CHAT_DELETE;
const RPC_WORK_STOP = RPC_METHODS.WORK_STOP;

function chatOriginIcon(origin: string) {
  if (origin === 'home') {
    return <IconHome size={13} />;
  }
  if (origin === 'automation') {
    return <IconZap size={13} />;
  }
  if (origin === 'work') {
    return <IconWrench size={13} />;
  }
  return <IconMessageSquare size={13} />;
}

function isWorkerRunning(state: BotWorkerRow['state']): boolean {
  return state === 'running' || state === 'working';
}

function workerBadgeClass(state: BotWorkerRow['state']): string {
  if (state === 'needs-you') {
    return 'dsh-bots-badge dsh-bots-badge-warn';
  }
  if (state === 'parked') {
    return 'dsh-bots-badge dsh-bots-badge-parked';
  }
  if (state === 'failed') {
    return 'dsh-bots-badge dsh-bots-badge-danger';
  }
  if (state === 'running' || state === 'working') {
    return 'dsh-bots-badge dsh-bots-badge-accent';
  }
  return 'dsh-bots-badge';
}

function workerStateLabel(state: BotWorkerRow['state'], zh: boolean): string {
  const map: Record<string, [string, string]> = {
    'needs-you': ['等待处理', 'Needs you'],
    queued: ['排队中', 'Queued'],
    preparing: ['等待接收', 'Awaiting acceptance'],
    verifying: ['验证中', 'Verifying'],
    parked: ['等待重连', 'Awaiting reconnection'],
    running: ['运行中', 'Running'],
    working: ['进行中', 'Working'],
    failed: ['失败', 'Failed'],
    done: ['已完成', 'Done'],
    sleeping: ['休眠', 'Sleeping'],
    unreachable: ['不可达', 'Unreachable'],
  };
  const pair = map[state] ?? [state, state];
  return zh ? pair[0] : pair[1];
}

function crewRoleLabel(role: string | null | undefined, zh: boolean): string {
  if (role === 'researcher') return zh ? '调研员' : 'Researcher';
  if (role === 'reviewer') return zh ? '审校员' : 'Reviewer';
  return !role || role === 'crew' ? (zh ? '协作会话' : 'Collaborator') : role;
}

function formatWorkerDuration(ms: number): string {
  const totalSec = Math.max(0, Math.floor(ms / 1000));
  if (totalSec < 60) {
    return `${totalSec}s`;
  }
  const mins = Math.floor(totalSec / 60);
  const secs = totalSec % 60;
  if (mins < 60) {
    return `${mins}m ${String(secs).padStart(2, '0')}s`;
  }
  const hours = Math.floor(mins / 60);
  const remMins = mins % 60;
  return `${hours}h ${String(remMins).padStart(2, '0')}m`;
}

function resolveWorkerKey(worker: ExtendedWorkerRow, fallback: string): string {
  return String(worker.id ?? worker.dispatchId ?? worker.sessionId ?? fallback);
}

function resolveWorkerWorkId(worker: ExtendedWorkerRow): string | null {
  const id = worker.id ?? worker.dispatchId ?? worker.sessionId ?? null;
  return id ? String(id) : null;
}

function highlightMatch(text: string, needle: string): ReactNode {
  const q = needle.trim();
  if (!q || !text) {
    return text;
  }
  const lower = text.toLowerCase();
  const qLower = q.toLowerCase();
  const idx = lower.indexOf(qLower);
  if (idx < 0) {
    return text;
  }
  return (
    <>
      {text.slice(0, idx)}
      <mark className="dsh-bots-mark">{text.slice(idx, idx + q.length)}</mark>
      {text.slice(idx + q.length)}
    </>
  );
}

function useLiveSecondTick(active: boolean): number {
  const [tick, setTick] = useState<number>(() => Date.now());
  useEffect(() => {
    if (!active) {
      return undefined;
    }
    setTick(Date.now());
    const id = window.setInterval(() => setTick(Date.now()), 1000);
    return () => window.clearInterval(id);
  }, [active]);
  return tick;
}

export function BotChatsTab({ bot }: BotChatsTabProps) {
  const { locale, tr } = useBotsLocale();
  const zh = locale === 'zh-CN';
  const now = useNow(60_000);
  const activeSessionId = useBotsState((state) => state.activeSessionId);
  const cachedTree = useBotsState((state) => state.chatsByBot[bot.id]);
  const changeSeq = useBotsState((state) => state.changeSeq);
  const [query, setQuery] = useState('');
  const [remoteChats, setRemoteChats] = useState<BotChatRow[] | null>(null);
  const [remoteWorkers, setRemoteWorkers] = useState<ExtendedWorkerRow[] | null>(null);
  const [searching, setSearching] = useState(false);
  const [loadingTree, setLoadingTree] = useState(!cachedTree);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [expandedIds, setExpandedIds] = useState<Record<string, boolean>>({});
  const [workerCaps, setWorkerCaps] = useState<Record<string, number>>({});
  const [visibleLimit, setVisibleLimit] = useState(INITIAL_CHATS_SHOWN);
  const [starting, setStarting] = useState(false);

  // Crew adoption state
  const [crewList, setCrewList] = useState<BotCrewAdoption[]>([]);
  const [crewOpen, setCrewOpen] = useState(true);
  const [adoptModalOpen, setAdoptModalOpen] = useState(false);
  const [adoptSessionId, setAdoptSessionId] = useState('');
  const [candidates, setCandidates] = useState<BotCrewAdoption[]>([]);
  const [shareRules, setShareRules] = useState(false);
  const candidateListId = useId();
  const [adoptTitle, setAdoptTitle] = useState('');
  const [adoptCwd, setAdoptCwd] = useState('');
  const [adoptRole, setAdoptRole] = useState('crew');
  const [adopting, setAdopting] = useState(false);
  const [releasingId, setReleasingId] = useState<string | null>(null);

  const [menuState, setMenuState] = useState<ChatContextMenuState | null>(null);
  const [confirmDelete, setConfirmDelete] = useState<BotChatRow | null>(null);
  const [deletingSessionId, setDeletingSessionId] = useState<string | null>(null);
  const [stoppingWorkIds, setStoppingWorkIds] = useState<Record<string, boolean>>({});
  const [tooltip, setTooltip] = useState<WorkerTooltipState | null>(null);

  const crewPanelId = useId();
  const crewToggle = useRef<HTMLButtonElement | null>(null);
  const workerTooltipIdPrefix = useId();
  const adoptSessionInputRef = useRef<HTMLInputElement | null>(null);
  const [pendingDeleteChat, setPendingDeleteChat] = useState<BotChatRow | null>(null);
  const [adoptQuery, setAdoptQuery] = useState('');
  const [adoptPickerOpen, setAdoptPickerOpen] = useState(false);
  const hoverTimerRef = useRef<number | null>(null);
  const hideTimerRef = useRef<number | null>(null);

  const loadCrew = useCallback(async () => {
    const rows = await botsStore.listCrew(bot.id);
    setCrewList(rows);
  }, [bot.id]);

  const loadChatTree = useCallback(async (showSkeleton = false) => {
    if (showSkeleton) {
      setLoadingTree(true);
    }
    setLoadError(null);
    try {
      const tree = await botsStore.refreshBotChatTree(bot.id);
      if (!tree || !Array.isArray(tree.chats)) {
        throw new Error(zh ? '返回的聊天列表格式无效' : 'Invalid chat tree payload');
      }
    } catch (err) {
      setLoadError(err instanceof Error ? err.message : String(err));
    } finally {
      setLoadingTree(false);
    }
  }, [bot.id, zh]);

  useEffect(() => {
    setVisibleLimit(INITIAL_CHATS_SHOWN);
    setConfirmDelete(null);
    setMenuState(null);
    setTooltip(null);
    void loadChatTree(!cachedTree);
  }, [bot.id]);

  useEffect(() => {
    void loadCrew();
  }, [bot.id, changeSeq, loadCrew]);

  useEffect(() => {
    if (changeSeq > 0) {
      void botsStore.refreshBotChatTree(bot.id);
    }
  }, [bot.id, changeSeq]);

  const clearTooltipTimers = useCallback(() => {
    if (hoverTimerRef.current !== null) {
      window.clearTimeout(hoverTimerRef.current);
      hoverTimerRef.current = null;
    }
    if (hideTimerRef.current !== null) {
      window.clearTimeout(hideTimerRef.current);
      hideTimerRef.current = null;
    }
  }, []);

  const hideWorkerTooltip = useCallback(() => {
    clearTooltipTimers();
    setTooltip(null);
  }, [clearTooltipTimers]);

  useEffect(() => {
    if (!tooltip || typeof document === 'undefined') {
      return undefined;
    }
    const handleEsc = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        event.preventDefault();
        event.stopPropagation();
        hideWorkerTooltip();
      }
    };
    document.addEventListener('keydown', handleEsc, true);
    return () => document.removeEventListener('keydown', handleEsc, true);
  }, [hideWorkerTooltip, tooltip]);

  useEffect(() => {
    return () => {
      clearTooltipTimers();
    };
  }, [clearTooltipTimers]);

  // Debounced search RPC (supports both flat array and { chats, workers } split payloads)
  useEffect(() => {
    const trimmed = query.trim();
    if (!trimmed) {
      setRemoteChats(null);
      setRemoteWorkers(null);
      setSearching(false);
      return undefined;
    }
    let cancelled = false;
    setSearching(true);
    const timer = window.setTimeout(() => {
      void callBotRpc<{ chats?: BotChatRow[]; workers?: ExtendedWorkerRow[] } | BotChatRow[]>(
        RPC_METHODS.CHATS_SEARCH,
        { botId: bot.id, query: trimmed },
      )
        .then((res) => {
          if (cancelled) return;
          if (Array.isArray(res)) {
            setRemoteChats(res);
            setRemoteWorkers(null);
          } else {
            setRemoteChats(Array.isArray(res?.chats) ? res.chats : []);
            setRemoteWorkers(Array.isArray(res?.workers) ? res.workers : null);
          }
        })
        .catch((err) => {
          console.warn('[dsh-bots] chats search fallback to local filter', err);
          if (!cancelled) {
            setRemoteChats(null);
            setRemoteWorkers(null);
          }
        })
        .finally(() => {
          if (!cancelled) setSearching(false);
        });
    }, 200);
    return () => {
      cancelled = true;
      window.clearTimeout(timer);
    };
  }, [bot.id, query]);

  const trimmedQuery = query.trim();
  const isSearching = trimmedQuery.length > 0;
  const allLocalChats = useMemo(
    () => orderBotChats(cachedTree?.chats ?? []) as BotChatRow[],
    [cachedTree?.chats],
  );

  // Split search results: matched Chats vs matched Workers
  const matchedChats = useMemo<BotChatRow[]>(() => {
    if (!isSearching) {
      return allLocalChats;
    }
    const q = trimmedQuery.toLowerCase();
    if (remoteChats !== null) {
      return orderBotChats(remoteChats) as BotChatRow[];
    }
    return allLocalChats.filter((chat) => {
      const title = (chat.title || (chat.origin === 'home' ? 'Home Chat' : '')).toLowerCase();
      const lastMsg = chat.lastMessageText ? (addressedBotWords(chat.lastMessageText) ?? '') : '';
      const preview = (lastMsg || chat.statusText || '').toLowerCase();
      return title.includes(q) || preview.includes(q);
    });
  }, [allLocalChats, isSearching, remoteChats, trimmedQuery]);

  const matchedWorkers = useMemo<ExtendedWorkerRow[]>(() => {
    if (!isSearching) {
      return [];
    }
    const q = trimmedQuery.toLowerCase();
    const seen = new Set<string>();
    const out: ExtendedWorkerRow[] = [];

    const pushWorker = (w: ExtendedWorkerRow, parentChat?: BotChatRow) => {
      const enriched: ExtendedWorkerRow = {
        ...w,
        parentChatTitle: w.parentChatTitle ?? w.chatTitle ?? parentChat?.title ?? (parentChat?.origin === 'home' ? tr('bots.chats.home', '主对话') : undefined),
        parentSessionId: w.parentSessionId ?? parentChat?.sessionId,
      };
      const key = resolveWorkerKey(enriched, `${parentChat?.chatId ?? 'w'}-${out.length}`);
      if (seen.has(key)) return;
      seen.add(key);
      out.push(enriched);
    };

    if (remoteWorkers) {
      for (const w of remoteWorkers) {
        pushWorker(w);
      }
    }

    const pool = [...allLocalChats, ...(remoteChats ?? [])];
    for (const chat of pool) {
      const workers = [...(chat.running ?? []), ...(chat.finished ?? [])] as ExtendedWorkerRow[];
      for (const w of workers) {
        const hay = `${w.title ?? ''} ${w.label ?? ''} ${w.statusText ?? ''} ${w.summary ?? ''} ${w.cwd ?? ''} ${w.workspaceId ?? ''} ${w.branch ?? ''} ${chat.title ?? ''}`.toLowerCase();
        if (hay.includes(q)) {
          pushWorker(w, chat);
        }
      }
    }
    return out;
  }, [allLocalChats, isSearching, remoteChats, remoteWorkers, tr, trimmedQuery]);

  // Check if any visible worker is running to drive 1-second live timer
  const hasRunningWorkers = useMemo(() => {
    if (matchedWorkers.some((w) => isWorkerRunning(w.state))) {
      return true;
    }
    return allLocalChats.some((chat) => (chat.running ?? []).some((w) => isWorkerRunning(w.state)));
  }, [allLocalChats, matchedWorkers]);

  const liveNow = useLiveSecondTick(hasRunningWorkers);

  const shownChats = isSearching ? matchedChats : matchedChats.slice(0, visibleLimit);
  const remaining = isSearching ? 0 : Math.max(0, matchedChats.length - shownChats.length);
  const canShowFewer = !isSearching && visibleLimit > INITIAL_CHATS_SHOWN && matchedChats.length > INITIAL_CHATS_SHOWN;

  const handleNewChat = async () => {
    setStarting(true);
    try {
      await botsStore.startSideChat(bot.id);
    } finally {
      setStarting(false);
    }
  };

  useEffect(() => {
    if (!adoptModalOpen) return;
    let live = true;
    setCandidates([]);
    void callBotRpc<{ sessions?: BotCrewAdoption[] }>(RPC_METHODS.CREW_CANDIDATES, { botId: bot.id }).then(result => {
      if (live) setCandidates(result?.sessions ?? []);
    }).catch(err => {
      if (live) botsStore.pushToast({ message: err instanceof Error ? err.message : String(err), tone: 'error' });
    });
    return () => { live = false; };
  }, [adoptModalOpen, bot.id]);

  const handleAdoptSubmit = async () => {
    const sid = adoptSessionId.trim();
    if (!sid || adopting) return;
    setAdopting(true);
    try {
      await botsStore.adoptCrew({
        botId: bot.id,
        sessionId: sid,
        ...(adoptTitle.trim() ? { title: adoptTitle.trim() } : {}),
        ...(adoptCwd.trim() ? { cwd: adoptCwd.trim() } : {}),
        role: adoptRole || 'crew', shareRules,
      });
      setAdoptModalOpen(false);
      setAdoptSessionId('');
      setAdoptTitle('');
      setAdoptCwd('');
      setAdoptRole('crew');
      await loadCrew();
      botsStore.pushToast({ message: zh ? '已关联该会话' : 'Session linked', tone: 'success' });
    } catch (err) {
      botsStore.pushToast({ message: err instanceof Error ? err.message : String(err), tone: 'error' });
    } finally {
      setAdopting(false);
    }
  };

  const handleReleaseCrew = async (sessionId: string, membershipEpoch?: number) => {
    if (releasingId) return;
    setReleasingId(sessionId);
    try {
      const release = document.activeElement;
      await botsStore.releaseCrew(sessionId, bot.id, membershipEpoch);
      await loadCrew();
      if (document.activeElement === release || document.activeElement === document.body) {
        crewToggle.current?.focus({ preventScroll: true });
      }
      botsStore.pushToast({ message: zh ? '已解除该会话的关联' : 'Session unlinked', tone: 'info' });
    } catch (err) {
      botsStore.pushToast({ message: err instanceof Error ? err.message : String(err), tone: 'error' });
    } finally {
      setReleasingId(null);
    }
  };

  const openChat = (chat: BotChatRow, isHome: boolean) => {
    if (isHome) {
      void botsStore.openBotHome(bot.id);
    } else {
      botsStore.openBotChat(bot.id, chat.sessionId);
    }
  };

  const executeDeleteChat = async (chat: BotChatRow, stopRunningWorkers = false) => {
    setDeletingSessionId(chat.sessionId);
    setMenuState(null);
    setConfirmDelete(null);
    try {
      if (stopRunningWorkers && (chat.running?.length ?? 0) > 0) {
        await Promise.allSettled(
          (chat.running ?? []).map((w) => {
            const wid = resolveWorkerWorkId(w as ExtendedWorkerRow);
            return wid ? callBotRpc(RPC_WORK_STOP, { botId: bot.id, workId: wid }) : Promise.resolve();
          }),
        );
      }
      await callBotRpc(RPC_CHAT_DELETE, { botId: bot.id, sessionId: chat.sessionId });
      setRemoteChats((prev) => (prev ? prev.filter((c) => c.sessionId !== chat.sessionId) : prev));
      await botsStore.refreshBotChatTree(bot.id);
      botsStore.pushToast({
        message: zh ? '已删除对话' : 'Chat deleted',
        tone: 'info',
      }, 3000);
    } catch (err) {
      botsStore.pushToast({ message: err instanceof Error ? err.message : String(err), tone: 'error' });
    } finally {
      setDeletingSessionId(null);
    }
  };

  const handleRequestDeleteChat = (chat: BotChatRow, isHome: boolean, isRunning: boolean) => {
    setMenuState(null);
    if (isHome) {
      return;
    }
    if (isRunning) {
      setConfirmDelete(chat);
      return;
    }
    setPendingDeleteChat(chat);
  };

  const handleStopWorker = async (worker: ExtendedWorkerRow, event: ReactMouseEvent) => {
    event.stopPropagation();
    const workId = resolveWorkerWorkId(worker);
    if (!workId || stoppingWorkIds[workId]) {
      return;
    }
    setStoppingWorkIds((prev) => ({ ...prev, [workId]: true }));
    try {
      await callBotRpc(RPC_WORK_STOP, { botId: bot.id, workId });
      botsStore.pushToast({
        message: zh ? `已请求停止任务「${worker.title || worker.label || workId}」` : 'Stop requested for worker',
        tone: 'info',
      }, 3000);
      await botsStore.refreshBotChatTree(bot.id);
    } catch (err) {
      botsStore.pushToast({ message: err instanceof Error ? err.message : String(err), tone: 'error' });
    } finally {
      setStoppingWorkIds((prev) => {
        const next = { ...prev };
        delete next[workId];
        return next;
      });
    }
  };

  const openChatMenuAt = (
    chat: BotChatRow,
    isHome: boolean,
    isRunning: boolean,
    x: number,
    y: number,
    triggerEl: HTMLElement | null = null,
    contextTriggerEl: HTMLElement | null = null,
  ) => {
    setTooltip(null);
    setMenuState({ chat, isHome, isRunning, x, y, triggerEl, contextTriggerEl });
  };

  const showWorkerTooltip = (
    key: string,
    tooltipId: string,
    worker: ExtendedWorkerRow,
    el: HTMLElement,
    immediate = false,
  ) => {
    clearTooltipTimers();
    const rect = el.getBoundingClientRect();
    if (immediate) {
      setTooltip({ key, tooltipId, worker, rect });
      return;
    }
    hoverTimerRef.current = window.setTimeout(() => {
      hoverTimerRef.current = null;
      setTooltip({ key, tooltipId, worker, rect });
    }, 240);
  };

  const scheduleHideWorkerTooltip = () => {
    if (hoverTimerRef.current !== null) {
      window.clearTimeout(hoverTimerRef.current);
      hoverTimerRef.current = null;
    }
    if (hideTimerRef.current !== null) {
      window.clearTimeout(hideTimerRef.current);
    }
    hideTimerRef.current = window.setTimeout(() => {
      hideTimerRef.current = null;
      setTooltip(null);
    }, 120);
  };

  const renderWorkerRow = (worker: ExtendedWorkerRow, key: string, parentChatTitle?: string) => {
    const enriched: ExtendedWorkerRow = {
      ...worker,
      parentChatTitle: worker.parentChatTitle ?? worker.chatTitle ?? parentChatTitle,
    };
    const running = isWorkerRunning(enriched.state) || enriched.state === 'verifying' || enriched.state === 'parked';
    const workId = resolveWorkerWorkId(enriched);
    const stopping = Boolean(workId && stoppingWorkIds[workId]);
    const startTs = enriched.startedAt ?? enriched.createdAt;
    const elapsedMs = running && typeof startTs === 'number' && startTs > 0
      ? Math.max(0, liveNow - startTs)
      : (typeof startTs === 'number' && typeof (enriched.settledAt ?? enriched.closedAt) === 'number'
        ? Math.max(0, (enriched.settledAt ?? enriched.closedAt ?? startTs) - startTs)
        : null);
    const titleText = enriched.title || enriched.label || (zh ? '后台任务' : 'Worker');
    const tooltipId = `${workerTooltipIdPrefix}-${key}`;

    return (
      <SplitRow
        key={key}
        className="dsh-bots-worker-monitor-row"
        data-stoppable={running && Boolean(workId) ? 'true' : 'false'}
        onMouseEnter={(e) => showWorkerTooltip(key, tooltipId, enriched, e.currentTarget)}
        onMouseLeave={scheduleHideWorkerTooltip}
        onPrimaryFocus={(e) => showWorkerTooltip(key, tooltipId, enriched, e.currentTarget, true)}
        onPrimaryBlur={hideWorkerTooltip}
        primaryAriaDescribedBy={tooltip?.key === key ? tooltip.tooltipId : undefined}
        onPrimaryClick={() => {
          hideWorkerTooltip();
          const targetSessionId = enriched.sessionId ?? enriched.parentSessionId;
          if (targetSessionId) {
            botsStore.openBotChat(bot.id, targetSessionId);
          }
        }}
        trailing={(
          <div className="dsh-bots-worker-right-slot">
            <div className="dsh-bots-worker-status-group">
              {elapsedMs !== null && (
                <span className="dsh-bots-worker-elapsed">{formatWorkerDuration(elapsedMs)}</span>
              )}
              <span
                className={workerBadgeClass(enriched.state)}
                data-dsh-bots-parked-badge={enriched.state === 'parked' || enriched.parkedReason ? '' : undefined}
                title={enriched.parkedReason ? (zh ? `原因：${enriched.parkedReason}` : `Reason: ${enriched.parkedReason}`) : undefined}
              >
                {enriched.state !== 'parked' && enriched.parkedReason
                  ? (zh ? `[已挂起] ${workerStateLabel(enriched.state, zh)}` : `[Paused] ${workerStateLabel(enriched.state, zh)}`)
                  : workerStateLabel(enriched.state, zh)}
              </span>
            </div>

            {running && workId && (
              <button
                type="button"
                className="dsh-bots-worker-stop-btn"
                disabled={stopping}
                aria-label={zh ? `停止任务 ${titleText}` : `Stop ${titleText}`}
                onClick={(e) => void handleStopWorker(enriched, e)}
              >
                {stopping ? <IconSpinner size={10} /> : <IconStopSquare size={9} />}
                <span>{stopping ? (zh ? '停止中' : 'Stopping') : (zh ? '停止' : 'Stop')}</span>
              </button>
            )}
          </div>
        )}
      >
        <span className="dsh-bots-worker-dot" data-state={enriched.state} />
        <span className="dsh-bots-ellipsis" style={{ flex: 1, fontSize: 12 }}>
          {isSearching ? highlightMatch(titleText, trimmedQuery) : titleText}
        </span>
      </SplitRow>
    );
  };

  const renderChatRow = (chat: BotChatRow) => {
    const isHome = chat.origin === 'home' && !chat.closed;
    const active = chat.sessionId === activeSessionId || chat.chatId === activeSessionId;
    const workers = [...(chat.running ?? []), ...(chat.finished ?? [])] as ExtendedWorkerRow[];
    const chatKey = chat.chatId || chat.sessionId;
    const expanded = Boolean(expandedIds[chatKey]);
    const cap = workerCaps[chatKey] ?? INITIAL_WORKERS_CAP;
    const shownWorkers = workers.slice(0, cap);
    const moreWorkers = Math.max(0, workers.length - shownWorkers.length);
    const canCollapseWorkers = cap > INITIAL_WORKERS_CAP && workers.length > INITIAL_WORKERS_CAP;
    const title = isHome
      ? tr('bots.chats.home', '主对话')
      : (chat.title || tr('bots.chats.kindSide', '支线对话'));
    const isRunning = chat.live === 'replying' || chat.live === 'needs-you' || (chat.running?.length ?? 0) > 0;
    const menuOpenForRow = menuState !== null && menuState.chat.sessionId === chat.sessionId;
    const isDeleting = deletingSessionId === chat.sessionId;

    return (
      <div key={chatKey} style={{ display: 'flex', flexDirection: 'column', gap: 3 }}>
        <SplitRow
          className="dsh-bots-tree-row dsh-bots-chat-row"
          data-active={active ? 'true' : 'false'}
          data-menu-open={menuOpenForRow ? 'true' : 'false'}
          style={isDeleting ? { opacity: 0.5, pointerEvents: 'none' } : undefined}
          primaryAriaCurrent={active ? 'page' : undefined}
          onPrimaryClick={() => openChat(chat, isHome)}
          onContextMenu={(e) => {
            e.preventDefault();
            e.stopPropagation();
            openChatMenuAt(chat, isHome, isRunning, e.clientX, e.clientY, null, e.currentTarget);
          }}
          leading={workers.length > 0 && !isSearching ? (
            <button
              type="button"
              className="dsh-bots-pbtn dsh-bots-pbtn-xs dsh-bots-pbtn-icon"
              style={{ minWidth: 24, minHeight: 24, width: 24, height: 24 }}
              aria-label={expanded ? (zh ? '收起后台任务' : 'Collapse workers') : (zh ? '展开后台任务' : 'Expand workers')}
              aria-expanded={expanded}
              onClick={(e) => {
                e.stopPropagation();
                setExpandedIds((prev) => ({ ...prev, [chatKey]: !prev[chatKey] }));
              }}
            >
              <BotChevron open={expanded} size={11} />
            </button>
          ) : (
            <span style={{ width: 24, display: 'inline-flex', justifyContent: 'center', opacity: 0.7, flexShrink: 0 }}>
              {chatOriginIcon(chat.origin)}
            </span>
          )}
          trailing={(
            <div className="dsh-bots-chat-meta-slot">
              <span className="dsh-bots-chat-time">
                {formatBotRelativeTime(chat.lastActiveAt ?? chat.updatedAt, now, locale)}
              </span>
              <button
                type="button"
                className="dsh-bots-chat-more-btn"
                aria-label={zh ? '更多对话操作' : 'Chat actions'}
                aria-haspopup="menu"
                aria-expanded={menuOpenForRow}
                onClick={(e) => {
                  e.stopPropagation();
                  if (menuOpenForRow) {
                    setMenuState(null);
                    return;
                  }
                  const rect = e.currentTarget.getBoundingClientRect();
                  openChatMenuAt(chat, isHome, isRunning, rect.right, rect.bottom + 4, e.currentTarget);
                }}
              >
                <IconMoreHorizontal size={13} />
              </button>
            </div>
          )}
        >
          <div style={{ flex: 1, minWidth: 0, width: '100%' }}>
            <div className="dsh-bots-row">
              <span className="dsh-bots-ellipsis" style={{ fontWeight: chat.unread || active ? 600 : 500 }}>
                {isSearching ? highlightMatch(title, trimmedQuery) : title}
              </span>
            </div>

            <div className="dsh-bots-row">
              <span className="dsh-bots-muted dsh-bots-ellipsis">
                {(() => {
                  const lastMsg = chat.lastMessageText ? (addressedBotWords(chat.lastMessageText) ?? '') : '';
                  const sub = chat.statusText || lastMsg || (chat.closed ? (zh ? '已归档历史' : 'Closed') : '');
                  return isSearching ? highlightMatch(sub, trimmedQuery) : sub;
                })()}
              </span>
              <div style={{ display: 'inline-flex', gap: 4, flexShrink: 0 }}>
                {chat.closed && <span className="dsh-bots-badge">{zh ? '已归档' : 'Closed'}</span>}
                {chat.live === 'needs-you' && (
                  <span className="dsh-bots-badge dsh-bots-badge-warn">{zh ? '待处理' : 'Needs you'}</span>
                )}
                {chat.live === 'replying' && (
                  <span className="dsh-bots-badge dsh-bots-badge-accent">{zh ? '回复中' : 'Replying'}</span>
                )}
                {workers.length > 0 && (
                  <span className="dsh-bots-badge">{workers.length}</span>
                )}
              </div>
            </div>
          </div>
        </SplitRow>

        {!isSearching && workers.length > 0 && (
          <BotDisclosure open={expanded}>
            <div className="dsh-bots-pworker-list">
              {shownWorkers.map((worker, idx) =>
                renderWorkerRow(worker, resolveWorkerKey(worker, `${chatKey}-w-${idx}`), title),
              )}
              {(moreWorkers > 0 || canCollapseWorkers) && (
                <div style={{ display: 'inline-flex', gap: 6, paddingTop: 2 }}>
                  {moreWorkers > 0 && (
                    <button
                      type="button"
                      className="dsh-bots-pbtn dsh-bots-pbtn-xs dsh-bots-pbtn-ghost"
                      onClick={() => setWorkerCaps((prev) => ({
                        ...prev,
                        [chatKey]: cap + CHAT_TREE_CAPS.step,
                      }))}
                    >
                      {tr('bots.chats.showMoreWorkers', '显示更多 {{count}} 个任务', {
                        count: Math.min(CHAT_TREE_CAPS.step, moreWorkers),
                      })}
                    </button>
                  )}
                  {canCollapseWorkers && (
                    <button
                      type="button"
                      className="dsh-bots-pbtn dsh-bots-pbtn-xs dsh-bots-pbtn-ghost"
                      onClick={() => setWorkerCaps((prev) => ({
                        ...prev,
                        [chatKey]: INITIAL_WORKERS_CAP,
                      }))}
                    >
                      {zh ? '收起' : 'Show fewer'}
                    </button>
                  )}
                </div>
              )}
            </div>
          </BotDisclosure>
        )}
      </div>
    );
  };

  return (
    <div className="dsh-bots-panel-scroll" data-dsh-bots-chats-tab={bot.id}>
      {/* Search + New chat toolbar */}
      <div className="dsh-bots-row">
        <div style={{ position: 'relative', flex: 1 }}>
          <IconSearch
            size={13}
            style={{ position: 'absolute', left: 8, top: '50%', transform: 'translateY(-50%)', opacity: 0.55 }}
          />
          <input
            type="text"
            className="dsh-bots-pinput"
            aria-label={tr('bots.chats.searchPlaceholder', '搜索对话和后台任务')}
            style={{ paddingLeft: 26, paddingRight: query ? 28 : 10, height: 28 }}
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Escape' && query) {
                e.preventDefault();
                setQuery('');
              }
            }}
            placeholder={tr('bots.chats.searchPlaceholder', '搜索对话和后台任务')}
          />
          {query && (
            <button
              type="button"
              className="dsh-bots-search-clear-btn"
              aria-label={tr('bots.search.clear', '清除搜索')}
              style={{
                position: 'absolute',
                right: 2,
                top: '50%',
                transform: 'translateY(-50%)',
                minWidth: 24,
                minHeight: 24,
                width: 24,
                height: 24,
                padding: 0,
                border: 'none',
                borderRadius: 'var(--dsw-radius-xs)',
                background: 'transparent',
                color: 'var(--dsw-alias-label-tertiary)',
                cursor: 'pointer',
                display: 'inline-flex',
                alignItems: 'center',
                justifyContent: 'center',
              }}
              onClick={() => setQuery('')}
            >
              <IconX size={12} />
            </button>
          )}
        </div>
        <button
          type="button"
          className="dsh-bots-pbtn"
          disabled={starting}
          onClick={() => void handleNewChat()}
        >
          <IconPlus size={12} />
          <span>{tr('bots.chats.newChat', '新建对话')}</span>
        </button>
      </div>

      {/* Crew Adoption Toolbar & Collapsible Adopted Crew List */}
      <div className="dsh-bots-pcard" data-dsh-bots-crew-section={bot.id}>
        <div className="dsh-bots-row">
          <button
            type="button"
            className="dsh-bots-item-group-btn"
            style={{ width: 'auto', flex: 1 }}
            ref={crewToggle}
            aria-expanded={crewOpen}
            aria-controls={crewPanelId}
            onClick={() => setCrewOpen((prev) => !prev)}
          >
            <BotChevron open={crewOpen} size={12} />
            <IconUsers size={12} />
            <span>{zh ? '已关联会话' : 'Linked sessions'}</span>
            <span className="dsh-bots-badge">{crewList.length}</span>
          </button>
          <button
            type="button"
            className="dsh-bots-pbtn dsh-bots-pbtn-xs"
            data-dsh-bots-adopt-trigger=""
            onClick={() => {
              setAdoptSessionId('');
              setAdoptQuery('');
              setAdoptPickerOpen(false);
              setShareRules(false);
              setAdoptModalOpen(true);
            }}
          >
            <IconPlus size={11} />
            <span>{zh ? '关联会话…' : 'Link session…'}</span>
          </button>
        </div>
        <div id={crewPanelId}>
          <BotDisclosure open={crewOpen}>
            {crewList.length === 0 ? (
              <div className="dsh-bots-muted" style={{ marginTop: 4 }}>
                {zh
                  ? '暂无已关联会话。可将已有会话关联至此队友协作。'
                  : 'No linked sessions yet.'}
              </div>
            ) : (
              <div style={{ display: 'flex', flexDirection: 'column', gap: 4, marginTop: 4 }}>
                {crewList.map((crew) => (
                  <SplitRow
                    key={crew.sessionId}
                    className="dsh-bots-tree-row"
                    data-dsh-bots-crew-row={crew.sessionId}
                    onPrimaryClick={() => botsStore.openBotChat(bot.id, crew.sessionId)}
                    trailing={(
                      <button
                        type="button"
                        className="dsh-bots-pbtn dsh-bots-pbtn-xs"
                        disabled={releasingId === crew.sessionId}
                        onClick={(e) => {
                          e.stopPropagation();
                          void handleReleaseCrew(crew.sessionId, crew.membershipEpoch);
                        }}
                      >
                        {zh ? '解除关联' : 'Unlink'}
                      </button>
                    )}
                  >
                    <div style={{ flex: 1, minWidth: 0, width: '100%' }}>
                      <div className="dsh-bots-row">
                        <span className="dsh-bots-ellipsis" style={{ fontWeight: 500, fontSize: 12 }}>
                          {crew.title || crew.sessionId}
                        </span>
                        <span className="dsh-bots-badge dsh-bots-badge-accent">
                          {crewRoleLabel(crew.role, zh)}
                        </span>
                        <span className="dsh-bots-muted">{crew.shareRules ? (zh ? '共享约定' : 'Shared rules') : (zh ? '仅关联' : 'Linked only')}</span>
                      </div>
                      {crew.cwd && (
                        <div className="dsh-bots-muted dsh-bots-ellipsis dsh-bots-tsv-mono" style={{ fontSize: 11 }}>
                          {crew.cwd}
                        </div>
                      )}
                    </div>
                  </SplitRow>
                ))}
              </div>
            )}
          </BotDisclosure>
        </div>
      </div>

      {/* Inline confirmation when deleting a running chat */}
      {confirmDelete && (
        <div className="dsh-bots-inline-confirm" role="alertdialog" aria-label={zh ? '确认删除运行中的对话' : 'Confirm delete running chat'}>
          <div>
            {zh
              ? `「${confirmDelete.title || '支线对话'}」仍有运行中的任务或回复，确认先停止再删除？`
              : `"${confirmDelete.title || 'Side chat'}" is still running. Stop it and delete?`}
          </div>
          <div style={{ display: 'flex', justifyContent: 'flex-end', gap: 6 }}>
            <button
              type="button"
              className="dsh-bots-pbtn dsh-bots-pbtn-xs"
              onClick={() => setConfirmDelete(null)}
            >
              {zh ? '取消' : 'Cancel'}
            </button>
            <button
              type="button"
              className="dsh-bots-pbtn dsh-bots-pbtn-xs dsh-bots-pbtn-danger"
              disabled={deletingSessionId === confirmDelete.sessionId}
              onClick={() => void executeDeleteChat(confirmDelete, true)}
            >
              <IconTrash size={11} />
              <span>{zh ? '停止并删除' : 'Stop & delete'}</span>
            </button>
          </div>
        </div>
      )}

      {/* Error retry state */}
      {loadError && (
        <div className="dsh-bots-error-box" role="alert">
          <span className="dsh-bots-ellipsis" title={loadError}>
            {zh ? `加载对话列表失败：${loadError}` : `Failed to load chats: ${loadError}`}
          </span>
          <button
            type="button"
            className="dsh-bots-pbtn dsh-bots-pbtn-xs"
            onClick={() => void loadChatTree(true)}
          >
            <IconRefresh size={11} />
            <span>{zh ? '重试' : 'Retry'}</span>
          </button>
        </div>
      )}

      {/* Loading skeleton */}
      {loadingTree && allLocalChats.length === 0 ? (
        <div className="dsh-bots-skeleton-list" aria-busy="true">
          {[0, 1, 2, 3].map((idx) => (
            <div key={idx} className="dsh-bots-skeleton-row">
              <div className="dsh-bots-skeleton-avatar" />
              <div className="dsh-bots-skeleton-col">
                <div className="dsh-bots-skeleton-bar dsh-bots-skeleton-bar-lg" />
                <div className="dsh-bots-skeleton-bar dsh-bots-skeleton-bar-sm" />
              </div>
            </div>
          ))}
        </div>
      ) : isSearching ? (
        /* Split search results: Chats + Workers */
        searching && matchedChats.length === 0 && matchedWorkers.length === 0 ? (
          <div className="dsh-bots-skeleton-list" aria-busy="true">
            {[0, 1].map((idx) => (
              <div key={idx} className="dsh-bots-skeleton-row">
                <div className="dsh-bots-skeleton-col">
                  <div className="dsh-bots-skeleton-bar dsh-bots-skeleton-bar-lg" />
                  <div className="dsh-bots-skeleton-bar dsh-bots-skeleton-bar-sm" />
                </div>
              </div>
            ))}
          </div>
        ) : matchedChats.length === 0 && matchedWorkers.length === 0 ? (
          <div className="dsh-bots-empty">
            {tr('bots.search.noMatches', '未找到匹配结果')}
          </div>
        ) : (
          <div style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
            <div className="dsh-bots-psection">
              <div className="dsh-bots-search-section-head">
                <span>{zh ? '对话' : 'Chats'}</span>
                <span className="dsh-bots-badge">{matchedChats.length}</span>
              </div>
              {matchedChats.length === 0 ? (
                <div className="dsh-bots-muted" style={{ padding: '2px 4px' }}>
                  {zh ? '无匹配对话' : 'No matching chats'}
                </div>
              ) : (
                <div style={{ display: 'flex', flexDirection: 'column', gap: 4 }}>
                  {matchedChats.map(renderChatRow)}
                </div>
              )}
            </div>

            <div className="dsh-bots-psection">
              <div className="dsh-bots-search-section-head">
                <span>{zh ? '后台任务' : 'Workers'}</span>
                <span className="dsh-bots-badge">{matchedWorkers.length}</span>
              </div>
              {matchedWorkers.length === 0 ? (
                <div className="dsh-bots-muted" style={{ padding: '2px 4px' }}>
                  {zh ? '无匹配后台任务' : 'No matching workers'}
                </div>
              ) : (
                <div style={{ display: 'flex', flexDirection: 'column', gap: 3 }}>
                  {matchedWorkers.map((worker, idx) =>
                    renderWorkerRow(worker, resolveWorkerKey(worker, `search-w-${idx}`)),
                  )}
                </div>
              )}
            </div>
          </div>
        )
      ) : shownChats.length === 0 ? (
        <div className="dsh-bots-empty">
          {zh ? '暂无对话记录' : 'No chats yet'}
        </div>
      ) : (
        <div style={{ display: 'flex', flexDirection: 'column', gap: 4 }}>
          {shownChats.map(renderChatRow)}

          {(remaining > 0 || canShowFewer) && (
            <div className="dsh-bots-chats-pager">
              {remaining > 0 && (
                <button
                  type="button"
                  className="dsh-bots-pbtn dsh-bots-pbtn-xs"
                  onClick={() => setVisibleLimit((prev) => prev + INITIAL_CHATS_SHOWN)}
                >
                  {zh
                    ? `再显示 ${Math.min(INITIAL_CHATS_SHOWN, remaining)} 条 · 另有 ${remaining} 条`
                    : `Show ${Math.min(INITIAL_CHATS_SHOWN, remaining)} more · ${remaining} earlier`}
                </button>
              )}
              {canShowFewer && (
                <button
                  type="button"
                  className="dsh-bots-pbtn dsh-bots-pbtn-xs dsh-bots-pbtn-ghost"
                  onClick={() => setVisibleLimit(INITIAL_CHATS_SHOWN)}
                >
                  {zh ? '收起更多' : 'Show fewer'}
                </button>
              )}
            </div>
          )}
        </div>
      )}

      {/* Portal context / action menu for chat row */}
      {menuState && typeof document !== 'undefined' && (
        <AccessibleMenu
          open
          onClose={() => setMenuState(null)}
          ariaLabel={zh ? '对话操作菜单' : 'Chat actions'}
          triggerEl={menuState.triggerEl}
          contextTriggerEl={menuState.contextTriggerEl}
          closeOnScroll
          data-dsh-bots-popover="chats-row-menu"
          style={{
            left: Math.max(8, Math.min(menuState.x - 168, window.innerWidth - 208)),
            top: Math.max(8, Math.min(menuState.y, window.innerHeight - 116)),
          }}
          onClick={(e) => e.stopPropagation()}
        >
          <button
            type="button"
            role="menuitem"
            className="dsh-bots-menu-item"
            onClick={() => {
              const target = menuState;
              setMenuState(null);
              openChat(target.chat, target.isHome);
            }}
          >
            <IconExternalLink size={13} />
            <span>{zh ? '打开' : 'Open'}</span>
          </button>
          <div className="dsh-bots-menu-sep" role="separator" />
          <button
            type="button"
            role="menuitem"
            className="dsh-bots-menu-item"
            data-danger="true"
            disabled={menuState.isHome}
            title={menuState.isHome
              ? (zh ? '当前活跃主对话不可删除' : 'Active Home Chat cannot be deleted')
              : (zh ? '删除该对话记录' : 'Delete this chat')}
            onClick={() => handleRequestDeleteChat(menuState.chat, menuState.isHome, menuState.isRunning)}
          >
            <IconTrash size={13} />
            <span style={{ flex: 1 }}>
              <span>{zh ? '删除对话' : 'Delete chat'}</span>
              {menuState.isHome && (
                <span className="dsh-bots-menu-item-desc">
                  {zh ? '当前活跃主对话不可删除' : 'Active Home Chat protected'}
                </span>
              )}
            </span>
          </button>
        </AccessibleMenu>
      )}

      {/* Portal Worker detail tooltip */}
      {tooltip && typeof document !== 'undefined' && createPortal(
        (() => {
          const w = tooltip.worker;
          const workDir = w.cwd || w.workspacePath || w.workspaceId || '';
          const summary = w.summary || w.resultSummary || w.statusText || '';
          const running = isWorkerRunning(w.state);
          const startTs = w.startedAt ?? w.createdAt;
          const duration = typeof startTs === 'number' && startTs > 0
            ? formatWorkerDuration(Math.max(0, (running ? liveNow : (w.settledAt ?? w.closedAt ?? liveNow)) - startTs))
            : null;
          const left = Math.max(8, Math.min(tooltip.rect.left - 284, window.innerWidth - 284));
          const resolvedLeft = tooltip.rect.left > 296 ? left : Math.min(tooltip.rect.left, window.innerWidth - 284);
          const top = Math.max(8, Math.min(tooltip.rect.top, window.innerHeight - 180));

          return (
            <div
              id={tooltip.tooltipId}
              className="dsh-bots-worker-tooltip"
              role="tooltip"
              style={{ left: resolvedLeft, top }}
              onMouseEnter={() => {
                if (hideTimerRef.current !== null) {
                  window.clearTimeout(hideTimerRef.current);
                  hideTimerRef.current = null;
                }
              }}
              onMouseLeave={hideWorkerTooltip}
            >
              <div className="dsh-bots-row">
                <span className="dsh-bots-ellipsis" style={{ fontWeight: 600 }}>
                  {w.title || w.label || (zh ? '后台任务' : 'Worker')}
                </span>
                <span className={workerBadgeClass(w.state)}>
                  {workerStateLabel(w.state, zh)}
                </span>
              </div>
              <div className="dsh-bots-worker-tooltip-grid">
                {duration && (
                  <div className="dsh-bots-worker-tooltip-kv">
                    <span className="dsh-bots-worker-tooltip-k">{zh ? '耗时' : 'Elapsed'}</span>
                    <span className="dsh-bots-worker-tooltip-v">{duration}</span>
                  </div>
                )}
                {workDir && (
                  <div className="dsh-bots-worker-tooltip-kv">
                    <span className="dsh-bots-worker-tooltip-k">{zh ? '工作目录' : 'Directory'}</span>
                    <span className="dsh-bots-worker-tooltip-v" style={{ fontFamily: 'var(--ds-font-family-code)', fontSize: 11 }}>
                      {workDir}
                    </span>
                  </div>
                )}
                {w.branch && (
                  <div className="dsh-bots-worker-tooltip-kv">
                    <span className="dsh-bots-worker-tooltip-k">{zh ? '分支' : 'Branch'}</span>
                    <span className="dsh-bots-worker-tooltip-v">{w.branch}</span>
                  </div>
                )}
                {w.parentChatTitle && (
                  <div className="dsh-bots-worker-tooltip-kv">
                    <span className="dsh-bots-worker-tooltip-k">{zh ? '关联对话' : 'Chat'}</span>
                    <span className="dsh-bots-worker-tooltip-v">{w.parentChatTitle}</span>
                  </div>
                )}
                {summary && (
                  <div className="dsh-bots-worker-tooltip-kv">
                    <span className="dsh-bots-worker-tooltip-k">{zh ? '摘要' : 'Summary'}</span>
                    <span className="dsh-bots-worker-tooltip-v">{summary}</span>
                  </div>
                )}
              </div>
            </div>
          );
        })(),
        document.body,
      )}

      {/* Lightweight Adopt Ordinary Session as Crew Modal */}
      <ModalDialog
        open={adoptModalOpen}
        onClose={() => setAdoptModalOpen(false)}
        closeDisabled={adopting}
        hasDescription
        dialogClassName="dsh-bots-modal-sm"
        initialFocusRef={adoptSessionInputRef}
        dialogProps={{ 'data-dsh-bots-adopt-modal': '' }}
      >
        {({ titleId, descriptionId }) => (
          <>
            <div className="dsh-bots-modal-header">
              <div id={titleId} className="dsh-bots-modal-title">
                {zh ? '关联现有会话' : 'Link existing session'}
              </div>
              <button
                type="button"
                className="dsh-bots-icon-btn"
                aria-label={zh ? '关闭' : 'Close'}
                disabled={adopting}
                onClick={() => setAdoptModalOpen(false)}
              >
                <IconX size={15} />
              </button>
            </div>
            <div className="dsh-bots-modal-body" style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
              <div id={descriptionId} className="dsh-bots-muted">
                {zh
                  ? `将已有会话关联至「${bot.name}」，随时可解除，不影响原历史。`
                  : `Link an existing session to "${bot.name}". Reversible at any time.`}
              </div>
              <div className="dsh-bots-field" style={{ position: 'relative' }}>
                <span className="dsh-bots-muted">{zh ? '选择会话' : 'Conversation'}</span>
                <input
                  ref={adoptSessionInputRef}
                  type="text"
                  className="dsh-bots-input"
                  aria-label={zh ? '搜索并选择会话' : 'Search and select conversation'}
                  placeholder={zh ? '搜索会话标题、目录，或粘贴会话 ID…' : 'Search by title, directory, or paste a session ID…'}
                  value={adoptQuery}
                  onFocus={() => setAdoptPickerOpen(true)}
                  onBlur={() => {
                    window.setTimeout(() => setAdoptPickerOpen(false), 150);
                  }}
                  onChange={(e) => {
                    const next = e.target.value;
                    setAdoptQuery(next);
                    setAdoptPickerOpen(true);
                    const exact = candidates.find((c) => c.sessionId === next.trim() || c.title === next.trim());
                    setAdoptSessionId(exact ? exact.sessionId : next.trim());
                    setShareRules(exact?.shareRules === true);
                  }}
                />
                {adoptSessionId && (() => {
                  const matched = candidates.find((c) => c.sessionId === adoptSessionId);
                  return matched ? (
                    <div className="dsh-bots-muted" style={{ fontSize: 11, marginTop: 2 }}>
                      {zh ? '已选会话：' : 'Selected: '}
                      <strong>{matched.title || matched.cwd || matched.sessionId}</strong>
                      {' · '}
                      <code style={{ fontFamily: 'var(--ds-font-family-code)' }}>
                        {matched.sessionId.length > 16 ? `${matched.sessionId.slice(0, 12)}…` : matched.sessionId}
                      </code>
                    </div>
                  ) : null;
                })()}
                {adoptPickerOpen && candidates.length > 0 && (() => {
                  const q = adoptQuery.trim().toLowerCase();
                  const filtered = q
                    ? candidates.filter((c) =>
                      (c.title || '').toLowerCase().includes(q)
                      || (c.cwd || '').toLowerCase().includes(q)
                      || c.sessionId.toLowerCase().includes(q),
                    )
                    : candidates;
                  const shown = filtered.slice(0, 8);
                  return (
                    <div
                      role="listbox"
                      aria-label={zh ? '候选会话列表' : 'Candidate sessions'}
                      style={{
                        maxHeight: 176,
                        overflowY: 'auto',
                        border: '0.5px solid var(--dsw-alias-border-l2)',
                        borderRadius: 'var(--dsw-radius-sm)',
                        background: 'var(--dsw-alias-bg-layer-2, var(--dsw-alias-surface-popover))',
                        padding: 4,
                        display: 'flex',
                        flexDirection: 'column',
                        gap: 2,
                      }}
                    >
                      {shown.length === 0 ? (
                        <div className="dsh-bots-muted" style={{ padding: '6px 8px', fontSize: 12 }}>
                          {zh ? '无匹配会话，可直接粘贴完整会话 ID' : 'No matching sessions; paste a session ID directly'}
                        </div>
                      ) : shown.map((c) => {
                        const isPicked = adoptSessionId === c.sessionId;
                        return (
                          <button
                            key={c.sessionId}
                            type="button"
                            role="option"
                            aria-selected={isPicked}
                            className="dsh-bots-menu-item"
                            style={{ flexDirection: 'column', alignItems: 'flex-start', gap: 1, padding: '6px 8px' }}
                            onMouseDown={(e) => {
                              e.preventDefault();
                              setAdoptSessionId(c.sessionId);
                              setAdoptQuery(c.title || c.cwd || c.sessionId);
                              setShareRules(c.shareRules === true);
                              setAdoptPickerOpen(false);
                            }}
                          >
                            <span className="dsh-bots-ellipsis" style={{ width: '100%', fontWeight: isPicked ? 600 : 500, fontSize: 12 }}>
                              {c.title || c.cwd || c.sessionId}
                            </span>
                            <span className="dsh-bots-muted dsh-bots-ellipsis" style={{ width: '100%', fontSize: 11, fontFamily: 'var(--ds-font-family-code)' }}>
                              {c.cwd ? `${c.cwd} · ` : ''}
                              {c.sessionId.length > 18 ? `${c.sessionId.slice(0, 14)}…` : c.sessionId}
                            </span>
                          </button>
                        );
                      })}
                    </div>
                  );
                })()}
              </div>
              <CrewRulesChoice zh={zh} checked={shareRules} onChange={setShareRules} />
              <label className="dsh-bots-field">
                <span className="dsh-bots-muted">{zh ? '协作标题（可选）' : 'Title (optional)'}</span>
                <input
                  type="text"
                  className="dsh-bots-input"
                  placeholder={zh ? '例如：前端重构线程' : 'e.g. Frontend refactor'}
                  value={adoptTitle}
                  onChange={(e) => setAdoptTitle(e.target.value)}
                />
              </label>
              <label className="dsh-bots-field">
                <span className="dsh-bots-muted">{zh ? '工作目录（可选）' : 'Working directory (optional)'}</span>
                <input
                  type="text"
                  className="dsh-bots-input"
                  placeholder={zh ? '例如：/path/to/repo' : '/path/to/repo'}
                  value={adoptCwd}
                  onChange={(e) => setAdoptCwd(e.target.value)}
                />
              </label>
              <label className="dsh-bots-field">
                <span className="dsh-bots-muted">{zh ? '协作角色' : 'Collaboration role'}</span>
                <SettingsSelect
                  aria-label={zh ? '协作角色' : 'Collaboration role'}
                  variant="block"
                  size="md"
                  align="start"
                  fallbackClassName="dsh-bots-select"
                  value={adoptRole}
                  options={['crew', 'reviewer', 'researcher'].map(id => ({ id, label: crewRoleLabel(id, zh) }))}
                  onChange={(next) => setAdoptRole(next)}
                />
              </label>
            </div>
            <div className="dsh-bots-modal-footer" style={{ justifyContent: 'flex-end' }}>
              <button type="button" className="dsh-bots-btn" onClick={() => setAdoptModalOpen(false)} disabled={adopting}>
                {zh ? '取消' : 'Cancel'}
              </button>
              <button
                type="button"
                className="dsh-bots-btn"
                data-variant="primary"
                disabled={!adoptSessionId.trim() || adoptSessionId.trim() === bot.chatSessionId || adoptSessionId.trim() === bot.homeSessionId || adopting}
                onClick={() => void handleAdoptSubmit()}
              >
                {adopting ? (zh ? '关联中…' : 'Linking…') : (zh ? '确认关联' : 'Link session')}
              </button>
            </div>
          </>
        )}
      </ModalDialog>
      <ConfirmDialogShell
        open={Boolean(pendingDeleteChat)}
        danger
        busy={Boolean(pendingDeleteChat && deletingSessionId === pendingDeleteChat.sessionId)}
        title={pendingDeleteChat
          ? (zh ? `删除对话「${pendingDeleteChat.title || '支线对话'}」？` : `Delete chat "${pendingDeleteChat.title || 'Side chat'}"?`)
          : ''}
        description={zh
          ? '删除后将移除该支线对话记录且无法恢复，不会影响队友主对话与长期记忆。'
          : 'This removes the chat history and cannot be undone. Home chat and bot memory are unaffected.'}
        confirmLabel={zh ? '删除对话' : 'Delete chat'}
        onCancel={() => {
          if (!deletingSessionId) {
            setPendingDeleteChat(null);
          }
        }}
        onConfirm={() => {
          const target = pendingDeleteChat;
          setPendingDeleteChat(null);
          if (target) {
            void executeDeleteChat(target, false);
          }
        }}
      />
    </div>
  );
}
